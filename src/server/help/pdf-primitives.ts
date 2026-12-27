import "server-only";
import PDFDocument from "pdfkit";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { HelpScreenshot } from "~/lib/help/screenshots";
import type { HelpLocale, HelpStep } from "~/lib/help/types";
import {
  annotationColors,
  layoutHelpCallouts,
} from "~/lib/help/screenshot-annotations";

export type FontWeight = "regular" | "medium" | "semibold" | "bold" | "mono";

export const HAS_CJK =
  /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F\u{20000}-\u{323AF}]/u;

export const FONT_NAME: Record<FontWeight, string> = {
  regular: "Geist",
  medium: "Geist-Medium",
  semibold: "Geist-SemiBold",
  bold: "Geist-Bold",
  mono: "Geist-Mono",
};

export function fontFor(value: string, weight: FontWeight = "regular"): string {
  return HAS_CJK.test(value) ? "Noto-SC" : FONT_NAME[weight];
}

/** Palette aligned with docs/contributing/design.md: slate surfaces, white canvas,
 * brand indigo accent, and semantic emerald/blue/amber tokens. */
export const pdfPalette = {
  ink: "#0f172a",
  body: "#334155",
  muted: "#64748b",
  subtle: "#94a3b8",
  rule: "#e2e8f0",
  ruleSoft: "#f1f5f9",
  wash: "#f8fafc",
  headerFill: "#f1f5f9",
  accent: "#4f46e5",
  accentInk: "#3730a3",
  accentWash: "#eef2ff",
  emerald: "#10b981",
  emeraldBorder: "#86efac",
  emeraldInk: "#065f46",
  emeraldWash: "#f0fdf4",
  emeraldChip: "#18342C",
  blue: "#2563eb",
  blueBorder: "#93c5fd",
  blueInk: "#1e40af",
  blueWash: "#eff6ff",
  blueChip: "#172F49",
  amber: "#f59e0b",
  amberInk: "#92400e",
  amberWash: "#fffbeb",
  white: "#ffffff",
} as const;

export type PdfFontBuffers = Readonly<{
  noto: Buffer;
  geist: Buffer;
  geistMedium: Buffer;
  geistSemiBold: Buffer;
  geistBold: Buffer;
  geistMono: Buffer;
}>;

let cachedFontBuffers: Promise<PdfFontBuffers> | null = null;

/**
 * Load and cache the 6 bundled PDF fonts once per process. Every path uses a
 * static `process.cwd()` literal matching `next.config.js` `outputFileTracingIncludes`.
 */
export function loadPdfFontBuffers(): Promise<PdfFontBuffers> {
  if (cachedFontBuffers) return cachedFontBuffers;
  const root = process.cwd();
  const pending = Promise.all([
    readFile(path.join(root, "public/fonts/help/noto-sans-sc.otf")),
    readFile(
      path.join(
        root,
        "node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf",
      ),
    ),
    readFile(
      path.join(
        root,
        "node_modules/geist/dist/fonts/geist-sans/Geist-Medium.ttf",
      ),
    ),
    readFile(
      path.join(
        root,
        "node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf",
      ),
    ),
    readFile(
      path.join(
        root,
        "node_modules/geist/dist/fonts/geist-sans/Geist-Bold.ttf",
      ),
    ),
    readFile(
      path.join(
        root,
        "node_modules/geist/dist/fonts/geist-mono/GeistMono-Regular.ttf",
      ),
    ),
  ]).then(
    ([noto, geist, geistMedium, geistSemiBold, geistBold, geistMono]) =>
      Object.freeze({
        noto,
        geist,
        geistMedium,
        geistSemiBold,
        geistBold,
        geistMono,
      }),
  );
  // Do not retain a rejected promise if a font file was temporarily unavailable.
  cachedFontBuffers = pending.catch((error: unknown) => {
    cachedFontBuffers = null;
    throw error;
  });
  return cachedFontBuffers;
}

export type PdfScreenshotProfile = Readonly<{
  inlineMinFontSize: number;
  leaderBackingMin: number;
  leaderBackingScale: number;
  leaderOutlineMin: number;
  leaderOutlineScale: number;
  targetRadiusMin: number;
  targetRadiusScale: number;
  targetBackingStroke: boolean;
  targetBackingMin: number;
  targetBackingScale: number;
  targetOutlineMin: number;
  targetOutlineScale: number;
  labelRadiusMin: number;
  labelRadiusScale: number;
  labelStrokeMin: number;
  labelStrokeScale: number;
  labelBadgeFontScale: number;
  badgeMinRadius: number;
  badgeMinFontSize: number;
  badgeStrokeMin: number;
  badgeStrokeScale: number;
}>;

export type PdfAccentStripProfile = Readonly<{
  barWidth: number;
  padLeft: number;
  padRight: number;
  padY: number;
  titleFontSize: number;
  titleGap: number;
  lineGap: number;
  measureLineAfter: number;
  drawLineAfter: number;
  defaultFontSize: number;
  afterGap: number;
  pageBreakMargin: number;
  minTopOffset: number;
}>;

export type PdfFooterProfile = Readonly<{
  ruleOffset: number;
  textOffset: number;
  fontSize: number;
  leftWidthRatio: number;
  pageCountError: string;
}>;

export type PdfLayoutProfile = Readonly<{
  margin: number;
  accentStrip: PdfAccentStripProfile;
  screenshot: PdfScreenshotProfile;
  footer: PdfFooterProfile;
}>;

export const GENERAL_PDF_LAYOUT: PdfLayoutProfile = Object.freeze({
  margin: 50,
  accentStrip: Object.freeze({
    barWidth: 2.5,
    padLeft: 12,
    padRight: 12,
    padY: 9,
    titleFontSize: 10,
    titleGap: 4,
    lineGap: 3,
    measureLineAfter: 3.5,
    drawLineAfter: 3,
    defaultFontSize: 9.5,
    afterGap: 12,
    pageBreakMargin: 0,
    minTopOffset: 0,
  }),
  screenshot: Object.freeze({
    inlineMinFontSize: 8,
    leaderBackingMin: 2,
    leaderBackingScale: 4.5,
    leaderOutlineMin: 0.9,
    leaderOutlineScale: 1.75,
    targetRadiusMin: 2,
    targetRadiusScale: 7,
    targetBackingStroke: true,
    targetBackingMin: 2,
    targetBackingScale: 4.5,
    targetOutlineMin: 1.2,
    targetOutlineScale: 2.5,
    labelRadiusMin: 3,
    labelRadiusScale: 10,
    labelStrokeMin: 1,
    labelStrokeScale: 2,
    labelBadgeFontScale: 0.92,
    badgeMinRadius: 6.5,
    badgeMinFontSize: 7,
    badgeStrokeMin: 1.1,
    badgeStrokeScale: 2.25,
  }),
  footer: Object.freeze({
    ruleOffset: 40,
    textOffset: 32,
    fontSize: 7.5,
    leftWidthRatio: 0.65,
    pageCountError: "Handbook footer changed the page count",
  }),
});

export const ACCOUNT_SETUP_PDF_LAYOUT: PdfLayoutProfile = Object.freeze({
  margin: 46,
  accentStrip: Object.freeze({
    barWidth: 2.5,
    padLeft: 11,
    padRight: 11,
    padY: 8,
    titleFontSize: 9.5,
    titleGap: 3.5,
    lineGap: 2.5,
    measureLineAfter: 3,
    drawLineAfter: 2.5,
    defaultFontSize: 9,
    afterGap: 10,
    pageBreakMargin: 8,
    minTopOffset: 4,
  }),
  screenshot: Object.freeze({
    inlineMinFontSize: 7.5,
    leaderBackingMin: 1.8,
    leaderBackingScale: 4,
    leaderOutlineMin: 0.8,
    leaderOutlineScale: 1.5,
    targetRadiusMin: 2,
    targetRadiusScale: 6,
    targetBackingStroke: false,
    targetBackingMin: 0,
    targetBackingScale: 0,
    targetOutlineMin: 1.1,
    targetOutlineScale: 2.2,
    labelRadiusMin: 2.5,
    labelRadiusScale: 9,
    labelStrokeMin: 0.9,
    labelStrokeScale: 1.8,
    labelBadgeFontScale: 0.9,
    badgeMinRadius: 6,
    badgeMinFontSize: 6.8,
    badgeStrokeMin: 1,
    badgeStrokeScale: 2,
  }),
  footer: Object.freeze({
    ruleOffset: 36,
    textOffset: 28,
    fontSize: 7.4,
    leftWidthRatio: 0.62,
    pageCountError: "Account setup handbook footer changed the page count",
  }),
});

export type PdfDocumentContext = {
  doc: PDFKit.PDFDocument;
  layout: PdfLayoutProfile;
  margin: number;
  width: number;
  measureOnly: boolean;
  remainingHeight: () => number;
  pageHeight: () => number;
  ensureSpace: (needed: number, minTopOffset?: number) => void;
};

export type HelpPdfFooterOptions = {
  leftFooter: string;
  downloadedStamp: string;
  revisionShort: string;
};

export type HelpPdfDocumentOptions = {
  layout: PdfLayoutProfile;
  title: string;
  subject: string;
  createdAt: Date;
  footer: HelpPdfFooterOptions;
  expectedTotalPages?: number | null;
  measureOnly?: boolean;
};

type PdfKitInternalState = {
  _font?: unknown;
  _fontSize?: number;
  _fillColor?: [PDFKit.Mixins.ColorValue, number | undefined];
  _textOptions?: Record<string, unknown>;
};

/**
 * Create a streaming PDFKit A4 document with the 6 bundled fonts registered,
 * pipe it to `destination`, paint footers inline via `pageAdded` without
 * `bufferPages: true`, run `render`, finalize the stream, and return the
 * emitted page count. Tears down cleanly on error.
 */
export async function withHelpPdfDocument(
  destination: NodeJS.WritableStream,
  fonts: PdfFontBuffers,
  options: HelpPdfDocumentOptions,
  render: (ctx: PdfDocumentContext) => Promise<void>,
): Promise<number> {
  const expectedTotalPages = options.expectedTotalPages ?? null;
  const measureOnly = options.measureOnly === true;

  // Pass `font: ""` to skip PDFKit's built-in Helvetica AFM lookup, then select
  // our cached Noto-SC Buffer immediately after registering all 6 bundled fonts.
  // Use `autoFirstPage: false` and attach `pageAdded` before page 1 so footers
  // paint inline without retaining every page in memory (`bufferPages: true`).
  const doc = new PDFDocument({
    size: "A4",
    margin: options.layout.margin,
    autoFirstPage: false,
    font: "",
    info: {
      Title: options.title,
      Author: "SHBS Peer Tutoring",
      Subject: options.subject,
      CreationDate: options.createdAt,
    },
  });
  doc.registerFont("Noto-SC", fonts.noto);
  doc.registerFont("Geist", fonts.geist);
  doc.registerFont("Geist-Medium", fonts.geistMedium);
  doc.registerFont("Geist-SemiBold", fonts.geistSemiBold);
  doc.registerFont("Geist-Bold", fonts.geistBold);
  doc.registerFont("Geist-Mono", fonts.geistMono);
  doc.font("Noto-SC");

  const complete = new Promise<void>((resolve, reject) => {
    destination.once("finish", () => resolve());
    destination.once("error", reject);
    doc.once("error", reject);
  });
  void complete.catch(() => undefined);
  doc.pipe(destination);

  try {
    const margin = options.layout.margin;
    const footer = options.layout.footer;
    let emittedPages = 0;
    let drawingFooter = false;

    const drawHairlineForWidth = (
      y: number,
      lineWidthPts: number,
      color: string = pdfPalette.rule,
    ) => {
      doc.save();
      doc
        .moveTo(margin, y)
        .lineTo(margin + lineWidthPts, y)
        .lineWidth(0.5)
        .stroke(color);
      doc.restore();
    };

    doc.on("pageAdded", () => {
      if (drawingFooter) {
        throw new Error(footer.pageCountError);
      }
      emittedPages += 1;
      if (expectedTotalPages === null) return;

      drawingFooter = true;
      const internal = doc as unknown as PdfKitInternalState;
      const savedX = doc.x;
      const savedY = doc.y;
      const savedBottomMargin = doc.page.margins.bottom;
      const savedFont = internal._font;
      const savedFontSize = internal._fontSize;
      const savedFillColor = internal._fillColor
        ? ([...internal._fillColor] as [
            PDFKit.Mixins.ColorValue,
            number | undefined,
          ])
        : undefined;
      const savedTextOptions = internal._textOptions;
      const pageWidth = doc.page.width - margin * 2;
      try {
        doc.save();
        doc.page.margins.bottom = 0;
        const footerRuleY = doc.page.height - footer.ruleOffset;
        if (emittedPages > 1) {
          drawHairlineForWidth(footerRuleY, pageWidth, pdfPalette.rule);
          doc
            .font(fontFor(options.footer.leftFooter, "regular"))
            .fontSize(footer.fontSize)
            .fillColor(pdfPalette.muted)
            .text(
              options.footer.leftFooter,
              margin,
              doc.page.height - footer.textOffset,
              {
                width: pageWidth * footer.leftWidthRatio,
                lineBreak: false,
                align: "left",
              },
            );
        }
        const rightFooter = `${options.footer.downloadedStamp} · ${options.footer.revisionShort} · ${String(emittedPages).padStart(2, "0")} / ${String(expectedTotalPages).padStart(2, "0")}`;
        doc
          .font("Geist-Mono")
          .fontSize(footer.fontSize)
          .fillColor(pdfPalette.muted)
          .text(rightFooter, margin, doc.page.height - footer.textOffset, {
            width: pageWidth,
            lineBreak: false,
            align: "right",
          });
        doc.restore();
      } finally {
        doc.page.margins.bottom = savedBottomMargin;
        internal._font = savedFont;
        if (savedFontSize !== undefined) internal._fontSize = savedFontSize;
        internal._fillColor = savedFillColor;
        internal._textOptions = savedTextOptions;
        doc.x = savedX;
        doc.y = savedY;
        drawingFooter = false;
      }
    });

    doc.addPage();
    const width = doc.page.width - margin * 2;
    const remainingHeight = () => doc.page.maxY() - doc.y;
    const pageHeight = () => doc.page.maxY() - doc.page.margins.top;
    const ensureSpace = (needed: number, minTopOffset = 4) => {
      if (
        needed <= pageHeight() &&
        needed > remainingHeight() &&
        (minTopOffset <= 0 || doc.y > doc.page.margins.top + minTopOffset)
      ) {
        doc.addPage();
        doc.x = margin;
      }
    };

    await render({
      doc,
      layout: options.layout,
      margin,
      width,
      measureOnly,
      remainingHeight,
      pageHeight,
      ensureSpace,
    });
    doc.end();
    await complete;
    return emittedPages;
  } catch (error) {
    doc.unpipe(destination);
    doc.destroy();
    throw error;
  }
}

export function drawHairline(
  ctx: PdfDocumentContext,
  y: number,
  color: string = pdfPalette.rule,
): void {
  const { doc, margin, width } = ctx;
  doc.save();
  doc
    .moveTo(margin, y)
    .lineTo(margin + width, y)
    .lineWidth(0.5)
    .stroke(color);
  doc.restore();
}

export type AccentStripOptions = {
  title?: string;
  lines: string[];
  accent: string;
  wash?: string;
  titleColor: string;
  bodyColor?: string;
  fontSize?: number;
};

/** Clean Swiss left-bar callout strip following the active document layout profile. */
export function drawAccentStrip(
  ctx: PdfDocumentContext,
  options: AccentStripOptions,
): void {
  const { doc, margin, width, remainingHeight, pageHeight } = ctx;
  const strip = ctx.layout.accentStrip;
  const {
    title,
    lines,
    accent,
    wash,
    titleColor,
    bodyColor = pdfPalette.body,
    fontSize = strip.defaultFontSize,
  } = options;
  const innerX = margin + strip.padLeft;
  const innerWidth = width - strip.padLeft - strip.padRight;
  const lineOpts = { width: innerWidth, lineGap: strip.lineGap };

  let contentH = 0;
  if (title) {
    doc.font(fontFor(title, "semibold")).fontSize(strip.titleFontSize);
    contentH += doc.heightOfString(title, lineOpts) + strip.titleGap;
  }
  for (const line of lines) {
    doc.font(fontFor(line, "regular")).fontSize(fontSize);
    contentH += doc.heightOfString(line, lineOpts) + strip.measureLineAfter;
  }
  const boxH =
    contentH + strip.padY * 2 - (lines.length > 0 ? strip.measureLineAfter : 0);
  const needed = boxH + strip.pageBreakMargin;
  if (
    needed <= pageHeight() &&
    needed > remainingHeight() &&
    (strip.minTopOffset <= 0 || doc.y > doc.page.margins.top + strip.minTopOffset)
  ) {
    doc.addPage();
    doc.x = margin;
  }
  const boxY = doc.y;
  if (boxH <= remainingHeight()) {
    doc.save();
    if (wash) {
      doc.rect(margin, boxY, width, boxH).fill(wash);
    }
    doc.rect(margin, boxY, strip.barWidth, boxH).fill(accent);
    doc.restore();
  }
  doc.y = boxY + strip.padY;
  if (title) {
    doc
      .font(fontFor(title, "semibold"))
      .fontSize(strip.titleFontSize)
      .fillColor(titleColor)
      .text(title, innerX, doc.y, lineOpts);
    doc.y += strip.titleGap;
  }
  for (const line of lines) {
    doc
      .font(fontFor(line, "regular"))
      .fontSize(fontSize)
      .fillColor(bodyColor)
      .text(line, innerX, doc.y, lineOpts);
    doc.y += strip.drawLineAfter;
  }
  doc.x = margin;
  doc.y =
    Math.max(
      doc.y + strip.padY - (lines.length > 0 ? strip.drawLineAfter : 0),
      boxY + boxH,
    ) + strip.afterGap;
}

export type HelpCalloutLayout = ReturnType<typeof layoutHelpCallouts>;

/** Choose inline vs badge-only callouts based on the profile's readable font floor. */
export function resolveScreenshotAnnotations(
  step: Pick<HelpStep, "title" | "body" | "callouts">,
  screenshot: HelpScreenshot,
  locale: HelpLocale,
  scale: number,
  profile: PdfScreenshotProfile,
): HelpCalloutLayout {
  const inline = layoutHelpCallouts(step, screenshot, locale);
  return inline.some(
    (annotation) =>
      annotation.showLabel && annotation.fontSize * scale < profile.inlineMinFontSize,
  )
    ? layoutHelpCallouts(step, screenshot, locale, false)
    : inline;
}

/**
 * Draw a clipped rounded screenshot frame plus vector leaders, target highlights,
 * optional inline callout pills, and numbered target badges.
 */
export function drawAnnotatedScreenshot(
  ctx: PdfDocumentContext,
  params: {
    imageBytes: Buffer;
    imageX: number;
    imageY: number;
    imageWidth: number;
    imageHeight: number;
    scale: number;
    annotations: HelpCalloutLayout;
  },
): void {
  const { doc, margin, width } = ctx;
  const profile = ctx.layout.screenshot;
  const {
    imageBytes,
    imageX,
    imageY,
    imageWidth,
    imageHeight,
    scale,
    annotations,
  } = params;

  // Crisp rounded frame around screenshot
  doc.save();
  doc.roundedRect(imageX, imageY, imageWidth, imageHeight, 4).clip();
  doc.image(imageBytes, margin, imageY, {
    fit: [width, imageHeight],
    align: "center",
  });
  doc.restore();
  doc.save();
  doc
    .roundedRect(imageX, imageY, imageWidth, imageHeight, 4)
    .lineWidth(0.5)
    .stroke(pdfPalette.rule);
  doc.restore();

  const x = (value: number) => imageX + value * scale;
  const y = (value: number) => imageY + value * scale;

  // Leaders paint below all labels, and target numbers paint above them.
  for (const annotation of annotations) {
    if (!annotation.leader) continue;
    doc.save();
    doc
      .moveTo(x(annotation.leader.from.x), y(annotation.leader.from.y))
      .lineTo(x(annotation.leader.to.x), y(annotation.leader.to.y))
      .lineCap("round")
      .lineWidth(Math.max(profile.leaderBackingMin, profile.leaderBackingScale * scale))
      .stroke(annotationColors.backing);
    doc
      .moveTo(x(annotation.leader.from.x), y(annotation.leader.from.y))
      .lineTo(x(annotation.leader.to.x), y(annotation.leader.to.y))
      .lineCap("round")
      .lineWidth(Math.max(profile.leaderOutlineMin, profile.leaderOutlineScale * scale))
      .stroke(annotationColors.outline);
    doc.restore();
  }

  for (const annotation of annotations) {
    const targetRadius = Math.max(
      profile.targetRadiusMin,
      profile.targetRadiusScale * scale,
    );
    doc.save();
    doc
      .roundedRect(
        x(annotation.target.x),
        y(annotation.target.y),
        annotation.target.width * scale,
        annotation.target.height * scale,
        targetRadius,
      )
      .fillOpacity(0.07)
      .fill(annotationColors.outline);
    doc.restore();
    doc.save();
    if (profile.targetBackingStroke) {
      doc
        .roundedRect(
          x(annotation.target.x),
          y(annotation.target.y),
          annotation.target.width * scale,
          annotation.target.height * scale,
          targetRadius,
        )
        .lineWidth(
          Math.max(profile.targetBackingMin, profile.targetBackingScale * scale),
        )
        .stroke(annotationColors.backing);
    }
    doc
      .roundedRect(
        x(annotation.target.x),
        y(annotation.target.y),
        annotation.target.width * scale,
        annotation.target.height * scale,
        targetRadius,
      )
      .lineWidth(
        Math.max(profile.targetOutlineMin, profile.targetOutlineScale * scale),
      )
      .stroke(annotationColors.outline);
    if (annotation.showLabel) {
      doc
        .roundedRect(
          x(annotation.label.x),
          y(annotation.label.y),
          annotation.label.width * scale,
          annotation.label.height * scale,
          Math.max(profile.labelRadiusMin, profile.labelRadiusScale * scale),
        )
        .lineWidth(
          Math.max(profile.labelStrokeMin, profile.labelStrokeScale * scale),
        )
        .fillAndStroke(annotationColors.ink, annotationColors.backing);
      const badgeX =
        annotation.label.x + annotation.padding + annotation.badgeSize / 2;
      const badgeY = annotation.label.y + annotation.label.height / 2;
      doc
        .circle(x(badgeX), y(badgeY), (annotation.badgeSize / 2) * scale)
        .fill(annotationColors.accent);
      doc
        .font("Geist-SemiBold")
        .fontSize(annotation.fontSize * profile.labelBadgeFontScale * scale)
        .fillColor(annotationColors.text)
        .text(
          String(annotation.number),
          x(badgeX - annotation.badgeSize / 2),
          y(badgeY - annotation.fontSize * 0.54),
          {
            width: annotation.badgeSize * scale,
            align: "center",
            lineBreak: false,
          },
        );
      for (const [lineIndex, line] of annotation.lines.entries()) {
        doc
          .font(fontFor(line, "medium"))
          .fontSize(annotation.fontSize * scale)
          .fillColor(annotationColors.text)
          .text(
            line,
            x(
              annotation.label.x +
                annotation.padding * 2 +
                annotation.badgeSize,
            ),
            y(
              annotation.label.y +
                annotation.padding +
                lineIndex * annotation.lineHeight -
                annotation.fontSize * 0.14,
            ),
            { lineBreak: false },
          );
      }
    }
    doc.restore();
  }

  for (const annotation of annotations) {
    const badgeRadius = Math.max(
      profile.badgeMinRadius,
      annotation.targetBadge.radius * scale,
    );
    const badgeFontSize = Math.max(
      profile.badgeMinFontSize,
      annotation.fontSize * 0.85 * scale,
    );
    const cx = Math.max(
      imageX + badgeRadius,
      Math.min(x(annotation.targetBadge.x), imageX + imageWidth - badgeRadius),
    );
    const cy = Math.max(
      imageY + badgeRadius,
      Math.min(y(annotation.targetBadge.y), imageY + imageHeight - badgeRadius),
    );
    doc.save();
    doc
      .circle(cx, cy, badgeRadius)
      .lineWidth(
        Math.max(profile.badgeStrokeMin, profile.badgeStrokeScale * scale),
      )
      .fillAndStroke(annotationColors.accent, annotationColors.backing);
    doc
      .font("Geist-SemiBold")
      .fontSize(badgeFontSize)
      .fillColor(annotationColors.text)
      .text(
        String(annotation.number),
        cx - badgeRadius,
        cy - badgeFontSize * 0.58,
        {
          width: badgeRadius * 2,
          align: "center",
          lineBreak: false,
        },
      );
    doc.restore();
  }
}

