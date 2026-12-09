import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Switch } from "../switch.js";

afterEach(cleanup);

it("exposes switch role, aria-checked, ref, label association, and toggles via onCheckedChange", () => {
  const ref = createRef<HTMLButtonElement>();
  const onCheckedChange = vi.fn();

  const view = render(
    <>
      <label htmlFor="auto-advance">Auto advance</label>
      <Switch
        ref={ref}
        id="auto-advance"
        checked={false}
        onCheckedChange={onCheckedChange}
      />
    </>,
  );

  const control = screen.getByRole("switch", {
    name: "Auto advance",
    checked: false,
  });
  expect(ref.current).toBe(control);
  expect(ref.current?.type).toBe("button");
  expect(control.getAttribute("data-state")).toBe("unchecked");
  expect(control.getAttribute("data-size")).toBe("default");
  expect(control.className).toContain("after:-inset-2");
  expect(control.className).toContain("focus-visible:ring-[3px]");
  expect(control.className).toContain("focus-visible:ring-ring/50");
  expect(control.className).toContain("disabled:cursor-not-allowed");

  fireEvent.click(screen.getByText("Auto advance"));
  expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(true);

  view.rerender(
    <>
      <label htmlFor="auto-advance">Auto advance</label>
      <Switch
        ref={ref}
        id="auto-advance"
        checked
        size="sm"
        onCheckedChange={onCheckedChange}
      />
    </>,
  );
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(control.getAttribute("data-state")).toBe("checked");
  expect(control.getAttribute("data-size")).toBe("sm");
  fireEvent.click(control);
  expect(onCheckedChange).toHaveBeenLastCalledWith(false);
});

it("suppresses toggling when disabled or when onClick prevents default", () => {
  const onCheckedChange = vi.fn();
  const view = render(
    <Switch
      aria-label="Safe guard"
      checked={false}
      onCheckedChange={onCheckedChange}
      onClick={(event) => event.preventDefault()}
    />,
  );
  const control = screen.getByRole("switch", { name: "Safe guard" });
  expect(fireEvent.click(control)).toBe(false);
  expect(onCheckedChange).not.toHaveBeenCalled();

  view.rerender(
    <Switch
      aria-label="Safe guard"
      checked
      disabled
      onCheckedChange={onCheckedChange}
    />,
  );
  expect((control as HTMLButtonElement).disabled).toBe(true);
  expect(control.hasAttribute("data-disabled")).toBe(true);
  fireEvent.click(control);
  expect(onCheckedChange).not.toHaveBeenCalled();
});
