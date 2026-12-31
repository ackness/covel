import { z } from "zod";
import { definePlugin, every, view, type Block, type Place, type Text } from "#kernel";
import { after } from "#contracts/after";
import { items, type ItemView } from "#contracts/items";
import { languageName, model } from "#contracts/model";
import { scene, type SceneState } from "#contracts/scene";

const COUNT = 3, MAX_KNOWN_CHARS = 1800;

function brief(text: Text | undefined, max = 100): string {
  if (!text) return "";
  const raw = typeof text === "string" ? text : text.values ? `${text.key}(${Object.values(text.values).join(",")})` : text.key;
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function summarizeScene(cur: SceneState | undefined): string {
  if (!cur) return "";
  const place = brief(cur.placeName || cur.place || undefined, 60);
  const people = cur.present.slice(0, 12).map((p) => brief(p.name, 32)).filter(Boolean);
  const parts = [place && `place=${place}`, cur.timeOfDay && `time=${brief(cur.timeOfDay, 40)}`, cur.mood && `mood=${brief(cur.mood, 40)}`, `present=${people.join(", ") || "none"}`];
  return `scene: ${parts.filter(Boolean).join("; ")}`;
}

function summarizeItems(held: readonly ItemView[]): string {
  if (!held.length) return "items: none";
  const entries = held.slice(0, 20).map((i) => {
    const about = brief(i.about, 40);
    return `${brief(i.name, 40)}${i.count > 1 ? ` x${i.count}` : ""}${i.equipped ? " [equipped]" : ""}${about ? ` (${about})` : ""}`;
  });
  return `items: ${brief(entries.join("; "), 600)}`;
}

function summarizeCards(entries: readonly { place: Place; block: Block }[], budget: number, hasItems: boolean, hasScene: boolean): string {
  const lines: string[] = [];
  let len = 0;
  for (const { place, block } of [...entries.filter((e) => e.place === "status"), ...entries.filter((e) => e.place !== "status")]) {
    if (block.type !== "card" || (hasScene && place === "scene")) continue;
    if (hasItems && place === "panel" && !block.text && block.rows.length > 0 && block.rows.every((r) => typeof r.name !== "string" && r.name.key === "item")) continue;
    const dropText = hasItems && place === "panel" && typeof block.title !== "string" && block.title.key === "title" && !block.title.values && block.rows.length > 0;
    const parts = [...(block.text && !dropText ? [brief(block.text, 120)] : []), ...block.rows.slice(0, 8).map((r) => `${brief(r.name, 32)}=${brief(r.value, 60)}`)].filter(Boolean);
    if (!parts.length) continue;
    const line = `${brief(block.title, 40)}: ${parts.join("; ")}`;
    if (len + line.length > budget) break;
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join("\n");
}

/** Next-action ideas grounded in current public state and player-visible views, so secrets never leak. */
export default definePlugin({ id: "official.guide", uses: { model, views: every(view), items: every(items), scenes: every(scene) }, state: { ideas: z.array(z.string()).default([]) } })
  .provide(after, {
    async after({ news, story }, ctx) {
      try {
        const [seen, bags, scenes] = await Promise.all([
          Promise.all(ctx.use.views.map((v) => v.show(null))),
          Promise.all(ctx.use.items.map((b) => b.list(null))),
          Promise.all(ctx.use.scenes.map((s) => s.current(null))),
        ]);
        const sceneLine = summarizeScene(scenes.find((s) => Boolean(s.place || s.present.length || s.mood)));
        const current = [sceneLine, ...(bags.length ? [summarizeItems(bags.flat())] : [])].filter(Boolean).join("\n");
        const known = summarizeCards(seen.flat(), Math.max(0, MAX_KNOWN_CHARS - current.length), bags.length > 0, Boolean(sceneLine));
        const said = news.startsWith("[player]") || news.startsWith("[gm]") ? `${news}\n\n` : "";
        const user = [current && `[current]\n${current}`, known && `[known]\n${known}`, `[passage]\n${said}[narrator] ${story}`].filter(Boolean).join("\n\n");
        const messages = [{ role: "system" as const, text: ctx.t("rules", { language: languageName(ctx.language), count: COUNT }) }, { role: "user" as const, text: user }];
        const { text } = await ctx.use.model.text({ purpose: "suggest", messages });
        await ctx.state.set("ideas", text.split("\n").map((l) => l.replace(/^\s*([-*]|\d+[.)])\s*/, "").trim()).filter(Boolean).slice(0, COUNT));
      } catch (error) {
        if (ctx.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        await ctx.state.set("ideas", []);
      }
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const ideas = await ctx.state.get("ideas");
      return ideas.length ? [{ place: "ideas" as const, block: { type: "choices" as const, options: ideas.map((text) => ({ label: text, call: "main@1/respond", input: { text } })) } }] : [];
    },
  });
