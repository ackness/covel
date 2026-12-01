import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { TurnNodeSummary } from "@covel/shared/branch";
import { buildTurnBranchLookup } from "@/lib/branch-tree.js";
import type { StreamMessage } from "@/stores/session-store/types.js";
import { PlayerTurnBranchControls } from "../player-turn-branch-controls.js";

const timestamp = "2026-09-19T00:00:00Z";
const action = {
  kind: "act",
  actorId: "hero",
  seatId: "main",
  text: "Open the door",
  source: "player",
} as const;
const node: TurnNodeSummary = {
  id: "current",
  parentNodeId: "opening",
  activeChildId: null,
  seq: 2,
  turnId: "turn",
  logicalTurn: 1,
  checkpointKind: "delta",
  createdAt: timestamp,
  inputSummary: {
    kind: "editable-text",
    content: action.text,
    hasUserBubble: true,
    actions: [action],
  },
};
const message: StreamMessage = {
  id: "message",
  role: "user",
  content: action.text,
  timestamp,
  actions: [action],
};

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("zh-CN");
});

function renderControls(current = node, accepted = true) {
  const previous = {
    ...node,
    id: "previous",
    turnId: "previous-turn",
    seq: 1,
    activeChildId: "previous-tip",
  };
  const tip = {
    ...previous,
    id: "previous-tip",
    turnId: "tip-turn",
    parentNodeId: previous.id,
    activeChildId: null,
    seq: 3,
  };
  const info = buildTurnBranchLookup({
    activeNodeId: current.id,
    branchEpoch: 0,
    nodes: [current, previous, tip],
  }).get(current.turnId)!;
  const onSwitch = vi.fn(async () => true);
  const onBranch = vi.fn(async () => accepted);
  render(
    <PlayerTurnBranchControls
      info={info}
      message={message}
      disabled={false}
      onSwitch={onSwitch}
      onBranch={onBranch}
    />,
  );
  return { onSwitch, onBranch };
}

it("exposes the sibling route status and switches to the sibling's active continuation", () => {
  const { onSwitch } = renderControls();
  expect(screen.getByTestId("turn-route-switcher").textContent).toBe("2 / 2");
  expect(
    (
      screen.getByRole("button", {
        name: /Next route at Turn 1/,
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: /Previous route at Turn 1/ }),
  );
  expect(onSwitch).toHaveBeenCalledWith("previous-tip");
});

it("ignores composition keys, preserves the actor and kind, and closes after admission", async () => {
  const { onBranch } = renderControls();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit & branch from Turn 1" }),
  );
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Edit & branch from Turn 1",
  });
  expect(editor.value).toBe(action.text);
  fireEvent.change(editor, { target: { value: "Knock instead" } });
  expect(fireEvent.keyDown(editor, { key: "Enter", isComposing: true })).toBe(
    true,
  );
  expect(fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 })).toBe(true);
  fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
  expect(onBranch).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(editor, { key: "Enter" })).toBe(false);
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(onBranch).toHaveBeenCalledWith("opening", node.id, [
    { kind: "act", actorId: "hero", seatId: "main", text: "Knock instead" },
  ]);
});

it("keeps the draft on composition Escape and closes on ordinary Escape", () => {
  const { onBranch } = renderControls();
  const edit = screen.getByRole("button", {
    name: "Edit & branch from Turn 1",
  });
  edit.focus();
  fireEvent.click(edit);
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(editor, { target: { value: "敲门" } });
  fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
  fireEvent.keyDown(editor, { key: "Escape", keyCode: 229 });
  expect(editor.value).toBe("敲门");
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(edit);
  expect(onBranch).not.toHaveBeenCalled();
});

it("keeps the inline draft after a refused submission", async () => {
  const { onBranch } = renderControls(node, false);
  fireEvent.click(
    screen.getByRole("button", { name: "Edit & branch from Turn 1" }),
  );
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(editor, { target: { value: "Saved draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Branch from here" }));
  await waitFor(() => expect(onBranch).toHaveBeenCalledOnce());
  expect(editor.value).toBe("Saved draft");
});

it("steps back before a structured action without editing its answer", () => {
  const { onSwitch, onBranch } = renderControls({
    ...node,
    inputSummary: {
      kind: "structured-actions",
      content: "Form",
      hasUserBubble: true,
      actions: [],
      replayable: false,
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "Go to the parent of Turn 1" }));
  expect(onSwitch).toHaveBeenCalledWith("opening");
  expect(onBranch).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
});
