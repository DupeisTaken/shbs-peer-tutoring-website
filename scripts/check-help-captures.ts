import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { helpArticles } from "../src/lib/help/catalogue";
import { helpScreenshots, helpCaptureInfo } from "../src/lib/help/screenshots";
import {
  validateCaptureReceipt,
  validateStepCaptureCoverage,
} from "./help-capture-validation";
import { getHelpFontCorpus } from "./help-font-corpus";

const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const root = process.cwd();
const recordSources = process.argv.includes("--record-sources");
const strictSources = process.argv.includes("--strict-sources");
const strictCoverage = process.argv.includes("--strict-coverage");
const requireCaptures = process.argv.includes("--require-captures");
const allowPending = process.argv.includes("--allow-pending-step-captures");
const reviewNote = process.argv
  .find((arg) => arg.startsWith("--review-note="))
  ?.slice(14);
if (recordSources && !reviewNote?.trim())
  throw new Error("Record a screenshot review note with --review-note=...");
if (recordSources && allowPending)
  throw new Error(
    "Source fingerprints cannot be recorded in the pending-capture authoring mode",
  );
const fingerprintsPath = path.join(
  root,
  "docs/guides/help/source-fingerprints.json",
);
const sources = [
  ...new Set(
    helpArticles
      .flatMap((article) => article.sources)
      .concat([
        "messages/en.json",
        "messages/zh.json",
        "src/styles/globals.css",
        "src/app/_components/workspace-header.tsx",
        "src/app/_components/admin-nav.tsx",
        "src/lib/help/types.ts",
        "src/lib/help/catalogue.ts",
        "src/lib/help/account-setup-content.ts",
        "src/lib/help/participant-content.ts",
        "src/lib/help/management-content.ts",
        "src/lib/help/screenshots.ts",
        "src/lib/help/screenshot-copy.ts",
        "src/lib/help/capture-route.ts",
        "src/app/student/views.ts",
        "src/app/help/screenshot-annotations.ts",
        "src/app/help/annotated-screenshot.tsx",
        "src/app/help/screenshot-caption.tsx",
        "src/app/help/step-screenshot-gallery.tsx",
        "src/app/help/annotation-assets.ts",
        "src/app/help/[slug]/screenshots/[step]/page.tsx",
        "src/app/help/[slug]/page.tsx",
        "src/server/help/assets.ts",
        "src/server/help/account-setup-pdf.ts",
        "src/server/help/pdf.ts",
        "scripts/export-help.ts",
        "scripts/help-capture-validation.ts",
        "scripts/help-font-corpus.ts",
        "scripts/subset-help-font.py",
      ]),
  ),
]
  .filter(
    (file) =>
      file.startsWith("src/") ||
      file.startsWith("messages/") ||
      file.startsWith("scripts/"),
  )
  .sort();
const current: Record<string, string> = {};
// Git may check text out as CRLF on Windows and LF in CI. Review content changes,
// while keeping capture hashes bound to the original binary bytes below.
for (const file of sources)
  current[file] = hash(
    Buffer.from(
      (await fs.readFile(path.join(root, file), "utf8")).replaceAll(
        "\r\n",
        "\n",
      ),
    ),
  );

if (
  !/^[a-f0-9]{40}$/.test(helpCaptureInfo.sourceRevision) ||
  !helpCaptureInfo.releaseRef.trim() ||
  !Number.isFinite(Date.parse(helpCaptureInfo.capturedAt))
)
  throw new Error(
    "The common capture baseline needs an exact revision, attestation and date",
  );

const isCleanCiBakedCheckout =
  helpCaptureInfo.assetOrigin === "ci-baked" &&
  helpScreenshots.length === 0 &&
  !requireCaptures;

if (isCleanCiBakedCheckout) {
  console.log(
    `Clean Git checkout (${helpArticles.length} guides): screenshots are baked in GitHub Actions runners (0 committed binary blobs).`,
  );
} else {
  if (helpScreenshots.length === 0) {
    throw new Error(
      "No baked help screenshots found in docs/guides/help/captures.json",
    );
  }
  const ids = new Set<string>();
  for (const screenshot of helpScreenshots) {
    const key = `${screenshot.id}:${screenshot.locale}`;
    if (ids.has(key)) throw new Error(`Duplicate screenshot ${key}`);
    ids.add(key);
    if (!/^[a-z0-9-]+\.(en|zh)\.jpg$/.test(screenshot.file))
      throw new Error(`Unsafe filename ${key}`);
    const bytes = await fs.readFile(
      path.join(root, "docs/guides/help/assets", screenshot.file),
    );
    validateCaptureReceipt(screenshot, bytes);
  }
  // Ensure every authored screenshot step in the catalogue resolves to a baked frame.
  const missingAuthored: string[] = [];
  for (const article of helpArticles) {
    for (const [index, step] of article.steps.entries()) {
      if (!step.screenshot) continue;
      const canonicalId = `${article.slug}-step-${index + 1}`;
      if (!ids.has(`${canonicalId}:en`) && !ids.has(`${step.screenshot}:en`)) {
        missingAuthored.push(`${canonicalId} (authored: ${step.screenshot})`);
      }
    }
  }
  if (missingAuthored.length) {
    throw new Error(
      `Baked manifest is missing ${missingAuthored.length} authored guide screenshots:\n${missingAuthored.slice(0, 20).join("\n")}`,
    );
  }
  const allowPendingForRun =
    allowPending ||
    (helpCaptureInfo.assetOrigin === "ci-baked" && !strictCoverage);
  const coverage = validateStepCaptureCoverage(helpArticles, helpScreenshots, {
    allowPending: allowPendingForRun,
  });
  console.log(
    `Verified ${helpScreenshots.length} raw capture receipts and ${coverage.illustrated}/${coverage.steps} exact step captures across ${helpArticles.length} guides.`,
  );
  if (coverage.missing.length && allowPending)
    console.log(
      `AUTHORING ONLY: ${coverage.missing.length} actual steps still need full captures. Default help:check and CI remain strict.`,
    );
}

// Verify all required Geist PDF font files are present in node_modules.
for (const geistFile of [
  "node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf",
  "node_modules/geist/dist/fonts/geist-sans/Geist-Medium.ttf",
  "node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf",
  "node_modules/geist/dist/fonts/geist-sans/Geist-Bold.ttf",
  "node_modules/geist/dist/fonts/geist-mono/GeistMono-Regular.ttf",
]) {
  await fs.access(path.join(root, geistFile));
}

// Inspect the actual embedded font through PDFKit's own installed font parser.
// A new Chinese character must not silently become a missing-glyph box in PDFs.
const require = createRequire(import.meta.url);
const pdfRequire = createRequire(require.resolve("pdfkit"));
const fontkit = pdfRequire("fontkit") as {
  openSync: (file: string) => {
    hasGlyphForCodePoint: (code: number) => boolean;
  };
};
const font = fontkit.openSync(
  path.join(root, "public/fonts/help/noto-sans-sc.otf"),
);
const geistFont = fontkit.openSync(
  path.join(
    root,
    "node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf",
  ),
);
const corpus = await getHelpFontCorpus(root);
const missingGlyphs = [
  ...new Set(
    [...corpus].filter((character) => {
      if (/\s/u.test(character)) return false;
      const codePoint = character.codePointAt(0)!;
      if (font.hasGlyphForCodePoint(codePoint)) return false;
      // Non-CJK extended Latin characters (e.g. accented names in EN copy) are
      // rendered with Geist in PDFs rather than the subsetted Noto Sans SC font.
      if (
        codePoint >= 0x00c0 &&
        codePoint <= 0x024f &&
        geistFont.hasGlyphForCodePoint(codePoint)
      ) {
        return false;
      }
      return true;
    }),
  ),
];
if (missingGlyphs.length)
  throw new Error(
    `Help PDF font needs regeneration for: ${missingGlyphs.join("")}`,
  );
console.log("Verified Chinese PDF font coverage for the maintained corpus.");

// Recording is deliberately last: missing steps, invalid receipts or missing
// glyphs must never leave a newly stamped source-review file behind.
if (recordSources) {
  await fs.writeFile(
    fingerprintsPath,
    JSON.stringify(
      {
        baselineRevision: helpCaptureInfo.sourceRevision,
        reviewedAt: new Date().toISOString(),
        reviewNote,
        files: current,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(`Recorded ${sources.length} reviewed help source fingerprints.`);
} else {
  const saved = JSON.parse(await fs.readFile(fingerprintsPath, "utf8")) as {
    baselineRevision: string;
    files: Record<string, string>;
  };
  const changed = [
    ...new Set([...Object.keys(saved.files), ...sources]),
  ].filter((file) => saved.files[file] !== current[file]);
  if (changed.length) {
    const message = `Help screenshots/content need review after source changes (${changed.length} file${changed.length === 1 ? "" : "s"}):\n${changed.join("\n")}\nFollow docs/contributing/help-catalogue.md; refresh affected captures before recording reviewed fingerprints.`;
    if (strictSources) throw new Error(message);
    console.warn(`ADVISORY (run npm run help:check-sources to enforce):\n${message}`);
  }
  if (saved.baselineRevision !== helpCaptureInfo.sourceRevision) {
    const message = `Capture baseline (${helpCaptureInfo.sourceRevision.slice(0, 8)}) and source-review baseline (${saved.baselineRevision.slice(0, 8)}) differ.`;
    if (
      strictSources ||
      helpCaptureInfo.assetOrigin !== "ci-baked" ||
      helpScreenshots.length === 0
    )
      throw new Error(message);
    console.warn(`ADVISORY: ${message}`);
  }
}
