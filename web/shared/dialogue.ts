import type { ViewBlock } from "../messages.ts";

export type CastMember = {
  name: string;
  avatar?: string;
  expression?: string;
};

export type DialogueLine = {
  speaker?: string;
  avatar?: string;
  text: string;
};

const SPEAKER = /^\s*([^:\uff1a\n]{1,60}?)\s*[:\uff1a]\s*(.*)$/;
const PAREN_NOTE = /\s*(?:\([^)]*\)|\uff08[^\uff09]*\uff09)\s*$/;
const RULE = /^\s*-{3,}\s*$/;

const norm = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const stripBold = (s: string) => s.replace(/^\*\*|\*\*$/g, "").trim();

/** Reads present cast members from `view@1` `scene` blocks (card 0 is backdrop; further cards are present people). */
export function castFromScene(scene?: readonly ViewBlock[]): CastMember[] {
  const cards = (scene ?? []).filter((v): v is ViewBlock & { block: Extract<ViewBlock["block"], { type: "card" }> } => v.block.type === "card");
  return cards.slice(1).map(({ block }) => ({
    name: block.title,
    ...(block.image ? { avatar: block.image } : {}),
    ...(block.rows[0]?.value ? { expression: block.rows[0].value } : {}),
  }));
}

/** Matches a single line `Name: "..."` (ASCII or fullwidth colon) against known scene cast members. */
export function matchDialogueLine(rawLine: string, cast: readonly CastMember[], streaming = false): DialogueLine | undefined {
  if (cast.length === 0) return undefined;
  const match = SPEAKER.exec(rawLine);
  if (!match) return undefined;
  const rawName = match[1]!.trim();
  const speech = match[2]!.trim();
  if (!rawName || (!speech && !streaming)) return undefined;
  const base = stripBold(rawName);
  const key = norm(base);
  const stripped = stripBold(base.replace(PAREN_NOTE, "").trim());
  const strippedKey = stripped !== base ? norm(stripped) : "";
  const found = cast.find((m) => norm(m.name) === key) ?? (strippedKey ? cast.find((m) => norm(m.name) === strippedKey) : undefined);
  if (!found) return undefined;
  return { speaker: found.name, ...(found.avatar ? { avatar: found.avatar } : {}), text: speech };
}

/** Parses plain story text into dialogue and narration beats for line-by-line stage readers. */
export function parseDialogue(text: string, cast: readonly CastMember[], streaming = false): DialogueLine[] {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^\s*>\s?/, "").trim())
    .filter((line) => line.length > 0 && !RULE.test(line));
  return lines.map((line, i) => matchDialogueLine(line, cast, streaming && i === lines.length - 1) ?? { text: line });
}
