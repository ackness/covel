import type {
  I18nText,
  Session as SharedSession,
  WorldDataImportNotice,
  WorldDimensions,
} from "@covel/shared";
import type { WorldPublicContent } from "@covel/shared/world-content";

export type {
  PluginDetail,
  PluginLoadError,
  PluginSummary,
  PluginRpcRequest,
  PluginRpcResponse,
  SessionStatus,
  SetupRuntimeState,
  SseEnvelope,
  WorldPluginPlan,
} from "@covel/shared";

// -- Shared API types

export interface WorldRecord {
  id: string;
  name: I18nText;
  description: I18nText;
  lore?: I18nText;
  locale?: string;
  tags?: string[];
  dimensions?: WorldDimensions;
  /** Immutable v2 world revision ID currently published for this world. */
  currentRevisionId?: string;
  /**
   * Public content payload returned by `return-only` AI generation for
   * browser-only worlds; preserved on save and revision.
   */
  publicContent?: WorldPublicContent;
  /** Non-blocking reverse-reference warnings returned by `PATCH /api/worlds/:id`. */
  reverseReferenceWarnings?: readonly WorldDataImportNotice[];
  /** World metadata, including storage/source labels used by the world list. */
  metadata?: {
    source?: string;
    /** Preferred initial `GameViewMode` for new sessions (e.g. "stage"). */
    defaultViewMode?: string;
    [key: string]: unknown;
  };
  createdAt: string;
  updatedAt?: string;
  /** Current package files differ from the version imported into this record. */
  updateAvailable?: boolean;
}

/**
 * A world as the list endpoint and the session store hold it: enough to paint
 * a card, a title or a header. `lore` and `dimensions` come from the full
 * record (`getWorld`, or `useWorldRecord` in a component).
 */
export type WorldSummary = Omit<
  WorldRecord,
  "lore" | "dimensions" | "publicContent" | "reverseReferenceWarnings"
>;

export type GeneratedWorldSaveTarget =
  "server-file" | "server-store" | "return-only";

export interface SessionRecord extends Omit<
  SharedSession,
  "worldId" | "incarnation"
> {
  readonly worldId: string;
  /** Bound immutable v2 world revision ID (when bound). */
  readonly worldRevisionId?: string;
  /** Server-issued identity; browser-local records use workspace ownership. */
  readonly incarnation?: string;
  readonly activeNodeId?: string | null;
  readonly branchEpoch?: number;
}

/**
 * Strictly public projection of a session's bound world revision `R`, with
 * `loreOverride` applied and zero narrator/hidden content.
 */
export interface BoundWorldProjection {
  readonly id: string;
  readonly worldRevisionId: string;
  readonly name: string;
  readonly description: string;
  readonly lore: string;
  readonly tags?: readonly string[];
  readonly locale: string;
  readonly cover?: string;
  readonly accentColor?: string;
  readonly themeMusic?: string;
}

/**
 * `GET /api/sessions/:id/view` payload carrying the bound revision ID (on both
 * `session.worldRevisionId` and top-level `worldRevisionId`) plus the session's
 * immutable public `boundWorld` projection.
 */
export type SessionViewSnapshot = Omit<
  import("@covel/shared").SessionSnapshot,
  "session"
> & {
  readonly session: import("@covel/shared").SessionSnapshot["session"] & {
    readonly worldRevisionId?: string;
  };
  readonly worldRevisionId?: string;
  readonly boundWorld?: BoundWorldProjection;
};

/**
 * `POST /api/sessions` response: the created session plus its one-time owner
 * token. The token is returned exactly once (only its hash is persisted
 * server-side) and hosted tiers require it on every follow-up call — the client
 * strips it here and stashes it in the session-credential store, so it never
 * reaches the stored `SessionRecord` that read endpoints return.
 */
export type SessionCreateOptions = Pick<
  import("@covel/shared").CreateSessionRequest,
  "autoAdvanceLimit" | "seatRole" | "saveName"
> & {
  /** Selected plugin pack ID so `explicit-only` packs apply server-side. */
  packId?: string;
};

export interface SessionCreateResponse extends SessionRecord {
  ownerToken: string;
  readonly incarnation: string;
  /** World data the session started without, such as a pending plugin's. */
  readonly worldDataNotices?: readonly import("@covel/shared").WorldDataImportNotice[];
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "system" | "user" | "assistant";
  content: string;
  turnId?: string;
  runtimeId?: string;
  /** Runtime kind (e.g. "story", "plugin") - used to filter display on restore. */
  kind?: string;
  block?: Record<string, unknown>;
  operationFailures?: import("@covel/shared").StoryOperationFailures;
  /** A story message's segments, with resolved speakers. */
  segments?: readonly import("@covel/shared").StoryMessageSegment[];
  /** On a player's message: the resolved actions it carried. */
  actions?: readonly import("@covel/shared").TurnAction[];
  createdAt: string;
}

export interface PresetSummary {
  reasoningEffort?: import("@covel/shared").ReasoningEffort;
  id: string;
  name: string;
  provider: string;
  source?: string;
  account?: string;
  credentialSource?: import("@covel/shared/platform").ProviderSourceCredentialStatus;
  model: string;
  enabled: boolean;
  isDefault: boolean;
  scope: string;
  /** Effective baseUrl (preset override --> provider default). Undefined if provider not registered. */
  baseUrl?: string;
  /** Effective protocol (openai-chat/anthropic/...). Undefined if unresolvable. */
  protocol?: string;
  /** Slot IDs whose presetId resolves here (e.g. ["default","fast"]). */
  slotBindings?: string[];
  capability?: import("./llm.js").ModelCapabilityInfo;
  /** Server projection for this exact custom connection; absent while unknown. */
  serverCredentialsAvailable?: boolean;
  parameterOverrides?: import("./model-settings.js").ModelParameterOverrides;
}

/** Effective runtime completion policy returned by discovery APIs. */
export interface TurnCompletionSummary {
  mode: "await" | "detached";
  /** The next player action waits for the detached job. */
  settle?: boolean;
  maxSettleWaitMs?: number;
  /** Maximum time the detached job may wait before it starts. */
  maxQueueMs?: number;
  maxExecutionMs?: number;
}

export type WorldDataPreflightDiagnosticLevel = "info" | "warning" | "error";

export interface WorldDataPreflightDiagnostic {
  publicLabel?: string;
  level: WorldDataPreflightDiagnosticLevel;
  sourceId?: string;
  path?: string;
  schema?: string;
  pointer?: string;
  message: string;
  /** Set on a finding the getting-ready screen reports on its own. */
  code?:
    | "convention-collision"
    | "dimension-provider-missing"
    | "dimension-reference"
    | "receiver-missing"
    | "receiver-ambiguous"
    | "receiver-excluded"
    | "receiver-approval-required"
    | "unclaimed-data-source";
}

export interface WorldDataPreflightTarget {
  kind: "plugin-data" | "lorebook" | "character" | "media-index" | string;
  target: string;
  sourceId: string;
  pluginId?: string;
  namespace?: string;
  key?: string;
}

export interface WorldDataPreflightResponse {
  imported: boolean;
  diagnostics: WorldDataPreflightDiagnostic[];
  planned: number;
  targets: WorldDataPreflightTarget[];
  worldRevisionId?: string;
}
