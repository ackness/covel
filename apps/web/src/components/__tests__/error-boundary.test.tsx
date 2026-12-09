import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { AppErrorBoundary, PluginSurfaceBoundary } from "../error-boundary.js";

const message =
  "Failed to fetch dynamically imported module: /assets/game-view.js";
const header = `TypeError: ${message}`;
const frame = "loadView@https://example.test/app.js:1:2";

function Throw({ error }: { error: Error }): never {
  throw error;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["header only", header, header],
  ["header and frames", `${header}\n${frame}`, `${header}\n${frame}`],
  ["CRLF stack", `${header}\r\n${frame}`, `${header}\r\n${frame}`],
  ["frames only", frame, `${header}\n\n${frame}`],
  ["no stack", undefined, `${header}\n\n(no stack)`],
])(
  "copies the error once with its available stack: %s",
  (_, stack, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const error = new TypeError(message);
    error.stack = stack;
    render(
      <AppErrorBoundary>
        <Throw error={error} />
      </AppErrorBoundary>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("error.boundary.copyError") }),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expected);
  },
);

it("exposes accessible alerts, scroll safety, explicit button types, and copied status", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const error = new TypeError(message);

  const { unmount } = render(
    <AppErrorBoundary>
      <Throw error={error} />
    </AppErrorBoundary>,
  );
  const appAlert = screen.getByRole("alert");
  expect(appAlert.className).toContain("min-h-full");
  expect(appAlert.className).toContain("overflow-y-auto");
  for (const btn of screen.getAllByRole("button")) {
    expect(btn.getAttribute("type")).toBe("button");
  }
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("error.boundary.copyError") }),
    );
  });
  expect(screen.getByRole("status").textContent).toBe(
    i18n.t("error.boundary.copied"),
  );
  unmount();

  render(
    <PluginSurfaceBoundary surfaceLabel="Notes">
      <Throw error={error} />
    </PluginSurfaceBoundary>,
  );
  expect(screen.getByRole("alert")).toBeTruthy();
  for (const btn of screen.getAllByRole("button")) {
    expect(btn.getAttribute("type")).toBe("button");
  }
});
