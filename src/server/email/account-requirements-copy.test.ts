import { describe, expect, it } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { accountRequirementsEmailCopy } from "./account-requirements-copy";
import { renderEmail } from "./template";

const createdAt = new Date("2026-12-14T04:00:00.000Z");
const link = "https://school.example.test/signin?callbackUrl=%2Fdashboard";

describe("accountRequirementsEmailCopy", () => {
  it("renders English copy when both profile fields and policies are missing", () => {
    const copy = accountRequirementsEmailCopy({
      missingFields: ["preferredSessions", "username", "academics"],
      missingPolicies: ["tutor-policy", "tutee-policy"],
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
    });

    expect(copy.subject).toContain("account information and policy confirmation");
    expect(copy.text).toContain(`- ${en.profileCompletion.sections.username}`);
    expect(copy.text).toContain(`- ${en.profileCompletion.sections.academics}`);
    expect(copy.text).toContain(
      `- ${en.profileCompletion.sections.preferredSessions}`,
    );
    expect(copy.text).toContain("- Tutee Policy");
    expect(copy.text).toContain("- Tutor Policy");
    expect(copy.text).toContain("Monday at 12:00 PM");
    expect(copy.text).toContain(link);
    expect("unsubscribeUrl" in copy.presentation).toBe(false);
    expect(copy.presentation.action).toEqual({
      label: "Sign in to complete",
      url: link,
    });

    const html = renderEmail({
      brand: "SHBS Peer Tutoring",
      subject: copy.subject,
      text: copy.text,
      presentation: copy.presentation,
    });
    expect(html).toContain("ACCOUNT ACTION REQUIRED");
    expect(html).toContain("Sign in to complete");
    expect(html).not.toContain("Unsubscribe");
  });

  it("renders Chinese copy aligned with UI terminology", () => {
    const copy = accountRequirementsEmailCopy({
      missingFields: ["name", "availability"],
      missingPolicies: ["tutor-policy"],
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "zh",
    });

    expect(copy.subject).toContain("请完善账号信息并确认政策");
    expect(copy.text).toContain(`- ${zh.profileCompletion.sections.name}`);
    expect(copy.text).toContain(
      `- ${zh.profileCompletion.sections.availability}`,
    );
    expect(copy.text).toContain(`- ${zh.policyHistory.tutorPolicy}`);
    expect(copy.text).toContain("每周一中午 12:00");
    expect(copy.presentation.eyebrow).toBe("账号待完善");
    expect("unsubscribeUrl" in copy.presentation).toBe(false);
  });

  it("adapts subject and sections when only profile info or only policies are missing", () => {
    const fieldsOnly = accountRequirementsEmailCopy({
      missingFields: ["username"],
      missingPolicies: [],
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
    });
    expect(fieldsOnly.subject).toContain("required account information");
    expect(fieldsOnly.text).toContain("Missing account information:");
    expect(fieldsOnly.text).not.toContain("Pending policy confirmation:");

    const policyOnly = accountRequirementsEmailCopy({
      missingFields: [],
      missingPolicies: ["tutee-policy"],
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "zh",
    });
    expect(policyOnly.subject).toContain("确认当前项目政策");
    expect(policyOnly.text).toContain("待确认的政策：");
    expect(policyOnly.text).not.toContain("缺少的账号信息：");
  });
});
