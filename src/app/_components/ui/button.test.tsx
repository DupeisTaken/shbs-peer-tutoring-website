// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, ChoiceButton, Switch } from "./button";

afterEach(cleanup);

describe("Button, ChoiceButton, and Switch", () => {
  it("renders Button with default secondary/standard classes and button type", () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);

    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Save",
    });
    expect(button.type).toBe("button");
    expect(button.className).toContain("btn-secondary");
    expect(button.className).toContain("control-standard");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("supports variant, compact size, submit type, custom className, and disabled state", () => {
    const onClick = vi.fn();
    render(
      <Button
        variant="danger"
        size="compact"
        type="submit"
        disabled
        className="extra-cls"
        onClick={onClick}
      >
        Delete
      </Button>,
    );

    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Delete",
    });
    expect(button.type).toBe("submit");
    expect(button.disabled).toBe(true);
    expect(button.className).toContain("btn-danger");
    expect(button.className).toContain("control-compact");
    expect(button.className).toContain("extra-cls");

    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("exposes pressed state and size variants on ChoiceButton", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <ChoiceButton selected={false} onClick={onClick}>
        Active
      </ChoiceButton>,
    );

    const button = screen.getByRole("button", { name: "Active" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.className).toContain("choice-control");
    expect(button.className).toContain("control-compact");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <ChoiceButton selected size="standard">
        Active
      </ChoiceButton>,
    );
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.className).toContain("control-standard");
  });

  it("renders Switch with role=switch, toggles checked state, and includes forced-colors styling", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Switch checked={false} label="Email notifications" onChange={onChange} />,
    );

    const control = screen.getByRole<HTMLButtonElement>("switch", {
      name: "Email notifications",
    });
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(control.innerHTML).toContain("bg-slate-300");
    expect(control.innerHTML).not.toContain("border-slate-500");
    expect(control.innerHTML).toContain("forced-colors:border-[ButtonText]");

    fireEvent.click(control);
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(
      <Switch checked label="Email notifications" disabled onChange={onChange} />,
    );
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(control.disabled).toBe(true);
    expect(control.innerHTML).toContain("forced-colors:bg-[Highlight]");
    expect(control.innerHTML).toContain("forced-colors:bg-[HighlightText]");

    fireEvent.click(control);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
