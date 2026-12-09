import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  AudioPlayerCatalogComponent,
  ImageComponent,
  MediaCatalogComponent,
} from "../media-renderers.js";

vi.mock("@/components/Media.js", () => ({
  Media: ({ alt }: { alt?: string }) => <span>{alt || "media"}</span>,
}));
vi.mock("@/components/MediaPreviewDialog.js", () => ({
  MediaPreviewDialog: () => null,
}));
vi.mock("@/components/AudioPlayer.js", () => ({
  AudioPlayer: () => <span>audio player</span>,
}));
vi.mock("../session-context.js", () => ({
  useActiveSessionId: () => "session-1",
}));

const noop = () => {};

function renderCatalog(
  Component: typeof ImageComponent,
  type: string,
  props: Record<string, unknown>,
) {
  return render(
    createElement(Component, {
      element: { type, props, children: [] },
      emit: noop,
      on: () => ({ emit: noop, shouldPreventDefault: false, bound: false }),
    }),
  );
}

describe("media catalog renderers i18n", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en-US");
  });
  afterEach(() => cleanup());

  it("localizes Image, Media, and AudioPlayer placeholders and zoom aria-labels", async () => {
    renderCatalog(ImageComponent, "Image", {});
    expect(screen.getByLabelText("image placeholder")).toBeTruthy();
    expect(screen.getByText("no image")).toBeTruthy();

    renderCatalog(MediaCatalogComponent, "Media", {});
    expect(screen.getByLabelText("media placeholder")).toBeTruthy();
    expect(screen.getByText("no media")).toBeTruthy();

    renderCatalog(AudioPlayerCatalogComponent, "AudioPlayer", {
      alt: "Theme",
    });
    expect(screen.getByLabelText("Theme unavailable")).toBeTruthy();
    expect(screen.getByText("audio unavailable")).toBeTruthy();

    renderCatalog(ImageComponent, "Image", {
      ref: { id: "img-1", mime: "image/png", size: 1024 },
      zoom: true,
    });
    expect(screen.getByRole("button", { name: "enlarge image" })).toBeTruthy();

    cleanup();
    await i18n.changeLanguage("zh-CN");
    renderCatalog(ImageComponent, "Image", {});
    expect(screen.getByLabelText("图片占位符")).toBeTruthy();
    expect(screen.getByText("暂无图片")).toBeTruthy();

    renderCatalog(MediaCatalogComponent, "Media", {});
    expect(screen.getByLabelText("媒体占位符")).toBeTruthy();
    expect(screen.getByText("暂无媒体")).toBeTruthy();

    renderCatalog(AudioPlayerCatalogComponent, "AudioPlayer", {});
    expect(screen.getByLabelText("音频不可用")).toBeTruthy();
  });
});
