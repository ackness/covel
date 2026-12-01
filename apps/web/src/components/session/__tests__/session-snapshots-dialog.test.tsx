import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import type { SessionRecord } from "@/services/api.js";
import { SessionSnapshotsDialog } from "../session-snapshots-dialog.js";

const service = vi.hoisted(() => ({
  listSessions: vi.fn(),
  listSessionSnapshots: vi.fn(),
  forkSessionFromSnapshot: vi.fn(),
}));
vi.mock("@/services/data-service.js", () => ({
  getDataService: () => service,
}));

it("cancels without creating a save and submits the edited name once", async () => {
  await i18n.changeLanguage("en-US");
  const session: SessionRecord = {
    id: "parent",
    worldId: "world",
    locale: "en-US",
    status: "active",
    phase: "playing",
    completedPlayerTurns: 5,
    setupRuntimes: {},
    seats: [],
    activePlugins: [],
    autoAdvanceLimit: 0,
    saveName: "First",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  service.listSessions.mockResolvedValue([session]);
  service.listSessionSnapshots.mockResolvedValue({
    items: [
      {
        id: "snapshot",
        kind: "manual",
        completedPlayerTurns: 3,
        createdAt: session.createdAt,
      },
    ],
    nextCursor: null,
  });
  let finish!: (fork: { sessionId: string }) => void;
  service.forkSessionFromSnapshot.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const onOpenFork = vi.fn();
  render(
    <SessionSnapshotsDialog
      session={session}
      worldSessions={[session]}
      executing={false}
      onClose={vi.fn()}
      onOpenFork={onOpenFork}
      onViewSaves={vi.fn()}
    />,
  );
  const choose = async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select Manual snapshot/ }),
    );
    return screen.findByRole("textbox", { name: "Save name" });
  };
  expect(await choose()).toHaveProperty("value", "First-Fork-1");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(service.forkSessionFromSnapshot).not.toHaveBeenCalled();
  const input = await choose();
  fireEvent.change(input, { target: { value: "New path" } });
  const form = input.closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(service.forkSessionFromSnapshot).toHaveBeenCalledExactlyOnceWith(
    "parent",
    "snapshot",
    "New path",
  );
  finish({ sessionId: "child" });
  await waitFor(() => expect(onOpenFork).toHaveBeenCalledWith("child"));
});
