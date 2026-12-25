// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageContentsNav, SectionJumpLink } from "./page-contents-nav";
import { WorkspaceHeaderFrame } from "./workspace-header-frame";

let scrollYValue: number;
let stickyHeaderHeight: number;
let docScrollHeight: number;
let innerHeightValue: number;
let sectionTops: Map<string, number>;
let sectionHeights: Map<string, number>;
let frames: Map<number, FrameRequestCallback>;

function flushFrames() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  });
}

beforeEach(() => {
  scrollYValue = 0;
  stickyHeaderHeight = 56;
  docScrollHeight = 3200;
  innerHeightValue = 800;
  sectionTops = new Map([
    ["story", 320],
    ["how-it-works", 1100],
    ["get-involved", 2600],
  ]);
  sectionHeights = new Map([
    ["story", 650],
    ["how-it-works", 1300],
    ["get-involved", 280],
  ]);
  frames = new Map();
  let nextFrame = 1;

  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("innerHeight", innerHeightValue);
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    get: () => scrollYValue,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    get: () => docScrollHeight,
  });

  vi.spyOn(window, "scrollTo").mockImplementation(
    (optionsOrX?: ScrollToOptions | number, y?: number) => {
      const targetY =
        typeof optionsOrX === "number" ? (y ?? 0) : (optionsOrX?.top ?? 0);
      const maxScroll = Math.max(0, docScrollHeight - innerHeightValue);
      scrollYValue = Math.max(0, Math.min(maxScroll, targetY));
    },
  );
  vi.spyOn(window, "scrollBy").mockImplementation(
    (optionsOrX?: ScrollToOptions | number, y?: number) => {
      const deltaY =
        typeof optionsOrX === "number" ? (y ?? 0) : (optionsOrX?.top ?? 0);
      const maxScroll = Math.max(0, docScrollHeight - innerHeightValue);
      scrollYValue = Math.max(0, Math.min(maxScroll, scrollYValue + deltaY));
    },
  );

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-sticky-header")) {
        return new DOMRect(0, 0, 1280, stickyHeaderHeight);
      }
      if (this.id && sectionTops.has(this.id)) {
        return new DOMRect(
          0,
          sectionTops.get(this.id)! - scrollYValue,
          720,
          sectionHeights.get(this.id) ?? 300,
        );
      }
      if (this.tagName === "BUTTON" && this.hasAttribute("data-section-target")) {
        // Simulate non-sticky mobile Contents button near the top of the page.
        return new DOMRect(16, 180 - scrollYValue, 200, 44);
      }
      return new DOMRect(0, 0, 0, 0);
    },
  );
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
    function (this: HTMLElement) {
      const rect = this.getBoundingClientRect();
      return (rect.width > 0 || rect.height > 0
        ? [rect]
        : []) as unknown as DOMRectList;
    },
  );
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/about");
  document.documentElement.style.removeProperty("scroll-padding-top");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sampleItems = [
  { id: "story", title: "Story & Philosophy" },
  { id: "how-it-works", title: "How It Works" },
  { id: "get-involved", title: "Get Involved" },
] as const;

it("jumps cleanly below a sticky header without mutating the URL or pushing browser history", () => {
  window.history.replaceState(null, "", "/about");
  const pushStateSpy = vi.spyOn(window.history, "pushState");
  const replaceStateSpy = vi.spyOn(window.history, "replaceState");

  render(
    <div>
      <header data-sticky-header>Header</header>
      <PageContentsNav label="On this page" items={sampleItems} />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );

  const nav = screen.getByRole("navigation", { name: "On this page" });
  expect(within(nav).queryAllByRole("link")).toHaveLength(0);

  const howBtn = within(nav).getByRole("button", { name: "How It Works" });
  fireEvent.click(howBtn);

  // targetTop (1100) - stickyHeaderHeight (56) - gap (24) = 1020
  expect(window.scrollTo).toHaveBeenLastCalledWith({
    top: 1020,
    behavior: "instant",
  });
  expect(scrollYValue).toBe(1020);
  expect(document.activeElement).toBe(document.getElementById("how-it-works"));
  expect(howBtn.getAttribute("aria-current")).toBe("location");
  expect(window.location.hash).toBe("");
  expect(window.location.pathname).toBe("/about");
  expect(pushStateSpy).not.toHaveBeenCalled();
  expect(replaceStateSpy).not.toHaveBeenCalled();

  // Scrolling away and clicking the same tab again still jumps back to its start.
  scrollYValue = 1650;
  fireEvent.click(howBtn);
  expect(scrollYValue).toBe(1020);
});

it("clears a tall mobile WorkspaceHeaderFrame without snapping back to the clicked button", () => {
  stickyHeaderHeight = 104;
  render(
    <div>
      <WorkspaceHeaderFrame>
        <button>Menu</button>
      </WorkspaceHeaderFrame>
      <main>
        <PageContentsNav label="Contents" items={sampleItems} variant="card" />
        <section id="story">Story</section>
        <section id="how-it-works">How It Works</section>
        <section id="get-involved">Get Involved</section>
      </main>
    </div>,
  );

  const howBtn = screen.getByRole("button", { name: "How It Works" });
  // Pointer interaction focuses the button before click fires.
  howBtn.focus();
  fireEvent.click(howBtn);
  // Flush WorkspaceHeaderFrame's focusin animation frame.
  flushFrames();

  // targetTop (1100) - mobile header (104) - gap (24) = 972, never yanked back up.
  expect(scrollYValue).toBe(972);
  expect(document.activeElement).toBe(document.getElementById("how-it-works"));
});

it("keeps the clicked final section highlighted and resumes scroll-spy when the user scrolls", () => {
  render(
    <div>
      <PageContentsNav
        label="On this page"
        items={sampleItems}
        hasStickyHeader={false}
      />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );

  const storyBtn = screen.getByRole("button", { name: "Story & Philosophy" });
  const lastBtn = screen.getByRole("button", { name: "Get Involved" });
  expect(storyBtn.getAttribute("aria-current")).toBe("location");

  // Click the short last section near the bottom of the page.
  fireEvent.click(lastBtn);
  // Clamped to maxScroll (3200 - 800 = 2400).
  expect(scrollYValue).toBe(2400);
  // Programmatic scroll event at the same scrollY keeps the manual selection.
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(lastBtn.getAttribute("aria-current")).toBe("location");

  // User scrolls back up near the first section -> scroll-spy updates active item.
  window.dispatchEvent(new Event("wheel"));
  scrollYValue = 300;
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(storyBtn.getAttribute("aria-current")).toBe("location");
  expect(lastBtn.getAttribute("aria-current")).toBeNull();
});

it("SectionJumpLink intercepts plain clicks without altering the URL while preserving modified clicks", () => {
  window.history.replaceState(null, "", "/help");
  sectionTops.set("handbooks", 1800);
  render(
    <div>
      <header data-sticky-header>Header</header>
      <SectionJumpLink targetId="handbooks" className="btn-secondary">
        PDF Handbooks
      </SectionJumpLink>
      <section id="handbooks">Handbooks</section>
    </div>,
  );

  const link = screen.getByRole("link", { name: "PDF Handbooks" });
  expect(link.getAttribute("href")).toBe("#handbooks");

  const plainClick = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
  });
  link.dispatchEvent(plainClick);
  expect(plainClick.defaultPrevented).toBe(true);
  expect(scrollYValue).toBe(1720);
  expect(document.activeElement).toBe(document.getElementById("handbooks"));
  expect(window.location.hash).toBe("");

  let preventedByLink: boolean | null = null;
  const preventJsdomNav = (event: Event) => {
    preventedByLink = event.defaultPrevented;
    event.preventDefault();
  };
  document.addEventListener("click", preventJsdomNav);
  try {
    const modifiedClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    });
    link.dispatchEvent(modifiedClick);
  } finally {
    document.removeEventListener("click", preventJsdomNav);
  }
  expect(preventedByLink).toBe(false);
});

it("toggles the mobile disclosure, closes on Escape, and collapses before measuring on selection", () => {
  render(
    <div>
      <header data-sticky-header>Header</header>
      <PageContentsNav label="Contents" items={sampleItems} />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );

  const nav = screen.getByRole("navigation", { name: "Contents" });
  const toggle = within(nav).getByRole("button", { expanded: false });
  expect(toggle.textContent).toContain("Story & Philosophy");

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");

  // Escape closes the mobile disclosure and returns focus to the trigger.
  fireEvent.keyDown(document, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle);

  // Reopen and pick a section: disclosure collapses before scrollTo runs.
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  let expandedDuringScroll: string | null = null;
  vi.mocked(window.scrollTo).mockImplementationOnce(
    (optionsOrX?: ScrollToOptions | number) => {
      expandedDuringScroll = toggle.getAttribute("aria-expanded");
      const targetY =
        typeof optionsOrX === "number" ? 0 : (optionsOrX?.top ?? 0);
      scrollYValue = Math.max(0, targetY);
    },
  );

  const howBtn = within(within(nav).getByRole("list")).getByRole("button", {
    name: "How It Works",
  });
  fireEvent.click(howBtn);
  expect(expandedDuringScroll).toBe("false");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toContain("How It Works");
});

it("uses RTL-safe logical border classes and high-contrast active styling matching FormPositionBar", () => {
  render(
    <div>
      <header data-sticky-header>Header</header>
      <PageContentsNav label="Contents" items={sampleItems} />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );

  const nav = screen.getByRole("navigation", { name: "Contents" });
  const list = within(nav).getByRole("list");
  expect(list.className).toContain("lg:border-s");
  expect(list.className).not.toContain("lg:border-l");

  const activeBtn = within(list).getByRole("button", {
    name: "Story & Philosophy",
  });
  expect(activeBtn.className).toContain("lg:-ms-px");
  expect(activeBtn.className).toContain("lg:border-s-2");
  expect(activeBtn.className).toContain(
    "lg:border-[color:var(--action-background)]",
  );
  expect(activeBtn.className).toContain("lg:text-slate-900");
  expect(activeBtn.className).toContain("forced-colors:bg-[Highlight]");
  expect(activeBtn.className).toContain("forced-colors:text-[HighlightText]");
  expect(activeBtn.className).toContain("lg:forced-colors:border-[Highlight]");
  expect(
    document.querySelector("[data-contents-progress-track]"),
  ).toBeNull();
});

it("renders and updates the 2px top-edge hairline only on sticky non-sticky-header pages", () => {
  const { rerender } = render(
    <div>
      <PageContentsNav
        label="On this page"
        items={sampleItems}
        hasStickyHeader={false}
      />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );

  const nav = screen.getByRole("navigation", { name: "On this page" });
  const track = document.querySelector<HTMLElement>(
    "[data-contents-progress-track]",
  );
  const bar = document.querySelector<HTMLElement>(
    "[data-contents-progress-bar]",
  );
  expect(track).not.toBeNull();
  expect(bar).not.toBeNull();
  // Rendered outside <nav> so z-20 stays in the root stacking context instead of
  // being trapped inside <nav>'s lg:sticky stacking context.
  expect(nav.contains(track)).toBe(false);
  expect(track?.style.opacity).toBe("0");
  expect(bar?.style.transform).toBe("scaleX(0)");

  // Scrolling halfway down reveals the hairline at 50%.
  scrollYValue = 1200; // maxScroll = 3200 - 800 = 2400
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(track?.style.opacity).toBe("1");
  expect(bar?.style.transform).toBe("scaleX(0.5000)");

  // Resizing the document recalculates the progress ratio cleanly.
  docScrollHeight = 5600; // maxScroll = 5600 - 800 = 4800 -> 1200 / 4800 = 0.25
  window.dispatchEvent(new Event("resize"));
  flushFrames();
  expect(track?.style.opacity).toBe("1");
  expect(bar?.style.transform).toBe("scaleX(0.2500)");
  docScrollHeight = 3200;

  // Clicking a section updates the hairline immediately even while manualLock is active.
  const lastBtn = screen.getByRole("button", { name: "Get Involved" });
  fireEvent.click(lastBtn);
  expect(scrollYValue).toBe(2400);
  expect(track?.style.opacity).toBe("1");
  expect(bar?.style.transform).toBe("scaleX(1.0000)");

  // Returning near the top re-hides the hairline.
  window.dispatchEvent(new Event("wheel"));
  scrollYValue = 2;
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(track?.style.opacity).toBe("0");
  expect(bar?.style.transform).toBe("scaleX(0)");

  // Non-sticky gallery previews omit the viewport-fixed hairline.
  rerender(
    <div>
      <PageContentsNav
        label="On this page"
        items={sampleItems}
        sticky={false}
        hasStickyHeader={false}
      />
      <section id="story">Story</section>
      <section id="how-it-works">How It Works</section>
      <section id="get-involved">Get Involved</section>
    </div>,
  );
  expect(
    document.querySelector("[data-contents-progress-track]"),
  ).toBeNull();
});

it("suppresses the top-edge hairline on short pages and when a sticky header is mounted", () => {
  docScrollHeight = 810; // maxScroll = 10 <= 16
  scrollYValue = 10;
  const { rerender } = render(
    <div>
      {false}
      <PageContentsNav
        label="On this page"
        items={sampleItems}
        hasStickyHeader={false}
      />
      <section id="story">Story</section>
    </div>,
  );

  const track = document.querySelector<HTMLElement>(
    "[data-contents-progress-track]",
  );
  const bar = document.querySelector<HTMLElement>(
    "[data-contents-progress-bar]",
  );
  expect(track?.style.opacity).toBe("0");
  expect(bar?.style.transform).toBe("scaleX(0)");

  // On a long scrolled page without a sticky header, the hairline becomes visible.
  docScrollHeight = 3200;
  scrollYValue = 1200;
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(track?.style.opacity).toBe("1");
  expect(bar?.style.transform).toBe("scaleX(0.5000)");

  // Mounting a visible sticky header (without remounting PageContentsNav) suppresses it.
  rerender(
    <div>
      <header data-sticky-header>Header</header>
      <PageContentsNav
        label="On this page"
        items={sampleItems}
        hasStickyHeader={false}
      />
      <section id="story">Story</section>
    </div>,
  );
  window.dispatchEvent(new Event("scroll"));
  flushFrames();
  expect(track?.style.opacity).toBe("0");
  expect(bar?.style.transform).toBe("scaleX(0)");
});
