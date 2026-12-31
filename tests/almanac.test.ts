import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, main, type Json } from "#kernel";
import { lore, loreProfileSchema, type LoreEntryView, type LoreProfile } from "#contracts/lore";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createPluginHarness, official } from "./plugin-harness.ts";

type SearchResult = { total: number; counts: Record<"person" | "place" | "item" | "legend", number>; entries: LoreEntryView[] };

async function loreHarness(entries: Json = []) {
  const h = await createPluginHarness({ "official.lore": { entries } }, { plugins: ["official.narrator", "official.bookkeeper", "official.lore"] });
  const opening = h.asked.find((r) => r.purpose === "narrate")?.last ?? "";
  const panel = async (lang = "en", target = h.game) =>
    (await h.viewsOf(target, lang, "panel")).filter((v) => v.plugin === "official.lore").map((v) => v.block);
  const search = async (input: Json = {}): Promise<SearchResult> => {
    const res = await h.game.call("lore@1/search", input);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as SearchResult;
  };
  return { ...h, opening, panel, search };
}

test("unlearned and hidden lore stay secret until unlocked, bookkeeper discovers 4 categories with dedup, and filters work across undo/restore", async () => {
  const h = await loreHarness([
    { id: "su", name: "Su Yao", keys: ["Yao"], category: "person", about: "Appraiser.", text: "SECRET_SU", image: "w/su.webp" },
    { id: "crypt", name: "Sunken Crypt", category: "place", hidden: true, about: "Flooded vault.", text: "SECRET_CRYPT" },
    { id: "back", name: "Backstage", text: "SECRET_NARRATOR_ONLY" },
    { id: "tide", name: "Harbor Tide", always: true, text: "VISIBLE_ALWAYS" },
    { id: "bell", name: "Old Bell", category: "legend", always: true, hidden: true, about: "Rings four times.", text: "SECRET_BELL" },
  ]);

  assert.match(h.opening, /Harbor Tide: VISIBLE_ALWAYS/);
  assert.doesNotMatch(h.opening, /SECRET_BELL|SECRET_CRYPT/);
  assert.deepEqual(await h.panel(), []);
  assert.equal((await h.search({ query: "Crypt" })).total, 0);

  // Mentioning hidden entries never reveals them; narrator-only stays off panel.
  const t1 = await h.turn("Ask about Sunken Crypt, Old Bell, and Backstage", "Silence.");
  assert.doesNotMatch(t1.narrator, /SECRET_CRYPT|SECRET_BELL/);
  assert.match(t1.narrator, /SECRET_NARRATOR_ONLY/);
  assert.equal((await h.search()).total, 0);

  // Unlock hidden entries + discover all 4 categories + deduplicate alias update.
  await h.turn(
    "Pry grate and meet Su Yao", "You enter the Sunken Crypt and hear the Old Bell.",
    { name: "lore@1/learn", input: { id: "su", name: "Su Yao", category: "person", keys: ["Ada"], about: "Born Ada." } },
    { name: "lore@1/learn", input: { name: "Ada", category: "person", keys: ["su yao"], about: "Another name." } },
    { name: "lore@1/learn", input: { id: "crypt", name: "Sunken Crypt", category: "place" } },
    { name: "lore@1/learn", input: { id: "bell", name: "Old Bell", category: "legend" } },
    { name: "lore@1/learn", input: { name: "Lantern Wharf", category: "place", about: "Collapsed dock.", keys: ["Old Wharf"] } },
    { name: "lore@1/learn", input: { name: "Tide Compass", category: "item", about: "Points to relics." } },
  );
  assert.doesNotMatch(JSON.stringify(await h.search()) + JSON.stringify(await h.panel()), /SECRET_/);
  const t2 = await h.turn("What else about Old Wharf?", "Salt Fangs watch it.",
    { name: "lore@1/learn", input: { name: "Yao", category: "person", about: "Checks the seals." } },
    { name: "lore@1/learn", input: { name: "old wharf", category: "place", about: "Watched by Salt Fangs." } },
    { name: "lore@1/learn", input: { name: "Lantern Wharf", category: "place", about: "Watched by Salt Fangs." } },
  );
  assert.ok(t2.judge.includes(JSON.stringify({ id: "su", name: "Su Yao", category: "person", keys: ["Yao"] })));
  const su = (await h.search({ category: "person" })).entries[0]!;
  assert.deepEqual([su.name, su.keys, su.about], ["Su Yao", ["Yao"], "Appraiser. Checks the seals."]);
  assert.match(t2.narrator, /Sunken Crypt: SECRET_CRYPT[\s\S]*Old Bell: SECRET_BELL/);
  assert.equal((await h.search({ query: "Salt Fangs" })).entries[0]?.about, "Collapsed dock. Watched by Salt Fangs.");
  assert.deepEqual((await h.search()).counts, { person: 1, place: 2, item: 1, legend: 1 });
  assert.ok((await h.panel("zh")).some((b) => b.type === "card" && b.title === "\u5730\u70b9\uff082\uff09"));
  assert.ok((await h.panel("ja")).some((b) => b.type === "card" && b.title === "\u5834\u6240 (2)"));

  // Read-only Codex: no filter write method or inline form; lore@1/search handles filtering with 0 steps; undo/restore/disable stay clean.
  assert.equal((await h.panel("en")).some((b) => b.type === "form"), false);
  const badFilter = await h.game.call("lore@1/filter", { category: "place" });
  assert.equal(!badFilter.ok && badFilter.error.code, "not_found");
  const beforeSearch = h.game.steps().length;
  assert.equal((await h.search({ category: "place" })).entries.length, 2);
  assert.equal((await h.search({ query: "nonexistent" })).entries.length, 0);
  assert.equal(h.game.steps().length, beforeSearch);
  assert.ok((await h.panel("en", await h.roundTrip("lore-copy"))).some((b) => b.type === "card" && b.title === "Places (2)"));
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.lore"] })).ok);
  assert.deepEqual(await h.panel(), []);

  // Simple person-only world keeps uncluttered portrait card.
  const simple = await loreHarness([{ id: "ann", name: "Ann", person: true, about: "Bakes bread.", text: "Secret.", image: "w/ann.webp" }]);
  await simple.turn("Hello Ann", "She waves.");
  assert.deepEqual(await simple.panel(), [{ type: "card", title: "Ann", text: "Bakes bread.", image: "w/ann.webp", rows: [] }]);
});

test("hidden lore requires exact id+category, dynamic ids stay isolated, >100 entries chunk, and secondaryKeys/caseSensitive/priority/tags work", async () => {
  // 1. Exact id + category unlock, category-scoped/non-ambiguous alias matching, and >100 row chunking.
  const h = await loreHarness([
    { id: "vault", name: "The Vault", category: "place", hidden: true, keys: ["Bank"], about: "Hidden bank vault.", text: "VAULT_SECRET" },
    { id: "broker", name: "Broker", category: "person", hidden: true, text: "PRIVATE_BROKER" },
    { id: "dock-a", name: "North Pier", category: "place", keys: ["Old Dock"], about: "North.", text: "N." },
    { id: "dock-b", name: "South Pier", category: "place", keys: ["Old Dock"], about: "South.", text: "S." },
  ]);
  await h.turn("Meet Bank", "Waves.", { name: "lore@1/learn", input: { name: "Bank", category: "person", about: "Teller.", keys: ["Broker"] } });
  assert.deepEqual((await h.search({ query: "Broker" })).entries.map((e) => e.name), ["Bank"]);
  assert.equal((await h.search({ category: "place" })).entries.length, 0);
  const t2 = await h.turn(
    "Check bank", "Ordinary.",
    { name: "lore@1/learn", input: { id: "wrong", name: "The Vault", category: "place", about: "Guess." } },
    { name: "lore@1/learn", input: { id: "vault", name: "The Vault", category: "person" } },
    { name: "lore@1/learn", input: { name: "Bank", category: "place", about: "Counting house." } },
    { name: "lore@1/learn", input: { name: "Old Dock", category: "place", about: "Ambiguous." } },
  );
  assert.doesNotMatch(t2.narrator, /VAULT_SECRET|PRIVATE_BROKER/);
  assert.equal((await h.search({ query: "Vault" })).entries.length, 0);
  assert.equal((await h.search({ query: "Ambiguous" })).entries.length, 0);
  await h.turn("Crack vault", "Door opens.", { name: "lore@1/learn", input: { id: "vault", name: "The Vault", category: "place" } });
  assert.equal((await h.search({ query: "Vault" })).entries.length, 1);

  const calls98 = Array.from({ length: 98 }, (_, i) => ({ name: "lore@1/learn", input: { name: `Berth ${i + 1}`, category: "place", about: `Berth ${i + 1}.` } }));
  await h.turn("Map berths", "Sketched.", ...calls98);
  assert.deepEqual((await h.panel()).filter((b) => b.type === "card" && b.title.startsWith("Places")).map((b) => (b.type === "card" ? b.rows.length : 0)), [100]);
  await h.turn("Berth 99", "Marked.", { name: "lore@1/learn", input: { name: "Berth 99", category: "place", about: "Berth 99." } });
  const sCards = (await h.panel()).filter((b) => b.type === "card" && b.title.startsWith("Places"));
  assert.deepEqual(sCards.map((b) => (b.type === "card" ? b.rows.length : 0)), [100, 1]);
  assert.ok((await h.search({ query: "e" })).entries.length >= 100);

  // 2. Dynamic entry stays isolated when a hidden preset later reuses the same id.
  const dyn = await loreHarness([]);
  await dyn.turn("Meet Bank", "Clerk nods.", { name: "lore@1/learn", input: { name: "Bank", category: "person", about: "Clerk" } });
  const bankId = (await dyn.search({ category: "person" })).entries[0]!.id;
  assert.ok((await dyn.game.call("kernel@1/change", { add: { "official.lore": { entries: [{ id: bankId, name: "Vault", category: "place", hidden: true, about: "SECRET-H", text: "VAULT_SEC" }] } } })).ok);
  assert.equal((await dyn.search()).total, 1);
  assert.doesNotMatch((await dyn.turn("Ask", "Wind.")).narrator, /VAULT_SEC/);
  await dyn.turn("Unlock", "Opens.", { name: "lore@1/learn", input: { id: bankId, name: "Vault", category: "place" } });
  assert.match((await dyn.turn("Peer", "Stone.")).narrator, /Vault: VAULT_SEC/);

  // 3. secondaryKeys AND matching, caseSensitive, priority top-4 ordering, and tags/rarity search & display.
  const adv = await loreHarness([
    { id: "sigil", name: "Solar Sigil", keys: ["sigil"], secondaryKeys: ["altar", "obsidian"], category: "item", about: "Warm bronze disc.", text: "SIGIL_LORE", tags: ["relic", "sun"], rarity: "rare" },
    { id: "arc", name: "ARC", caseSensitive: true, category: "legend", about: "Beacon code.", text: "ARC_LORE", tags: ["signal"] },
    { id: "low", name: "Pebble", keys: ["trigger"], priority: 1, category: "item", about: "Low.", text: "LOW_LORE" },
    { id: "p2", name: "P2", keys: ["trigger"], priority: 20, category: "item", about: "P2.", text: "P2_LORE" },
    { id: "p3", name: "P3", keys: ["trigger"], priority: 50, category: "item", about: "P3.", text: "P3_LORE" },
    { id: "p4", name: "P4", keys: ["trigger"], priority: 30, category: "item", about: "P4.", text: "P4_LORE" },
    { id: "top", name: "Crown", keys: ["trigger"], priority: 100, category: "item", about: "Top.", text: "TOP_LORE" },
  ]);
  assert.doesNotMatch((await adv.turn("See a sigil and an arc.", "Nothing.")).narrator, /SIGIL_LORE|ARC_LORE/);
  const hit = await adv.turn("Lay the sigil on the obsidian altar while ARC pulses.", "Light flares.");
  assert.match(hit.narrator, /Solar Sigil: SIGIL_LORE[\s\S]*ARC: ARC_LORE/);
  assert.deepEqual((await adv.search({ query: "relic" })).entries.map((e) => e.id), ["sigil"]);
  assert.deepEqual((await adv.search({ query: "rare" })).entries.map((e) => e.id), ["sigil"]);
  assert.deepEqual((await adv.search({ query: "sun" })).entries.map((e) => e.id), ["sigil"]);
  assert.deepEqual((await adv.panel()).find((b) => b.type === "card" && b.title === "Items (1)"), {
    type: "card", title: "Items (1)", rows: [{ name: "Solar Sigil", value: "Warm bronze disc. ([rare] #relic #sun)" }],
  });
  const burst = await adv.turn("trigger", "Relics respond.");
  assert.match(burst.narrator, /Crown: TOP_LORE/);
  assert.doesNotMatch(burst.narrator, /LOW_LORE/);
  assert.ok(burst.narrator.indexOf("Crown: TOP_LORE") < burst.narrator.indexOf("P3: P3_LORE"));
  assert.ok(burst.narrator.indexOf("P3: P3_LORE") < burst.narrator.indexOf("P4: P4_LORE"));
});

test("in-scene person entries auto-trigger and sort first, narrator-only voice/rules stay bounded and never leak, hidden stays isolated, and scene is optional", async () => {
  const longVoice = `VOICE_PREFIX_${"v".repeat(340)}_VOICE_TAIL`;
  const longRules = ["RULE_ONE", `RULE_TWO_${"r".repeat(300)}_RULE_TAIL`];
  const h = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "pier", name: "Pier" }],
        cast: [
          { id: "su", name: "Su Yao" },
          { id: "alias-only", name: "Stranger", aliases: ["Lantern Keeper"] },
          { id: "mole", name: "Hidden Mole" },
        ],
        start: { place: "pier", present: ["su", "alias-only", "mole"] },
      },
      "official.lore": {
        entries: [
          { id: "far", name: "High Relic", always: true, priority: 100, category: "item", about: "Distant.", text: "FAR_LORE" },
          { id: "su", name: "Su Yao", category: "person", priority: 1, about: "Appraiser.", text: "SU_LORE", voice: longVoice, rules: longRules, secrets: ["SU_PRIVATE_SECRET"] },
          { id: "keeper", name: "Old Ge", keys: ["lantern keeper"], person: true, priority: 0, about: "Watchman.", text: "GE_LORE", voice: "Gravelly whisper.", rules: ["Never names the buyer."], secrets: ["GE_PRIVATE_SECRET"] },
          { id: "mole", name: "Hidden Mole", category: "person", hidden: true, priority: 99, about: "Mole.", text: "MOLE_SECRET", voice: "MOLE_VOICE", rules: ["MOLE_RULE"], secrets: ["MOLE_PRIVATE_SECRET"] },
        ],
      },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.scene", "official.lore"] },
  );

  // In-scene person entries (matched by id and by alias/key) auto-trigger and sort ahead of higher-priority off-scene entries.
  const opening = h.asked.find((r) => r.purpose === "narrate")?.last ?? "";
  assert.match(opening, /Su Yao: SU_LORE \[Voice: VOICE_PREFIX_/);
  assert.match(opening, /Old Ge: GE_LORE \[Voice: Gravelly whisper\. \| Rules: Never names the buyer\.\]/);
  assert.ok(opening.indexOf("Su Yao: SU_LORE") < opening.indexOf("High Relic: FAR_LORE"));
  assert.ok(opening.indexOf("Old Ge: GE_LORE") < opening.indexOf("High Relic: FAR_LORE"));
  // Voice and combined voice+rules are length-bounded.
  assert.doesNotMatch(opening, /_VOICE_TAIL|_RULE_TAIL/);
  // Hidden person in scene NEVER triggers or leaks; secrets NEVER appear in facts@1/tell.
  assert.doesNotMatch(opening, /MOLE_SECRET|MOLE_VOICE|MOLE_RULE|SU_PRIVATE_SECRET|GE_PRIVATE_SECRET|MOLE_PRIVATE_SECRET/);

  // voice, rules, and secrets NEVER leak into view@1/show, lore@1/search, or facts@1/check (judge prompt); secrets never enter facts@1/tell.
  const t1 = await h.turn("Look around.", "Fog rolls in.");
  assert.doesNotMatch(t1.narrator, /MOLE_SECRET|MOLE_VOICE|MOLE_RULE|SU_PRIVATE_SECRET|GE_PRIVATE_SECRET|MOLE_PRIVATE_SECRET/);
  const panelJson = JSON.stringify((await h.viewsOf(h.game, "en", "panel")).filter((v) => v.plugin === "official.lore"));
  const searchRes = await h.game.call("lore@1/search", {});
  assert.ok(searchRes.ok, JSON.stringify(searchRes));
  const leakedSurface = panelJson + JSON.stringify(searchRes.value) + t1.judge;
  assert.doesNotMatch(leakedSurface, /VOICE_PREFIX_|Gravelly whisper|RULE_ONE|Never names the buyer|MOLE_SECRET|MOLE_VOICE|MOLE_RULE|SU_PRIVATE_SECRET|GE_PRIVATE_SECRET|MOLE_PRIVATE_SECRET/);

  // Unlocking hidden person via lore@1/learn reveals text/voice/rules to narrator only, while keeping voice/rules/secrets off player & bookkeeper surfaces and secrets off narrator too.
  await h.turn("Expose the mole.", "Caught red-handed.", { name: "lore@1/learn", input: { id: "mole", name: "Hidden Mole", category: "person" } });
  const t2 = await h.turn("Confront them.", "They confess.");
  assert.match(t2.narrator, /Hidden Mole: MOLE_SECRET \[Voice: MOLE_VOICE \| Rules: MOLE_RULE\]/);
  assert.doesNotMatch(t2.narrator, /MOLE_PRIVATE_SECRET|SU_PRIVATE_SECRET|GE_PRIVATE_SECRET/);
  const searchAfter = await h.game.call("lore@1/search", {});
  assert.ok(searchAfter.ok, JSON.stringify(searchAfter));
  assert.doesNotMatch(JSON.stringify(searchAfter.value) + t2.judge, /MOLE_VOICE|MOLE_RULE|MOLE_PRIVATE_SECRET/);

  // lore@1/profiles refuses player callers and exposes person voice/rules/secrets only to other plugins.
  const playerProfiles = await h.game.call("lore@1/profiles", {});
  assert.equal(!playerProfiles.ok && playerProfiles.error.code, "not_allowed");

  const probe = defineContract("test-lore-probe@1", {
    methods: {
      read: {
        input: z.object({ ids: z.array(z.string()).optional() }).default({}),
        output: z.array(loreProfileSchema),
        effect: "read",
        callers: ["player"],
      },
    },
  });
  const probePlugin = definePlugin({ id: "test.lore-probe", uses: { lores: every(lore) } })
    .provide(main, { respond: async () => null, takeOver: async () => null })
    .provide(probe, {
      async read({ ids }, ctx) {
        return await ctx.use.lores[0]!.profiles(ids ? { ids } : {});
      },
    });
  const pk = createKernel({ plugins: [storageMemory(), probePlugin, ...official.plugins], texts: official.texts });
  const pg = await pk.create({
    id: "lore-prof",
    main: "test.lore-probe",
    plugins: ["test.lore-probe", "official.lore"],
    settings: {
      "official.lore": {
        entries: [
          { id: "far", name: "High Relic", category: "item", text: "ITEM_TEXT" },
          { id: "su", name: "Su Yao", category: "person", text: "SU_TEXT", voice: "Measured.", rules: ["Stays calm."], secrets: ["SU_SECRET"] },
          { id: "ge", name: "Old Ge", keys: ["Lantern Keeper"], person: true, text: "GE_TEXT", voice: "Gravelly.", secrets: ["GE_SECRET"] },
          { id: "mole", name: "Mole", category: "person", hidden: true, about: "Undercover.", text: "MOLE_BG", secrets: ["MOLE_SECRET"] },
        ],
      },
    },
  });
  const allProf = await pg.call("test-lore-probe@1/read", {});
  assert.ok(allProf.ok, JSON.stringify(allProf));
  // Unrevealed hidden:true entries must never appear in lore@1/profiles until learned.
  assert.deepEqual((allProf.value as LoreProfile[]).map((p) => p.id), ["su", "ge"]);
  assert.deepEqual((allProf.value as LoreProfile[])[0], {
    id: "su", name: "Su Yao", keys: [], text: "SU_TEXT", voice: "Measured.", rules: ["Stays calm."], secrets: ["SU_SECRET"],
  });
  const filteredProf = await pg.call("test-lore-probe@1/read", { ids: ["lantern keeper"] });
  assert.ok(filteredProf.ok, JSON.stringify(filteredProf));
  assert.deepEqual((filteredProf.value as LoreProfile[]).map((p) => p.id), ["ge"]);

  // Duplicate entry ids are rejected at create and on mid-game kernel@1/change additions.
  await assert.rejects(
    () =>
      pk.create({
        id: "lore-dup",
        main: "test.lore-probe",
        plugins: ["test.lore-probe", "official.lore"],
        settings: {
          "official.lore": {
            entries: [
              { id: "su", name: "Su", category: "person", text: "PUB" },
              { id: "SU", name: "Su Hidden", category: "person", hidden: true, text: "HIDDEN_DUP" },
            ],
          },
        },
      }),
    /duplicate id/i,
  );
  const dupAdd = await pg.call("kernel@1/change", {
    add: { "official.lore": { entries: [{ id: "su", name: "Dup", category: "person", hidden: true, text: "HIDDEN_DUP" }] } },
  });
  assert.equal(!dupAdd.ok && dupAdd.error.code, "conflict");
  const dupCaseAdd = await pg.call("kernel@1/change", {
    add: { "official.lore": { entries: [{ id: "SU", name: "DupCase", category: "person", hidden: true, text: "HIDDEN_DUP" }] } },
  });
  assert.equal(!dupCaseAdd.ok && dupCaseAdd.error.code, "invalid_input");

  // Works cleanly without official.scene enabled.
  const noScene = await loreHarness([{ id: "ada", name: "Ada", category: "person", about: "Clerk.", text: "ADA_LORE", voice: "Brisk.", rules: ["Speaks in threes."] }]);
  const t3 = await noScene.turn("Greet Ada", "She nods.");
  assert.match(t3.narrator, /Ada: ADA_LORE \[Voice: Brisk\. \| Rules: Speaks in threes\.\]/);
});
