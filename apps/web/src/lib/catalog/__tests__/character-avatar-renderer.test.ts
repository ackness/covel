import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import { CharacterAvatar } from "../character-avatar-renderer.js";
const slot = vi.hoisted(() => vi.fn());
const avatar = { id: "a".repeat(64), mime: "image/png", size: 1 };
vi.mock("@/stores/ui-slot-store.js", () => ({ useUiSlot: slot }));
vi.mock("../session-context.js", () => ({
  useActiveSessionId: () => "session",
}));
vi.mock("@/lib/media-resolve.js", () => ({
  resolveMediaSrc: async () => ({
    url: "/portrait.png",
    fromCache: false,
    ok: true,
  }),
}));
vi.mock("@/components/MediaPreviewDialog.js", () => ({
  MediaPreviewDialog: () => null,
}));
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("zh-CN");
});
const renderAvatar = (characterId: string, size?: number) =>
  createElement(CharacterAvatar, {
    element: { type: "CharacterAvatar", props: { characterId, size } },
    emit: () => {},
    on: () => ({ emit: () => {}, bound: false, shouldPreventDefault: false }),
  });
describe("CharacterAvatar", () => {
  it("reads the exact keyed visual projection", async () => {
    slot.mockReturnValue({
      value: {
        characterId: "scoped-hero",
        avatar,
      },
    });
    render(renderAvatar("scoped-hero"));
    expect(slot).toHaveBeenCalledWith(
      "session",
      "character.visual@1",
      "scoped-hero",
    );
    const button = screen.getByRole("button", { name: "放大立绘" });
    expect((await within(button).findByAltText("")).getAttribute("src")).toBe(
      "/portrait.png",
    );
  });
  it("does not render an avatar for absent imagery", () => {
    slot.mockReturnValue(undefined);
    const { container } = render(renderAvatar("unknown"));
    expect(container.childElementCount).toBe(0);
  });
  it.each([
    ["zh-CN", "放大立绘"],
    ["en-US", "Enlarge portrait"],
    ["ru-RU", "Увеличить портрет"],
  ] as const)("uses the host preview label in %s", async (locale, label) => {
    await i18n.changeLanguage(locale);
    slot.mockReturnValue({
      value: {
        characterId: "scoped-hero",
        avatar,
      },
    });
    render(renderAvatar("scoped-hero"));
    const button = screen.getByRole("button", { name: label });
    await within(button).findByAltText("");
    expect(button.style.width).toBe("28px");
  });
  it.each([
    [512, 512, ""],
    [1280, 720, ""],
    [1024, 1536, "scale(1.56)"],
    [900, 1600, "scale(1.75)"],
  ])(
    "frames a %d by %d avatar with transform %j",
    async (width, height, transform) => {
      slot.mockReturnValue({
        value: { characterId: "scoped-hero", avatar },
      });
      render(renderAvatar("scoped-hero", 32));
      const button = screen.getByRole("button", { name: "放大立绘" });
      const image = await within(button).findByAltText("");
      const frame = image.parentElement!;
      expect(frame.style.transform).toBe("");
      expect(image.classList.contains("object-top")).toBe(true);
      expect(image.classList.contains("object-cover")).toBe(true);
      Object.defineProperties(image, {
        naturalWidth: { value: width },
        naturalHeight: { value: height },
      });
      fireEvent.load(image);
      expect(frame.style.transform).toBe(transform);
    },
  );
});
