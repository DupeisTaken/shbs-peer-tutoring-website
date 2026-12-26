import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

import en from "../../messages/en.json";
import zh from "../../messages/zh.json";
import { BUNDLED_POLICIES } from "../../prisma/policies";
import { getHomeOverrides } from "~/server/home/content";
import { formatNotificationEvent } from "~/lib/notification-events";
import {
  historyInvitationEmailCopy,
  interviewScheduledEmailCopy,
  invitationEmailCopy,
  invitationVerificationEmailCopy,
  signupAppealEmailCopy,
  tutoringSignupEmailCopy,
} from "~/server/email/direct-email-copy";
import {
  historyInvitationScope,
  invitationPurpose,
  verificationSubjectLabels,
} from "~/server/email/required-notice-details";
import { sessionPlanningNoticeCopy } from "~/server/session-planning-notice-copy";
import { accountChangeDetail } from "~/server/email/notification-policy";
import { notificationEmailContent } from "~/server/email/notification-copy";
import { accountRequirementsEmailCopy } from "~/server/email/account-requirements-copy";
import { weeklyScheduleEmailCopy } from "~/server/email/weekly-schedule-copy";
import { requestNoticeEmailCopy } from "~/server/email/request-notice-copy";
import { renderEmail } from "~/server/email/template";

describe("Chinese peer roles", () => {
  it("uses the chosen glossary across the catalog and retains genuine school references", () => {
    expect(zh.admin.users.roles.TUTOR).toBe("辅导伙伴");
    expect(zh.admin.users.roles.STUDENT).toBe("学习伙伴");
    expect(zh.signupFields.tutor).toBe("辅导伙伴报名");
    expect(zh.signupFields.tutee).toBe("学习伙伴报名");
    const catalog = JSON.stringify(zh);
    expect(catalog).not.toMatch(/导师|辅导员|学员|授课|在职/);
    expect(catalog).toContain("学生家长、数学教师");
    expect(zh.workflows.schoolDay).toContain("上课日");
    expect(zh.workflows.calendarHelp).toContain("上课日");
  });

  it.each([0, 1, 2, 12])(
    "renders Chinese role plurals and names for %i participants",
    (count) => {
      const t = createTranslator({
        locale: "zh",
        messages: {
          admin: { tutorRequests: zh.admin.tutorRequests },
          landing: { intro: zh.landing.intro },
        },
      });
      expect(t("admin.tutorRequests.affected", { count })).toBe(
        `影响 ${count} 名学习伙伴`,
      );
      expect(
        t("admin.tutorRequests.requeuePrompt", { name: "小林", count }),
      ).toBe(`将与 小林 配对的 ${count} 名学习伙伴重新加入待分配队列？`);
      expect(t("landing.intro", { appTitle: "校园互助" })).toContain(
        "校园互助",
      );
    },
  );

  it("introduces both roles as peers in English and Chinese", () => {
    expect(en.landing.intro).toContain("tutors and tutees are fellow students");
    expect(zh.landing.intro).toContain("辅导伙伴（Tutor）与学习伙伴（Tutee）");
    expect(zh.landing.intro).toContain("都是一起学习、相互支持的同学");
    expect(zh.landing.features.students.title).toBe("面向学习伙伴");
    expect(zh.landing.features.tutors.title).toBe("面向辅导伙伴");
    expect(en.landing.features.students.body).toContain("fellow students");
    expect(en.landing.features.tutors.body).toContain("peers");
  });

  it("keeps Chinese draft policy headings and referenced entry labels consistent", () => {
    for (const [slug, role] of [
      ["tutor-policy", "辅导伙伴"],
      ["tutee-policy", "学习伙伴"],
    ]) {
      const policy = BUNDLED_POLICIES.find(
        (p) => p.slug === slug && p.locale === "zh",
      )!;
      expect(policy.title).toBe(`SHBS 同伴辅导项目${role}政策`);
      // The draft may describe participants as students; role names stay peer-oriented.
      expect(policy.body).not.toMatch(/导师|辅导员|学员|授课|在职/);
      if (slug === "tutee-policy") {
        expect(policy.body).toContain(zh.components.userMenu.enterTutee);
      } else {
        expect(policy.body).toContain(zh.landing.nav.becomeTutor);
      }
    }
  });

  it("uses the same glossary in newly generated Chinese workflow notifications", () => {
    // Typed workflow emitters no longer embed Chinese text in server source.
    // Verify the actual shared formatter that supplies current UI/email copy.
    const translate = createTranslator({
      locale: "zh",
      messages: { notificationEvents: zh.notificationEvents },
      namespace: "notificationEvents",
    });
    const copy = formatNotificationEvent(
      "student_schedule_review_pending",
      {},
      "zh",
      translate,
    )!;
    expect(`${copy.title} ${copy.body}`).toContain("辅导伙伴");
    expect(JSON.stringify(zh.notificationEvents)).not.toMatch(
      /导师|辅导员|学员|学生/,
    );
    // Direct workflow prose now lives in pure copy builders, rather than the
    // survey service. Check delivered wording so extraction cannot weaken this contract.
    const invitation = invitationVerificationEmailCopy({
      locale: "zh",
      code: "0012",
      purpose: invitationPurpose("TUTOR"),
      deadline: {
        at: new Date("2026-11-10T08:00:00Z"),
        timeZone: "Asia/Shanghai",
      },
    });
    const history = historyInvitationEmailCopy({
      locale: "zh",
      exact: true,
      url: "https://school.example.test/history",
      scope: historyInvitationScope([{ kind: "TUTOR" }, { kind: "TUTEE" }]),
    });
    const signup = tutoringSignupEmailCopy({
      locale: "zh",
      code: "0012",
      url: "https://school.example.test/signup",
    });
    for (const direct of [invitation, history, signup])
      expect(`${direct.subject} ${direct.text}`).not.toMatch(
        /导师|辅导员|学员|学生/,
      );
    expect(invitation.text).toContain("辅导伙伴");
    expect(history.text).toContain("辅导伙伴");
    expect(history.text).toContain("学习伙伴");
  });

  it("keeps Chinese email copy builders free of formal 您, 账户, legacy role terms, and 私密支持", () => {
    const forbidden = /您|账户|导师|辅导员|学员|值勤|执勤|工作组|私密支持/;
    const samples: string[] = [];
    const deadline = {
      at: new Date("2026-11-10T08:00:00Z"),
      timeZone: "Asia/Shanghai",
    };
    const url = "https://school.example.test/action";
    for (const kind of [
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "TUTOR",
      "CREW",
      "TUTEE",
      "VIEWER",
      "HISTORY",
      "UNKNOWN",
    ]) {
      const purpose = invitationPurpose(kind);
      const verify = invitationVerificationEmailCopy({
        locale: "zh",
        code: "0012",
        purpose,
        deadline,
        url,
      });
      const invite = invitationEmailCopy({
        locale: "zh",
        code: "A2B3C",
        purpose,
        deadline,
        url,
      });
      samples.push(
        verify.subject,
        verify.text,
        verify.presentation.preview ?? "",
        invite.subject,
        invite.text,
        invite.presentation.preview ?? "",
      );
    }
    for (const kind of ["INVALID_FLAGGED", "APPEAL_ACCEPTED", "APPEAL_REJECTED"] as const) {
      const appeal = signupAppealEmailCopy({
        kind,
        appealUrl: url,
        actionUrl: url,
        locale: "zh",
      });
      samples.push(appeal.subject, appeal.text, appeal.presentation.preview ?? "");
    }
    for (const rescheduled of [false, true]) {
      const interview = interviewScheduledEmailCopy({
        startsAt: deadline.at,
        timeZone: deadline.timeZone,
        rescheduled,
        locale: "zh",
      });
      samples.push(interview.subject, interview.text, interview.presentation.preview ?? "");
    }
    for (const label of Object.values(verificationSubjectLabels)) {
      samples.push(label.zh);
    }
    const signup = tutoringSignupEmailCopy({
      locale: "zh",
      code: "0012",
      url,
      deadline,
      legacy: true,
      verificationDue: deadline,
    });
    samples.push(signup.subject, signup.text, signup.presentation.preview ?? "");
    const sessionEvents = [
      "suggestion",
      "schedule_updated",
      "proposed",
      "countered",
      "response_accepted",
      "response_autoaccepted",
      "accepted",
      "autoaccepted",
      "split_requested",
      "split",
      "cancelled",
      "expired",
      "deadline_missed",
      "stale",
    ];
    for (const event of sessionEvents) {
      const copy = sessionPlanningNoticeCopy(
        event,
        { isActionable: true, timeZone: "Asia/Shanghai" },
        false,
        "zh",
      );
      samples.push(
        copy.subject,
        copy.text,
        copy.presentation.preview ?? "",
        copy.presentation.eyebrow ?? "",
      );
    }
    for (const event of ["proposed", "response_accepted", "response_autoaccepted", "cancellation_rejected"] as const) {
      const copy = sessionPlanningNoticeCopy(
        event,
        { kind: "CANCEL", isActionable: true, timeZone: "Asia/Shanghai" },
        false,
        "zh",
      );
      samples.push(
        copy.subject,
        copy.text,
        copy.presentation.preview ?? "",
        copy.presentation.eyebrow ?? "",
      );
    }
    const secDetail = accountChangeDetail("security_changed", {
      changedFields: ["password", "twoFactorEnabled", "twoFactorDisabled"],
    });
    const infoDetail = accountChangeDetail("information_changed", {
      changedFields: [
        "name",
        "firstName",
        "lastName",
        "preferredName",
        "username",
        "alternativeNames",
        "role",
        "suspended",
        "reinstated",
        "tutorAccessRevoked",
        "tutorAccessRestored",
        "tuteeAdded",
        "tuteeRemoved",
        "translationEnabled",
        "translationDisabled",
        "crewStatus",
      ],
    });
    samples.push(secDetail?.zh ?? "", infoDetail?.zh ?? "");
    const notif = notificationEmailContent({
      locale: "zh",
      event: "security_changed",
      context: { changedFields: ["password"] },
      createdAt: new Date("2026-11-09T01:30:00Z"),
      timeZone: "Asia/Shanghai",
      category: "security",
      link: url,
    });
    samples.push(
      notif.subject,
      notif.text,
      notif.presentation.preview ?? "",
      notif.presentation.eyebrow ?? "",
    );
    const reqNotice = requestNoticeEmailCopy(
      {
        id: "r1",
        createdAt: new Date("2026-11-08T02:00:00Z"),
        requestKind: "survey",
        requestInvalid: true,
        requestSubmittedAt: new Date("2026-11-07T16:30:00Z"),
        requestTimeZone: "Asia/Shanghai",
        requestReason: null,
      },
      false,
      url,
      "zh",
    );
    samples.push(reqNotice.subject, reqNotice.text, reqNotice.presentation.preview ?? "");
    const accountReq = accountRequirementsEmailCopy({
      missingFields: ["username", "academics"],
      missingPolicies: ["tutor-policy", "tutee-policy"],
      link: url,
      createdAt: new Date("2026-12-14T04:00:00Z"),
      timeZone: "Asia/Shanghai",
      locale: "zh",
    });
    samples.push(
      accountReq.subject,
      accountReq.text,
      accountReq.presentation.preview ?? "",
      accountReq.presentation.eyebrow ?? "",
    );
    for (const roleScope of ["tutor", "tutee", "both"] as const) {
      const weekly = weeklyScheduleEmailCopy({
        weekStartDate: "2026-12-21",
        weekEndDate: "2026-12-27",
        roleScope,
        items: [
          {
            id: "cohort:1:tutor",
            kind: "tutoring",
            role: roleScope === "tutee" ? "tutee" : "tutor",
            date: "2026-12-21",
            startsAt: "2026-12-21T07:30:00.000Z",
            endsAt: "2026-12-21T08:15:00.000Z",
            title: "Mathematics",
            partnerLabel: "小林",
            location: { online: false, roomName: "204" },
            tag: "rescheduled",
          },
          ...(roleScope === "both"
            ? [
                {
                  id: "cohort:2:tutee",
                  kind: "tutoring" as const,
                  role: "tutee" as const,
                  date: "2026-12-22",
                  startsAt: "2026-12-22T07:30:00.000Z",
                  endsAt: "2026-12-22T08:15:00.000Z",
                  title: "Physics",
                  partnerLabel: "小陈",
                  location: { online: true, roomName: null },
                  tag: "extra" as const,
                },
              ]
            : []),
        ],
        calendarNotices: [
          {
            kind: "school_day_override",
            date: "2026-12-23",
            isSchoolDay: true,
            timetableWeekday: 1,
          },
        ],
        pendingRescheduleCount: 1,
        link: url,
        createdAt: new Date("2026-12-20T08:00:00Z"),
        timeZone: "Asia/Shanghai",
        locale: "zh",
        unsubscribeUrl: url,
      });
      samples.push(
        weekly.subject,
        weekly.text,
        weekly.presentation.preview ?? "",
        weekly.presentation.eyebrow ?? "",
      );
    }
    const rendered = renderEmail({
      brand: "SHBS",
      subject: "测试",
      text: "内容",
      presentation: { locale: "zh", action: { label: "继续", url } },
    });
    samples.push(rendered);
    for (const sample of samples) expect(sample).not.toMatch(forbidden);
  });
});

describe("peer introduction publication boundaries", () => {
  it("keeps stored homepage copy and leaves absent slots to the bundled defaults", async () => {
    const client = {
      homeContent: {
        findMany: async () => [
          { key: "intro", locale: "en", value: "Published English" },
          { key: "intro", locale: "zh", value: "学校已审核的介绍" },
        ],
      },
    } as unknown as Parameters<typeof getHomeOverrides>[0];
    expect(await getHomeOverrides(client, "zh")).toEqual({
      intro: "学校已审核的介绍",
    });
    expect(await getHomeOverrides(client, "en")).toEqual({
      intro: "Published English",
    });
    expect(await getHomeOverrides(client, "fr")).toEqual({});
  });

  it("seeds an About page with coherent peer introductions, role cards and actions in both languages", () => {
    // Read only the literal content declaration: importing the seed would execute database writes.
    const source = ts.createSourceFile(
      "seed.ts",
      readFileSync(new URL("../../prisma/seed.ts", import.meta.url), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    let literal = "";
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === "SUBPAGES"
      )
        literal = node.initializer!.getText(source);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(literal).not.toBe("");
    const pages = runInNewContext(
      `(${literal})`,
      {},
      { timeout: 1000 },
    ) as Array<{
      slug: string;
      title: Record<string, string>;
      blocks: Array<{
        id: string;
        text?: Record<string, string>;
        columns?: Array<Array<{ text: Record<string, string> }>>;
        buttons?: Array<{ label: Record<string, string>; href: string }>;
      }>;
    }>;
    const about = pages.find((page) => page.slug === "about")!;
    expect(about.title.zh).toBe("关于同伴辅导项目");
    const intro = about.blocks.find(
      (block) => block.id === "about-intro",
    )!.text!;
    expect(intro.en).toContain("Tutors and tutees are fellow students");
    expect(intro.zh).toContain("辅导伙伴（Tutor）与学习伙伴（Tutee）");
    const cards = about.blocks.find(
      (block) => block.id === "about-cols",
    )!.columns!;
    expect(cards[0]![0]!.text.zh).toContain("面向学习伙伴");
    expect(cards[1]![0]!.text.zh).toContain("面向辅导伙伴");
    const buttons = about.blocks.find(
      (block) => block.id === "about-cta",
    )!.buttons!;
    expect(buttons.map((button) => [button.href, button.label.zh])).toEqual([
      ["/tutee", "申请同伴辅导"],
      ["/tutor", "成为辅导伙伴"],
    ]);
  });
});
