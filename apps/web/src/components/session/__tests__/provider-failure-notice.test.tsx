import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntimeSummary } from "@covel/shared";
import type { ResolvedSlot } from "@/hooks/use-slot-config.js";
import i18n from "@/i18n";
import { buildSnapshotExecutionSteps } from "@/stores/session-store/snapshot-execution-steps.js";
import { ExecutionRecoveryNotice } from "../execution-recovery-notice.js";
import { NoticeHost } from "@/components/ui/notice-host.js";
import {
  SetupProgressNotice,
  setupProgress,
  useSetupProgressRetry,
  type SetupProgress,
} from "../setup-progress-notice.js";
import {
  SessionModelUsesContext,
  UnassignedTextModelContext,
  formatModelUses,
  sessionModelUses,
} from "../provider-failure-notice.js";

const runtime = (
  model: string,
  runtimeType: "agent" | "function" = "agent",
): PluginRuntimeSummary => ({
  id: `fixture/${model}`,
  model,
  runtimeType,
  trigger: { type: "auto" },
  execution: "sync",
  turnCompletion: { mode: "await" },
  outputKind: "system",
});
const plugin = {
  active: true,
  executionMode: "code" as const,
  hostState: "loaded" as const,
  runtimes: [runtime("story"), runtime("plugin")],
};
const slot = (slotId: string, provider = "deepseek"): ResolvedSlot => ({
  slotId,
  label: slotId,
  tag: "text",
  presetId: "",
  preset: null,
  serverProvider: provider,
  serverModel: "model",
  isAvailable: true,
});
const failureTarget = { provider: "deepseek", model: "recorded-model" };
const recovery = {
  sessionId: "s",
  checking: false,
  hydrating: false,
  status: {
    state: "failed" as const,
    turnId: "t",
    retry: { type: "retry_turn" as const, payload: {} },
  },
};

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function history(errorKind = "auth", error = "opaque provider response") {
  return buildSnapshotExecutionSteps([
    {
      type: "runtime.failed",
      turnId: "t",
      timestamp: "2026-10-16T00:00:00Z",
      payload: {
        runtimeId: "fixture/plugin",
        pluginId: "fixture",
        errorKind,
        error,
        failureTarget,
      },
    },
  ]);
}

function SetupNotice({
  progress,
  onOpenSettings,
}: {
  progress: SetupProgress | null;
  onOpenSettings: (key: string) => void;
}) {
  const controller = useSetupProgressRetry({
    progress,
    onRearm: vi.fn(),
    onRun: vi.fn(),
  });
  return (
    <SetupProgressNotice
      controller={controller}
      onOpenSettings={onOpenSettings}
    />
  );
}

describe("provider failure scope", () => {
  it("names uses in the player's language, the story first", async () => {
    const ids = ["memory", "plugin", "fast", "story", "plugin", "custom"];
    await i18n.changeLanguage("zh-CN");
    expect(formatModelUses(i18n.t, "zh-CN", ids)).toBe(
      "剧情、插件、压缩历史、记忆提取和custom",
    );
    await i18n.changeLanguage("en-US");
    expect(formatModelUses(i18n.t, "en-US", ids)).toBe(
      "Story, Plugin tasks, History compression, Memory extraction, and custom",
    );
  });

  it("restores the target from history and names every active use sharing it", () => {
    const onOpenSettings = vi.fn();
    const steps = history();
    render(
      <>
        <NoticeHost />
        <SessionModelUsesContext.Provider
          value={sessionModelUses([plugin], [slot("story")])}
        >
          <ExecutionRecoveryNotice
            recovery={recovery}
            steps={steps}
            onOpenSettings={onOpenSettings}
            onRetry={vi.fn()}
            onRefresh={vi.fn()}
            onStop={vi.fn()}
          />
        </SessionModelUsesContext.Provider>
      </>,
    );
    expect(steps[0]?.failureTarget).toEqual(failureTarget);
    expect(screen.getByText(/DeepSeek rejected the API key/)).toBeTruthy();
    expect(
      screen.getByText(/Story and Plugin tasks — 2 AI roles/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect(onOpenSettings).toHaveBeenCalledWith("llm.providers");
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByText("opaque provider response")).toBeTruthy();
  });

  it("uses the setup clock's failing runtime and hydrates its provider", () => {
    vi.useFakeTimers();
    const steps = history();
    const progress = setupProgress({
      session: {
        id: "s",
        worldId: "world",
        status: "active",
        phase: "setup",
        autoAdvanceLimit: 3,
        completedPlayerTurns: 0,
        activePlugins: [],
        locale: "en-US",
        createdAt: "2026-10-16T00:00:00Z",
        updatedAt: "2026-10-16T00:00:00Z",
        seats: [
          {
            id: "main",
            controller: "human",
            role: "player",
            characters: "auto",
          },
        ],
        setupRuntimes: {
          "fixture/plugin": {
            state: "pending",
            generation: 1,
            attempts: 1,
            pluginVersion: "1",
            lastError: "opaque provider response",
          },
        },
      },
      messages: [
        {
          id: "m",
          role: "system",
          content: "Welcome",
          timestamp: "2026-10-16T00:00:00Z",
        },
      ],
      submittedBlockIds: new Set(),
      executing: false,
      steps,
    });
    expect(progress?.failureTarget).toEqual(failureTarget);
    render(
      <>
        <NoticeHost />
        <SessionModelUsesContext.Provider
          value={sessionModelUses([plugin], [slot("story")])}
        >
          <SetupNotice progress={progress} onOpenSettings={vi.fn()} />
        </SessionModelUsesContext.Provider>
      </>,
    );
    act(() => vi.advanceTimersByTime(1500));
    expect(
      screen.getByText(/Story and Plugin tasks — 2 AI roles/),
    ).toBeTruthy();
  });

  it("distinguishes a missing key in Chinese and opens provider settings", async () => {
    await i18n.changeLanguage("zh-CN");
    const onOpenSettings = vi.fn();
    render(
      <>
        <NoticeHost />
        <SessionModelUsesContext.Provider
          value={sessionModelUses([plugin], [slot("story")])}
        >
          <ExecutionRecoveryNotice
            recovery={recovery}
            steps={history("missing_key", "No API key for DeepSeek")}
            onOpenSettings={onOpenSettings}
            onRetry={vi.fn()}
            onRefresh={vi.fn()}
            onStop={vi.fn()}
          />
        </SessionModelUsesContext.Provider>
      </>,
    );
    expect(
      screen.getByText("没有填写 DeepSeek 的 API 密钥，请在模型设置中填写。"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        i18n.t("session.providerFailure.sharedKey", {
          provider: "DeepSeek",
          count: 2,
          slots: new Intl.ListFormat("zh-CN").format([
            i18n.t("session.modelUse.story"),
            i18n.t("session.modelUse.plugin"),
          ]),
        }),
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "模型设置" }));
    expect(onOpenSettings).toHaveBeenCalledWith("llm.providers");
  });

  it.each([
    ["missing_key", "opaque response", /No API key for DeepSeek/],
    ["auth", "opaque response", /rejected the API key/],
    ["auth", "403 Forbidden", /denied access/],
    ["rate_limited", "opaque response", /rate-limiting requests/],
    ["quota", "opaque response", /no quota or balance/],
  ])(
    "names the provider for %s without a shared list when only one use routes there",
    (kind, error, message) => {
      render(
        <>
          <NoticeHost />
          <SessionModelUsesContext.Provider
            value={sessionModelUses(
              [plugin],
              [slot("story"), slot("plugin", "local")],
            )}
          >
            <ExecutionRecoveryNotice
              recovery={recovery}
              steps={history(kind, error)}
              onOpenSettings={vi.fn()}
              onRetry={vi.fn()}
              onRefresh={vi.fn()}
              onStop={vi.fn()}
            />
          </SessionModelUsesContext.Provider>
        </>,
      );
      expect(screen.getByText(message).textContent).toContain("DeepSeek");
      expect(screen.queryByText(/model uses in this session/)).toBeNull();
    },
  );

  it("keeps non-account errors unchanged and never infers a provider from text", () => {
    const renderNotice = (steps: ReturnType<typeof history>) => (
      <>
        <NoticeHost />
        <SessionModelUsesContext.Provider
          value={sessionModelUses([plugin], [slot("story")])}
        >
          <ExecutionRecoveryNotice
            recovery={recovery}
            steps={steps}
            onOpenSettings={vi.fn()}
            onRetry={vi.fn()}
            onRefresh={vi.fn()}
            onStop={vi.fn()}
          />
        </SessionModelUsesContext.Provider>
      </>
    );
    const view = render(renderNotice(history("timeout", "Request timed out")));
    expect(screen.getByText(i18n.t("error.actionable.timeout"))).toBeTruthy();
    expect(screen.queryByText(/model uses in this session/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Model settings" })).toBeNull();
    view.rerender(
      renderNotice(
        history(
          "auth",
          "[provider: deepseek, model: example] 401 Unauthorized",
        ).map((step) => ({ ...step, failureTarget: undefined })),
      ),
    );
    expect(screen.queryByText(/model uses in this session/)).toBeNull();
    expect(screen.getByText(i18n.t("error.actionable.auth"))).toBeTruthy();
  });

  it("uses current overrides and presets, excludes inactive runtimes, and deduplicates uses", () => {
    const uses = sessionModelUses(
      [
        {
          ...plugin,
          runtimes: [
            ...plugin.runtimes,
            runtime("utility", "function"),
            runtime("story"),
          ],
        },
        { ...plugin, active: false, runtimes: [runtime("unused")] },
      ],
      [
        slot("story"),
        slot("local", "local"),
        {
          ...slot("utility"),
          preset: {
            id: "custom",
            name: "Custom",
            provider: "local",
            model: "local-model",
            enabled: true,
            isDefault: false,
            scope: "custom",
          },
        },
      ],
      { "fixture/plugin": "local", "fixture/utility": "story" },
    );
    expect(uses).toEqual([
      { slotId: "story", provider: "deepseek" },
      { slotId: "local", provider: "local" },
      { slotId: "utility", provider: "local" },
    ]);
    expect(
      sessionModelUses([plugin], [{ ...slot("story"), isAvailable: false }]),
    ).toEqual([]);
  });

  it("suggests AI roles when another configured model is ready but unassigned", () => {
    vi.useFakeTimers();
    const onOpenSettings = vi.fn();
    render(
      <SessionModelUsesContext.Provider
        value={[{ slotId: "story", provider: "openai", hasCredentials: false }]}
      >
        <UnassignedTextModelContext.Provider value={true}>
          <SetupNotice
            progress={{
              kind: "failed",
              blocked: [],
              error: "HTTP 404 model not found",
            }}
            onOpenSettings={onOpenSettings}
          />
          <NoticeHost />
        </UnassignedTextModelContext.Provider>
      </SessionModelUsesContext.Provider>,
    );
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.getByText(/may still need an assignment/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open AI roles" }));
    expect(onOpenSettings).toHaveBeenCalledWith("llm.slots");
  });
});
