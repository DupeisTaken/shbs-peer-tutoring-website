/** @vitest-environment jsdom */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DisclosureSection } from "./disclosure-section";

afterEach(cleanup);

function Draft() {
  const [value, setValue] = useState("");
  return (
    <input
      aria-label="Draft"
      value={value}
      onChange={(e) => setValue(e.target.value)}
    />
  );
}

describe("DisclosureSection", () => {
  it("syncs the native details open attribute back when a controlled parent rejects a toggle", () => {
    const onOpenChange = vi.fn();
    render(
      <DisclosureSection
        title="Locked section"
        lifetime="lazy"
        open={false}
        onOpenChange={onOpenChange}
      >
        <p>Secret body</p>
      </DisclosureSection>,
    );
    const details = screen
      .getByText("Locked section")
      .closest("details")!;
    expect(details.open).toBe(false);

    // Simulate native browser toggle opening the <details>.
    details.open = true;
    fireEvent(details, new Event("toggle"));

    expect(onOpenChange).toHaveBeenCalledWith(true);
    // Controlled open={false} rejected the toggle so native open is re-synced.
    expect(details.open).toBe(false);
    expect(screen.queryByText("Secret body")).toBeNull();
  });

  it("supports controlled opening and retains drafts when collapsed", () => {
    function Controlled() {
      const [open, setOpen] = useState(false);
      return (
        <DisclosureSection
          title="Controlled draft"
          lifetime="retained"
          open={open}
          onOpenChange={setOpen}
        >
          <Draft />
        </DisclosureSection>
      );
    }
    render(<Controlled />);
    const details = screen
      .getByText("Controlled draft")
      .closest("details")!;

    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(true);
    fireEvent.change(screen.getByLabelText("Draft"), {
      target: { value: "Preserved" },
    });

    details.open = false;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>("Draft").value).toBe(
      "Preserved",
    );
  });

  it("supports uncontrolled lazy and mounted lifetimes", () => {
    const view = render(
      <DisclosureSection title="Lazy" lifetime="lazy">
        <p>Lazy body</p>
      </DisclosureSection>,
    );
    expect(screen.queryByText("Lazy body")).toBeNull();
    const details = screen.getByText("Lazy").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByText("Lazy body")).toBeTruthy();

    view.unmount();
    render(
      <DisclosureSection title="Mounted" lifetime="mounted">
        <p>Always mounted</p>
      </DisclosureSection>,
    );
    expect(screen.getByText("Always mounted")).toBeTruthy();
  });
});
