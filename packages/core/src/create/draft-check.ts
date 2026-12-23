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
import { isRecord } from "../values.js";
import {
  CODE_FILE,
  examplesRequirementErrors,
  validatePluginCode,
} from "./example-schema.js";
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
import {
  describeLeak,
  findSecretNameLeaks,
  leakRemedy,
  type SecretNameLeak,
} from "./secret-leak.js";
import {
  GENERATED_PACKAGE_FILE,
  type CreateRecord,
  type PackageMeta,
} from "./types.js";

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
  /** Package metadata fields supplied by the model so far (may be partial). */
  readonly pkg: Partial<PackageMeta>;
  readonly plugins: readonly LoadedPackage[];
  readonly pluginTypes: readonly TypeItem[];
  readonly author?: AuthorOwned;
  readonly hasCode?: boolean;
  /** Items that an earlier run took and nobody touched in this one. */
  readonly isUntouched: (id: string) => boolean;
  /** Why an earlier row does not fit its plugin table any more. */
  readonly misfitOf: (id: string) => string | undefined;
  /** An untouched row that fits no table is only material that no player sees; let it stay. */
  readonly allowMaterial: boolean;
}

/** Loads only extra author-written package files alongside a stub manifest. */
export function loadExtraPackage(
  pkgId: string,
  extraFiles: PackageFiles | undefined,
): LoadedPackage | undefined {
  if (!extraFiles || extraFiles.size === 0) return undefined;
  const stub = `kind: plugin\nid: ${pkgId}\nitems: []\n`;
  return loadPackage(new Map([[GENERATED_PACKAGE_FILE, stub], ...extraFiles]));
}

/** Collects author-owned items and hand edits from extra files and `package.yaml`. */
export function collectAuthorOwned(
  pkgId: string,
  last: CreateRecord | undefined,
  disk: PackageData | undefined,
  extraFiles: PackageFiles = new Map(),
): AuthorOwned {
  const extraPkg = loadExtraPackage(pkgId, extraFiles);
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
    const readable = [entry, bare].find((e) => canRead(pkgId, e));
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

const canRead = (pkgId: string, entry: PackageItem): boolean =>
  !loadPackage(
    new Map([
      [
        GENERATED_PACKAGE_FILE,
        formatPackageYaml({ kind: "plugin", id: pkgId, items: [entry] }),
      ],
    ]),
  ).problems.some((p) => p.level === "error");

/** Keeps disk `code/index.js` when no code comes from the document while a function runtime remains. */
export function keepDiskCode(
  data: PackageData,
  diskCode: string | undefined,
  extra?: PackageFiles | LoadedPackage,
): PackageData {
  if (
    typeof data.code === "string" ||
    diskCode === undefined ||
    data.kind === "world"
  )
    return data;
  const extraPkg =
    extra &&
    ("items" in extra
      ? extra
      : loadExtraPackage(String(data.id ?? "pkg"), extra));
  const hasFn =
    (Array.isArray(data.items) &&
      data.items.some(
        (i) => isRecord(i) && i.type === "runtime" && i.function !== undefined,
      )) ||
    extraPkg?.items.some((i) => i.type === "runtime" && i.fn !== undefined);
  return hasFn ? { ...data, code: diskCode } : data;
}

export function loadPackageLibs(
  data: PackageData,
  extraFiles: PackageFiles,
  withPackages: readonly LoadedPackage[],
) {
  const files = new Map([
    [GENERATED_PACKAGE_FILE, formatPackageYaml(data)],
    ...extraFiles,
  ]);
  if (typeof data.code === "string") files.set(CODE_FILE, "");
  const loaded = loadPackage(files);
  const needs = new Set(loaded.info?.needs ?? []);
  const targetWorld = withPackages.find((p) => p.info?.kind === "world");
  const withPlugins = withPackages.filter((p) => p.info?.kind === "plugin");
  const needsWorld =
    targetWorld?.info && needs.has(targetWorld.info.id) ? [targetWorld] : [];
  const alone = buildLibrary([loaded, ...needsWorld], { code: "unchecked" });
  const withAll =
    withPlugins.length > 0
      ? buildLibrary([loaded, ...needsWorld, ...withPlugins], {
          code: "unchecked",
        })
      : alone;
  return {
    loaded,
    alone,
    withPlugins: withAll,
    libraries: new Set([withAll, alone]),
    targetWorld,
    extraSecrets: needsWorld,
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
  const { loaded, alone, withPlugins, libraries, targetWorld, extraSecrets } =
    loadPackageLibs(
      keepDiskCode(
        fromPackageMap(draftMap),
        options.hasCode ? "" : undefined,
        author?.extraPkg,
      ),
      author?.extraFiles ?? new Map(),
      plugins,
    );
  const { issues: tableIssues, material } = unfitRows(withPlugins, options);
  const found: RawIssue[] = [
    ...missingBasics(options),
    ...repeatedRules(options),
    ...libraryIssues(libraries, loaded, record, targetWorld),
    ...tableIssues,
    ...exposedSecretThings(loaded, alone, record.package.id),
    ...exposedSecrets(loaded, options, extraSecrets),
    ...secretsOfUnrelatedWorld(loaded, options, targetWorld),
  ];
  const fromAuthor = ({ file, itemId, sentence }: RawIssue) =>
    (file !== undefined &&
      file !== GENERATED_PACKAGE_FILE &&
      file !== CODE_FILE) ||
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

/** Whether the record has all required metadata/start and no blocking questions. */
export const isRecordReady = (record: CreateRecord): boolean =>
  (record.package.kind !== "world" || record.start !== undefined) &&
  !waitsForAnswer(record);

function missingBasics({ record, pkg }: DraftCheckOptions): RawIssue[] {
  const messages: string[] = [];
  const isWorld = record.package.kind === "world";
  if (!pkg.name?.trim())
    messages.push(
      "package.name is required; provide package: { id, name, language, kind, why }",
    );
  if (pkg.kind === undefined)
    messages.push(
      'package.kind is required ("world", "extension", or "plugin")',
    );
  if (!pkg.why?.trim())
    messages.push(
      "package.why is required (briefly state why this document is a world, extension, or plugin)",
    );
  if (!isWorld && !record.package.description?.trim())
    messages.push(
      `package.description is required when package.kind is "${record.package.kind}"`,
    );
  if (isWorld && record.start === undefined && !waitsForAnswer(record))
    messages.push(
      'missing "start": specify start: { item, from } pointing to the opening item, or add a blocking: true question if the document leaves the starting point undecided',
    );
  if (!isWorld && record.start !== undefined)
    messages.push(
      `only a world package can have "start"; omit "start" when package.kind is "${record.package.kind}"`,
    );
  const hasFnRuntime = record.items.some(
    ({ item }) => item.type === "runtime" && item.function !== undefined,
  );
  if (hasFnRuntime && !record.code)
    messages.push(
      'package has function runtime(s) but no "code"; submit the complete code/index.js in "code"',
    );
  if (record.code !== undefined) {
    if (isWorld)
      messages.push(
        'a world package cannot have "code"; omit "code" or set package.kind to "plugin" or "extension"',
      );
    else {
      const codeErr = validatePluginCode(record.code);
      if (codeErr) messages.push(codeErr);
    }
  }
  messages.push(
    ...examplesRequirementErrors(
      record.items,
      record.examples,
      record.package.kind,
    ),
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
  targetWorld?: LoadedPackage,
): RawIssue[] {
  const pluginWorld =
    record.package.kind === "plugin" ? targetWorld?.info?.id : undefined;
  return worldProblems(libraries, loaded, record.package.id)
    .filter(
      (p) =>
        !(
          record.package.kind === "world" &&
          record.start === undefined &&
          waitsForAnswer(record) &&
          p.file === GENERATED_PACKAGE_FILE &&
          p.field === "start" &&
          p.message === 'world package needs "start"'
        ),
    )
    .map((p) => {
      const issue = problemIssue(p, p.item);
      return pluginWorld && p.message.includes(`"${pluginWorld}#`)
        ? {
            ...issue,
            message: `${issue.message}; a general plugin cannot reference world "${pluginWorld}" — set package.kind to "extension" or remove it`,
          }
        : issue;
    });
}

/** Rows written for a plugin table have to fit one. */
function unfitRows(
  library: Library,
  options: DraftCheckOptions,
): { readonly issues: RawIssue[]; readonly material: ReadonlySet<string> } {
  const pkgId = options.record.package.id;
  const issues: RawIssue[] = [];
  const material = new Set<string>();
  for (const item of library.items.values()) {
    if (item.package !== pkgId || item.type !== "other") continue;
    if (item.definedBy !== undefined) continue;
    if (options.allowMaterial && options.isUntouched(item.id)) {
      material.add(item.id);
      continue;
    }
    const related = library.problems.filter(
      (p) => p.package === pkgId && p.item === item.id,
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
  pkg: LoadedPackage,
  library: Library,
  pkgId: string,
): RawIssue[] {
  return pkg.items.flatMap((item) => {
    if (item.type !== "thing" || !item.secret) return [];
    return Object.keys(item.stock).flatMap((rawHolder) => {
      const holder = resolveHolder(library, rawHolder, { from: pkgId });
      if (!holder.ok) return [];
      const who = library.items.get(holder.ref);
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

/** A plugin is not about the world passed along, but the model has read the secrets of that world, too. */
function secretsOfUnrelatedWorld(
  pkg: LoadedPackage,
  options: DraftCheckOptions,
  world: LoadedPackage | undefined,
): RawIssue[] {
  if (!world || options.record.package.kind !== "plugin") return [];
  const { last, record } = options;
  const lastRules = new Set(
    last?.items
      .filter(({ item }) => item.type === "rule" && item.secret !== true)
      .map(({ item }) => normalizeSentence(String(item.text ?? ""))) ?? [],
  );
  // What was there before cannot come from it; own secrets were already checked above.
  return exposedSecrets(pkg, options, [world], (leak, ruleId) => {
    if (!leak.foreign) return false;
    const id = leak.itemId ?? ruleId;
    if (id !== undefined) return !options.isUntouched(id);
    if (leak.sentence !== undefined)
      return !lastRules.has(normalizeSentence(leak.sentence));
    if (leak.field === "code") return !last || last.code !== record.code;
    return (
      !last ||
      (leak.field !== "name" && leak.field !== "description") ||
      last.package[leak.field] !== record.package[leak.field]
    );
  });
}

/** Later steps of an event list may name secrets: players see them only when they get there. */
function exposedSecrets(
  pkg: LoadedPackage,
  { record, pluginTypes }: DraftCheckOptions,
  extraSecrets: readonly LoadedPackage[],
  keep?: (leak: SecretNameLeak, ruleId?: string) => boolean,
): RawIssue[] {
  return findSecretNameLeaks(
    pkg,
    pluginTypes,
    extraSecrets,
    record.code,
  ).flatMap((leak) => {
    const rule =
      leak.sentence === undefined
        ? undefined
        : record.items.find(
            ({ item }) =>
              item.type === "rule" &&
              normalizeSentence(String(item.text ?? "")) ===
                normalizeSentence(leak.sentence!),
          );
    const ruleId =
      rule?.item.id !== undefined ? String(rule.item.id) : undefined;
    if (keep && !keep(leak, ruleId)) return [];
    const what = describeLeak(leak);
    const remedy = (holder?: string) =>
      leakRemedy(leak, "it", holder, pkg.info?.id);
    const message = leak.itemId
      ? `item "${leak.itemId}" field "${leak.field}" ${what}; ${remedy(`"${leak.itemId}"`)}`
      : leak.sentence === undefined
        ? `${leak.field === "code" ? CODE_FILE : `package.${leak.field}`} ${what}; ${remedy()}`
        : `public rule${ruleId ? ` "${ruleId}"` : ""} ${what}; ${remedy("the rule")}`;
    return [
      {
        itemId: leak.itemId ?? ruleId,
        file: leak.file,
        sentence: leak.sentence,
        message,
      },
    ];
  });
}
