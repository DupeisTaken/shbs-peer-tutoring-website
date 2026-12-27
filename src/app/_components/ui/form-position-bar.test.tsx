// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { FormPositionBar } from "./form-position-bar";
import { FormSection } from "./patterns";

let boxes: WeakMap<Element, DOMRect>;
let frames: Map<number, FrameRequestCallback>;

beforeEach(() => {
  boxes = new WeakMap();
  frames = new Map();
  let nextFrame = 1;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("innerWidth", 1440);
  Object.defineProperty(window, "scrollY", {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, "scrollTop", {
    value: 0,
    writable: true,
    configurable: true,
  });
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return boxes.get(this) ?? new DOMRect(0, 0, 700, 44);
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function flushFrames() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    for (const cb of pending) cb(0);
  });
}

function Harness({
  identityInvalid = false,
  agreementInvalid = false,
}: {
  identityInvalid?: boolean;
  agreementInvalid?: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form ref={formRef} className="relative">
      <FormPositionBar
        formRef={formRef}
        sections={[
          { id: "sec-identity", label: "Identity" },
          { id: "sec-subjects", label: "Subjects" },
          { id: "sec-agreement", label: "Agreement" },
        ]}
      />
      <fieldset id="sec-identity">
        <div data-invalid={identityInvalid ? "true" : undefined}>
          <input
            aria-label="First Name"
            aria-invalid={identityInvalid ? true : undefined}
          />
        </div>
      </fieldset>
      <fieldset id="sec-subjects">
        <input aria-label="First Choice" />
      </fieldset>
      <fieldset id="sec-agreement">
        <input
          type="checkbox"
          aria-label="Agree to Policy"
          aria-invalid={agreementInvalid ? true : undefined}
        />
      </fieldset>
    </form>
  );
}

it("tracks active section and drives the 2px top-edge hairline on non-sticky public forms", () => {
  const { container } = render(<Harness />);
  const sec1 = document.getElementById("sec-identity")!;
  const sec2 = document.getElementById("sec-subjects")!;
  const sec3 = document.getElementById("sec-agreement")!;

  boxes.set(sec1, new DOMRect(0, -300, 700, 300));
  boxes.set(sec2, new DOMRect(0, 20, 700, 400));
  boxes.set(sec3, new DOMRect(0, 500, 700, 300));

  Object.defineProperty(document.documentElement, "scrollHeight", {
    value: 2000,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, "scrollTop", {
    value: 600,
    writable: true,
    configurable: true,
  });

  fireEvent.scroll(window);
  flushFrames();

  const subjectsBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="sec-subjects"]',
  )!;
  expect(subjectsBtn.getAttribute("aria-current")).toBe("location");

  const track = container.querySelector<HTMLElement>(
    "[data-form-progress-track]",
  )!;
  const bar = container.querySelector<HTMLElement>("[data-form-progress-bar]")!;
  expect(track.style.opacity).toBe("1");
  expect(bar.style.transform).toBe("scaleX(0.5000)");
});

it("updates invalid dots via MutationObserver without a scroll event and jumps directly to the invalid field", async () => {
  const { container, rerender } = render(
    <Harness identityInvalid={false} agreementInvalid={false} />,
  );
  const firstInput = screen.getByLabelText("First Name");
  const identityBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="sec-identity"]',
  )!;
  const agreementBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="sec-agreement"]',
  )!;
  expect(identityBtn.dataset.invalidCount).toBe("0");
  expect(agreementBtn.dataset.invalidCount).toBe("0");

  rerender(<Harness identityInvalid agreementInvalid />);
  // Wait for MutationObserver microtask delivery without firing any scroll event.
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();

  expect(identityBtn.dataset.invalidCount).toBe("1");
  expect(identityBtn.getAttribute("aria-label")).toBe(
    "Identity (1 item needs attention)",
  );
  expect(
    identityBtn.querySelector("[data-form-waypoint-error-dot]"),
  ).toBeTruthy();
  expect(agreementBtn.dataset.invalidCount).toBe("1");

  fireEvent.click(identityBtn);
  expect(window.scrollTo).toHaveBeenCalled();
  expect(document.activeElement).toBe(firstInput);

  // Clearing invalid state also removes the dot via MutationObserver without scrolling.
  rerender(<Harness identityInvalid={false} agreementInvalid={false} />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(identityBtn.dataset.invalidCount).toBe("0");
  expect(identityBtn.querySelector("[data-form-waypoint-error-dot]")).toBeNull();
  expect(agreementBtn.dataset.invalidCount).toBe("0");
});

it("preserves associated label clearance above invalid controls across htmlFor, wrapping label, and aria-labelledby patterns", () => {
  const { container } = render(
    <div>
      <header data-sticky-header />
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "sec-htmlfor", label: "Name" },
            { id: "sec-wrapped", label: "Grade" },
            { id: "sec-labelledby", label: "Email" },
          ]}
        />
        <fieldset id="sec-htmlfor">
          <legend>Name</legend>
          <label htmlFor="field-first" data-testid="htmlfor-label">
            First Name
          </label>
          <input id="field-first" aria-invalid={true} />
        </fieldset>
        <fieldset id="sec-wrapped">
          <legend>Grade</legend>
          <label data-testid="wrapped-label">
            <span>Grade Level</span>
            <select aria-invalid={true}>
              <option value="">Choose</option>
            </select>
          </label>
        </fieldset>
        <fieldset id="sec-labelledby">
          <legend>Email</legend>
          <button type="button" data-testid="email-label-btn">
            <span id="email-label-span">School Email</span>
          </button>
          <input aria-labelledby="email-label-span" aria-invalid={true} />
        </fieldset>
      </form>
    </div>,
  );

  const header = container.querySelector<HTMLElement>("[data-sticky-header]")!;
  boxes.set(header, new DOMRect(0, 0, 1440, 56));
  Object.defineProperty(window, "scrollY", {
    value: 100,
    writable: true,
    configurable: true,
  });

  // Explicitly box sections far enough above each invalid control (> 120px) to isolate field-label clearance.
  boxes.set(
    document.getElementById("sec-htmlfor")!,
    new DOMRect(0, 200, 700, 400),
  );
  boxes.set(
    document.getElementById("sec-wrapped")!,
    new DOMRect(0, 500, 700, 400),
  );
  boxes.set(
    document.getElementById("sec-labelledby")!,
    new DOMRect(0, 800, 700, 400),
  );

  // htmlFor label sits 30px above its input (470 vs 500); clearance is 56 + 24 = 80; scrollY = 100 -> 490.
  const htmlForLabel = screen.getByTestId("htmlfor-label");
  const htmlForInput = document.getElementById("field-first")!;
  boxes.set(htmlForLabel, new DOMRect(0, 470, 700, 22));
  boxes.set(htmlForInput, new DOMRect(0, 500, 700, 44));

  // Wrapping label spans 770..844 while its select starts at 800 -> 770 + 100 - 80 = 790.
  const wrappedLabel = screen.getByTestId("wrapped-label");
  const wrappedSelect = wrappedLabel.querySelector("select")!;
  boxes.set(wrappedLabel, new DOMRect(0, 770, 700, 74));
  boxes.set(wrappedSelect, new DOMRect(0, 800, 700, 44));

  // aria-labelledby button sits at 1068..1094 while email input starts at 1100 -> 1068 + 100 - 80 = 1088.
  const emailLabelBtn = screen.getByTestId("email-label-btn");
  const emailLabelSpan = document.getElementById("email-label-span")!;
  const emailInput = container.querySelector<HTMLInputElement>(
    'input[aria-labelledby="email-label-span"]',
  )!;
  boxes.set(emailLabelBtn, new DOMRect(0, 1068, 200, 26));
  boxes.set(emailLabelSpan, new DOMRect(0, 1072, 160, 18));
  boxes.set(emailInput, new DOMRect(0, 1100, 700, 44));

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="sec-htmlfor"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 490,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(htmlForInput);

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="sec-wrapped"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 790,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(wrappedSelect);

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="sec-labelledby"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 1088,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(emailInput);
});

it("moves focus to a reachable, styled section legend in readOnly preview mode inside a disabled fieldset", () => {
  const { container } = render(
    <form className="relative">
      <FormPositionBar
        sections={[
          { id: "preview-identity", label: "Identity" },
          { id: "preview-availability", label: "Availability" },
          { id: "preview-hidden-legend", label: "Hidden Legend" },
        ]}
      />
      <fieldset disabled>
        <FormSection id="preview-identity" title="Identity">
          <input aria-label="Disabled name" aria-invalid={true} />
        </FormSection>
        <fieldset
          id="preview-availability"
          className="focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
        >
          <legend className="section-title focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4">
            Availability
          </legend>
          <input type="checkbox" aria-label="Monday" />
        </fieldset>
        <fieldset id="preview-hidden-legend">
          <legend hidden>Hidden Legend</legend>
        </fieldset>
      </fieldset>
    </form>,
  );

  const identityBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="preview-identity"]',
  )!;
  const availabilityBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="preview-availability"]',
  )!;
  expect(identityBtn.dataset.invalidCount).toBe("0");
  expect(document.getElementById("preview-identity")!.matches(":disabled")).toBe(
    true,
  );
  expect(
    document.getElementById("preview-availability")!.matches(":disabled"),
  ).toBe(true);

  fireEvent.click(identityBtn);
  const identityLegend = document
    .getElementById("preview-identity")!
    .querySelector("legend")!;
  expect(document.activeElement).toBe(identityLegend);
  expect(identityLegend.matches(":disabled")).toBe(false);
  expect(identityLegend.tabIndex).toBe(-1);
  expect(identityLegend.className).toContain("focus:outline-hidden");
  expect(identityLegend.className).toContain("focus-visible:ring-accent-500");
  expect(identityLegend.className).toContain("focus-visible:ring-offset-4");

  const availabilityLegend = document
    .getElementById("preview-availability")!
    .querySelector("legend")!;
  expect(availabilityLegend.hasAttribute("tabindex")).toBe(false);
  fireEvent.click(availabilityBtn);
  expect(document.activeElement).toBe(availabilityLegend);
  expect(availabilityLegend.tabIndex).toBe(-1);
  expect(availabilityLegend.matches(":disabled")).toBe(false);

  // A [hidden] <legend> is skipped so focus does not land on an invisible heading.
  const hiddenFieldset = document.getElementById("preview-hidden-legend")!;
  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="preview-hidden-legend"]',
    )!,
  );
  expect(document.activeElement).toBe(hiddenFieldset);
});

it("renders in-flow without a margin rail or fixed progress hairline when placement='inline'", () => {
  const { container } = render(
    <div>
      <FormPositionBar
        placement="inline"
        sections={[
          { id: "inline-a", label: "Part A" },
          { id: "inline-b", label: "Part B" },
        ]}
      />
      <div id="inline-a" />
      <div id="inline-b" />
    </div>,
  );

  const nav = container.querySelector<HTMLElement>("[data-form-position-bar]")!;
  expect(nav).toBeTruthy();
  expect(nav.style.top).toBe("");
  expect(nav.className).not.toContain("sticky");
  expect(container.querySelector("[data-form-progress-track]")).toBeNull();
  expect(nav.parentElement?.className).not.toContain("end-full");
});

it("formats nav labels and pluralized issue counts using NextIntlClientProvider messages", () => {
  const customMessages = {
    formPosition: {
      navLabel: "Custom Wayfinder",
      issuesInSection:
        "{count, plural, one {# custom issue} other {# custom issues}}",
    },
  };
  const { container, rerender } = render(
    <NextIntlClientProvider locale="en" messages={customMessages}>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "intl-a", label: "Identity" },
            { id: "intl-b", label: "Subjects" },
          ]}
        />
        <fieldset id="intl-a">
          <input aria-label="First" aria-invalid={true} />
          <input aria-label="Last" aria-invalid={true} />
        </fieldset>
        <fieldset id="intl-b">
          <input aria-label="Subject" aria-invalid={true} />
        </fieldset>
      </form>
    </NextIntlClientProvider>,
  );

  const nav = container.querySelector<HTMLElement>("[data-form-position-bar]")!;
  // Custom messages distinct from LOCALIZED_DEFAULTS prove useTranslations("formPosition") ran.
  expect(nav.getAttribute("aria-label")).toBe("Custom Wayfinder");
  expect(
    container
      .querySelector('[data-form-waypoint="intl-a"]')
      ?.getAttribute("aria-label"),
  ).toBe("Identity (2 custom issues)");
  expect(
    container
      .querySelector('[data-form-waypoint="intl-b"]')
      ?.getAttribute("aria-label"),
  ).toBe("Subjects (1 custom issue)");

  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "intl-a", label: "Identity" },
            { id: "intl-b", label: "Subjects" },
          ]}
        />
        <fieldset id="intl-a">
          <input aria-label="First" aria-invalid={true} />
          <input aria-label="Last" aria-invalid={true} />
        </fieldset>
        <fieldset id="intl-b">
          <input aria-label="Subject" aria-invalid={true} />
        </fieldset>
      </form>
    </NextIntlClientProvider>,
  );

  expect(nav.getAttribute("aria-label")).toBe(en.formPosition.navLabel);
  expect(
    container
      .querySelector('[data-form-waypoint="intl-a"]')
      ?.getAttribute("aria-label"),
  ).toBe("Identity (2 items need attention)");
  expect(
    container
      .querySelector('[data-form-waypoint="intl-b"]')
      ?.getAttribute("aria-label"),
  ).toBe("Subjects (1 item needs attention)");

  rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "intl-a", label: "基本信息" },
            { id: "intl-b", label: "科目选择" },
          ]}
        />
        <fieldset id="intl-a">
          <input aria-label="First" aria-invalid={true} />
          <input aria-label="Last" aria-invalid={true} />
        </fieldset>
        <fieldset id="intl-b">
          <input aria-label="Subject" aria-invalid={true} />
        </fieldset>
      </form>
    </NextIntlClientProvider>,
  );

  expect(nav.getAttribute("aria-label")).toBe(zh.formPosition.navLabel);
  expect(
    container
      .querySelector('[data-form-waypoint="intl-a"]')
      ?.getAttribute("aria-label"),
  ).toBe("基本信息 (2 项待完善)");
  expect(
    container
      .querySelector('[data-form-waypoint="intl-b"]')
      ?.getAttribute("aria-label"),
  ).toBe("科目选择 (1 项待完善)");
});

it("matches WorkspaceHeaderFrame (min-width: 64rem) and overflowY pane checks in getScrollPane", () => {
  let matchesDesktop = true;
  const matchMediaSpy = vi.fn((query: string) => ({
    matches: query === "(min-width: 64rem)" ? matchesDesktop : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("matchMedia", matchMediaSpy);

  const paneScrollTo = vi.fn();
  const { container } = render(
    <div id="admin-content" style={{ overflowY: "auto" }}>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "pane-a", label: "Part A" },
            { id: "pane-b", label: "Part B" },
          ]}
        />
        <fieldset id="pane-a">
          <legend>Part A</legend>
        </fieldset>
        <fieldset id="pane-b">
          <legend>Part B</legend>
        </fieldset>
      </form>
    </div>,
  );

  const pane = document.getElementById("admin-content")!;
  pane.scrollTo = paneScrollTo;
  boxes.set(pane, new DOMRect(0, 56, 1200, 744));
  boxes.set(document.getElementById("pane-b")!, new DOMRect(0, 456, 700, 300));

  fireEvent.click(
    container.querySelector<HTMLButtonElement>('[data-form-waypoint="pane-b"]')!,
  );
  expect(matchMediaSpy).toHaveBeenCalledWith("(min-width: 64rem)");
  expect(paneScrollTo).toHaveBeenCalledWith({ top: 376, behavior: "instant" });
  expect(window.scrollTo).not.toHaveBeenCalled();

  // When overflowY is hidden, fall back to window scrolling instead of #admin-content.
  paneScrollTo.mockClear();
  pane.style.overflowY = "hidden";
  fireEvent.click(
    container.querySelector<HTMLButtonElement>('[data-form-waypoint="pane-b"]')!,
  );
  expect(paneScrollTo).not.toHaveBeenCalled();
  expect(window.scrollTo).toHaveBeenCalled();

  // Below 64rem, also fall back to window scrolling even if overflowY is auto.
  vi.mocked(window.scrollTo).mockClear();
  pane.style.overflowY = "auto";
  matchesDesktop = false;
  fireEvent.click(
    container.querySelector<HTMLButtonElement>('[data-form-waypoint="pane-b"]')!,
  );
  expect(paneScrollTo).not.toHaveBeenCalled();
  expect(window.scrollTo).toHaveBeenCalled();
});

it("observes document.body with ResizeObserver when outside #admin-content so above-form resizes update progress and active section", () => {
  const observedTargets: Element[] = [];
  let resizeCallback: ResizeObserverCallback | null = null;
  class MockResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb;
    }
    observe(target: Element) {
      observedTargets.push(target);
    }
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);

  const { container } = render(<Harness />);
  expect(observedTargets).toContain(document.body);
  expect(
    container.querySelector<HTMLElement>("[data-form-progress-bar]")?.style
      .transform,
  ).toBe("scaleX(0)");

  const sec1 = document.getElementById("sec-identity")!;
  const sec2 = document.getElementById("sec-subjects")!;
  const sec3 = document.getElementById("sec-agreement")!;
  boxes.set(sec1, new DOMRect(0, -400, 700, 300));
  boxes.set(sec2, new DOMRect(0, 10, 700, 400));
  boxes.set(sec3, new DOMRect(0, 500, 700, 300));

  Object.defineProperty(document.documentElement, "scrollHeight", {
    value: 2800,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(document.documentElement, "scrollTop", {
    value: 1200,
    writable: true,
    configurable: true,
  });

  // Trigger ResizeObserver without firing any scroll event -> 1200 / (2800 - 800) = 0.6000.
  act(() => {
    resizeCallback?.([], {} as ResizeObserver);
  });
  flushFrames();

  expect(
    container
      .querySelector('[data-form-waypoint="sec-subjects"]')
      ?.getAttribute("aria-current"),
  ).toBe("location");
  expect(
    container.querySelector<HTMLElement>("[data-form-progress-bar]")?.style
      .transform,
  ).toBe("scaleX(0.6000)");
});

it("styles disabled waypoint buttons clearly when nested inside a busy fieldset", () => {
  const { container } = render(
    <fieldset disabled>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "busy-a", label: "Identity" },
            { id: "busy-b", label: "Application" },
          ]}
        />
        <FormSection id="busy-a" title="Identity">
          <input aria-label="Name" />
        </FormSection>
        <FormSection id="busy-b" title="Application">
          <textarea aria-label="Message" />
        </FormSection>
      </form>
    </fieldset>,
  );

  const btn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="busy-a"]',
  )!;
  const inactiveBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="busy-b"]',
  )!;
  boxes.set(document.getElementById("busy-a")!, new DOMRect(0, 20, 700, 300));
  boxes.set(document.getElementById("busy-b")!, new DOMRect(0, 420, 700, 300));
  fireEvent.scroll(window);
  flushFrames();

  expect(btn.matches(":disabled")).toBe(true);
  expect(btn.className).toContain("disabled:cursor-not-allowed");
  expect(btn.className).toContain("disabled:opacity-50");
  expect(inactiveBtn.matches(":disabled")).toBe(true);
  expect(inactiveBtn.className).toContain("enabled:hover:border-slate-400");
  expect(inactiveBtn.className).toContain("enabled:hover:text-slate-900");
});

it("ignores invalid controls inside disabled fieldsets and hides top hairline when a sticky header exists", () => {
  const { container } = render(
    <div>
      <header data-sticky-header style={{ height: "56px" }} />
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "short-a", label: "Part A" },
            { id: "short-b", label: "Part B" },
          ]}
        />
        <fieldset id="short-a" disabled>
          <input aria-label="Disabled field" aria-invalid={true} />
        </fieldset>
        <fieldset id="short-b">
          <input aria-label="Active field" />
        </fieldset>
      </form>
    </div>,
  );

  const header = container.querySelector<HTMLElement>("[data-sticky-header]")!;
  boxes.set(header, new DOMRect(0, 0, 1440, 56));

  fireEvent.scroll(window);
  flushFrames();

  expect(
    container.querySelector<HTMLElement>('[data-form-waypoint="short-a"]')
      ?.dataset.invalidCount,
  ).toBe("0");
  expect(
    container.querySelector<HTMLElement>("[data-form-progress-track]")?.style
      .opacity,
  ).toBe("0");
});

it("includes the section legend for first-in-section invalid fields while skipping sr-only and distant aria-labelledby targets", () => {
  const { container } = render(
    <div>
      <header data-sticky-header />
      <h1 id="distant-page-heading">Signup</h1>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "sec-first", label: "Subjects" },
            { id: "sec-hidden-label", label: "Hidden Label" },
          ]}
        />
        <fieldset id="sec-first">
          <legend>Subjects</legend>
          <label htmlFor="first-subject" data-testid="first-subject-label">
            First Choice
          </label>
          <select id="first-subject" aria-invalid={true}>
            <option value="">Choose</option>
          </select>
        </fieldset>
        <fieldset id="sec-hidden-label">
          <legend>Hidden Label</legend>
          <div className="sr-only">
            <span id="sr-wrapped-label">Screen reader label</span>
          </div>
          <span id="tiny-1x1-label">Tiny label</span>
          <input
            aria-labelledby="distant-page-heading sr-wrapped-label tiny-1x1-label"
            aria-invalid={true}
            data-testid="sr-input"
          />
        </fieldset>
      </form>
    </div>,
  );

  const header = container.querySelector<HTMLElement>("[data-sticky-header]")!;
  boxes.set(header, new DOMRect(0, 0, 1440, 56));
  boxes.set(
    document.getElementById("distant-page-heading")!,
    new DOMRect(0, 100, 700, 36),
  );

  // First invalid field sits 44px beneath its section top -> scroll frames the whole section top (426 - 80 = 346).
  const secFirst = document.getElementById("sec-first")!;
  const firstLabel = screen.getByTestId("first-subject-label");
  const firstSelect = document.getElementById("first-subject")!;
  boxes.set(secFirst, new DOMRect(0, 426, 700, 140));
  boxes.set(firstLabel, new DOMRect(0, 470, 700, 22));
  boxes.set(firstSelect, new DOMRect(0, 500, 700, 44));

  // Distant heading (> 96px above), `.sr-only`-wrapped label, and 1x1 label are ignored -> scrolls to input top (900 - 80 = 820).
  const secHidden = document.getElementById("sec-hidden-label")!;
  const srWrapped = document.getElementById("sr-wrapped-label")!;
  const tinyLabel = document.getElementById("tiny-1x1-label")!;
  const srInput = screen.getByTestId("sr-input");
  boxes.set(secHidden, new DOMRect(0, 600, 700, 400));
  boxes.set(srWrapped, new DOMRect(0, 860, 200, 20));
  boxes.set(tinyLabel, new DOMRect(0, 870, 1, 1));
  boxes.set(srInput, new DOMRect(0, 900, 700, 44));

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="sec-first"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 346,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(firstSelect);

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="sec-hidden-label"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 820,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(srInput);
});

it("handles data-invalid group wrappers across PolicyAgreement, AvailabilitySlotPicker, and non-interactive fallbacks", () => {
  const { container } = render(
    <form className="relative">
      <FormPositionBar
        sections={[
          { id: "grp-policy", label: "Policy" },
          { id: "grp-slots", label: "Slots" },
          { id: "grp-summary", label: "Summary" },
        ]}
      />
      <fieldset id="grp-policy">
        <legend>Policy</legend>
        <div data-invalid="true" data-testid="policy-box">
          <input type="checkbox" disabled aria-invalid={true} />
          <button type="button" data-testid="policy-link">
            Read policy
          </button>
        </div>
      </fieldset>
      <fieldset id="grp-slots">
        <legend>Slots</legend>
        <div data-invalid="true" data-testid="slots-box">
          <label data-testid="slot-label">
            <input type="checkbox" className="sr-only" data-testid="slot-cb" />
            <span>Monday 15:00</span>
          </label>
        </div>
      </fieldset>
      <fieldset id="grp-summary">
        <legend>Summary</legend>
        <div data-invalid="true" data-testid="summary-box">
          <p>No selectable slots</p>
        </div>
      </fieldset>
    </form>,
  );

  // Tall AvailabilitySlotPicker (760px tall on an 800px viewport) still frames its
  // section legend because the focused first slot sits near the top of the group.
  boxes.set(document.getElementById("grp-slots")!, new DOMRect(0, 500, 700, 820));
  boxes.set(screen.getByTestId("slots-box"), new DOMRect(0, 544, 700, 760));
  boxes.set(screen.getByTestId("slot-label"), new DOMRect(0, 560, 220, 44));
  boxes.set(screen.getByTestId("slot-cb"), new DOMRect(0, 560, 1, 1));

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="grp-policy"]',
    )!,
  );
  expect(document.activeElement).toBe(screen.getByTestId("policy-link"));

  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="grp-slots"]',
    )!,
  );
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 476,
    behavior: "instant",
  });
  expect(document.activeElement).toBe(screen.getByTestId("slot-cb"));

  const summaryBox = screen.getByTestId("summary-box");
  fireEvent.click(
    container.querySelector<HTMLButtonElement>(
      '[data-form-waypoint="grp-summary"]',
    )!,
  );
  expect(document.activeElement).toBe(summaryBox);
  expect(summaryBox.tabIndex).toBe(-1);
});

it("tracks #admin-content pane scroll, pane invalid-label clearance, and ResizeObserver on dynamic pane children", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 64rem)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  const observedTargets: Element[] = [];
  const unobservedTargets: Element[] = [];
  class MockResizeObserver {
    observe(target: Element) {
      observedTargets.push(target);
    }
    unobserve(target: Element) {
      unobservedTargets.push(target);
    }
    disconnect = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);

  const paneScrollTo = vi.fn();
  const { container } = render(
    <div id="admin-content" style={{ overflowY: "auto" }}>
      <div data-testid="admin-banner">Notice banner</div>
      <form className="relative">
        <FormPositionBar
          sections={[
            { id: "admin-a", label: "Part A" },
            { id: "admin-b", label: "Part B" },
          ]}
        />
        <fieldset id="admin-a">
          <legend>Part A</legend>
        </fieldset>
        <fieldset id="admin-b">
          <legend>Part B</legend>
          <label htmlFor="admin-input" data-testid="admin-label">
            Target Field
          </label>
          <input id="admin-input" aria-invalid={true} />
        </fieldset>
      </form>
    </div>,
  );

  const pane = document.getElementById("admin-content")!;
  const banner = screen.getByTestId("admin-banner");
  pane.scrollTo = paneScrollTo;
  Object.defineProperty(pane, "clientHeight", {
    value: 744,
    configurable: true,
  });
  Object.defineProperty(pane, "scrollHeight", {
    value: 1600,
    configurable: true,
  });
  Object.defineProperty(pane, "scrollTop", {
    value: 100,
    writable: true,
    configurable: true,
  });

  expect(observedTargets).toContain(pane);
  expect(observedTargets).toContain(banner);
  expect(observedTargets).toContain(document.body);

  // Establish initial state with admin-a active and admin-b below threshold first.
  boxes.set(pane, new DOMRect(0, 56, 1200, 744));
  boxes.set(document.getElementById("admin-a")!, new DOMRect(0, 64, 700, 300));
  boxes.set(document.getElementById("admin-b")!, new DOMRect(0, 420, 700, 400));
  fireEvent.scroll(pane);
  flushFrames();
  expect(
    container
      .querySelector('[data-form-waypoint="admin-a"]')
      ?.getAttribute("aria-current"),
  ).toBe("location");
  expect(
    container
      .querySelector('[data-form-waypoint="admin-b"]')
      ?.getAttribute("aria-current"),
  ).toBeNull();

  // Pane scroll moves admin-b past threshold and updates active section without window scrolling.
  boxes.set(document.getElementById("admin-a")!, new DOMRect(0, -200, 700, 200));
  boxes.set(document.getElementById("admin-b")!, new DOMRect(0, 80, 700, 400));
  fireEvent.scroll(pane);
  flushFrames();
  expect(
    container
      .querySelector('[data-form-waypoint="admin-b"]')
      ?.getAttribute("aria-current"),
  ).toBe("location");

  // Dynamically inserted & removed #admin-content children are observed and unobscured cleanly.
  const lateNotice = document.createElement("div");
  pane.prepend(lateNotice);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(observedTargets).toContain(lateNotice);

  lateNotice.remove();
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(unobservedTargets).toContain(lateNotice);

  // Invalid jump inside #admin-content preserves label clearance relative to pane top.
  boxes.set(document.getElementById("admin-b")!, new DOMRect(0, 200, 700, 500));
  boxes.set(screen.getByTestId("admin-label"), new DOMRect(0, 470, 700, 22));
  boxes.set(document.getElementById("admin-input")!, new DOMRect(0, 500, 700, 44));
  fireEvent.click(
    container.querySelector<HTMLButtonElement>('[data-form-waypoint="admin-b"]')!,
  );
  // 470 - 56 (pane top) + 100 (scrollTop) - 24 (SECTION_TOP_GAP) = 490.
  expect(paneScrollTo).toHaveBeenCalledWith({ top: 490, behavior: "instant" });
  expect(document.activeElement).toBe(document.getElementById("admin-input"));
});

it("renders a compact <xl error summary bar post-attempt without stealing focus and jumps on click", async () => {
  const { container, rerender } = render(
    <Harness identityInvalid={false} agreementInvalid={false} />,
  );

  expect(container.querySelector("[data-form-error-summary]")).toBeNull();

  const subjectsInput = screen.getByLabelText("First Choice");
  subjectsInput.focus();
  expect(document.activeElement).toBe(subjectsInput);

  rerender(<Harness identityInvalid agreementInvalid />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();

  const summary = container.querySelector<HTMLElement>(
    "[data-form-error-summary]",
  );
  expect(summary).toBeTruthy();
  expect(summary!.className).toContain("xl:hidden");
  expect(summary!.textContent).toContain("2 items need attention");
  // Summary bar must not steal focus away from the active control.
  expect(document.activeElement).toBe(subjectsInput);

  const agreementJump = container.querySelector<HTMLButtonElement>(
    '[data-form-summary-waypoint="sec-agreement"]',
  )!;
  // WCAG 2.5.3 (Label in Name): button uses its visible text (label + count)
  // rather than a divergent aria-label, with the full status text in aria-describedby.
  expect(agreementJump.getAttribute("aria-label")).toBeNull();
  const descId = agreementJump.getAttribute("aria-describedby");
  expect(descId).toBeTruthy();
  expect(document.getElementById(descId!)?.textContent).toBe(
    "1 item needs attention",
  );
  expect(agreementJump.textContent).toContain("Agreement");
  expect(agreementJump.textContent).toContain("1");
  expect(agreementJump.querySelector('[aria-hidden="true"]')).toBeNull();
  fireEvent.click(agreementJump);
  expect(document.activeElement).toBe(screen.getByLabelText("Agree to Policy"));
});

it("ignores invalid fields inside closed details or display:none containers", () => {
  const { container } = render(
    <form className="relative">
      <FormPositionBar
        sections={[
          { id: "sec-hidden", label: "Hidden" },
          { id: "sec-visible", label: "Visible" },
        ]}
      />
      <fieldset id="sec-hidden">
        <details>
          <summary>Collapsed</summary>
          <input aria-label="Collapsed invalid" aria-invalid={true} />
        </details>
        <div style={{ display: "none" }}>
          <input aria-label="Hidden invalid" aria-invalid={true} />
        </div>
      </fieldset>
      <fieldset id="sec-visible">
        <input aria-label="Ok" />
      </fieldset>
    </form>,
  );

  fireEvent.scroll(window);
  flushFrames();

  expect(
    container.querySelector<HTMLElement>('[data-form-waypoint="sec-hidden"]')
      ?.dataset.invalidCount,
  ).toBe("0");
  expect(container.querySelector("[data-form-error-summary]")).toBeNull();
});

it("updates invalid counts when ancestor fieldset/wrapper disabled, hidden, or inert attributes change without resize", async () => {
  function AncestorHarness({
    disabled = false,
    hidden = false,
    inert = false,
  }: {
    disabled?: boolean;
    hidden?: boolean;
    inert?: boolean;
  }) {
    const formRef = useRef<HTMLFormElement>(null);
    return (
      <div hidden={hidden} inert={inert || undefined}>
        <fieldset disabled={disabled}>
          <form ref={formRef}>
            <FormPositionBar
              formRef={formRef}
              sections={[
                { id: "anc-a", label: "Section A" },
                { id: "anc-b", label: "Section B" },
              ]}
            />
            <section id="anc-a">
              <input aria-label="Field A" aria-invalid="true" />
            </section>
            <section id="anc-b">
              <input aria-label="Field B" />
            </section>
          </form>
        </fieldset>
      </div>
    );
  }

  const { container, rerender } = render(<AncestorHarness />);
  const waypointA = () =>
    container.querySelector('[data-form-waypoint="anc-a"]')!;
  expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

  // Disabling an enclosing fieldset clears invalid count without a resize.
  rerender(<AncestorHarness disabled />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("0");

  // Re-enabling restores invalid count.
  rerender(<AncestorHarness disabled={false} />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

  // Hiding an ancestor wrapper clears invalid count.
  rerender(<AncestorHarness hidden />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("0");

  // Unhiding restores, then inert clears without resize.
  rerender(<AncestorHarness hidden={false} />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

  rerender(<AncestorHarness inert />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("0");

  // Un-inerting restores count, then toggling `inert` / `hidden` on `document.documentElement`
  // (`<html>`) updates invalid counts without resize.
  rerender(<AncestorHarness />);
  await act(async () => {
    await Promise.resolve();
  });
  flushFrames();
  expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

  try {
    document.documentElement.setAttribute("inert", "");
    await act(async () => {
      await Promise.resolve();
    });
    flushFrames();
    expect(waypointA().getAttribute("data-invalid-count")).toBe("0");

    document.documentElement.removeAttribute("inert");
    await act(async () => {
      await Promise.resolve();
    });
    flushFrames();
    expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

    document.documentElement.setAttribute("hidden", "");
    await act(async () => {
      await Promise.resolve();
    });
    flushFrames();
    expect(waypointA().getAttribute("data-invalid-count")).toBe("0");
  } finally {
    document.documentElement.removeAttribute("inert");
    document.documentElement.removeAttribute("hidden");
  }
});

it("updates invalid counts on documentElement inert transitions even when observing document.body", async () => {
  const { container } = render(
    <div>
      <FormPositionBar
        sections={[
          { id: "doc-a", label: "Doc A" },
          { id: "doc-b", label: "Doc B" },
        ]}
      />
      <section id="doc-a">
        <input aria-label="Doc Field A" aria-invalid="true" />
      </section>
      <section id="doc-b">
        <input aria-label="Doc Field B" />
      </section>
    </div>,
  );
  const waypointA = () =>
    container.querySelector('[data-form-waypoint="doc-a"]')!;
  expect(waypointA().getAttribute("data-invalid-count")).toBe("1");

  try {
    document.documentElement.setAttribute("inert", "");
    await act(async () => {
      await Promise.resolve();
    });
    flushFrames();
    expect(waypointA().getAttribute("data-invalid-count")).toBe("0");

    document.documentElement.removeAttribute("inert");
    await act(async () => {
      await Promise.resolve();
    });
    flushFrames();
    expect(waypointA().getAttribute("data-invalid-count")).toBe("1");
  } finally {
    document.documentElement.removeAttribute("inert");
  }
});
