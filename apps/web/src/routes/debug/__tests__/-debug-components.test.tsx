import { getTraceData, traceEventIdentity } from "../-debug-helpers.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { SessionSnapshot } from "@covel/shared";
import type * as api from "@/services/api.js";
import { DebugToolbar } from "../-debug-toolbar.js";
import { EventDetailPanel } from "../-event-detail-panel.js";
import { getVisibleTurns } from "../-debug-page-model.js";
import { SessionDataView } from "../-session-data-view.js";
import { SessionSidebar } from "../-session-sidebar.js";
import { TraceTimeline } from "../-trace-timeline.js";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function traceEvent(
  type: string,
  payload: Record<string, unknown> = {},
  seq = 1,
): api.TraceEvent {
  return {
    type,
    requestId: "req",
    traceId: "trace",
    sessionId: "session-a",
    turnId: "turn-a",
    flowId: "flow-a",
    seq,
    timestamp: "2026-05-11T00:00:00.000Z",
    payload,
  };
}

function turn(turnId: string, events: api.TraceEvent[]): api.TurnTrace {
  return {
    turnId,
    flowId: `flow-${turnId}`,
    traceId: `trace-${turnId}`,
    startedAt: "2026-05-11T00:00:00.000Z",
    completedAt: "2026-05-11T00:00:01.250Z",
    eventCount: events.length,
    events: events.map((event, index) => ({
      ...event,
      turnId,
      seq: index + 1,
    })),
  };
}

describe("debug route components", () => {
  it("switches toolbar views and emits category changes", () => {
    const onDebugViewChange = vi.fn();
    const onFilterCategoryChange = vi.fn();

    render(
      <DebugToolbar
        debugView="traces"
        filterCategory={null}
        onDebugViewChange={onDebugViewChange}
        onFilterCategoryChange={onFilterCategoryChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "存档数据" }));
    expect(onDebugViewChange).toHaveBeenCalledWith("data");
    expect(
      screen.getByRole("button", { name: "追踪" }).getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "工具" }));
    expect(onFilterCategoryChange).toHaveBeenCalledWith("tool");
  });

  it("localizes session status metadata in the responsive sidebar", () => {
    const { container } = render(
      <SessionSidebar
        sessions={[
          {
            id: "session-a",
            worldId: "world-a",
            status: "active",
            locale: "zh-CN",
            activePlugins: [],
            createdAt: "2026-05-11T00:00:00.000Z",
            updatedAt: "2026-05-11T00:00:00.000Z",
            phase: "playing",
            autoAdvanceLimit: 3,
            completedPlayerTurns: 2,
            setupRuntimes: {},
            seats: [
              {
                id: "main",
                controller: "human",
                role: "player",
                characters: "auto",
              },
            ],
          },
        ]}
        selectedSessionId="session-a"
        onSelectSession={vi.fn()}
      />,
    );

    expect(screen.getByText("进行中 · 第 2 回合")).toBeDefined();
    expect(container.firstElementChild?.className).toContain("w-full");
    expect(container.firstElementChild?.className).toContain("sm:w-56");
  });

  it("renders snapshot data and trace discovery without route state", () => {
    const snapshot: SessionSnapshot = {
      dimensions: {},
      session: {
        id: "session-data",
        worldId: "world-1",
        phase: "playing",
        completedPlayerTurns: 3,
        setupRuntimes: {},
        locale: "zh-CN",
      },
      messages: [
        {
          id: "message-1",
          role: "assistant",
          content: "The door opens.",
          runtimeId: "story/runtime",
          createdAt: "2026-05-11T00:00:00.000Z",
        },
      ],
      submittedInteractions: [],
      characters: [
        {
          id: "character-1",
          name: "Mira",
          type: "npc",
          description: "Archivist",
          fields: { courage: 3 },
        },
      ],
      executionSteps: [
        {
          type: "runtime.completed",
          turnId: "turn-1",
          payload: { runtimeId: "story/runtime", durationMs: 42 },
          timestamp: "2026-05-11T00:00:00.000Z",
        },
      ],
      plugins: [],
    };
    const discovery: api.TraceDiscovery = {
      framework: {
        pluginManifest: { triggerTypes: ["auto"], outputKinds: ["story"] },
        pluginData: { scope: "session", writePaths: ["plugin.data"] },
        tools: { builtin: ["get-character"] },
        worldData: { sourceKinds: ["json"], mergeModes: ["replace"] },
      },
      plugins: [
        {
          id: "story-plugin",
          displayName: "Story Plugin",
          description: "Story plugin",
          kind: "plugin",
          source: "builtin",
          executionMode: "code" as const,
          hostState: "loaded",
          runtimeCount: 0,
          provides: ["narrative-engine@2"],
          requires: [],
          optional: [],
          conflicts: [],
          extensions: [],
          eventTopics: [],
          tags: [],
          tools: [{ id: "append-story", kind: "builtin" }],
          userSettings: [],
          languages: { text: ["en"], instructions: ["en"] },
          dataSchemas: {},
          worldProjections: {},
          declaredPluginDataNamespaces: [],
          ui: {
            theme: [],
            view: [],
            right: [{ runtimeId: "story/runtime", path: "ui.json" }],
            message: [],
            segment: [],
          },
          runtimes: [],
        },
      ],
      pluginData: [
        {
          pluginId: "story-plugin",
          namespaces: [
            {
              namespace: "state",
              count: 1,
              keys: [
                {
                  key: "chapter",
                  createdAt: "2026-05-11T00:00:00.000Z",
                  updatedAt: "2026-05-11T00:00:00.000Z",
                  valueType: "string",
                },
              ],
            },
          ],
        },
      ],
    };

    render(
      <SessionDataView
        selectedSessionId="session-data"
        snapshotData={snapshot}
        traceDiscovery={discovery}
      />,
    );

    for (const section of [
      /插件依赖的功能/,
      /插件数据索引/,
      /角色/,
      /消息/,
      /执行步骤/,
    ]) {
      fireEvent.click(screen.getByRole("button", { name: section }));
    }

    expect(screen.getByText("Mira")).toBeDefined();
    expect(screen.getByText("The door opens.")).toBeDefined();
    expect(screen.getAllByText("story-plugin").length).toBeGreaterThan(0);
    expect(screen.getByText("chapter")).toBeDefined();
    expect(
      screen.queryByRole("button", { name: /游戏状态|Game State/ }),
    ).toBeNull();
  });

  it("renders trace rows and forwards selected events", () => {
    const onSelectEvent = vi.fn();
    const selectedTurn = turn("turn-a", [
      traceEvent("turn.started", {}, 1),
      traceEvent(
        "tool.completed",
        { label: "inspect", data: { result: "locked" } },
        2,
      ),
    ]);

    render(
      <TraceTimeline
        selectedSessionId="session-a"
        turns={getVisibleTurns([selectedTurn])}
        loading={false}
        expandedTurns={new Set(["turn-a"])}
        expandedRuntimes={new Set()}
        filterCategory={null}
        onToggleTurn={vi.fn()}
        onToggleRuntime={vi.fn()}
        onSelectEvent={onSelectEvent}
      />,
    );

    const eventButton = screen.getByText("tool.completed").closest("button");
    expect(eventButton).toBeTruthy();
    fireEvent.click(eventButton!);

    expect(onSelectEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tool.completed" }),
    );
  });

  it("keeps zero-seq flow events visible and summarizes the failed location", () => {
    const selectedTurn = turn("turn-zero-seq", [
      { ...traceEvent("turn.started"), id: "turn-start" },
      {
        ...traceEvent("runtime.started", {
          runtimeId: "story/narrator",
          pluginId: "story",
          stage: "narrative",
        }),
        id: "runtime-start",
      },
      {
        ...traceEvent("llm.calling", {
          runtimeId: "story/narrator",
          messages: [{ role: "system", content: "rules" }],
        }),
        id: "prompt-call",
      },
      {
        ...traceEvent("runtime.failed", {
          runtimeId: "story/narrator",
          pluginId: "story",
          error: "Provider request timed out",
        }),
        id: "runtime-failed",
      },
    ]);
    selectedTurn.events = selectedTurn.events.map((event) => ({
      ...event,
      seq: 0,
    }));

    render(
      <TraceTimeline
        selectedSessionId="session-a"
        turns={getVisibleTurns([selectedTurn])}
        loading={false}
        expandedTurns={new Set(["turn-zero-seq"])}
        expandedRuntimes={new Set()}
        filterCategory={null}
        onToggleTurn={vi.fn()}
        onToggleRuntime={vi.fn()}
        onSelectEvent={vi.fn()}
      />,
    );

    expect(screen.getByText("turn.started")).toBeDefined();
    expect(screen.getByText("1 次提示词")).toBeDefined();
    expect(
      screen.getAllByText(/Provider request timed out/).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("story · narrative")).toBeDefined();
  });

  it("renders event detail payloads and closes the detail panel", () => {
    const onClose = vi.fn();

    render(
      <EventDetailPanel
        event={traceEvent("tool.calling", {
          detail: JSON.stringify({ target: "door" }),
        })}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("tool.calling")).toBeDefined();
    expect(screen.getAllByText(/target/).length).toBeGreaterThan(0);
    fireEvent.click(
      within(screen.getByText("事件详情").parentElement!).getByText("关闭"),
    );

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("renders current flat prompt payloads with model and tool definitions", () => {
    render(
      <EventDetailPanel
        event={traceEvent("llm.calling", {
          runtimeId: "story/narrator",
          pluginId: "story",
          provider: "openai",
          model: "gpt-test",
          slot: "default",
          attempt: 1,
          messages: [
            { role: "system", content: "SYSTEM RULES: stay in character" },
            { role: "user", content: "USER PROMPT: open the door" },
            {
              role: "assistant",
              content: "Checking first.",
              toolCalls: [
                {
                  id: "call-123",
                  name: "inspect-door",
                  arguments: { target: "door" },
                },
              ],
            },
          ],
          tools: [
            {
              name: "inspect-door",
              description: "Inspect the selected door",
              jsonSchema: { type: "object" },
            },
          ],
        })}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "框架逻辑请求" }));
    expect(screen.getByText("SYSTEM RULES: stay in character")).toBeDefined();
    expect(screen.getByText("USER PROMPT: open the door")).toBeDefined();
    expect(screen.getByText("openai / gpt-test")).toBeDefined();
    expect(screen.getByText(/可用工具定义/)).toBeDefined();
    expect(screen.getByText("消息内工具调用")).toBeDefined();
    expect(screen.getAllByText(/call-123/).length).toBeGreaterThan(0);
  });

  it("surfaces runtime and tool failures without opening raw payload", () => {
    const failed = traceEvent("runtime.failed", {
      runtimeId: "story/narrator",
      pluginId: "story",
      status: "failed",
      error: "Provider request timed out",
      durationMs: 30001,
    });

    render(<EventDetailPanel event={failed} onClose={vi.fn()} />);

    expect(screen.getByText("错误详情")).toBeDefined();
    expect(screen.getByText("Provider request timed out")).toBeDefined();
    expect(screen.getByText("story/narrator")).toBeDefined();
    expect(screen.getByText("30001ms")).toBeDefined();
  });

  it.each(["llm.responded", "gateway.responded"])(
    "shows %s reasoning in a collapsed disclosure",
    (type) => {
      render(
        <EventDetailPanel
          event={traceEvent(type, {
            reasoningContent: "Provider summary",
            text: "Answer",
          })}
          onClose={vi.fn()}
        />,
      );
      const panel = screen.getByTestId("reasoning-disclosure");
      expect(panel.hasAttribute("open")).toBe(false);
      expect(panel.textContent).toContain("Provider summary");
    },
  );

  it("reads current tool and model payloads without flattening nested data", () => {
    const { rerender } = render(
      <EventDetailPanel
        event={traceEvent("tool.calling", {
          toolName: "inspect",
          arguments: { target: "north-door" },
        })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getAllByText(/north-door/).length).toBeGreaterThan(0);

    rerender(
      <EventDetailPanel
        event={traceEvent("llm.responded", {
          text: "Current response text",
          data: {
            text: "Legacy response text",
            usage: { inputTokens: 4, outputTokens: 2 },
          },
        })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("Current response text")).toBeDefined();
    const payload = { data: { text: "nested data" } };
    expect(getTraceData(payload)).toEqual(payload);
    expect(getTraceData(payload)).not.toHaveProperty("text");
  });

  it("pairs tool input and output by toolCallId", () => {
    const calling = traceEvent("tool.calling", {
      runtimeId: "story/tools",
      toolName: "inspect-door",
      toolCallId: "call-paired",
      arguments: JSON.stringify({ target: "north-door" }),
    });
    const completed = traceEvent(
      "tool.completed",
      {
        runtimeId: "story/tools",
        toolName: "inspect-door",
        toolCallId: "call-paired",
        parsedResult: { locked: true },
        durationMs: 1250,
      },
      2,
    );

    render(
      <EventDetailPanel
        event={completed}
        relatedEvents={[calling, completed]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getAllByText(/inspect-door\(\)/).length).toBeGreaterThan(0);
    expect(screen.getByText("输入参数")).toBeDefined();
    expect(screen.getByText("输出结果")).toBeDefined();
    expect(screen.getByText(/north-door/)).toBeDefined();
    expect(screen.getAllByText(/locked/).length).toBeGreaterThan(0);
    expect(screen.getByText(/成功 · 1250ms/)).toBeDefined();
  });

  it("hides trace category filter pills when no session is selected or view is not traces", () => {
    const onDebugViewChange = vi.fn();
    const onFilterCategoryChange = vi.fn();
    const { rerender } = render(
      <DebugToolbar
        debugView="traces"
        filterCategory={null}
        hasSession={false}
        onDebugViewChange={onDebugViewChange}
        onFilterCategoryChange={onFilterCategoryChange}
      />,
    );
    expect(screen.queryByTestId("debug-trace-filters")).toBeNull();

    rerender(
      <DebugToolbar
        debugView="data"
        filterCategory={null}
        hasSession={true}
        onDebugViewChange={onDebugViewChange}
        onFilterCategoryChange={onFilterCategoryChange}
      />,
    );
    expect(screen.queryByTestId("debug-trace-filters")).toBeNull();

    rerender(
      <DebugToolbar
        debugView="traces"
        filterCategory={null}
        hasSession={true}
        onDebugViewChange={onDebugViewChange}
        onFilterCategoryChange={onFilterCategoryChange}
      />,
    );
    expect(screen.getByTestId("debug-trace-filters")).toBeDefined();
  });

  it("displays resolved world name and save title above session id in the sidebar", () => {
    render(
      <SessionSidebar
        sessions={[
          {
            id: "session-xyz",
            worldId: "world-lantern",
            saveName: "Harbor Run",
            status: "paused",
            locale: "zh-CN",
            activePlugins: [],
            createdAt: "2026-05-11T00:00:00.000Z",
            updatedAt: "2026-05-11T00:00:00.000Z",
            phase: "playing",
            autoAdvanceLimit: 3,
            completedPlayerTurns: 4,
            setupRuntimes: {},
            seats: [
              {
                id: "main",
                controller: "human",
                role: "player",
                characters: "auto",
              },
            ],
          },
        ]}
        worldNames={{
          "world-lantern": {
            "en-US": "Lantern Island",
            "zh-CN": "提灯岛",
          },
        }}
        selectedSessionId="session-xyz"
        onSelectSession={vi.fn()}
      />,
    );

    expect(screen.getByText("提灯岛 · Harbor Run")).toBeDefined();
    expect(screen.getByText("session-xyz")).toBeDefined();
  });

  it("marks selected trace event aria-current, renders sr-only runtime status, and closes EventDetailPanel on Escape", () => {
    const failedRuntime = turn("turn-err", [
      traceEvent("runtime.started", { runtimeId: "story/narrator" }, 1),
      traceEvent(
        "runtime.failed",
        { runtimeId: "story/narrator", error: "boom" },
        2,
      ),
    ]);
    const selectedId = traceEventIdentity(failedRuntime.events[0]!);

    render(
      <TraceTimeline
        selectedSessionId="session-a"
        turns={getVisibleTurns([failedRuntime])}
        loading={false}
        expandedTurns={new Set(["turn-err"])}
        expandedRuntimes={new Set(["turn-err:story/narrator"])}
        filterCategory={null}
        selectedEventId={selectedId}
        onToggleTurn={vi.fn()}
        onToggleRuntime={vi.fn()}
        onSelectEvent={vi.fn()}
      />,
    );

    expect(screen.getByText("状态：失败")).toBeDefined();
    const selectedBtn = screen.getByText("runtime.started").closest("button");
    expect(selectedBtn?.getAttribute("aria-current")).toBe("true");
    expect(selectedBtn?.getAttribute("type")).toBe("button");

    const onClose = vi.fn();
    render(
      <EventDetailPanel event={failedRuntime.events[1]!} onClose={onClose} />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
