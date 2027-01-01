import { IntlMessageFormat } from "intl-messageformat";
import { fail } from "./contract.ts";

/** Texts of one plugin: by language tag, then by key. English must be complete; the rest may have gaps. */
export type Texts = Record<string, Record<string, string>>;
export type Values = Record<string, string | number>;

/** The usual spelling of a language tag, without extras such as a calendar. */
export function canonicalLanguage(tag: string): string {
  try { return new Intl.Locale(tag).baseName; }
  catch { throw fail("invalid_input", `"${tag}" is not a language tag`); }
}

const fallbackCache = new Map<string, readonly string[]>();
/** From the exact language to the general one, then English: zh-TW, zh-Hant, zh, en. */
function fallbacks(language: string): readonly string[] {
  let chain = fallbackCache.get(language);
  if (chain) return chain;
  const locale = new Intl.Locale(canonicalLanguage(language));
  const { language: base, script, region } = locale.maximize();
  const near = locale.script ? [`${base}-${script}`, `${base}-${region}`] : [`${base}-${region}`, `${base}-${script}`];
  if (fallbackCache.size >= 256) fallbackCache.clear();
  fallbackCache.set(language, (chain = [...new Set([locale.baseName, ...near, base, "en"])]));
  return chain;
}

/** The best match for a language, for anything that is stored per language. */
export function pick<T>(byLanguage: Record<string, T>, language: string): T | undefined {
  const tag = fallbacks(language).find((tag) => Object.hasOwn(byLanguage, tag));
  return tag === undefined ? undefined : byLanguage[tag];
}

/** Reading a message costs far more than filling it in, and a panel is drawn after every step. */
const compiled = new Map<string, IntlMessageFormat>();
function compile(message: string, tag: string): IntlMessageFormat {
  const key = `${tag} ${message}`;
  let format = compiled.get(key);
  if (!format) {
    if (compiled.size >= 1000) compiled.clear();
    compiled.set(key, (format = new IntlMessageFormat(message, tag, undefined, { ignoreTag: true })));
  }
  return format;
}

/** Texts use ICU MessageFormat, which knows the plural and number rules of every language. */
export function translate(texts: Texts, language: string, key: string, values?: Values): string | undefined {
  const tag = fallbacks(language).find((tag) => texts[tag] && Object.hasOwn(texts[tag], key));
  if (!tag) return undefined;
  const message = texts[tag]![key]!;
  const width = Object.values(values ?? {}).reduce<number>((max, v) => Math.max(max, typeof v === "string" ? v.length : typeof v === "number" ? 1024 : Infinity), 0);
  if (message.length > 20_000 || message.length + (message.match(/[{#]/g)?.length ?? 0) * width > 1_000_000) throw fail("invalid_input", "Message too long");
  return String(compile(message, tag).format(values));
}
