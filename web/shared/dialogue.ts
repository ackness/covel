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

export type ParsedSpeechLine = {
  displayText: string;
  speechText: string;
  emotion?: string;
  instructions?: string;
};

const SPEAKER = /^\s*([^:\uff1a\n]{1,60}?)\s*[:\uff1a]\s*(.*)$/;
const PAREN_NOTE = /\s*(?:\([^)]*\)|\uff08[^\uff09]*\uff09)\s*$/;
const RULE = /^\s*-{3,}\s*$/;

const norm = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
const stripBold = (s: string) => s.replace(/^\*\*|\*\*$/g, "").trim();
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

const TONE_PRESETS: Readonly<Record<string, { emotion: string; instructions: string }>> = {
  whisper: { emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." },
  hushed: { emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." },
  "\u4f4e\u58f0": { emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." },
  "\u8f7b\u58f0": { emotion: "whisper", instructions: "Speak softly in a quiet, hushed whisper." },
  tense: { emotion: "tense", instructions: "Speak with restrained urgency and tension." },
  urgent: { emotion: "tense", instructions: "Speak with restrained urgency and tension." },
  "\u7d27\u5f20": { emotion: "tense", instructions: "Speak with restrained urgency and tension." },
  "\u6025\u4fc3": { emotion: "tense", instructions: "Speak with restrained urgency and tension." },
  angry: { emotion: "angry", instructions: "Speak with sharp anger and intensity." },
  "\u751f\u6c14": { emotion: "angry", instructions: "Speak with sharp anger and intensity." },
  "\u6124\u6012": { emotion: "angry", instructions: "Speak with sharp anger and intensity." },
  sad: { emotion: "sad", instructions: "Speak slowly with quiet sorrow." },
  "\u60b2\u4f24": { emotion: "sad", instructions: "Speak slowly with quiet sorrow." },
  "\u4f4e\u843d": { emotion: "sad", instructions: "Speak slowly with quiet sorrow." },
  warm: { emotion: "warm", instructions: "Speak gently with warmth and reassurance." },
  gentle: { emotion: "warm", instructions: "Speak gently with warmth and reassurance." },
  "\u6e29\u67d4": { emotion: "warm", instructions: "Speak gently with warmth and reassurance." },
  "\u6e29\u548c": { emotion: "warm", instructions: "Speak gently with warmth and reassurance." },
  excited: { emotion: "excited", instructions: "Speak brightly with lively enthusiasm." },
  "\u5174\u594b": { emotion: "excited", instructions: "Speak brightly with lively enthusiasm." },
  "\u5f00\u5fc3": { emotion: "excited", instructions: "Speak brightly with lively enthusiasm." },
  calm: { emotion: "calm", instructions: "Speak calmly and steadily." },
  "\u5e73\u9759": { emotion: "calm", instructions: "Speak calmly and steadily." },
  "\u6c89\u7a33": { emotion: "calm", instructions: "Speak calmly and steadily." },
  sigh: { emotion: "sigh", instructions: "Begin with a soft weary sigh and speak gently." },
  "\u53f9\u6c14": { emotion: "sigh", instructions: "Begin with a soft weary sigh and speak gently." },
};
const LEADING_TONE_RE = /^\s*((?:(?:\[[^\[\]\n]{1,64}\]|\u3010[^\u3010\u3011\n]{1,64}\u3011)(?!\(|\[)\s*)+)/;
const CUSTOM_TONE_RE = /^(?:tone|style|\u8bed\u6c14)\s*[:\uff1a]\s*(.+)$/i;

/** Parses inline tone/emotion tags like `[whisper]` or `[tone: weary]` for clean subtitles and expressive TTS. */
export function parseSpeechLine(raw: string): ParsedSpeechLine {
  let emotion: string | undefined;
  let instructions: string | undefined;
  let cleaned = "";
  for (let i = 0; i < raw.length; ) {
    const open = raw[i];
    if (open !== "[" && open !== "\u3010") { cleaned += open; i++; continue; }
    const close = open === "[" ? "]" : "\u3011";
    let depth = 1, j = i + 1, nested = false;
    while (j < raw.length && depth > 0 && raw[j] !== "\n") {
      if (raw[j] === "[" || raw[j] === "\u3010") (depth++, nested = true);
      else if (raw[j] === "]" || raw[j] === "\u3011") depth--;
      j++;
    }
    const end = j - 1;
    if (depth !== 0 || raw[end] !== close) { cleaned += open; i++; continue; }
    const after = raw[j], inner = raw.slice(i + 1, end).trim();
    if (nested || after === "(" || after === "[" || !inner || inner.length > 64) { cleaned += raw.slice(i, j); i = j; continue; }
    const hit = TONE_PRESETS[inner.toLowerCase()];
    const custom = hit ? null : CUSTOM_TONE_RE.exec(inner);
    if (hit) (emotion ??= hit.emotion, instructions ??= hit.instructions);
    else if (custom) (emotion ??= "custom", instructions ??= custom[1]!.trim());
    else cleaned += raw.slice(i, j);
    i = j;
  }
  const displayText = cleaned.replace(/[ \t]{2,}/g, " ").replace(/^\s+([,.;:!?])/g, "$1").trim();
  const speechText = displayText.replace(/[*_`~]/g, "").trim();
  return { displayText, speechText, ...(emotion ? { emotion } : {}), ...(instructions ? { instructions } : {}) };
}

/** Human-paced stage auto-advance delay (ms), weighting CJK characters slower than Latin letters. */
export function stageAutoDelayMs(line: DialogueLine): number {
  const text = line.text.trim();
  const cjk = text.match(CJK_RE)?.length ?? 0;
  const other = Math.max(0, text.length - cjk);
  return Math.min(10_000, Math.max(1500, Math.round(1200 + cjk * 125 + other * 55)));
}

/** Reads present cast members from `view@1` `scene` blocks (card 0 is backdrop; further cards are present people). */
export function castFromScene(scene?: readonly ViewBlock[]): CastMember[] {
  const cards = (scene ?? []).filter((v): v is ViewBlock & { block: Extract<ViewBlock["block"], { type: "card" }> } => v.block.type === "card");
  return cards.slice(1).map(({ block }) => ({
    name: block.title,
    ...(block.image ? { avatar: block.image } : {}),
    ...(block.rows[0]?.value ? { expression: block.rows[0].value } : {}),
  }));
}

/** Matches a single line `Name: "..."` (ASCII or fullwidth colon) against known scene cast members, preserving leading tone tags. */
export function matchDialogueLine(rawLine: string, cast: readonly CastMember[], streaming = false): DialogueLine | undefined {
  if (cast.length === 0) return undefined;
  let prefix = "";
  let line = rawLine;
  const lead = LEADING_TONE_RE.exec(rawLine);
  if (lead && parseSpeechLine(lead[1]!).emotion) {
    prefix = lead[1]!.trim();
    line = rawLine.slice(lead[0].length);
  }
  const match = SPEAKER.exec(line);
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
  return { speaker: found.name, ...(found.avatar ? { avatar: found.avatar } : {}), text: prefix ? `${prefix} ${speech}`.trim() : speech };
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
