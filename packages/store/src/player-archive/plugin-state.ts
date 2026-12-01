import { extractPluginMessageTurnId } from "@covel/shared/plugin-runtime";
import {
  DIMENSION_DATA_NAMESPACE,
  dimensionJsonSchema,
  dimensionRecordSchema,
  isKernelPluginDataOwner,
  resolveI18nText,
} from "@covel/shared";
import { z } from "zod";
import type { PluginDataRecord, SessionRecord } from "../types.js";
import { parseOptional, record } from "./blocks.js";

const text = z.string();
const displayLine = z.object({
  id: text.optional(),
  text: text.optional(),
  label: text.optional(),
  name: text.optional(),
  title: text.optional(),
  detail: text.optional(),
  hint: text.optional(),
  badge: text.optional(),
  deltaText: text.optional(),
  tierLabel: text.optional(),
  score: z.number().optional(),
});
const cardStateSchema = z.object({
  scene: text.optional(),
  recap: text.optional(),
  decision: text.optional(),
  suggestions: z.array(z.object({ text, label: text.optional() })).optional(),
  options: z.array(displayLine).optional(),
  rewards: z.array(displayLine).optional(),
  changes: z.array(displayLine).optional(),
  candidates: z
    .array(z.object({ id: text, text, createdAt: text.optional() }))
    .optional(),
  selectedCandidateId: text.optional(),
  acceptedCandidateId: text.optional(),
});

export const archivePluginStateSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    pluginId: text,
    turnId: text,
    updatedAt: text,
    display: cardStateSchema,
  }),
  z.object({
    type: z.literal("dimension"),
    pluginId: text,
    key: text,
    name: text,
    description: text.optional(),
    value: dimensionJsonSchema,
    updatedAt: text,
  }),
]);

type ArchivePluginState = z.infer<typeof archivePluginStateSchema>;

function displayOf(value: Record<string, unknown>) {
  const lines = (raw: unknown) =>
    parseOptional(cardStateSchema.shape.options, raw)?.filter(hasDisplayLine);
  const display: z.infer<typeof cardStateSchema> = {
    // 每个字段独立投影：第三方消息的未知字段不影响已知的可见文字。
    scene: parseOptional(text, value.scene),
    recap: parseOptional(text, value.recap),
    decision: parseOptional(text, value.decision),
    options: lines(value.options),
    rewards: lines(value.rewards),
    changes: lines(value.changes),
    candidates: parseOptional(
      cardStateSchema.shape.candidates,
      value.candidates,
    ),
  };
  // 这些键是玩家看到的建议文本，不是玩家已经作出的选择。
  const suggestions = [];
  for (const [key, body] of Object.entries(value)) {
    const match = /^prompt([1-9]\d*)Text$/.exec(key);
    if (!match || typeof body !== "string" || !body.trim()) continue;
    const label = value[`prompt${match[1]}Label`];
    suggestions.push({
      index: Number(match[1]),
      text: body,
      ...(typeof label === "string" ? { label } : {}),
    });
  }
  if (suggestions.length > 0) {
    display.suggestions = suggestions
      .sort((a, b) => a.index - b.index)
      .map(({ text, label }) => ({
        text,
        ...(label !== undefined ? { label } : {}),
      }));
  }
  for (const key of ["selectedCandidateId", "acceptedCandidateId"] as const) {
    const id = value[key];
    if (
      typeof id === "string" &&
      display.candidates?.some((candidate) => candidate.id === id)
    )
      display[key] = id;
  }
  return Object.values(display).some((field) => field !== undefined)
    ? display
    : undefined;
}

function hasDisplayLine(line: z.infer<typeof displayLine>): boolean {
  return Object.keys(line).length > 0;
}

export function projectArchivePluginState(
  session: SessionRecord,
  rows: readonly PluginDataRecord[],
): ArchivePluginState[] {
  const output: ArchivePluginState[] = [];
  const cards = new Map<string, PluginDataRecord[]>();
  for (const row of rows) {
    if (isKernelPluginDataOwner(row.pluginId)) continue;
    if (row.namespace === "message") {
      const group = cards.get(row.pluginId);
      if (group) group.push(row);
      else cards.set(row.pluginId, [row]);
    } else if (
      row.namespace === DIMENSION_DATA_NAMESPACE &&
      row.pluginId === session.metadata?._dimensionProviderPluginId
    ) {
      const { definition, value } = dimensionRecordSchema.parse(row.value);
      const description =
        definition.description &&
        resolveI18nText(definition.description, session.locale);
      output.push({
        type: "dimension",
        pluginId: row.pluginId,
        key: row.key,
        name: resolveI18nText(definition.name, session.locale) ?? row.key,
        ...(description ? { description } : {}),
        value,
        updatedAt: row.updatedAt,
      });
    }
  }
  // ui.message 从 message 命名空间按回合构建展示卡，而不是写另一条对话记录。
  for (const [pluginId, group] of cards) {
    const direct = group.find(({ key }) => key === "__turnId")?.value;
    const add = (
      turnId: string,
      value: Record<string, unknown>,
      updatedAt: string,
    ) => {
      const display = displayOf(value);
      if (display && turnId)
        output.push({ type: "message", pluginId, turnId, updatedAt, display });
    };
    if (typeof direct === "string" && direct) {
      const updatedAt = group.reduce(
        (latest, row) => (row.updatedAt > latest ? row.updatedAt : latest),
        "",
      );
      add(
        direct,
        Object.fromEntries(group.map(({ key, value }) => [key, value])),
        updatedAt,
      );
    } else {
      for (const row of group) {
        if (row.key.startsWith("_")) continue;
        const value = record(row.value);
        const turnId = extractPluginMessageTurnId(row.key, value);
        add(turnId, value, row.updatedAt);
      }
    }
  }
  return output.sort(
    (a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.pluginId.localeCompare(b.pluginId) ||
      (a.type === "message" ? a.turnId : a.key).localeCompare(
        b.type === "message" ? b.turnId : b.key,
      ),
  );
}
