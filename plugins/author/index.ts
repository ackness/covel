import { z } from "zod";
import { definePlugin, fail, kernel, toFailure, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { propose } from "#contracts/propose";

const output = propose.methods.propose.output;
const hasId = (schema: z.core.JSONSchema.JSONSchema): boolean => !!schema.properties?.id || !!schema.anyOf?.some(hasId);

export default definePlugin({ id: "official.author", uses: { model, kernel } }).provide(propose, {
  async propose({ text }, ctx) {
    const lists = await ctx.use.kernel.additions(null);
    const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
    const messages: Message[] = [
      { role: "system", text: ctx.t("rules", { language }) },
      { role: "user", text: JSON.stringify({ lists: lists.map((l) => ({ ...l, known: l.known.slice(0, 40) })), text }) },
    ];
    const tools = [{ name: "propose", description: ctx.t("tool"), input: z.toJSONSchema(output, { io: "input" }) as Json }];
    for (let attempt = 0; ; attempt++) {
      const { toolCalls } = await ctx.use.model.text({ purpose: "author", messages, tools });
      try {
        const call = toolCalls[0];
        if (toolCalls.length !== 1 || call?.name !== "propose") throw fail("invalid_input", "Expected one proposal");
        if (typeof call.input === "string") throw fail("invalid_input", "The arguments are not valid JSON");
        const proposal = output.parse(call.input);
        if (!Object.keys(proposal.add).length && proposal.note) return proposal;
        let count = 0;
        for (const { plugin, list, known, schema } of lists) {
          const entries = proposal.add[plugin]?.[list] ?? [];
          count += entries.length;
          const taken = new Set(known.map((item) => item.id));
          for (const entry of entries) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            delete entry.id;
            if (!hasId(schema as z.core.JSONSchema.JSONSchema)) continue;
            entry.id = ctx.id("entry", (id) => taken.has(id));
            taken.add(entry.id);
          }
        }
        // Only the kernel can check the list permissions and the original schema refinements.
        await ctx.use.kernel.additions(proposal.add);
        if (!count) throw fail("invalid_input", "Expected entries or a note");
        return proposal;
      } catch (error) {
        const reason = toFailure(error).message;
        if (attempt) throw fail("invalid_input", reason);
        messages.push({ role: "assistant", text: JSON.stringify(toolCalls) }, { role: "user", text: reason });
      }
    }
  },
});
