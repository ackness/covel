import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Label } from "../label.js";
import { Separator } from "../separator.js";
import { Toggle } from "../toggle.js";

afterEach(cleanup);

it("retains a label's native association and only suppresses multiple clicks on label text", () => {
  const ref = createRef<HTMLLabelElement>();
  const onMouseDown = vi.fn();
  const activate = vi.fn();
  render(
    <>
      <Label ref={ref} htmlFor="world" onMouseDown={onMouseDown}>
        World name
      </Label>
      <input id="world" onClick={activate} />
      <Label>
        Search
        <input />
      </Label>
    </>,
  );
  const label = screen.getByText("World name");
  const input = screen.getByRole("textbox", { name: "World name" });
  expect(ref.current?.control).toBe(input);
  expect(ref.current).toBe(label);
  expect(fireEvent.mouseDown(label, { detail: 1 })).toBe(true);
  expect(fireEvent.mouseDown(label, { detail: 2 })).toBe(false);
  expect(onMouseDown).toHaveBeenCalledTimes(2);
  expect(
    fireEvent.mouseDown(screen.getByLabelText("Search"), { detail: 2 }),
  ).toBe(true);
  fireEvent.click(label);
  expect(activate).toHaveBeenCalledOnce();
});

it("keeps decorative separators out of the accessibility tree and exposes meaningful orientation", () => {
  const ref = createRef<HTMLDivElement>();
  const view = render(<Separator ref={ref} />);
  const separator = ref.current!;
  expect(separator.getAttribute("role")).toBe("none");
  expect(separator.getAttribute("data-orientation")).toBe("horizontal");
  view.rerender(<Separator ref={ref} decorative={false} />);
  expect(screen.getByRole("separator")).toBe(separator);
  expect(separator.hasAttribute("aria-orientation")).toBe(false);
  view.rerender(
    <Separator ref={ref} decorative={false} orientation="vertical" />,
  );
  expect(separator.getAttribute("aria-orientation")).toBe("vertical");
  expect(separator.getAttribute("data-orientation")).toBe("vertical");
  view.rerender(<Separator ref={ref} orientation="vertical" />);
  expect(separator.getAttribute("role")).toBe("none");
  expect(separator.hasAttribute("aria-orientation")).toBe(false);
});

it("reports controlled toggle changes without mutating state and respects canceled or disabled clicks", () => {
  const ref = createRef<HTMLButtonElement>();
  const onPressedChange = vi.fn();
  const toggle = (pressed: boolean, mode?: "cancel" | "disabled") => (
    <Toggle
      ref={ref}
      pressed={pressed}
      disabled={mode === "disabled"}
      onPressedChange={onPressedChange}
      onClick={(event) => {
        if (mode === "cancel") event.preventDefault();
      }}
    >
      Stage
    </Toggle>
  );
  const view = render(toggle(false));
  const button = screen.getByRole("button", { name: "Stage", pressed: false });
  expect(ref.current).toBe(button);
  expect(ref.current?.type).toBe("button");
  expect(button.getAttribute("data-state")).toBe("off");
  fireEvent.click(button);
  expect(onPressedChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(button.getAttribute("aria-pressed")).toBe("false");

  view.rerender(toggle(true, "cancel"));
  expect(fireEvent.click(button)).toBe(false);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(button.getAttribute("data-state")).toBe("on");
  expect(button.hasAttribute("data-disabled")).toBe(false);
  view.rerender(toggle(true, "disabled"));
  expect(ref.current?.disabled).toBe(true);
  expect(button.hasAttribute("data-disabled")).toBe(true);
  fireEvent.click(button);
  expect(onPressedChange).toHaveBeenCalledOnce();
});

it("updates the pressed state of an uncontrolled toggle", () => {
  const onPressedChange = vi.fn();
  render(
    <Toggle defaultPressed onPressedChange={onPressedChange}>
      Read
    </Toggle>,
  );
  const button = screen.getByRole("button", { name: "Read", pressed: true });
  fireEvent.click(button);
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(onPressedChange).toHaveBeenCalledExactlyOnceWith(false);
});
