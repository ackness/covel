import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { subscribeToast, type ToastEvent } from "@/lib/toast-channel.js";
import { OnboardingWizard } from "../../onboarding-wizard.js";
import { ONBOARDING_VERSION } from "../constants.js";
import { isOnboarded, markOnboarded, resetOnboarding } from "../persistence.js";

const settings = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  clear: vi.fn(),
  isHydrated: vi.fn(),
}));
vi.mock("@/settings/store.js", () => ({ getSettings: () => settings }));
const localePreference = vi.hoisted(() => ({ setLocale: vi.fn() }));
vi.mock("@/hooks/useLocalePreference.js", () => ({
  useLocalePreference: () => ({
    locale: "zh-CN",
    setLocale: localePreference.setLocale,
  }),
}));
vi.mock("@/components/shared/ping-button.js", () => ({
  PingButton: () => null,
}));
const server = vi.hoisted(() => ({ shared: false }));
vi.mock("@/services/api/health.js", () => ({
  getSharedServerInfo: () => (server.shared ? {} : null),
}));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  settings.isHydrated.mockReset().mockReturnValue(true);
  settings.set.mockReset().mockResolvedValue(undefined);
  settings.clear.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

function Harness() {
  const [open, setOpen] = useState(true);
  const [target, setTarget] = useState("");
  return (
    <>
      <button onClick={() => setOpen(true)}>Reopen</button>
      <OnboardingWizard
        open={open}
        onOpenChange={setOpen}
        settingsOpen={!!target}
        onOpenSettings={setTarget}
        resolvedSlots={[]}
      />
      {target && <button onClick={() => setTarget("")}>{target}</button>}
    </>
  );
}

describe("getting started guide", () => {
  it("keeps the guide open until completion is persisted and deduplicates dismissals", async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    settings.set.mockReturnValue(save);
    render(<Harness />);
    const skip = screen.getByRole("button", { name: "先浏览世界" });
    fireEvent.click(skip);
    fireEvent.click(skip);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((skip as HTMLButtonElement).disabled).toBe(true);
    expect(settings.set).toHaveBeenCalledTimes(1);
    await act(async () => resolveSave());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    { hydrated: true, headline: "设置保存失败" },
    // Settings that failed to load refuse every write, so no retry can succeed.
    { hydrated: false, headline: "设置读取失败" },
  ])(
    "closes the guide and reports why completion was not saved (settings loaded: $hydrated)",
    async ({ hydrated, headline }) => {
      settings.isHydrated.mockReturnValue(hydrated);
      settings.set.mockRejectedValueOnce(new Error("storage unavailable"));
      const toasts: ToastEvent[] = [];
      const unsubscribe = subscribeToast((event) => toasts.push(event));
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      render(<Harness />);
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "先浏览世界" })),
      );
      unsubscribe();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toMatchObject({
        kind: "error",
        detail: "storage unavailable",
      });
      expect(toasts[0]?.message).toContain(headline);
    },
  );

  it("opens on the language choice, naming each language in its own language", () => {
    render(<Harness />);
    expect(screen.getByRole("heading", { name: "选择语言" })).toBeTruthy();
    expect(screen.getByText("第 1 步，共 4 步")).toBeTruthy();
    const chinese = screen.getByRole("radio", {
      name: "简体中文",
    }) as HTMLInputElement;
    expect(chinese.checked).toBe(true);
    const english = screen.getByRole("radio", {
      name: "English",
    }) as HTMLInputElement;
    expect(english.checked).toBe(false);
    fireEvent.click(english);
    expect(localePreference.setLocale).toHaveBeenCalledExactlyOnceWith("en-US");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(
      screen.getByRole("heading", { name: "欢迎来到 Covel" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    expect(screen.getByRole("heading", { name: "选择语言" })).toBeTruthy();
    expect(settings.set).not.toHaveBeenCalled();
  });

  it("asks for a temporary key on a shared server's model step only", () => {
    const advice = /专门为体验创建一个临时 API 密钥/;
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    fireEvent.click(screen.getByRole("button", { name: "开始引导" }));
    expect(screen.queryByText(advice)).toBeNull();
    cleanup();

    server.shared = true;
    try {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "继续" }));
      fireEvent.click(screen.getByRole("button", { name: "开始引导" }));
      expect(screen.getByText(advice).textContent).toContain("删除或轮换");
    } finally {
      server.shared = false;
    }
  });

  it("returns from real settings entry points to the same step and never claims missing models are ready", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    fireEvent.click(screen.getByRole("button", { name: "开始引导" }));
    expect(screen.getByRole("status").textContent).toContain(
      "还没有选好文本模型",
    );
    fireEvent.click(screen.getByRole("button", { name: "配置服务商与模型" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "llm.providers" }));
    expect(
      screen.getByRole("heading", { name: "连接故事所需的模型" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "检查AI 分工" }));
    fireEvent.click(screen.getByRole("button", { name: "llm.slots" }));
    fireEvent.click(screen.getByRole("button", { name: "了解如何游玩" }));
    expect(screen.getByRole("status").textContent).toContain(
      "开始游戏前请完成模型设置",
    );
    expect(settings.set).not.toHaveBeenCalled();
    expect(settings.clear).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "去选择世界" })),
    );
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(
      "ui.onboardedVersion",
      ONBOARDING_VERSION,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    expect(screen.getByRole("heading", { name: "选择语言" })).toBeTruthy();
  });
  it("lets a user skip and reopen without changing model configuration", async () => {
    render(<Harness />);
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "先浏览世界" })),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(
      "ui.onboardedVersion",
      ONBOARDING_VERSION,
    );
    expect(settings.clear).not.toHaveBeenCalled();
  });
  it("revisits an older guide once and only resets its own preference", async () => {
    settings.get.mockReturnValue(ONBOARDING_VERSION - 1);
    expect(isOnboarded()).toBe(false);
    settings.get.mockReturnValue(ONBOARDING_VERSION);
    expect(isOnboarded()).toBe(true);
    await markOnboarded();
    await resetOnboarding();
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(
      "ui.onboardedVersion",
      ONBOARDING_VERSION,
    );
    expect(settings.clear).toHaveBeenCalledExactlyOnceWith(
      "ui.onboardedVersion",
    );
  });

  it("focuses the step heading, resets scroll, and marks completed steps on advance", () => {
    render(<Harness />);
    const continueBtn = screen.getByRole("button", { name: "继续" });
    const browseBtn = screen.getByRole("button", { name: "先浏览世界" });
    expect(continueBtn.getAttribute("type")).toBe("button");
    expect(browseBtn.getAttribute("type")).toBe("button");

    const dialog = screen.getByRole("dialog");
    const scrollArea = dialog.querySelector(
      "div.overflow-y-auto",
    ) as HTMLElement | null;
    expect(scrollArea).toBeTruthy();
    scrollArea!.scrollTop = 120;

    fireEvent.click(continueBtn);

    const welcomeHeading = screen.getByRole("heading", {
      name: "欢迎来到 Covel",
    });
    expect(document.activeElement).toBe(welcomeHeading);
    expect(scrollArea!.scrollTop).toBe(0);

    const steps = screen.getAllByRole("listitem");
    expect(steps[0]?.textContent).toContain("已完成");
    expect(steps[0]?.getAttribute("aria-current")).toBeNull();
    expect(steps[1]?.getAttribute("aria-current")).toBe("step");
  });
});
