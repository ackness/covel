import { join } from "node:path";
import { definePlugin, translate } from "#kernel";
import { decision } from "#contracts/decision";
import { projectPlayerPrompt } from "#contracts/history";
import { model, type Message } from "#contracts/model";
import { readTexts } from "../../cli/texts.ts";

export type Request = { purpose: string; messages: Message[]; tools: { name: string; description: string }[] };
export type DemoOptions = { publicGuide?: boolean; allowModel?: boolean; worldHints?: readonly { id: string; titles: readonly string[] }[] };

const demoTexts = readTexts(join(import.meta.dirname, "texts"));

function publicDemoReply(purpose: string, messages: readonly Message[], language: string, allowModel: boolean, hints?: readonly { id: string; titles: readonly string[] }[]): string {
  const footer = translate(demoTexts, language, allowModel ? "public_footer_configure" : "public_footer_demo_only")!;
  if (!messages.some((m) => m.role === "assistant")) {
    const lines = (messages.find((m) => m.role === "system")?.text ?? "").split(/\r?\n/).map((l) => l.trim());
    const hits = hints?.filter((w) => w.titles.some((title) => title && lines.some((l) => l === title || l === `# ${title}`))) ?? [];
    const key = hits.length === 1 ? `public_${hits[0]!.id.replaceAll("-", "_")}` : "public_default";
    return `${translate(demoTexts, language, key) ?? translate(demoTexts, language, "public_default")!}\n\n${footer}`;
  }
  const clean = purpose === "actor" ? undefined : projectPlayerPrompt(messages.at(-1)?.text ?? "")?.replace(/\s+/g, " ").replace(/[*_`~]/g, "").trim();
  const lead = clean ? translate(demoTexts, language, "public_reply", { said: clean.slice(0, 100) })! : translate(demoTexts, language, "public_reply_plain")!;
  return `${lead}\n\n${footer}`;
}

/** Fixed answers, to try the program and test it without a model. Saying "fight" starts one. */
export function modelDemo(onRequest: (request: Request) => void = () => {}, options: DemoOptions = {}) {
  return definePlugin({ id: "official.model-demo", scope: "host" })
    .provide(model, {
      async supportsParallelText() { return true; },
      async text({ purpose, messages, tools, preview }, ctx) {
        onRequest({ purpose, messages, tools });
        const said = messages.at(-1)?.text.split("[passage]\n").at(-1)!.split("\n\n[facts]")[0] ?? ""; // Only what is new.
        const usage = { input: 0, cached: 0, output: 0 };
        if (purpose === "suggest") return { model: "demo", text: "", toolCalls: [], usage };
        if (purpose === "compact") {
          const turns = (messages.at(-1)?.text.match(/^Player:/gm) ?? []).length;
          return { model: "demo", text: `(demo) Condensed ${turns} earlier passages.`, toolCalls: [], usage };
        }
        if (purpose === "judge") {
          const fight = said.includes("A wolf steps out") && tools.some((t) => t.name === "combat@1/start");
          const wolf = { name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } };
          return { model: "demo", text: "", toolCalls: fight ? [wolf] : [], usage };
        }
        const text = options.publicGuide
          ? publicDemoReply(purpose, messages, ctx.language, options.allowModel === true, options.worldHints)
          : said.includes("fight")
            ? "A wolf steps out of the dark."
            : `(demo) You are heard: ${said}`;
        if (preview) await ctx.preview(text);
        return { model: "demo", text, toolCalls: [], usage };
      },
    })
    .provide(decision, {
      async decide({ questions }) {
        const answers = Object.fromEntries(
          Object.entries(questions).map(([id, q]) => {
            if (q.type === "choice") {
              const keys = Object.keys(q.criteria), choice = keys[0]!;
              return [id, { type: "choice" as const, choice, probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 1 : 0])) }];
            }
            if (q.type === "score") return [id, { type: "score" as const, score: (q.criteria.length - 1) / 2 }];
            return [id, { type: "boolean" as const, probability: 0.5 }];
          }),
        );
        return { model: "demo", answers, usage: { input: 0, cached: 0, output: 0 } };
      },
    });
}
