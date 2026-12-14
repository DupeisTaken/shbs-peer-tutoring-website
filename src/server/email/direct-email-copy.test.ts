// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  codeEmailCopy,
  codeValidityPhrasing,
  emailDeadline,
  historyInvitationEmailCopy,
  interviewScheduledEmailCopy,
  invitationEmailCopy,
  invitationVerificationEmailCopy,
  linkedEmailCopy,
  signupAppealEmailCopy,
  tutoringSignupEmailCopy,
} from "./direct-email-copy";
import {
  historyInvitationScope,
  invitationPurpose,
} from "./required-notice-details";
import { renderEmail } from "./template";

const deadline = {
  at: new Date("2026-11-09T23:30:00.000Z"),
  timeZone: "Asia/Shanghai",
};
const url = "https://school.example/continue?token=synthetic";
const purpose = { en: "read-only Viewer access", zh: "只读观察员权限" };

describe("direct delivery copy", () => {
  it("shows the full verification code once in HTML while preserving code, instructions and URL in plain text", () => {
    const copy = codeEmailCopy({
      subject: "Verify your email / 验证邮箱",
      code: "0012",
      body: "Enter this code to continue. Expires in 10 minutes.\n输入验证码以继续，10 分钟内有效。",
      action: { label: "Continue / 继续", url },
    });
    const doc = new DOMParser().parseFromString(
      renderEmail({ brand: "School", ...copy }),
      "text/html",
    );
    expect(doc.querySelectorAll(".code")).toHaveLength(1);
    expect(doc.querySelector(".code")?.textContent).toBe("0012");
    expect(doc.body.textContent?.split("0012")).toHaveLength(2);
    expect(copy.text.split("0012")).toHaveLength(2);
    expect(copy.text).toContain(copy.presentation.body);
    expect(copy.text).toContain(url);
    expect(copy.presentation.body).not.toContain(url);
    expect(doc.querySelector(".body")?.textContent).toContain("10 分钟内有效");
  });

  it("formats each selected language in the program timezone across a UTC date boundary", () => {
    const text = emailDeadline(deadline);
    expect(text).toContain("November 10, 2026");
    expect(text).toContain("7:30 AM");
    expect(text).not.toMatch(/\p{Script=Han}/u);
    const chinese = emailDeadline(deadline, undefined, "zh");
    expect(chinese).toContain("2026年11月10日");
    expect(chinese).toContain("07:30");
    expect(chinese).not.toContain("November");
    expect(text).toContain("Asia/Shanghai");
    expect(text).not.toContain(deadline.at.toISOString());
  });

  it("preserves an outstanding legacy verification code without calling it four digits", () => {
    const copy = codeEmailCopy({
      subject: "Verify email",
      code: "AB01CD",
      body: "Enter the full code shown.",
    });
    expect(copy.text).toContain("is AB01CD.");
    expect(copy.text).not.toContain("4 digits");
    expect(copy.text).not.toContain("4 位数字");
    expect(copy.presentation.code).toBe("AB01CD");
  });

  it("keeps invitation mailbox verification direct and separate from access acceptance", () => {
    const copy = invitationVerificationEmailCopy({
      code: "0012",
      purpose,
      deadline,
      url,
    });
    for (const content of [copy.text, copy.presentation.body]) {
      expect(content).toContain("verify your email and view your");
      expect(content).toContain("confirm any changes on the next screen");
      expect(content).toContain(
        "sign in with your current password and keep your existing roles",
      );
      expect(content).toContain(
        emailDeadline(deadline, { en: "Code expires", zh: "验证码有效期至" }),
      );
    }
    expect(copy.text).toContain(purpose.en);
    expect(copy.subject).toBe("Verify Email for Invitation");
    expect(copy.subject).not.toContain(purpose.zh);
  });

  it.each(["A2B3C", "012345ABCDEF"])(
    "retains complete invitation %s and its correct entry guidance",
    (code) => {
      const copy = invitationEmailCopy({ code, purpose, deadline, url });
      expect(copy.presentation.code).toBe(code);
      expect(copy.presentation.codePurpose).toBe("invitation");
      expect(copy.text).toContain(code);
      expect(copy.presentation.body).not.toContain(code);
      expect(copy.presentation.body).toContain(
        code.length === 5 ? "5 letters and numbers" : "Previously issued code",
      );
      expect(copy.presentation.body).toContain("existing roles won't be replaced");
      expect(copy.presentation.body).toContain(
        emailDeadline(deadline, {
          en: "Invitation expires",
          zh: "邀请有效期至",
        }),
      );
    },
  );

  it.each([
    ["TUTOR", "Tutor Invitation", "辅导伙伴邀请"],
    ["ADMIN", "Admin Invitation", "管理员邀请"],
    ["COORDINATOR", "Coordinator Invitation", "协调员邀请"],
    ["HEAD", "Head Invitation", "负责人邀请"],
    ["CREW", "Crew Invitation", "巡查成员邀请"],
  ] as const)(
    "builds five-character %s invitation emails with direct register links in EN and ZH",
    (kind, expectedEn, expectedZh) => {
      const code = "A2B3C";
      const registerUrl = `https://school.example/register?code=${code}`;
      for (const locale of ["en", "zh"] as const) {
        const rolePurpose = invitationPurpose(kind);
        const copy = invitationEmailCopy({
          locale,
          code,
          purpose: rolePurpose,
          deadline,
          url: registerUrl,
        });
        expect(copy.subject).toBe(locale === "zh" ? expectedZh : expectedEn);
        expect(copy.presentation.body).toContain(rolePurpose[locale]);
        expect(copy.presentation.code).toBe(code);
        expect(copy.presentation.codePurpose).toBe("invitation");
        expect(copy.presentation.action?.url).toBe(registerUrl);
        expect(copy.text).toContain(code);
        expect(copy.text).toContain(registerUrl);
        expect(copy.presentation.body).toContain(
          locale === "zh" ? "5 位字母与数字" : "5 letters and numbers",
        );
      }
    },
  );

  it("keeps signup completion, original priority and verification deadline in both representations", () => {
    const copy = tutoringSignupEmailCopy({ code: "0012", url, deadline });
    for (const content of [copy.text, copy.presentation.body]) {
      expect(content).toContain("original place in line is kept");
      expect(content).toContain(
        "sign in or set up your account to confirm",
      );
      expect(content).toContain(
        emailDeadline(deadline, { en: "Code expires", zh: "验证码有效期至" }),
      );
    }
    expect(copy.presentation.action?.url).toBe(url);
  });

  it("preserves the legacy link lifetime, fixed disqualification deadline and account transition", () => {
    const copy = tutoringSignupEmailCopy({
      code: "0012",
      url,
      legacy: true,
      verificationDue: deadline,
    });
    expect(copy.presentation.body).toContain(
      "This code and link expire in 24 hours",
    );
    expect(copy.presentation.body).toContain(
      "permanently closed and any assignments released",
    );
    expect(copy.presentation.body).toContain("Requesting a new link does not extend it");
    expect(copy.presentation.body).toContain(
      "keeps your current password",
    );
    expect(copy.presentation.body).toContain("keeps your original submission time");
    expect(copy.text).toContain(
      emailDeadline(deadline, {
        en: "Verification deadline",
        zh: "验证截止时间",
      }),
    );
  });

  it("labels code expiry separately from the permanent request deadline", () => {
    const verificationDue = {
      ...deadline,
      at: new Date("2026-11-16T23:30:00.000Z"),
    };
    const copy = tutoringSignupEmailCopy({
      code: "0012",
      url,
      deadline,
      legacy: true,
      verificationDue,
    });
    for (const content of [copy.text, copy.presentation.body]) {
      expect(content).toContain("Code expires: November 10, 2026");
      expect(content).toContain("Verification deadline: November 17, 2026");
      expect(content.indexOf("Code expires")).toBeLessThan(
        content.indexOf("Verification deadline"),
      );
    }
  });

  it.each(["en", "zh"] as const)(
    "clamps code expiry copy to verificationDue and omits the 24-hour claim when less than 24h remain (%s, #1013)",
    (locale) => {
      const verificationDue = {
        at: new Date("2026-11-10T02:00:00.000Z"),
        timeZone: "Asia/Shanghai",
      };
      const laterCodeDeadline = {
        at: new Date("2026-11-11T00:00:00.000Z"),
        timeZone: "Asia/Shanghai",
      };
      const copy = tutoringSignupEmailCopy({
        locale,
        code: "0012",
        url,
        deadline: laterCodeDeadline,
        legacy: true,
        verificationDue,
      });
      const expectedCodeExpiry = emailDeadline(
        verificationDue,
        { en: "Code expires", zh: "验证码有效期至" },
        locale,
      );
      const expectedVerificationDue = emailDeadline(
        verificationDue,
        { en: "Verification deadline", zh: "验证截止时间" },
        locale,
      );
      for (const content of [copy.text, copy.presentation.body]) {
        expect(content).toContain(expectedCodeExpiry);
        expect(content).toContain(expectedVerificationDue);
        expect(content).not.toContain("24 hours");
        expect(content).not.toContain("24 小时");
      }
    },
  );

  it.each([true, false])(
    "preserves history scope and explicit claim without current participation (exact=%s)",
    (exact) => {
      const scope = historyInvitationScope([
        { kind: "TUTOR" },
        { kind: "TUTEE" },
        { kind: "TUTEE" },
      ]);
      const copy = historyInvitationEmailCopy({ scope, url, exact });
      for (const content of [copy.text, copy.presentation.body]) {
        expect(content).toContain(scope.en);
        expect(content).not.toContain(scope.zh);
        expect(content).toContain("email verification code");
        expect(content).toContain("view and claim these records");
        expect(content).toContain("7 days");
        expect(content).toContain("without changing your current participation");
      }
      expect(copy.presentation.action.label).toContain(
        "View historical records",
      );
      if (!exact)
        expect(copy.presentation.body).toContain("old email is no longer available");
    },
  );

  it("distinguishes appeal outcomes and preserves the priority consequence", () => {
    const accepted = signupAppealEmailCopy({ kind: "APPEAL_ACCEPTED" });
    const rejected = signupAppealEmailCopy({ kind: "APPEAL_REJECTED" });
    const flagged = signupAppealEmailCopy({
      kind: "INVALID_FLAGGED",
      appealUrl: url,
    });
    expect(
      new Set([accepted.subject, rejected.subject, flagged.subject]).size,
    ).toBe(3);
    expect(accepted.subject).toBe("Tutoring Appeal Accepted");
    expect(accepted.text).toContain("original place in line");
    expect(rejected.subject).toBe("Tutoring Appeal Rejected");
    expect(rejected.text).toContain("request has been closed");
    expect(rejected.text).toContain("rejoin the queue");
    expect(flagged.text).toContain("current signup period ends");
    expect(flagged.presentation.body).not.toContain(url);
    expect(flagged.text).toContain(url);
    expect(flagged.presentation).toHaveProperty("action", {
      label: "Submit an appeal",
      url,
    });
  });

  it("keeps an explicit action URL out of HTML prose without losing text-only navigation", () => {
    const copy = linkedEmailCopy({
      subject: "Reset password",
      body: "Reset within 60 minutes.",
      action: { label: "Reset password", url },
    });
    expect(copy.text).toContain(url);
    expect(copy.presentation.body).not.toContain(url);
    expect(copy.presentation.action.url).toBe(url);
  });

  it.each(["en", "zh"] as const)(
    "keeps every specific delivery in %s with matching HTML/text navigation and code",
    (locale) => {
      const samples = [
        invitationVerificationEmailCopy({
          code: "0012",
          purpose,
          deadline,
          url,
          locale,
        }),
        invitationEmailCopy({ code: "A2B3C", purpose, deadline, url, locale }),
        tutoringSignupEmailCopy({
          code: "0012",
          url,
          deadline,
          legacy: true,
          verificationDue: deadline,
          locale,
        }),
        historyInvitationEmailCopy({
          scope: { en: "Two reviewed records.", zh: "两份已审核记录。" },
          url,
          exact: false,
          locale,
        }),
        signupAppealEmailCopy({
          kind: "INVALID_FLAGGED",
          appealUrl: url,
          locale,
        }),
        signupAppealEmailCopy({ kind: "APPEAL_ACCEPTED", locale }),
        signupAppealEmailCopy({ kind: "APPEAL_REJECTED", locale }),
      ];
      for (const copy of samples) {
        const doc = new DOMParser().parseFromString(
          renderEmail({ brand: "School", ...copy }),
          "text/html",
        );
        expect(doc.documentElement.lang).toBe(locale);
        expect(copy.presentation.locale).toBe(locale);
        expect(doc.querySelector("h1")?.textContent).toBe(copy.subject);
        expect(doc.querySelector(".preheader")?.textContent).toBe(
          copy.presentation.preview,
        );
        expect(copy.presentation.preview).not.toBe(copy.subject);
        expect(copy.presentation.preview).not.toMatch(
          /0012|A2B3C|https:|synthetic/,
        );
        // HTML expresses paragraph and line breaks structurally. Recover only
        // those breaks so the assertion catches omitted, duplicated or reordered
        // prose without expecting literal newlines between DOM text nodes.
        const renderedParagraphs = [...doc.querySelectorAll(".body > p")].map(
          (paragraph) =>
            [...paragraph.childNodes]
              .map((node) =>
                node.nodeName === "BR" ? "\n" : (node.textContent ?? ""),
              )
              .join(""),
        );
        expect(renderedParagraphs).toEqual(
          copy.presentation.body
            .split(/\n\n+/)
            .map((paragraph) => paragraph.trim())
            .filter(Boolean),
        );
        expect(copy.text).toContain(copy.presentation.body);
        const action =
          "action" in copy.presentation ? copy.presentation.action : undefined;
        if (action) {
          expect(copy.text).toContain(action.url);
          expect(
            [...doc.querySelectorAll("a")].map((link) => link.href),
          ).toEqual([url, url]);
        }
        if (locale === "en") {
          expect(copy.text).not.toMatch(/\p{Script=Han}/u);
          expect(doc.body.textContent).not.toMatch(/\p{Script=Han}/u);
        } else {
          expect(copy.subject).toMatch(/\p{Script=Han}/u);
          expect(copy.text).not.toMatch(
            /Your email verification code|Enter this code|This reviewed invitation|Your appeal was/,
          );
        }
      }
      const paused = tutoringSignupEmailCopy({
        code: "0012",
        url,
        verificationDue: deadline,
        locale,
      });
      expect(paused.text).toContain(
        locale === "en"
          ? "Requesting a new link does not extend it"
          : "重新发送不会延长期限",
      );
    },
  );

  it.each(["en", "zh"] as const)(
    "does not infer %s generic previews from codes, private prose or token links",
    (locale) => {
      const code = codeEmailCopy({
        locale,
        subject: "PRIVATE SUBJECT",
        code: "0012",
        body: "PRIVATE REASON",
        action: { label: "Continue", url },
      });
      const linked = linkedEmailCopy({
        locale,
        subject: "PRIVATE SUBJECT",
        body: "PRIVATE REASON",
        action: { label: "Continue", url },
      });
      for (const copy of [code, linked]) {
        expect(copy.presentation.preview).not.toMatch(
          /PRIVATE|0012|https:|synthetic/,
        );
        expect(copy.presentation.preview).toMatch(
          locale === "en" ? /website/ : /网站/,
        );
      }
      const explicit = codeEmailCopy({
        locale,
        subject: "PRIVATE SUBJECT",
        code: "0012",
        body: "PRIVATE REASON",
        preview:
          locale === "en" ? "Finish mailbox verification." : "请完成邮箱验证。",
      });
      expect(explicit.presentation.preview).toBe(
        locale === "en" ? "Finish mailbox verification." : "请完成邮箱验证。",
      );
    },
  );

  it.each(["en", "zh"] as const)(
    "formats %s initial and rescheduled candidate interview emails in program timezone",
    (locale) => {
      const scheduled = interviewScheduledEmailCopy({
        startsAt: deadline.at,
        timeZone: deadline.timeZone,
        locale,
      });
      const rescheduled = interviewScheduledEmailCopy({
        startsAt: deadline.at,
        timeZone: deadline.timeZone,
        rescheduled: true,
        locale,
      });
      expect(scheduled.subject).toBe(
        locale === "zh"
          ? "辅导伙伴面试已安排"
          : "Tutor Interview Scheduled",
      );
      expect(rescheduled.subject).toBe(
        locale === "zh"
          ? "辅导伙伴面试时间已更新"
          : "Tutor Interview Rescheduled",
      );
      for (const copy of [scheduled, rescheduled]) {
        expect(copy.text).toContain("Asia/Shanghai");
        expect(copy.text).not.toContain(deadline.at.toISOString());
        expect(copy.text).not.toMatch(/授课|在职/);
        expect(copy.presentation.body).toContain(
          locale === "zh" ? "2026年11月10日" : "November 10, 2026",
        );
      }
    },
  );

  it("formats codeValidityPhrasing accurately across minutes, singular minute, seconds, and sub-second bounds without overstating", () => {
    const now = new Date("2026-10-15T10:00:00.000Z");
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 10 * 60_000), "en"),
    ).toEqual({ within: "within 10 minutes", expiresIn: "expires in 10 minutes" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 10 * 60_000), "zh"),
    ).toEqual({ within: "请在 10 分钟内", expiresIn: "10 分钟内有效" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 90_000), "en"),
    ).toEqual({ within: "within 1 minute", expiresIn: "expires in 1 minute" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 45_000), "en"),
    ).toEqual({ within: "within 45 seconds", expiresIn: "expires in 45 seconds" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 45_000), "zh"),
    ).toEqual({ within: "请在 45 秒内", expiresIn: "45 秒内有效" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 1_500), "en"),
    ).toEqual({ within: "within 1 second", expiresIn: "expires in 1 second" });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 500), "en"),
    ).toEqual({
      within: "in under 1 second",
      expiresIn: "expires in less than 1 second",
    });
    expect(
      codeValidityPhrasing(now, new Date(now.getTime() + 500), "zh"),
    ).toEqual({
      within: "请在不到 1 秒内",
      expiresIn: "有效期不足 1 秒",
    });
  });
});
