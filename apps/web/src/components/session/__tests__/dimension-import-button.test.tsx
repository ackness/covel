import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import { importDimensions } from "@/services/api.js";
import { DimensionImportButton } from "../session-prep/dimension-import-button.js";

vi.mock("@/services/api.js", () => ({ importDimensions: vi.fn() }));
afterEach(cleanup);

it("opens the picker from a focusable button and prevents another upload while importing", async () => {
  await i18n.changeLanguage("en-US");
  let resolveImport!: (
    world: Awaited<ReturnType<typeof importDimensions>>,
  ) => void;
  vi.mocked(importDimensions).mockReturnValueOnce(
    new Promise((resolve) => {
      resolveImport = resolve;
    }),
  );
  render(<DimensionImportButton worldId="harbor" />);
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Import world state",
  });
  const input = screen.getByLabelText<HTMLInputElement>("Import world state");
  const openPicker = vi.spyOn(input, "click");
  button.focus();
  expect(document.activeElement).toBe(button);
  expect(button.type).toBe("button");
  fireEvent.click(button);
  expect(openPicker).toHaveBeenCalledOnce();

  fireEvent.change(input, {
    target: { files: [new File(['{"alarm":17}'], "dimensions.json")] },
  });
  expect(button.disabled).toBe(true);
  expect(input.disabled).toBe(true);
  fireEvent.click(button);
  expect(openPicker).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(importDimensions).toHaveBeenCalledExactlyOnceWith("harbor", {
      alarm: 17,
    }),
  );
  resolveImport({
    id: "harbor",
    name: "Harbor",
    description: "",
    createdAt: "2026-01-01T00:00:00Z",
  });
  expect(await screen.findByText("Imported successfully")).toBeTruthy();
  expect(button.disabled).toBe(false);
  expect(input.disabled).toBe(false);
});
