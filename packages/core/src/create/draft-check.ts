/**
 * Reads a draft the way a game would, with and without the plugins, and says
 * what stands in the way of writing it as a package.
 */
import {
  buildLibrary,
  loadPackage,
  normalizeSentence,
  resolveHolder,
} from "../items/index.js";
import {
  PLAYER,
  type Library,
  type LoadedPackage,
  type Problem,
  type TypeItem,
} from "../types.js";
import { derivePackageFiles } from "./record.js";
import { describeLeak, findSecretNameLeaks } from "./secret-leak.js";
import type { CreateRecord } from "./types.js";

export interface DraftIssue {
  /** The item to blame, if it is in the draft. */
  readonly itemId?: string;
  readonly message: string;
}

export interface DraftCheckOptions {
  /** The draft as it would be recorded. */
  readonly record: CreateRecord;
  readonly worldIsNamed: boolean;
  readonly plugins: readonly LoadedPackage[];
  readonly pluginTypes: readonly TypeItem[];
  /** Items that an earlier run took and nobody touched in this one. */
  readonly isUntouched: (id: string) => boolean;
  /** Why an earlier row does not fit its plugin table any more. */
  readonly misfitOf: (id: string) => string | undefined;
  /** An untouched row that fits no table is only material that no player sees; let it stay. */
  readonly allowMaterial: boolean;
}

export function checkDraft(options: DraftCheckOptions): DraftIssue[] {
  const { record, plugins } = options;
  const loaded = loadPackage(derivePackageFiles(record));
  const read = (packages: readonly LoadedPackage[]) =>
    buildLibrary(packages, { code: "unchecked" });
  const alone = read([loaded]);
  const withPlugins = plugins.length > 0 ? read([loaded, ...plugins]) : alone;
  const libraries = new Set([withPlugins, alone]);
  const { issues: tableIssues, material } = unfitRows(withPlugins, options);

  const found = [
    ...missingBasics(options),
    ...repeatedRules(options),
    ...[...libraries].flatMap((library) => libraryIssues(library, record)),
    ...tableIssues,
    ...exposedSecretThings(loaded, alone, record.world.id),
    ...exposedSecrets(loaded, options),
  ];
  const unique = new Map(
    found.map((issue) => [`${issue.itemId ?? ""}\0${issue.message}`, issue]),
  );
  return [...unique.values()].filter(
    ({ itemId }) => !itemId || !material.has(itemId),
  );
}

const waitsForAnswer = (record: CreateRecord): boolean =>
  record.questions.some((q) => q.blocking === true);

function missingBasics({
  record,
  worldIsNamed,
}: DraftCheckOptions): DraftIssue[] {
  const messages: string[] = [];
  if (!worldIsNamed)
    messages.push(
      "world.name is required; provide world: { id, name, language }",
    );
  if (record.start === undefined && !waitsForAnswer(record))
    messages.push(
      'missing "start": specify start: { item, from } pointing to the opening item, or add a blocking: true question if the document leaves the starting point undecided',
    );
  return messages.map((message) => ({ message }));
}

function repeatedRules({
  record,
  isUntouched,
}: DraftCheckOptions): DraftIssue[] {
  const firstBySentence = new Map<string, { id: string; secret: boolean }>();
  return record.items.flatMap(({ item }) => {
    if (item.type !== "rule") return [];
    const id = String(item.id);
    const secret = item.secret === true;
    const sentence = normalizeSentence(String(item.text ?? ""));
    const first = firstBySentence.get(sentence);
    if (first === undefined) {
      firstBySentence.set(sentence, { id, secret });
      return [];
    }
    // The one that was already there stays; of two new ones, the secret one.
    const staysInstead =
      isUntouched(id) === isUntouched(first.id)
        ? secret && !first.secret
        : isUntouched(id);
    const [bad, kept] = staysInstead ? [first.id, id] : [id, first.id];
    return [
      {
        itemId: bad,
        message: `rule "${bad}" duplicates rule "${kept}" ("${sentence}"); keep only one`,
      },
    ];
  });
}

const problemIssue = (p: Problem, itemId: string | undefined): DraftIssue => {
  const target = [p.item, p.field].filter(Boolean).join(".");
  return {
    itemId,
    message: `${target ? `${target}: ` : ""}${p.message}${p.hint ? ` (${p.hint})` : ""}`,
  };
};

function libraryIssues(library: Library, record: CreateRecord): DraftIssue[] {
  const typeOf = new Map(
    record.items.map(({ item }) => [String(item.id), item.type]),
  );
  return library.problems
    .filter((p) => {
      const pointsNowhere =
        p.field === "about" ||
        (p.field === "at" && typeOf.get(p.item ?? "") === "character");
      if (p.level !== "error" && !pointsNowhere) return false;
      if (p.package && p.package !== record.world.id) return false;
      const waitsForStart =
        record.start === undefined &&
        waitsForAnswer(record) &&
        p.file === "package.yaml" &&
        p.field === "start" &&
        p.message === 'world package needs "start"';
      return !waitsForStart;
    })
    .map((p) => problemIssue(p, typeOf.has(p.item ?? "") ? p.item : undefined));
}

/** Rows written for a plugin table have to fit one. */
function unfitRows(
  library: Library,
  options: DraftCheckOptions,
): { readonly issues: DraftIssue[]; readonly material: ReadonlySet<string> } {
  const worldId = options.record.world.id;
  const issues: DraftIssue[] = [];
  const material = new Set<string>();
  for (const item of library.items.values()) {
    if (item.package !== worldId || item.type !== "other") continue;
    if (item.definedBy !== undefined) continue;
    if (options.allowMaterial && options.isUntouched(item.id)) {
      material.add(item.id);
      continue;
    }
    const related = library.problems.filter(
      (p) => p.package === worldId && p.item === item.id,
    );
    if (related.length > 0) {
      issues.push(...related.map((p) => problemIssue(p, item.id)));
    } else {
      issues.push({
        itemId: item.id,
        message:
          options.misfitOf(item.id) ??
          `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
      });
    }
  }
  return { issues, material };
}

/** What the player holds, or may hold by picking a character, is seen at once. */
function exposedSecretThings(
  world: LoadedPackage,
  library: Library,
  worldId: string,
): DraftIssue[] {
  return world.items.flatMap((item) => {
    if (item.type !== "thing" || !item.secret) return [];
    return Object.keys(item.stock).flatMap((rawHolder) => {
      const holder = resolveHolder(library, rawHolder, { from: worldId });
      if (!holder.ok) return [];
      const who = world.items.find((i) => i.ref === holder.ref);
      const where =
        holder.ref === PLAYER
          ? '"player" stock (items held by the player are immediately public)'
          : who?.type === "character" && who.playable && !who.secret
            ? `public playable character "${who.id}" (${who.name}) stock (picking that character immediately reveals it to the player)`
            : undefined;
      if (!where) return [];
      return [
        {
          itemId: item.id,
          message: `thing "${item.id}": a secret thing cannot start in ${where}; give it to a non-playable character or place, or remove secret: true`,
        },
      ];
    });
  });
}

/** Later steps of an event list may name secrets: players see them only when they get there. */
function exposedSecrets(
  world: LoadedPackage,
  { record, pluginTypes }: DraftCheckOptions,
): DraftIssue[] {
  return findSecretNameLeaks(world, pluginTypes).map((leak) => {
    const what = describeLeak(leak);
    const remedy = (mark: string) =>
      [
        "remove it from public text",
        mark,
        leak.copied ? "" : `give "${leak.secretName}" a longer name`,
      ]
        .filter(Boolean)
        .join(", or ");
    if (leak.itemId) {
      return {
        itemId: leak.itemId,
        message: `item "${leak.itemId}" field "${leak.field}" ${what}; ${remedy(`mark "${leak.itemId}" secret: true`)}`,
      };
    }
    if (leak.sentence === undefined)
      return { message: `world.${leak.field} ${what}; ${remedy("")}` };
    const sentence = normalizeSentence(leak.sentence);
    const rule = record.items.find(
      ({ item }) =>
        item.type === "rule" &&
        normalizeSentence(String(item.text ?? "")) === sentence,
    );
    const ruleId = rule && String(rule.item.id);
    return {
      itemId: ruleId,
      message: `public rule${ruleId ? ` "${ruleId}"` : ""} ${what}; ${remedy("mark the rule secret: true")}`,
    };
  });
}
