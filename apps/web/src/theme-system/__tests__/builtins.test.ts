// @vitest-environment node
import { describe, expect, it } from "vitest";
import stageCss from "@/themes/builtins/stage/theme.css?raw";
import { getBuiltinThemes, inheritThemeCss } from "../builtins.js";

describe("inheritThemeCss", () => {
  it("puts the base first, re-scoped to the derived theme", () => {
    expect(
      inheritThemeCss(
        'html[data-theme="a"] .x { color: red; }',
        "a",
        "b",
        'html[data-theme="b"] .x { color: blue; }',
      ),
    ).toBe(
      'html[data-theme="b"] .x { color: red; }\nhtml[data-theme="b"] .x { color: blue; }',
    );
  });

  it("ships Nocturne on top of Stage without Stage's scope", () => {
    const nocturne = getBuiltinThemes().find(
      (theme) => theme.id === "nocturne",
    );
    const stageAsNocturne = stageCss.replaceAll(
      '[data-theme="stage"]',
      '[data-theme="nocturne"]',
    );
    expect(nocturne?.cssText.startsWith(stageAsNocturne)).toBe(true);
    expect(nocturne?.cssText).not.toContain('data-theme="stage"');
  });
});
