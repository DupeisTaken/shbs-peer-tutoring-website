// @vitest-environment jsdom
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FormPositionBar } from "./form-position-bar";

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

it("deduplicates nested invalid markers, shows a quiet error dot, and jumps directly to the invalid field", () => {
  const { container, rerender } = render(
    <Harness identityInvalid={false} agreementInvalid={false} />,
  );
  const firstInput = screen.getByLabelText("First Name");

  rerender(<Harness identityInvalid agreementInvalid />);
  fireEvent.scroll(window);
  flushFrames();

  const identityBtn = container.querySelector<HTMLButtonElement>(
    '[data-form-waypoint="sec-identity"]',
  )!;
  expect(identityBtn.dataset.invalidCount).toBe("1");
  expect(identityBtn.getAttribute("aria-label")).toBe(
    "Identity (1 item needs attention)",
  );
  expect(
    identityBtn.querySelector("[data-form-waypoint-error-dot]"),
  ).toBeTruthy();

  fireEvent.click(identityBtn);
  expect(window.scrollTo).toHaveBeenCalled();
  expect(document.activeElement).toBe(firstInput);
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
