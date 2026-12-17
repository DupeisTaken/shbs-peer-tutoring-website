/** Unit tests for scripts/help-capture-validation.ts using synthetic fixtures. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import type { HelpArticle, HelpCallout } from "../src/lib/help/types";
import type { HelpScreenshot } from "../src/lib/help/screenshots";
import {
  directionsSha256,
  findMissingAuthoredScreenshots,
  jpegDimensions,
  parseCheckHelpCapturesArgs,
  parseHelpCaptureLocales,
  validateCaptureReceipt,
  validateStepCaptureCoverage,
} from "./help-capture-validation";
import {
  boxIntersectsFrame,
  canLayoutCalloutsForDimensions,
  computeViewportClip,
  ensureProfileComplete,
  measureFrameCallouts,
  projectedEncodedDimensions,
} from "./capture-help-screenshots";

type ReviewedCapture = HelpScreenshot & {
  review?: { acceptedAt: string; method: string };
};

function makeJpeg(
  width: number,
  height: number,
  {
    sofMarker = 0xc0,
    withApp0 = true,
    withPadding = false,
  }: { sofMarker?: number; withApp0?: boolean; withPadding?: boolean } = {},
): Uint8Array {
  const chunks: number[] = [0xff, 0xd8];
  if (withApp0) {
    // APP0 segment (length 4 = 2 length bytes + 2 payload bytes)
    chunks.push(0xff, 0xe0, 0x00, 0x04, 0x00, 0x00);
  }
  if (withPadding) {
    // Standalone RST0 marker + extra 0xff fill bytes before SOF
    chunks.push(0xff, 0xd0, 0xff, 0xff);
  }
  chunks.push(
    0xff,
    sofMarker,
    0x00,
    0x0b, // length 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  );
  return new Uint8Array(chunks);
}

const sampleBody = {
  en: "Click the navigation button to open your dashboard.",
  zh: "点击导航按钮打开你的面板。",
};

const sampleCallout: HelpCallout = {
  bounds: { x: 0.1, y: 0.3, width: 0.2, height: 0.1 },
  label: { en: "Open dashboard", zh: "打开面板" },
};

function makeArticle(overrides: Partial<HelpArticle> = {}): HelpArticle {
  return {
    slug: "getting-started",
    audience: "tutor",
    title: { en: "Getting Started", zh: "快速开始" },
    summary: { en: "Start here.", zh: "从这里开始。" },
    route: "/dashboard",
    prerequisites: [],
    steps: [
      {
        title: { en: "Open the dashboard", zh: "打开面板" },
        body: sampleBody,
        screenshot: "getting-started-step-1",
      },
    ],
    expected: { en: "Dashboard loads.", zh: "面板已加载。" },
    explanation: [],
    troubleshooting: [],
    sources: [],
    covers: [],
    ...overrides,
  };
}

function makeCapture(
  overrides: Partial<ReviewedCapture> = {},
  bytes: Uint8Array = makeJpeg(1280, 800),
): ReviewedCapture {
  const id = overrides.id ?? "getting-started-step-1";
  const locale = overrides.locale ?? "en";
  return {
    id,
    file: `${id}.${locale}.jpg`,
    route: "/dashboard",
    locale,
    capturedAt: "2026-10-01T10:00:00Z",
    viewport: { width: 1280, height: 800 },
    browserViewport: { width: 1280, height: 800 },
    captureMode: "viewport",
    role: "TUTOR",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sourceRevision: "a".repeat(40),
    sourceLabel: "Synthetic local build",
    state: { en: "Dashboard loaded", zh: "面板已加载" },
    stepBinding: {
      guide: "getting-started",
      step: 1,
      title: { en: "Open the dashboard", zh: "打开面板" },
      directionsSha256: directionsSha256(sampleBody),
    },
    callouts: [sampleCallout],
    review: {
      acceptedAt: "2026-10-01T10:05:00Z",
      method: "visual-review",
    },
    ...overrides,
  };
}

void test("directionsSha256 is deterministic and sensitive to both locales", () => {
  const hashA = directionsSha256(sampleBody);
  assert.match(hashA, /^[a-f0-9]{64}$/);
  assert.equal(hashA, directionsSha256({ en: sampleBody.en, zh: sampleBody.zh }));
  assert.notEqual(
    hashA,
    directionsSha256({ en: `${sampleBody.en} `, zh: sampleBody.zh }),
  );
  assert.notEqual(
    hashA,
    directionsSha256({ en: sampleBody.en, zh: "更改后的步骤" }),
  );
});

void test("jpegDimensions parses SOF0/SOF2 frames and rejects malformed or truncated inputs", () => {
  assert.deepEqual(jpegDimensions(makeJpeg(1280, 800)), {
    width: 1280,
    height: 800,
  });
  assert.deepEqual(
    jpegDimensions(
      makeJpeg(640, 480, { sofMarker: 0xc2, withApp0: true, withPadding: true }),
    ),
    { width: 640, height: 480 },
  );

  assert.throws(
    () => jpegDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])),
    /Capture is not a JPEG/,
  );
  assert.throws(
    () => jpegDimensions(new Uint8Array([0xff, 0xd8, 0x00, 0x01])),
    /Malformed JPEG segment/,
  );
  assert.throws(
    () => jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00])),
    /Truncated JPEG segment/,
  );
  assert.throws(
    () => jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x05, 0, 0, 0])),
    /Truncated JPEG frame/,
  );
  assert.throws(
    () => jpegDimensions(makeJpeg(0, 800)),
    /Invalid JPEG dimensions/,
  );
  assert.throws(
    () => jpegDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
    /JPEG frame dimensions are missing/,
  );
});

void test("validateCaptureReceipt verifies identity, hash, bitmap dimensions, route, and provenance", () => {
  const bytes = makeJpeg(1280, 800);
  const valid = makeCapture({}, bytes);
  assert.doesNotThrow(() => validateCaptureReceipt(valid, bytes));
  assert.doesNotThrow(() =>
    validateCaptureReceipt({ ...valid, callouts: [] }, bytes),
  );

  assert.throws(
    () =>
      validateCaptureReceipt(
        {
          ...valid,
          callouts: [
            {
              bounds: { x: 0.9, y: 0.2, width: 0.3, height: 0.1 },
              label: { en: "Out of bounds", zh: "越界" },
            },
          ],
        },
        bytes,
      ),
    /Screenshot callout bounds must fit the full image/,
  );
  assert.throws(
    () =>
      validateCaptureReceipt(
        {
          ...valid,
          callouts: [
            {
              bounds: { x: 0.1, y: 0.2, width: 0.2, height: 0.1 },
              label: { en: "Open dashboard", zh: "  " },
            },
          ],
        },
        bytes,
      ),
    /Screenshot callouts require English and Chinese labels/,
  );

  assert.throws(
    () => validateCaptureReceipt({ ...valid, id: "../escape" }, bytes),
    /Unsafe screenshot identity or filename/,
  );
  assert.throws(
    () => validateCaptureReceipt({ ...valid, file: "wrong.en.jpg" }, bytes),
    /Unsafe screenshot identity or filename/,
  );
  assert.throws(
    () =>
      validateCaptureReceipt({ ...valid, sha256: "b".repeat(64) }, bytes),
    /Screenshot bytes differ from capture receipt/,
  );
  assert.throws(
    () =>
      validateCaptureReceipt(
        { ...valid, viewport: { width: 1024, height: 800 } },
        bytes,
      ),
    /Screenshot dimensions differ from its bitmap/,
  );
  assert.throws(
    () =>
      validateCaptureReceipt(
        { ...valid, route: "/reset-password/secret-token" },
        bytes,
      ),
    /Unsafe published capture route/,
  );
  assert.throws(
    () =>
      validateCaptureReceipt(
        { ...valid, state: { en: "Loaded", zh: "  " } },
        bytes,
      ),
    /Screenshot state requires English and Chinese/,
  );
  assert.throws(
    () => validateCaptureReceipt({ ...valid, capturedAt: "not-a-date" }, bytes),
    /Incomplete capture provenance/,
  );
  assert.throws(
    () => validateCaptureReceipt({ ...valid, sourceRevision: "short" }, bytes),
    /Invalid per-image source provenance/,
  );
});

void test("validateStepCaptureCoverage accepts complete viewport, scrollbar-adjusted, full-page, cropped, and supplemental captures", () => {
  const article = makeArticle({
    steps: [
      {
        title: { en: "Open the dashboard", zh: "打开面板" },
        body: sampleBody,
        screenshot: "getting-started-step-1",
        supplementaryScreenshots: ["getting-started-step-1-view-2"],
      },
    ],
  });

  const primary = makeCapture({
    // 15 CSS px narrower bitmap simulates an omitted native vertical scrollbar (<= 20px allowed).
    viewport: { width: 1265, height: 800 },
    browserViewport: { width: 1280, height: 800 },
    captureMode: "viewport",
  });
  const supplemental = makeCapture({
    id: "getting-started-step-1-view-2",
    captureMode: "cropped",
    viewport: { width: 800, height: 600 },
    browserViewport: { width: 1280, height: 800 },
    crop: { x: 100, y: 50, width: 800, height: 600 },
  });

  const result = validateStepCaptureCoverage(
    [article],
    [primary, supplemental],
  );
  assert.deepEqual(result, { steps: 1, illustrated: 1, missing: [] });

  // Full-page capture taller than viewport also passes.
  const fullPage = makeCapture({
    captureMode: "full-page",
    viewport: { width: 1280, height: 1600 },
    browserViewport: { width: 1280, height: 800 },
  });
  assert.deepEqual(
    validateStepCaptureCoverage([makeArticle()], [fullPage]),
    { steps: 1, illustrated: 1, missing: [] },
  );
});

void test("validateStepCaptureCoverage enforces coverage, binding, crop/aspect bounds, reviews, annotations, and orphan checks", () => {
  const article = makeArticle();

  // Missing capture throws unless allowPending is enabled.
  assert.throws(
    () => validateStepCaptureCoverage([article], []),
    /Full step capture coverage is incomplete/,
  );
  assert.deepEqual(
    validateStepCaptureCoverage([article], [], { allowPending: true }),
    {
      steps: 1,
      illustrated: 0,
      missing: ["getting-started-step-1: Open the dashboard"],
    },
  );

  // Stale directions hash fails binding validation.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            stepBinding: {
              guide: "getting-started",
              step: 1,
              title: { en: "Open the dashboard", zh: "打开面板" },
              directionsSha256: "0".repeat(64),
            },
          }),
        ],
      ),
    /Stale or incorrect exact step binding/,
  );

  // Out-of-bounds crop fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            captureMode: "cropped",
            crop: { x: 900, y: 0, width: 500, height: 400 },
          }),
        ],
      ),
    /Cropped step capture needs valid crop bounds/,
  );

  // Viewport aspect mismatch beyond scrollbar allowance fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            captureMode: "viewport",
            viewport: { width: 1000, height: 800 },
            browserViewport: { width: 1280, height: 800 },
          }),
        ],
      ),
    /Step capture aspect differs from the full browser viewport/,
  );

  // Full-page capture shorter than visible height fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            captureMode: "full-page",
            viewport: { width: 1280, height: 600 },
            browserViewport: { width: 1280, height: 800 },
          }),
        ],
      ),
    /Full-page capture omits part of the visible browser height/,
  );

  // Review accepted before capture fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            review: {
              acceptedAt: "2026-10-01T09:59:00Z",
              method: "visual-review",
            },
          }),
        ],
      ),
    /Step capture needs a recorded review after capture/,
  );

  // Empty callouts array is valid when the screenshot is self-explanatory.
  assert.deepEqual(
    validateStepCaptureCoverage([article], [makeCapture({ callouts: [] })]),
    { steps: 1, illustrated: 1, missing: [] },
  );

  // Invalid callout bounds fail via layoutHelpCallouts.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            callouts: [
              {
                bounds: { x: 0.9, y: 0.2, width: 0.3, height: 0.1 },
                label: { en: "Out of bounds", zh: "越界" },
              },
            ],
          }),
        ],
      ),
    /Screenshot callout bounds must fit the full image/,
  );

  // Blank bilingual callout labels still fail via layoutHelpCallouts.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [
          makeCapture({
            callouts: [
              {
                bounds: { x: 0.1, y: 0.2, width: 0.2, height: 0.1 },
                label: { en: "Open dashboard", zh: " " },
              },
            ],
          }),
        ],
      ),
    /Screenshot callouts require English and Chinese labels/,
  );

  // Orphan step capture pointing to missing step fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [makeCapture(), makeCapture({ id: "getting-started-step-99" })],
      ),
    /Capture points to a missing or reordered guide step/,
  );
});

void test("capture-help-screenshots validates crop intersection for explicit recipe.callouts and returns [] when none match or none are configured", async () => {
  assert.equal(
    boxIntersectsFrame({ x: 100, y: 100, width: 80, height: 40 }, 50, 50, 400, 300),
    true,
  );
  // Touching or outside on any edge does not intersect the crop.
  for (const outside of [
    { x: 0, y: 100, width: 50, height: 40 },
    { x: 450, y: 100, width: 80, height: 40 },
    { x: 100, y: 0, width: 80, height: 50 },
    { x: 100, y: 350, width: 80, height: 40 },
    { x: 100, y: 100, width: 0, height: 40 },
  ]) {
    assert.equal(
      boxIntersectsFrame(outside, 50, 50, 400, 300),
      false,
      JSON.stringify(outside),
    );
  }

  const boxes: Record<
    string,
    { x: number; y: number; width: number; height: number } | null
  > = {
    "#off-crop-right": { x: 700, y: 100, width: 120, height: 40 },
    "#off-crop-below": { x: 100, y: 600, width: 120, height: 40 },
    "#in-crop": { x: 150, y: 120, width: 100, height: 40 },
    "main h1": { x: 700, y: 100, width: 200, height: 32 }, // off-crop on X
    h1: { x: 120, y: 80, width: 180, height: 32 }, // inside crop
  };
  const makeLocator = (sel: string) => ({
    count: async () => (boxes[sel] ? 1 : 0),
    first: () => makeLocator(sel),
    nth: () => makeLocator(sel),
    locator: () => makeLocator(sel),
    boundingBox: async () => boxes[sel] ?? null,
    click: async () => undefined,
    selectOption: async () => [],
    inputValue: async () => "",
  });
  const fakePage = { locator: makeLocator };
  const frame = { x: 100, y: 50, width: 400, height: 300 };
  const stepTitle = { en: "Fallback step", zh: "回退步骤" };

  // Explicit recipe.callouts outside the crop are skipped instead of clamped to crop edges.
  const mixed = await measureFrameCallouts(
    fakePage,
    {
      callouts: [
        { selector: "#off-crop-right", label: { en: "Off right", zh: "右侧越界" } },
        { selector: "#in-crop", label: { en: "In crop", zh: "裁剪内" } },
        { selector: "#off-crop-below", label: { en: "Off below", zh: "底部越界" } },
      ],
    },
    stepTitle,
    frame,
  );
  assert.equal(mixed.length, 1);
  assert.deepEqual(mixed[0]?.label, { en: "In crop", zh: "裁剪内" });
  assert.deepEqual(mixed[0]?.bounds, {
    x: 0.125,
    y: 0.23333,
    width: 0.25,
    height: 0.13333,
  });

  // When a recipe intentionally configures zero callouts (empty or omitted),
  // measureFrameCallouts returns [] instead of synthesizing fallback boxes.
  assert.deepEqual(
    await measureFrameCallouts(fakePage, { callouts: [] }, stepTitle, frame),
    [],
  );
  assert.deepEqual(
    await measureFrameCallouts(fakePage, {}, stepTitle, frame),
    [],
  );

  // When every explicit callout is off-crop or missing, measureFrameCallouts returns []
  // rather than synthesizing a fake h1 or hardcoded box.
  const allOffCrop = await measureFrameCallouts(
    fakePage,
    {
      callouts: [
        { selector: "#off-crop-right", label: { en: "Off right", zh: "右侧越界" } },
        { selector: "#missing", label: { en: "Missing", zh: "缺失" } },
      ],
    },
    stepTitle,
    frame,
  );
  assert.deepEqual(allOffCrop, []);
});

void test("capture-help-screenshots aligns callout layout probes with post-resize encoded dimensions", () => {
  assert.deepEqual(projectedEncodedDimensions(1280, 320, 640), {
    width: 640,
    height: 160,
  });
  // withoutEnlargement: narrow crops are never upscaled.
  assert.deepEqual(projectedEncodedDimensions(500, 300, 1280), {
    width: 500,
    height: 300,
  });

  const longStep = makeArticle({
    steps: [
      {
        title: { en: "Very long guidance step", zh: "非常长的引导步骤" },
        body: sampleBody,
        screenshot: "getting-started-step-1",
      },
    ],
  }).steps[0]!;
  const longLabelCallouts = [
    {
      bounds: { x: 0.1, y: 0.3, width: 0.3, height: 0.2 },
      label: {
        en: "Review every detail carefully before submitting this multi-line confirmation form in the workspace, including schedule windows, tutor assignments, and notification recipients",
        zh: "提交前请仔细核对工作区表单中的每一项详细信息并确认无误，包括日程时间窗口、导师分配与通知接收人列表",
      },
    },
  ];
  const clip = { x: 0, y: 0, width: 1280, height: 280 };
  const preResizeOk = canLayoutCalloutsForDimensions(longStep, {
    id: "getting-started-step-1",
    route: "/dashboard",
    locale: "en",
    role: "TUTOR",
    width: clip.width,
    height: clip.height,
    clip,
    callouts: longLabelCallouts,
  });
  assert.equal(
    preResizeOk,
    true,
    "regression precondition: pre-resize 1280x280 clip passes layoutHelpCallouts",
  );

  // Downscaling to maxWidth=640 shrinks height to 140px, where the inline label no longer fits.
  const projected = projectedEncodedDimensions(clip.width, clip.height, 640);
  assert.deepEqual(projected, { width: 640, height: 140 });
  const postResizeOk = canLayoutCalloutsForDimensions(longStep, {
    id: "getting-started-step-1",
    route: "/dashboard",
    locale: "en",
    role: "TUTOR",
    width: projected.width,
    height: projected.height,
    clip,
    callouts: longLabelCallouts,
  });
  assert.equal(
    postResizeOk,
    false,
    "post-resize dimensions must reject crops whose encoded bitmap cannot fit inline labels",
  );
});

void test("ensureProfileComplete scopes choice buttons via sections.nth(i) rather than :nth-of-type", async () => {
  const seenSelectors: string[] = [];
  const clicked: string[] = [];
  const sectionStates = [
    { pressed: 1, unpressed: 2 },
    { pressed: 0, unpressed: 4 },
    { pressed: 0, unpressed: 2 },
  ];

  const makeButtonLocator = (
    sectionIdx: number,
    kind: "pressed" | "unpressed",
    btnIdx = 0,
  ) => ({
    count: async () =>
      kind === "pressed"
        ? sectionStates[sectionIdx]!.pressed
        : sectionStates[sectionIdx]!.unpressed,
    first: () => makeButtonLocator(sectionIdx, kind, 0),
    nth: (idx: number) => makeButtonLocator(sectionIdx, kind, idx),
    locator: () => {
      throw new Error("unexpected nested locator on button");
    },
    boundingBox: async () => null,
    click: async () => {
      clicked.push(`section[${sectionIdx}].${kind}[${btnIdx}]`);
    },
    selectOption: async () => [],
    inputValue: async () => "",
  });

  const makeSectionLocator = (sectionIdx: number | null) => ({
    count: async () => sectionStates.length,
    first: () => makeSectionLocator(0),
    nth: (idx: number) => makeSectionLocator(idx),
    locator: (sel: string) => {
      seenSelectors.push(`section[${sectionIdx}].locator(${sel})`);
      if (sectionIdx === null) throw new Error("must call nth(i) before scoping");
      if (sel === 'button[aria-pressed="true"]') {
        return makeButtonLocator(sectionIdx, "pressed");
      }
      if (sel === 'button[aria-pressed="false"]') {
        return makeButtonLocator(sectionIdx, "unpressed");
      }
      throw new Error(`unexpected section child selector: ${sel}`);
    },
    boundingBox: async () => null,
    click: async () => undefined,
    selectOption: async () => [],
    inputValue: async () => "",
  });

  const emptyLocator = (countVal = 0, onClick?: () => void) => ({
    count: async () => countVal,
    first: () => emptyLocator(countVal, onClick),
    nth: () => emptyLocator(countVal, onClick),
    locator: () => emptyLocator(0),
    boundingBox: async () => null,
    click: async () => {
      onClick?.();
    },
    selectOption: async () => [],
    inputValue: async () => "ok",
  });

  const fakePage = {
    goto: async () => undefined,
    addStyleTag: async () => undefined,
    waitForLoadState: async () => undefined,
    waitForSelector: async () => undefined,
    evaluate: async <T,>() => undefined as T,
    screenshot: async () => Buffer.alloc(0),
    locator: (sel: string) => {
      seenSelectors.push(sel);
      assert.doesNotMatch(
        sel,
        /:nth-of-type/,
        "ensureProfileComplete must not use per-parent :nth-of-type selectors",
      );
      if (sel === "dialog[open]") return emptyLocator(1);
      if (sel === "dialog[open] select") return emptyLocator(0);
      if (sel === "dialog[open] section") return makeSectionLocator(null);
      if (sel === "dialog[open] button.btn-primary") {
        return emptyLocator(1, () => clicked.push("submit"));
      }
      throw new Error(`unexpected page selector: ${sel}`);
    },
  };

  await ensureProfileComplete(fakePage, "http://127.0.0.1:3027", "tutor");
  assert.deepEqual(clicked, [
    "section[1].unpressed[2]",
    "section[2].unpressed[0]",
    "submit",
  ]);
  assert.ok(seenSelectors.includes('section[1].locator(button[aria-pressed="false"])'));
});

void test("validateStepCaptureCoverage rejects vertically clamped cropped captures whose crop exceeds browserViewport", () => {
  const article = makeArticle();
  const bytes = makeJpeg(776, 553);
  const clamped = makeCapture(
    {
      captureMode: "cropped",
      viewport: { width: 776, height: 553 },
      browserViewport: { width: 1280, height: 800 },
      crop: { x: 252, y: 247, width: 776, height: 1400 },
    },
    bytes,
  );
  assert.throws(
    () => validateStepCaptureCoverage([article], [clamped]),
    /valid crop bounds inside the browser viewport/,
  );

  // Even when crop fits inside browserViewport, a mismatched bitmap aspect ratio must fail.
  const distorted = makeCapture(
    {
      captureMode: "cropped",
      viewport: { width: 776, height: 400 },
      browserViewport: { width: 1280, height: 800 },
      crop: { x: 252, y: 100, width: 776, height: 600 },
    },
    makeJpeg(776, 400),
  );
  assert.throws(
    () => validateStepCaptureCoverage([article], [distorted]),
    /bitmap aspect differs from its crop bounds/,
  );
});

void test("computeViewportClip strictly stays within viewport bounds and includes visible callout boxes", () => {
  const viewport = { width: 1280, height: 800 };
  const tallClip = computeViewportClip(
    { x: 252, y: 247, width: 776, height: 1400 },
    viewport,
    28,
  );
  assert.ok(tallClip);
  assert.ok(tallClip.x >= 0 && tallClip.y >= 0);
  assert.ok(tallClip.x + tallClip.width <= viewport.width);
  assert.ok(tallClip.y + tallClip.height <= viewport.height);

  // Narrow card widens horizontally around center so inline callout labels (>=600px) fit.
  const narrowClip = computeViewportClip(
    { x: 440, y: 200, width: 400, height: 320 },
    viewport,
    28,
    { extraBoxes: [{ x: 460, y: 480, width: 360, height: 40 }] },
  );
  assert.ok(narrowClip);
  assert.ok(narrowClip.width >= 640);
  assert.ok(narrowClip.y + narrowClip.height >= 520);
  assert.ok(narrowClip.y + narrowClip.height <= viewport.height);
});

void test("parseHelpCaptureLocales and parseCheckHelpCapturesArgs enforce supported non-duplicate locales", () => {
  assert.deepEqual(parseHelpCaptureLocales("en"), ["en"]);
  assert.deepEqual(parseHelpCaptureLocales("zh"), ["zh"]);
  assert.deepEqual(parseHelpCaptureLocales("en,zh"), ["en", "zh"]);
  assert.deepEqual(parseHelpCaptureLocales("zh,en"), ["zh", "en"]);

  for (const invalid of [
    "",
    " ",
    "fr",
    "en,fr",
    "en,en",
    "zh,zh",
    "en,zh,en",
    "en,",
    ",zh",
    "en,,zh",
    "en, zh",
    "EN",
  ]) {
    assert.throws(
      () => parseHelpCaptureLocales(invalid),
      /Invalid --locales|Unsupported help capture locale|Duplicate help capture locale/,
      JSON.stringify(invalid),
    );
  }

  assert.equal(parseCheckHelpCapturesArgs([]).locales, undefined);
  assert.deepEqual(
    parseCheckHelpCapturesArgs(["--require-captures", "--locales=zh"]),
    {
      recordSources: false,
      strictSources: false,
      strictCoverage: false,
      requireCaptures: true,
      allowPending: false,
      reviewNote: undefined,
      locales: ["zh"],
    },
  );
  assert.deepEqual(parseCheckHelpCapturesArgs(["--locales", "en,zh"]).locales, [
    "en",
    "zh",
  ]);

  assert.throws(
    () => parseCheckHelpCapturesArgs(["--locales=fr"]),
    /Unsupported help capture locale/,
  );
  assert.throws(
    () => parseCheckHelpCapturesArgs(["--locales=en,en"]),
    /Duplicate help capture locale/,
  );
  assert.throws(
    () => parseCheckHelpCapturesArgs(["--locales="]),
    /Invalid --locales/,
  );
  assert.throws(
    () => parseCheckHelpCapturesArgs(["--locales"]),
    /Missing value for --locales/,
  );
  assert.throws(
    () => parseCheckHelpCapturesArgs(["--locales=en", "--locales=zh"]),
    /Duplicate --locales argument/,
  );
  assert.throws(
    () => parseCheckHelpCapturesArgs(["--unknown-flag"]),
    /Unknown check-help-captures argument/,
  );
});

void test("locale-scoped findMissingAuthoredScreenshots and validateStepCaptureCoverage support zh, en, en,zh, and default modes", () => {
  const article = makeArticle({
    steps: [
      {
        title: { en: "Open the dashboard", zh: "打开面板" },
        body: sampleBody,
        screenshot: "getting-started-step-1",
        supplementaryScreenshots: ["getting-started-step-1-view-2"],
      },
    ],
  });
  const enPrimary = makeCapture({ locale: "en" });
  const zhPrimary = makeCapture({ locale: "zh" });
  const enSupplement = makeCapture({
    id: "getting-started-step-1-view-2",
    locale: "en",
  });
  const zhSupplement = makeCapture({
    id: "getting-started-step-1-view-2",
    locale: "zh",
  });

  // Default behavior (locales omitted) still requires English.
  assert.deepEqual(
    findMissingAuthoredScreenshots([article], [enPrimary]),
    [],
  );
  assert.equal(
    findMissingAuthoredScreenshots([article], [zhPrimary]).length,
    1,
  );
  assert.throws(
    () => validateStepCaptureCoverage([article], [zhPrimary, zhSupplement]),
    /Full step capture coverage is incomplete \(0\/1\)/,
  );

  // Single-locale zh passes when all zh frames are present and fails on en-only or missing zh supplement.
  assert.deepEqual(
    findMissingAuthoredScreenshots([article], [zhPrimary], { locales: ["zh"] }),
    [],
  );
  assert.deepEqual(
    validateStepCaptureCoverage([article], [zhPrimary, zhSupplement], {
      locales: ["zh"],
    }),
    { steps: 1, illustrated: 1, missing: [] },
  );
  assert.equal(
    findMissingAuthoredScreenshots([article], [enPrimary], { locales: ["zh"] })
      .length,
    1,
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [enPrimary, enSupplement], {
        locales: ["zh"],
      }),
    /getting-started-step-1 \[zh\]/,
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [zhPrimary], {
        locales: ["zh"],
      }),
    /getting-started-step-1-view-2 \[zh\]/,
  );

  // Single-locale en passes on en frames and fails on zh-only.
  assert.deepEqual(
    validateStepCaptureCoverage([article], [enPrimary, enSupplement], {
      locales: ["en"],
    }),
    { steps: 1, illustrated: 1, missing: [] },
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [zhPrimary, zhSupplement], {
        locales: ["en"],
      }),
    /getting-started-step-1 \[en\]/,
  );

  // Full en,zh requires BOTH locales on primary and supplementary views.
  assert.deepEqual(
    findMissingAuthoredScreenshots([article], [enPrimary, zhPrimary], {
      locales: ["en", "zh"],
    }),
    [],
  );
  assert.deepEqual(
    validateStepCaptureCoverage(
      [article],
      [enPrimary, zhPrimary, enSupplement, zhSupplement],
      { locales: ["en", "zh"] },
    ),
    { steps: 1, illustrated: 1, missing: [] },
  );
  assert.deepEqual(
    findMissingAuthoredScreenshots([article], [enPrimary], {
      locales: ["en", "zh"],
    }),
    ["getting-started-step-1:zh (authored: getting-started-step-1)"],
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [enPrimary, enSupplement],
        { locales: ["en", "zh"] },
      ),
    /getting-started-step-1 \[zh\]/,
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [enPrimary, zhPrimary, enSupplement],
        { locales: ["en", "zh"] },
      ),
    /getting-started-step-1-view-2 \[zh\]/,
  );

  // Invalid or duplicate locale arrays fail closed.
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [enPrimary], {
        locales: ["fr" as "en"],
      }),
    /Unsupported help capture locale/,
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [enPrimary], {
        locales: ["en", "en"],
      }),
    /Duplicate help capture locale/,
  );
  assert.throws(
    () =>
      validateStepCaptureCoverage([article], [enPrimary], {
        locales: [],
      }),
    /At least one supported help capture locale/,
  );
});

void test("check-help-captures CLI rejects unsupported and duplicate --locales flags immediately", () => {
  const require = createRequire(import.meta.url);
  const tsxCli = require.resolve("tsx/cli");
  const scriptPath = path.resolve(import.meta.dirname, "check-help-captures.ts");
  for (const [flag, pattern] of [
    ["--locales=fr", /Unsupported help capture locale "fr"/],
    ["--locales=en,en", /Duplicate help capture locale "en"/],
    ["--locales=", /Invalid --locales value/],
  ] as const) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [tsxCli, scriptPath, flag], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      (err: unknown) => {
        const stderr =
          err && typeof err === "object" && "stderr" in err
            ? String(err.stderr)
            : "";
        return pattern.test(stderr);
      },
      `CLI must reject ${flag}`,
    );
  }
});
