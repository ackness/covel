import { definePlugin } from "#kernel";
import { decision } from "#contracts/decision";
import { model, type Message } from "#contracts/model";

export type Request = { purpose: string; messages: Message[]; tools: { name: string; description: string }[] };

/** Fixed answers, to try the program and test it without a model. Saying "fight" starts one. */
export function modelDemo(onRequest: (request: Request) => void = () => {}) {
  return definePlugin({ id: "official.model-demo", scope: "host" })
    .provide(model, {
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
        const text = said.includes("fight") ? "A wolf steps out of the dark." : `(demo) You are heard: ${said}`;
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
