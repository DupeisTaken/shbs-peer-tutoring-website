import { describe, expect, it } from "vitest";
import {
  snapClipToCleanBoundaries,
  solveCalloutPlacements,
  type DomObstacle,
} from "../../../scripts/help-capture-layout";
import { layoutHelpCallouts } from "~/app/help/screenshot-annotations";
import type { HelpScreenshot } from "./screenshots";
import type { HelpStep } from "./types";

describe("snapClipToCleanBoundaries", () => {
  it("pushes crop cleanly below a sticky header when protected targets are below it", () => {
    const snapped = snapClipToCleanBoundaries(
      { x: 0, y: 28, width: 1280, height: 520 },
      { width: 1280, height: 800 },
      64,
      [],
      [{ x: 100, y: 120, width: 400, height: 80 }],
    );
    expect(snapped.y).toBeGreaterThanOrEqual(68);
  });

  it("expands crop to y=0 when protected targets start near the sticky header", () => {
    const snapped = snapClipToCleanBoundaries(
      { x: 0, y: 24, width: 1280, height: 520 },
      { width: 1280, height: 800 },
      64,
      [],
      [{ x: 100, y: 40, width: 200, height: 32 }],
    );
    expect(snapped.y).toBe(0);
  });

  it("expands top and bottom bounds to avoid horizontally bisecting headings and footer links", () => {
    const snapped = snapClipToCleanBoundaries(
      { x: 200, y: 120, width: 700, height: 420 },
      { width: 1280, height: 800 },
      0,
      [
        { x: 350, y: 104, width: 220, height: 28 }, // Sliced heading at top edge (120)
        { x: 380, y: 530, width: 180, height: 22 }, // Sliced link at bottom edge (540)
      ],
      [{ x: 300, y: 200, width: 400, height: 240 }],
    );
    expect(snapped.y).toBeLessThanOrEqual(104);
    expect(snapped.y + snapped.height).toBeGreaterThanOrEqual(552);
  });
});

describe("solveCalloutPlacements", () => {
  it("routes pills into open whitespace instead of over field labels and keeps badges off adjacent sibling buttons", () => {
    const frameWidth = 1000;
    const frameHeight = 600;
    // Target 1: form input at (300, 140, 260, 40) with a <label> directly above it at (300, 114, 140, 20)
    // Target 2: Save button at (300, 240, 110, 38) with an adjacent Cancel button right beside it at (420, 240, 90, 38)
    const obstacles: DomObstacle[] = [
      { x: 300, y: 112, width: 160, height: 22, kind: "text" }, // Field label above input
      { x: 300, y: 188, width: 250, height: 18, kind: "text" }, // Helper text below input
      { x: 420, y: 240, width: 90, height: 38, kind: "control" }, // Adjacent Cancel button
      { x: 434, y: 250, width: 60, height: 18, kind: "text" }, // "Cancel" label text
    ];
    const placed = solveCalloutPlacements({
      callouts: [
        {
          bounds: { x: 0.3, y: 140 / 600, width: 0.26, height: 40 / 600 },
          label: { en: "Username field", zh: "用户名输入框" },
        },
        {
          bounds: { x: 0.3, y: 240 / 600, width: 0.11, height: 38 / 600 },
          label: { en: "Save changes", zh: "保存更改" },
        },
      ],
      locale: "en",
      frameWidth,
      frameHeight,
      obstacles,
    });

    expect(placed).toHaveLength(2);
    expect(placed[0]!.labelPosition).toBeDefined();
    expect(placed[1]!.badgePosition).toBeDefined();

    // Badge #2 must NOT overlap the adjacent Cancel button at x=[420..510], y=[240..278].
    const b2x = placed[1]!.badgePosition!.x * frameWidth;
    const b2y = placed[1]!.badgePosition!.y * frameHeight;
    const overlapsCancel = b2x > 410 && b2x < 520 && b2y > 230 && b2y < 288;
    expect(overlapsCancel).toBe(false);

    // Must pass strict layoutHelpCallouts validation in BOTH en and zh!
    const step: HelpStep = {
      title: { en: "Test step", zh: "测试步骤" },
      body: { en: "Test", zh: "测试" },
      screenshot: "test-step",
    };
    const shot: HelpScreenshot = {
      id: "test-step",
      file: "test-step.en.jpg",
      route: "/my-account",
      locale: "en",
      capturedAt: "2026-12-14T00:00:00Z",
      viewport: { width: frameWidth, height: frameHeight },
      role: "TUTOR",
      sha256: "a".repeat(64),
      callouts: placed,
    };
    expect(() => layoutHelpCallouts(step, shot, "en")).not.toThrow();
    expect(() => layoutHelpCallouts(step, shot, "zh")).not.toThrow();
  });
});
