import "server-only";
import {
  ALLOWED_ONBOARDING_FIGURES,
  accountSetupGuideContent,
  accountSetupHandbookTitle,
} from "~/lib/help/account-setup-content";
import {
  getHelpScreenshot,
  getLocalizedReleaseRef,
  type getScreenshotSource,
  helpCaptureInfo,
} from "~/lib/help/screenshots";
import type { HelpLocale, HelpText } from "~/lib/help/types";
import {
  ACCOUNT_SETUP_PDF_LAYOUT,
  drawAccentStrip,
  drawHairline,
  fontFor,
  pdfPalette as palette,
  withHelpPdfDocument,
  type PdfFontBuffers,
} from "./pdf-primitives";
import {
  drawBullet,
  drawCodeComparisonCards,
  drawConventionCard,
  drawFormulaBox,
  drawOptionalFigure,
  drawParagraph,
  drawRoleCard,
  drawSectionHeader,
  drawSubBlock,
  drawSubheading,
  drawTable,
  drawTutorControlCard,
  type AccountSetupRenderContext,
  type TableColumn,
} from "./account-setup-pdf-components";

export type AccountSetupPdfFontBuffers = PdfFontBuffers;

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
  const guide = accountSetupGuideContent;
  const pick = (value: HelpText) => value[locale];
  const text = (en: string, zh: string) => (locale === "zh" ? zh : en);

  return withHelpPdfDocument(
    destination,
    fonts,
    {
      layout: ACCOUNT_SETUP_PDF_LAYOUT,
      title: `SHBS — ${accountSetupHandbookTitle[locale]}`,
      subject: "Account Setup & Program Conventions Guide",
      createdAt: downloadedAt,
      footer: {
        leftFooter: `SHBS Peer Tutoring · ${accountSetupHandbookTitle[locale]}`,
        downloadedStamp,
        revisionShort: helpCaptureInfo.sourceRevision.slice(0, 8),
      },
      expectedTotalPages: options?.expectedTotalPages ?? null,
      measureOnly: options?.measureOnly === true,
    },
    async (pdf) => {
      const { doc, margin, width, ensureSpace } = pdf;
      const sources = new Map<string, ReturnType<typeof getScreenshotSource>>();
      const ctx: AccountSetupRenderContext = {
        pdf,
        locale,
        sources,
        pick,
        text,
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
      drawHairline(pdf, metaTop);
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
      drawHairline(pdf, metaBottom);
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
          .text(item.number, margin, rowY + 1.5, {
            width: 24,
            lineBreak: false,
          });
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
        drawHairline(pdf, lineY, palette.ruleSoft);
        doc.x = margin;
        doc.y = lineY + 7;
      }

      doc.y += 6;
      drawAccentStrip(pdf, {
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
        ctx,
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
        ctx,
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
        ctx,
        guide.section1.id,
        pick(guide.section1.kicker),
        pick(guide.section1.title),
        pick(guide.section1.intro),
        true,
      );

      drawSubheading(ctx, pick(guide.section1.codeComparisonTitle));
      drawParagraph(
        ctx,
        pick(guide.section1.codeComparisonIntro),
        9,
        palette.muted,
      );
      drawCodeComparisonCards(
        ctx,
        guide.section1.codeTypes[0],
        guide.section1.codeTypes[1],
        guide.section1.codeLabels,
      );

      for (const block of guide.section1.blocks) {
        await drawSubBlock(ctx, block);
      }

      // =========================================================================
      // SECTION 2: TUTOR ACCOUNT SETUP, ONBOARDING & DAILY CONVENTIONS
      // =========================================================================
      drawSectionHeader(
        ctx,
        guide.section2.id,
        pick(guide.section2.kicker),
        pick(guide.section2.title),
        pick(guide.section2.intro),
        true,
      );

      drawSubheading(ctx, pick(guide.section2.onboardingHeading));
      drawParagraph(ctx, pick(guide.section2.onboardingIntro), 9, palette.muted);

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

        await drawOptionalFigure(ctx, stage.figureId);
      }

      // Three Separate Tutor Controls
      doc.y += 4;
      drawSubheading(ctx, pick(guide.section2.controlsHeading));
      drawParagraph(ctx, pick(guide.section2.controlsIntro), 9, palette.muted);
      for (const control of guide.section2.controls) {
        drawTutorControlCard(ctx, control);
      }
      drawAccentStrip(pdf, {
        title: pick(guide.section2.controlsCallout.title),
        lines: [pick(guide.section2.controlsCallout.body)],
        accent: palette.emerald,
        wash: palette.emeraldWash,
        titleColor: palette.emeraldInk,
        bodyColor: palette.emeraldInk,
        fontSize: 8.8,
      });
      await drawOptionalFigure(ctx, guide.section2.controlsFigureId);

      // Availability, Pairing Groups, Dated Sessions, Attendance Warnings
      for (const block of guide.section2.dailyBlocks) {
        await drawSubBlock(ctx, block);
      }

      // Exact Service Hours Formula & Separate Buckets
      const hrs = guide.section2.hoursSection;
      drawSubheading(ctx, pick(hrs.heading));
      drawParagraph(ctx, pick(hrs.intro), 9, palette.muted);
      drawFormulaBox(
        ctx,
        pick(hrs.formulaLabel),
        pick(hrs.formula),
        pick(hrs.roundingRule),
      );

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
        ctx,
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
      drawSubheading(ctx, pick(hrs.bucketsHeading));
      for (const bucket of hrs.buckets) {
        drawBullet(ctx, `${pick(bucket.title)} — ${pick(bucket.rule)}`, 0, 8.9);
      }
      if (hrs.figureId) {
        doc.y += 4;
        await drawOptionalFigure(ctx, hrs.figureId);
      }

      // =========================================================================
      // SECTION 3: ACCOUNT SETUP WALKTHROUGHS FOR EVERY OTHER ROLE
      // =========================================================================
      drawSectionHeader(
        ctx,
        guide.section3.id,
        pick(guide.section3.kicker),
        pick(guide.section3.title),
        pick(guide.section3.intro),
        true,
      );

      for (const role of guide.section3.roles) {
        drawRoleCard(ctx, role);
      }

      // =========================================================================
      // SECTION 4: KEY PROGRAM CONVENTIONS & COMMON MISCONCEPTIONS
      // =========================================================================
      drawSectionHeader(
        ctx,
        guide.section4.id,
        pick(guide.section4.kicker),
        pick(guide.section4.title),
        pick(guide.section4.intro),
        true,
      );

      for (const conv of guide.section4.conventions) {
        drawConventionCard(
          ctx,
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
        drawHairline(pdf, ruleY, palette.rule);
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
    },
  );
}
