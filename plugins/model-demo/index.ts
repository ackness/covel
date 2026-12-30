import { join } from "node:path";
import { definePlugin, translate, type Values } from "#kernel";
import { decision } from "#contracts/decision";
import { projectPlayerPrompt } from "#contracts/history";
import { model, type Message } from "#contracts/model";
import { readTexts } from "../../cli/texts.ts";

export type Request = { purpose: string; messages: Message[]; tools: { name: string; description: string }[] };
type WorldHint = { id: string; texts: string[]; cast: Record<string, string>[] };
export type DemoOptions = { allowModel?: boolean; worldHints: readonly WorldHint[] };

const demoTexts = readTexts(join(import.meta.dirname, "texts"));

function webReply(purpose: string, messages: readonly Message[], options: DemoOptions, t: (key: string) => string | undefined): string {
  const system = messages.find((m) => m.role === "system")?.text ?? "";
  const hint = options.worldHints.find((w) => w.texts.some((text) => system.endsWith("\n\n" + text)));
  const world = hint?.id.replaceAll("-", "_") ?? "default";
  const turns = messages.filter((m) => m.role === "assistant").length;
  const latest = messages.at(-1)?.text ?? "";
  if (purpose === "actor") {
    const role = system.split("\n", 1)[0]!;
    const speaker = hint?.cast.find((names) => Object.values(names).some((name) => name && role.includes(name)))?.en;
    const part = speaker && t("actor_" + world + "_" + speaker.toLowerCase().replaceAll(" ", "_"));
    const lines = (part ?? t("actor_default")!).split("\n");
    if (part) return lines[turns % lines.length]!;
    const cue = latest.split("\n\n[facts]")[0]!;
    const last = lines.findIndex((line) => cue.endsWith(": " + line));
    return lines[(last < 0 ? turns * 2 : last + 1) % lines.length]!;
  }
  if (options.allowModel === undefined && projectPlayerPrompt(latest) === "fight") return t("demo_fight")!;
  const prefix = turns ? "sample_" : "opening_";
  const scene = t(prefix + world) ?? t(prefix + "default")!;
  return options.allowModel === undefined ? scene : `${scene}\n\n${t(options.allowModel ? "public_footer_configure" : "public_footer_demo_only")}`;
}

/** Fixed answers, to try the program and test it without a model. Saying "fight" starts one. */
export function modelDemo(onRequest: (request: Request) => void = () => {}, web?: DemoOptions) {
  return definePlugin({ id: "official.model-demo", scope: "host" })
    .provide(model, {
      async supportsParallelText() { return true; },
      async text({ purpose, messages, tools, preview }, ctx) {
        onRequest({ purpose, messages, tools });
        const said = messages.at(-1)?.text.split("[passage]\n").at(-1)!.split("\n\n[facts]")[0] ?? ""; // Only what is new.
        const reply = { model: "demo", text: "", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
        if (purpose === "suggest") return reply;
        const t = (key: string, values?: Values) => translate(demoTexts, ctx.language, key, values);
        if (purpose === "compact") {
          const turns = (messages.at(-1)?.text.match(/^Player:/gm) ?? []).length;
          return { ...reply, text: t("demo_compact", { count: turns })! };
        }
        if (purpose === "judge") {
          const fight = said.includes(t("demo_fight")!) && tools.some((tool) => tool.name === "combat@1/start");
          const wolf = { name: "combat@1/start", input: { enemy: t("demo_wolf")!, hp: 8, attack: 3 } };
          return { ...reply, toolCalls: fight ? [wolf] : [] };
        }
        const player = projectPlayerPrompt(said);
        let text: string;
        if (web) text = webReply(purpose, messages, web, t);
        else if (!player) text = t("demo_ready")!;
        else if (player.includes("fight")) text = t("demo_fight")!;
        else text = t("demo_heard", { said: player })!;
        if (preview) await ctx.preview(text);
        return { ...reply, text };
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
