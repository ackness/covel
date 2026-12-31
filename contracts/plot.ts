import { z } from "zod";
import { defineContract } from "#kernel";

const id = z.string().describe("Its id from the list");
const questStatus = z.enum(["open", "done", "missed"]);

export const questQuery = z.object({
  status: z.enum(["all", "open", "done", "missed"]).default("all"),
  giver: z.string().trim().max(80).default(""),
  query: z.string().trim().max(120).default(""),
});

const questSummary = z.object({
  quest: z.string(),
  status: questStatus,
  done: z.int(),
  all: z.int(),
  about: z.string().optional(),
  giver: z.string().optional(),
  reward: z.string().optional(),
  deadlines: z.array(z.string()),
  goals: z.array(z.object({ goal: z.string(), status: questStatus, deadline: z.string().optional() })),
});

export function matchesQuest(q: z.output<typeof questSummary>, f: z.output<typeof questQuery>): boolean {
  if (f.status !== "all" && q.status !== f.status) return false;
  if (f.giver && q.giver?.toLowerCase() !== f.giver.toLowerCase()) return false;
  if (!f.query) return true;
  const needle = f.query.toLowerCase();
  return [q.quest, q.about, q.giver, q.reward, ...q.deadlines, ...q.goals.map((g) => g.goal)].some((part) => part?.toLowerCase().includes(needle));
}

export const plot = defineContract("plot@1", {
  methods: {
    happened: {
      description: "A point of the plot from the list is true by the end of this passage, also when it became true earlier and was not marked then. Each happens only once, so a late mark counts nothing twice. Not what is only planned, under way or half done.",
      input: z.object({ id }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    lost: {
      description:
        "A point from the list that is a goal of the player can never be reached any more: what it needs is gone for good, or the player has given it up in plain words. Not when it only got harder or has to wait.",
      input: z.object({ id }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    begin: {
      description:
        "The player has just agreed in this passage to do something for somebody, or has plainly set themselves a task, and it will take more than the next moment. Not for an offer without an answer, and NEVER create a new quest if an existing open quest or step already covers the same goal (including when a companion agrees to join an existing objective).",
      input: z.object({
        quest: z.string().min(1).max(60).describe("A short title, in the language of the passage"),
        about: z.string().min(1).max(400).describe("One or two sentences: who wants what and why, and what was promised for it. Only what this passage says openly, nothing from the lists"),
        giver: z.string().trim().min(1).max(80).optional().describe("Who asked the player to do this, if a named person or group did"),
        reward: z.string().trim().min(1).max(160).optional().describe("What was openly promised in return, if anything"),
        goals: z.array(z.string().min(1).max(200)).min(1).max(3).describe("Short goals in order, each a single action or outcome a later passage can confirm. Leave out goals already met, including in this passage. Give actions that can happen in different passages separate goals"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    choose: {
      description: "Take an unlocked hidden choice offered by the plot.",
      input: z.object({ id: z.string().min(1) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    search: {
      description: "Search and filter visible quests by status, giver, or text.",
      input: questQuery,
      output: z.array(questSummary),
      effect: "read",
      callers: ["player", "plugin"],
    },
    settle: {
      description: "Settle automatic plot points and deadlines before reading facts.",
      input: z.null(),
      output: z.null(),
      effect: "write",
      callers: ["plugin"],
    },
    facts: {
      description: "Read settled facts and the destination of facts triggered by arrival in this step.",
      input: z.null(),
      output: z.object({ facts: z.record(z.string(), z.string()), arrivals: z.record(z.string(), z.string()) }),
      effect: "read",
      callers: ["plugin"],
      optional: true,
    },
  },
});
