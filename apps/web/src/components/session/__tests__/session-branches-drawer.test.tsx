import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { TurnNodeSummary } from "@covel/shared/branch";
import type { SessionActions } from "@/stores/session-store/context.js";
import { initialState } from "@/stores/session-store/reducer.js";
import { SessionBranchesDrawer } from "../session-branches-drawer.js";

const renameBranchNode = vi.hoisted(() =>
  vi.fn<SessionActions["renameBranchNode"]>(),
);
vi.mock("@/stores/session-store.js", () => ({
  useSession: () => ({ state, renameBranchNode }),
}));

const opening = {
  id: "opening",
  parentNodeId: null,
  activeChildId: "turn",
  seq: 0,
  turnId: "opening-turn",
  logicalTurn: 0,
  checkpointKind: "base",
  createdAt: "2026-09-19T00:00:00Z",
} satisfies TurnNodeSummary;
const turn = {
  ...opening,
  id: "turn",
  parentNodeId: opening.id,
  activeChildId: null,
  seq: 1,
  turnId: "first-turn",
  logicalTurn: 1,
};

const state = {
  ...initialState,
  branchTree: { activeNodeId: turn.id, branchEpoch: 0, nodes: [opening, turn] },
};

afterEach(async () => {
  cleanup();
  renameBranchNode.mockReset();
  await i18n.changeLanguage("zh-CN");
});

it.each(["submit", "cancel"])(
  "keeps a composing rename in the drawer and lets a normal key %s it",
  async (finish) => {
    await i18n.changeLanguage("en-US");
    renameBranchNode.mockResolvedValue(true);
    const onOpenChange = vi.fn();
    render(
      <SessionBranchesDrawer
        open
        onOpenChange={onOpenChange}
        onOpenSnapshots={vi.fn()}
      />,
    );
    const rename = screen.getByRole("button", { name: "Rename Turn 1" });
    rename.focus();
    fireEvent.click(rename);
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Rename Turn 1",
    });
    fireEvent.change(input, { target: { value: "南方小路" } });
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(
      true,
    );
    expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(
      false,
    );
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(input.value).toBe("南方小路");
    expect(renameBranchNode).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: finish === "submit" ? "Enter" : "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    if (finish === "submit")
      expect(renameBranchNode).toHaveBeenCalledExactlyOnceWith(
        turn.id,
        "南方小路",
      );
    else expect(renameBranchNode).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(rename);
  },
);
