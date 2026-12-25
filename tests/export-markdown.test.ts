import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShownStep } from "../web/messages.ts";
import { formatStoryMarkdown, markdownFilename } from "../web/shared/export-markdown.ts";

test("formatStoryMarkdown renders heading, player speech, prose, cards, and notices cleanly without HTML or non-story controls", () => {
  const steps: ShownStep[] = [
    {
      seq: 1,
      parent: null,
      shows: [
        { story: true, block: { type: "text", text: "Salt mist clings to the timber pier." } },
        {
          story: false,
          block: {
            type: "choices",
            options: [{ label: "Walk inland", call: "main@1/respond", input: { text: "Walk inland" } }],
          },
        },
      ],
    },
    {
      seq: 2,
      parent: 1,
      said: "I raise my lantern.\nWho goes there?",
      shows: [
        { story: false, block: { type: "text", text: "Lantern oil: -1\nStealth broken" } },
        {
          story: false,
          block: {
            type: "card",
            title: "Perception Check",
            text: "You spot footprints in the wet gravel.",
            image: "/assets/secret-img-id",
            rows: [
              { name: "Roll", value: "16 vs 12" },
              { name: "Outcome", value: "Success" },
            ],
          },
        },
        { story: false, block: { type: "sound", asset: "/assets/rain.ogg", loop: true } },
        {
          story: false,
          block: {
            type: "form",
            title: "Allocate",
            submit: "Apply",
            call: "sheet@1/set",
            input: {},
            inline: true,
            fields: [{ kind: "number", name: "hp", label: "HP", value: 10, min: 0, max: 20, step: 1 }],
          },
        },
        { story: true, block: { type: "text", text: "A figure steps from beneath the watchtower arch." } },
      ],
    },
  ];

  const md = formatStoryMarkdown("Mistport\nChronicle", steps);
  assert.ok(md.startsWith("# Mistport Chronicle\n\n"));
  assert.match(md, /Salt mist clings to the timber pier\./);
  assert.match(md, /\n\n---\n\n> I raise my lantern\.\n> Who goes there\?/);
  assert.match(md, /- Lantern oil: -1\n- Stealth broken/);
  assert.match(md, /### Perception Check/);
  assert.match(md, /You spot footprints in the wet gravel\./);
  assert.match(md, /- \*\*Roll\*\*: 16 vs 12\n- \*\*Outcome\*\*: Success/);
  assert.match(md, /A figure steps from beneath the watchtower arch\./);
  assert.doesNotMatch(md, /<[a-z!/]/i, "markdown export must not emit HTML tags");
  assert.doesNotMatch(md, /secret-img-id|rain\.ogg|Walk inland|Allocate/, "must omit asset refs, sounds, choices, and forms");
});

test("formatStoryMarkdown handles empty steps and markdownFilename sanitizes names cleanly", () => {
  assert.equal(formatStoryMarkdown("   ", []), "# Story\n");
  assert.equal(markdownFilename("Lantern Barrow: Act I!"), "lantern-barrow-act-i.md");
  assert.equal(markdownFilename("\u96fe\u6e2f", "mistport-abc1"), "mistport-abc1.md");
  assert.equal(markdownFilename("\u96fe\u6e2f"), "story.md");
  assert.equal(markdownFilename("", "mistport-abc1"), "mistport-abc1.md");
});
