import type { Failure, Json, ReadableBlock } from "#kernel";

export type SchemaNode = {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: Json;
  enum?: Json[];
  const?: Json;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  anyOf?: SchemaNode[];
  oneOf?: SchemaNode[];
  additionalProperties?: boolean | SchemaNode;
  player?: boolean;
  grows?: boolean;
};

/** What the server and the page say to each other. Everything is already in the reader's language. */

export type Choice = { id: string; title: string; summary: string; problem?: string };
export type GameplayPackView = { id: string; title: string; summary: string; main: string; plugins: string[] };
export type WorldEditorState = {
  slug: string;
  version: string;
  language: string;
  languages: string[];
  title: string;
  summary: string;
  main: string;
  first?: string;
  theme?: string;
  plugins: string[];
  settings: Record<string, Record<string, Json>>;
  schemas: Record<string, SchemaNode>;
};

export type DirectProviderType = "openai-compatible" | "openai" | "anthropic" | "google" | "vercel";
export type ProviderType = DirectProviderType | "plugin";
export type ProviderCapability = "text" | "decision" | "image" | "speech" | "transcribe";
export type ProviderPluginProtocol = "openai-responses" | "openai-chat" | "anthropic" | "google";

export type PermissionStatus = "trusted" | "untrusted" | "changed";
type PluginSlot = "main" | "combat";

export type HostPluginHttpPermission = { origin: string; methods: string[] };
export type HostPluginPermissionsView = {
  secrets?: boolean;
  http?: HostPluginHttpPermission[];
  loopback?: { path: string; ports: number[] };
};
export type HostPluginProviderView = {
  id: string;
  label: string;
  protocol: ProviderPluginProtocol;
  baseUrl: string;
  capabilities: ProviderCapability[];
  defaultModels: string[];
};

export type ExternalPluginPermission = {
  id: string;
  title: string;
  summary: string;
  pack: string;
  scope?: "game" | "host";
  slot?: PluginSlot;
  uses: string[];
  sensitive: string[];
  hostPermissions?: HostPluginPermissionsView;
  provider?: HostPluginProviderView;
  status: PermissionStatus;
  digest?: string;
  problem?: string;
  editable?: boolean;
};

export type ProviderAuthMethodView = {
  id: string;
  kind: "oauth" | "device" | "import";
  label: string;
  description?: string;
  inputPlaceholder?: string;
};

export type ProviderAccountView = {
  id: string;
  label: string;
  status: "ready" | "expiring" | "needs_reauth";
  isDefault: boolean;
  email?: string;
  plan?: string;
  expiresAt?: string;
  updatedAt?: string;
};

export type ProviderUsageWindowView = {
  name: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: string;
};

export type ProviderUsageView = {
  summary: string;
  plan?: string;
  limitReached?: boolean;
  windows: ProviderUsageWindowView[];
};

export type ProviderPluginView = {
  pluginId: string;
  sourceId: string;
  providerId: string;
  title: string;
  label: string;
  protocol: ProviderPluginProtocol;
  baseUrl: string;
  capabilities: ProviderCapability[];
  defaultModels: string[];
  authMethods: ProviderAuthMethodView[];
  accounts: ProviderAccountView[];
  ready: boolean;
  problem?: string;
};

export type InstalledPackView = {
  slug: string;
  title: string;
  kinds: ("world" | "extension" | "theme" | "plugin")[];
  pluginId?: string;
  source: { kind: "zip" | "github" | "catalog"; name?: string; owner?: string; repo?: string; ref?: string; subpath?: string; catalogUrl?: string; entryId?: string };
  installedAt: string;
  updatedAt: string;
  archiveSha256: string;
  pluginDigest?: string;
};

export type CatalogPackView = {
  id: string;
  key?: string;
  title: string;
  summary: string;
  version?: string;
  kind?: string;
  installable: boolean;
};

export type TrustedSourcesView = { defaults: string[]; custom: string[]; all: string[] };

export type ModelProviderView = {
  name: string;
  type: ProviderType;
  url: string;
  hasKey: boolean;
  keySource: "env" | "file" | "plugin" | "none";
  plugin?: string;
  account?: string;
};

export type ReasoningEffort = "provider-default" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelParamsView = {
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stopSequences?: string[];
};

export type CacheMode = "auto" | "implicit" | "anthropic" | "none";

export type PriceTierView = {
  aboveTokens: number;
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
};

export type ModelPriceView = {
  input: number;
  output: number;
  cached?: number;
  cacheWrite?: number;
  tiers?: PriceTierView[];
};

export type ModelSpecView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  compactCapTokens?: number;
  cacheMode?: CacheMode;
};

export type ModelCatalogHintView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  compactCapTokens?: number;
  cacheMode?: CacheMode;
  autoCompactAtChars?: number;
  price?: ModelPriceView;
  specSource?: "manual" | "catalog";
  priceSource?: "manual" | "catalog";
};

export type DiscoveredModelDetailView = {
  contextTokens?: number;
  maxOutputTokens?: number;
  price?: ModelPriceView;
};

export type ConnectionDiagnosticsView = {
  protocol: DirectProviderType;
  cacheMode: Exclude<CacheMode, "auto">;
  usageReported: boolean;
  cacheReported: boolean;
  catalogMatch?: boolean;
  contextTokens?: number;
};

export type ModelsView = {
  providers: ModelProviderView[];
  text: Record<string, string>;
  params?: Record<string, ModelParamsView>;
  specs?: Record<string, ModelSpecView>;
  prices?: Record<string, ModelPriceView>;
  catalogHints?: Record<string, ModelCatalogHintView>;
};

export type NetworkView = {
  proxyUrl: string;
  noProxy: string[];
  useEnv: boolean;
  hasAuth: boolean;
  effectiveSource: "config" | "env" | "none";
  envProxy?: string;
  envWarning?: string;
};

export type PublicModelsView = {
  custom?: boolean; relay?: boolean;
  allowed: { url: string; type: DirectProviderType }[]; rev?: string;
  active?: { type: DirectProviderType; url: string; model: string; hasKey: boolean; params?: ModelParamsView };
};

export type DebugRetentionView = { days: number; maxRecords: number };
export type DebugCallDetailView = { messages?: { role: string; text: string }[]; tools?: string[]; reasoning?: string; output?: string };
export type DebugCallView = {
  id: number; time: string; game: string; step: number; purpose: string; model: string;
  ok: boolean; error?: string; input: number; cached: number; cacheWrite?: number; output: number; cacheShare: number; cacheReported?: boolean; ms: number; cost?: number;
  detail?: DebugCallDetailView;
};
export type DebugReportView = {
  calls: DebugCallView[]; games: string[]; retention: DebugRetentionView; file: boolean;
  totals: { calls: number; failed: number; input: number; cached: number; cacheWrite?: number; output: number; cacheShare: number; ms: number; reportedCalls?: number; pricedCalls?: number; cost?: number };
};

export type ThemeSettingTarget = { cssVar: string; attr?: undefined } | { attr: string; cssVar?: undefined };

export type ThemeSettingUnit = "" | "px" | "rem" | "em" | "%";

export type ThemeSettingMeta = (
  | { type: "boolean"; default: boolean }
  | { type: "number"; default: number; min: number; max: number; step?: number; unit?: ThemeSettingUnit }
  | { type: "enum"; options: string[]; default: string; optionLabels?: Record<string, string> }
  | { type: "color"; default: string }
) & {
  label: string;
  description?: string;
} & ThemeSettingTarget;

export type ForkedFrom = { game: string; step: number };

export type GameSummary = { id: string; world: string | null; time: string; title?: string; forkedFrom?: ForkedFrom };
export type StudioSummary = { id: string; slug: string; kind: "world" | "theme" | "plugin"; title: string; time: string; sourceSlug?: string };

export type ForkGameResponse = { id: string; world: string; title: string; forkedFrom: ForkedFrom };

export type HistoryEpisode = { depth: 1 | 2; from: number; until: number; text: string };
export type HistoryHit = { turn: number; score: number; player?: string; snippet: string };
export type HistoryTurnView = { turn: number; player?: string; story: string };
export type HistorySearchResult = {
  totalTurns: number;
  episodes: HistoryEpisode[];
  totalHits: number;
  nextCursor: number | null;
  hits: HistoryHit[];
};
export type HistoryExpandResult = {
  totalTurns: number;
  from: number;
  until: number;
  turns: HistoryTurnView[];
};

export type BuildInfo = {
  version: string;
  commit?: string;
  repository: string;
  shellVersion?: string;
  runtimeSource?: "bundled" | "updated";
  dataDir?: string;
  canOpenDataDir?: boolean;
};

export type ReleaseNotes = {
  total: number;
  versions: string[];
  items: { category: string; area?: string; summary: string; details: string[]; version: string; pr?: number }[];
};

export type UpdateStatusView = {
  ignoredVersion?: string;
  downloadedBytes?: number;
  channel: "github" | "custom";
  customUrl?: string;
  state: "idle" | "checking" | "up_to_date" | "available" | "downloading" | "ready" | "error";
  currentVersion: string;
  currentCommit?: string;
  shellVersion?: string;
  dataDir?: string;
  latestVersion?: string;
  latestCommit?: string;
  releaseUrl?: string;
  canApply?: boolean;
  canApplyFull?: boolean;
  canConfigureChannel?: boolean;
  requiresShellUpgrade?: boolean;
  downloadBytes?: number;
  fullBytes?: number;
  reusedLayers?: string[];
  appliedMode?: "incremental" | "full";
  error?: string;
  checkedAt?: string;
};

export type Start = {
  texts: Record<string, string>;
  /** The languages this page is translated into; stories can be told in any other as well. */
  languages: string[];
  themes: { id: string; title: string; modes: ("dark" | "light")[]; editable?: boolean; settings?: Record<string, ThemeSettingMeta> }[];
  worlds: (Choice & { cover?: string; cast?: { name: string; image: string }[]; theme?: string; style?: string; themeSettings?: Record<string, string | number | boolean>; main?: string; plugins?: string[]; editable?: boolean; languages?: string[]; extensions: Choice[] })[];
  gameplayPacks: GameplayPackView[];
  /** Newest first. */
  games: GameSummary[];
  hasModel: boolean;
  hasSpeech: boolean;
  hasTranscribe: boolean;
  hasImage: boolean;
  models: Record<string, string>;
  modelConfig: ModelsView;
  modelConfigError?: string;
  providerPlugins?: ProviderPluginView[];
  network: NetworkView;
  canEditModels: boolean;
  sharedModels: boolean;
  canDebug?: boolean;
  build: BuildInfo;
  canCheckUpdates?: boolean;
  publicMode?: boolean;
  publicBuild?: { repository: string; commit?: string };
  publicModels?: PublicModelsView;
  plugins: (Choice & { labels: Record<string, string>; playerSettings?: SchemaNode; slot?: PluginSlot })[];
  permissions: ExternalPluginPermission[];
  canEditPermissions: boolean;
  installedPacks: InstalledPackView[];
  trustedSources: TrustedSourcesView;
  canInstallPacks: boolean;
  canAuthorWorlds?: boolean;
  studioSessions?: StudioSummary[];
};

export type Branch = { seq: number; turn: number; time: string; preview: string; active: boolean };

export type ReplyVersion = {
  seq: number;
  target: number;
  said?: string;
  texts: string[];
};

export type ViewBlock = { plugin: string; block: ReadableBlock };

export type ShownStep = {
  seq: number;
  parent: number | null;
  /** The id the page gave its request, so it knows that this one arrived even when the answer got lost. */
  request?: string;
  /** What the player typed, if they did. */
  said?: string;
  /** `story` is prose; everything else is a message of the game. */
  shows: { block: ReadableBlock; story: boolean }[];
  /** Optional scrubbed narrator reasoning captured for this step. */
  reasoning?: string;
  /** Present only when this reply has sibling versions sharing the same parent turn. */
  versions?: ReplyVersion[];
};

export type NarrationPhase = "generating_story" | "settling";
export type ScreenEvent =
  | { type: "removed" }
  | { type: "idle" }
  /** The whole game: when a page connects, and after going back. */
  | { type: "screen"; steps: ShownStep[]; phase?: NarrationPhase }
  | { type: "step"; step: ShownStep }
  | { type: "preview"; text: string }
  | { type: "reasoning"; text: string }
  /** Drop the uncommitted draft immediately. A queued write can start before views arrive. */
  | { type: "discard"; request?: string }
  /** Progress only. The draft is still uncommitted in either phase. */
  | { type: NarrationPhase }
  | { type: "failed"; error: Failure }
  /** Comes when the game has nothing left to do, so it is the player's turn. */
  | {
      type: "views";
      status: ViewBlock[];
      panel: ViewBlock[];
      focus: ViewBlock[];
      /** What they could say, never together with a focus. */
      ideas: ViewBlock[];
      /** Current scene backdrop and present cast cards from `view@1` `place: "scene"`. */
      scene: ViewBlock[];
      undo: boolean;
      branches: Branch[];
      main: string | null;
      canPropose: boolean;
      canSearchHistory?: boolean;
      relationsPlugin?: string;
      on: string[];
      extensions: string[];
      /** Current values of player-editable settings for active plugins. */
      settings?: Record<string, Record<string, Json>>;
      /** The newest step; a call names it, so a click on an old screen does nothing. */
      seen: number;
    };
