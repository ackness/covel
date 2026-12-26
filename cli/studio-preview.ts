import { pick, type Json } from "#kernel";
import type { StudioFileEntry } from "../plugins/studio/index.ts";
import type { WorldManifest } from "../plugins/world-author/index.ts";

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

function narratorPanel(pluginId: string, cfg: Obj, t: StudioTranslator): StudioPanelItem {
  const prose = str(cfg.world);
  const excerpt = prose ? (prose.length <= MAX_PROSE ? prose : `${prose.slice(0, MAX_PROSE).trimEnd()}...`) : undefined;
  const rows: Row[] = [];
  if (prose) rows.push({ name: t("preview_prose_chars"), value: String(prose.length) });
  for (const key of ["perspective", "length", "dialogue", "strategy"] as const) {
    const val = str(cfg[key]);
    if (val) rows.push({ name: t(`preview_key_${key}`), value: val });
  }
  if (typeof cfg.maxSpeakers === "number") rows.push({ name: t("preview_key_maxSpeakers"), value: String(cfg.maxSpeakers) });
  if (typeof cfg.compactAt === "number") rows.push({ name: t("preview_key_compactAt"), value: String(cfg.compactAt) });
  const openings = objs(cfg.openings);
  if (openings.length > 0) {
    rows.push({ name: t("preview_openings"), value: `${openings.length}: ${clip(openings.map((o) => str(o.title) || str(o.id)).join(" / "), 90)}` });
  }
  const cast = objs(cfg.cast);
  if (cast.length > 0) {
    rows.push({
      name: t("preview_cast_roster"),
      value: clip(cast.map((c) => {
        const secrets = asArr(c.secrets).length;
        const label = str(c.name) || str(c.id);
        return secrets > 0 ? `${label} (${t("preview_secrets_count", { count: secrets })})` : label;
      }).join(", "), 120),
    });
  }
  return card(pluginId, t("preview_world_setting"), capRows(rows, t), excerpt);
}

function characterPanel(cfg: Obj, t: StudioTranslator): StudioPanelItem {
  const rows: Row[] = [];
  for (const q of objs(cfg.questions)) {
    const opts = objs(q.options).map((o) => str(o.name) || str(o.id));
    rows.push({ name: str(q.title) || str(q.id), value: clip(opts.join(" / "), 96) || "-" });
  }
  const attrs = objs(cfg.attributes);
  if (attrs.length > 0) {
    const pb = asObj(cfg.pointBuy);
    const suffix = pb && typeof pb.budget === "number" ? ` (${t("preview_budget", { count: pb.budget })})` : "";
    rows.push({ name: t("preview_attributes"), value: `${clip(attrs.map((a) => str(a.name) || str(a.id)).join(", "), 80)}${suffix}` });
  }
  const profile = asObj(cfg.profile);
  const fields = objs(profile?.fields);
  if (fields.length > 0) rows.push({ name: t("preview_profile"), value: clip(fields.map((f) => str(f.label) || str(f.id)).join(" / "), 96) });
  const presets = objs(profile?.presets);
  if (presets.length > 0) rows.push({ name: t("preview_presets"), value: clip(presets.map((p) => str(p.label)).join(" / "), 96) });
  if (rows.length === 0) rows.push({ name: t("preview_character_title"), value: t("preview_empty_configured") });
  return card("official.character", t("preview_character_title"), capRows(rows, t));
}

function sheetPanel(cfg: Obj, hasLivePanel: boolean, t: StudioTranslator): StudioPanelItem | undefined {
  const values = objs(cfg.values);
  const rules = objs(cfg.rules);
  const hiddenTag = t("preview_tag_hidden");
  const visibleValues = hasLivePanel ? values.filter((v) => v.hidden === true) : values;
  const rows: Row[] = [];
  for (const v of visibleValues) {
    const stages = asArr(v.stages).map(str).filter(Boolean);
    const startIdx = typeof v.start === "number" ? v.start : 0;
    const valText = stages.length > 0 ? (stages[startIdx] ?? stages[0]!) : `${startIdx} (${String(v.min ?? 0)}..${String(v.max ?? 10)})`;
    const rule = str(v.rule);
    const name = v.hidden === true ? `[${hiddenTag}] ${str(v.name) || str(v.id)}` : (str(v.name) || str(v.id));
    rows.push({ name, value: rule ? `${valText} - ${clip(rule, 64)}` : valText });
  }
  for (const r of rules) rows.push({ name: str(r.name) || str(r.id), value: clip(str(r.text), 90) });
  return rows.length > 0 ? card("official.sheet", t("preview_sheet_config"), capRows(rows, t)) : undefined;
}

function lorePanel(cfg: Obj, t: StudioTranslator): StudioPanelItem | undefined {
  const entries = objs(cfg.entries);
  if (entries.length === 0) return card("official.lore", t("preview_lore_title"), [{ name: t("preview_lore_title"), value: t("preview_empty_configured") }]);
  const hiddenTag = t("preview_tag_hidden");
  const rows: Row[] = entries.map((e) => {
    const tags = [e.hidden === true ? `[${hiddenTag}]` : "", str(e.category)].filter(Boolean).join(" ");
    const secrets = asArr(e.secrets).length;
    const detail = clip(str(e.about) || str(e.text), 72);
    const suffix = secrets > 0 ? ` (${t("preview_secrets_count", { count: secrets })})` : "";
    return { name: tags ? `${tags} ${str(e.name) || str(e.id)}` : (str(e.name) || str(e.id)), value: `${detail}${suffix}` };
  });
  return card("official.lore", t("preview_lore_title"), capRows(rows, t));
}

function plotPanel(cfg: Obj, t: StudioTranslator): StudioPanelItem | undefined {
  const points = objs(cfg.points);
  if (points.length === 0) return card("official.plot", t("preview_plot_title"), [{ name: t("preview_plot_title"), value: t("preview_empty_configured") }]);
  const hiddenTag = t("preview_tag_hidden");
  const rows: Row[] = points.map((p) => {
    const label = str(p.quest) || str(p.stage) || str(p.id);
    const name = p.hidden === true ? `[${hiddenTag}] ${label}` : label;
    const desc = clip(str(p.goal) || str(p.about) || str(p.when) || str(p.tell), 84);
    return { name, value: desc || "-" };
  });
  return card("official.plot", t("preview_plot_title"), capRows(rows, t));
}

function scenePanels(cfg: Obj, t: StudioTranslator): StudioPanelItem[] {
  const start = asObj(cfg.start);
  const startPlace = str(start?.place);
  const present = new Set(asArr(start?.present).map(str));
  const places = objs(cfg.places);
  const cast = objs(cfg.cast);
  const out: StudioPanelItem[] = [];
  if (places.length > 0) {
    const startTag = t("preview_tag_start");
    out.push(card("official.scene", t("preview_scene_places"), capRows(places.map((p, i) => {
      const id = str(p.id);
      const isStart = startPlace ? id === startPlace : i === 0;
      const name = isStart ? `[${startTag}] ${str(p.name) || id}` : (str(p.name) || id);
      return { name, value: clip(str(p.about) || str(p.backdrop), 80) || "-" };
    }), t)));
  }
  if (cast.length > 0) {
    const presentTag = t("preview_tag_present");
    out.push(card("official.scene", t("preview_scene_cast"), capRows(cast.map((c) => {
      const id = str(c.id);
      const name = present.has(id) ? `[${presentTag}] ${str(c.name) || id}` : (str(c.name) || id);
      const exprs = Object.keys(asObj(c.expressions) ?? {}).length;
      const about = clip(str(c.about), 72);
      return { name, value: exprs > 0 ? `${about ? `${about} ` : ""}(${t("preview_exprs", { count: exprs })})` : (about || "-") };
    }), t)));
  }
  return out;
}

function genericConfigPanel(pluginId: string, cfg: Obj, t: StudioTranslator): StudioPanelItem | undefined {
  const rows: Row[] = [];
  for (const [k, v] of Object.entries(cfg)) {
    if (Array.isArray(v)) rows.push({ name: k, value: String(v.length) });
    else if (typeof v === "string" && v.trim()) rows.push({ name: k, value: clip(v, 80) });
    else if (typeof v === "number" || typeof v === "boolean") rows.push({ name: k, value: String(v) });
    else if (asObj(v)) rows.push({ name: k, value: clip(Object.keys(v as Obj).join(", "), 80) || "{}" });
  }
  return rows.length > 0 ? card(pluginId, t("preview_plugin_config"), capRows(rows, t)) : undefined;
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
  const out: StudioPanelItem[] = [];
  const title = pick(manifest.title, lang) ?? Object.values(manifest.title)[0] ?? "";
  const summary = manifest.summary ? (pick(manifest.summary, lang) ?? Object.values(manifest.summary)[0] ?? "") : "";
  const overviewRows: Row[] = [
    ...(manifest.theme ? [{ name: t("preview_key_theme"), value: manifest.theme }] : []),
    { name: t("preview_key_main"), value: manifest.main.replace(/^official\./, "") },
    ...(manifest.first ? [{ name: t("preview_key_first"), value: manifest.first.replace(/^official\./, "") }] : []),
  ];
  out.push(card("official.studio", title || t("preview_world_overview"), overviewRows, summary || undefined));

  const seen = new Set<string>();
  const ordered = [manifest.main, ...manifest.plugins.filter((id) => id !== manifest.main)];
  for (const id of ordered) {
    if (seen.has(id)) continue;
    seen.add(id);
    const cfg = asObj(settings[id]) ?? {};
    if (id === manifest.main || id.startsWith("official.narrator")) {
      out.push(narratorPanel(id, cfg, t));
    } else if (id === "official.character") {
      out.push(characterPanel(cfg, t));
    } else if (id === "official.sheet") {
      const item = sheetPanel(cfg, existingPanelPlugins.has(id), t);
      if (item) out.push(item);
    } else if (id === "official.lore") {
      const item = lorePanel(cfg, t);
      if (item) out.push(item);
    } else if (id === "official.relations") {
      const entities = objs(cfg.entities);
      if (entities.length > 0 && !existingPanelPlugins.has(id)) {
        out.push(card(id, t("preview_relations_entities"), capRows(entities.map((e) => ({ name: str(e.name) || str(e.id), value: clip([str(e.kind), str(e.about)].filter(Boolean).join(" - "), 80) || "-" })), t)));
      }
    } else if (id === "official.plot") {
      const item = plotPanel(cfg, t);
      if (item) out.push(item);
    } else if (id === "official.scene") {
      out.push(...scenePanels(cfg, t));
    } else if (id === "official.journal") {
      const blocks = objs(cfg.blocks);
      const rows = blocks.length > 0
        ? blocks.map((b) => ({ name: `${str(b.name) || str(b.id)} (${str(b.id)})`, value: clip(str(b.hint), 80) || "-" }))
        : [{ name: t("preview_journal_title"), value: t("preview_empty_configured") }];
      out.push(card(id, t("preview_journal_title"), capRows(rows, t)));
    } else if (id === "official.items") {
      const startItems = objs(cfg.start);
      const shops = asArr(cfg.shops);
      if (!existingPanelPlugins.has(id) || shops.length > 0 || cfg.currency) {
        const rows: Row[] = startItems.map((it) => ({ name: str(it.name) || str(it.id), value: clip(str(it.about), 72) || `x${String(it.count ?? 1)}` }));
        if (shops.length > 0) rows.push({ name: t("preview_key_shops"), value: String(shops.length) });
        if (rows.length === 0) rows.push({ name: t("preview_items_title"), value: t("preview_empty_configured") });
        out.push(card(id, t("preview_items_title"), capRows(rows, t)));
      }
    } else if (id === "official.time") {
      const clock = asObj(cfg.clock);
      if (clock && (!existingPanelPlugins.has(id) || clock.parts || clock.months || clock.rule)) {
        const rows: Row[] = [];
        const parts = asArr(clock.parts).map(str).filter(Boolean);
        if (parts.length > 0) rows.push({ name: t("preview_key_parts"), value: clip(parts.join(" / "), 90) });
        const months = objs(clock.months);
        if (months.length > 0) rows.push({ name: t("preview_key_months"), value: String(months.length) });
        if (str(clock.rule)) rows.push({ name: t("preview_key_rule"), value: clip(str(clock.rule), 90) });
        if (rows.length > 0) out.push(card(id, t("preview_time_title"), rows));
      }
    } else if (id === "official.music") {
      const tracks = objs(cfg.tracks);
      const rows = tracks.length > 0
        ? tracks.map((tr, i) => {
            const match = [str(tr.place), str(tr.mood), str(tr.time), ...asArr(tr.tags).map(str)].filter(Boolean).join(", ");
            return { name: str(tr.title) || str(tr.id) || `track-${i + 1}`, value: clip([match, str(tr.asset)].filter(Boolean).join(" | "), 90) };
          })
        : [{ name: t("preview_music_title"), value: t("preview_empty_configured") }];
      out.push(card(id, t("preview_music_title"), capRows(rows, t)));
    } else if (id === "official.checks") {
      const sys = asObj(cfg.system);
      const kinds = objs(cfg.kinds);
      const rows: Row[] = [];
      if (sys) rows.push({ name: t("preview_key_system"), value: [str(sys.kind), str(sys.dice), sys.base !== undefined ? `base ${String(sys.base)}` : ""].filter(Boolean).join(" / ") });
      for (const k of kinds) rows.push({ name: str(k.id), value: clip(str(k.about), 80) || "-" });
      const costs = asArr(cfg.costs).length, harder = asArr(cfg.harder).length;
      if (costs > 0) rows.push({ name: t("preview_key_costs"), value: String(costs) });
      if (harder > 0) rows.push({ name: t("preview_key_harder"), value: String(harder) });
      if (rows.length > 0) out.push(card(id, t("preview_checks_title"), capRows(rows, t)));
    } else if (!existingPanelPlugins.has(id) && Object.keys(cfg).length > 0) {
      const item = genericConfigPanel(id, cfg, t);
      if (item) out.push(item);
    }
  }
  return out;
}
