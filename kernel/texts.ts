import { IntlMessageFormat } from "intl-messageformat";

/** Texts of one plugin: by language tag, then by key. English must be complete; the rest may have gaps. */
export type Texts = Record<string, Record<string, string>>;

export type Values = Record<string, string | number>;

/** From the exact language to its script and its base, then English: zh-TW, zh-Hant, zh, en. */
function fallbacks(language: string): string[] {
  const { language: base, script } = new Intl.Locale(language).maximize();
  return [...new Set([language, `${base}-${script}`, base, "en"])];
}

/** The best match for a language, for anything that is stored per language. */
export function pick<T>(byLanguage: Record<string, T>, language: string): T | undefined {
  const tag = fallbacks(language).find((tag) => Object.hasOwn(byLanguage, tag));
  return tag === undefined ? undefined : byLanguage[tag];
}

/** Texts use ICU MessageFormat, which knows the plural and number rules of every language. */
export function translate(texts: Texts, language: string, key: string, values?: Values): string | undefined {
  const tag = fallbacks(language).find((tag) => texts[tag] && Object.hasOwn(texts[tag], key));
  if (!tag) return undefined;
  return String(new IntlMessageFormat(texts[tag]![key]!, tag, undefined, { ignoreTag: true }).format(values));
}
