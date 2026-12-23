/**
 * Plain-language consent entries, canonical behavior keys, and cross-plugin
 * overlap reminders for plugin runtimes in `game.pending()`.
 */
import {
  ACTS_MAX_CALLS_PER_TURN,
  AGENT_MAX_STEPS,
  DEFAULT_LIMITS,
} from "./agents/budget.js";
import { locate, type AssembledLibrary } from "./items/index.js";
import {
  labelPlayerItem,
  secretLabel,
  type PlainLanguage,
  type PlayerNameIndex,
  type SecretMatcher,
} from "./rules/describe.js";
import { cmpRef } from "./state/index.js";
import {
  CREATE_KINDS,
  READ_KINDS,
  type CharacterItem,
  type Item,
  type Json,
  type Library,
  type Runtime,
  type TriggerAction,
  type ViewItem,
} from "./types.js";
import { canonicalCondition } from "./values.js";

const KIND_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  character: ["人物", "characters"],
  place: ["地点", "places"],
  thing: ["物品", "things"],
  note: ["资料", "notes"],
  state: ["公开状态", "public states"],
};

const uniq = (xs: readonly string[]) => [...new Set(xs)];
const sorted = (xs: readonly string[]) => [...xs].sort(cmpRef);
const joinEn = (xs: readonly string[], conj = "and") =>
  xs.length <= 1
    ? (xs[0] ?? "")
    : xs.length === 2
      ? `${xs[0]} ${conj} ${xs[1]}`
      : `${xs.slice(0, -1).join(", ")}, ${conj} ${xs.at(-1)}`;
const joinZh = (xs: readonly string[], sep = "、", last?: string) =>
  xs.length <= 1
    ? (xs[0] ?? "")
    : last
      ? `${xs.slice(0, -1).join(sep)}${last}${xs.at(-1)}`
      : xs.join(sep);
const quote = (label: string, lang: PlainLanguage) =>
  label === secretLabel(lang)
    ? label
    : lang === "zh"
      ? `「${label}」`
      : `"${label}"`;

/** Canonical payload for a plugin's `[acts]` characters: only refs, so `acts` text edits do not re-ask. */
export function canonicalActsPayload(characterRefs: readonly string[]): Json {
  return { kind: "acts", characters: sorted(uniq(characterRefs)) };
}

/** Tells the player what `[acts]` characters cost. How many is left out when some are secret. */
export function describeActsCharacters(
  characters: readonly CharacterItem[],
  lang: PlainLanguage,
): string {
  const count = characters.some((c) => c.secret)
    ? undefined
    : characters.length;
  return lang === "zh"
    ? `${count === undefined ? "有些" : `${count} 个`}人物由独立的 agent 扮演，每回合最多多调用 ${ACTS_MAX_CALLS_PER_TURN} 次模型，另外可能多一次结算。`
    : `${count ?? "Some"} ${count === 1 ? "character is" : "characters are"} played by independent agents, up to ${ACTS_MAX_CALLS_PER_TURN} extra model calls per turn, plus possibly one extra settle call.`;
}

/** True when a plugin runtime requires player consent before the package activates. */
export const runtimeNeedsConsent = (rt: Runtime): boolean =>
  rt.writes.thing ||
  rt.writes.types.length > 0 ||
  (rt.at === "check" && rt.on === "give") ||
  rt.agent !== undefined ||
  rt.asks !== undefined;

function effectFieldsOf(typeRef: string, library: Library): string[] {
  const item = library.items.get(typeRef);
  if (item?.type !== "type") return [];
  return Object.entries(item.fields)
    .filter(([, f]) => f.means === "effect")
    .map(([name]) => name)
    .sort(cmpRef);
}

/**
 * Canonical resolved runtime declaration hashed into `ConsentItem.key`.
 * Excludes prompts, `description`, JS code, and overlap notes so prose/code
 * edits or installing/removing other plugins never invalidate consent.
 */
export function canonicalRuntimePayload(
  rt: Runtime,
  library: Library,
  keyOf: (value: Json) => string,
): Json {
  const writeTypes = sorted(rt.writes.types);
  const tools = sorted(rt.tools);
  const out: Record<string, Json> = {
    kind: "runtime",
    ref: rt.ref,
    at: rt.at,
    agent: rt.agent !== undefined,
    read: {
      kinds: sorted(rt.reads.kinds),
      types: sorted(rt.reads.types),
      refs: sorted(rt.reads.refs),
    },
    writes: {
      states: sorted(rt.writes.states),
      thing: rt.writes.thing,
      types: writeTypes,
    },
    creates: {
      kinds: sorted(rt.creates.kinds),
      types: sorted(rt.creates.types),
    },
  };
  if (rt.on !== undefined) out.on = rt.on;
  if (rt.when) out.when = canonicalCondition(rt.when);
  if (rt.asks !== undefined) out.asks = rt.asks;
  if (writeTypes.length > 0) {
    out.effectFields = writeTypes.map((type) => ({
      type,
      fields: effectFieldsOf(type, library),
    }));
  }
  if (tools.length > 0) {
    out.tools = tools.map((ref) => {
      const toolRt = library.runtimes.get(ref);
      const key = toolRt
        ? keyOf(canonicalRuntimePayload(toolRt, library, keyOf))
        : null;
      return { ref, key };
    });
  }
  return out;
}

/** Renders one consent-requiring runtime in 1-2 plain sentences (never using `description`). */
export function describeRuntime(
  rt: Runtime,
  opts: {
    readonly library: Library;
    readonly lang: PlainLanguage;
    readonly playerIndex: PlayerNameIndex;
    readonly secretMatcher: SecretMatcher;
    readonly hostCalls?: number;
  },
): string {
  const { library, lang, playerIndex, secretMatcher } = opts;
  const zh = lang === "zh";
  const sec = secretLabel(lang);
  const t = (z: string, e: string) => (zh ? z : e);
  const safe = (text: string) => secretMatcher.safe(text, lang);
  const q = (label: string) => quote(label, lang);
  const labelRef = (ref: string) => {
    const it = library.items.get(ref);
    return it ? labelPlayerItem(it, playerIndex) : safe(ref);
  };
  const kindWord = (k: string) => KIND_LABELS[k]![zh ? 0 : 1];

  if (rt.at === "check") {
    return t(
      "每次有人拿到或交出东西之前检查，可能会拦下这次转移。",
      "Checks before anyone receives or hands over things, and may block the transfer.",
    );
  }

  const views = [...library.items.values()]
    .filter((i): i is ViewItem => i.type === "view")
    .sort((a, b) => cmpRef(a.ref, b.ref));

  // The host is not the only one to call it: an agent of the package may, on its own.
  let whenPart = t("主持人需要时运行", "Runs when the host needs it");
  if (rt.at === "call") {
    const agents = [...library.runtimes.values()].filter(
      (r) => r.at === "after" && r.tools.includes(rt.ref),
    );
    if (agents.some((r) => !r.when)) {
      whenPart = t(
        "主持人需要时，或每回合故事之后自动运行",
        "Runs when the host needs it, or by itself after each turn's story",
      );
    } else if (agents.length) {
      whenPart = t(
        "主持人需要时运行，故事讲完后也可能由满足条件的助手调用",
        "Runs when the host needs it, or after the story when the agent's condition holds",
      );
    }
  } else if (rt.at === "after") {
    whenPart = rt.when
      ? t(
          "故事讲完后，条件满足时运行",
          "Runs after the story when its condition holds",
        )
      : t("每回合故事之后运行", "Runs after each turn's story");
  } else if (rt.at === "player") {
    const btns = uniq(
      views
        .filter((v) => v.package === rt.package && v.button?.run === rt.ref)
        .map((v) => {
          const panel = q(labelPlayerItem(v, playerIndex));
          const btn = q(safe(v.button!.text));
          return t(`${panel}面板的${btn}按钮`, `${btn} on the ${panel} panel`);
        }),
    );
    whenPart =
      btns.length > 0
        ? t(
            `玩家按${btns.join("或")}时运行`,
            `Runs when you click ${joinEn(btns, "or")}`,
          )
        : t("玩家按面板按钮时运行", "Runs when you click a panel button");
  }

  const typeActions = sorted(rt.writes.types).map((typeRef) => {
    const typeLabel = q(labelRef(typeRef));
    const fields = effectFieldsOf(typeRef, library);
    // Only the table's own panels name its effects; another plugin could mislabel them.
    const own = views.filter(
      (v) =>
        v.list === typeRef && v.package === library.items.get(typeRef)?.package,
    );
    const labels = uniq(
      fields.flatMap((field) => {
        const texts = own
          .filter((v) => v.button?.apply === field)
          .map((v) => q(safe(v.button!.text)));
        return texts.length > 0 || fields.length === 1
          ? texts
          : [q(safe(field))];
      }),
    );
    const noun = fields.length === 1 ? "the effect" : "effects";
    return labels.length === 0
      ? t(`执行${typeLabel}的效果`, `run ${noun} on ${typeLabel}`)
      : t(
          `执行${typeLabel}的${labels.join("、")}效果`,
          `run the ${joinEn(labels)} ${labels.length === 1 ? "effect" : "effects"} on ${typeLabel}`,
        );
  });

  const thingActions = !rt.writes.thing
    ? []
    : [
        rt.agent === undefined
          ? t(
              "转移物品（含其他包未上锁的物品）",
              "transfer things (including unlocked things from other packages)",
            )
          : t(
              "在新建内容中安排未上锁物品的转移",
              "put transfers of unlocked things in items it creates",
            ),
      ];

  const stateLabels = uniq(sorted(rt.writes.states).map(labelRef));
  const pubStates = stateLabels.filter((l) => l !== sec);
  const secSuffix = stateLabels.length > pubStates.length;
  const stateActions =
    stateLabels.length === 0
      ? []
      : pubStates.length === 0
        ? [t(`改动${sec}`, `change ${sec}`)]
        : [
            t(
              `改动本包状态${pubStates.map(q).join("、")}${secSuffix ? `和${sec}` : ""}`,
              `change this package's ${pubStates.length === 1 ? "state" : "states"} ${joinEn(pubStates.map(q))}${secSuffix ? ` and ${sec}` : ""}`,
            ),
          ];

  const createLabels = uniq([
    ...CREATE_KINDS.filter((k) => rt.creates.kinds.includes(k)).map(kindWord),
    ...sorted(rt.creates.types).map((ref) => {
      const lbl = q(labelRef(ref));
      return zh || lbl === sec ? lbl : `${lbl} items`;
    }),
  ]);
  const createActions =
    createLabels.length > 0
      ? [t(`新建${createLabels.join("、")}`, `create ${joinEn(createLabels)}`)]
      : [];
  const actions =
    rt.agent !== undefined
      ? [...stateActions, ...createActions, ...thingActions]
      : [...typeActions, ...thingActions, ...stateActions, ...createActions];

  const readsStory = rt.reads.kinds.includes("story");
  const otherReads = uniq([
    ...READ_KINDS.filter(
      (k) => k !== "story" && rt.reads.kinds.includes(k),
    ).map(kindWord),
    ...sorted(rt.reads.types).map((ref) => q(labelRef(ref))),
    ...sorted(rt.reads.refs).map((ref) => q(labelRef(ref))),
  ]);
  const readPart =
    readsStory && otherReads.length > 0
      ? t(
          `会读取故事，以及${otherReads.join("、")}`,
          `reads the story, plus ${joinEn(otherReads)}`,
        )
      : readsStory
        ? t("会读取故事", "reads the story")
        : otherReads.length > 0
          ? t(`会读取${otherReads.join("、")}`, `reads ${joinEn(otherReads)}`)
          : undefined;

  const hostMax = opts.hostCalls ?? DEFAULT_LIMITS.hostCalls;
  const toolAsks = rt.tools.reduce(
    (s, ref) => s + (library.runtimes.get(ref)?.asks ?? 0),
    0,
  );
  const callsEn = (n: number) =>
    `${n} extra model ${n === 1 ? "call" : "calls"}`;
  let modelPart: string | undefined;
  if (rt.agent !== undefined && rt.at === "after") {
    const total = AGENT_MAX_STEPS + toolAsks;
    const note =
      toolAsks > 0
        ? t(
            `（含工具最多 ${toolAsks} 次）`,
            ` (including up to ${toolAsks} via its tools)`,
          )
        : "";
    modelPart = t(
      `每回合最多多调用 ${total} 次模型${note}`,
      `up to ${callsEn(total)} per turn${note}`,
    );
  } else if (rt.agent !== undefined) {
    const extra =
      toolAsks > 0
        ? t(
            `，经工具每回合最多另调用 ${toolAsks} 次模型`,
            `, plus up to ${callsEn(toolAsks)} per turn via its tools`,
          )
        : "";
    modelPart = t(
      `每次最多调用 ${AGENT_MAX_STEPS} 次模型，与主持人共用本回合最多 ${hostMax} 次的上限${extra}`,
      `up to ${AGENT_MAX_STEPS} model calls per run, sharing the host's limit of ${hostMax} per turn${extra}`,
    );
  } else if (rt.asks !== undefined) {
    modelPart = t(
      `每回合最多多调用 ${rt.asks} 次模型`,
      `up to ${callsEn(rt.asks)} per turn`,
    );
  }

  const first =
    actions.length > 0
      ? t(
          `${whenPart}：可${joinZh(actions, "，", "，并")}。`,
          `${whenPart}: can ${joinEn(actions)}.`,
        )
      : `${whenPart}${t("。", ".")}`;
  const tail = [readPart, modelPart].filter((s): s is string => Boolean(s));
  if (tail.length === 0) return first;
  const secondEn = `${tail[0]![0]!.toUpperCase()}${tail[0]!.slice(1)}${tail.length > 1 ? `; ${tail.slice(1).join("; ")}` : ""}.`;
  return zh ? `${first}${tail.join("；")}。` : `${first} ${secondEn}`;
}

/**
 * Reminders for things several installed plugins do alike. Display-only: they
 * never enter consent keys, or installing one plugin would void another's consent.
 */
export function buildOverlapNotes(
  assembled: AssembledLibrary,
  lang: PlainLanguage,
  playerIndex: PlayerNameIndex,
): (pkgId: string) => string[] {
  const { library } = assembled;
  const t = (z: string, e: string) => (lang === "zh" ? z : e);
  const plugins = new Set(
    library.packages.filter((p) => p.kind === "plugin").map((p) => p.id),
  );
  // What is done, in words, -> the plugins that do it.
  const doers = new Map<string, Set<string>>();
  const add = (what: string, pkgId: string) => {
    if (!plugins.has(pkgId)) return;
    const who = doers.get(what) ?? new Set();
    doers.set(what, who.add(pkgId));
  };
  const addTarget = (item: Item | undefined, pkgId: string) => {
    if (item?.type !== "state" && item?.type !== "thing") return;
    const name = labelPlayerItem(item, playerIndex);
    // Two different secrets share one label, so they would look like an overlap.
    if (name === secretLabel(lang)) return;
    const what = quote(name, lang);
    add(
      item.type === "state"
        ? t(`改动${what}`, `change ${what}`)
        : t(`转移${what}`, `transfer ${what}`),
      pkgId,
    );
  };
  const addActions = (actions: readonly TriggerAction[], pkgId: string) => {
    for (const a of actions) {
      if (a.kind === "give") addTarget(library.items.get(a.thing), pkgId);
      else if (a.kind === "set" || a.kind === "add") {
        const at = locate(library, a.state, pkgId);
        if (at.ok) addTarget(at.state, pkgId);
      }
    }
  };

  for (const rt of library.runtimes.values()) {
    if (rt.at === "check" && rt.on === "give")
      add(
        t(
          "检查每个人拿到或交出的东西",
          "check what anyone receives or hands over",
        ),
        rt.package,
      );
    for (const ref of rt.writes.states)
      addTarget(library.items.get(ref), rt.package);
    if (rt.writes.thing) add(t("转移物品", "transfer things"), rt.package);
  }
  for (const item of library.items.values()) {
    if (item.type === "trigger")
      addActions(
        item.outcomes.flatMap((o) => o.do),
        item.package,
      );
    else if (item.type === "other")
      for (const eff of Object.values(item.effects ?? {}))
        addActions(eff.do, item.package);
  }

  return (pkgId) =>
    [...doers]
      .filter(([, who]) => who.size > 1 && who.has(pkgId))
      .map(([what, who]) => {
        const names = sorted([...who]).map((id) =>
          quote(playerIndex.pkgLabelById.get(id)!, lang),
        );
        return t(
          `提醒：${joinZh(names, "、", "和")}都会${what}。`,
          `Note: ${joinEn(names)} ${who.size === 2 ? "both" : "all"} ${what}.`,
        );
      });
}
