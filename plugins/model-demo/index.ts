import { definePlugin } from "#kernel";
import { model, type Message } from "#contracts/model";

export type Request = { messages: Message[]; tools: { name: string; description: string }[] };

/** Fixed answers, to try the program and test it without a model. */
export function modelDemo(onRequest: (request: Request) => void = () => {}) {
  return definePlugin({ id: "official.model-demo", scope: "host" }).provide(model, {
    async text({ messages, tools, preview }, ctx) {
      onRequest({ messages, tools });
      const last = messages.at(-1);
      const said = last?.role === "user" ? last.text : "";
      const fight = /fight/.test(said) && tools.some((t) => t.name === "combat@1/start");
      const text = fight ? "A wolf steps out of the dark." : `(demo) You are heard: ${said}`;
      if (preview) await ctx.preview(text);
      return {
        message: {
          role: "assistant" as const,
          text,
          toolCalls: fight
            ? [{ id: `call-${messages.length}`, name: "combat@1/start", input: { enemy: "Wolf", hp: 8, attack: 3 } }]
            : [],
        },
        usage: { input: 0, cached: 0, output: 0 },
      };
    },
  });
}
