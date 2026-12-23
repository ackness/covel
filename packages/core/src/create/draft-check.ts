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
  type PackageFiles,
  type Problem,
  type TypeItem,
} from "../types.js";
import {
  fromPackageMap,
  handEdits,
  partKey,
  RULE_PREFIX,
  toPackageMap,
  type HandEdit,
  type PackageData,
  type PackageItem,
} from "./merge.js";
import { derivePackageData, formatPackageYaml } from "./record.js";
import { describeLeak, findSecretNameLeaks } from "./secret-leak.js";
import { GENERATED_PACKAGE_FILE, type CreateRecord } from "./types.js";

/** What the author wrote without the model. */
export interface AuthorOwned {
  readonly extraFiles: PackageFiles;
  readonly extraPkg?: LoadedPackage;
  readonly edits: ReadonlyMap<string, HandEdit>;
  /** New entries in `package.yaml`; of one that cannot be read, only what others may refer to. */
  readonly added: readonly PackageItem[];
  /** Ids the model must not take, with the file each is in. */
  readonly ids: ReadonlyMap<string, string>;
}

export interface DraftIssue {
  /** The item to blame, if it is in the draft. */
  readonly itemId?: string;
  readonly message: string;
}

interface RawIssue extends DraftIssue {
  readonly file?: string;
  /** The public rule to blame. */
  readonly sentence?: string;
}

export interface DraftCheckOptions {
  /** The draft as it would be recorded. */
  readonly record: CreateRecord;
  /** What the last run took. */
  readonly last?: CreateRecord;
  readonly worldIsNamed: boolean;
  readonly plugins: readonly LoadedPackage[];
  readonly pluginTypes: readonly TypeItem[];
  readonly author?: AuthorOwned;
  /** Items that an earlier run took and nobody touched in this one. */
  readonly isUntouched: (id: string) => boolean;
  /** Why an earlier row does not fit its plugin table any more. */
  readonly misfitOf: (id: string) => string | undefined;
  /** An untouched row that fits no table is only material that no player sees; let it stay. */
  readonly allowMaterial: boolean;
}

/** Loads only extra author-written package files alongside a stub manifest. */
export function loadExtraPackage(
  worldId: string,
  extraFiles: PackageFiles | undefined,
): LoadedPackage | undefined {
  if (!extraFiles || extraFiles.size === 0) return undefined;
  const stub = `kind: world\nid: ${worldId}\nstart: _\nitems: []\n`;
  return loadPackage(new Map([[GENERATED_PACKAGE_FILE, stub], ...extraFiles]));
}

/** Collects author-owned items and hand edits from extra files and `package.yaml`. */
export function collectAuthorOwned(
  worldId: string,
  last: CreateRecord | undefined,
  disk: PackageData | undefined,
  extraFiles: PackageFiles = new Map(),
): AuthorOwned {
  const extraPkg = loadExtraPackage(worldId, extraFiles);
  const was = last?.was ?? (last ? derivePackageData(last) : undefined);
  const edits =
    disk && was ? handEdits(was, disk) : new Map<string, HandEdit>();
  const ids = new Map(
    (extraPkg?.items ?? []).map((i) => [i.id, i.source?.file ?? "extra file"]),
  );
  const added: PackageItem[] = [];
  const taken = new Set(last?.items.map(({ item }) => item.id));
  for (const [part, { kind, entry }] of edits) {
    if (kind !== "added" || !entry || part === "") continue;
    const { type = null, id = null } = entry;
    // The least that can be read; a state needs a value too.
    const bare = { type, id, ...(type === "state" ? { value: 0 } : {}) };
    const readable = [entry, bare].find((e) => canRead(worldId, e));
    if (readable) added.push(readable);
    // An id that the document had first stays with it; the save asks which one counts.
    if (
      !part.startsWith(RULE_PREFIX) &&
      !part.startsWith("\0") &&
      !ids.has(part) &&
      !taken.has(part)
    )
      ids.set(part, GENERATED_PACKAGE_FILE);
  }
  return { extraFiles, extraPkg, edits, added, ids };
}

const canRead = (worldId: string, entry: PackageItem): boolean => {
  const alone = { kind: "world", id: worldId, start: "_", items: [entry] };
  return !loadPackage(
    new Map([[GENERATED_PACKAGE_FILE, formatPackageYaml(alone)]]),
  ).problems.some((p) => p.level === "error");
};

export function loadWorldLibs(
  data: PackageData,
  extraFiles: PackageFiles,
  plugins: readonly LoadedPackage[],
) {
  const loaded = loadPackage(
    new Map([[GENERATED_PACKAGE_FILE, formatPackageYaml(data)], ...extraFiles]),
  );
  const alone = buildLibrary([loaded], { code: "unchecked" });
  const withPlugins =
    plugins.length > 0
      ? buildLibrary([loaded, ...plugins], { code: "unchecked" })
      : alone;
  return {
    loaded,
    alone,
    withPlugins,
    libraries: new Set([withPlugins, alone]),
  };
}

export function worldProblems(
  libraries: ReadonlySet<Library>,
  loaded: LoadedPackage,
  worldId: string | undefined,
): Problem[] {
  const typeOf = new Map<string, string>(
    loaded.items.map((item) => [item.id, item.type]),
  );
  return [...libraries].flatMap((lib) =>
    lib.problems.filter((p) => {
      const pointsNowhere =
        p.field === "about" ||
        (p.field === "at" && typeOf.get(p.item ?? "") === "character");
      return (
        (p.level === "error" || pointsNowhere) &&
        (!worldId || !p.package || p.package === worldId)
      );
    }),
  );
}

/**
 * Checks the model's draft next to what the author added. What they changed or
 * deleted is not looked at here: only the save knows what comes of both.
 */
export function checkDraft(options: DraftCheckOptions): DraftIssue[] {
  const issues = draftIssues(options);
  const { last, author } = options;
  if (issues.length === 0 || !last || !author) return issues;
  // What the author's own content did to the last draft already is not the model's to mend.
  const keysOf = (more: Partial<DraftCheckOptions>) =>
    new Set(draftIssues({ ...options, ...more }).map(issueKey));
  const before = keysOf({ record: last });
  const alone = keysOf({ author: undefined });
  return issues.filter((i) => {
    const key = issueKey(i);
    return alone.has(key) || !before.has(key);
  });
}

const issueKey = ({ itemId = "", message }: DraftIssue): string =>
  `${itemId}\0${message}`;

function draftIssues(options: DraftCheckOptions): DraftIssue[] {
  const { record, plugins, author } = options;
  const draftMap = toPackageMap(derivePackageData(record));
  const own = new Set(record.items.map(({ item }) => item.id));
  for (const { id } of author?.extraPkg?.items ?? []) {
    draftMap.delete(id);
    own.delete(id);
  }
  for (const entry of author?.added ?? []) {
    const part = partKey(entry);
    if (!draftMap.has(part)) draftMap.set(part, entry);
  }
  const { loaded, alone, withPlugins, libraries } = loadWorldLibs(
    fromPackageMap(draftMap),
    author?.extraFiles ?? new Map(),
    plugins,
  );
  const { issues: tableIssues, material } = unfitRows(withPlugins, options);
  const found: RawIssue[] = [
    ...missingBasics(options),
    ...repeatedRules(options),
    ...libraryIssues(libraries, loaded, record),
    ...tableIssues,
    ...exposedSecretThings(loaded, alone, record.world.id),
    ...exposedSecrets(loaded, options),
  ];
  const fromAuthor = ({ file, itemId, sentence }: RawIssue) =>
    (file !== undefined && file !== GENERATED_PACKAGE_FILE) ||
    (itemId !== undefined ? !own.has(itemId) : sentence !== undefined);
  const unique = new Map(
    found
      .filter((i) => !fromAuthor(i) && (!i.itemId || !material.has(i.itemId)))
      .map(({ itemId, message }) => {
        const issue = itemId !== undefined ? { itemId, message } : { message };
        return [issueKey(issue), issue];
      }),
  );
  return [...unique.values()];
}

export const waitsForAnswer = (record: CreateRecord): boolean =>
  record.questions.some((q) => q.blocking === true);

function missingBasics({
  record,
  worldIsNamed,
}: DraftCheckOptions): RawIssue[] {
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

function repeatedRules({ record, isUntouched }: DraftCheckOptions): RawIssue[] {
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

export const problemIssue = (
  p: Problem,
  itemId: string | undefined,
  file = p.file,
): RawIssue => {
  const target = [p.item, p.field].filter(Boolean).join(".");
  return {
    itemId,
    file,
    message: `${target ? `${target}: ` : ""}${p.message}${p.hint ? ` (${p.hint})` : ""}`,
  };
};

function libraryIssues(
  libraries: ReadonlySet<Library>,
  loaded: LoadedPackage,
  record: CreateRecord,
): RawIssue[] {
  return worldProblems(libraries, loaded, record.world.id)
    .filter(
      (p) =>
        !(
          record.start === undefined &&
          waitsForAnswer(record) &&
          p.file === GENERATED_PACKAGE_FILE &&
          p.field === "start" &&
          p.message === 'world package needs "start"'
        ),
    )
    .map((p) => problemIssue(p, p.item));
}

/** Rows written for a plugin table have to fit one. */
function unfitRows(
  library: Library,
  options: DraftCheckOptions,
): { readonly issues: RawIssue[]; readonly material: ReadonlySet<string> } {
  const worldId = options.record.world.id;
  const issues: RawIssue[] = [];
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
      issues.push(
        ...related.map((p) =>
          problemIssue(p, item.id, p.file ?? item.source?.file),
        ),
      );
    } else {
      issues.push({
        itemId: item.id,
        file: item.source?.file,
        message:
          options.misfitOf(item.id) ??
          `item "${item.id}" has type "${item.typeName}" which does not match any active plugin type`,
      });
    }
  }
  return { issues, material };
}

/** What the player holds, or may hold by picking a character, is seen at once. */
export function exposedSecretThings(
  world: LoadedPackage,
  library: Library,
  worldId: string,
): RawIssue[] {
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
      return where
        ? [
            {
              itemId: item.id,
              file: item.source?.file,
              message: `thing "${item.id}": a secret thing cannot start in ${where}; give it to a non-playable character or place, or remove secret: true`,
            },
          ]
        : [];
    });
  });
}

/** Later steps of an event list may name secrets: players see them only when they get there. */
function exposedSecrets(
  world: LoadedPackage,
  { record, pluginTypes }: DraftCheckOptions,
): RawIssue[] {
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
        file: leak.file,
        message: `item "${leak.itemId}" field "${leak.field}" ${what}; ${remedy(`mark "${leak.itemId}" secret: true`)}`,
      };
    }
    if (leak.sentence === undefined)
      return {
        file: leak.file,
        message: `world.${leak.field} ${what}; ${remedy("")}`,
      };
    const sentence = normalizeSentence(leak.sentence);
    const rule = record.items.find(
      ({ item }) =>
        item.type === "rule" &&
        normalizeSentence(String(item.text ?? "")) === sentence,
    );
    const ruleId = rule && String(rule.item.id);
    return {
      itemId: ruleId,
      file: leak.file,
      sentence: leak.sentence,
      message: `public rule${ruleId ? ` "${ruleId}"` : ""} ${what}; ${remedy("mark the rule secret: true")}`,
    };
  });
}
