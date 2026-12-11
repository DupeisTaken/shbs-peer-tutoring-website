/** Unit tests for scripts/help-capture-validation.ts using synthetic fixtures. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { HelpArticle, HelpCallout } from "../src/lib/help/types";
import type { HelpScreenshot } from "../src/lib/help/screenshots";
import {
  directionsSha256,
  jpegDimensions,
  validateCaptureReceipt,
  validateStepCaptureCoverage,
} from "./help-capture-validation";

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

  // Missing callouts fails.
  assert.throws(
    () =>
      validateStepCaptureCoverage(
        [article],
        [makeCapture({ callouts: [] })],
      ),
    /Step capture needs reviewed in-image labels/,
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
