import {
  localizedWorldText,
  playerVisibleLore,
  projectStoryOperationFailures,
  storyCuesSchema,
  storyMessageSegmentSchema,
} from "@covel/shared";
import { sessionSaveName } from "@covel/shared/session";
import { z } from "zod";
import type {
  CharacterRecord,
  LogicalTurnLedgerRecord,
  MessageRecord,
  PlayerInputRecord,
  PluginDataRecord,
  SessionRecord,
  WorldRecord,
} from "../types.js";
import {
  archiveBlockSchema,
  parseOptional,
  projectArchiveBlock,
  record,
} from "./blocks.js";
import {
  archivePluginStateSchema,
  projectArchivePluginState,
} from "./plugin-state.js";

const text = z.string();
const playerValue = z.union([text, z.boolean(), z.number()]);
const actionSchema = z.object({
  kind: text,
  seatId: text,
  actorId: text.optional(),
  text: text.optional(),
  interaction: z
    .object({
      type: z.enum(["form", "choice", "confirmation"]),
      turnId: text,
      interactionId: text,
    })
    .optional(),
});
const messageSchema = z.object({
  id: text,
  role: z.enum(["user", "assistant"]),
  content: text,
  createdAt: text,
  turnId: text.optional(),
  kind: z.enum(["story", "plugin", "plugin-message"]).optional(),
  runtimeId: text.optional(),
  segments: storyMessageSegmentSchema.array().optional(),
  cues: storyCuesSchema.optional(),
  block: archiveBlockSchema.optional(),
  operationFailures: z
    .object({ count: z.number().int().positive() })
    .optional(),
  actions: actionSchema.array().optional(),
});
const inputSchema = z.object({
  id: text,
  turnId: text,
  interactionId: text,
  createdAt: text,
  values: z.record(text, playerValue),
});
const characterSchema = z.object({
  id: text,
  name: text,
  aliases: text.array().optional(),
  type: text,
  description: text.optional(),
  createdAt: text,
  updatedAt: text,
});
const worldSchema = z.object({
  id: text,
  name: text,
  description: text,
  lore: text.optional(),
  tags: text.array().optional(),
  createdAt: text,
  updatedAt: text.optional(),
});
const turnSchema = z.object({
  id: text,
  firstAt: text,
  lastAt: text,
});

export const playerArchiveSchema = z.object({
  format: z.literal("covel-player-archive"),
  schemaVersion: z.literal(1),
  exportedAt: text,
  session: z.object({
    id: text,
    worldId: text.optional(),
    status: z.enum(["active", "paused", "ended"]),
    phase: z.enum(["setup", "playing"]),
    locale: text,
    activePlugins: text.array(),
    completedPlayerTurns: z.number().int().nonnegative(),
    createdAt: text,
    updatedAt: text,
    metadata: z.object({ saveName: text.optional() }),
  }),
  world: worldSchema.nullable(),
  characters: characterSchema.array(),
  messages: messageSchema.array(),
  playerInputs: inputSchema.array(),
  turns: turnSchema.array(),
  completedPlayerTurns: z.array(
    z.object({ logicalTurnId: text, completedAt: text }),
  ),
  pluginState: archivePluginStateSchema.array(),
});
export type PlayerArchive = z.infer<typeof playerArchiveSchema>;

type ArchiveMessage = z.infer<typeof messageSchema>;
type ArchiveBlock = NonNullable<ArchiveMessage["block"]>;
type Interaction = Extract<ArchiveBlock, { type: "interaction" }>;

function projectMessage(row: MessageRecord): ArchiveMessage | undefined {
  const meta = record(row.metadata);
  const turnId = parseOptional(text, meta.turnId);
  const common = {
    id: row.id,
    content: row.content,
    createdAt: row.createdAt,
    ...(turnId !== undefined ? { turnId } : {}),
  };
  if (row.role === "user") {
    const actions = Array.isArray(meta.actions)
      ? meta.actions.flatMap((action: unknown) => {
          if (record(action).source !== "player") return [];
          const parsed = parseOptional(actionSchema, action);
          return parsed ? [parsed] : [];
        })
      : [];
    return { ...common, role: "user", ...(actions.length ? { actions } : {}) };
  }
  if (row.role !== "assistant") return undefined;
  const kind = meta.kind;
  if (
    kind !== "story" &&
    kind !== "plugin" &&
    kind !== "plugin-message" &&
    kind !== undefined
  )
    return undefined;
  const block =
    meta.block !== undefined
      ? projectArchiveBlock(meta.block, turnId)
      : undefined;
  const runtimeId = parseOptional(text, meta.runtimeId);
  const segments =
    kind === "story"
      ? parseOptional(messageSchema.shape.segments, meta.segments)
      : undefined;
  const cues =
    kind === "story" ? parseOptional(storyCuesSchema, meta.cues) : undefined;
  return {
    ...common,
    role: "assistant",
    ...(kind !== undefined ? { kind } : {}),
    ...(runtimeId !== undefined ? { runtimeId } : {}),
    ...(segments !== undefined ? { segments } : {}),
    ...(cues !== undefined ? { cues } : {}),
    ...(block !== undefined ? { block } : {}),
    ...projectStoryOperationFailures({
      role: row.role,
      kind,
      operationFailures: meta.operationFailures,
    }),
  };
}

const interactionKey = (turnId: string, interactionId: string) =>
  JSON.stringify([turnId, interactionId]);

function projectPlayerInput(
  row: PlayerInputRecord,
  interactions: ReadonlyMap<string, Interaction>,
): z.infer<typeof inputSchema> {
  const display = interactions.get(
    interactionKey(row.turnId, row.formId),
  )?.display;
  const keys =
    display?.type === "form"
      ? display.fields.map(({ name }) => name)
      : display?.type === "choice"
        ? ["selectedId", "selectedLabel"]
        : display?.type === "confirmation"
          ? ["confirmed"]
          : ["selectedId", "selectedLabel", "confirmed"];
  const values = record(row.values);
  return {
    id: row.id,
    turnId: row.turnId,
    interactionId: row.formId,
    createdAt: row.createdAt,
    values: Object.fromEntries(
      keys.flatMap((key) => {
        const value = Object.hasOwn(values, key)
          ? parseOptional(playerValue, values[key])
          : undefined;
        return value !== undefined ? [[key, value]] : [];
      }),
    ),
  };
}

/** 服务端和 BrowserVault 共用的公开投影；不是 checkpoint 或恢复契约。 */
export function buildPlayerArchive({
  session,
  world,
  characters,
  messages,
  playerInputs,
  pluginData,
  logicalTurnLedger,
}: {
  readonly session: SessionRecord;
  readonly world: WorldRecord | null;
  readonly characters: readonly CharacterRecord[];
  readonly messages: readonly MessageRecord[];
  readonly playerInputs: readonly PlayerInputRecord[];
  readonly pluginData: readonly PluginDataRecord[];
  readonly logicalTurnLedger: readonly LogicalTurnLedgerRecord[];
}): PlayerArchive {
  const history: ArchiveMessage[] = [];
  const interactions = new Map<string, Interaction>();
  const turns = new Map<string, z.infer<typeof turnSchema>>();
  const observeTurn = (id: string | undefined, at: string) => {
    if (!id) return;
    const turn = turns.get(id);
    if (!turn) turns.set(id, { id, firstAt: at, lastAt: at });
    else {
      if (at < turn.firstAt) turn.firstAt = at;
      if (at > turn.lastAt) turn.lastAt = at;
    }
  };
  for (const row of messages) {
    const message = projectMessage(row);
    if (!message) continue;
    history.push(message);
    if (message.block?.type === "interaction") {
      const { turnId, interactionId } = message.block;
      const key = interactionKey(turnId, interactionId);
      if (!interactions.has(key)) interactions.set(key, message.block);
    }
    observeTurn(message.turnId, message.createdAt);
  }
  const inputs = playerInputs.map((row) => {
    observeTurn(row.turnId, row.createdAt);
    return projectPlayerInput(row, interactions);
  });
  const state = projectArchivePluginState(session, pluginData);
  for (const item of state) {
    if (item.type === "message") observeTurn(item.turnId, item.updatedAt);
  }
  const localized = localizedWorldText(world, session.locale);
  const lore =
    parseOptional(text, session.metadata?.loreOverride) ?? localized.lore;
  // 只读公开字段。角色自定义字段、世界 metadata 与执行日志不进入文档。
  return playerArchiveSchema.parse({
    format: "covel-player-archive",
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    session: {
      id: session.id,
      worldId: session.worldId,
      status: session.status,
      phase: session.phase,
      locale: session.locale,
      activePlugins: session.activePlugins,
      completedPlayerTurns: session.completedPlayerTurns,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      metadata: sessionSaveName(session.metadata),
    },
    world: world
      ? {
          ...worldSchema.parse(world),
          ...localized,
          lore: lore === undefined ? undefined : playerVisibleLore(lore),
        }
      : null,
    characters: characters
      .map((row) => characterSchema.parse(row))
      .sort((a, b) => a.id.localeCompare(b.id)),
    messages: history.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    playerInputs: inputs,
    turns: [...turns.values()].sort((a, b) =>
      a.firstAt.localeCompare(b.firstAt),
    ),
    completedPlayerTurns: logicalTurnLedger.map(
      ({ logicalTurnId, completedAt }) => ({ logicalTurnId, completedAt }),
    ),
    pluginState: state,
  });
}
