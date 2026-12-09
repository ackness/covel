// @vitest-environment node
import { beforeAll, expect, it } from "vitest";
import i18n from "@/i18n/index.js";
import { orderedSaveHistory, suggestForkName } from "../session-display.js";
import type { SessionRecord } from "@/services/api.js";

beforeAll(async () => {
  await i18n.changeLanguage("en-US");
});

function save(
  id: string,
  saveName: string,
  parentSessionId?: string | null,
): SessionRecord {
  return {
    id,
    saveName,
    worldId: "world",
    locale: "en-US",
    status: "active",
    phase: "playing",
    completedPlayerTurns: 0,
    setupRuntimes: {},
    activePlugins: [],
    autoAdvanceLimit: 0,
    seats: [],
    updatedAt: "2026-01-01T00:00:00Z",
    createdAt: "2026-01-01T00:00:00Z",
    ...(parentSessionId !== undefined && {
      forkOrigin: { parentSessionId, completedPlayerTurns: 0 },
    }),
  };
}

it("suggests the first free sibling name after renaming or deleting a child", () => {
  const parent = save("root", "Story");
  const first = save("one", "Story-Fork-1", parent.id);
  const third = save("three", "Story-Fork-3", parent.id);
  const unrelated = save("unrelated", "Story-Fork-2", "another-parent");
  expect(suggestForkName(i18n.t, parent, [first, third, unrelated])).toBe(
    "Story-Fork-2",
  );
  expect(
    suggestForkName(i18n.t, parent, [{ ...first, saveName: "Renamed" }, third]),
  ).toBe("Story-Fork-1");
});

it("reserves space for a two-digit suffix without splitting emoji", () => {
  const parent = save("root", "🌟".repeat(40));
  const siblings: SessionRecord[] = [];
  for (let n = 1; n <= 9; n++) {
    siblings.push(
      save(String(n), suggestForkName(i18n.t, parent, siblings), parent.id),
    );
  }
  expect(suggestForkName(i18n.t, parent, siblings)).toBe(
    `${"🌟".repeat(36)}-Fork-10`,
  );
});

it("groups descendants under their parents and leaves orphans accessible", () => {
  const root = save("root", "Root");
  const child = save("child", "Child", root.id);
  const grandchild = save("grandchild", "Grandchild", child.id);
  const orphan = save("orphan", "Orphan", "deleted");
  expect(
    orderedSaveHistory([grandchild, child, root, orphan]).map(
      ({ session, depth }) => [session.id, depth],
    ),
  ).toEqual([
    ["root", 0],
    ["child", 1],
    ["grandchild", 2],
    ["orphan", 0],
  ]);
});
