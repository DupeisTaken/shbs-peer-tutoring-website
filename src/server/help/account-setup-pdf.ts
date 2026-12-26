import "server-only";
import PDFDocument from "pdfkit";
import { helpArticles } from "~/lib/help/catalogue";
import {
  ALLOWED_ONBOARDING_FIGURES,
  accountSetupGuideContent,
  accountSetupHandbookTitle,
  type CodeTypeComparison,
  type ConventionBlock,
  type GuideSubBlock,
  type RoleWalkthroughCard,
  type TutorControlCard,
} from "~/lib/help/account-setup-content";
import {
  getHelpScreenshot,
  getLocalizedReleaseRef,
  getScreenshotSource,
  helpCaptureInfo,
} from "~/lib/help/screenshots";
import type { HelpLocale, HelpText } from "~/lib/help/types";
import {
  annotationColors,
  layoutHelpCallouts,
} from "~/app/help/screenshot-annotations";
import { readScreenshot } from "./assets";

export type AccountSetupPdfFontBuffers = {
  noto: Buffer;
  geist: Buffer;
  geistMedium: Buffer;
  geistSemiBold: Buffer;
  geistBold: Buffer;
  geistMono: Buffer;
};

type FontWeight = "regular" | "medium" | "semibold" | "bold" | "mono";

const HAS_CJK =
  /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3000-\u303F]/u;

const FONT_NAME: Record<FontWeight, string> = {
  regular: "Geist",
  medium: "Geist-Medium",
  semibold: "Geist-SemiBold",
  bold: "Geist-Bold",
  mono: "Geist-Mono",
};

const palette = {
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

type TableColumn = {
  key: string;
  header: string;
  width: number;
  mono?: boolean;
  bold?: boolean;
};

function findStepForScreenshot(id: string) {
  for (const article of helpArticles) {
    for (const step of article.steps) {
      if (step.screenshot === id) return step;
    }
  }
  return undefined;
}

type PdfKitInternalState = {
  _font?: unknown;
  _fontSize?: number;
  _fillColor?: [PDFKit.Mixins.ColorValue, number | undefined];
  _textOptions?: Record<string, unknown>;
};

export function accountSetupCaptureFingerprint(locale: HelpLocale): string {
  const parts = [
    accountSetupHandbookTitle[locale],
    helpCaptureInfo.sourceRevision,
    helpCaptureInfo.capturedAt,
  ];
  for (const figureId of [...ALLOWED_ONBOARDING_FIGURES].sort()) {
    const screenshot = getHelpScreenshot(figureId, locale);
    if (!screenshot) {
      parts.push(`${figureId}:missing`);
      continue;
    }
    const calloutDigest = (screenshot.callouts ?? [])
      .map((c) => `${c.label[locale]}`)
      .join(",");
    parts.push(
      `${figureId}:${screenshot.sha256}:${screenshot.viewport.width}x${screenshot.viewport.height}:${screenshot.captureMode ?? ""}:${calloutDigest}`,
    );
  }
  return parts.join("|");
}

/**
 * Render the bilingual Account Setup & Program Conventions Guide directly into
 * `destination` using the shared cached Geist + Noto Sans SC font buffers.
 * Streams page-by-page without `bufferPages: true`, drawing footers in
 * `pageAdded` using the caller-provided deterministic `expectedTotalPages`.
 */
export async function writeAccountSetupPdfToStream(
  destination: NodeJS.WritableStream,
  fonts: AccountSetupPdfFontBuffers,
  locale: HelpLocale,
  downloadedAt: Date,
  downloadedStamp: string,
  options?: {
    expectedTotalPages?: number | null;
    measureOnly?: boolean;
  },
): Promise<number> {
  const expectedTotalPages = options?.expectedTotalPages ?? null;
  const measureOnly = options?.measureOnly === true;
  const guide = accountSetupGuideContent;
  const pick = (value: HelpText) => value[locale];
  const text = (en: string, zh: string) => (locale === "zh" ? zh : en);
  const fontFor = (value: string, weight: FontWeight = "regular") =>
    HAS_CJK.test(value) ? "Noto-SC" : FONT_NAME[weight];

  const doc = new PDFDocument({
    size: "A4",
    margin: 46,
    autoFirstPage: false,
    font: "",
    info: {
      Title: `SHBS — ${accountSetupHandbookTitle[locale]}`,
      Author: "SHBS Peer Tutoring",
      Subject: "Account Setup & Program Conventions Guide",
      CreationDate: downloadedAt,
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
    const margin = 46;
    const sources = new Map<string, ReturnType<typeof getScreenshotSource>>();
    let emittedPages = 0;
    let drawingFooter = false;

    const drawHairlineForWidth = (
      y: number,
      lineWidthPts: number,
      color: string = palette.rule,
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
        throw new Error("Account setup handbook footer changed the page count");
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
        const footerRuleY = doc.page.height - 36;
        if (emittedPages > 1) {
          drawHairlineForWidth(footerRuleY, pageWidth, palette.rule);
          const leftFooter = `SHBS Peer Tutoring · ${accountSetupHandbookTitle[locale]}`;
          doc
            .font(fontFor(leftFooter, "regular"))
            .fontSize(7.4)
            .fillColor(palette.muted)
            .text(leftFooter, margin, doc.page.height - 28, {
              width: pageWidth * 0.62,
              lineBreak: false,
              align: "left",
            });
        }
        const rightFooter = `${downloadedStamp} · ${helpCaptureInfo.sourceRevision.slice(0, 8)} · ${String(emittedPages).padStart(2, "0")} / ${String(expectedTotalPages).padStart(2, "0")}`;
        doc
          .font("Geist-Mono")
          .fontSize(7.4)
          .fillColor(palette.muted)
          .text(rightFooter, margin, doc.page.height - 28, {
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

    const ensureSpace = (needed: number) => {
      if (
        needed <= pageHeight() &&
        needed > remainingHeight() &&
        doc.y > doc.page.margins.top + 4
      ) {
        doc.addPage();
        doc.x = margin;
      }
    };

    const drawHairline = (y: number, color: string = palette.rule) => {
      drawHairlineForWidth(y, width, color);
    };

    const drawSectionHeader = (
      id: string,
      kicker: string,
      title: string,
      intro: string,
      startOnNewPage: boolean,
    ) => {
      if (startOnNewPage) {
        doc.addPage();
      } else {
        ensureSpace(120);
      }
      doc.x = margin;
      doc.addNamedDestination(id);
      doc.outline.addItem(title);

      doc.save();
      doc.rect(0, 0, doc.page.width, 2.5).fill(palette.accent);
      doc.restore();

      doc
        .font(fontFor(kicker, "semibold"))
        .fontSize(8)
        .fillColor(palette.accent)
        .text(kicker, margin, doc.y, {
          width,
          characterSpacing: locale === "en" ? 0.7 : 0,
        });

      doc
        .font(fontFor(title, "bold"))
        .fontSize(18.5)
        .fillColor(palette.ink)
        .text(title, margin, doc.y + 3, { width, lineGap: 2 });

      doc
        .font(fontFor(intro, "regular"))
        .fontSize(9.5)
        .fillColor(palette.muted)
        .text(intro, margin, doc.y + 4, { width, lineGap: 3 });

      const ruleY = doc.y + 8;
      drawHairline(ruleY, palette.rule);
      doc.x = margin;
      doc.y = ruleY + 12;
    };

    const drawSubheading = (value: string) => {
      ensureSpace(64);
      const headingY = doc.y;
      doc.save();
      doc.rect(margin, headingY + 2, 2.5, 12).fill(palette.accent);
      doc.restore();
      doc
        .font(fontFor(value, "semibold"))
        .fontSize(11.5)
        .fillColor(palette.ink)
        .text(value, margin + 9, headingY, { width: width - 9, lineGap: 2 });
      doc.x = margin;
      doc.y += 5;
    };

    const drawParagraph = (
      value: string,
      size = 9.3,
      color: string = palette.body,
      weight: FontWeight = "regular",
    ) => {
      const opts = { width, lineGap: 2.8 };
      doc.font(fontFor(value, weight)).fontSize(size);
      const h = doc.heightOfString(value, opts);
      ensureSpace(Math.min(h + 6, 48));
      doc
        .font(fontFor(value, weight))
        .fontSize(size)
        .fillColor(color)
        .text(value, margin, doc.y, opts);
      doc.x = margin;
      doc.y += 5;
    };

    const drawBullet = (value: string, indent = 0, size = 9.1) => {
      const bulletX = margin + indent;
      const textX = bulletX + 10;
      const textW = width - indent - 10;
      const opts = { width: textW, lineGap: 2.5 };
      doc.font(fontFor(value, "regular")).fontSize(size);
      const h = doc.heightOfString(value, opts);
      ensureSpace(Math.min(h + 4, 52));
      const rowY = doc.y;
      doc
        .font("Geist-Bold")
        .fontSize(size)
        .fillColor(palette.accent)
        .text("•", bulletX, rowY, { width: 8, lineBreak: false });
      doc
        .font(fontFor(value, "regular"))
        .fontSize(size)
        .fillColor(palette.body)
        .text(value, textX, rowY, opts);
      doc.x = margin;
      doc.y += 3.5;
    };

    const drawAccentStrip = ({
      title,
      lines,
      accent,
      wash,
      titleColor,
      bodyColor = palette.body,
      fontSize = 9,
    }: {
      title?: string;
      lines: string[];
      accent: string;
      wash?: string;
      titleColor: string;
      bodyColor?: string;
      fontSize?: number;
    }) => {
      const barWidth = 2.5;
      const padLeft = 11;
      const padRight = 11;
      const padY = 8;
      const innerX = margin + padLeft;
      const innerW = width - padLeft - padRight;
      const lineOpts = { width: innerW, lineGap: 2.5 };

      let contentH = 0;
      if (title) {
        doc.font(fontFor(title, "semibold")).fontSize(9.5);
        contentH += doc.heightOfString(title, lineOpts) + 3.5;
      }
      for (const line of lines) {
        doc.font(fontFor(line, "regular")).fontSize(fontSize);
        contentH += doc.heightOfString(line, lineOpts) + 3;
      }
      const boxH = contentH + padY * 2 - 3;
      ensureSpace(boxH + 8);
      const boxY = doc.y;

      if (boxH <= remainingHeight()) {
        doc.save();
        if (wash) {
          doc.rect(margin, boxY, width, boxH).fill(wash);
        }
        doc.rect(margin, boxY, barWidth, boxH).fill(accent);
        doc.restore();
      }
      doc.y = boxY + padY;
      if (title) {
        doc
          .font(fontFor(title, "semibold"))
          .fontSize(9.5)
          .fillColor(titleColor)
          .text(title, innerX, doc.y, lineOpts);
        doc.y += 3.5;
      }
      for (const line of lines) {
        doc
          .font(fontFor(line, "regular"))
          .fontSize(fontSize)
          .fillColor(bodyColor)
          .text(line, innerX, doc.y, lineOpts);
        doc.y += 2.5;
      }
      doc.x = margin;
      doc.y = Math.max(doc.y + padY - 2.5, boxY + boxH) + 10;
    };

    const drawTable = (
      columns: TableColumn[],
      rows: Record<string, string>[],
      fontSize = 8.1,
    ) => {
      const padX = 6;
      const padY = 5.5;
      const headerFontSize = 7.8;

      const measureRow = (
        cells: { text: string; width: number; weight: FontWeight; size: number }[],
      ) => {
        let maxH = 0;
        for (const cell of cells) {
          doc.font(fontFor(cell.text, cell.weight)).fontSize(cell.size);
          const h = doc.heightOfString(cell.text, {
            width: cell.width - padX * 2,
            lineGap: 2,
          });
          if (h > maxH) maxH = h;
        }
        return maxH + padY * 2;
      };

      const headerCells: {
        text: string;
        width: number;
        weight: FontWeight;
        size: number;
      }[] = columns.map((col) => ({
        text: col.header,
        width: col.width,
        weight: "semibold",
        size: headerFontSize,
      }));
      const headerH = measureRow(headerCells);

      const drawHeaderRow = () => {
        const rowY = doc.y;
        doc.save();
        doc.rect(margin, rowY, width, headerH).fill(palette.headerFill);
        doc.restore();
        let colX = margin;
        for (const col of columns) {
          doc
            .font(fontFor(col.header, "semibold"))
            .fontSize(headerFontSize)
            .fillColor(palette.ink)
            .text(col.header, colX + padX, rowY + padY, {
              width: col.width - padX * 2,
              lineGap: 2,
            });
          colX += col.width;
        }
        drawHairline(rowY, palette.rule);
        drawHairline(rowY + headerH, palette.rule);
        doc.x = margin;
        doc.y = rowY + headerH;
      };

      // Keep table header together with at least the first data row.
      const firstRowH = rows[0]
        ? measureRow(
            columns.map((col) => ({
              text: rows[0]![col.key] ?? "",
              width: col.width,
              weight: col.mono ? "mono" : col.bold ? "semibold" : "regular",
              size: col.mono ? fontSize - 0.4 : fontSize,
            })),
          )
        : 0;
      ensureSpace(headerH + firstRowH + 8);
      drawHeaderRow();

      for (const [rowIdx, row] of rows.entries()) {
        const cells: {
          text: string;
          width: number;
          weight: FontWeight;
          size: number;
          color: string;
        }[] = columns.map((col) => ({
          text: row[col.key] ?? "",
          width: col.width,
          weight: col.mono ? "mono" : col.bold ? "semibold" : "regular",
          size: col.mono ? fontSize - 0.4 : fontSize,
          color: col.bold
            ? palette.ink
            : col.mono
              ? palette.accentInk
              : palette.body,
        }));
        const rowH = measureRow(cells);
        if (rowH > remainingHeight() && doc.y > doc.page.margins.top + 4) {
          doc.addPage();
          doc.x = margin;
          drawHeaderRow();
        }
        const rowY = doc.y;
        if (rowIdx % 2 === 1) {
          doc.save();
          doc.rect(margin, rowY, width, rowH).fill(palette.wash);
          doc.restore();
        }
        let colX = margin;
        for (const cell of cells) {
          doc
            .font(fontFor(cell.text, cell.weight))
            .fontSize(cell.size)
            .fillColor(cell.color)
            .text(cell.text, colX + padX, rowY + padY, {
              width: cell.width - padX * 2,
              lineGap: 2,
            });
          colX += cell.width;
        }
        drawHairline(rowY + rowH, palette.rule);
        doc.x = margin;
        doc.y = rowY + rowH;
      }
      doc.y += 10;
    };

    const drawCodeComparisonCards = (
      green: CodeTypeComparison,
      blue: CodeTypeComparison,
      labels: {
        format: HelpText;
        limits: HelpText;
        usedFor: HelpText;
        browser: HelpText;
      },
    ) => {
      const gap = 12;
      const colW = (width - gap) / 2;
      const padX = 11;
      const padY = 10;
      const innerW = colW - padX * 2;
      const chipH = 26;

      const measureCard = (card: CodeTypeComparison) => {
        let h = padY + 3; // top accent bar + top padding
        doc.font(fontFor(pick(card.badge), "semibold")).fontSize(7.2);
        h += doc.heightOfString(pick(card.badge), { width: innerW }) + 3;
        doc.font(fontFor(pick(card.title), "bold")).fontSize(11);
        h += doc.heightOfString(pick(card.title), { width: innerW }) + 7;
        h += chipH + 8;
        const fields = [
          [pick(labels.format), pick(card.format)],
          [pick(labels.limits), pick(card.ttlAndLimits)],
          [pick(labels.usedFor), pick(card.usedFor)],
          [pick(labels.browser), pick(card.browserNote)],
        ] as const;
        for (const [lbl, val] of fields) {
          doc.font(fontFor(lbl, "semibold")).fontSize(7.8);
          h += doc.heightOfString(lbl, { width: innerW }) + 1.5;
          doc.font(fontFor(val, "regular")).fontSize(8.3);
          h +=
            doc.heightOfString(val, { width: innerW, lineGap: 2 }) + 5.5;
        }
        return h + padY - 2;
      };

      const cardH = Math.max(measureCard(green), measureCard(blue));
      ensureSpace(cardH + 10);
      const topY = doc.y;

      const paintCard = (card: CodeTypeComparison, startX: number) => {
        const isGreen = card.id === "green";
        const wash = isGreen ? palette.emeraldWash : palette.blueWash;
        const border = isGreen ? palette.emeraldBorder : palette.blueBorder;
        const bar = isGreen ? palette.emerald : palette.blue;
        const badgeColor = isGreen ? palette.emeraldInk : palette.blueInk;
        const chipBg = isGreen ? palette.emeraldChip : palette.blueChip;

        doc.save();
        doc.roundedRect(startX, topY, colW, cardH, 5).fill(wash);
        doc
          .roundedRect(startX, topY, colW, cardH, 5)
          .lineWidth(0.75)
          .stroke(border);
        doc.rect(startX, topY, colW, 3).fill(bar);
        doc.restore();

        let cursorY = topY + padY + 2;
        const innerX = startX + padX;
        const badgeStr = pick(card.badge);
        doc
          .font(fontFor(badgeStr, "semibold"))
          .fontSize(7.2)
          .fillColor(badgeColor)
          .text(badgeStr, innerX, cursorY, {
            width: innerW,
            characterSpacing: locale === "en" ? 0.5 : 0,
          });
        cursorY = doc.y + 2.5;

        const titleStr = pick(card.title);
        doc
          .font(fontFor(titleStr, "bold"))
          .fontSize(11)
          .fillColor(palette.ink)
          .text(titleStr, innerX, cursorY, { width: innerW });
        cursorY = doc.y + 6;

        // Hue-matched code display panel matching email presentation
        doc.save();
        doc.roundedRect(innerX, cursorY, innerW, chipH, 4).fill(chipBg);
        doc.restore();
        doc
          .font("Geist-Mono")
          .fontSize(13)
          .fillColor(palette.white)
          .text(card.placeholder, innerX, cursorY + 6, {
            width: innerW,
            align: "center",
            characterSpacing: 3.5,
            lineBreak: false,
          });
        cursorY += chipH + 8;

        const fields = [
          [pick(labels.format), pick(card.format)],
          [pick(labels.limits), pick(card.ttlAndLimits)],
          [pick(labels.usedFor), pick(card.usedFor)],
          [pick(labels.browser), pick(card.browserNote)],
        ] as const;

        for (const [lbl, val] of fields) {
          doc
            .font(fontFor(lbl, "semibold"))
            .fontSize(7.8)
            .fillColor(badgeColor)
            .text(lbl, innerX, cursorY, { width: innerW });
          cursorY = doc.y + 1;
          doc
            .font(fontFor(val, "regular"))
            .fontSize(8.3)
            .fillColor(palette.body)
            .text(val, innerX, cursorY, { width: innerW, lineGap: 2 });
          cursorY = doc.y + 5;
        }
      };

      paintCard(green, margin);
      paintCard(blue, margin + colW + gap);
      doc.x = margin;
      doc.y = topY + cardH + 12;
    };

    const drawOptionalFigure = async (figureId: string | undefined) => {
      if (!figureId || !ALLOWED_ONBOARDING_FIGURES.has(figureId)) return;
      const screenshot = getHelpScreenshot(figureId, locale);
      if (!screenshot) return;

      const naturalH =
        (width * screenshot.viewport.height) / screenshot.viewport.width;
      const maxFigH = 250;
      const imageHeight = Math.min(maxFigH, naturalH);
      const imageWidth = Math.min(
        width,
        (imageHeight * screenshot.viewport.width) / screenshot.viewport.height,
      );
      const scale = imageWidth / screenshot.viewport.width;
      const stepForCallouts = findStepForScreenshot(figureId) ?? {
        title: { en: figureId, zh: figureId },
        body: { en: figureId, zh: figureId },
      };
      const inline = layoutHelpCallouts(stepForCallouts, screenshot, locale);
      const annotations = inline.some(
        (ann) => ann.showLabel && ann.fontSize * scale < 7.5,
      )
        ? layoutHelpCallouts(stepForCallouts, screenshot, locale, false)
        : inline;

      const source = getScreenshotSource(screenshot, locale);
      sources.set(`${source.revision}:${source.label}`, source);

      const legendLines = annotations
        .filter((ann) => !ann.showLabel)
        .map((ann) => `${ann.number}. ${ann.text}`);

      let footerH = 0;
      if (legendLines.length > 0) {
        footerH += 6;
        for (const leg of legendLines) {
          doc.font(fontFor(leg, "regular")).fontSize(8);
          footerH += doc.heightOfString(leg, { width, lineGap: 1.5 }) + 2;
        }
      }

      ensureSpace(imageHeight + footerH + 10);

      const imageY = doc.y;
      const imageX = margin + (width - imageWidth) / 2;

      if (!measureOnly) {
        doc.save();
        doc.roundedRect(imageX, imageY, imageWidth, imageHeight, 4).clip();
        doc.image(await readScreenshot(screenshot), margin, imageY, {
          fit: [width, imageHeight],
          align: "center",
        });
        doc.restore();

        doc.save();
        doc
          .roundedRect(imageX, imageY, imageWidth, imageHeight, 4)
          .lineWidth(0.5)
          .stroke(palette.rule);
        doc.restore();

        for (const ann of annotations) {
          if (!ann.leader) continue;
          const x = (v: number) => imageX + v * scale;
          const y = (v: number) => imageY + v * scale;
          doc.save();
          doc
            .moveTo(x(ann.leader.from.x), y(ann.leader.from.y))
            .lineTo(x(ann.leader.to.x), y(ann.leader.to.y))
            .lineCap("round")
            .lineWidth(Math.max(1.8, 4 * scale))
            .stroke(annotationColors.backing);
          doc
            .moveTo(x(ann.leader.from.x), y(ann.leader.from.y))
            .lineTo(x(ann.leader.to.x), y(ann.leader.to.y))
            .lineCap("round")
            .lineWidth(Math.max(0.8, 1.5 * scale))
            .stroke(annotationColors.outline);
          doc.restore();
        }
        for (const ann of annotations) {
          const x = (v: number) => imageX + v * scale;
          const y = (v: number) => imageY + v * scale;
          doc.save();
          doc
            .roundedRect(
              x(ann.target.x),
              y(ann.target.y),
              ann.target.width * scale,
              ann.target.height * scale,
              Math.max(2, 6 * scale),
            )
            .fillOpacity(0.07)
            .fill(annotationColors.outline);
          doc.restore();
          doc.save();
          doc
            .roundedRect(
              x(ann.target.x),
              y(ann.target.y),
              ann.target.width * scale,
              ann.target.height * scale,
              Math.max(2, 6 * scale),
            )
            .lineWidth(Math.max(1.1, 2.2 * scale))
            .stroke(annotationColors.outline);
          if (ann.showLabel) {
            doc
              .roundedRect(
                x(ann.label.x),
                y(ann.label.y),
                ann.label.width * scale,
                ann.label.height * scale,
                Math.max(2.5, 9 * scale),
              )
              .lineWidth(Math.max(0.9, 1.8 * scale))
              .fillAndStroke(annotationColors.ink, annotationColors.backing);
            const badgeX = ann.label.x + ann.padding + ann.badgeSize / 2;
            const badgeY = ann.label.y + ann.label.height / 2;
            doc
              .circle(x(badgeX), y(badgeY), (ann.badgeSize / 2) * scale)
              .fill(annotationColors.accent);
            doc
              .font("Geist-SemiBold")
              .fontSize(ann.fontSize * 0.9 * scale)
              .fillColor(annotationColors.text)
              .text(
                String(ann.number),
                x(badgeX - ann.badgeSize / 2),
                y(badgeY - ann.fontSize * 0.54),
                {
                  width: ann.badgeSize * scale,
                  align: "center",
                  lineBreak: false,
                },
              );
            for (const [lineIdx, line] of ann.lines.entries()) {
              doc
                .font(fontFor(line, "medium"))
                .fontSize(ann.fontSize * scale)
                .fillColor(annotationColors.text)
                .text(
                  line,
                  x(ann.label.x + ann.padding * 2 + ann.badgeSize),
                  y(
                    ann.label.y +
                      ann.padding +
                      lineIdx * ann.lineHeight -
                      ann.fontSize * 0.14,
                  ),
                  { lineBreak: false },
                );
            }
          }
          doc.restore();
        }
        for (const ann of annotations) {
          const x = (v: number) => imageX + v * scale;
          const y = (v: number) => imageY + v * scale;
          const r = Math.max(6, ann.targetBadge.radius * scale);
          const fs = Math.max(6.8, ann.fontSize * 0.85 * scale);
          const cx = Math.max(
            imageX + r,
            Math.min(x(ann.targetBadge.x), imageX + imageWidth - r),
          );
          const cy = Math.max(
            imageY + r,
            Math.min(y(ann.targetBadge.y), imageY + imageHeight - r),
          );
          doc.save();
          doc
            .circle(cx, cy, r)
            .lineWidth(Math.max(1, 2 * scale))
            .fillAndStroke(annotationColors.accent, annotationColors.backing);
          doc
            .font("Geist-SemiBold")
            .fontSize(fs)
            .fillColor(annotationColors.text)
            .text(String(ann.number), cx - r, cy - fs * 0.58, {
              width: r * 2,
              align: "center",
              lineBreak: false,
            });
          doc.restore();
        }
      }

      doc.x = margin;
      if (legendLines.length > 0) {
        doc.y = imageY + imageHeight + 6;
        for (const leg of legendLines) {
          doc
            .font(fontFor(leg, "regular"))
            .fontSize(8)
            .fillColor(palette.body)
            .text(leg, margin, doc.y, { width, lineGap: 1.5 });
          doc.y += 1.5;
        }
        doc.x = margin;
        doc.y += 10;
      } else {
        doc.y = imageY + imageHeight + 10;
      }
    };

    const drawSubBlock = async (block: GuideSubBlock) => {
      drawSubheading(pick(block.heading));
      if (block.summary) {
        drawParagraph(pick(block.summary), 9.2, palette.body);
      }
      for (const bullet of block.bullets) {
        drawBullet(pick(bullet));
      }
      if (block.callout) {
        const tone = block.callout.tone;
        drawAccentStrip({
          title: pick(block.callout.title),
          lines: [pick(block.callout.body)],
          accent:
            tone === "emerald"
              ? palette.emerald
              : tone === "amber"
                ? palette.amber
                : palette.accent,
          wash:
            tone === "emerald"
              ? palette.emeraldWash
              : tone === "amber"
                ? palette.amberWash
                : palette.accentWash,
          titleColor:
            tone === "emerald"
              ? palette.emeraldInk
              : tone === "amber"
                ? palette.amberInk
                : palette.accentInk,
        });
      } else {
        doc.y += 4;
      }
      await drawOptionalFigure(block.figureId);
    };

    const drawTutorControlCard = (control: TutorControlCard) => {
      const padX = 12;
      const padY = 9;
      const innerW = width - padX * 2 - 4;
      const titleStr = `${control.number}. ${pick(control.title)}`;
      const tagStr = pick(control.tag);
      const summaryStr = pick(control.summary);

      let contentH = 0;
      doc.font(fontFor(titleStr, "bold")).fontSize(10.5);
      contentH += doc.heightOfString(titleStr, { width: innerW * 0.68 }) + 3;
      doc.font(fontFor(summaryStr, "medium")).fontSize(8.8);
      contentH +=
        doc.heightOfString(summaryStr, { width: innerW, lineGap: 2 }) + 5;
      for (const b of control.bullets) {
        doc.font(fontFor(pick(b), "regular")).fontSize(8.7);
        contentH +=
          doc.heightOfString(pick(b), { width: innerW - 10, lineGap: 2 }) + 3.5;
      }
      const boxH = contentH + padY * 2 - 2;
      ensureSpace(boxH + 8);
      const boxY = doc.y;

      doc.save();
      doc.roundedRect(margin, boxY, width, boxH, 4).fill(palette.white);
      doc
        .roundedRect(margin, boxY, width, boxH, 4)
        .lineWidth(0.6)
        .stroke(palette.rule);
      doc.rect(margin, boxY, 3, boxH).fill(palette.accent);
      doc.restore();

      const innerX = margin + padX + 2;
      let y = boxY + padY;
      doc
        .font(fontFor(tagStr, "mono"))
        .fontSize(7.2)
        .fillColor(palette.accent)
        .text(tagStr, innerX, y + 2, {
          width: innerW,
          align: "right",
          lineBreak: false,
        });
      doc
        .font(fontFor(titleStr, "bold"))
        .fontSize(10.5)
        .fillColor(palette.ink)
        .text(titleStr, innerX, y, { width: innerW * 0.68 });
      y = doc.y + 3;

      doc
        .font(fontFor(summaryStr, "medium"))
        .fontSize(8.8)
        .fillColor(palette.muted)
        .text(summaryStr, innerX, y, { width: innerW, lineGap: 2 });
      y = doc.y + 5;

      for (const b of control.bullets) {
        const str = pick(b);
        doc
          .font("Geist-Bold")
          .fontSize(8.7)
          .fillColor(palette.accent)
          .text("•", innerX, y, { width: 8, lineBreak: false });
        doc
          .font(fontFor(str, "regular"))
          .fontSize(8.7)
          .fillColor(palette.body)
          .text(str, innerX + 10, y, { width: innerW - 10, lineGap: 2 });
        y = doc.y + 3;
      }

      doc.x = margin;
      doc.y = Math.max(y + padY - 3, boxY + boxH) + 8;
    };

    const drawRoleCard = (role: RoleWalkthroughCard) => {
      const padX = 11;
      const padY = 8.5;
      const innerW = width - padX * 2;
      const roleTitle = pick(role.role);
      const summary = pick(role.summary);
      const watchPrefix = text("Key rule: ", "关键提示：");
      const watchText = `${watchPrefix}${pick(role.watchOut)}`;

      let contentH = 0;
      doc.font(fontFor(roleTitle, "bold")).fontSize(10.5);
      contentH += doc.heightOfString(roleTitle, { width: innerW * 0.58 }) + 3;
      doc.font(fontFor(summary, "regular")).fontSize(8.7);
      contentH +=
        doc.heightOfString(summary, { width: innerW, lineGap: 2 }) + 5;
      for (const [idx, s] of role.steps.entries()) {
        const line = `${idx + 1}. ${pick(s)}`;
        doc.font(fontFor(line, "regular")).fontSize(8.6);
        contentH +=
          doc.heightOfString(line, { width: innerW - 4, lineGap: 2 }) + 3;
      }
      doc.font(fontFor(watchText, "medium")).fontSize(8.3);
      const watchH =
        doc.heightOfString(watchText, { width: innerW - 10, lineGap: 2 }) + 9;
      contentH += watchH + 4;
      const boxH = contentH + padY * 2;

      ensureSpace(boxH + 8);
      const boxY = doc.y;

      doc.save();
      doc.roundedRect(margin, boxY, width, boxH, 4).fill(palette.white);
      doc
        .roundedRect(margin, boxY, width, boxH, 4)
        .lineWidth(0.6)
        .stroke(palette.rule);
      doc.restore();

      const innerX = margin + padX;
      let y = boxY + padY;
      const routeStr = pick(role.route);
      doc
        .font(fontFor(routeStr, "mono"))
        .fontSize(7.6)
        .fillColor(palette.accentInk)
        .text(routeStr, innerX, y + 1.5, {
          width: innerW,
          align: "right",
          lineBreak: false,
        });
      doc
        .font(fontFor(roleTitle, "bold"))
        .fontSize(10.5)
        .fillColor(palette.ink)
        .text(roleTitle, innerX, y, { width: innerW * 0.58 });
      y = doc.y + 3;

      doc
        .font(fontFor(summary, "regular"))
        .fontSize(8.7)
        .fillColor(palette.muted)
        .text(summary, innerX, y, { width: innerW, lineGap: 2 });
      y = doc.y + 5;

      for (const [idx, s] of role.steps.entries()) {
        const line = `${idx + 1}. ${pick(s)}`;
        doc
          .font(fontFor(line, "regular"))
          .fontSize(8.6)
          .fillColor(palette.body)
          .text(line, innerX + 2, y, { width: innerW - 4, lineGap: 2 });
        y = doc.y + 2.8;
      }

      const watchY = y + 2;
      doc.save();
      doc.roundedRect(innerX, watchY, innerW, watchH, 3).fill(palette.amberWash);
      doc.rect(innerX, watchY, 2.5, watchH).fill(palette.amber);
      doc.restore();
      doc
        .font(fontFor(watchText, "medium"))
        .fontSize(8.3)
        .fillColor(palette.amberInk)
        .text(watchText, innerX + 8, watchY + 4.5, {
          width: innerW - 12,
          lineGap: 2,
        });

      doc.x = margin;
      doc.y = Math.max(doc.y + 8, boxY + boxH) + 8;
    };

    const drawConventionCard = (
      conv: ConventionBlock,
      mythLabel: string,
      realityLabel: string,
    ) => {
      const titleStr = pick(conv.title);
      const mythStr = `${mythLabel}: ${pick(conv.myth)}`;
      const realityStr = `${realityLabel}: ${pick(conv.reality)}`;
      const innerW = width - 20;

      let h = 22;
      doc.font(fontFor(mythStr, "regular")).fontSize(8.6);
      const mythH = doc.heightOfString(mythStr, { width: innerW, lineGap: 2 }) + 8;
      doc.font(fontFor(realityStr, "medium")).fontSize(8.8);
      const realityH =
        doc.heightOfString(realityStr, { width: innerW, lineGap: 2 }) + 8;
      h += mythH + realityH + 10;
      for (const d of conv.details) {
        doc.font(fontFor(pick(d), "regular")).fontSize(8.5);
        h += doc.heightOfString(pick(d), { width: width - 14, lineGap: 2 }) + 3;
      }
      ensureSpace(h + 6);

      drawSubheading(titleStr);

      const mythY = doc.y;
      doc.save();
      doc.rect(margin, mythY, width, mythH).fill(palette.amberWash);
      doc.rect(margin, mythY, 2.5, mythH).fill(palette.amber);
      doc.restore();
      doc
        .font(fontFor(mythStr, "regular"))
        .fontSize(8.6)
        .fillColor(palette.amberInk)
        .text(mythStr, margin + 10, mythY + 4, { width: innerW, lineGap: 2 });
      doc.y = mythY + mythH + 3.5;

      const realY = doc.y;
      doc.save();
      doc.rect(margin, realY, width, realityH).fill(palette.emeraldWash);
      doc.rect(margin, realY, 2.5, realityH).fill(palette.emerald);
      doc.restore();
      doc
        .font(fontFor(realityStr, "medium"))
        .fontSize(8.8)
        .fillColor(palette.emeraldInk)
        .text(realityStr, margin + 10, realY + 4, {
          width: innerW,
          lineGap: 2,
        });
      doc.x = margin;
      doc.y = realY + realityH + 4;

      for (const detail of conv.details) {
        drawBullet(pick(detail), 2, 8.6);
      }
      doc.y += 4;
    };

    // =========================================================================
    // COVER PAGE + TABLE OF CONTENTS
    // =========================================================================
    doc.save();
    doc.rect(0, 0, doc.page.width, 4).fill(palette.accent);
    doc.restore();

    const kicker = pick(guide.cover.kicker);
    doc
      .font(fontFor(kicker, "semibold"))
      .fontSize(8.5)
      .fillColor(palette.accent)
      .text(kicker, margin, 50, {
        width,
        characterSpacing: locale === "en" ? 0.9 : 0,
      });

    const coverTitle = pick(guide.cover.title);
    doc
      .font(fontFor(coverTitle, "bold"))
      .fontSize(26)
      .fillColor(palette.ink)
      .text(coverTitle, margin, doc.y + 8, { width, lineGap: 3 });

    const coverSubtitle = pick(guide.cover.subtitle);
    doc
      .font(fontFor(coverSubtitle, "regular"))
      .fontSize(11)
      .fillColor(palette.muted)
      .text(coverSubtitle, margin, doc.y + 8, { width, lineGap: 3 });

    const metaTop = doc.y + 16;
    drawHairline(metaTop);
    doc.y = metaTop + 9;
    const metaLine = `${text("Revision", "版本")} ${helpCaptureInfo.sourceRevision.slice(0, 12)}   ·   ${text("Updated", "更新")} ${helpCaptureInfo.capturedAt.slice(0, 10)}   ·   ${text("Downloaded", "下载时间")} ${downloadedStamp}`;
    doc
      .font(fontFor(metaLine, "mono"))
      .fontSize(8.3)
      .fillColor(palette.body)
      .text(metaLine, margin, doc.y, { width });

    const audienceNote = pick(guide.cover.audienceNote);
    doc
      .font(fontFor(audienceNote, "medium"))
      .fontSize(8.6)
      .fillColor(palette.accentInk)
      .text(audienceNote, margin, doc.y + 5, { width, lineGap: 2.5 });

    const provenanceLine = `${getLocalizedReleaseRef(locale)} ${pick(guide.cover.provenanceNote)}`;
    doc
      .font(fontFor(provenanceLine, "regular"))
      .fontSize(8.2)
      .fillColor(palette.muted)
      .text(provenanceLine, margin, doc.y + 4, { width, lineGap: 2.5 });

    const metaBottom = doc.y + 10;
    drawHairline(metaBottom);
    doc.x = margin;
    doc.y = metaBottom + 20;

    // Contents
    const tocLabel = text("CONTENTS", "目录");
    doc
      .font(fontFor(tocLabel, "semibold"))
      .fontSize(8.5)
      .fillColor(palette.muted)
      .text(tocLabel, margin, doc.y, {
        width,
        characterSpacing: locale === "en" ? 0.9 : 0,
      });
    doc.y += 10;

    for (const item of guide.toc) {
      ensureSpace(46);
      const rowY = doc.y;
      doc
        .font("Geist-Mono")
        .fontSize(9)
        .fillColor(palette.accent)
        .text(item.number, margin, rowY + 1.5, { width: 24, lineBreak: false });
      const titleStr = pick(item.title);
      doc
        .font(fontFor(titleStr, "semibold"))
        .fontSize(10.8)
        .fillColor(palette.ink)
        .text(titleStr, margin + 28, rowY, {
          goTo: item.id,
          width: width - 28,
          lineGap: 2,
        });
      const subStr = pick(item.subtitle);
      doc
        .font(fontFor(subStr, "regular"))
        .fontSize(8.5)
        .fillColor(palette.muted)
        .text(subStr, margin + 28, doc.y + 1.5, {
          width: width - 28,
          lineGap: 2,
        });
      const lineY = doc.y + 6;
      drawHairline(lineY, palette.ruleSoft);
      doc.x = margin;
      doc.y = lineY + 7;
    }

    doc.y += 6;
    drawAccentStrip({
      title: pick(guide.matrixSection.callout.title),
      lines: [pick(guide.matrixSection.callout.body)],
      accent: palette.accent,
      wash: palette.accentWash,
      titleColor: palette.accentInk,
      bodyColor: palette.ink,
      fontSize: 8.8,
    });

    // =========================================================================
    // QUICK-REFERENCE MATRIX (ALL 8 ACCOUNT PATHS)
    // =========================================================================
    drawSectionHeader(
      guide.matrixSection.id,
      pick(guide.matrixSection.kicker),
      pick(guide.matrixSection.title),
      pick(guide.matrixSection.intro),
      true,
    );

    const matrixCols: TableColumn[] = [
      {
        key: "role",
        header: pick(guide.matrixSection.headers.role),
        width: Math.round(width * 0.16),
        bold: true,
      },
      {
        key: "entryRoute",
        header: pick(guide.matrixSection.headers.entryRoute),
        width: Math.round(width * 0.19),
        mono: true,
      },
      {
        key: "grantMethod",
        header: pick(guide.matrixSection.headers.grantMethod),
        width: Math.round(width * 0.25),
      },
      {
        key: "workspace",
        header: pick(guide.matrixSection.headers.workspace),
        width: Math.round(width * 0.15),
      },
      {
        key: "keyRule",
        header: pick(guide.matrixSection.headers.keyRule),
        width:
          width -
          Math.round(width * 0.16) -
          Math.round(width * 0.19) -
          Math.round(width * 0.25) -
          Math.round(width * 0.15),
      },
    ];
    drawTable(
      matrixCols,
      guide.matrixSection.rows.map((row) => ({
        role: pick(row.role),
        entryRoute: pick(row.entryRoute),
        grantMethod: pick(row.grantMethod),
        workspace: pick(row.workspace),
        keyRule: pick(row.keyRule),
      })),
      7.9,
    );

    // =========================================================================
    // SECTION 1: UNIVERSAL SETUP ESSENTIALS & TWO CODE TYPES
    // =========================================================================
    drawSectionHeader(
      guide.section1.id,
      pick(guide.section1.kicker),
      pick(guide.section1.title),
      pick(guide.section1.intro),
      true,
    );

    drawSubheading(pick(guide.section1.codeComparisonTitle));
    drawParagraph(pick(guide.section1.codeComparisonIntro), 9, palette.muted);
    drawCodeComparisonCards(
      guide.section1.codeTypes[0],
      guide.section1.codeTypes[1],
      guide.section1.codeLabels,
    );

    for (const block of guide.section1.blocks) {
      await drawSubBlock(block);
    }

    // =========================================================================
    // SECTION 2: TUTOR ACCOUNT SETUP, ONBOARDING & DAILY CONVENTIONS
    // =========================================================================
    drawSectionHeader(
      guide.section2.id,
      pick(guide.section2.kicker),
      pick(guide.section2.title),
      pick(guide.section2.intro),
      true,
    );

    drawSubheading(pick(guide.section2.onboardingHeading));
    drawParagraph(pick(guide.section2.onboardingIntro), 9, palette.muted);

    for (const stage of guide.section2.onboardingSteps) {
      const stageTitle = pick(stage.title);
      const stageDetail = pick(stage.detail);
      doc.font(fontFor(stageTitle, "semibold")).fontSize(9.8);
      const tH = doc.heightOfString(stageTitle, { width: width - 32 });
      doc.font(fontFor(stageDetail, "regular")).fontSize(8.9);
      const dH = doc.heightOfString(stageDetail, {
        width: width - 32,
        lineGap: 2.3,
      });
      ensureSpace(tH + dH + 14);

      const rowY = doc.y;
      doc.save();
      doc.roundedRect(margin, rowY + 1, 22, 16, 3).fill(palette.accentWash);
      doc.restore();
      doc
        .font("Geist-Mono")
        .fontSize(8)
        .fillColor(palette.accentInk)
        .text(stage.step, margin, rowY + 4.5, {
          width: 22,
          align: "center",
          lineBreak: false,
        });

      doc
        .font(fontFor(stageTitle, "semibold"))
        .fontSize(9.8)
        .fillColor(palette.ink)
        .text(stageTitle, margin + 30, rowY, { width: width - 30 });
      doc
        .font(fontFor(stageDetail, "regular"))
        .fontSize(8.9)
        .fillColor(palette.body)
        .text(stageDetail, margin + 30, doc.y + 1.5, {
          width: width - 30,
          lineGap: 2.3,
        });
      doc.x = margin;
      doc.y += 7;

      await drawOptionalFigure(stage.figureId);
    }

    // Three Separate Tutor Controls
    doc.y += 4;
    drawSubheading(pick(guide.section2.controlsHeading));
    drawParagraph(pick(guide.section2.controlsIntro), 9, palette.muted);
    for (const control of guide.section2.controls) {
      drawTutorControlCard(control);
    }
    drawAccentStrip({
      title: pick(guide.section2.controlsCallout.title),
      lines: [pick(guide.section2.controlsCallout.body)],
      accent: palette.emerald,
      wash: palette.emeraldWash,
      titleColor: palette.emeraldInk,
      bodyColor: palette.emeraldInk,
      fontSize: 8.8,
    });
    await drawOptionalFigure(guide.section2.controlsFigureId);

    // Availability, Pairing Groups, Dated Sessions, Attendance Warnings
    for (const block of guide.section2.dailyBlocks) {
      await drawSubBlock(block);
    }

    // Exact Service Hours Formula & Separate Buckets
    const hrs = guide.section2.hoursSection;
    drawSubheading(pick(hrs.heading));
    drawParagraph(pick(hrs.intro), 9, palette.muted);

    // Highlighted Formula Box
    const formulaLabel = pick(hrs.formulaLabel);
    const formulaText = pick(hrs.formula);
    const roundingText = pick(hrs.roundingRule);
    const fInnerW = width - 24;
    doc.font(fontFor(formulaText, "bold")).fontSize(11);
    const fH = doc.heightOfString(formulaText, { width: fInnerW, lineGap: 2 });
    doc.font(fontFor(roundingText, "regular")).fontSize(8.6);
    const rH = doc.heightOfString(roundingText, { width: fInnerW, lineGap: 2.2 });
    const formulaBoxH = 14 + 12 + fH + 6 + rH + 14;
    ensureSpace(formulaBoxH + 10);

    const fBoxY = doc.y;
    doc.save();
    doc.roundedRect(margin, fBoxY, width, formulaBoxH, 5).fill(palette.accentWash);
    doc
      .roundedRect(margin, fBoxY, width, formulaBoxH, 5)
      .lineWidth(0.75)
      .stroke("#c7d2fe");
    doc.rect(margin, fBoxY, width, 3).fill(palette.accent);
    doc.restore();

    doc
      .font(fontFor(formulaLabel, "semibold"))
      .fontSize(7.5)
      .fillColor(palette.accent)
      .text(formulaLabel, margin + 12, fBoxY + 11, {
        width: fInnerW,
        characterSpacing: locale === "en" ? 0.7 : 0,
      });
    doc
      .font(fontFor(formulaText, "bold"))
      .fontSize(11)
      .fillColor(palette.ink)
      .text(formulaText, margin + 12, doc.y + 4, {
        width: fInnerW,
        lineGap: 2,
      });
    doc
      .font(fontFor(roundingText, "regular"))
      .fontSize(8.6)
      .fillColor(palette.body)
      .text(roundingText, margin + 12, doc.y + 5, {
        width: fInnerW,
        lineGap: 2.2,
      });
    doc.x = margin;
    doc.y = fBoxY + formulaBoxH + 10;

    // Worked Examples Table
    const hoursCols: TableColumn[] = [
      {
        key: "scenario",
        header: pick(hrs.tableHeaders.scenario),
        width: Math.round(width * 0.22),
        bold: true,
      },
      {
        key: "duration",
        header: pick(hrs.tableHeaders.duration),
        width: Math.round(width * 0.11),
      },
      {
        key: "presentTutees",
        header: pick(hrs.tableHeaders.presentTutees),
        width: Math.round(width * 0.13),
      },
      {
        key: "roundedDuration",
        header: pick(hrs.tableHeaders.roundedDuration),
        width: Math.round(width * 0.1),
        mono: true,
      },
      {
        key: "serviceHours",
        header: pick(hrs.tableHeaders.serviceHours),
        width: Math.round(width * 0.1),
        bold: true,
      },
      {
        key: "reason",
        header: pick(hrs.tableHeaders.reason),
        width:
          width -
          Math.round(width * 0.22) -
          Math.round(width * 0.11) -
          Math.round(width * 0.13) -
          Math.round(width * 0.1) -
          Math.round(width * 0.1),
      },
    ];
    drawTable(
      hoursCols,
      hrs.examples.map((ex) => ({
        scenario: pick(ex.scenario),
        duration: pick(ex.duration),
        presentTutees: pick(ex.presentTutees),
        roundedDuration: pick(ex.roundedDuration),
        serviceHours: pick(ex.serviceHours),
        reason: pick(ex.reason),
      })),
      8,
    );

    // Separate Hour Buckets
    drawSubheading(pick(hrs.bucketsHeading));
    for (const bucket of hrs.buckets) {
      drawBullet(`${pick(bucket.title)} — ${pick(bucket.rule)}`, 0, 8.9);
    }
    if (hrs.figureId) {
      doc.y += 4;
      await drawOptionalFigure(hrs.figureId);
    }

    // =========================================================================
    // SECTION 3: ACCOUNT SETUP WALKTHROUGHS FOR EVERY OTHER ROLE
    // =========================================================================
    drawSectionHeader(
      guide.section3.id,
      pick(guide.section3.kicker),
      pick(guide.section3.title),
      pick(guide.section3.intro),
      true,
    );

    for (const role of guide.section3.roles) {
      drawRoleCard(role);
    }

    // =========================================================================
    // SECTION 4: KEY PROGRAM CONVENTIONS & COMMON MISCONCEPTIONS
    // =========================================================================
    drawSectionHeader(
      guide.section4.id,
      pick(guide.section4.kicker),
      pick(guide.section4.title),
      pick(guide.section4.intro),
      true,
    );

    for (const conv of guide.section4.conventions) {
      drawConventionCard(
        conv,
        pick(guide.section4.mythLabel),
        pick(guide.section4.realityLabel),
      );
    }

    // Optional capture sources footer section when baked screenshots were embedded
    if (sources.size > 0) {
      const heading = text("CAPTURE SOURCES", "截图来源");
      const lines = [...sources.values()].map(
        ({ revision, label }) => `${revision} · ${label}`,
      );
      let blockH = 18;
      for (const line of lines) {
        doc.font(fontFor(line, "mono")).fontSize(7.6);
        blockH += doc.heightOfString(line, { width, lineGap: 1.5 }) + 2;
      }
      ensureSpace(blockH + 6);
      const ruleY = doc.y + 2;
      drawHairline(ruleY, palette.rule);
      doc.y = ruleY + 7;
      doc
        .font(fontFor(heading, "semibold"))
        .fontSize(7.8)
        .fillColor(palette.muted)
        .text(heading, margin, doc.y, {
          width,
          characterSpacing: locale === "en" ? 0.6 : 0,
        });
      doc.y += 3;
      for (const line of lines) {
        doc
          .font(fontFor(line, "mono"))
          .fontSize(7.6)
          .fillColor(palette.muted)
          .text(line, margin, doc.y, { width, lineGap: 1.5 });
        doc.y += 1.5;
      }
    }

    doc.end();
    await complete;
    return emittedPages;
  } catch (error) {
    doc.unpipe(destination);
    doc.destroy();
    throw error;
  }
}
