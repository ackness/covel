import { z } from "zod";
import { defineContract } from "#kernel";

export const musicTrackInfoSchema = z.object({
  id: z.string(), title: z.string().optional(), place: z.string().optional(), mood: z.string().optional(),
  time: z.string().optional(), tags: z.array(z.string()).default([]), loop: z.boolean(),
});

export const musicStateSchema = z.object({
  mode: z.enum(["auto", "manual", "muted"]), track: z.string().nullable(), asset: z.string().nullable(),
  loop: z.boolean(), tracks: z.array(musicTrackInfoSchema),
});
export type MusicState = z.infer<typeof musicStateSchema>;

export const music = defineContract("music@1", {
  methods: {
    current: {
      description: "Current music playback mode, active track, and configured world tracks.",
      input: z.null(), output: musicStateSchema, effect: "read", callers: ["plugin", "player"],
    },
    play: {
      description:
        "Switch background music to a configured track (by id, title, or tag) or play a one-shot cue when story tone shifts sharply. Only configured tracks are allowed; master volume is never controllable.",
      input: z.object({
        track: z.string().trim().min(1).optional().describe("Configured track id or title"),
        tag: z.string().trim().min(1).optional().describe("Semantic tag, mood, or place to match a configured track"),
        once: z.boolean().default(false).describe("Play once as an event cue without changing the looping background track"),
      }).refine((v) => Boolean(v.track || v.tag), "provide either track or tag"),
      output: z.null(), effect: "write", callers: ["model", "plugin", "player"],
    },
    auto: {
      description: "Return background music to automatic scene, mood, and time-of-day matching.",
      input: z.null(), output: z.null(), effect: "write", callers: ["model", "plugin", "player"],
    },
    silence: {
      description: "Silence background music for a dramatic quiet beat without changing browser volume.",
      input: z.null(), output: z.null(), effect: "write", callers: ["model", "plugin", "player"],
    },
  },
});
