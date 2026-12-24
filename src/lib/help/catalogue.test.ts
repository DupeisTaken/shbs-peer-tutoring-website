import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helpArticles, helpAudienceTitles, helpAudiences } from "./catalogue";
import {
  getHelpScreenshot,
  getStepCallouts,
  getStepCaptureViews,
  helpCaptureInfo,
  helpScreenshots,
  stepForCaptureView,
} from "./screenshots";
import type { HelpText } from "./types";
import { validateHelpCallouts } from "~/app/help/screenshot-annotations";

function requireBilingual(value: HelpText, context: string) {
  for (const locale of ["en", "zh"] as const) {
    expect(typeof value[locale], `${context}.${locale}`).toBe("string");
    expect(value[locale].trim().length, `${context}.${locale}`).toBeGreaterThan(
      1,
    );
  }
}

function pathname(route: string) {
  return new URL(route, "https://help.invalid").pathname;
}

describe("maintained help catalogue completeness", () => {
  it("has unique stable slugs and instructions for every defined audience", () => {
    const slugs = helpArticles.map((article) => article.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const article of helpArticles) {
      expect(article.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(helpAudiences).toContain(article.audience);
    }
    for (const audience of helpAudiences) {
      requireBilingual(helpAudienceTitles[audience], `audience.${audience}`);
      expect(
        helpArticles.some((article) => article.audience === audience),
        audience,
      ).toBe(true);
    }
  });

  it.each(helpArticles.map((article) => [article.slug, article] as const))(
    "%s contains bilingual directions, recovery and inspectable sources",
    (_slug, article) => {
      requireBilingual(article.title, `${article.slug}.title`);
      requireBilingual(article.summary, `${article.slug}.summary`);
      requireBilingual(article.expected, `${article.slug}.expected`);
      expect(article.route, article.slug).toMatch(/^\/(?!\/)/);
      if (article.externalAction) {
        requireBilingual(
          article.externalAction.label,
          `${article.slug}.externalAction`,
        );
        const action = new URL(article.externalAction.href);
        expect(action.protocol).toBe("https:");
        expect(action.username || action.password || action.hash).toBe("");
      }
      expect(article.prerequisites.length, article.slug).toBeGreaterThan(0);
      expect(article.steps.length, article.slug).toBeGreaterThanOrEqual(3);
      expect(article.explanation.length, article.slug).toBeGreaterThan(0);
      expect(article.troubleshooting.length, article.slug).toBeGreaterThan(0);
      expect(article.sources.length, article.slug).toBeGreaterThan(0);
      expect(article.covers.length, article.slug).toBeGreaterThan(0);
      for (const [index, value] of article.prerequisites.entries()) {
        requireBilingual(value, `${article.slug}.prerequisites.${index}`);
      }
      for (const [index, step] of article.steps.entries()) {
        requireBilingual(step.title, `${article.slug}.steps.${index}.title`);
        requireBilingual(step.body, `${article.slug}.steps.${index}.body`);
        if (step.focus)
          requireBilingual(step.focus, `${article.slug}.steps.${index}.focus`);
      }
      for (const [index, value] of article.explanation.entries()) {
        requireBilingual(value, `${article.slug}.explanation.${index}`);
      }
      for (const [index, item] of article.troubleshooting.entries()) {
        requireBilingual(
          item.problem,
          `${article.slug}.troubleshooting.${index}.problem`,
        );
        requireBilingual(
          item.solution,
          `${article.slug}.troubleshooting.${index}.solution`,
        );
      }
      for (const source of article.sources) {
        expect(source, article.slug).toMatch(/^(?:src|docs)\//);
        expect(source, article.slug).not.toContain("..");
        expect(
          existsSync(join(process.cwd(), source)),
          `${article.slug}: ${source}`,
        ).toBe(true);
      }
      for (const related of article.related ?? []) {
        expect(related, article.slug).not.toBe(article.slug);
        expect(
          helpArticles.some((candidate) => candidate.slug === related),
          `${article.slug}: ${related}`,
        ).toBe(true);
      }
    },
  );

  it("covers production management navigation or an explicit shared-workflow alias", () => {
    // These real navigation entries deliberately reuse another maintained guide.
    // Keeping the alias list explicit makes a new module fail until its help exists.
    const aliases: Record<string, string[]> = {
      "/admin/activity": ["manage-daily-work"],
      "/admin/messages": ["send-private-messages"],
      "/admin/account": [
        "account-profile",
        "account-academics",
        "account-security",
        "account-emails",
      ],
      "/admin/interviews": ["manage-interview-panels"],
      "/admin/crew": ["manage-crew-membership"],
    };
    const navigation = readFileSync("src/app/_components/admin-nav.tsx", "utf8")
      .split("export const NAV_SECTIONS")[1]!
      .split("function makeVisible")[0]!;
    const destinations = new Set([
      ...[...navigation.matchAll(/href:\s*"([^"\n]+)"/g)].map((match) =>
        pathname(match[1]!),
      ),
      // The account shortcut lives in the shared header, and interviews is a retained redirect.
      "/admin/account",
      "/admin/interviews",
    ]);
    expect(destinations.size).toBeGreaterThan(30);
    for (const destination of destinations) {
      const exactGuide = helpArticles.some(
        (article) => pathname(article.route) === destination,
      );
      const aliasGuides = aliases[destination];
      expect(exactGuide || !!aliasGuides?.length, destination).toBe(true);
      for (const slug of aliasGuides ?? []) {
        expect(
          helpArticles.some((article) => article.slug === slug),
          `${destination}: ${slug}`,
        ).toBe(true);
      }
    }
  });

  it("keeps every walkthrough visual and prevents public links to management screenshots", () => {
    const hasBakedScreenshots = helpScreenshots.length > 0;
    for (const article of helpArticles) {
      const steps = article.steps.filter((step) => step.screenshot);
      expect(steps.length, article.slug).toBeGreaterThan(0);
      for (const step of steps) {
        for (const { id, view } of getStepCaptureViews(step)) {
          expect(id, article.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
          if (article.audience === "public") {
            expect(id, article.slug).not.toMatch(/^admin-/);
          }
          const matchingScreenshots = helpScreenshots.filter(
            (item) => item.id === id,
          );
          if (hasBakedScreenshots) {
            expect(
              matchingScreenshots.length,
              `${article.slug}: ${id}`,
            ).toBeGreaterThan(0);
          }
          const calloutSets =
            matchingScreenshots.length > 0
              ? matchingScreenshots.map((shot) =>
                  getStepCallouts(stepForCaptureView(step, view), shot),
                )
              : [stepForCaptureView(step, view).callouts ?? []];
          // Field labels can be a complete single character, such as 名 or 姓.
          // Use the rendering schema; guide prose retains its stricter check.
          for (const callouts of calloutSets) {
            expect(
              () => validateHelpCallouts(callouts),
              `${id}: callouts`,
            ).not.toThrow();
          }
          if (article.audience === "public") {
            // Public onboarding explains the resulting participant workspace too.
            // Keep those synthetic examples explicit; management screens remain
            // outside the public guide asset allowlist.
            const publicOutcomeRoles: Record<string, string[]> = {
              "use-help-catalogue-step-1": ["STUDENT"],
              "request-tutoring-step-4": ["STUDENT"],
              "register-viewer-step-3": ["VIEWER"],
              "sign-in-recover-step-4": ["SUSPENDED"],
              "accept-invitation-step-4": [
                "STUDENT",
                "TUTOR",
                "CREW",
                "VIEWER",
              ],
            };
            const allowedRoles = [
              "GUEST",
              "PUBLIC",
              ...(article.slug === "use-school-report-link"
                ? ["SCHOOL_RECIPIENT"]
                : []),
              ...(publicOutcomeRoles[id.replace(/-view-\d+$/, "")] ?? []),
            ];
            // Capture receipts retain the camera's original role spelling.
            for (const locale of ["en", "zh"] as const) {
              const shot = getHelpScreenshot(id, locale);
              if (!shot) continue;
              const role = shot.role.toUpperCase();
              expect(
                allowedRoles,
                `${article.slug}: ${id} (${locale}) role`,
              ).toContain(role);
            }
          }
        }
      }
    }
  });

  it("binds screenshot records to real asset bytes and an explicit source revision", () => {
    expect(helpCaptureInfo.sourceRevision).toMatch(/^[a-f0-9]{40}$/);
    expect(helpCaptureInfo.releaseRef.trim().length).toBeGreaterThan(0);
    expect(Number.isFinite(Date.parse(helpCaptureInfo.capturedAt))).toBe(true);
    const keys = helpScreenshots.map((shot) => `${shot.id}:${shot.locale}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const shot of helpScreenshots) {
      expect(shot.file).toMatch(/^[a-z0-9-]+\.(en|zh)\.jpg$/);
      expect(shot.file.endsWith(`.${shot.locale}.jpg`), shot.id).toBe(true);
      expect(shot.route, shot.id).toMatch(/^\/(?!\/)/);
      expect(shot.role.trim().length, shot.id).toBeGreaterThan(0);
      expect(shot.viewport.width, shot.id).toBeGreaterThan(0);
      expect(shot.viewport.height, shot.id).toBeGreaterThan(0);
      expect(Number.isFinite(Date.parse(shot.capturedAt)), shot.id).toBe(true);
      const bytes = readFileSync(join("docs/guides/help/assets", shot.file));
      expect(createHash("sha256").update(bytes).digest("hex"), shot.id).toBe(
        shot.sha256,
      );
    }
  });

  it("distinguishes 7-day staff registration keys from 15-minute receipt invitations in accept-invitation (#1479)", () => {
    const article = helpArticles.find(
      (item) => item.slug === "accept-invitation",
    );
    expect(article).toBeDefined();
    const enExplanation = article!.explanation.map((e) => e.en).join("\n");
    const zhExplanation = article!.explanation.map((e) => e.zh).join("\n");
    const enTroubleshooting = article!.troubleshooting
      .map((item) => `${item.problem.en} ${item.solution.en}`)
      .join("\n");
    const zhTroubleshooting = article!.troubleshooting
      .map((item) => `${item.problem.zh} ${item.solution.zh}`)
      .join("\n");

    expect(enExplanation).toContain("7 days");
    expect(enExplanation).toContain("10 attempts");
    expect(enExplanation).toContain("15 minutes");
    expect(enExplanation).toContain("6 attempts");
    expect(enTroubleshooting).toContain("7 days");
    expect(enTroubleshooting).toContain("15 minutes");

    expect(zhExplanation).toContain("7 天");
    expect(zhExplanation).toContain("10 次");
    expect(zhExplanation).toContain("15 分钟");
    expect(zhExplanation).toContain("6 次");
    expect(zhTroubleshooting).toContain("7 天");
    expect(zhTroubleshooting).toContain("15 分钟");
  });

  it("documents signed-in registration paths across public signup guides in EN and ZH (#1493)", () => {
    const bySlug = (slug: string) => {
      const article = helpArticles.find((item) => item.slug === slug);
      expect(article, slug).toBeDefined();
      const en = [
        ...article!.steps.map((s) => `${s.title.en} ${s.body.en}`),
        ...article!.explanation.map((e) => e.en),
      ].join("\n");
      const zh = [
        ...article!.steps.map((s) => `${s.title.zh} ${s.body.zh}`),
        ...article!.explanation.map((e) => e.zh),
      ].join("\n");
      return { en, zh };
    };

    const tutee = bySlug("request-tutoring");
    expect(tutee.en).toContain("Submit tutoring request");
    expect(tutee.en).toContain("Use saved account availability");
    expect(tutee.en).toContain("/onboarding/email");
    expect(tutee.zh).toContain("提交辅导申请");
    expect(tutee.zh).toContain("使用账号已保存的可用时间");
    expect(tutee.zh).toContain("/onboarding/email");

    const crew = bySlug("apply-crew");
    expect(crew.en).toContain("Submit crew application");
    expect(crew.en).toContain("Activate Crew access");
    expect(crew.zh).toContain("提交巡查队申请");
    expect(crew.zh).toContain("启用巡查队权限");

    const viewer = bySlug("register-viewer");
    expect(viewer.en).toContain("Return to workspace");
    expect(viewer.en).toContain("Sign out to register a Viewer account");
    expect(viewer.zh).toContain("返回工作区");
    expect(viewer.zh).toContain("退出以注册观察员账号");

    const tutor = bySlug("apply-tutor");
    expect(tutor.en).toContain("Start tutoring");
    expect(tutor.en).toContain("automatically");
    expect(tutor.zh).toContain("开始参与辅导");
    expect(tutor.zh).toContain("自动添加");
  });
});
