import { pick, type Json } from "#kernel";
import type { StudioFileEntry } from "#contracts/studio";
import type { WorldManifest } from "../plugins/world-author/index.ts";
import type { ThemePreviewSample } from "./studio-packs.ts";

export type StudioPanelItem = { plugin: string; block: Json };
export type StudioTranslator = (key: string, values?: Record<string, string | number>) => string;
type Row = { name: string; value: string };
type Obj = Record<string, unknown>;

const MAX_ROWS = 16;
const MAX_FILES = 24;
const MAX_PROSE = 700;

const asObj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objs = (v: unknown): Obj[] => asArr(v).map(asObj).filter((x): x is Obj => Boolean(x));
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const clip = (text: string, max: number): string => {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
};
const formatBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);

function capRows(rows: Row[], t: StudioTranslator, max = MAX_ROWS): Row[] {
  if (rows.length <= max) return rows;
  return [...rows.slice(0, max), { name: "...", value: t("preview_more", { count: rows.length - max }) }];
}

function card(plugin: string, title: string, rows: Row[], text?: string): StudioPanelItem {
  return { plugin, block: { type: "card", title, ...(text ? { text } : {}), rows } };
}

/** Lists every file currently in the Studio draft (manifest first, then text, then static assets) with byte sizes. */
export function buildDraftFilesBlock(text: ReadonlyMap<string, string>, binaries: readonly StudioFileEntry[], t: StudioTranslator): StudioPanelItem {
  const manifestOrder = (p: string) => (p === "world.json" || p === "theme.json" || p === "plugin.json" ? 0 : 1);
  const textRows: Row[] = [...text.entries()]
    .sort(([a], [b]) => manifestOrder(a) - manifestOrder(b) || a.localeCompare(b))
    .map(([path, content]) => ({ name: path, value: formatBytes(Buffer.byteLength(content, "utf8")) }));
  const binRows: Row[] = [...binaries]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((b) => ({ name: b.path, value: formatBytes(b.bytes) }));
  return card("official.studio", t("preview_files_title"), capRows([...textRows, ...binRows], t, MAX_FILES));
}

const labelOf = (o: Obj, ...keys: string[]) => keys.map((k) => str(o[k])).find(Boolean) ?? "";
const tagged = (cond: boolean, tag: string, label: string) => (cond ? `[${tag}] ${label}` : label);
const listCard = (plugin: string, titleKey: string, rows: Row[], t: StudioTranslator) =>
  card(plugin, t(titleKey), capRows(rows.length ? rows : [{ name: t(titleKey), value: t("preview_empty_configured") }], t));

function narratorPanel(pluginId: string, cfg: Obj, t: StudioTranslator): StudioPanelItem {
  const prose = str(cfg.world);
  const excerpt = prose ? (prose.length <= MAX_PROSE ? prose : `${prose.slice(0, MAX_PROSE).trimEnd()}...`) : undefined;
  const rows: Row[] = [
    ...(prose ? [{ name: t("preview_prose_chars"), value: String(prose.length) }] : []),
    ...(["perspective", "length", "dialogue", "strategy"] as const).flatMap((k) => (str(cfg[k]) ? [{ name: t(`preview_key_${k}`), value: str(cfg[k]) }] : [])),
    ...(["maxSpeakers", "compactAt"] as const).flatMap((k) => (typeof cfg[k] === "number" ? [{ name: t(`preview_key_${k}`), value: String(cfg[k]) }] : [])),
  ];
  const openings = objs(cfg.openings);
  if (openings.length) rows.push({ name: t("preview_openings"), value: `${openings.length}: ${clip(openings.map((o) => labelOf(o, "title", "id")).join(" / "), 90)}` });
  const cast = objs(cfg.cast);
  if (cast.length) rows.push({
    name: t("preview_cast_roster"),
    value: clip(cast.map((c) => { const n = asArr(c.secrets).length, l = labelOf(c, "name", "id"); return n ? `${l} (${t("preview_secrets_count", { count: n })})` : l; }).join(", "), 120),
  });
  return card(pluginId, t("preview_world_setting"), capRows(rows, t), excerpt);
}

function characterPanel(cfg: Obj, t: StudioTranslator): StudioPanelItem {
  const rows: Row[] = objs(cfg.questions).map((q) => ({ name: labelOf(q, "title", "id"), value: clip(objs(q.options).map((o) => labelOf(o, "name", "id")).join(" / "), 96) || "-" }));
  const attrs = objs(cfg.attributes);
  if (attrs.length) {
    const pb = asObj(cfg.pointBuy);
    const suffix = pb && typeof pb.budget === "number" ? ` (${t("preview_budget", { count: pb.budget })})` : "";
    rows.push({ name: t("preview_attributes"), value: `${clip(attrs.map((a) => labelOf(a, "name", "id")).join(", "), 80)}${suffix}` });
  }
  const profile = asObj(cfg.profile), fields = objs(profile?.fields), presets = objs(profile?.presets);
  if (fields.length) rows.push({ name: t("preview_profile"), value: clip(fields.map((f) => labelOf(f, "label", "id")).join(" / "), 96) });
  if (presets.length) rows.push({ name: t("preview_presets"), value: clip(presets.map((p) => str(p.label)).join(" / "), 96) });
  return listCard("official.character", "preview_character_title", rows, t);
}

function sheetPanel(cfg: Obj, hasLivePanel: boolean, t: StudioTranslator): StudioPanelItem | undefined {
  const hiddenTag = t("preview_tag_hidden");
  const rows: Row[] = [
    ...(hasLivePanel ? objs(cfg.values).filter((v) => v.hidden === true) : objs(cfg.values)).map((v) => {
      const stages = asArr(v.stages).map(str).filter(Boolean), startIdx = typeof v.start === "number" ? v.start : 0;
      const valText = stages.length ? (stages[startIdx] ?? stages[0]!) : `${startIdx} (${String(v.min ?? 0)}..${String(v.max ?? 10)})`;
      const rule = str(v.rule);
      return { name: tagged(v.hidden === true, hiddenTag, labelOf(v, "name", "id")), value: rule ? `${valText} - ${clip(rule, 64)}` : valText };
    }),
    ...objs(cfg.rules).map((r) => ({ name: labelOf(r, "name", "id"), value: clip(str(r.text), 90) })),
  ];
  return rows.length ? card("official.sheet", t("preview_sheet_config"), capRows(rows, t)) : undefined;
}

function scenePanels(cfg: Obj, t: StudioTranslator): StudioPanelItem[] {
  const start = asObj(cfg.start), startPlace = str(start?.place), present = new Set(asArr(start?.present).map(str));
  const places = objs(cfg.places), cast = objs(cfg.cast), out: StudioPanelItem[] = [];
  if (places.length) out.push(card("official.scene", t("preview_scene_places"), capRows(places.map((p, i) => ({
    name: tagged(startPlace ? str(p.id) === startPlace : i === 0, t("preview_tag_start"), labelOf(p, "name", "id")),
    value: clip(labelOf(p, "about", "backdrop"), 80) || "-",
  })), t)));
  if (cast.length) out.push(card("official.scene", t("preview_scene_cast"), capRows(cast.map((c) => {
    const exprs = asArr(c.expressions).length, about = clip(str(c.about), 72);
    return {
      name: tagged(present.has(str(c.id)), t("preview_tag_present"), labelOf(c, "name", "id")),
      value: exprs ? `${about ? `${about} ` : ""}(${t("preview_exprs", { count: exprs })})` : (about || "-"),
    };
  }), t)));
  return out;
}

function genericConfigPanel(pluginId: string, cfg: Obj, t: StudioTranslator): StudioPanelItem | undefined {
  const rows: Row[] = Object.entries(cfg).flatMap(([k, v]) =>
    Array.isArray(v) ? [{ name: k, value: String(v.length) }]
    : typeof v === "string" && v.trim() ? [{ name: k, value: clip(v, 80) }]
    : typeof v === "number" || typeof v === "boolean" ? [{ name: k, value: String(v) }]
    : asObj(v) ? [{ name: k, value: clip(Object.keys(v as Obj).join(", "), 80) || "{}" }] : [],
  );
  return rows.length ? card(pluginId, t("preview_plugin_config"), capRows(rows, t)) : undefined;
}

/** Builds author-facing per-plugin detail cards supplementing live runtime `previewGame.views()` in Pack Studio. */
export function buildWorldInspectorPanels(params: {
  manifest: WorldManifest;
  settings: Readonly<Record<string, Json>>;
  lang: string;
  existingPanelPlugins: ReadonlySet<string>;
  t: StudioTranslator;
}): StudioPanelItem[] {
  const { manifest, settings, lang, existingPanelPlugins, t } = params;
  const title = pick(manifest.title, lang) ?? Object.values(manifest.title)[0] ?? "";
  const summary = manifest.summary ? (pick(manifest.summary, lang) ?? Object.values(manifest.summary)[0] ?? "") : "";
  const out: StudioPanelItem[] = [card("official.studio", title || t("preview_world_overview"), [
    ...(manifest.theme ? [{ name: t("preview_key_theme"), value: manifest.theme }] : []),
    { name: t("preview_key_main"), value: manifest.main.replace(/^official\./, "") },
    ...(manifest.first ? [{ name: t("preview_key_first"), value: manifest.first.replace(/^official\./, "") }] : []),
  ], summary || undefined)];
  const hiddenTag = t("preview_tag_hidden");

  for (const id of new Set([manifest.main, ...manifest.plugins])) {
    const cfg = asObj(settings[id]) ?? {}, hasLive = existingPanelPlugins.has(id);
    if (id === manifest.main || id.startsWith("official.narrator")) out.push(narratorPanel(id, cfg, t));
    else if (id === "official.character") out.push(characterPanel(cfg, t));
    else if (id === "official.sheet") { const item = sheetPanel(cfg, hasLive, t); if (item) out.push(item); }
    else if (id === "official.lore") out.push(listCard(id, "preview_lore_title", objs(cfg.entries).map((e) => {
      const tags = [e.hidden === true ? `[${hiddenTag}]` : "", str(e.category)].filter(Boolean).join(" ");
      const secrets = asArr(e.secrets).length, detail = clip(labelOf(e, "about", "text"), 72);
      return { name: tags ? `${tags} ${labelOf(e, "name", "id")}` : labelOf(e, "name", "id"), value: secrets ? `${detail} (${t("preview_secrets_count", { count: secrets })})` : detail };
    }), t));
    else if (id === "official.relations") {
      const entities = objs(cfg.entities);
      if (entities.length && !hasLive) out.push(card(id, t("preview_relations_entities"), capRows(entities.map((e) => ({ name: labelOf(e, "name", "id"), value: clip([str(e.kind), str(e.about)].filter(Boolean).join(" - "), 80) || "-" })), t)));
    } else if (id === "official.plot") out.push(listCard(id, "preview_plot_title", objs(cfg.points).map((p) => ({
      name: tagged(p.hidden === true, hiddenTag, labelOf(p, "quest", "stage", "id")),
      value: clip(labelOf(p, "goal", "about", "when", "tell"), 84) || "-",
    })), t));
    else if (id === "official.scene") out.push(...scenePanels(cfg, t));
    else if (id === "official.journal") out.push(listCard(id, "preview_journal_title", objs(cfg.blocks).map((b) => ({ name: `${labelOf(b, "name", "id")} (${str(b.id)})`, value: clip(str(b.hint), 80) || "-" })), t));
    else if (id === "official.items") {
      const startItems = objs(cfg.start), shops = asArr(cfg.shops);
      if (!hasLive || shops.length || cfg.currency) {
        const rows: Row[] = [
          ...startItems.map((it) => ({ name: labelOf(it, "name", "id"), value: clip(str(it.about), 72) || `x${String(it.count ?? 1)}` })),
          ...(shops.length ? [{ name: t("preview_key_shops"), value: String(shops.length) }] : []),
        ];
        out.push(listCard(id, "preview_items_title", rows, t));
      }
    } else if (id === "official.time") {
      const clock = asObj(cfg.clock);
      if (clock && (!hasLive || clock.parts || clock.months || clock.rule)) {
        const parts = asArr(clock.parts).map(str).filter(Boolean), months = objs(clock.months);
        const rows: Row[] = [
          ...(parts.length ? [{ name: t("preview_key_parts"), value: clip(parts.join(" / "), 90) }] : []),
          ...(months.length ? [{ name: t("preview_key_months"), value: String(months.length) }] : []),
          ...(str(clock.rule) ? [{ name: t("preview_key_rule"), value: clip(str(clock.rule), 90) }] : []),
        ];
        if (rows.length) out.push(card(id, t("preview_time_title"), rows));
      }
    } else if (id === "official.music") out.push(listCard(id, "preview_music_title", objs(cfg.tracks).map((tr, i) => ({
      name: labelOf(tr, "title", "id") || `track-${i + 1}`,
      value: clip([[str(tr.place), str(tr.mood), str(tr.time), ...asArr(tr.tags).map(str)].filter(Boolean).join(", "), str(tr.asset)].filter(Boolean).join(" | "), 90),
    })), t));
    else if (id === "official.checks") {
      const sys = asObj(cfg.system), costs = asArr(cfg.costs).length, harder = asArr(cfg.harder).length;
      const rows: Row[] = [
        ...(sys ? [{ name: t("preview_key_system"), value: [str(sys.kind), str(sys.dice), sys.base !== undefined ? `base ${String(sys.base)}` : ""].filter(Boolean).join(" / ") }] : []),
        ...objs(cfg.kinds).map((k) => ({ name: str(k.id), value: clip(str(k.about), 80) || "-" })),
        ...(costs ? [{ name: t("preview_key_costs"), value: String(costs) }] : []),
        ...(harder ? [{ name: t("preview_key_harder"), value: String(harder) }] : []),
      ];
      if (rows.length) out.push(card(id, t("preview_checks_title"), capRows(rows, t)));
    } else if (!hasLive && Object.keys(cfg).length) {
      const item = genericConfigPanel(id, cfg, t);
      if (item) out.push(item);
    }
  }
  return out;
}

function resolveDraftValue(val: unknown, textFiles: ReadonlyMap<string, string>, lang: string): unknown {
  const obj = asObj(val);
  if (!obj) return val;
  if ("file" in obj && Object.keys(obj).length === 1) {
    const fileRef = typeof obj.file === "string"
      ? obj.file
      : asObj(obj.file) ? (pick(obj.file as Record<string, string>, lang) ?? Object.values(obj.file as Record<string, string>)[0]) : undefined;
    if (!fileRef) return undefined;
    const raw = textFiles.get(fileRef);
    if (raw === undefined) return undefined;
    if (fileRef.endsWith(".json")) {
      try { return JSON.parse(raw); } catch { return undefined; }
    }
    return raw;
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveDraftValue(v, textFiles, lang)]));
}

function firstProseParagraph(md: string): string {
  let cleaned = md.replace(/\r\n?/g, "\n");
  for (let s = cleaned.indexOf("<!--"); s >= 0; s = cleaned.indexOf("<!--")) {
    const e = cleaned.indexOf("-->", s + 4);
    cleaned = e >= 0 ? cleaned.slice(0, s) + cleaned.slice(e + 3) : cleaned.slice(0, s);
  }
  let fallback = "";
  for (const para of cleaned.split(/\n{2,}/)) {
    const lines = para.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (lines.length === 0) continue;
    const text = clip(lines.join(" "), 240);
    if (!fallback) fallback = text;
    if (text.length >= 16) return text;
  }
  return fallback;
}

/** Extracts representative world draft text, meter, choices, and speaker for the sandboxed World Studio theme preview. */
export function extractWorldPreviewSample(
  manifest: WorldManifest | undefined,
  textFiles: ReadonlyMap<string, string>,
  lang: string,
): ThemePreviewSample {
  if (!manifest) return {};
  const settings = manifest.settings ?? {};
  const mainCfg = asObj(resolveDraftValue(settings[manifest.main], textFiles, lang)) ?? {};
  const charCfg = asObj(resolveDraftValue(settings["official.character"], textFiles, lang)) ?? {};
  const sheetCfg = asObj(resolveDraftValue(settings["official.sheet"], textFiles, lang)) ?? {};
  const sceneCfg = asObj(resolveDraftValue(settings["official.scene"], textFiles, lang)) ?? {};
  const plotCfg = asObj(resolveDraftValue(settings["official.plot"], textFiles, lang)) ?? {};

  const worldMd = str(mainCfg.world) || textFiles.get(`world.${lang}.md`) || [...textFiles.entries()].find(([k]) => /^world\.[^.]+\.md$/.test(k))?.[1] || "";
  const openings = objs(mainCfg.openings);
  const summary = manifest.summary ? (pick(manifest.summary, lang) ?? Object.values(manifest.summary)[0] ?? "") : "";
  const prose = firstProseParagraph(worldMd) || clip(labelOf(openings[0] ?? {}, "text", "prompt"), 240) || clip(summary, 240);

  const presets = objs(asObj(charCfg.profile)?.presets);
  const openTitles = openings.map((o) => clip(labelOf(o, "title", "id"), 60)).filter(Boolean);
  const presetLabels = presets.map((p) => clip(str(p.label), 60)).filter(Boolean);
  const questLabels = objs(plotCfg.points).filter((p) => p.hidden !== true).map((p) => clip(labelOf(p, "quest", "stage"), 60)).filter(Boolean);
  const choices = (openTitles.length ? openTitles : presetLabels.length ? presetLabels : questLabels).slice(0, 2);
  const said = choices[0] ? clip(choices[0], 100) : undefined;

  let meter: string | undefined, meterVal: number | undefined, meterMax: number | undefined;
  const firstVal = objs(sheetCfg.values).find((v) => v.hidden !== true);
  if (firstVal) {
    const name = labelOf(firstVal, "name", "id");
    const stages = asArr(firstVal.stages).map(str).filter(Boolean);
    if (name && stages.length) {
      const idx = typeof firstVal.start === "number" ? Math.max(0, Math.min(stages.length - 1, Math.trunc(firstVal.start))) : 0;
      meter = `${name}: ${stages[idx]!}`;
      meterVal = idx + 1;
      meterMax = stages.length;
    } else if (name) {
      const min = typeof firstVal.min === "number" ? firstVal.min : 0;
      const max = typeof firstVal.max === "number" ? firstVal.max : 10;
      const val = typeof firstVal.start === "number" ? firstVal.start : min;
      meter = `${name}: ${val} / ${max}`;
      meterMax = Math.max(1, max - min);
      meterVal = Math.max(0, Math.min(meterMax, val - min));
    }
  }

  const castMember = objs(sceneCfg.cast).find((c) => c.hidden !== true) ?? objs(mainCfg.cast).find((c) => c.hidden !== true);
  const speaker = castMember ? clip(labelOf(castMember, "name", "id"), 48) : undefined;
  const dialogue = castMember ? clip(str(castMember.about), 140) || undefined : undefined;

  return {
    ...(prose ? { prose } : {}),
    ...(said ? { said } : {}),
    ...(meter ? { meter, meterVal, meterMax } : {}),
    ...(choices.length ? { choices } : {}),
    ...(speaker ? { speaker } : {}),
    ...(dialogue ? { dialogue } : {}),
  };
}
