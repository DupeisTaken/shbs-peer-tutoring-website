/** @vitest-environment jsdom */
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import { PolicyAgreement } from "../policy-agreement";
import { RegistrationProgress } from "../registration-progress";
import { Button, ChoiceButton, Switch } from "./button";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "postcss";
import { DisclosureSection } from "./disclosure-section";
import { PublicFormCard } from "../public-form-page";
import { FormSection, InlineNotice, ScrollTable, StatePanel } from "./patterns";
import { QueryFeedback } from "./query-feedback";
import { SectionTabs } from "./section-tabs";

afterEach(cleanup);

it("keeps a completed section disabled without announcing pending work", () => {
  const view = render(
    <FormSection title="Completed profile" disabled>
      <input aria-label="Saved name" />
      <Button>Save</Button>
    </FormSection>,
  );
  const group = screen.getByRole("group", { name: "Completed profile" });
  expect(group.getAttribute("aria-busy")).toBe("false");
  expect(screen.getByLabelText("Saved name").matches(":disabled")).toBe(true);
  expect(screen.getByRole("button").matches(":disabled")).toBe(true);
  view.rerender(
    <FormSection title="Completed profile" disabled busy>
      <input aria-label="Saved name" />
      <Button>Save</Button>
    </FormSection>,
  );
  expect(group.getAttribute("aria-busy")).toBe("true");
});

it("keeps button actions from submitting surrounding forms unless explicitly requested", () => {
  const submit = vi.fn();
  const act = vi.fn();
  render(
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Button onClick={act}>Preview</Button>
      <Button type="submit">Save profile</Button>
    </form>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(act).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(submit).toHaveBeenCalledOnce();
});

it("exposes persistent choice state and allows a selection to be reversed", () => {
  function Choice() {
    const [selected, setSelected] = useState(false);
    return (
      <ChoiceButton selected={selected} onClick={() => setSelected(!selected)}>
        Tutor availability
      </ChoiceButton>
    );
  }
  render(<Choice />);
  const choice = screen.getByRole("button", {
    name: "Tutor availability",
    pressed: false,
  });
  fireEvent.click(choice);
  expect(
    screen.getByRole("button", { name: "Tutor availability", pressed: true }),
  ).toBe(choice);
  fireEvent.click(choice);
  expect(choice.getAttribute("aria-pressed")).toBe("false");
});

it("names switches, communicates their current state, and blocks disabled changes", () => {
  const onChange = vi.fn();
  const view = render(
    <Switch
      label="Accept meeting requests"
      checked={false}
      onChange={onChange}
    />,
  );
  const toggle = screen.getByRole("switch", {
    name: "Accept meeting requests",
    checked: false,
  });
  fireEvent.click(toggle);
  expect(onChange).toHaveBeenLastCalledWith(true);
  view.rerender(
    <Switch label="Accept meeting requests" checked onChange={onChange} />,
  );
  fireEvent.click(screen.getByRole("switch", { checked: true }));
  expect(onChange).toHaveBeenLastCalledWith(false);
  view.rerender(
    <Switch
      label="Accept meeting requests"
      checked
      disabled
      onChange={onChange}
    />,
  );
  fireEvent.click(toggle);
  expect(onChange).toHaveBeenCalledTimes(2);
});

it("names the editable scope and disables its fields and actions for the complete pending interval", () => {
  const content = (busy: boolean) => (
    <>
      <FormSection
        title="Profile"
        description="Names shown to other members."
        busy={busy}
        actions={
          <>
            <Button>Save profile</Button>
            <Button>Cancel profile edits</Button>
          </>
        }
      >
        <label>
          English name
          <input defaultValue="Sammy" />
        </label>
        <label>
          Chinese name
          <input defaultValue="小明" />
        </label>
      </FormSection>
      <Button>Open help</Button>
    </>
  );
  const view = render(content(true));
  const group = screen.getByRole("group", { name: "Profile" });
  expect(group.getAttribute("aria-busy")).toBe("true");
  for (const control of [
    ...within(group).getAllByRole("textbox"),
    ...within(group).getAllByRole("button"),
  ]) {
    // :disabled includes native fieldset inheritance, which a disabled property
    // assertion on each child alone would incorrectly overlook.
    expect(control.matches(":disabled")).toBe(true);
  }
  expect(
    screen.getByRole("button", { name: "Open help" }).matches(":disabled"),
  ).toBe(false);
  view.rerender(content(false));
  expect(group.getAttribute("aria-busy")).toBe("false");
  expect(
    screen.getByRole("textbox", { name: "English name" }).matches(":disabled"),
  ).toBe(false);
  expect(
    screen.getByRole("button", { name: "Save profile" }).matches(":disabled"),
  ).toBe(false);
});

it("distinguishes loading, denial and retryable failure for assistive technology", () => {
  const retry = vi.fn();
  const view = render(<StatePanel kind="loading" title="Loading editor" />);
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
  view.rerender(
    <StatePanel kind="denied" title="Editor access required">
      Ask an administrator for access.
    </StatePanel>,
  );
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("false");
  expect(screen.getByText("Ask an administrator for access.")).toBeTruthy();
  view.rerender(
    <StatePanel
      kind="error"
      title="Could not load editor"
      action={<Button onClick={retry}>Try again</Button>}
    />,
  );
  expect(screen.getByRole("alert").getAttribute("aria-busy")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledOnce();
});

it("renders StatePanel headings at the requested semantic level including h4", () => {
  const view = render(<StatePanel kind="denied" title="Default heading" />);
  expect(
    screen.getByRole("heading", { level: 2, name: "Default heading" }).tagName,
  ).toBe("H2");
  view.rerender(<StatePanel kind="denied" as="h3" title="Card heading" />);
  expect(
    screen.getByRole("heading", { level: 3, name: "Card heading" }).tagName,
  ).toBe("H3");
  view.rerender(<StatePanel kind="denied" as="h4" title="Subsection heading" />);
  expect(
    screen.getByRole("heading", { level: 4, name: "Subsection heading" })
      .tagName,
  ).toBe("H4");
});

it("keeps comparison tables in a named keyboard reachable scroll region", () => {
  render(
    <ScrollTable label="Weekly availability" hint="Scroll to see every period.">
      <table>
        <caption>Availability by period</caption>
        <tbody>
          <tr>
            <th>Monday</th>
            <td>Available</td>
          </tr>
        </tbody>
      </table>
    </ScrollTable>,
  );
  const region = screen.getByRole("region", { name: "Weekly availability" });
  expect(region.tabIndex).toBe(0);
  expect(region.className).toContain("overscroll-x-contain");
  expect(region.className).toContain("focus-visible:ring-focus-ring");
  expect(region.className).toContain("focus-visible:ring-inset");
  expect(region.className).toContain(
    "forced-colors:focus-visible:-outline-offset-2",
  );
  expect(
    within(region).getByRole("table", { name: "Availability by period" }),
  ).toBeTruthy();
  expect(screen.getByText("Scroll to see every period.")).toBeTruthy();
});

it("moves tab focus with arrows/Home/End while leaving the active editor and draft unchanged", () => {
  const change = vi.fn();
  render(
    <SectionTabs
      label="Landing sections"
      items={[
        { value: "overview", label: "Overview" },
        { value: "details", label: "Details" },
        { value: "translations", label: "Translations" },
      ]}
      value="overview"
      onChange={change}
    >
      <input aria-label="Overview draft" defaultValue="Unsaved text" />
    </SectionTabs>,
  );
  const first = screen.getByRole("tab", { name: "Overview" });
  const second = screen.getByRole("tab", { name: "Details" });
  const last = screen.getByRole("tab", { name: "Translations" });
  expect(
    screen.getByRole("tablist", { name: "Landing sections" }),
  ).toBeTruthy();
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: "ArrowRight" });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(document.activeElement).toBe(second);
  expect(second.tabIndex).toBe(0);
  expect(first.tabIndex).toBe(-1);
  expect(first.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(second, { key: "End" });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: "Home" });
  expect(document.activeElement).toBe(first);
  expect(change).not.toHaveBeenCalled();
  expect(first.getAttribute("aria-selected")).toBe("true");
  expect(first.tabIndex).toBe(0);
  expect(second.tabIndex).toBe(-1);
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: "Overview draft" })
      .value,
  ).toBe("Unsaved text");
  fireEvent.keyDown(first, { key: "ArrowRight" });
  act(() => screen.getByRole("tabpanel").focus());
  expect(first.tabIndex).toBe(0);
  expect(second.tabIndex).toBe(-1);
  expect(change).not.toHaveBeenCalled();
});

it("updates the panel name and tab stop only after a tab is activated", () => {
  function Tabs() {
    const [value, setValue] = useState("overview");
    return (
      <SectionTabs
        label="Landing sections"
        items={[
          { value: "overview", label: "Overview" },
          { value: "details", label: "Details" },
        ]}
        value={value}
        onChange={setValue}
      >
        {value === "overview" ? "Overview editor" : "Details editor"}
      </SectionTabs>
    );
  }
  render(<Tabs />);
  const details = screen.getByRole("tab", { name: "Details" });
  // Native button activation (pointer, Enter or Space) invokes onClick. jsdom
  // cannot synthesize the browser's key-to-click default action itself.
  fireEvent.click(details);
  const panel = screen.getByRole("tabpanel", { name: "Details" });
  expect(details.getAttribute("aria-selected")).toBe("true");
  expect(details.tabIndex).toBe(0);
  expect(panel.id).toBe(details.getAttribute("aria-controls"));
  expect(panel.textContent).toBe("Details editor");
  expect(screen.getByRole("tab", { name: "Overview" }).tabIndex).toBe(-1);
});

it("reverses SectionTabs arrow navigation in RTL, scrolls active flush tabs, and falls back when value is absent", () => {
  const scrollIntoView = vi.fn();
  const originalScrollDescriptor = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
  const realGetComputedStyle = window.getComputedStyle.bind(window);
  const computed = vi
    .spyOn(window, "getComputedStyle")
    .mockImplementation((el, pseudo) => {
      const style = realGetComputedStyle(el, pseudo);
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === "direction") return "rtl";
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    });
  try {
    const view = render(
      <SectionTabs
        label="RTL sections"
        flush
        items={[
          { value: "overview", label: "Overview" },
          { value: "details", label: "Details" },
          { value: "translations", label: "Translations" },
        ]}
        value="overview"
        onChange={vi.fn()}
      >
        <p>Panel</p>
      </SectionTabs>,
    );
    expect(scrollIntoView).toHaveBeenCalledWith({
      inline: "nearest",
      block: "nearest",
    });
    const first = screen.getByRole("tab", { name: "Overview" });
    const second = screen.getByRole("tab", { name: "Details" });
    const last = screen.getByRole("tab", { name: "Translations" });
    expect(first.className).toContain("forced-colors:focus-visible:-outline-offset-2");
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "ArrowRight" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(last);

    // Unknown value falls back its initial roving tab stop to the first tab.
    view.rerender(
      <SectionTabs
        label="RTL sections"
        items={[
          { value: "overview", label: "Overview" },
          { value: "details", label: "Details" },
        ]}
        value={"missing" as "overview"}
        onChange={vi.fn()}
      >
        <p>Panel</p>
      </SectionTabs>,
    );
    expect(screen.getByRole("tab", { name: "Overview" }).tabIndex).toBe(0);
    expect(screen.getByRole("tab", { name: "Details" }).tabIndex).toBe(-1);
  } finally {
    computed.mockRestore();
    if (originalScrollDescriptor) {
      Object.defineProperty(
        Element.prototype,
        "scrollIntoView",
        originalScrollDescriptor,
      );
    } else {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  }
});

it("forwards an optional id on InlineNotice so inputs can reference alert notices", () => {
  render(
    <InlineNotice id="field-error-id" tone="error" announcement="alert">
      Invalid value
    </InlineNotice>,
  );
  const alert = screen.getByRole("alert");
  expect(alert.id).toBe("field-error-id");
  expect(alert.textContent).toContain("Invalid value");
});

it("gives SectionTabs tabpanel a visible focus-visible outline and Switch reduced-motion transitions", () => {
  const { container } = render(
    <>
      <SectionTabs
        label="Sections"
        items={[{ value: "overview", label: "Overview" }]}
        value="overview"
        onChange={vi.fn()}
      >
        <p>Panel content</p>
      </SectionTabs>
      <Switch label="Notifications" checked onChange={vi.fn()} />
    </>,
  );
  const panel = screen.getByRole("tabpanel", { name: "Overview" });
  expect(panel.tabIndex).toBe(0);
  expect(panel.className).toContain("focus-visible:outline-2");
  expect(panel.className).toContain("focus-visible:outline-offset-2");
  expect(panel.className).toContain("focus-visible:outline-focus-ring");

  const tablist = screen.getByRole("tablist", { name: "Sections" });
  expect(tablist.className).toContain("gap-x-6");
  const tab = screen.getByRole("tab", { name: "Overview" });
  expect(tab.className).toContain("section-tab");
  expect(tab.className).toContain("control-compact");
  expect(tab.className).toContain("focus-visible:ring-offset-2");

  const switchControl = container.querySelector('[role="switch"]')!;
  const spans = Array.from(switchControl.querySelectorAll("span"));
  expect(spans).toHaveLength(2);
  for (const span of spans) {
    expect(span.className).toContain("motion-reduce:transition-none");
  }
});

it("renders QueryFeedback StatePanel headings at h3 by default and supports headingAs override", () => {
  const view = render(
    <QueryFeedback
      hasData={false}
      loading
      error={false}
      loadingTitle="Loading section"
      errorTitle="Failed section"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("heading", { level: 3, name: "Loading section" }).tagName,
  ).toBe("H3");

  view.rerender(
    <QueryFeedback
      hasData={false}
      loading={false}
      error
      loadingTitle="Loading section"
      errorTitle="Failed section"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("heading", { level: 3, name: "Failed section" }).tagName,
  ).toBe("H3");

  view.rerender(
    <QueryFeedback
      hasData={false}
      loading
      error={false}
      headingAs="h2"
      loadingTitle="Loading page"
      errorTitle="Failed page"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("heading", { level: 2, name: "Loading page" }).tagName,
  ).toBe("H2");

  view.rerender(
    <QueryFeedback
      hasData={false}
      loading={false}
      error
      headingAs="h2"
      loadingTitle="Loading page"
      errorTitle="Failed page"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("heading", { level: 2, name: "Failed page" }).tagName,
  ).toBe("H2");
});

it("gives RegistrationProgress step heading a visible focus-visible outline", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RegistrationProgress
        steps={["Verify email", "Complete details"]}
        current={0}
        title="Verify your school email"
        busy={false}
      />
    </NextIntlClientProvider>,
  );
  const heading = screen.getByRole("heading", {
    level: 2,
    name: "Verify your school email",
  });
  expect(heading.tabIndex).toBe(-1);
  expect(heading.className).toContain("focus-visible:outline-2");
  expect(heading.className).toContain("focus-visible:outline-accent-500");
  expect(heading.className).toContain("outline-offset-4");
});

it("renders StatePanel as=<p> and QueryFeedback headingAs=<p> with zero heading elements while preserving status/alert semantics", () => {
  const view = render(
    <StatePanel kind="loading" as="p" title="Loading popover" />,
  );
  expect(view.container.querySelectorAll("h1, h2, h3, h4, h5, h6")).toHaveLength(
    0,
  );
  const status = screen.getByRole("status");
  expect(status.getAttribute("aria-busy")).toBe("true");
  const titleEl = screen.getByText("Loading popover");
  expect(titleEl.tagName).toBe("P");
  expect(titleEl.className).toContain("font-semibold");

  view.rerender(
    <StatePanel kind="denied" as="p" title="Access required" />,
  );
  expect(view.container.querySelectorAll("h1, h2, h3, h4, h5, h6")).toHaveLength(
    0,
  );
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("false");
  expect(screen.getByText("Access required").tagName).toBe("P");

  view.rerender(
    <QueryFeedback
      hasData={false}
      loading
      error={false}
      headingAs="p"
      loadingTitle="Loading header widget"
      errorTitle="Header widget failed"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(view.container.querySelectorAll("h1, h2, h3, h4, h5, h6")).toHaveLength(
    0,
  );
  expect(screen.getByText("Loading header widget").tagName).toBe("P");

  view.rerender(
    <QueryFeedback
      hasData={false}
      loading={false}
      error
      headingAs="p"
      loadingTitle="Loading header widget"
      errorTitle="Header widget failed"
      retryLabel="Retry"
      onRetry={vi.fn()}
    />,
  );
  expect(view.container.querySelectorAll("h1, h2, h3, h4, h5, h6")).toHaveLength(
    0,
  );
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByText("Header widget failed").tagName).toBe("P");
});

it("wires PolicyAgreement aria-invalid and merges mustReadId with errorId cleanly", () => {
  const renderAgreement = ({
    policy,
    invalid,
    errorId,
  }: {
    policy: { title: string; body: string } | null;
    invalid?: boolean;
    errorId?: string;
  }) => (
    <NextIntlClientProvider locale="en" messages={en}>
      <PolicyAgreement
        messageKey="public.signup.agree"
        appTitle="Peer Tutoring"
        policy={policy}
        checked={false}
        onChange={vi.fn()}
        invalid={invalid}
        errorId={errorId}
      />
      {invalid && errorId && (
        <p id={errorId} role="alert">
          Submission failed
        </p>
      )}
    </NextIntlClientProvider>
  );

  const policy = { title: "Program Policy", body: "Please read carefully." };
  const view = render(
    renderAgreement({
      policy,
      invalid: true,
      errorId: "tutee-signup-error",
    }),
  );
  const checkbox = screen.getByRole<HTMLInputElement>("checkbox");
  expect(checkbox.getAttribute("aria-invalid")).toBe("true");
  const ids = (checkbox.getAttribute("aria-describedby") ?? "").split(" ");
  expect(ids).toHaveLength(2);
  expect(document.getElementById(ids[0]!)?.textContent).toBe(
    en.public.policy.mustRead,
  );
  expect(ids[1]).toBe("tutee-signup-error");

  // Without a policy body (immediately checkable), only errorId is referenced.
  view.rerender(
    renderAgreement({
      policy: null,
      invalid: true,
      errorId: "tutee-signup-error",
    }),
  );
  expect(checkbox.getAttribute("aria-invalid")).toBe("true");
  expect(checkbox.getAttribute("aria-describedby")).toBe("tutee-signup-error");

  // When invalid is false, aria-invalid is omitted and errorId is excluded.
  view.rerender(
    renderAgreement({
      policy,
      invalid: false,
      errorId: "tutee-signup-error",
    }),
  );
  expect(checkbox.getAttribute("aria-invalid")).toBeNull();
  const nonInvalidIds = (checkbox.getAttribute("aria-describedby") ?? "").split(
    " ",
  );
  expect(nonInvalidIds).toHaveLength(1);
  expect(nonInvalidIds).not.toContain("tutee-signup-error");
});

it("maintains consistent vertical spacing contracts across FormSection, InlineNotice, StatePanel, DisclosureSection, PublicFormCard, and global .label", () => {
  const view = render(
    <FormSection title="Section title" description="Helpful section subtitle">
      <input aria-label="First field" />
    </FormSection>,
  );
  const group = screen.getByRole("group", { name: "Section title" });
  const legendWithDescription = group.querySelector("legend")!;
  expect(group.className).toContain("space-y-4");
  expect(legendWithDescription.className).toContain("mb-1.5");
  expect(legendWithDescription.hasAttribute("tabindex")).toBe(false);

  view.rerender(
    <FormSection id="jumpable-section" title="Section without description">
      <input aria-label="First field" />
    </FormSection>,
  );
  const legendWithoutDescription = screen
    .getByRole("group", { name: "Section without description" })
    .querySelector("legend")!;
  expect(legendWithoutDescription.className).not.toContain("mb-1.5");
  expect(legendWithoutDescription.tabIndex).toBe(-1);

  view.rerender(
    <>
      <InlineNotice title="Notice title">Plain text body</InlineNotice>
      <StatePanel kind="error" title="Panel title">
        <p>Explanation</p>
        <div>Action row</div>
      </StatePanel>
      <DisclosureSection title="Details" lifetime="mounted">
        <p>First block</p>
        <p>Second block</p>
      </DisclosureSection>
      <PublicFormCard>
        <p>Card intro</p>
        <div>Card body</div>
      </PublicFormCard>
    </>,
  );
  const noticeTitle = screen.getByText("Notice title");
  expect(noticeTitle.className).toContain("mb-1");
  expect(noticeTitle.parentElement?.className).toContain("space-y-1.5");

  expect(screen.getByText("Explanation").parentElement?.className).toContain(
    "space-y-3",
  );
  expect(screen.getByText("First block").parentElement?.className).toContain(
    "space-y-4",
  );
  expect(screen.getByText("Card intro").parentElement?.className).toContain(
    "space-y-4",
  );

  // Guard the zero-specificity global .label spacing rule in globals.css.
  const css = readFileSync(
    resolve(process.cwd(), "src/styles/globals.css"),
    "utf8",
  );
  const ast = parse(css);
  let foundLabelMargin = false;
  ast.walkRules(":where(.label)", (rule) => {
    rule.walkDecls("margin-block-end", (decl) => {
      if (decl.value === "0.375rem") foundLabelMargin = true;
    });
  });
  expect(foundLabelMargin).toBe(true);
});
