/**
 * The rules of a plugin UI spec — the JSON file a package lists under
 * `contributes.ui` — written once. Static validation, installation and the
 * loader that serves `/api/ui-specs` all check a spec with
 * {@link pluginUiSpecIssues}, so a spec that passes `pnpm validate:plugin`
 * is not dropped in the game.
 */
import { z } from "zod";
import { sessionBridgeCapabilitySchema } from "./session-bridge.js";
import { PLUGIN_VIEW_ID_PATTERN } from "./view-mode.js";
import {
  PLUGIN_UI_COMPONENT_NAMES,
  SEGMENT_TEMPLATE_COMPONENT_NAMES,
} from "../types/plugin-ui.js";
import { STORY_LIMITS, storySegmentKinds } from "./story-output.js";
import {
  UI_SETTINGS_GROUPS,
  composerActionSpecSchema,
  messageActionSpecSchema,
  topbarStatusSpecSchema,
} from "../platform/ui-mounts.js";
import {
  sessionMessagesPropsSchema,
  sessionComposerPropsSchema,
  exitTransitionSchema,
  revealPolicySchema,
  revealPropsSchema,
} from "./catalog.js";

/** The newest `specVersion` this host understands. */
export const CURRENT_UI_SPEC_VERSION = 1;

/** Largest webview document a spec may embed. */
export const MAX_UI_WEBVIEW_BYTES = 512 * 1024;

const i18nTextSchema = z.union([z.string(), z.record(z.string(), z.string())]);
/** Value-to-label expressions share one shape in validation and rendering. */
export const uiMapDirectiveSchema = z.strictObject({
  $map: z.unknown(),
  labels: z.record(z.string(), i18nTextSchema),
  fallback: z.unknown().optional(),
});

const filterItemsSchema = z.union([
  z.strictObject({ $state: z.string().startsWith("/") }),
  z.strictObject({ $item: z.string() }),
  z.strictObject({ $bindState: z.string().startsWith("/") }),
  z.strictObject({ $bindItem: z.string() }),
]);

const componentNameSchema = z.enum(PLUGIN_UI_COMPONENT_NAMES, {
  error: (issue) =>
    `unknown component ${typeof issue.input === "string" ? issue.input : JSON.stringify(issue.input)}; use a component name from docs/reference/ui-components.md`,
});

const STATE_PATH_MESSAGE =
  'must be an absolute state path string such as "/entries", or { "$item": "field" } inside another repeat';

const actionBindingSchema = z.looseObject({
  action: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
  confirm: z.unknown().optional(),
  onSuccess: z.unknown().optional(),
  onError: z.unknown().optional(),
  preventDefault: z.boolean().optional(),
});
const actionBindingListSchema = z.union([
  actionBindingSchema,
  z.array(actionBindingSchema).min(1),
]);

/**
 * One node of a declarative view. Props and expressions stay open; the
 * component vocabulary is closed, because a package cannot add a component.
 */
const uiViewNodeSchema: z.ZodType = z.lazy(() =>
  z
    .looseObject({
      component: componentNameSchema.optional(),
      type: componentNameSchema.optional(),
      props: z.record(z.string(), z.unknown()).optional(),
      children: z.array(uiViewNodeSchema).optional(),
      slots: z.record(z.string(), z.array(uiViewNodeSchema)).optional(),
      on: z.record(z.string(), actionBindingListSchema).optional(),
      watch: z.record(z.string(), actionBindingListSchema).optional(),
      repeat: z
        .looseObject({
          statePath: z.union(
            [
              z.string().startsWith("/", { message: STATE_PATH_MESSAGE }),
              z.strictObject({ $item: z.string().min(1) }),
            ],
            { error: STATE_PATH_MESSAGE },
          ),
          key: z.string().min(1).optional(),
        })
        .optional(),
      visible: z.unknown().optional(),
    })
    .superRefine((node, ctx) => {
      const name = node.component ?? node.type;
      if (name === "Reveal") {
        const props = revealPropsSchema
          .extend({
            revealKey: z.union([z.string().min(1).max(256), filterItemsSchema]),
          })
          .safeParse(node.props ?? {});
        if (!props.success)
          for (const issue of props.error.issues)
            ctx.addIssue({ ...issue, path: ["props", ...issue.path] });
        for (const field of ["on", "watch"] as const)
          if (node[field] !== undefined)
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: "Reveal is display-only; remove the action",
            });
      }
      if (name === "EntryList") {
        const policy = exitTransitionSchema
          .optional()
          .safeParse(node.props?.exitTransition);
        if (!policy.success)
          for (const issue of policy.error.issues)
            ctx.addIssue({
              ...issue,
              path: ["props", "exitTransition", ...issue.path],
            });
      }
      const sessionProps =
        name === "SessionMessages"
          ? sessionMessagesPropsSchema.safeParse(node.props ?? {})
          : name === "SessionComposer" || name === "SessionSnapshotsButton"
            ? sessionComposerPropsSchema.safeParse(node.props ?? {})
            : undefined;
      if (sessionProps && !sessionProps.success)
        for (const issue of sessionProps.error.issues)
          ctx.addIssue({ ...issue, path: ["props", ...issue.path] });
      if (name === "SessionSnapshotsButton")
        // json-render executes `watch` bindings on state changes: either field
        // could open the dialog without a real click, so neither is allowed.
        for (const field of ["on", "watch"] as const)
          if (node[field] !== undefined)
            ctx.addIssue({
              code: "custom",
              path: [field],
              message:
                "SessionSnapshotsButton only opens the host dialog from its own click; remove the action",
            });
      if ((node.component ?? node.type) === "FilterContainer") {
        const props = z
          .looseObject({
            items: filterItemsSchema,
            itemTemplate: uiViewNodeSchema,
            itemComponent: z.never().optional(),
            itemPropMap: z.never().optional(),
            itemLiteralProps: z.never().optional(),
          })
          .safeParse(node.props);
        if (!props.success)
          for (const issue of props.error.issues)
            ctx.addIssue({ ...issue, path: ["props", ...issue.path] });
        if (node.children || node.repeat || node.slots)
          ctx.addIssue({
            code: "custom",
            message:
              "FilterContainer renders props.itemTemplate for each item; use that subtree instead of children, slots or repeat",
          });
      }
      if (!node.component && !node.type)
        ctx.addIssue({
          code: "custom",
          path: ["component"],
          message:
            "a UI node needs a component; use a component name from docs/reference/ui-components.md",
        });
      if (node.component && node.type && node.component !== node.type)
        ctx.addIssue({
          code: "custom",
          path: ["type"],
          message:
            "component and type name different components; keep component only",
        });
    }),
);

/**
 * A UI spec as the author writes it. Unknown top-level keys are ignored, so
 * a newer spec field does not hide the panel on this host.
 */
export const pluginUiSpecSchema = z
  .looseObject({
    specVersion: z
      .number()
      .int()
      .min(1)
      .max(CURRENT_UI_SPEC_VERSION, {
        message: `unsupported specVersion (this host supports up to ${CURRENT_UI_SPEC_VERSION})`,
      })
      .optional(),
    id: z.string().min(1).optional(),
    label: i18nTextSchema.optional(),
    shortLabel: i18nTextSchema.optional(),
    description: i18nTextSchema.optional(),
    bridge: z.literal("session").optional(),
    composer: z.literal(false).optional(),
    capabilities: z
      .array(sessionBridgeCapabilitySchema)
      .max(5)
      .refine((values) => new Set(values).size === values.length, {
        message: "capabilities must be unique",
      })
      .optional(),
    icon: z.string().optional(),
    group: z.string().optional(),
    groupLabel: i18nTextSchema.optional(),
    groupOrder: z.number().optional(),
    navTarget: z.enum(["images"]).optional(),
    dataSource: z
      .looseObject({
        namespace: z.string().optional(),
        source: z.string().optional(),
        bindings: z
          .record(
            z.string().regex(/^[a-z][a-zA-Z0-9_]*$/),
            z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
          )
          .refine((bindings) => Object.keys(bindings).length <= 8, {
            message: "at most 8 bindings",
          })
          .optional(),
      })
      .optional(),
    emptyState: z
      .looseObject({ message: i18nTextSchema.optional() })
      .optional(),
    alwaysRender: z.boolean().optional(),
    surfaces: z
      .array(z.enum(["panel", "stage"]))
      .min(1)
      .optional(),
    webview: z
      .strictObject({
        root: z.string().min(1).optional(),
        entry: z.string().regex(/\.html$/, {
          message: "must reference a local .html document",
        }),
        height: z.number().int().min(80).max(800).optional(),
      })
      .optional(),
    reveal: revealPolicySchema.optional(),
    view: uiViewNodeSchema.optional(),
  })
  .superRefine((spec, ctx) => {
    walkSpec(spec, [], (at, key, value, parent) => {
      if (key === "$map") {
        const mapped = uiMapDirectiveSchema.safeParse(parent);
        if (!mapped.success)
          for (const issue of mapped.error.issues)
            ctx.addIssue({
              ...issue,
              path: [...at.slice(0, -1), ...issue.path],
            });
      }
      if (
        (key === "$item" || key === "$bindItem") &&
        typeof value === "string" &&
        value.startsWith("/")
      )
        ctx.addIssue({
          code: "custom",
          path: at,
          message: `${JSON.stringify(value)} must not start with a slash; write the item's field name (${JSON.stringify(value.slice(1))})`,
        });
    });
    if (spec.webview !== undefined) {
      const webviewPaths: Array<readonly ["root" | "entry", string]> = [
        ["entry", spec.webview.entry],
        ...(spec.webview.root !== undefined
          ? ([["root", spec.webview.root]] as const)
          : []),
      ];
      for (const [field, value] of webviewPaths) {
        if (
          value.startsWith("/") ||
          value.includes("\\") ||
          /^[a-z]:/i.test(value) ||
          value.includes("\0") ||
          value.split("/").includes("..") ||
          !value.split("/").some((segment) => segment !== "." && segment !== "")
        )
          ctx.addIssue({
            code: "custom",
            path: ["webview", field],
            message: `webview.${field} must be a package-relative path without ..`,
          });
      }
    }
    const hasView = spec.view !== undefined && spec.view !== null;
    const hasWebview = spec.webview !== undefined && spec.webview !== null;
    if (
      hasWebview &&
      spec.bridge !== "session" &&
      (spec.dataSource?.source === "session.characters" ||
        spec.dataSource?.source === "session.characterSchema")
    )
      ctx.addIssue({
        code: "custom",
        path: ["dataSource", "source"],
        message:
          'webviews reading session character data must use bridge: "session" with consent and capability grants; only json-render views may read session.characters or session.characterSchema via dataSource.source',
      });
    if (
      spec.capabilities !== undefined &&
      (!hasWebview || spec.bridge !== "session")
    )
      ctx.addIssue({
        code: "custom",
        path: ["capabilities"],
        message: "capabilities require a webview with bridge: session",
      });
    if (spec.bridge && !hasWebview)
      ctx.addIssue({
        code: "custom",
        path: ["bridge"],
        message:
          "bridge applies to a webview; a json-render view reads its own plugin data through dataSource",
      });
    if (hasView && hasWebview)
      ctx.addIssue({
        code: "custom",
        path: ["webview"],
        message:
          "a UI spec declares either view or webview; remove one of them",
      });
    else if (!hasView && !hasWebview)
      ctx.addIssue({
        code: "custom",
        path: ["view"],
        message: "a UI spec declares either view or webview; add one of them",
      });
  });

const MAX_MATCH_ENTRIES = 16;

const oneOrList = <T extends z.ZodType>(item: T) =>
  z.union([item, z.array(item).min(1).max(MAX_MATCH_ENTRIES)]);

/**
 * Which committed story paragraphs a segment template draws: by segment
 * kind, by speaker (a character ID or the name as written), or both. Every
 * given key must match.
 */
export const segmentTemplateMatchSchema = z
  .strictObject({
    kind: oneOrList(z.enum(storySegmentKinds)).optional(),
    speaker: oneOrList(
      z.string().trim().min(1).max(STORY_LIMITS.speaker),
    ).optional(),
  })
  .refine((match) => match.kind !== undefined || match.speaker !== undefined, {
    message: "match needs kind, speaker or both",
  });

export type SegmentTemplateMatch = z.infer<typeof segmentTemplateMatchSchema>;

/** Where a UI spec is declared: a key of `contributes.ui`. */
export type PluginUiSpecSlot =
  | "right"
  | "message"
  | "view"
  | "segment"
  | "settingsSection"
  | "appPage"
  | "topbarStatus"
  | "composerAction"
  | "messageAction"
  | "messageBelow"
  | "window";

/** Spec fields a segment template cannot use: it only draws one paragraph. */
const SEGMENT_TEMPLATE_EXCLUDED_FIELDS = [
  "webview",
  "dataSource",
  "surfaces",
  "group",
  "groupLabel",
  "groupOrder",
  "shortLabel",
  "navTarget",
  "alwaysRender",
] as const;

const KNOWN_COMPONENTS: ReadonlySet<string> = new Set(
  PLUGIN_UI_COMPONENT_NAMES,
);
const SEGMENT_TEMPLATE_COMPONENTS: ReadonlySet<string> = new Set(
  SEGMENT_TEMPLATE_COMPONENT_NAMES,
);

export interface PluginUiSpecIssue {
  /** Optional package-relative source for static theme compilation. */
  readonly file?: string;
  /** JSON path inside the spec, such as `view.children[0].component`, or `(root)`. */
  readonly path: string;
  readonly message: string;
}

const COMPACT_SLOT_SCHEMAS = {
  topbarStatus: topbarStatusSpecSchema,
  composerAction: composerActionSpecSchema,
  messageAction: messageActionSpecSchema,
} as const;

const WEBVIEW_ROOT_SLOTS = new Set<PluginUiSpecSlot | undefined>([
  "view",
  "appPage",
  "window",
]);

function checkOwnerBindings(
  spec: unknown,
  ownerPluginId: string,
  issues: PluginUiSpecIssue[],
): void {
  walkSpec(spec, [], (at, key, value) => {
    if (
      (key === "pluginId" ||
        key === "sourcePlugin" ||
        key === "sourcePluginId") &&
      value !== ownerPluginId
    )
      issues.push({
        path: formatPath(at),
        message: `a UI binding must reference its owning plugin ${ownerPluginId}`,
      });
  });
}

function requireValidViewIdAndLabel(
  record: Readonly<Record<string, unknown>>,
  slotLabel: string,
  issues: PluginUiSpecIssue[],
): void {
  for (const field of ["id", "label"])
    if (record[field] === undefined)
      issues.push({
        path: field,
        message: `${field} is required in ${slotLabel}`,
      });
  if (typeof record.id === "string" && !PLUGIN_VIEW_ID_PATTERN.test(record.id))
    issues.push({
      path: "id",
      message: `id in ${slotLabel} must match ^[a-z][a-z0-9-]{0,63}$`,
    });
}

function rejectSessionOrSecretSource(
  record: Readonly<Record<string, unknown>>,
  message: string,
  issues: PluginUiSpecIssue[],
): void {
  const ds = record.dataSource as { source?: unknown } | undefined;
  if (
    typeof ds?.source === "string" &&
    (ds.source.startsWith("secrets") || ds.source.startsWith("session."))
  )
    issues.push({ path: "dataSource.source", message });
}

function settingsSectionIssues(
  record: Readonly<Record<string, unknown>>,
): PluginUiSpecIssue[] {
  const issues: PluginUiSpecIssue[] = [];
  requireValidViewIdAndLabel(record, "contributes.ui.settingsSection", issues);
  if (
    typeof record.sectionGroup !== "string" ||
    !(UI_SETTINGS_GROUPS as readonly string[]).includes(record.sectionGroup)
  )
    issues.push({
      path: "sectionGroup",
      message: `sectionGroup is required (${UI_SETTINGS_GROUPS.join(", ")})`,
    });
  if (record.webview !== undefined)
    issues.push({
      path: "webview",
      message: "webview is not valid in contributes.ui.settingsSection",
    });
  rejectSessionOrSecretSource(
    record,
    "settingsSection cannot bind secrets or session-scoped sources",
    issues,
  );
  return issues;
}

function appPageIssues(
  record: Readonly<Record<string, unknown>>,
): PluginUiSpecIssue[] {
  const issues: PluginUiSpecIssue[] = [];
  requireValidViewIdAndLabel(record, "contributes.ui.appPage", issues);
  rejectSessionOrSecretSource(
    record,
    "appPage cannot bind session-scoped dataSource sources",
    issues,
  );
  return issues;
}

const MESSAGE_BELOW_ROLES_SCHEMA = z
  .array(z.enum(["user", "assistant"]))
  .min(1)
  .max(2);
const MESSAGE_BELOW_KINDS_SCHEMA = z.array(z.string().min(1)).min(1).max(16);
const MESSAGE_BELOW_MAX_HEIGHT_SCHEMA = z.number().int().min(40).max(320);
const WINDOW_DEFAULT_WIDTH_SCHEMA = z.number().int().min(240).max(960);
const WINDOW_DEFAULT_HEIGHT_SCHEMA = z.number().int().min(180).max(720);

function checkOptionalField(
  record: Readonly<Record<string, unknown>>,
  field: string,
  schema: z.ZodTypeAny,
  message: string,
  issues: PluginUiSpecIssue[],
): void {
  if (record[field] === undefined) return;
  if (!schema.safeParse(record[field]).success) {
    issues.push({ path: field, message });
  }
}

function parseSchemaIssues(
  schema: z.ZodTypeAny,
  spec: unknown,
): PluginUiSpecIssue[] {
  const result = schema.safeParse(spec);
  return result.success
    ? []
    : result.error.issues.map((issue) => ({
        path: formatPath(issue.path) || "(root)",
        message: issue.message,
      }));
}

function messageBelowIssues(
  record: Readonly<Record<string, unknown>>,
): PluginUiSpecIssue[] {
  const issues: PluginUiSpecIssue[] = [];
  if (record.webview !== undefined)
    issues.push({
      path: "webview",
      message: "webview is not valid in contributes.ui.messageBelow",
    });
  checkOptionalField(
    record,
    "roles",
    MESSAGE_BELOW_ROLES_SCHEMA,
    'roles must be a non-empty list of "user" or "assistant"',
    issues,
  );
  checkOptionalField(
    record,
    "kinds",
    MESSAGE_BELOW_KINDS_SCHEMA,
    "kinds must be non-empty strings",
    issues,
  );
  checkOptionalField(
    record,
    "maxHeight",
    MESSAGE_BELOW_MAX_HEIGHT_SCHEMA,
    "maxHeight must be an integer between 40 and 320",
    issues,
  );
  const ds = record.dataSource as { source?: unknown } | undefined;
  if (typeof ds?.source === "string" && ds.source.startsWith("secrets"))
    issues.push({
      path: "dataSource.source",
      message: "messageBelow cannot bind secrets sources",
    });
  displayOnlyViewIssues(record.view, "a messageBelow card", issues);
  return issues;
}

function floatingWindowIssues(
  record: Readonly<Record<string, unknown>>,
): PluginUiSpecIssue[] {
  const issues: PluginUiSpecIssue[] = [];
  requireValidViewIdAndLabel(record, "contributes.ui.window", issues);
  if (
    record.windowScope !== undefined &&
    record.windowScope !== "session" &&
    record.windowScope !== "instance"
  )
    issues.push({
      path: "windowScope",
      message: 'windowScope must be "session" or "instance"',
    });
  checkOptionalField(
    record,
    "defaultWidth",
    WINDOW_DEFAULT_WIDTH_SCHEMA,
    "defaultWidth must be an integer between 240 and 960",
    issues,
  );
  checkOptionalField(
    record,
    "defaultHeight",
    WINDOW_DEFAULT_HEIGHT_SCHEMA,
    "defaultHeight must be an integer between 180 and 720",
    issues,
  );
  if (record.windowScope === "instance")
    rejectSessionOrSecretSource(
      record,
      "instance-scoped window cannot bind session-scoped dataSource sources",
      issues,
    );
  return issues;
}

function displayOnlyViewIssues(
  view: unknown,
  surfaceName: string,
  issues: PluginUiSpecIssue[],
): void {
  visitViewNodes(view, ["view"], (node, at) => {
    const field = node.component !== undefined ? "component" : "type";
    const name = node[field];
    if (
      typeof name === "string" &&
      KNOWN_COMPONENTS.has(name) &&
      !SEGMENT_TEMPLATE_COMPONENTS.has(name)
    )
      issues.push({
        path: formatPath([...at, field]),
        message: `${name} is not available in ${surfaceName}, which only displays; use one of ${SEGMENT_TEMPLATE_COMPONENT_NAMES.join(", ")}`,
      });
    for (const actionField of ["on", "watch"])
      if (node[actionField] !== undefined)
        issues.push({
          path: formatPath([...at, actionField]),
          message: `${surfaceName} is display-only; remove the action`,
        });
  });
}

/**
 * Everything wrong with an authored UI spec. Besides the schema: every
 * plugin binding names its owner (cross-plugin data goes through kernel
 * views), and `$item` / `$bindItem` name a field of the current item, never
 * a state path.
 */
export function pluginUiSpecIssues(
  spec: unknown,
  ownerPluginId: string,
  slot?: PluginUiSpecSlot,
): PluginUiSpecIssue[] {
  if (
    slot === "topbarStatus" ||
    slot === "composerAction" ||
    slot === "messageAction"
  ) {
    const issues = parseSchemaIssues(COMPACT_SLOT_SCHEMAS[slot], spec);
    checkOwnerBindings(spec, ownerPluginId, issues);
    return issues;
  }
  const issues = parseSchemaIssues(pluginUiSpecSchema, spec);
  if (spec && typeof spec === "object" && !Array.isArray(spec)) {
    const record = spec as Record<string, unknown>;
    const webview = record.webview;
    if (
      !WEBVIEW_ROOT_SLOTS.has(slot) &&
      webview &&
      typeof webview === "object" &&
      "root" in webview
    )
      issues.push({
        path: "webview.root",
        message: "webview.root is only valid in contributes.ui.view",
      });
    if (slot === "view") {
      requireValidViewIdAndLabel(record, "contributes.ui.view", issues);
      for (const field of [
        "surfaces",
        "group",
        "groupLabel",
        "groupOrder",
        "shortLabel",
        "navTarget",
      ])
        if (record[field] !== undefined)
          issues.push({ path: field, message: "not valid in a view" });
    } else if (record.bridge !== undefined) {
      issues.push({
        path: "bridge",
        message: "bridge is only valid in contributes.ui.view",
      });
    }
    if (slot !== "view" && record.capabilities !== undefined)
      issues.push({
        path: "capabilities",
        message: "capabilities are only valid in contributes.ui.view",
      });
    if (slot !== "view" && record.composer !== undefined)
      issues.push({
        path: "composer",
        message: "composer is only valid in contributes.ui.view",
      });
    if (slot === "segment") issues.push(...segmentTemplateIssues(record));
    if (slot === "settingsSection")
      issues.push(...settingsSectionIssues(record));
    if (slot === "appPage") issues.push(...appPageIssues(record));
    if (slot === "messageBelow") issues.push(...messageBelowIssues(record));
    if (slot === "window") issues.push(...floatingWindowIssues(record));
    const sessionWidgets = new Set<string>();
    visitViewNodes(record.view, ["view"], (node, at, repeated) => {
      const field = node.component !== undefined ? "component" : "type";
      const name = node[field];
      if (
        name !== "SessionMessages" &&
        name !== "SessionComposer" &&
        name !== "SessionSnapshotsButton"
      )
        return;
      const path = formatPath([...at, field]);
      if (slot !== "view" || record.webview !== undefined)
        issues.push({
          path,
          message: `${name} is only available in a live declarative contributes.ui.view`,
        });
      if (repeated)
        issues.push({
          path,
          message: `${name} cannot be repeated or placed in an item template`,
        });
      const props = sessionMessagesPropsSchema.safeParse(node.props ?? {});
      const key =
        name === "SessionComposer" || name === "SessionSnapshotsButton"
          ? name
          : `${name}:${props.success ? props.data.content : "story"}`;
      if (sessionWidgets.has(key))
        issues.push({
          path,
          message: `only one ${key} is allowed in a view`,
        });
      sessionWidgets.add(key);
    });
  }
  checkOwnerBindings(spec, ownerPluginId, issues);
  return issues;
}

/**
 * A segment template is display-only: a `match`, a view of display
 * components, and no actions.
 */
function segmentTemplateIssues(
  record: Readonly<Record<string, unknown>>,
): PluginUiSpecIssue[] {
  const issues: PluginUiSpecIssue[] = [];
  if (record.match === undefined)
    issues.push({
      path: "match",
      message: "match is required in contributes.ui.segment",
    });
  else {
    const match = segmentTemplateMatchSchema.safeParse(record.match);
    if (!match.success)
      for (const issue of match.error.issues)
        issues.push({
          path: formatPath(["match", ...issue.path]),
          message: issue.message,
        });
  }
  for (const field of SEGMENT_TEMPLATE_EXCLUDED_FIELDS)
    if (record[field] !== undefined)
      issues.push({
        path: field,
        message: "not valid in a segment template",
      });
  displayOnlyViewIssues(record.view, "a segment template", issues);
  return issues;
}

/** Every node of a view tree, including FilterContainer item templates. */
function visitViewNodes(
  node: unknown,
  at: (string | number)[],
  visit: (
    node: Record<string, unknown>,
    at: (string | number)[],
    repeated: boolean,
  ) => void,
  repeated = false,
): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const record = node as Record<string, unknown>;
  repeated = repeated || record.repeat !== undefined;
  visit(record, at, repeated);
  if (Array.isArray(record.children))
    for (const [index, child] of record.children.entries())
      visitViewNodes(child, [...at, "children", index], visit, repeated);
  if (record.slots && typeof record.slots === "object")
    for (const [name, children] of Object.entries(record.slots))
      if (Array.isArray(children))
        for (const [index, child] of children.entries())
          visitViewNodes(child, [...at, "slots", name, index], visit, repeated);
  const props = record.props as Record<string, unknown> | undefined;
  if (props && typeof props === "object")
    visitViewNodes(
      props.itemTemplate,
      [...at, "props", "itemTemplate"],
      visit,
      true,
    );
}

function formatPath(path: readonly PropertyKey[]): string {
  return path
    .map((segment, index) =>
      typeof segment === "number"
        ? `[${segment}]`
        : `${index ? "." : ""}${String(segment)}`,
    )
    .join("");
}

function walkSpec(
  value: unknown,
  at: (string | number)[],
  visit: (
    at: (string | number)[],
    key: string,
    value: unknown,
    parent: Record<string, unknown>,
  ) => void,
): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      walkSpec(item, [...at, index], visit);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    const child = [...at, key];
    visit(child, key, item, value as Record<string, unknown>);
    // Label keys and locale keys are data, never bindings or directives.
    if (key !== "labels" || !Object.hasOwn(value, "$map"))
      walkSpec(item, child, visit);
  }
}
