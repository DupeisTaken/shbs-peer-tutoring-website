import "server-only";
import { helpArticles } from "~/lib/help/catalogue";
import {
  ALLOWED_ONBOARDING_FIGURES,
  type CodeTypeComparison,
  type ConventionBlock,
  type GuideSubBlock,
  type RoleWalkthroughCard,
  type TutorControlCard,
} from "~/lib/help/account-setup-content";
import {
  getHelpScreenshot,
  getScreenshotSource,
} from "~/lib/help/screenshots";
import type { HelpLocale, HelpText } from "~/lib/help/types";
import { readScreenshot } from "./assets";
import {
  drawAccentStrip,
  drawAnnotatedScreenshot,
  drawHairline,
  fontFor,
  pdfPalette as palette,
  resolveScreenshotAnnotations,
  type FontWeight,
  type PdfDocumentContext,
} from "./pdf-primitives";

export type TableColumn = {
  key: string;
  header: string;
  width: number;
  mono?: boolean;
  bold?: boolean;
};

export type AccountSetupRenderContext = {
  pdf: PdfDocumentContext;
  locale: HelpLocale;
  sources: Map<string, ReturnType<typeof getScreenshotSource>>;
  pick: (value: HelpText) => string;
  text: (en: string, zh: string) => string;
};

function findStepForScreenshot(id: string) {
  for (const article of helpArticles) {
    for (const step of article.steps) {
      if (step.screenshot === id) return step;
    }
  }
  return undefined;
}

export function drawSectionHeader(
  ctx: AccountSetupRenderContext,
  id: string,
  kicker: string,
  title: string,
  intro: string,
  startOnNewPage: boolean,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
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
      characterSpacing: ctx.locale === "en" ? 0.7 : 0,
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
  drawHairline(ctx.pdf, ruleY, palette.rule);
  doc.x = margin;
  doc.y = ruleY + 12;
}

export function drawSubheading(
  ctx: AccountSetupRenderContext,
  value: string,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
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
}

export function drawParagraph(
  ctx: AccountSetupRenderContext,
  value: string,
  size = 9.3,
  color: string = palette.body,
  weight: FontWeight = "regular",
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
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
}

export function drawBullet(
  ctx: AccountSetupRenderContext,
  value: string,
  indent = 0,
  size = 9.1,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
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
}

export function drawTable(
  ctx: AccountSetupRenderContext,
  columns: TableColumn[],
  rows: Record<string, string>[],
  fontSize = 8.1,
): void {
  const { doc, margin, width, remainingHeight, ensureSpace } = ctx.pdf;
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
    drawHairline(ctx.pdf, rowY, palette.rule);
    drawHairline(ctx.pdf, rowY + headerH, palette.rule);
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
    drawHairline(ctx.pdf, rowY + rowH, palette.rule);
    doc.x = margin;
    doc.y = rowY + rowH;
  }
  doc.y += 10;
}

export function drawCodeComparisonCards(
  ctx: AccountSetupRenderContext,
  green: CodeTypeComparison,
  blue: CodeTypeComparison,
  labels: {
    format: HelpText;
    limits: HelpText;
    usedFor: HelpText;
    browser: HelpText;
  },
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
  const { pick, locale } = ctx;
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
      h += doc.heightOfString(val, { width: innerW, lineGap: 2 }) + 5.5;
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
}

export async function drawOptionalFigure(
  ctx: AccountSetupRenderContext,
  figureId: string | undefined,
): Promise<void> {
  if (!figureId || !ALLOWED_ONBOARDING_FIGURES.has(figureId)) return;
  const screenshot = getHelpScreenshot(figureId, ctx.locale);
  if (!screenshot) return;

  const { doc, margin, width, ensureSpace, layout } = ctx.pdf;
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
  const annotations = resolveScreenshotAnnotations(
    stepForCallouts,
    screenshot,
    ctx.locale,
    scale,
    layout.screenshot,
  );

  const source = getScreenshotSource(screenshot, ctx.locale);
  ctx.sources.set(`${source.revision}:${source.label}`, source);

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

  if (!ctx.pdf.measureOnly) {
    drawAnnotatedScreenshot(ctx.pdf, {
      imageBytes: await readScreenshot(screenshot),
      imageX,
      imageY,
      imageWidth,
      imageHeight,
      scale,
      annotations,
    });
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
}

export async function drawSubBlock(
  ctx: AccountSetupRenderContext,
  block: GuideSubBlock,
): Promise<void> {
  const { pick } = ctx;
  drawSubheading(ctx, pick(block.heading));
  if (block.summary) {
    drawParagraph(ctx, pick(block.summary), 9.2, palette.body);
  }
  for (const bullet of block.bullets) {
    drawBullet(ctx, pick(bullet));
  }
  if (block.callout) {
    const tone = block.callout.tone;
    drawAccentStrip(ctx.pdf, {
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
    ctx.pdf.doc.y += 4;
  }
  await drawOptionalFigure(ctx, block.figureId);
}

export function drawTutorControlCard(
  ctx: AccountSetupRenderContext,
  control: TutorControlCard,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
  const { pick } = ctx;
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
}

export function drawRoleCard(
  ctx: AccountSetupRenderContext,
  role: RoleWalkthroughCard,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
  const { pick, text } = ctx;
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
  contentH += doc.heightOfString(summary, { width: innerW, lineGap: 2 }) + 5;
  for (const [idx, s] of role.steps.entries()) {
    const line = `${idx + 1}. ${pick(s)}`;
    doc.font(fontFor(line, "regular")).fontSize(8.6);
    contentH += doc.heightOfString(line, { width: innerW - 4, lineGap: 2 }) + 3;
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
}

export function drawConventionCard(
  ctx: AccountSetupRenderContext,
  conv: ConventionBlock,
  mythLabel: string,
  realityLabel: string,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
  const { pick } = ctx;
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

  drawSubheading(ctx, titleStr);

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
    drawBullet(ctx, pick(detail), 2, 8.6);
  }
  doc.y += 4;
}

export function drawFormulaBox(
  ctx: AccountSetupRenderContext,
  formulaLabel: string,
  formulaText: string,
  roundingText: string,
): void {
  const { doc, margin, width, ensureSpace } = ctx.pdf;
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
      characterSpacing: ctx.locale === "en" ? 0.7 : 0,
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
}
