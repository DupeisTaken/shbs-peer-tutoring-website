import { describe, expect, it } from "vitest";
import {
  accountSetupGuideContent,
  accountSetupHandbookSummary,
  accountSetupHandbookTitle,
} from "./account-setup-content";
import type { HelpText } from "./types";

function isHelpText(value: unknown): value is HelpText {
  return (
    typeof value === "object" &&
    value !== null &&
    "en" in value &&
    "zh" in value &&
    typeof (value as HelpText).en === "string" &&
    typeof (value as HelpText).zh === "string"
  );
}

function collectHelpTexts(value: unknown, path = "root"): { path: string; text: HelpText }[] {
  if (isHelpText(value)) return [{ path, text: value }];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectHelpTexts(item, `${path}[${index}]`));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, child]) =>
      collectHelpTexts(child, `${path}.${key}`),
    );
  }
  return [];
}

describe("account-setup handbook content (#1269, #1270)", () => {
  const entries = [
    { path: "title", text: accountSetupHandbookTitle },
    { path: "summary", text: accountSetupHandbookSummary },
    ...collectHelpTexts(accountSetupGuideContent, "content"),
  ];
  const allEn = entries.map((e) => e.text.en).join("\n");
  const allZh = entries.map((e) => e.text.zh).join("\n");

  it("populates non-empty EN and ZH copy for every bilingual field", () => {
    expect(entries.length).toBeGreaterThan(50);
    for (const { path, text } of entries) {
      expect(text.en.trim().length, `${path}.en`).toBeGreaterThan(0);
      expect(text.zh.trim().length, `${path}.zh`).toBeGreaterThan(0);
    }
  });

  it("distinguishes 7-day/10-attempt admission & staff codes from 15-minute/6-attempt self-service receipts (#1269)", () => {
    const greenCard = accountSetupGuideContent.section1.codeTypes[0];
    expect(greenCard.id).toBe("green");
    expect(greenCard.ttlAndLimits.en).toContain("7-day");
    expect(greenCard.ttlAndLimits.en).toContain("10 attempts");
    expect(greenCard.ttlAndLimits.en).toContain("15-minute");
    expect(greenCard.ttlAndLimits.en).toContain("6 attempts");
    expect(greenCard.ttlAndLimits.zh).toContain("7 天");
    expect(greenCard.ttlAndLimits.zh).toContain("10 次");
    expect(greenCard.ttlAndLimits.zh).toContain("15 分钟");
    expect(greenCard.ttlAndLimits.zh).toContain("6 次");

    const tutorStep4 = accountSetupGuideContent.section2.onboardingSteps.find(
      (step) => step.step === "04",
    );
    expect(tutorStep4).toBeDefined();
    expect(tutorStep4?.detail.en).toContain("7 days");
    expect(tutorStep4?.detail.en).toContain("10 attempts");
    expect(tutorStep4?.detail.en).not.toContain("15 minutes");
    expect(tutorStep4?.detail.en).not.toContain("6 attempts");
    expect(tutorStep4?.detail.zh).toContain("7 天");
    expect(tutorStep4?.detail.zh).toContain("10 次");
    expect(tutorStep4?.detail.zh).not.toContain("15 分钟");
    expect(tutorStep4?.detail.zh).not.toContain("6 次");
  });

  it("documents /tutor-signup direct submission and /student?view=support disciplinary card appeals (#1270)", () => {
    const tutorStep1 = accountSetupGuideContent.section2.onboardingSteps.find(
      (step) => step.step === "01",
    );
    expect(tutorStep1).toBeDefined();
    expect(tutorStep1?.detail.en).not.toMatch(/4-digit/i);
    expect(tutorStep1?.detail.en).toContain("/register-account");
    expect(tutorStep1?.detail.zh).not.toContain("4 位");
    expect(tutorStep1?.detail.zh).toContain("/register-account");

    const tuteeCard = accountSetupGuideContent.section3.roles[0];
    expect(tuteeCard?.role.en).toBe("Tutee");
    const tuteeEn = tuteeCard?.steps.map((s) => s.en).join("\n") ?? "";
    const tuteeZh = tuteeCard?.steps.map((s) => s.zh).join("\n") ?? "";
    expect(tuteeEn).toContain("/student?view=support");
    expect(tuteeEn).toContain("5 school days");
    expect(tuteeEn).toContain("/tutee-signup/appeal");
    expect(tuteeEn).toContain("/student?view=requests");
    expect(tuteeEn).toContain("/request-appeal");
    expect(tuteeEn).toContain("90-day");
    expect(tuteeEn).not.toContain("appeal window via your private email link");
    expect(tuteeZh).toContain("/student?view=support");
    expect(tuteeZh).toContain("5 个上学日");
    expect(tuteeZh).toContain("/tutee-signup/appeal");
    expect(tuteeZh).toContain("/student?view=requests");
    expect(tuteeZh).toContain("/request-appeal");
    expect(tuteeZh).toContain("90 天");
    expect(tuteeZh).not.toContain("通过邮件私密链接在 5 个上学日内申诉");
  });

  it("contains zero raw internal component, model, or enum identifiers (#1269, #1270)", () => {
    const forbiddenPatterns: RegExp[] = [
      /\bProfileCompletionGate\b/,
      /\bRegistrationCode\b/,
      /\bAccountInvitation\b/,
      /\bHttpOnly\b/,
      /\bREPORTED\b/,
      /\bGRADUATED\b/,
      /\bNOT_APPLICABLE\b/,
      /\bOPTED_OUT\b/,
      /\bPENDING\b/,
      /\bACTIVE\b/,
      /\bPRESENT\b/,
    ];
    for (const pattern of forbiddenPatterns) {
      expect(allEn, `EN matched ${pattern}`).not.toMatch(pattern);
      expect(allZh, `ZH matched ${pattern}`).not.toMatch(pattern);
    }
  });
});
