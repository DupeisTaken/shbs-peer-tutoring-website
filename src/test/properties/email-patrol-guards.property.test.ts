import { createTRPCReact } from "@trpc/react-query";
import { TRPCError } from "@trpc/server";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import { appRouter, type AppRouter } from "~/server/api/root";
import type { EmailLocale } from "~/lib/email-locale";
import { notificationEvents } from "~/lib/notification-events";
import {
  notificationAttendanceStatus,
  notificationCard,
  notificationInstant,
  notificationLabel,
  notificationList,
  notificationSchedule,
} from "~/lib/notification-facts";
import { roomBlockReview } from "~/lib/room-block-review";
import {
  trpcProcedureKey,
  trpcQueryKey,
  trpcRouterPredicate,
} from "~/lib/trpc-query-key";
import {
  UsernameSnapshotConflict,
  isSerializationFailure,
  retryUsernameSnapshot,
} from "~/server/auth/username-snapshot";
import { assertObservedTimes } from "~/server/crew/observation-time";
import {
  MATCH_GRACE_MIN,
  patrolOverlapsSessionWindow,
  resolveMergedSurvivorId,
} from "~/server/crew/flags";
import {
  isUnreviewedUncertainDelivery,
  normalizeAcknowledgeDeliveryIds,
  UNCERTAIN_REVIEW_BATCH_LIMIT,
} from "~/server/email/uncertain-review";
import {
  parseProgramDateTime,
  programDateKey,
  programMinuteOfDay,
} from "~/lib/program-time";
import {
  nextCalendarDate,
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import {
  computeNextRecurringReminderWakeMs,
  emailDeliveryPriorityRank,
  minEligibleSchoolCalendarDate,
  partitionDeliveryLanes,
} from "~/server/email/notification-delivery";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  ACCOUNT_REQUIREMENTS_EVENT,
  ACCOUNT_REQUIREMENTS_WINDOW_MS,
  computeNextAccountRequirementsWakeMs,
  currentAccountRequirementsWindow,
  isoWeekdayOfDateKey,
} from "~/server/email/account-requirements-reminder";
import { accountRequirementsReminderKey } from "~/server/email/account-requirements-reminders";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_EVENT,
  WEEKLY_SCHEDULE_WINDOW_MS,
  computeNextWeeklyScheduleWakeMs,
  currentWeeklyScheduleWindow,
  weeklyScheduleIsoWeekday,
} from "~/server/email/weekly-schedule-reminder";
import {
  interviewReminderDestination,
  queueEventReminders,
  validateEventReminder,
} from "~/server/email/event-reminders";
import {
  evaluateWeeklyScheduleForUser,
  weeklyScheduleReminderKey,
} from "~/server/email/weekly-schedule-reminders";
import { weeklyScheduleEmailCopy } from "~/server/email/weekly-schedule-copy";
import {
  compareStuckDeliveryOrder,
  isStuckDeliveryEligibleForRequeue,
} from "~/server/email/resend-stuck";
import { schoolCalendarReminderDue } from "~/server/school-calendar-notifications";
import { portalAccess } from "~/lib/portal-access";
import {
  PATROL_CREDIT_INTERVAL_MS,
  evaluateLiveCrewPatrolEligibility,
  isRecentPatrol,
  patrolEvidenceWindows,
  type LiveCrewPatrolAccount,
} from "~/server/crew/patrol-credit";
import {
  codeEmailCopy,
  codeValidityPhrasing,
  emailDeadline,
  historyInvitationEmailCopy,
  interviewScheduledEmailCopy,
  invitationEmailCopy,
  invitationVerificationEmailCopy,
  signupAppealEmailCopy,
  tutoringSignupEmailCopy,
} from "~/server/email/direct-email-copy";
import { accountRequirementsEmailCopy } from "~/server/email/account-requirements-copy";
import { schoolHoursEmailCopy } from "~/server/school-hours-email";
import { sessionPlanningNoticeCopy } from "~/server/session-planning-notice-copy";
import {
  notificationEmailContent,
  notificationEmailCopy,
} from "~/server/email/notification-copy";
import {
  accountChangeDetail,
  canReceiveAnnouncementNotice,
  canReceiveTutorInterviewNotice,
  detailedEmailEvents,
  isAnnouncementEvent,
  isTutorInterviewEvent,
  notificationEmailDetail,
  tutorInterviewEmailEvents,
} from "~/server/email/notification-policy";
import {
  informationCategories,
  notificationCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";
import {
  REQUEST_APPEAL_TTL_MS,
  isRequestAppealWindowOpen,
  requestAppealToken,
  verifyRequestAppealToken,
} from "~/server/email/request-appeal-token";
import {
  resolveLegacyUnsubscribeStops,
  type UnsubscribeCategory,
  type UnsubscribeScope,
} from "~/server/email/unsubscribe";
import {
  MAX_REQUEST_DELIVERY_ATTEMPTS,
  resolveRequestDeliveryTransition,
} from "~/server/email/request-notice";
import {
  QUEUE_FAILURE_WINDOW_SECONDS,
  QUEUE_STALE_THRESHOLD_SECONDS,
  evaluateOperationalStatus,
  evaluateQueueBacklogReasons,
  type QueueBacklogSnapshot,
} from "~/server/observability/queue-backlog";
import { requestNoticeEmailCopy } from "~/server/email/request-notice-copy";
import {
  assertRequestNoticeManager,
  requestNoticeLocale,
} from "~/server/email/request-notice";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import {
  historyInvitationScope,
  invitationPurpose,
  verificationSubjectLabels,
} from "~/server/email/required-notice-details";
import { renderEmail } from "~/server/email/template";
import {
  validateReceiptGuardMetadata,
  type ReceiptGuardMetadata,
} from "~/server/recovery/receipt-guard-metadata";
import { receiptGuardFixture } from "~/server/recovery/receipt-guard-metadata.test-fixtures";
import {
  PRUNABLE_EMAIL_DELIVERY_STATUSES,
  PROTECTED_EMAIL_DELIVERY_CATEGORIES,
  PROTECTED_EMAIL_DELIVERY_STATUSES,
  STORAGE_RETENTION_POLICY,
  UNSUBSCRIBE_TTL_DAYS,
  computeRetentionCutoffs,
  isRetentionPolicySafe,
} from "~/server/storage-retention";
import {
  PROP_RUNS,
  boundedDateArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  safeIdArb,
} from "./helpers";

const emailLocaleArb: fc.Arbitrary<EmailLocale> = fc.constantFrom("en", "zh");

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function cloneReceiptMetadata(
  meta: ReceiptGuardMetadata,
): ReceiptGuardMetadata {
  return {
    columns: meta.columns.map((row) => ({ ...row })),
    constraints: meta.constraints.map((row) => ({
      ...row,
      ...(Array.isArray(row.key_columns)
        ? { key_columns: [...(row.key_columns as unknown[])] }
        : {}),
      ...(Array.isArray(row.index_opclasses)
        ? { index_opclasses: [...(row.index_opclasses as unknown[])] }
        : {}),
      ...(Array.isArray(row.index_collations)
        ? { index_collations: [...(row.index_collations as unknown[])] }
        : {}),
    })),
    triggers: meta.triggers.map((row) => ({ ...row })),
  };
}

function traverseTrpcProxy(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

describe("Cluster 1: Email HTML escaping, URL/credential guard & code-box tinting (#451 abff79277, #192/#193 02e39c3ec / 24ef7130e)", () => {
  const htmlHazardCharArb = fc.constantFrom(
    ..."abc123&<>\"'/= ".split(""),
  );
  const singleLineHazardArb = fc
    .string({ unit: htmlHazardCharArb, minLength: 1, maxLength: 18 })
    .map((mid) => `x${mid}<script data-q="1">'&'</script>y`);

  it("escapes & < > \" ' across all string fields with zero raw script tags or attribute breakouts", () => {
    fc.assert(
      fc.property(
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        singleLineHazardArb,
        safeIdArb(1, 12),
        emailLocaleArb,
        (
          brand,
          subject,
          body,
          eyebrow,
          preview,
          code,
          actionLabel,
          unsubLabel,
          slug,
          locale,
        ) => {
          const actionUrl = `https://example.com/act/${slug}?a=1&b="x"&c='y'`;
          const unsubscribeUrl = `https://example.com/unsub/${slug}?k=1&v="z"`;
          const iconUrl = `https://example.com/icon/${slug}.png?v=1&t='2'`;

          const html = renderEmail({
            brand,
            subject,
            text: `fallback ${body}`,
            iconUrl,
            presentation: {
              locale,
              body,
              eyebrow,
              preview,
              code,
              codePurpose: "verification",
              action: { label: actionLabel, url: actionUrl },
              unsubscribeUrl,
              unsubscribeLabel: unsubLabel,
            },
          });

          expect(/<script/i.test(html)).toBe(false);
          expect(html).toContain(escapeHtml(brand));
          expect(html).toContain(escapeHtml(subject));
          expect(html).toContain(escapeHtml(body));
          expect(html).toContain(escapeHtml(eyebrow));
          expect(html).toContain(escapeHtml(preview));
          expect(html).toContain(escapeHtml(code));
          expect(html).toContain(escapeHtml(actionLabel));
          expect(html).toContain(escapeHtml(unsubLabel));
          expect(html).toContain(`href="${escapeHtml(actionUrl)}"`);
          expect(html).toContain(`href="${escapeHtml(unsubscribeUrl)}"`);
          expect(html).toContain(`src="${escapeHtml(iconUrl)}"`);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rejects non-HTTP(S) schemes on action.url, unsubscribeUrl, and iconUrl, plus credential-bearing unsubscribeUrl/iconUrl", () => {
    const badSchemeArb = fc.constantFrom(
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "ftp://example.com/file",
      "mailto:user@example.com",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      "//example.com/path",
      "/relative/path",
    );

    fc.assert(
      fc.property(
        badSchemeArb,
        safeIdArb(1, 10),
        safeIdArb(1, 10),
        safeIdArb(1, 12),
        fc.constantFrom("http", "https"),
        fc.constantFrom("both", "userOnly", "passOnly"),
        (badScheme, user, pass, path, proto, credMode) => {
          expect(() =>
            renderEmail({
              brand: "SHBS",
              subject: "Test",
              text: "Hello",
              presentation: { action: { label: "Go", url: badScheme } },
            }),
          ).toThrow("Email actions require an HTTP(S) URL.");

          expect(() =>
            renderEmail({
              brand: "SHBS",
              subject: "Test",
              text: "Hello",
              presentation: { unsubscribeUrl: badScheme },
            }),
          ).toThrow(
            "Email unsubscribe links require an absolute HTTP(S) URL without credentials.",
          );

          expect(() =>
            renderEmail({
              brand: "SHBS",
              subject: "Test",
              text: "Hello",
              iconUrl: badScheme,
            }),
          ).toThrow(
            "Email icons require an absolute HTTP(S) URL without credentials.",
          );

          const credPart =
            credMode === "both"
              ? `${user}:${pass}`
              : credMode === "userOnly"
                ? user
                : `:${pass}`;
          const credUrl = `${proto}://${credPart}@example.com/${path}`;

          expect(() =>
            renderEmail({
              brand: "SHBS",
              subject: "Test",
              text: "Hello",
              presentation: { unsubscribeUrl: credUrl },
            }),
          ).toThrow(
            "Email unsubscribe links require an absolute HTTP(S) URL without credentials.",
          );

          expect(() =>
            renderEmail({
              brand: "SHBS",
              subject: "Test",
              text: "Hello",
              iconUrl: credUrl,
            }),
          ).toThrow(
            "Email icons require an absolute HTTP(S) URL without credentials.",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("deduplicates standalone paragraph matching action.url without corrupting embedded prose", () => {
    const padArb = fc.string({
      unit: fc.constantFrom(" ", "\t"),
      maxLength: 6,
    });

    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        padArb,
        padArb,
        (slug, leadToken, trailToken, leftPad, rightPad) => {
          const actionUrl = `https://example.com/invite/${slug}`;
          const lead = `Lead ${leadToken}`;
          const trail = `Trail ${trailToken}`;
          const pPrefix =
            '<p style="margin:0 0 20px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word">';

          const dedupedHtml = renderEmail({
            brand: "SHBS",
            subject: "Invite",
            text: `${lead}\n\n${leftPad}${actionUrl}${rightPad}\n\n${trail}`,
            presentation: {
              action: { label: "Open", url: actionUrl },
            },
          });
          expect(dedupedHtml).toContain(`${pPrefix}${escapeHtml(lead)}</p>`);
          expect(dedupedHtml).toContain(`${pPrefix}${escapeHtml(trail)}</p>`);
          expect(dedupedHtml).not.toContain(
            `${pPrefix}${escapeHtml(actionUrl)}</p>`,
          );

          const embedded = `${lead} ${actionUrl} ${trail}`;
          const embeddedHtml = renderEmail({
            brand: "SHBS",
            subject: "Invite",
            text: embedded,
            presentation: {
              action: { label: "Open", url: actionUrl },
            },
          });
          expect(embeddedHtml).toContain(
            `${pPrefix}${escapeHtml(embedded)}</p>`,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("selects codeBackground strictly by codePurpose (invitation / verification / legacy) regardless of code shape", () => {
    const purposeArb = fc.constantFrom(
      "invitation" as const,
      "verification" as const,
      undefined,
    );

    fc.assert(
      fc.property(
        fc.oneof(safeIdArb(1, 16), fc.constant(""), fc.constant(undefined)),
        purposeArb,
        (code, codePurpose) => {
          const html = renderEmail({
            brand: "SHBS",
            subject: "Code",
            text: "Use your code.",
            presentation: {
              ...(code !== undefined ? { code } : {}),
              ...(codePurpose !== undefined ? { codePurpose } : {}),
            },
          });

          const expectedBg =
            !code || !codePurpose
              ? "#22272E"
              : codePurpose === "invitation"
                ? "#18342C"
                : "#172F49";

          expect(html).toContain(`.code{background:${expectedBg}!important;`);
          if (code) {
            expect(html).toContain(
              `<div class="code" style="background:${expectedBg};`,
            );
          } else {
            expect(html).not.toContain('<div class="code"');
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("never derives inbox preview from text, body, code, or subject when presentation.preview is absent or whitespace", () => {
    const blankPreviewArb = fc.oneof(
      fc.constant(undefined),
      fc.string({
        unit: fc.constantFrom(" ", "\t", "\n", "\r"),
        maxLength: 8,
      }),
    );

    fc.assert(
      fc.property(
        safeIdArb(6, 16),
        safeIdArb(6, 16),
        safeIdArb(6, 16),
        safeIdArb(6, 16),
        blankPreviewArb,
        emailLocaleArb,
        (subjSecret, textSecret, bodySecret, codeSecret, preview, locale) => {
          const html = renderEmail({
            brand: "SHBS",
            subject: `SUBJ_${subjSecret}`,
            text: `TEXT_${textSecret}`,
            presentation: {
              locale,
              body: `BODY_${bodySecret}`,
              code: `CODE_${codeSecret}`,
              ...(preview !== undefined ? { preview } : {}),
            },
          });

          const preheaderMatch =
            /<div class="preheader"[^>]*>([^<]*)<\/div>/.exec(html);
          expect(preheaderMatch).not.toBeNull();
          const preheader = preheaderMatch?.[1] ?? "";

          const expectedDefault =
            locale === "zh"
              ? "打开邮件查看详情和后续步骤。"
              : "Open this email for details and next steps.";
          expect(preheader).toBe(expectedDefault);
          expect(preheader).not.toContain(subjSecret);
          expect(preheader).not.toContain(textSecret);
          expect(preheader).not.toContain(bodySecret);
          expect(preheader).not.toContain(codeSecret);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 2: Request invalidity email non-leakage & appeal-link gating (#331 17abd7f99)", () => {
  const requestKindArb = fc.constantFrom("application", "signup", "survey", null);

  it("never leaks requestReason when unverified, and includes it in body/text only when verified", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        boundedDateArb,
        requestKindArb,
        fc.constantFrom(true, false, null),
        fc.oneof(boundedDateArb, fc.constant(null)),
        fc.oneof(ianaTimeZoneArb, fc.constant(null)),
        safeIdArb(6, 20),
        fc.boolean(),
        emailLocaleArb,
        (
          id,
          createdAt,
          requestKind,
          requestInvalid,
          requestSubmittedAt,
          requestTimeZone,
          reasonToken,
          verified,
          locale,
        ) => {
          const requestReason = `PRIVATE_REASON_${reasonToken}`;
          const res = requestNoticeEmailCopy(
            {
              id,
              createdAt,
              requestKind,
              requestInvalid,
              requestSubmittedAt,
              requestTimeZone,
              requestReason,
            },
            verified,
            "https://example.com/appeal/modern",
            locale,
          );

          expect(res.presentation.preview).not.toContain(requestReason);
          expect(res.subject).not.toContain(requestReason);

          if (!verified) {
            expect(res.text).not.toContain(requestReason);
            expect(res.presentation.body).not.toContain(requestReason);
          } else {
            expect(res.text).toContain(requestReason);
            expect(res.presentation.body).toContain(requestReason);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("never substitutes createdAt when requestSubmittedAt is null", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        boundedDateArb,
        requestKindArb,
        fc.boolean(),
        fc.oneof(ianaTimeZoneArb, fc.constant(null)),
        fc.boolean(),
        emailLocaleArb,
        (
          id,
          createdAt,
          requestKind,
          requestInvalid,
          requestTimeZone,
          verified,
          locale,
        ) => {
          const effectiveZone = requestTimeZone ?? "Asia/Shanghai";
          const formattedCreatedAt = new Intl.DateTimeFormat(locale, {
            dateStyle: "long",
            timeStyle: "short",
            timeZone: effectiveZone,
          }).format(createdAt);

          const res = requestNoticeEmailCopy(
            {
              id,
              createdAt,
              requestKind,
              requestInvalid,
              requestSubmittedAt: null,
              requestTimeZone,
              requestReason: null,
            },
            verified,
            null,
            locale,
          );

          const unavailableLabel =
            locale === "zh"
              ? "原始提交时间不可用"
              : "Original submission time unavailable";
          expect(res.presentation.body).toContain(unavailableLabel);
          expect(res.text).toContain(unavailableLabel);
          expect(res.presentation.body).not.toContain(formattedCreatedAt);
          expect(res.text).not.toContain(formattedCreatedAt);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("gates survey invalidation appeal CTA strictly on modernAppealUrl and never falls back to legacy requestAppealUrl", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        boundedDateArb,
        fc.oneof(ianaTimeZoneArb, fc.constant(null)),
        fc.boolean(),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.constant(""),
          safeIdArb(4, 16).map((s) => `https://example.com/modern-appeal/${s}`),
        ),
        emailLocaleArb,
        (
          id,
          createdAt,
          requestTimeZone,
          verified,
          modernAppealUrl,
          locale,
        ) => {
          const res = requestNoticeEmailCopy(
            {
              id,
              createdAt,
              requestKind: "survey",
              requestInvalid: true,
              requestSubmittedAt: createdAt,
              requestTimeZone,
              requestReason: null,
            },
            verified,
            modernAppealUrl,
            locale,
          );

          expect(res.presentation.action.url).not.toContain("/request-appeal");
          expect(res.text).not.toContain("/request-appeal");

          if (modernAppealUrl) {
            expect(res.presentation.action.url).toBe(modernAppealUrl);
            expect(res.presentation.action.label).toBe(
              locale === "zh" ? "对此决定提出申诉" : "Appeal this decision",
            );
            expect(res.text.endsWith(`\n\n${modernAppealUrl}`)).toBe(true);
          } else {
            expect(
              res.presentation.action.url.endsWith("/privacy#contact"),
            ).toBe(true);
            expect(res.presentation.action.label).toBe(
              locale === "zh" ? "联系项目团队" : "Contact the program",
            );
            expect(res.presentation.body).toContain(
              locale === "zh"
                ? "此申诉链接不可用。"
                : "This appeal link is unavailable.",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 3: Notification email allowlist, copy & structured facts (#192/#193 02e39c3ec, #651 3d5dddf39)", () => {
  const securityFields = [
    "password",
    "twoFactorEnabled",
    "twoFactorDisabled",
  ] as const;
  const infoFields = [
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
  ] as const;

  const detailedEventSet = new Set<string>(detailedEmailEvents);
  const nonDetailedEvents = notificationEvents.filter(
    (e) =>
      !detailedEventSet.has(e) &&
      e !== "security_changed" &&
      e !== "information_changed",
  );

  it("accountChangeDetail accepts only allowlisted fields, ignores prototype keys, deduplicates, and rejects free-form text", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("security_changed", "information_changed"),
        fc.array(fc.integer({ min: 0, max: 15 }), {
          minLength: 0,
          maxLength: 8,
        }),
        fc.array(
          fc.oneof(
            prototypeKeyArb,
            safeIdArb(1, 12).map((s) => `unlisted_${s}`),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        safeIdArb(6, 16),
        (event, indices, hostileFields, secret) => {
          const allowlist =
            event === "security_changed" ? securityFields : infoFields;
          const validPicks = indices.map(
            (i) => allowlist[i % allowlist.length]!,
          );
          const uniqueValid = [...new Set(validPicks)];
          const mixed = [...hostileFields, ...validPicks, ...validPicks];

          const result = accountChangeDetail(event, {
            changedFields: mixed,
            emailDetail: { en: `FREE_${secret}`, zh: `自由_${secret}` },
            inAppDetail: { en: `APP_${secret}`, zh: `应用_${secret}` },
            body: `BODY_${secret}`,
          });

          const canonical = accountChangeDetail(event, {
            changedFields: uniqueValid,
          });
          expect(result).toEqual(canonical);

          if (uniqueValid.length === 0) {
            expect(result).toBeUndefined();
          } else {
            expect(result).toBeDefined();
            expect(result?.en).not.toContain(secret);
            expect(result?.zh).not.toContain(secret);
          }

          // Without valid changedFields, both accountChangeDetail and notificationEmailDetail reject free-form text.
          const hostileOnly = {
            changedFields: hostileFields,
            emailDetail: { en: `FREE_${secret}`, zh: `自由_${secret}` },
            inAppDetail: { en: `APP_${secret}`, zh: `应用_${secret}` },
          };
          expect(accountChangeDetail(event, hostileOnly)).toBeUndefined();
          expect(notificationEmailDetail(event, hostileOnly)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("notificationEmailDetail returns undefined outside detailedEmailEvents and reads only structured emailDetail", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(...nonDetailedEvents),
          safeIdArb(1, 12).map((s) => `unknown_event_${s}`),
        ),
        fc.constantFrom(...detailedEmailEvents),
        safeIdArb(4, 16),
        safeIdArb(4, 16),
        (nonDetailedEvent, detailedEvent, emailToken, inAppToken) => {
          const validPair = {
            emailDetail: {
              en: `  Email ${emailToken}  `,
              zh: `  邮件 ${emailToken}  `,
            },
            inAppDetail: {
              en: `InApp ${inAppToken}`,
              zh: `站内 ${inAppToken}`,
            },
          };

          expect(
            notificationEmailDetail(nonDetailedEvent, validPair),
          ).toBeUndefined();

          expect(notificationEmailDetail(detailedEvent, validPair)).toEqual({
            en: `Email ${emailToken}`,
            zh: `邮件 ${emailToken}`,
          });

          // Never reads inAppDetail when emailDetail is omitted or blank.
          expect(
            notificationEmailDetail(detailedEvent, {
              inAppDetail: validPair.inAppDetail,
              body: `Raw ${inAppToken}`,
            }),
          ).toBeUndefined();
          expect(
            notificationEmailDetail(detailedEvent, {
              emailDetail: { en: "   ", zh: `邮件 ${emailToken}` },
              inAppDetail: validPair.inAppDetail,
            }),
          ).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("notificationEmailContent keeps generic category preview free of user names/details/URLs, distinguishes requiredByProgram vs optional, and omits opt-out promises on security", () => {
    const categoryArb = fc.constantFrom(
      "security",
      "messages",
      "review",
      "reminder",
      "program",
      "account",
    );

    fc.assert(
      fc.property(
        categoryArb,
        fc.boolean(),
        boundedDateArb,
        ianaTimeZoneArb,
        isoDateKeyArb,
        safeIdArb(6, 14),
        emailLocaleArb,
        (
          category,
          requiredByProgram,
          createdAt,
          timeZone,
          schoolDate,
          secret,
          locale,
        ) => {
          const link = `https://example.com/dest/${secret}`;
          const unsubscribeUrl = `https://example.com/unsub/${secret}`;
          const context = {
            actorName: `ACTOR_${secret}`,
            announcementTitle: `TITLE_${secret}`,
            announcementAction: "published",
            schoolDate,
            isSchoolDay: true,
            timetableWeekday: 2,
            calendarRevision: 1,
            timeZone,
            emailDetail: { en: `DETAIL_${secret}`, zh: `详情_${secret}` },
            inAppDetail: { en: `INAPP_${secret}`, zh: `站内_${secret}` },
          };

          const content = notificationEmailContent({
            event:
              category === "security"
                ? "security_changed"
                : category === "messages"
                  ? "message_received"
                  : "school_calendar_changed",
            context,
            createdAt,
            timeZone,
            category,
            link,
            ...(category === "security" ? {} : { unsubscribeUrl }),
            locale,
            requiredByProgram,
          });

          // Generic category preview never leaks actor names, details, calendar dates, or URLs.
          expect(content.presentation.preview).not.toContain(secret);
          expect(content.presentation.preview).not.toContain(schoolDate);
          expect(content.presentation.preview).not.toContain(link);
          expect(content.presentation.preview).not.toContain(unsubscribeUrl);

          if (category === "security") {
            expect(content.presentation.unsubscribeUrl).toBeUndefined();
            expect(content.presentation.unsubscribeLabel).toBeUndefined();
            expect(content.text).not.toContain("Unsubscribe");
            expect(content.text).not.toContain("取消订阅");
            expect(content.text).not.toContain("Manage email preferences");
            expect(content.text).not.toContain("管理邮件偏好");
            expect(content.presentation.body).not.toContain("optional emails");
            expect(content.presentation.body).not.toContain("可选邮件");
            expect(content.presentation.body).toContain(
              locale === "zh"
                ? "如果这不是你的操作，请尽快联系项目团队。"
                : "If you didn't make this change, contact the program team right away.",
            );
          } else if (requiredByProgram) {
            expect(content.presentation.unsubscribeLabel).toBe(
              locale === "zh" ? "管理邮件偏好" : "Manage email preferences",
            );
            expect(content.presentation.body).toContain(
              locale === "zh"
                ? "此类别邮件为项目必发通知。"
                : "This notification category is required by the program.",
            );
          } else {
            expect(content.presentation.unsubscribeLabel).toBe(
              locale === "zh" ? "取消订阅" : "Unsubscribe",
            );
            expect(content.presentation.body).not.toContain(
              "required by the program",
            );
            expect(content.presentation.body).not.toContain("项目必发通知");
          }

          // Unknown legacy events stay generic in notificationEmailCopy without leaking raw context.
          const legacyCopy = notificationEmailCopy(
            `unknown_${secret}`,
            { body: `RAW_${secret}`, emailDetail: context.emailDetail },
            locale,
          );
          expect(legacyCopy.subject).not.toContain(secret);
          expect(legacyCopy.description).not.toContain(secret);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("notification-facts helpers enforce bounding, deduplication, schedule, card, status, and instant invariants", () => {
    const knownStatuses = [
      "PRESENT",
      "TUTOR_ABSENT",
      "RESCHEDULED",
      "EXTRA",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    ] as const;

    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 140 }), fc.constant(null), fc.constant(undefined)),
        fc.array(fc.string({ maxLength: 30 }), { minLength: 0, maxLength: 12 }),
        fc.integer({ min: -2, max: 10 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.oneof(fc.constant("RED"), fc.constant("YELLOW"), safeIdArb(1, 10)),
        fc.oneof(
          fc.constantFrom(...knownStatuses),
          prototypeKeyArb,
          safeIdArb(1, 12).map((s) => `UNKNOWN_${s}`),
        ),
        boundedDateArb,
        ianaTimeZoneArb,
        emailLocaleArb,
        (
          rawLabel,
          listValues,
          dayOfWeek,
          startMin,
          endMin,
          cardColor,
          status,
          instant,
          timeZone,
          locale,
        ) => {
          // notificationLabel
          const label = notificationLabel(rawLabel);
          expect(label.length).toBeGreaterThanOrEqual(1);
          expect(label.length).toBeLessThanOrEqual(80);
          expect(label).toBe(label.trim());
          expect(/\s{2,}|[\r\n\t]/.test(label)).toBe(false);
          expect(notificationLabel(label)).toBe(label);
          if (!rawLabel?.trim()) {
            expect(label).toBe("—");
          }

          // notificationList
          const uniqueLabels = [...new Set(listValues.map(notificationLabel))];
          const formattedList = notificationList(listValues);
          const withDuplicates = notificationList([
            ...listValues,
            ...listValues,
          ]);
          expect(withDuplicates).toBe(formattedList);
          if (uniqueLabels.length <= 4) {
            expect(formattedList).toBe(uniqueLabels.join(", "));
          } else {
            expect(formattedList).toBe(
              `${uniqueLabels.slice(0, 4).join(", ")} (+${uniqueLabels.length - 4})`,
            );
          }

          // notificationSchedule
          const schedule = notificationSchedule(
            { dayOfWeek, startMin, endMin },
            locale,
          );
          expect(/\d{2}:\d{2}–\d{2}:\d{2}$/.test(schedule)).toBe(true);
          if (dayOfWeek < 1 || dayOfWeek > 7) {
            expect(schedule.startsWith("— ")).toBe(true);
          } else {
            expect(schedule.startsWith("— ")).toBe(false);
          }

          // notificationCard
          const card = notificationCard(cardColor, locale);
          if (cardColor === "RED") {
            expect(card).toBe(locale === "zh" ? "红牌" : "red card");
          } else {
            expect(card).toBe(locale === "zh" ? "黄牌" : "yellow card");
          }

          // notificationAttendanceStatus
          const statusLabel = notificationAttendanceStatus(status, locale);
          if ((knownStatuses as readonly string[]).includes(status)) {
            expect(statusLabel).not.toBe("—");
            expect(statusLabel.length).toBeGreaterThan(0);
          } else {
            expect(statusLabel).toBe("—");
          }

          // notificationInstant
          const formattedInstant = notificationInstant(
            instant,
            timeZone,
            locale,
          );
          expect(formattedInstant.endsWith(` (${timeZone})`)).toBe(true);
          expect(/\d{2}:\d{2} \(/.test(formattedInstant)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 4: PG16 vs PG18 receipt guard metadata validator (#881 6d071598d / c55875a73)", () => {
  const pg16Base = receiptGuardFixture("TranslationIntentReceipt", false);
  const pg18Base = receiptGuardFixture("TranslationIntentReceipt", true);
  const canonicalPg16 = validateReceiptGuardMetadata(
    "TranslationIntentReceipt",
    cloneReceiptMetadata(pg16Base),
  );
  const rejectedCode = "UNREVIEWED_RECEIPT_GUARD_METADATA";

  it("is permutation-invariant over columns & constraints and normalizes valid PG18 NOT NULL sets identically to PG16", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer(), {
          minLength: pg16Base.columns.length,
          maxLength: pg16Base.columns.length,
        }),
        fc.array(fc.integer(), {
          minLength: pg18Base.constraints.length,
          maxLength: pg18Base.constraints.length,
        }),
        (colKeys, conKeys) => {
          const pg16 = cloneReceiptMetadata(pg16Base);
          pg16.columns = permuteWithKeys(pg16.columns, colKeys);
          pg16.constraints = permuteWithKeys(pg16.constraints, conKeys);
          expect(
            validateReceiptGuardMetadata("TranslationIntentReceipt", pg16),
          ).toEqual(canonicalPg16);

          const pg18 = cloneReceiptMetadata(pg18Base);
          pg18.columns = permuteWithKeys(pg18.columns, colKeys);
          pg18.constraints = permuteWithKeys(pg18.constraints, conKeys);
          expect(
            validateReceiptGuardMetadata("TranslationIntentReceipt", pg18),
          ).toEqual(canonicalPg16);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("rejects partial, duplicate, extra, or mutated PG18 kind === 'n' NOT NULL rows", () => {
    const nullableCols = [
      "operation",
      "mode",
      "inputHash",
      "draftId",
      "cleared",
    ] as const;

    fc.assert(
      fc.property(
        fc
          .array(fc.boolean(), { minLength: 5, maxLength: 5 })
          .filter((mask) => {
            const removed = mask.filter(Boolean).length;
            return removed >= 1 && removed <= 4;
          }),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom(...nullableCols),
        fc.constantFrom(
          "name",
          "validated",
          "deferrable",
          "deferred",
          "local",
          "inherited",
          "no_inherit",
          "builtin_dependencies_only",
          "expression",
          "index_valid",
        ),
        (removeMask, targetIdx, nullableCol, tamperKey) => {
          // 1. Partial PG18 NOT NULL set (1..4 of 5 rows removed)
          const partial = cloneReceiptMetadata(pg18Base);
          let nSeen = 0;
          partial.constraints = partial.constraints.filter((row) => {
            if (row.kind !== "n") return true;
            const drop = removeMask[nSeen] === true;
            nSeen++;
            return !drop;
          });
          expect(() =>
            validateReceiptGuardMetadata("TranslationIntentReceipt", partial),
          ).toThrow(rejectedCode);

          // 2. Duplicate NOT NULL row
          const duplicate = cloneReceiptMetadata(pg18Base);
          const notNullRows = duplicate.constraints.filter(
            (row) => row.kind === "n",
          );
          const chosen = notNullRows[targetIdx];
          if (chosen) {
            duplicate.constraints.push({ ...chosen });
          }
          expect(() =>
            validateReceiptGuardMetadata("TranslationIntentReceipt", duplicate),
          ).toThrow(rejectedCode);

          // 3. Extra NOT NULL row for a nullable column
          const extra = cloneReceiptMetadata(pg18Base);
          const templateNotNull = extra.constraints.find(
            (row) => row.kind === "n",
          );
          if (templateNotNull) {
            extra.constraints.push({
              ...templateNotNull,
              name: `TranslationIntentReceipt_${nullableCol}_not_null`,
              key_columns: [nullableCol],
            });
          }
          expect(() =>
            validateReceiptGuardMetadata("TranslationIntentReceipt", extra),
          ).toThrow(rejectedCode);

          // 4. Mutated property on a NOT NULL row
          const mutated = cloneReceiptMetadata(pg18Base);
          const mutatedNotNulls = mutated.constraints.filter(
            (row) => row.kind === "n",
          );
          const target = mutatedNotNulls[targetIdx];
          if (target) {
            const badValues: Record<string, unknown> = {
              name: "TranslationIntentReceipt_tampered_not_null",
              validated: false,
              deferrable: true,
              deferred: true,
              local: false,
              inherited: 1,
              no_inherit: true,
              builtin_dependencies_only: false,
              expression: "true",
              index_valid: true,
            };
            target[tamperKey] = badValues[tamperKey];
          }
          expect(() =>
            validateReceiptGuardMetadata("TranslationIntentReceipt", mutated),
          ).toThrow(rejectedCode);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("preserves canonical output under harmless outer CHECK parentheses and rejects altered CHECK predicates or immutability triggers", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom(
          "enabled",
          "type",
          "security_definer",
          "when_expression",
          "body",
          "missing",
          "duplicate",
        ),
        (checkIdx, parenDepth, triggerTamper) => {
          // Harmless outer parentheses keep canonical output identical
          const wrapped = cloneReceiptMetadata(pg16Base);
          const checkRows = wrapped.constraints.filter(
            (row) => row.kind === "c",
          );
          const checkToWrap = checkRows[checkIdx];
          if (checkToWrap && typeof checkToWrap.expression === "string") {
            checkToWrap.expression = `${"(".repeat(parenDepth)}${checkToWrap.expression}${")".repeat(parenDepth)}`;
          }
          expect(
            validateReceiptGuardMetadata("TranslationIntentReceipt", wrapped),
          ).toEqual(canonicalPg16);

          // Weakened CHECK predicate throws
          const weakened = cloneReceiptMetadata(pg16Base);
          const weakenedChecks = weakened.constraints.filter(
            (row) => row.kind === "c",
          );
          const checkToWeaken = weakenedChecks[checkIdx];
          if (checkToWeaken && typeof checkToWeaken.expression === "string") {
            checkToWeaken.expression = `(${checkToWeaken.expression}) OR true`;
          }
          expect(() =>
            validateReceiptGuardMetadata("TranslationIntentReceipt", weakened),
          ).toThrow(rejectedCode);

          // Tampered immutability trigger throws
          const badTrigger = cloneReceiptMetadata(pg16Base);
          const trigger = badTrigger.triggers[0];
          if (triggerTamper === "missing") {
            badTrigger.triggers = [];
          } else if (triggerTamper === "duplicate" && trigger) {
            badTrigger.triggers.push({ ...trigger });
          } else if (trigger) {
            const badTriggerValues: Record<string, unknown> = {
              enabled: "D",
              type: 19,
              security_definer: true,
              when_expression: "false",
              body: "BEGIN RETURN OLD; END",
            };
            trigger[triggerTamper] = badTriggerValues[triggerTamper];
          }
          expect(() =>
            validateReceiptGuardMetadata(
              "TranslationIntentReceipt",
              badTrigger,
            ),
          ).toThrow(rejectedCode);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 5: Patrol credit UTC bucketing, recency window & observation clock-skew guard (#240 d7b2594ea, #125 2fd3c601e)", () => {
  it("patrolEvidenceWindows is permutation-invariant, strictly sorted, unique, 20-min UTC aligned, and encloses every observation", () => {
    fc.assert(
      fc.property(
        fc.array(boundedDateArb, { minLength: 0, maxLength: 24 }),
        fc.array(fc.integer(), { minLength: 24, maxLength: 24 }),
        (dates, keys) => {
          const observations = dates.map((observedAt) => ({ observedAt }));
          const windows = patrolEvidenceWindows(observations);
          const permutedWindows = patrolEvidenceWindows(
            permuteWithKeys(observations, keys),
          );

          expect(permutedWindows).toEqual(windows);

          if (observations.length === 0) {
            expect(windows).toEqual([]);
            return;
          }

          for (let i = 0; i < windows.length; i++) {
            const current = windows[i];
            if (!current) continue;
            expect(current.getTime() % PATROL_CREDIT_INTERVAL_MS).toBe(0);
            const next = windows[i + 1];
            if (next) {
              expect(current.getTime()).toBeLessThan(next.getTime());
            }
            const coversAtLeastOne = observations.some(
              ({ observedAt }) =>
                observedAt.getTime() >= current.getTime() &&
                observedAt.getTime() <
                  current.getTime() + PATROL_CREDIT_INTERVAL_MS,
            );
            expect(coversAtLeastOne).toBe(true);
          }

          for (const { observedAt } of observations) {
            const covered = windows.some(
              (w) =>
                w.getTime() <= observedAt.getTime() &&
                observedAt.getTime() < w.getTime() + PATROL_CREDIT_INTERVAL_MS,
            );
            expect(covered).toBe(true);
          }

          // Idempotent on emitted bucket boundaries.
          expect(
            patrolEvidenceWindows(windows.map((w) => ({ observedAt: w }))),
          ).toEqual(windows);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isRecentPatrol returns false for [] and enforces exact inclusive [now - 20m, now + 60s] boundaries", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.array(
          fc.integer({ min: -PATROL_CREDIT_INTERVAL_MS, max: 60_000 }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.integer({ min: 1, max: 600_000 }),
        (now, inWindowOffsets, breachDelta) => {
          const nowMs = now.getTime();
          expect(isRecentPatrol([], now)).toBe(false);

          // Exact inclusive endpoints always pass.
          expect(
            isRecentPatrol(
              [
                { observedAt: new Date(nowMs - PATROL_CREDIT_INTERVAL_MS) },
                { observedAt: new Date(nowMs + 60_000) },
                ...inWindowOffsets.map((offset) => ({
                  observedAt: new Date(nowMs + offset),
                })),
              ],
              now,
            ),
          ).toBe(true);

          // 1ms (or more) past lower bound fails even when all other observations are in window.
          expect(
            isRecentPatrol(
              [
                ...inWindowOffsets.map((offset) => ({
                  observedAt: new Date(nowMs + offset),
                })),
                {
                  observedAt: new Date(
                    nowMs - PATROL_CREDIT_INTERVAL_MS - breachDelta,
                  ),
                },
              ],
              now,
            ),
          ).toBe(false);

          // 1ms (or more) past upper bound fails even when all other observations are in window.
          expect(
            isRecentPatrol(
              [
                { observedAt: new Date(nowMs + 60_000 + breachDelta) },
                ...inWindowOffsets.map((offset) => ({
                  observedAt: new Date(nowMs + offset),
                })),
              ],
              now,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("assertObservedTimes accepts <= now + 60_000 (and omitted) and throws TRPCError(BAD_REQUEST) for any > now + 60_000", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.array(
          fc.oneof(
            fc.constant(undefined),
            fc.integer({ min: -86_400_000, max: 60_000 }),
          ),
          { minLength: 0, maxLength: 10 },
        ),
        fc.integer({ min: 1, max: 86_400_000 }),
        (now, validOffsets, futureExcess) => {
          const nowMs = now.getTime();
          const accepted = validOffsets.map((offset) =>
            offset === undefined
              ? {}
              : { observedAt: new Date(nowMs + offset) },
          );
          accepted.push({ observedAt: new Date(nowMs + 60_000) });

          expect(() => assertObservedTimes(accepted, now)).not.toThrow();

          const rejected = [
            ...accepted,
            { observedAt: new Date(nowMs + 60_000 + futureExcess) },
          ];
          let thrown: unknown;
          try {
            assertObservedTimes(rejected, now);
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(TRPCError);
          expect((thrown as TRPCError).code).toBe("BAD_REQUEST");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 6: Immutable room-block approval evidence projection (#67/#81 c567f4973 / 55c598b23)", () => {
  const validPeriodArb = fc
    .tuple(
      fc.integer({ min: 1, max: 7 }),
      fc.integer({ min: 0, max: 1439 }),
      fc.oneof(
        safeIdArb(1, 20),
        fc.string({ unit: fc.constantFrom(" ", "\t", "\n"), maxLength: 6 }),
        fc.constant(null),
        fc.constant(undefined),
      ),
    )
    .chain(([dayOfWeek, startMin, reason]) =>
      fc.integer({ min: startMin + 1, max: 1440 }).map((endMin) => ({
        dayOfWeek,
        startMin,
        endMin,
        reason,
      })),
    );

  const invalidPeriodArb = fc.oneof(
    // Inverted or zero-length range
    fc
      .tuple(
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 0, max: 1440 }),
        fc.integer({ min: 0, max: 1440 }),
      )
      .map(([dayOfWeek, a, b]) => ({
        dayOfWeek,
        startMin: Math.max(a, b),
        endMin: Math.min(a, b),
        reason: "valid",
      })),
    // Out-of-range weekday
    fc.constantFrom(0, 8, -1, 1.5).map((dayOfWeek) => ({
      dayOfWeek,
      startMin: 60,
      endMin: 120,
      reason: "valid",
    })),
    // Out-of-bounds minutes
    fc.constantFrom(
      { dayOfWeek: 1, startMin: -1, endMin: 60, reason: "valid" },
      { dayOfWeek: 1, startMin: 60, endMin: 1441, reason: "valid" },
      { dayOfWeek: 1, startMin: 60.5, endMin: 120, reason: "valid" },
    ),
  );

  it("returns null for non-room-block operations", () => {
    const roomBlockOps = new Set([
      "admin.createRoomUnavailability",
      "admin.updateRoomUnavailability",
      "admin.deleteRoomUnavailability",
    ]);

    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          safeIdArb(1, 30).filter((op) => !roomBlockOps.has(op)),
        ),
        validPeriodArb,
        (operation, period) => {
          expect(roomBlockReview(operation, period, {})).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("projects create/update/delete cleanly without mutating inputs, normalizes blank reasons, rejects invalid periods, and prefers matching roomBlockContext", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 14),
        safeIdArb(1, 14),
        safeIdArb(1, 14),
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        validPeriodArb,
        validPeriodArb,
        invalidPeriodArb,
        fc.boolean(),
        (
          blockId,
          roomId,
          otherRoomSuffix,
          contextName,
          fallbackName,
          beforePeriod,
          afterPeriod,
          badPeriod,
          wrapRecord,
        ) => {
          const otherRoomId = `${roomId}_other_${otherRoomSuffix}`;
          const expectedReason = (value: string | null | undefined) =>
            typeof value === "string" && value.trim() ? value : null;

          const originalRow = {
            id: blockId,
            roomId,
            ...beforePeriod,
          };
          const targetsWithContext = {
            roomBlockContext: { id: roomId, name: contextName },
            Room: [{ id: roomId, name: fallbackName }],
            RoomUnavailability: [
              wrapRecord ? { record: originalRow } : originalRow,
            ],
          };
          const targetsWithMismatchedContext = {
            roomBlockContext: { id: otherRoomId, name: contextName },
            Room: [
              wrapRecord
                ? { record: { id: roomId, name: fallbackName } }
                : { id: roomId, name: fallbackName },
            ],
            RoomUnavailability: [originalRow],
          };

          // create: before === null, prefers roomBlockContext matching roomId
          const createPayload = { roomId, ...afterPeriod };
          const createSnapshot = JSON.stringify({
            createPayload,
            targetsWithContext,
          });
          const created = roomBlockReview(
            "admin.createRoomUnavailability",
            createPayload,
            targetsWithContext,
          );
          expect(
            JSON.stringify({ createPayload, targetsWithContext }),
          ).toBe(createSnapshot);
          expect(created).toEqual({
            kind: "create",
            roomName: contextName,
            before: null,
            after: {
              dayOfWeek: afterPeriod.dayOfWeek,
              startMin: afterPeriod.startMin,
              endMin: afterPeriod.endMin,
              reason: expectedReason(afterPeriod.reason),
            },
          });

          // delete: after === null, falls back to Room when roomBlockContext.id !== roomId
          const deletePayload = { id: blockId };
          const deleted = roomBlockReview(
            "admin.deleteRoomUnavailability",
            deletePayload,
            targetsWithMismatchedContext,
          );
          expect(deleted).toEqual({
            kind: "delete",
            roomName: fallbackName,
            before: {
              dayOfWeek: beforePeriod.dayOfWeek,
              startMin: beforePeriod.startMin,
              endMin: beforePeriod.endMin,
              reason: expectedReason(beforePeriod.reason),
            },
            after: null,
          });

          // update: extracts both before & after without mutating inputs
          const updatePayload = { id: blockId, ...afterPeriod };
          const updateSnapshot = JSON.stringify({
            updatePayload,
            targetsWithContext,
          });
          const updated = roomBlockReview(
            "admin.updateRoomUnavailability",
            updatePayload,
            targetsWithContext,
          );
          expect(
            JSON.stringify({ updatePayload, targetsWithContext }),
          ).toBe(updateSnapshot);
          expect(updated).toEqual({
            kind: "update",
            roomName: contextName,
            before: {
              dayOfWeek: beforePeriod.dayOfWeek,
              startMin: beforePeriod.startMin,
              endMin: beforePeriod.endMin,
              reason: expectedReason(beforePeriod.reason),
            },
            after: {
              dayOfWeek: afterPeriod.dayOfWeek,
              startMin: afterPeriod.startMin,
              endMin: afterPeriod.endMin,
              reason: expectedReason(afterPeriod.reason),
            },
          });

          // Invalid / inverted period projects to null
          const invalidCreate = roomBlockReview(
            "admin.createRoomUnavailability",
            { roomId, ...badPeriod },
            targetsWithContext,
          );
          expect(invalidCreate?.after).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 7: Serialization-failure detection & bounded username-snapshot retry (#943 9fb458ebf)", () => {
  it("isSerializationFailure detects P2034 / 40001 at arbitrary nesting depth across cause, meta, and driverAdapterError, and returns false on primitives/unrelated errors", () => {
    const wrapperKeyArb = fc.constantFrom(
      "cause",
      "meta",
      "driverAdapterError",
      "errorCause",
    );
    const leafArb = fc.constantFrom<Record<string, unknown>>(
      { code: "P2034" },
      { code: "40001" },
      { originalCode: "40001" },
    );

    fc.assert(
      fc.property(
        leafArb,
        fc.array(wrapperKeyArb, { minLength: 0, maxLength: 8 }),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.boolean(),
          fc.integer(),
          fc.string(),
        ),
        fc.dictionary(
          safeIdArb(1, 10),
          fc.oneof(
            fc.string().filter((s) => s !== "P2034" && s !== "40001"),
            fc.integer(),
            fc.boolean(),
            fc.constant(null),
          ),
          { maxKeys: 5, noNullPrototype: true },
        ),
        (leaf, wrappers, primitive, unrelatedObj) => {
          let wrapped: unknown = { ...leaf };
          for (const key of wrappers) {
            if (key === "errorCause") {
              wrapped = new Error("nested", { cause: wrapped });
            } else {
              wrapped = { [key]: wrapped };
            }
          }

          expect(isSerializationFailure(wrapped)).toBe(true);
          expect(isSerializationFailure(primitive)).toBe(false);
          expect(isSerializationFailure(unrelatedObj)).toBe(false);
          expect(
            isSerializationFailure(
              Object.assign(new Error("other"), { code: "P2002" }),
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("retryUsernameSnapshot retries ONLY UsernameSnapshotConflict (including cause-wrapped) up to 3 total attempts, and never retries ordinary errors or raw P2034", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 4 }),
        safeIdArb(1, 16),
        fc.constantFrom("ordinary", "p2034", "sql40001"),
        async (failCount, wrapDepth, expectedValue, nonRetryKind) => {
          const makeConflict = (n: number): Error => {
            let err: Error = new UsernameSnapshotConflict(
              new Error(`fence-${n}`),
            );
            for (let d = 0; d < wrapDepth; d++) {
              err = new Error(`wrap-${d}`, { cause: err });
            }
            return err;
          };

          // 1. Retries UsernameSnapshotConflict up to 3 total attempts (failCount <= 2 succeeds; >= 3 rejects after 3)
          let attempts = 0;
          const thrownConflicts: Error[] = [];
          const run = () =>
            retryUsernameSnapshot(async () => {
              const current = attempts++;
              if (current < failCount) {
                const err = makeConflict(current);
                thrownConflicts.push(err);
                throw err;
              }
              return expectedValue;
            });

          if (failCount <= 2) {
            await expect(run()).resolves.toBe(expectedValue);
            expect(attempts).toBe(failCount + 1);
          } else {
            let caught: unknown;
            try {
              await run();
            } catch (err) {
              caught = err;
            }
            expect(attempts).toBe(3);
            expect(caught).toBe(thrownConflicts[2]);
          }

          // 2. Ordinary errors and raw P2034/40001 are NEVER retried
          let nonRetryAttempts = 0;
          const nonRetryErr =
            nonRetryKind === "ordinary"
              ? new Error(`boom-${expectedValue}`)
              : nonRetryKind === "p2034"
                ? Object.assign(new Error("tx conflict"), { code: "P2034" })
                : Object.assign(new Error("serialization"), {
                    originalCode: "40001",
                  });

          await expect(
            retryUsernameSnapshot(async () => {
              nonRetryAttempts++;
              throw nonRetryErr;
            }),
          ).rejects.toBe(nonRetryErr);
          expect(nonRetryAttempts).toBe(1);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 8: Direct email copy & prototype-safe invitation purpose labels (#451 abff79277, #859 17a56e23c, #857 5638bd60c)", () => {
  const knownInvitationKinds = [
    "HEAD",
    "ADMIN",
    "COORDINATOR",
    "TUTOR",
    "CREW",
    "TUTEE",
    "VIEWER",
    "HISTORY",
  ] as const;
  const knownKindSet = new Set<string>(knownInvitationKinds);

  it("invitationPurpose returns safe fallback { en: 'account', zh: '账号' } for prototype keys and unknown kinds", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          safeIdArb(1, 20).filter((k) => !knownKindSet.has(k)),
        ),
        fc.constantFrom(...knownInvitationKinds),
        (unknownKind, knownKind) => {
          expect(invitationPurpose(unknownKind)).toEqual({
            en: "account",
            zh: "账号",
          });
          const known = invitationPurpose(knownKind);
          expect(known.en.length).toBeGreaterThan(0);
          expect(known.zh.length).toBeGreaterThan(0);
          expect(known).not.toEqual({ en: "account", zh: "账号" });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("codeEmailCopy and invitationEmailCopy preserve verbatim code & action.url and classify 4-digit verification and mixed 5-char invitation codes", () => {
    const fourDigitCodeArb = fc
      .integer({ min: 0, max: 9999 })
      .map((n) => String(n).padStart(4, "0"));
    const generalCodeArb = fc.oneof(
      fc.integer({ min: 0, max: 999 }).map(String),
      fc.integer({ min: 10_000, max: 99_999_999 }).map(String),
      safeIdArb(1, 12).filter((s) => !/^\d{4}$/.test(s)),
    );

    const upperLetters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const digits = "0123456789".split("");
    const upperAlnum = [...upperLetters, ...digits];
    const mixed5CharCodeArb = fc
      .tuple(
        fc.constantFrom(...upperLetters),
        fc.constantFrom(...digits),
        fc.constantFrom(...upperAlnum),
        fc.constantFrom(...upperAlnum),
        fc.constantFrom(...upperAlnum),
        fc.array(fc.integer(), { minLength: 5, maxLength: 5 }),
      )
      .map(([l, d, c1, c2, c3, keys]) =>
        permuteWithKeys([l, d, c1, c2, c3], keys).join(""),
      );
    const legacyInviteCodeArb = fc.oneof(
      fc.string({
        unit: fc.constantFrom(...digits),
        minLength: 5,
        maxLength: 5,
      }),
      fc.string({
        unit: fc.constantFrom(...upperLetters),
        minLength: 5,
        maxLength: 5,
      }),
      safeIdArb(1, 14).filter((s) => s.length !== 5),
    );

    fc.assert(
      fc.property(
        fourDigitCodeArb,
        generalCodeArb,
        mixed5CharCodeArb,
        legacyInviteCodeArb,
        safeIdArb(4, 14),
        boundedDateArb,
        ianaTimeZoneArb,
        emailLocaleArb,
        (
          fourDigit,
          generalCode,
          mixedInvite,
          legacyInvite,
          slug,
          deadlineAt,
          timeZone,
          locale,
        ) => {
          const url = `https://example.com/verify/${slug}`;

          const fourCopy = codeEmailCopy({
            subject: "Verify",
            code: fourDigit,
            body: "Enter code.",
            locale,
            action: { label: "Continue", url },
          });
          expect(fourCopy.presentation.code).toBe(fourDigit);
          expect(fourCopy.text).toContain(fourDigit);
          expect(fourCopy.text).toContain(url);
          expect(fourCopy.text).toContain(
            locale === "zh"
              ? `邮箱验证码（4 位数字）：${fourDigit}`
              : `Your email verification code (4 digits) is ${fourDigit}.`,
          );

          const genCopy = codeEmailCopy({
            subject: "Verify",
            code: generalCode,
            body: "Enter code.",
            locale,
            action: { label: "Continue", url },
          });
          expect(genCopy.presentation.code).toBe(generalCode);
          expect(genCopy.text).toContain(generalCode);
          expect(genCopy.text).toContain(url);
          expect(genCopy.text).not.toContain("(4 digits)");
          expect(genCopy.text).not.toContain("（4 位数字）");

          const mixedCopy = invitationEmailCopy({
            code: mixedInvite,
            purpose: invitationPurpose("TUTOR"),
            deadline: { at: deadlineAt, timeZone },
            url,
            locale,
          });
          expect(mixedCopy.presentation.code).toBe(mixedInvite);
          expect(mixedCopy.presentation.codePurpose).toBe("invitation");
          expect(mixedCopy.text).toContain(mixedInvite);
          expect(mixedCopy.text).toContain(url);
          expect(mixedCopy.presentation.body).toContain(
            locale === "zh"
              ? "请完整输入 5 位字母与数字。"
              : "Enter all 5 letters and numbers.",
          );

          const legacyCopy = invitationEmailCopy({
            code: legacyInvite,
            purpose: invitationPurpose("TUTOR"),
            deadline: { at: deadlineAt, timeZone },
            url,
            locale,
          });
          expect(legacyCopy.presentation.code).toBe(legacyInvite);
          expect(legacyCopy.presentation.codePurpose).toBe("invitation");
          expect(legacyCopy.text).toContain(legacyInvite);
          expect(legacyCopy.text).toContain(url);
          expect(legacyCopy.presentation.body).toContain(
            locale === "zh"
              ? "此为此前签发的邀请码，请按显示内容完整输入。"
              : "Previously issued code: enter the complete code as shown.",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("tutoringSignupEmailCopy clamps code expiry to verificationDue and omits 24-hour prose whenever an explicit code deadline is provided (#1013)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("en" as const, "zh" as const),
        fc.constantFrom("UTC", "Asia/Shanghai", "America/New_York"),
        fc.integer({ min: 0, max: 9999 }).map((n) => String(n).padStart(4, "0")),
        boundedDateArb,
        boundedDateArb,
        fc.boolean(),
        (locale, timeZone, code, codeAt, verificationDueAt, legacy) => {
          const url = "https://school.example.test/tutee/account?token=synthetic";
          const copy = tutoringSignupEmailCopy({
            locale,
            code,
            url,
            legacy,
            deadline: { at: codeAt, timeZone },
            verificationDue: { at: verificationDueAt, timeZone },
          });
          const clampedAt = new Date(Math.min(+codeAt, +verificationDueAt));
          const expectedCodeExpiry = emailDeadline(
            { at: clampedAt, timeZone },
            { en: "Code expires", zh: "验证码有效期至" },
            locale,
          );
          const expectedVerificationDue = emailDeadline(
            { at: verificationDueAt, timeZone },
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
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("historyInvitationScope produces exact permutation-invariant singular/plural counts for all tutor/tutee combinations", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            { kind: "TUTOR" as const },
            { kind: "TUTEE" as const },
          ),
          { minLength: 0, maxLength: 24 },
        ),
        fc.array(fc.integer(), { minLength: 24, maxLength: 24 }),
        (sources, keys) => {
          const scope = historyInvitationScope(sources);
          expect(historyInvitationScope(permuteWithKeys(sources, keys))).toEqual(
            scope,
          );

          const tutors = sources.filter((s) => s.kind === "TUTOR").length;
          const tutees = sources.filter((s) => s.kind === "TUTEE").length;
          const tutorWord = tutors === 1 ? "profile" : "profiles";
          const tuteeWord = tutees === 1 ? "profile" : "profiles";

          if (tutors > 0 && tutees === 0) {
            expect(scope).toEqual({
              en: `Records ready to link: ${tutors} past tutor ${tutorWord} and related history.`,
              zh: `待关联记录：${tutors} 份往期辅导伙伴档案及相关记录。`,
            });
          } else if (tutees > 0 && tutors === 0) {
            expect(scope).toEqual({
              en: `Records ready to link: ${tutees} past tutee ${tuteeWord} and related history.`,
              zh: `待关联记录：${tutees} 份往期学习伙伴档案及相关记录。`,
            });
          } else {
            expect(scope).toEqual({
              en: `Records ready to link: ${tutors} past tutor ${tutorWord} and ${tutees} past tutee ${tuteeWord}, with related history.`,
              zh: `待关联记录：${tutors} 份往期辅导伙伴档案、${tutees} 份往期学习伙伴档案及相关记录。`,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 9: tRPC query-key fallback & router eviction predicate (#935 b365cb96b, #875 46ca5b594)", () => {
  it("trpcQueryKey and trpcProcedureKey produce canonical tRPC v11 tuple shapes for real proxies and plain-object mocks", () => {
    const trpc = createTRPCReact<AppRouter>();
    const safeSegmentArb = safeIdArb(1, 12).map((s) => `seg_${s}`);
    const definedInputArb = fc.oneof(
      fc.constant(0),
      fc.constant(""),
      fc.constant(false),
      fc.constant(null),
      fc.dictionary(safeIdArb(1, 8), fc.oneof(fc.string(), fc.integer()), {
        maxKeys: 3,
        noNullPrototype: true,
      }),
    );

    fc.assert(
      fc.property(
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 4 }),
        definedInputArb,
        fc.constantFrom<unknown>(undefined, null, {}, { useQuery: () => null }),
        (path, input, mockProc) => {
          const realProc = traverseTrpcProxy(trpc, path);

          expect(trpcQueryKey(mockProc, path)).toEqual([
            path,
            { type: "query" },
          ]);
          expect(trpcQueryKey(realProc, path)).toEqual([
            path,
            { type: "query" },
          ]);

          expect(trpcQueryKey(mockProc, path, input)).toEqual([
            path,
            { input, type: "query" },
          ]);
          expect(trpcQueryKey(realProc, path, input)).toEqual([
            path,
            { input, type: "query" },
          ]);

          expect(trpcProcedureKey(mockProc, path)).toEqual([path]);
          expect(trpcProcedureKey(realProc, path)).toEqual([path]);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("trpcRouterPredicate matches iff Array.isArray(queryKey[0]) && queryKey[0][0] === router with zero prefix collisions or crashes on malformed keys", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 14),
        safeIdArb(1, 8),
        fc.array(safeIdArb(1, 12), { minLength: 0, maxLength: 3 }),
        fc.option(fc.integer(), { nil: undefined }),
        (router, suffix, rest, input) => {
          const match = trpcRouterPredicate(router);

          // Exact router matches query keys and procedure keys at any nesting depth.
          expect(
            match({ queryKey: trpcQueryKey({}, [router, ...rest], input) }),
          ).toBe(true);
          expect(
            match({ queryKey: trpcProcedureKey({}, [router, ...rest]) }),
          ).toBe(true);

          // Prefix collision never matches.
          expect(
            match({
              queryKey: trpcQueryKey({}, [`${router}${suffix}`, ...rest]),
            }),
          ).toBe(false);

          // Router name in a non-leading segment never matches.
          expect(
            match({
              queryKey: trpcQueryKey({}, [`other_${router}`, router, ...rest]),
            }),
          ).toBe(false);

          // Malformed keys never throw and always return false.
          const malformedKeys: readonly (readonly unknown[])[] = [
            [],
            [router, ...rest],
            [null],
            [undefined],
            [42],
            [{ router }],
            router as unknown as readonly unknown[],
            {} as unknown as readonly unknown[],
          ];
          for (const queryKey of malformedKeys) {
            expect(match({ queryKey })).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 10: Bounded outbox storage retention safety invariants", () => {
  const DAY_MS = 24 * 60 * 60_000;
  it("computes strictly ordered safe retention cutoffs that keep optional outbox rows beyond the unsubscribe TTL", () => {
    fc.assert(
      fc.property(boundedDateArb, (now) => {
        const cutoffs = computeRetentionCutoffs(now);
        const ageDays = (d: Date) => (now.getTime() - d.getTime()) / DAY_MS;

        expect(ageDays(cutoffs.authCutoff)).toBeGreaterThanOrEqual(1);
        expect(ageDays(cutoffs.usedConfirmationCutoff)).toBeGreaterThan(0);
        expect(ageDays(cutoffs.stagingCutoff)).toBeGreaterThanOrEqual(1);
        expect(ageDays(cutoffs.revokedCalendarCutoff)).toBeGreaterThanOrEqual(7);
        expect(ageDays(cutoffs.skippedMailCutoff)).toBeGreaterThanOrEqual(1);
        expect(ageDays(cutoffs.securityMailCutoff)).toBeGreaterThanOrEqual(7);
        expect(ageDays(cutoffs.optionalMailCutoff)).toBeGreaterThan(
          UNSUBSCRIBE_TTL_DAYS,
        );
        expect(cutoffs.skippedMailCutoff.getTime()).toBeGreaterThanOrEqual(
          cutoffs.securityMailCutoff.getTime(),
        );
        expect(cutoffs.securityMailCutoff.getTime()).toBeGreaterThanOrEqual(
          cutoffs.optionalMailCutoff.getTime(),
        );
        // Prunable and protected delivery status vocabularies must remain strictly disjoint.
        for (const status of PROTECTED_EMAIL_DELIVERY_STATUSES) {
          expect(
            (PRUNABLE_EMAIL_DELIVERY_STATUSES as readonly string[]).includes(
              status,
            ),
          ).toBe(false);
        }
        expect(PROTECTED_EMAIL_DELIVERY_CATEGORIES.length).toBeGreaterThan(0);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rejects any policy whose optional outbox retention does not strictly exceed the unsubscribe TTL", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -10, max: 180 }),
        fc.integer({ min: -10, max: 72 }),
        (optionalDays, authHours) => {
          const policy = {
            ...STORAGE_RETENTION_POLICY,
            emailDeliveryOptionalGraceDays: optionalDays,
            authTokenGraceHours: authHours,
          };
          const safe = isRetentionPolicySafe(policy);
          expect(safe).toBe(
            optionalDays > UNSUBSCRIBE_TTL_DAYS && authHours >= 24,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("assertRequestNoticeManager and requestNoticeLocale reject recovery-voided/merged accounts (#1092)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("HEAD", "ADMIN", "COORDINATOR", "TUTOR", "STUDENT", "CREW", "VIEWER"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<EmailLocale>("en", "zh"),
        fc.constantFrom<EmailLocale>("en", "zh"),
        async (role, suspended, merged, voided, userLocale, fallbackLocale) => {
          const ops: string[] = [];
          const tx = {
            $queryRaw: async (strings: TemplateStringsArray) => {
              const sql = strings.join("?");
              ops.push(sql.includes("FOR SHARE") ? "FOR_SHARE" : "LOCK");
              return [];
            },
            $executeRaw: async () => {
              ops.push("LOCK");
              return 0;
            },
            user: {
              findUnique: async () => {
                ops.push("READ_USER");
                return {
                  role,
                  email: "u@example.test",
                  emailLocale: userLocale,
                  suspendedAt: suspended ? new Date("2026-09-01T00:00:00Z") : null,
                  mergedIntoId: merged ? "survivor" : null,
                  recoveryVoidedAt: voided ? new Date("2026-09-02T00:00:00Z") : null,
                };
              },
              findFirst: async () => null,
            },
            accountEmail: { findUnique: async () => null },
            tutorApplication: { findUnique: async () => ({ emailLocale: fallbackLocale }) },
            registrationCode: { findFirst: async () => ({ usedByUserId: "u1" }) },
          };
          const allowed =
            (role === "ADMIN" || role === "HEAD") &&
            !suspended &&
            !merged &&
            !voided;
          if (allowed) {
            await expect(
              assertRequestNoticeManager(tx as unknown as TransactionDb, "u1"),
            ).resolves.toBeUndefined();
          } else {
            await expect(
              assertRequestNoticeManager(tx as unknown as TransactionDb, "u1"),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });
          }
          expect(ops.indexOf("FOR_SHARE")).toBeGreaterThanOrEqual(0);
          expect(ops.indexOf("FOR_SHARE")).toBeLessThan(ops.indexOf("READ_USER"));

          const resolvedLocale = await requestNoticeLocale(
            tx as unknown as DomainDb,
            {
              requestKind: "application",
              requestId: "app-1",
              recipient: "u@example.test",
            },
          );
          expect(resolvedLocale).toBe(
            !merged && !voided ? userLocale : fallbackLocale,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 11: real tRPC router page-offset & array-bound schemas (#1131)", () => {
  const MAX_INT4 = 2_147_483_647;
  const CUID = "c000000000000000000004001";
  const UUID = "11111111-1111-4111-8111-111111111111";
  const NOW = new Date("2026-09-01T12:00:00.000Z");

  const procedures = appRouter._def.procedures as unknown as Record<
    string,
    { _def: { inputs: readonly z.ZodTypeAny[] } }
  >;

  function procedureInputSchema(path: string): z.ZodTypeAny {
    const schema = procedures[path]?._def.inputs[0];
    if (!schema) throw new Error(`Missing Zod input schema for ${path}`);
    return schema;
  }

  const makeCuids = (n: number) =>
    Array.from({ length: n }, (_, i) => `c${String(i).padStart(24, "0")}`);

  it("real paginated router schemas accept [0, 10_000] within INT4 OFFSET and reject out-of-range pages", () => {
    const paginated = [
      { path: "approval.list", pageSize: 25 },
      { path: "translationReview.list", pageSize: 30 },
      { path: "interviewManagement.options", pageSize: 20 },
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...paginated),
        fc.integer({ min: 0, max: 10_000 }),
        ({ path, pageSize }, page) => {
          const parsed = procedureInputSchema(path).safeParse({ page });
          expect(parsed.success).toBe(true);
          const skip = page * pageSize;
          expect(Number.isSafeInteger(skip)).toBe(true);
          expect(skip).toBeGreaterThanOrEqual(0);
          expect(skip).toBeLessThanOrEqual(MAX_INT4);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...paginated),
        fc.oneof(
          fc.integer({ min: -1_000_000, max: -1 }),
          fc.integer({ min: 10_001, max: 2_147_483_647 }),
        ),
        ({ path }, outOfRangePage) => {
          expect(
            procedureInputSchema(path).safeParse({ page: outOfRangePage })
              .success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("real bounded-array router schemas accept exact max-length inputs and reject every length above max", () => {
    const specs: ReadonlyArray<{
      path: string;
      max: number;
      build: (n: number) => unknown;
    }> = [
      {
        path: "tutor.checkAttendanceWarnings",
        max: 100,
        build: (n) => ({ pairingId: CUID, date: NOW, tuteeIds: makeCuids(n) }),
      },
      {
        path: "tutor.checkAttendanceWarnings",
        max: 5,
        build: (n) => ({
          pairingId: CUID,
          date: NOW,
          tuteeIds: [CUID],
          mergePairingIds: makeCuids(n),
        }),
      },
      {
        path: "tutor.submitAttendance",
        max: 100,
        build: (n) => ({
          pairingId: CUID,
          date: NOW,
          tutorStatus: "PRESENT",
          tutees: makeCuids(n).map((tuteeId) => ({
            tuteeId,
            status: "PRESENT",
          })),
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: "Bounded check",
        }),
      },
      {
        path: "tutor.submitAttendance",
        max: 5,
        build: (n) => ({
          pairingId: CUID,
          date: NOW,
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: CUID, status: "PRESENT" }],
          mergePairingIds: makeCuids(n),
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: "Bounded check",
        }),
      },
      {
        path: "tutor.submitAttendance",
        max: 20,
        build: (n) => ({
          pairingId: CUID,
          date: NOW,
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: CUID, status: "PRESENT" }],
          cards: Array.from({ length: n }, () => ({
            tuteeId: CUID,
            color: "RED",
            reason: "Late",
          })),
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: "Bounded check",
        }),
      },
      {
        path: "tutor.setAvailability",
        max: 200,
        build: (n) => ({ slotIds: makeCuids(n) }),
      },
      {
        path: "crew.submitPatrol",
        max: 200,
        build: (n) => ({
          submissionKey: UUID,
          observations: makeCuids(n).map((roomId) => ({
            roomId,
            headcount: "ONE",
          })),
        }),
      },
      {
        path: "corrections.correctPatrol",
        max: 200,
        build: (n) => ({
          id: CUID,
          expectedUpdatedAt: NOW,
          reason: "Bounded patrol check",
          note: null,
          observations: makeCuids(n).map((id) => ({
            id,
            headcount: "ONE",
            observedAt: NOW,
            roomId: CUID,
          })),
        }),
      },
      {
        path: "home.reorderSections",
        max: 200,
        build: (n) => ({ ids: makeCuids(n) }),
      },
      {
        path: "home.reorderPages",
        max: 200,
        build: (n) => ({ ids: makeCuids(n) }),
      },
      {
        path: "i18n.reorderLanguages",
        max: 50,
        build: (n) => ({
          codes: Array.from({ length: n }, (_, i) => `l${i}`),
        }),
      },
      {
        path: "localization.strings",
        max: 20,
        build: (n) => ({
          locale: "zh",
          refLocales: Array.from({ length: n }, (_, i) => `l${i}`),
        }),
      },
      {
        path: "admin.reorderCatalogue",
        max: 500,
        build: (n) => ({ kind: "levels", ids: makeCuids(n) }),
      },
      {
        path: "admin.createPairing",
        max: 100,
        build: (n) => ({
          tutorId: CUID,
          timeSlotId: CUID,
          subject: "Math",
          tuteeIds: makeCuids(n),
        }),
      },
      {
        path: "admin.updatePairing",
        max: 100,
        build: (n) => ({
          id: CUID,
          tutorId: CUID,
          timeSlotId: CUID,
          subject: "Math",
          tuteeIds: makeCuids(n),
        }),
      },
      {
        path: "admin.updateTutee",
        max: 200,
        build: (n) => ({
          id: CUID,
          expectedUpdatedAt: NOW,
          englishName: "Student",
          status: "ACTIVE",
          slotIds: makeCuids(n),
        }),
      },
      {
        path: "admin.assignSignup",
        max: 50,
        build: (n) => ({
          tuteeId: CUID,
          expectedUpdatedAt: NOW,
          assignments: makeCuids(n).map((tutorId) => ({
            subject: "Math",
            tutorId,
          })),
        }),
      },
      {
        path: "admin.batchUpdateSubjects",
        max: 500,
        build: (n) => ({ ids: makeCuids(n), active: true }),
      },
      {
        path: "admin.recordMeetingAttendance",
        max: 500,
        build: (n) => ({
          meetingId: CUID,
          entries: makeCuids(n).map((tutorId) => ({
            tutorId,
            status: "PRESENT",
          })),
        }),
      },
      {
        path: "admin.setPatrolOrder",
        max: 500,
        build: (n) => ({ roomIds: makeCuids(n) }),
      },
    ];

    for (const spec of specs) {
      const schema = procedureInputSchema(spec.path);
      expect(
        schema.safeParse(spec.build(spec.max)).success,
        `${spec.path} should accept exact max (${spec.max})`,
      ).toBe(true);
    }

    fc.assert(
      fc.property(
        fc.constantFrom(...specs),
        fc.integer({ min: 1, max: 25 }),
        (spec, excess) => {
          const schema = procedureInputSchema(spec.path);
          expect(schema.safeParse(spec.build(spec.max + excess)).success).toBe(
            false,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 12: Windowed queue backlog readiness & request-notice retry transitions (#1090)", () => {
  it("evaluateOperationalStatus is completely invariant to arbitrary historical counts and isolates slot readiness from queue alerts", () => {
    const countArb = fc.integer({ min: 0, max: 500 });
    const ageArb = fc.integer({ min: 0, max: 1200 });
    const snapshotArb: fc.Arbitrary<Extract<QueueBacklogSnapshot, { available: true }>> =
      fc.record({
        available: fc.constant(true as const),
        fetchedAt: fc.constant(1_700_000_000_000),
        windowSeconds: fc.constant(QUEUE_FAILURE_WINDOW_SECONDS),
        emailDelivery: fc.record({
          pending: countArb,
          failed: fc.integer({ min: 0, max: 3 }),
          uncertain: fc.integer({ min: 0, max: 3 }),
          oldestPendingSeconds: ageArb,
        }),
        sessionNotice: fc.record({
          pending: countArb,
          failed: fc.integer({ min: 0, max: 3 }),
          blocked: fc.integer({ min: 0, max: 3 }),
          oldestPendingSeconds: ageArb,
        }),
        studentSignupNotice: fc.record({
          pending: countArb,
          failed: fc.integer({ min: 0, max: 3 }),
          oldestPendingSeconds: ageArb,
        }),
        scheduledProgramRefresh: fc.record({
          due: countArb,
          blocked: fc.integer({ min: 0, max: 3 }),
          failed: fc.integer({ min: 0, max: 3 }),
          oldestDueSeconds: ageArb,
        }),
        historical: fc.record({
          emailDelivery: fc.record({ failed: countArb, uncertain: countArb }),
          sessionNotice: fc.record({ failed: countArb, blocked: countArb }),
          studentSignupNotice: fc.record({ failed: countArb }),
          scheduledProgramRefresh: fc.record({ blocked: countArb, failed: countArb }),
        }),
      });

    fc.assert(
      fc.property(
        snapshotArb,
        fc.record({
          emailDelivery: fc.record({ failed: countArb, uncertain: countArb }),
          sessionNotice: fc.record({ failed: countArb, blocked: countArb }),
          studentSignupNotice: fc.record({ failed: countArb }),
          scheduledProgramRefresh: fc.record({ blocked: countArb, failed: countArb }),
        }),
        fc.boolean(),
        fc.record({
          configured: fc.boolean(),
          waiting: fc.integer({ min: 0, max: 5 }),
          active: fc.integer({ min: 0, max: 20 }),
          max: fc.constantFrom(0, 10, 20),
        }),
        fc.record({
          started: fc.boolean(),
          connected: fc.boolean(),
        }),
        fc.record({
          degraded: fc.boolean(),
          degradedWorkers: fc.array(
            fc.constantFrom("notifications", "session-planning", "school-hours"),
            { maxLength: 2 },
          ),
        }),
        (queues, otherHistorical, shuttingDown, dbPool, pgListener, workers) => {
          const evalA = evaluateOperationalStatus({
            shuttingDown,
            dbPool,
            pgListener,
            workers,
            queues,
          });
          const evalB = evaluateOperationalStatus({
            shuttingDown,
            dbPool,
            pgListener,
            workers,
            queues: { ...queues, historical: otherHistorical },
          });

          // Historical counts never alter ok, ready, degraded, or reasons.
          expect(evalA).toEqual(evalB);
          expect(evalA.reasons).toEqual([
            ...evalA.readinessReasons,
            ...evalA.queueReasons,
          ]);
          expect(evalA.ready).toBe(
            !shuttingDown && evalA.readinessReasons.length === 0,
          );
          expect(evalA.degraded).toBe(evalA.reasons.length > 0);
          expect(evalA.ok).toBe(!shuttingDown && !evalA.degraded);

          // Queue backlog reasons alone never flip ready to false.
          const healthyInfra = evaluateOperationalStatus({
            shuttingDown: false,
            dbPool: { configured: true, waiting: 0, active: 1, max: 20 },
            pgListener: { started: true, connected: true },
            workers: { degraded: false, degradedWorkers: [] },
            queues,
          });
          expect(healthyInfra.ready).toBe(true);
          expect(healthyInfra.readinessReasons).toEqual([]);
          expect(healthyInfra.queueReasons).toEqual(
            evaluateQueueBacklogReasons(queues, QUEUE_STALE_THRESHOLD_SECONDS),
          );

          // Unavailable queues always fail closed on readiness.
          const unavailable = evaluateOperationalStatus({
            shuttingDown: false,
            dbPool: { configured: true, waiting: 0, active: 1, max: 20 },
            pgListener: { started: true, connected: true },
            workers: { degraded: false, degradedWorkers: [] },
            queues: { available: false, fetchedAt: 0 },
          });
          expect(unavailable.ready).toBe(false);
          expect(unavailable.readinessReasons).toContain("queues_unavailable");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveRequestDeliveryTransition keeps StudentSignupNotice PENDING while retries remain and transitions to FAILED only on terminal exhaustion", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 8 }),
        (sent, isCurrent, attempts, maxAttempts) => {
          const res = resolveRequestDeliveryTransition({
            sent,
            isCurrent,
            attempts,
            maxAttempts,
          });
          // Must always satisfy PostgreSQL StudentSignupNotice_state_check.
          expect(["PENDING", "SENT", "FAILED", "BLOCKED"]).toContain(
            res.signupNoticeState,
          );
          if (sent) {
            expect(res.deliveryStatus).toBe("SENT");
            expect(res.signupNoticeState).toBe("SENT");
            expect(res.terminal).toBe(true);
          } else if (!isCurrent) {
            expect(res.deliveryStatus).toBe("SUPERSEDED");
            expect(res.signupNoticeState).toBe("BLOCKED");
            expect(res.terminal).toBe(true);
          } else if (attempts >= maxAttempts) {
            expect(res.deliveryStatus).toBe("FAILED");
            expect(res.signupNoticeState).toBe("FAILED");
            expect(res.terminal).toBe(true);
          } else {
            expect(res.deliveryStatus).toBe("PENDING");
            expect(res.signupNoticeState).toBe("PENDING");
            expect(res.terminal).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Multi-attempt sequence using default MAX_REQUEST_DELIVERY_ATTEMPTS (5).
    for (let attempt = 1; attempt < MAX_REQUEST_DELIVERY_ATTEMPTS; attempt++) {
      const transient = resolveRequestDeliveryTransition({
        sent: false,
        isCurrent: true,
        attempts: attempt,
      });
      expect(transient.signupNoticeState).toBe("PENDING");
      expect(transient.terminal).toBe(false);
    }
    const exhausted = resolveRequestDeliveryTransition({
      sent: false,
      isCurrent: true,
      attempts: MAX_REQUEST_DELIVERY_ATTEMPTS,
    });
    expect(exhausted.signupNoticeState).toBe("FAILED");
    expect(exhausted.terminal).toBe(true);
  });
});

describe("Cluster 13: Patrol window matching & transitive merged survivor resolution (#1102, #1106)", () => {
  it("#1102 patrolOverlapsSessionWindow enforces exact MATCH_GRACE_MIN bounds, room/online guards, and non-midnight Session.date invariance", () => {
    const tzArb = fc.constantFrom("Asia/Shanghai", "UTC", "America/New_York");
    fc.assert(
      fc.property(
        tzArb,
        fc.integer({ min: 60, max: 1200 }),
        fc.integer({ min: 30, max: 120 }),
        fc.integer({ min: 0, max: 86_399_999 }),
        fc.integer({ min: -60, max: 60 }),
        fc.boolean(),
        fc.boolean(),
        (timeZone, startMin, duration, utcMsOfDay, minuteDelta, online, sameRoom) => {
          const endMin = Math.min(1439, startMin + duration);
          // Pick a base UTC day 2026-09-15 with arbitrary non-midnight UTC time-of-day
          const sessionDate = new Date(
            Date.UTC(2026, 8, 15, 0, 0, 0, 0) + utcMsOfDay,
          );
          const probeTime = new Date(
            Date.UTC(2026, 8, 15, 0, 0, 0, 0) +
              (startMin + minuteDelta) * 60_000,
          );
          const session = {
            actualRoomId: "room-A",
            online,
            date: sessionDate,
            startMin,
            endMin,
          };
          const obs = {
            roomId: sameRoom ? "room-A" : "room-B",
            observedAt: probeTime,
          };
          const matched = patrolOverlapsSessionWindow(session, obs, timeZone);

          const expectedSameDay =
            programDateKey(probeTime, timeZone) === "2026-09-15";
          const obsMin = programMinuteOfDay(probeTime, timeZone);
          const expectedInWindow =
            obsMin >= startMin - MATCH_GRACE_MIN &&
            obsMin <= endMin + MATCH_GRACE_MIN;

          expect(matched).toBe(
            !online && sameRoom && expectedSameDay && expectedInWindow,
          );
          // Invariance to Session.date's UTC time-of-day component
          const midnightSession = {
            ...session,
            date: new Date("2026-09-15T00:00:00.000Z"),
          };
          expect(matched).toBe(
            patrolOverlapsSessionWindow(midnightSession, obs, timeZone),
          );
          // Non-held 00:00–00:00 sessions never match any patrol observation (even at 00:00–00:15).
          expect(
            patrolOverlapsSessionWindow(
              { ...midnightSession, online: false, startMin: 0, endMin: 0 },
              {
                roomId: "room-1",
                observedAt: parseProgramDateTime("2026-09-15T00:05", timeZone),
              },
              timeZone,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1106 resolveMergedSurvivorId converges to terminal root across multi-hop chains, is idempotent, and returns null on cycles", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 8), { minLength: 1, maxLength: 8 }),
        (chain) => {
          const map = new Map<string, string>();
          for (let i = 0; i < chain.length - 1; i++) {
            map.set(chain[i]!, chain[i + 1]!);
          }
          const terminal = chain[chain.length - 1]!;
          for (const node of chain) {
            const resolved = resolveMergedSurvivorId(node, map);
            expect(resolved).toBe(terminal);
            expect(resolveMergedSurvivorId(resolved!, map)).toBe(terminal);
          }
          // Inserting a back-edge creates a cycle/lasso -> every node on/leading into cycle returns null
          const cyclic = new Map(map);
          cyclic.set(terminal, chain[0]!);
          for (const node of chain) {
            expect(resolveMergedSurvivorId(node, cyclic)).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1014 codeValidityPhrasing never overstates remaining validity, avoids zero units, and preserves locale purity across clamped TTLs", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 1, max: 60 * 60_000 }),
        emailLocaleArb,
        ianaTimeZoneArb,
        (now, remainingMs, locale, timeZone) => {
          const expiresAt = new Date(now.getTime() + remainingMs);
          const phrasing = codeValidityPhrasing(now, expiresAt, locale);
          const deadline = emailDeadline(
            { at: expiresAt, timeZone },
            { en: "Code expires", zh: "验证码有效期至" },
            locale,
          );

          // Never emits zero-unit copy.
          expect(phrasing.within).not.toMatch(
            /\b0\s+(minute|minutes|second|seconds)\b|\b0\s*(分钟|秒)/,
          );
          expect(phrasing.expiresIn).not.toMatch(
            /\b0\s+(minute|minutes|second|seconds)\b|\b0\s*(分钟|秒)/,
          );

          // Locale purity: EN contains no CJK; ZH contains no EN duration prose.
          if (locale === "en") {
            expect(phrasing.within).not.toMatch(/[\u4e00-\u9fff]/);
            expect(phrasing.expiresIn).not.toMatch(/[\u4e00-\u9fff]/);
            expect(deadline).toContain("Code expires:");
          } else {
            expect(phrasing.within).not.toMatch(/within|minutes?|seconds?/i);
            expect(phrasing.expiresIn).not.toMatch(/expires in|minutes?|seconds?/i);
            expect(deadline).toContain("验证码有效期至：");
          }
          expect(deadline).toContain(timeZone);

          // Never overstates validity (conservative floor rounding).
          if (remainingMs >= 60_000) {
            const expectedMin = Math.floor(remainingMs / 60_000);
            expect(expectedMin * 60_000).toBeLessThanOrEqual(remainingMs);
            if (locale === "en") {
              const unit = expectedMin === 1 ? "1 minute" : `${expectedMin} minutes`;
              expect(phrasing.within).toBe(`within ${unit}`);
              expect(phrasing.expiresIn).toBe(`expires in ${unit}`);
            } else {
              expect(phrasing.within).toBe(`请在 ${expectedMin} 分钟内`);
              expect(phrasing.expiresIn).toBe(`${expectedMin} 分钟内有效`);
            }
          } else if (remainingMs >= 1_000) {
            const expectedSec = Math.floor(remainingMs / 1_000);
            expect(expectedSec * 1_000).toBeLessThanOrEqual(remainingMs);
            if (locale === "en") {
              const unit = expectedSec === 1 ? "1 second" : `${expectedSec} seconds`;
              expect(phrasing.within).toBe(`within ${unit}`);
              expect(phrasing.expiresIn).toBe(`expires in ${unit}`);
            } else {
              expect(phrasing.within).toBe(`请在 ${expectedSec} 秒内`);
              expect(phrasing.expiresIn).toBe(`${expectedSec} 秒内有效`);
            }
          } else {
            if (locale === "en") {
              expect(phrasing.within).toBe("in under 1 second");
              expect(phrasing.expiresIn).toBe("expires in less than 1 second");
            } else {
              expect(phrasing.within).toBe("请在不到 1 秒内");
              expect(phrasing.expiresIn).toBe("有效期不足 1 秒");
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1015 resolveLegacyUnsubscribeStops aligns messages/reviews/reminders across category/selected/all while keeping info sub-topics isolated", () => {
    const scopeArb: fc.Arbitrary<UnsubscribeScope> = fc.constantFrom(
      "category",
      "selected",
      "all",
    );
    const categoryArb: fc.Arbitrary<UnsubscribeCategory> = fc.constantFrom(
      ...notificationCategories,
      "info",
      "review",
      "reminder",
    );
    const topicArb: fc.Arbitrary<NotificationCategory | null> = fc.oneof(
      fc.constant(null),
      fc.constantFrom(...notificationCategories),
    );
    const subsetArb = fc.subarray([...notificationCategories]);

    fc.assert(
      fc.property(
        scopeArb,
        topicArb,
        categoryArb,
        subsetArb,
        subsetArb,
        (scope, deliveryTopic, deliveryCategory, rawTopics, lockedList) => {
          const locked = new Set<NotificationCategory>(lockedList);
          const topics = rawTopics.filter((t) => !locked.has(t));
          const topicSet = new Set(topics);
          const stops = resolveLegacyUnsubscribeStops({
            scope,
            deliveryTopic,
            deliveryCategory,
            topics,
            locked,
          });

          expect(stops.stopMessages).toBe(
            !locked.has("messages") && topicSet.has("messages"),
          );
          expect(stops.stopReview).toBe(
            !locked.has("reviews") && topicSet.has("reviews"),
          );
          expect(stops.stopReminders).toBe(
            !locked.has("reminders") && topicSet.has("reminders"),
          );

          const unlockedInfo = informationCategories.filter(
            (t) => !locked.has(t),
          );
          if (scope === "category" && deliveryTopic !== null) {
            // Category unsubscribe on any topic-tagged row never disables legacy emailInfo.
            expect(stops.stopInfo).toBe(false);
          } else if (scope === "category" && deliveryCategory === "info") {
            expect(stops.stopInfo).toBe(unlockedInfo.length > 0);
          } else if (scope === "all") {
            expect(stops.stopInfo).toBe(unlockedInfo.length > 0);
          } else if (scope === "selected") {
            expect(stops.stopInfo).toBe(
              unlockedInfo.length > 0 &&
                unlockedInfo.every((t) => topicSet.has(t)),
            );
          } else {
            expect(stops.stopInfo).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1016/#1312 isTutorInterviewEvent matches exclusively tutor-only interview email events", () => {
    const allowed = new Set<string>(tutorInterviewEmailEvents);
    expect([...allowed].sort()).toEqual([
      "interview_panel_assigned",
      "interview_scheduled",
      "interview_votes_ready",
    ]);
    for (const event of notificationEvents) {
      expect(isTutorInterviewEvent(event)).toBe(allowed.has(event));
    }
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.constant(null), fc.constant(undefined)),
        (candidate) => {
          expect(isTutorInterviewEvent(candidate)).toBe(
            typeof candidate === "string" && allowed.has(candidate),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("#1312 canReceiveTutorInterviewNotice admits only live participating accounts with an ACTIVE tutor record", () => {
    expect(canReceiveTutorInterviewNotice(null)).toBe(false);
    expect(canReceiveTutorInterviewNotice(undefined)).toBe(false);
    fc.assert(
      fc.property(
        fc.constantFrom(
          "HEAD",
          "ADMIN",
          "COORDINATOR",
          "TUTOR",
          "CREW",
          "STUDENT",
          "VIEWER",
        ),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safeIdArb(1, 16), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            reason: fc.oneof(
              fc.constant(null),
              fc.constant("GRADUATED"),
              fc.constant("TRANSFERRED"),
              fc.constant(""),
              fc.string({ minLength: 1, maxLength: 20 }),
            ),
          }),
        ),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            status: fc.constantFrom(
              "ACTIVE",
              "OPTED_OUT",
              "GRADUATED",
              "TRANSFERRED",
              "ARCHIVED",
              "PENDING",
            ),
          }),
        ),
        (
          role,
          suspendedAt,
          mergedIntoId,
          recoveryVoidedAt,
          tutorAccessRevoked,
          schoolDeparture,
          tutor,
        ) => {
          const expected =
            suspendedAt === null &&
            !mergedIntoId &&
            recoveryVoidedAt === null &&
            role !== "VIEWER" &&
            schoolDeparture?.reason == null &&
            !tutorAccessRevoked &&
            tutor?.status === "ACTIVE";
          expect(
            canReceiveTutorInterviewNotice({
              role,
              suspendedAt,
              mergedIntoId,
              recoveryVoidedAt,
              tutorAccessRevoked,
              schoolDeparture,
              tutor,
            }),
          ).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1399 canReceiveAnnouncementNotice enforces destination-scoped live tutor and management/observer eligibility", () => {
    expect(isAnnouncementEvent("announcement_published")).toBe(true);
    expect(isAnnouncementEvent("program_update")).toBe(false);
    expect(canReceiveAnnouncementNotice(null, "/dashboard")).toBe(false);
    expect(canReceiveAnnouncementNotice(undefined, "/admin/announcements")).toBe(
      false,
    );
    fc.assert(
      fc.property(
        fc.constantFrom(
          "HEAD",
          "ADMIN",
          "COORDINATOR",
          "TUTOR",
          "CREW",
          "STUDENT",
          "VIEWER",
        ),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safeIdArb(1, 16), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            reason: fc.oneof(
              fc.constant(null),
              fc.constant("GRADUATED"),
              fc.constant("TRANSFERRED"),
              fc.string({ minLength: 1, maxLength: 20 }),
            ),
          }),
        ),
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            status: fc.constantFrom(
              "ACTIVE",
              "OPTED_OUT",
              "GRADUATED",
              "TRANSFERRED",
              "ARCHIVED",
              "PENDING",
            ),
          }),
        ),
        fc.constantFrom(
          "/dashboard",
          "/admin/announcements",
          null,
          undefined,
          "/",
        ),
        (
          role,
          suspendedAt,
          mergedIntoId,
          recoveryVoidedAt,
          tutorAccessRevoked,
          schoolDeparture,
          tutor,
          destination,
        ) => {
          const liveNonDeparted =
            suspendedAt === null &&
            !mergedIntoId &&
            recoveryVoidedAt === null &&
            !schoolDeparture?.reason;
          const isMgmt = ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].includes(
            role,
          );
          const isActiveTutor =
            role !== "VIEWER" &&
            !tutorAccessRevoked &&
            tutor?.status === "ACTIVE";
          const expected =
            liveNonDeparted &&
            (destination?.startsWith("/admin")
              ? isMgmt
              : destination?.startsWith("/dashboard")
                ? isActiveTutor
                : isActiveTutor || isMgmt);
          expect(
            canReceiveAnnouncementNotice(
              {
                role,
                suspendedAt,
                mergedIntoId,
                recoveryVoidedAt,
                tutorAccessRevoked,
                schoolDeparture,
                tutor,
              },
              destination,
            ),
          ).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1017 isRequestAppealWindowOpen matches verifyRequestAppealToken exactly and gates expired appeal CTAs", () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "property-request-appeal-secret");
    try {
      fc.assert(
        fc.property(
          safeIdArb(1, 24),
          boundedDateArb,
          fc.integer({ min: -5_000, max: 5_000 }),
          fc.constantFrom("application", "signup"),
          emailLocaleArb,
          (id, createdAt, offsetMs, requestKind, locale) => {
            const rawExpiryMs = createdAt.getTime() + REQUEST_APPEAL_TTL_MS;
            const now = rawExpiryMs + offsetMs;
            const token = requestAppealToken(id, createdAt);
            const verified = verifyRequestAppealToken(token, now) !== null;
            const open = isRequestAppealWindowOpen(createdAt, now);

            // Exact millisecond parity across whole-second truncation boundaries.
            expect(open).toBe(verified);

            const copy = requestNoticeEmailCopy(
              {
                id,
                createdAt,
                requestKind,
                requestInvalid: true,
                requestSubmittedAt: createdAt,
                requestTimeZone: "Asia/Shanghai",
                requestReason: null,
              },
              false,
              undefined,
              locale,
              now,
            );
            if (open) {
              expect(copy.presentation.action.url).toContain(
                "/request-appeal?token=",
              );
              const emittedToken = new URL(
                copy.presentation.action.url,
              ).searchParams.get("token")!;
              expect(verifyRequestAppealToken(emittedToken, now)).toBe(id);
            } else {
              expect(copy.presentation.action.url).toBe(
                "https://school.example.test/privacy#contact",
              );
              expect(copy.text).not.toContain("/request-appeal");
              expect(copy.text).not.toContain("?token=");
            }
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Cluster 14: Email delivery priority, lane isolation, stuck-requeue guards, and calendar wake math (#1005, #1012)", () => {
  const categoryArb = fc.constantFrom(
    "security",
    "request_service",
    "school_hours",
    "reminder",
    "review",
    "messages",
    "info",
    "information",
    "monthly_hours",
    "unknown_legacy",
  );

  it("#1005 emailDeliveryPriorityRank and compareStuckDeliveryOrder enforce strict urgency ordering and total weak order", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: safeIdArb(2, 10),
            category: categoryArb,
            createdAt: boundedDateArb,
          }),
          { minLength: 2, maxLength: 30 },
        ),
        (rows) => {
          const unique = Array.from(
            new Map(rows.map((r) => [r.id, r])).values(),
          );
          const sorted = [...unique].sort(compareStuckDeliveryOrder);
          for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1]!;
            const curr = sorted[i]!;
            const prevRank = emailDeliveryPriorityRank(prev.category);
            const currRank = emailDeliveryPriorityRank(curr.category);
            expect(prevRank).toBeLessThanOrEqual(currRank);
            if (prevRank === currRank) {
              expect(prev.createdAt.getTime()).toBeLessThanOrEqual(
                curr.createdAt.getTime(),
              );
              if (prev.createdAt.getTime() === curr.createdAt.getTime()) {
                expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0);
              }
            }
            // Antisymmetry of comparator
            expect(Math.sign(compareStuckDeliveryOrder(prev, curr))).toBe(
              -Math.sign(compareStuckDeliveryOrder(curr, prev)),
            );
          }
          // Strict tier dominance regardless of timestamp
          expect(emailDeliveryPriorityRank("security")).toBeLessThan(
            emailDeliveryPriorityRank("request_service"),
          );
          expect(emailDeliveryPriorityRank("request_service")).toBe(
            emailDeliveryPriorityRank("school_hours"),
          );
          expect(emailDeliveryPriorityRank("school_hours")).toBeLessThan(
            emailDeliveryPriorityRank("reminder"),
          );
          expect(emailDeliveryPriorityRank("reminder")).toBeLessThan(
            emailDeliveryPriorityRank("review"),
          );
          expect(emailDeliveryPriorityRank("review")).toBe(
            emailDeliveryPriorityRank("messages"),
          );
          expect(emailDeliveryPriorityRank("messages")).toBeLessThan(
            emailDeliveryPriorityRank("info"),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1005 partitionDeliveryLanes preserves exact bijection, strict channel isolation, and per-recipient serial order", () => {
    const itemArb = fc.record({
      id: safeIdArb(3, 12),
      category: categoryArb,
      userId: fc.option(fc.constantFrom("u1", "u2", "u3", "u4"), { nil: null }),
      recipient: fc.constantFrom("a@ex.test", "b@ex.test", "c@ex.test"),
    });
    fc.assert(
      fc.property(fc.array(itemArb, { minLength: 0, maxLength: 40 }), (raw) => {
        const items = raw.map((item, idx) => ({ ...item, id: `${item.id}-${idx}` }));
        const indexById = new Map(items.map((item, idx) => [item.id, idx]));
        const { security, program } = partitionDeliveryLanes(items);

        const flatSecurity = security.flat();
        const flatProgram = program.flat();

        // Exact bijection: no drops, no duplicates
        expect(flatSecurity.length + flatProgram.length).toBe(items.length);
        expect(new Set([...flatSecurity, ...flatProgram].map((r) => r.id)).size).toBe(
          items.length,
        );

        // Strict channel separation
        expect(flatSecurity.every((r) => r.category === "security")).toBe(true);
        expect(flatProgram.every((r) => r.category !== "security")).toBe(true);

        // Within each lane: disjoint keys per bucket, original order preserved within
        // each bucket, and buckets ordered by their first claimed item.
        for (const lane of [security, program]) {
          const seenKeys = new Set<string>();
          let prevBucketFirstIdx = -1;
          for (const bucket of lane) {
            expect(bucket.length).toBeGreaterThan(0);
            const firstIdx = indexById.get(bucket[0]!.id)!;
            expect(firstIdx).toBeGreaterThan(prevBucketFirstIdx);
            prevBucketFirstIdx = firstIdx;

            const bucketKey = bucket[0]!.userId
              ? `user:${bucket[0]!.userId}`
              : `anon:${bucket[0]!.recipient}`;
            expect(seenKeys.has(bucketKey)).toBe(false);
            seenKeys.add(bucketKey);

            let prevIdx = -1;
            for (const item of bucket) {
              const key = item.userId
                ? `user:${item.userId}`
                : `anon:${item.recipient}`;
              expect(key).toBe(bucketKey);
              const idx = indexById.get(item.id)!;
              expect(idx).toBeGreaterThan(prevIdx);
              prevIdx = idx;
            }
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1005 isStuckDeliveryEligibleForRequeue always rejects retired monthly_hours, recovery cancellations, expired reminders, and closed-window calendar rows", () => {
    const baseNow = new Date("2026-11-02T05:00:00.000Z"); // 13:00 Asia/Shanghai (past 12:00 cutoff!)
    const env = {
      now: baseNow,
      timeZone: "Asia/Shanghai",
      securityAvailable: true,
      serviceAvailable: true,
      programAvailable: true,
    };

    fc.assert(
      fc.property(
        fc.constantFrom("FAILED", "PENDING", "SENT", "SKIPPED", "UNCERTAIN"),
        fc.integer({ min: 0, max: 6 }),
        categoryArb,
        fc.boolean(),
        fc.integer({ min: -120, max: 2000 }),
        fc.constantFrom(60, 1440),
        (status, attempts, category, recoveryCancelled, startOffsetMin, leadMinutes) => {
          const startsAt = new Date(
            baseNow.getTime() + startOffsetMin * 60_000,
          ).toISOString();
          const eligible = isStuckDeliveryEligibleForRequeue(
            {
              status,
              attempts,
              category,
              event:
                category === "reminder"
                  ? "meeting_upcoming"
                  : "program_update",
              userId: "u1",
              attemptStartedAt: null,
              leaseUntil: null,
              context:
                category === "reminder" ? { startsAt, leadMinutes } : null,
              recoveryCancelled,
            },
            env,
          );

          if (category === "monthly_hours" || recoveryCancelled) {
            expect(eligible).toBe(false);
          }
          if (status !== "FAILED" && !(status === "PENDING" && attempts > 0)) {
            expect(eligible).toBe(false);
          }
          if (category === "reminder") {
            const dueMs =
              Date.parse(startsAt) - leadMinutes * 60_000 + 10 * 60_000;
            const notExpired =
              Date.parse(startsAt) > baseNow.getTime() &&
              baseNow.getTime() <= dueMs;
            if (!notExpired) expect(eligible).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // At 13:00 local on 2026-11-02:
    // - school_calendar_upcoming for 2026-11-02 is closed (>= 12:00) -> rejected
    // - school_calendar_upcoming for 2026-11-03 is eligible -> accepted
    // - school_calendar_changed for 2026-11-02 is same-day -> accepted
    // - school_calendar_changed for 2026-11-01 is past-date -> rejected
    const calCandidate = (event: string, schoolDate: string) =>
      isStuckDeliveryEligibleForRequeue(
        {
          status: "FAILED",
          attempts: 5,
          category: "info",
          event,
          userId: "u1",
          attemptStartedAt: null,
          leaseUntil: null,
          context: { schoolDate },
        },
        env,
      );
    expect(calCandidate("school_calendar_upcoming", "2026-11-02")).toBe(false);
    expect(calCandidate("school_calendar_upcoming", "2026-11-03")).toBe(true);
    expect(calCandidate("school_calendar_changed", "2026-11-02")).toBe(true);
    expect(calCandidate("school_calendar_changed", "2026-11-01")).toBe(false);
    expect(calCandidate("school_calendar_reset", "2026-11-01")).toBe(false);
  });

  it("isUnreviewedUncertainDelivery stays strictly disjoint from resendStuckEmails and clears permanently once reviewed", () => {
    const baseNow = new Date("2026-11-02T05:00:00.000Z");
    const env = {
      now: baseNow,
      timeZone: "Asia/Shanghai",
      securityAvailable: true,
      serviceAvailable: true,
      programAvailable: true,
    };
    const statusArb = fc.constantFrom(
      "PENDING",
      "SENDING",
      "SENT",
      "FAILED",
      "SKIPPED",
      "CANCELLED",
      "CANCELLED_RECOVERY",
      "UNCERTAIN",
      "UNCERTAIN_RECOVERY",
    );

    fc.assert(
      fc.property(
        statusArb,
        categoryArb,
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 5 }),
        (status, category, hasAttemptStarted, isReviewed, attempts) => {
          const attemptStartedAt = hasAttemptStarted
            ? new Date("2026-11-01T12:00:00.000Z")
            : null;
          const outcomeReviewedAt = isReviewed
            ? new Date("2026-11-02T04:00:00.000Z")
            : null;
          const unreviewedUncertain = isUnreviewedUncertainDelivery({
            status,
            category,
            attemptStartedAt,
            outcomeReviewedAt,
          });
          const requeueable = isStuckDeliveryEligibleForRequeue(
            {
              status,
              attempts,
              category,
              event: "announcement_published",
              userId: "u1",
              attemptStartedAt,
              leaseUntil: null,
              context: null,
            },
            env,
          );

          // Reviewed rows never stay in the unreviewed uncertain bucket.
          if (isReviewed) expect(unreviewedUncertain).toBe(false);
          // Unreviewed uncertain rows and requeueable stuck rows are strictly disjoint.
          expect(unreviewedUncertain && requeueable).toBe(false);
          // Acknowledging an uncertain row never makes it eligible for SMTP replay.
          if (status === "UNCERTAIN" || status === "UNCERTAIN_RECOVERY") {
            expect(requeueable).toBe(false);
            expect(unreviewedUncertain).toBe(!isReviewed);
          }
          // Terminal non-uncertain outcomes are never classified as uncertain.
          if (["SENT", "SKIPPED", "CANCELLED", "CANCELLED_RECOVERY"].includes(status)) {
            expect(unreviewedUncertain).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 24 }), { maxLength: 140 }),
        (rawIds) => {
          const once = normalizeAcknowledgeDeliveryIds(rawIds);
          const twice = normalizeAcknowledgeDeliveryIds(once);
          expect(twice).toEqual(once);
          expect(once.length).toBeLessThanOrEqual(UNCERTAIN_REVIEW_BATCH_LIMIT);
          expect(new Set(once).size).toBe(once.length);
          expect(once.every((id) => id.length > 0 && id === id.trim())).toBe(
            true,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1012 minEligibleSchoolCalendarDate agrees with schoolCalendarReminderDue and never masks Day 2+ evening reminders", () => {
    const tzArb = fc.constantFrom("Asia/Shanghai", "America/New_York", "UTC");
    const instantArb = fc
      .integer({
        min: Date.parse("2026-03-01T00:00:00Z"),
        max: Date.parse("2026-12-31T23:59:00Z"),
      })
      .map((ms) => new Date(ms));

    fc.assert(
      fc.property(instantArb, tzArb, (now, timeZone) => {
        const floor = minEligibleSchoolCalendarDate(now, timeZone);
        const today = programDateKey(now, timeZone);
        const tomorrow = nextCalendarDate(today);
        const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000)
          .toISOString()
          .slice(0, 10);

        // Floor must always be today (before noon) or tomorrow (at/after noon).
        expect([today, tomorrow]).toContain(floor);

        // No date strictly before floor can ever be inside its advance reminder window.
        for (const d of [yesterday, today]) {
          if (d < floor) {
            expect(schoolCalendarReminderDue(d, now, timeZone)).toBe(false);
          }
        }

        // Consecutive active holidays [today, tomorrow]: picking MIN(date >= floor)
        // MUST return tomorrow whenever tomorrow's advance window is open (after 18:00 today).
        const selected = [today, tomorrow].find((d) => d >= floor)!;
        if (schoolCalendarReminderDue(tomorrow, now, timeZone)) {
          expect(selected).toBe(tomorrow);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1012 computeNextRecurringReminderWakeMs matches resolveSchoolCalendarDay across weekend make-up days, swaps, and closures", () => {
    const startMinArb = fc.integer({ min: 8 * 60, max: 18 * 60 });
    const weekdayArb = fc.integer({ min: 1, max: 5 });

    fc.assert(
      fc.property(
        weekdayArb,
        startMinArb,
        fc.boolean(),
        (targetWeekday, startMin, isSchoolDay) => {
          // 2026-11-07 is Saturday. Probe on Friday 2026-11-06 00:00 Asia/Shanghai.
          const tz = "Asia/Shanghai";
          const nowMs = parseProgramDateTime("2026-11-06T00:00", tz).getTime();
          const slot = targetWeekday * 1440 + startMin;
          const overrides: SchoolCalendarOverride[] = [
            {
              date: "2026-11-07",
              isSchoolDay,
              timetableWeekday: isSchoolDay ? targetWeekday : null,
              active: true,
            },
            // Close the following civil occurrence of targetWeekday so Saturday's override is isolated.
            {
              date: "2026-11-06",
              isSchoolDay: false,
              timetableWeekday: null,
              active: true,
            },
          ];

          const wakeMs = computeNextRecurringReminderWakeMs(
            nowMs,
            tz,
            [slot],
            overrides,
          );
          const resolvedSat = resolveSchoolCalendarDay("2026-11-07", overrides);
          const hh = String(Math.floor(startMin / 60)).padStart(2, "0");
          const mm = String(startMin % 60).padStart(2, "0");
          const expectedSatDue24h =
            parseProgramDateTime(`2026-11-07T${hh}:${mm}`, tz).getTime() -
            1440 * 60_000;

          if (resolvedSat.effectiveTimetableWeekday === targetWeekday) {
            expect(wakeMs).toBe(expectedSatDue24h);
          } else {
            expect(wakeMs).not.toBe(expectedSatDue24h);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("weekly Monday 12:00 account-requirements schedule, wake convergence, reminder keys, and stuck-requeue window invariants hold across time zones", () => {
    const tzArb = fc.constantFrom(
      "Asia/Shanghai",
      "UTC",
      "America/New_York",
      "Europe/London",
      "Australia/Sydney",
    );
    const instantArb = fc.date({
      min: new Date("2025-01-01T00:00:00.000Z"),
      max: new Date("2030-12-31T23:59:59.000Z"),
      noInvalidDate: true,
    });

    fc.assert(
      fc.property(instantArb, tzArb, (now, timeZone) => {
        const win = currentAccountRequirementsWindow(now, timeZone);
        const wakeMs = computeNextAccountRequirementsWakeMs(
          now.getTime(),
          timeZone,
        );
        expect(wakeMs).not.toBeNull();
        expect(wakeMs!).toBeGreaterThanOrEqual(now.getTime());
        expect(wakeMs! - now.getTime()).toBeLessThanOrEqual(
          7 * 24 * 60 * 60_000 + 2 * 60 * 60_000,
        );

        const localDate = programDateKey(now, timeZone);
        const weekday = isoWeekdayOfDateKey(localDate);
        const minute = programMinuteOfDay(now, timeZone);

        if (win) {
          expect(weekday).toBe(1);
          expect(minute).toBeGreaterThanOrEqual(12 * 60);
          expect(minute).toBeLessThan(13 * 60);
          expect(win.weekDate).toBe(localDate);
          expect(win.windowEnd.getTime() - win.scheduledAt.getTime()).toBe(
            ACCOUNT_REQUIREMENTS_WINDOW_MS,
          );
          expect(wakeMs).toBe(now.getTime());
        } else {
          expect(weekday === 1 && minute >= 12 * 60 && minute < 13 * 60).toBe(
            false,
          );
          expect(wakeMs!).toBeGreaterThan(now.getTime());
          const atWake = currentAccountRequirementsWindow(
            new Date(wakeMs!),
            timeZone,
          );
          expect(atWake).not.toBeNull();
          expect(atWake!.scheduledAt.getTime()).toBe(wakeMs);
        }

        // Stuck requeue accepts account_requirements strictly inside its [scheduledAt, scheduledAt + 60m) window.
        const scheduledAt = new Date(wakeMs!);
        const eligibleNow = isStuckDeliveryEligibleForRequeue(
          {
            status: "FAILED",
            attempts: 1,
            category: ACCOUNT_REQUIREMENTS_CATEGORY,
            event: ACCOUNT_REQUIREMENTS_EVENT,
            userId: "user-1",
            attemptStartedAt: null,
            leaseUntil: null,
            context: { scheduledAt: scheduledAt.toISOString() },
          },
          {
            now,
            timeZone,
            securityAvailable: true,
            serviceAvailable: true,
            programAvailable: true,
          },
        );
        expect(eligibleNow).toBe(win !== null);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Reminder keys are deterministic and distinct across weeks and users (at most once per user per week).
    fc.assert(
      fc.property(
        fc.constantFrom("2026-12-14", "2026-12-21"),
        safeIdArb(2, 16),
        safeIdArb(2, 16),
        (weekDate, userId, otherUserId) => {
          expect(accountRequirementsReminderKey(weekDate, userId)).toBe(
            accountRequirementsReminderKey(weekDate, userId),
          );
          const nextWeek = weekDate === "2026-12-14" ? "2026-12-21" : "2026-12-14";
          expect(accountRequirementsReminderKey(weekDate, userId)).not.toBe(
            accountRequirementsReminderKey(nextWeek, userId),
          );
          if (userId !== otherUserId) {
            expect(accountRequirementsReminderKey(weekDate, userId)).not.toBe(
              accountRequirementsReminderKey(weekDate, otherUserId),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces bounded Sunday 16:00–17:00 weekly schedule windows, wake monotonicity, stuck requeue bounds, and deterministic keys", () => {
    const tzArb = fc.constantFrom(
      "Asia/Shanghai",
      "UTC",
      "America/New_York",
      "Europe/London",
      "Australia/Sydney",
    );
    const instantArb = fc.date({
      min: new Date("2025-01-01T00:00:00.000Z"),
      max: new Date("2030-12-31T23:59:59.000Z"),
      noInvalidDate: true,
    });

    fc.assert(
      fc.property(instantArb, tzArb, (now, timeZone) => {
        const win = currentWeeklyScheduleWindow(now, timeZone);
        const wakeMs = computeNextWeeklyScheduleWakeMs(now.getTime(), timeZone);
        expect(wakeMs).not.toBeNull();
        expect(wakeMs!).toBeGreaterThanOrEqual(now.getTime());
        expect(wakeMs! - now.getTime()).toBeLessThanOrEqual(
          7 * 24 * 60 * 60_000 + 2 * 60 * 60_000,
        );

        const localDate = programDateKey(now, timeZone);
        const weekday = weeklyScheduleIsoWeekday(localDate);
        const minute = programMinuteOfDay(now, timeZone);

        if (win) {
          expect(weekday).toBe(7);
          expect(minute).toBeGreaterThanOrEqual(16 * 60);
          expect(minute).toBeLessThan(17 * 60);
          expect(win.sendDate).toBe(localDate);
          expect(weeklyScheduleIsoWeekday(win.weekStartDate)).toBe(1);
          expect(weeklyScheduleIsoWeekday(win.weekEndDate)).toBe(7);
          expect(win.windowEnd.getTime() - win.scheduledAt.getTime()).toBe(
            WEEKLY_SCHEDULE_WINDOW_MS,
          );
          expect(wakeMs).toBe(now.getTime());
        } else {
          expect(weekday === 7 && minute >= 16 * 60 && minute < 17 * 60).toBe(
            false,
          );
          expect(wakeMs!).toBeGreaterThan(now.getTime());
          const atWake = currentWeeklyScheduleWindow(
            new Date(wakeMs!),
            timeZone,
          );
          expect(atWake).not.toBeNull();
          expect(atWake!.scheduledAt.getTime()).toBe(wakeMs);
        }

        const scheduledAt = new Date(wakeMs!);
        const eligibleNow = isStuckDeliveryEligibleForRequeue(
          {
            status: "FAILED",
            attempts: 1,
            category: WEEKLY_SCHEDULE_CATEGORY,
            event: WEEKLY_SCHEDULE_EVENT,
            userId: "user-1",
            attemptStartedAt: null,
            leaseUntil: null,
            context: { scheduledAt: scheduledAt.toISOString() },
          },
          {
            now,
            timeZone,
            securityAvailable: true,
            serviceAvailable: true,
            programAvailable: true,
          },
        );
        expect(eligibleNow).toBe(win !== null);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("2026-12-21", "2026-12-28"),
        safeIdArb(2, 16),
        safeIdArb(2, 16),
        fc.constantFrom("a@example.test", "b@example.test"),
        (weekStart, userId, otherUserId, recipient) => {
          expect(weeklyScheduleReminderKey(weekStart, userId, recipient)).toBe(
            weeklyScheduleReminderKey(weekStart, userId, recipient),
          );
          const nextWeek =
            weekStart === "2026-12-21" ? "2026-12-28" : "2026-12-21";
          expect(
            weeklyScheduleReminderKey(weekStart, userId, recipient),
          ).not.toBe(weeklyScheduleReminderKey(nextWeek, userId, recipient));
          if (userId !== otherUserId) {
            expect(
              weeklyScheduleReminderKey(weekStart, userId, recipient),
            ).not.toBe(
              weeklyScheduleReminderKey(weekStart, otherUserId, recipient),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps email subjects concise, single-line, and free of trailing course suffixes across builders and locales", () => {
    const deadline = {
      at: new Date("2026-12-20T08:00:00.000Z"),
      timeZone: "Asia/Shanghai",
    };
    const url = "https://school.example.test/continue";
    const sessionEvents = [
      "suggestion",
      "schedule_updated",
      "proposed",
      "cancellation_rejected",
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
    ] as const;
    const cancelKindEvents = [
      "proposed",
      "response_accepted",
      "response_autoaccepted",
    ] as const;
    const invitationKinds = [
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "TUTOR",
      "CREW",
      "TUTEE",
      "VIEWER",
      "HISTORY",
      "UNKNOWN",
    ] as const;
    const appealKinds = [
      "INVALID_FLAGGED",
      "APPEAL_ACCEPTED",
      "APPEAL_REJECTED",
    ] as const;
    const requestKinds = ["application", "signup", "survey", "unknown"] as const;
    const accountRequirementCombos = [
      { fields: ["username"] as const, policies: [] as const },
      { fields: [] as const, policies: ["tutee-policy"] as const },
      { fields: ["academics"] as const, policies: ["tutor-policy"] as const },
    ] as const;

    const assertConcise = (subject: string, maxLen: number) => {
      expect(subject.trim().length).toBeGreaterThan(0);
      expect(subject.length).toBeLessThanOrEqual(maxLen);
      expect(subject).not.toMatch(/[\r\n]/);
    };

    // Exhaustive coverage over every finite enum and locale.
    for (const locale of ["en", "zh"] as const) {
      const maxLen = locale === "en" ? 32 : 16;
      for (const notifEvent of notificationEvents) {
        assertConcise(notificationEmailCopy(notifEvent, {}, locale).subject, maxLen);
      }
      for (const event of sessionEvents) {
        for (const obsolete of [false, true]) {
          assertConcise(
            sessionPlanningNoticeCopy(event, {}, obsolete, locale).subject,
            maxLen,
          );
        }
      }
      for (const event of cancelKindEvents) {
        const copy = sessionPlanningNoticeCopy(
          event,
          { kind: "CANCEL" },
          false,
          locale,
        );
        assertConcise(copy.subject, maxLen);
        expect(copy.subject).not.toBe(
          sessionPlanningNoticeCopy(event, {}, false, locale).subject,
        );
      }
      for (const invKind of invitationKinds) {
        const purpose = invitationPurpose(invKind);
        assertConcise(
          invitationVerificationEmailCopy({
            code: "0012",
            purpose,
            deadline,
            url,
            locale,
          }).subject,
          maxLen,
        );
        assertConcise(
          invitationEmailCopy({
            code: "A2B3C",
            purpose,
            deadline,
            url,
            locale,
          }).subject,
          maxLen,
        );
      }
      assertConcise(
        tutoringSignupEmailCopy({ code: "0012", url, deadline, locale }).subject,
        maxLen,
      );
      assertConcise(
        historyInvitationEmailCopy({
          scope: { en: "Records.", zh: "记录。" },
          url,
          exact: true,
          locale,
        }).subject,
        maxLen,
      );
      for (const appealKind of appealKinds) {
        assertConcise(
          signupAppealEmailCopy({ kind: appealKind, appealUrl: url, locale })
            .subject,
          maxLen,
        );
      }
      for (const rescheduled of [false, true]) {
        assertConcise(
          interviewScheduledEmailCopy({
            startsAt: deadline.at,
            timeZone: deadline.timeZone,
            rescheduled,
            locale,
          }).subject,
          maxLen,
        );
      }
      for (const reqKind of requestKinds) {
        for (const reqInvalid of [false, true]) {
          assertConcise(
            requestNoticeEmailCopy(
              {
                id: "req-1",
                createdAt: deadline.at,
                requestKind: reqKind,
                requestInvalid: reqInvalid,
                requestSubmittedAt: deadline.at,
                requestTimeZone: deadline.timeZone,
                requestReason: null,
              },
              false,
              url,
              locale,
            ).subject,
            maxLen,
          );
        }
      }
      for (const combo of accountRequirementCombos) {
        assertConcise(
          accountRequirementsEmailCopy({
            missingFields: combo.fields,
            missingPolicies: combo.policies,
            link: url,
            createdAt: deadline.at,
            timeZone: deadline.timeZone,
            locale,
          }).subject,
          maxLen,
        );
      }
      assertConcise(
        weeklyScheduleEmailCopy({
          weekStartDate: "2026-12-21",
          weekEndDate: "2026-12-27",
          roleScope: "tutor",
          items: [
            {
              id: "cohort:1:tutor",
              kind: "tutoring",
              role: "tutor",
              date: "2026-12-21",
              startsAt: "2026-12-21T07:30:00.000Z",
              endsAt: "2026-12-21T08:15:00.000Z",
              title: "Mathematics",
              partnerLabel: "Alex Chen",
              location: { online: false, roomName: "204" },
              tag: null,
            },
          ],
          calendarNotices: [],
          pendingRescheduleCount: 0,
          link: url,
          createdAt: deadline.at,
          timeZone: deadline.timeZone,
          locale,
        }).subject,
        maxLen,
      );
      for (const label of Object.values(verificationSubjectLabels)) {
        assertConcise(label[locale], maxLen);
      }
    }

    // Property checks for arbitrary course labels and school-hours month/revision combinations.
    fc.assert(
      fc.property(
        emailLocaleArb,
        fc.constantFrom(...sessionEvents),
        fc.boolean(),
        fc.boolean(),
        fc
          .string({ minLength: 12, maxLength: 60 })
          .map((s) => `Course ${s.replace(/[\r\n\t\x00-\x1f\x7f]/g, "x")}`),
        fc.integer({ min: 2025, max: 2030 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 25 }),
        fc.boolean(),
        (locale, sessionEvent, obsolete, isPause, longCourse, year, month, revision, reminder) => {
          const maxLen = locale === "en" ? 32 : 16;
          const session = sessionPlanningNoticeCopy(
            isPause ? "cancelled" : sessionEvent,
            {
              subjectLabel: longCourse,
              ...(isPause
                ? {
                    outcomeReason: "TUTORING_PAUSE",
                    pauseStartDate: "2026-12-14",
                    pauseEndDate: "2026-12-18",
                  }
                : {}),
            },
            obsolete,
            locale,
          );
          expect(session.subject).not.toContain(longCourse.trim());
          assertConcise(session.subject, maxLen);

          const schoolEmail = schoolHoursEmailCopy({
            locale,
            reminder,
            reportUrl: url,
            report: {
              month: `${year}-${String(month).padStart(2, "0")}`,
              revision,
              generatedAt: deadline.at.toISOString(),
              timeZone: deadline.timeZone,
              includeStatistics: false,
              postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
              rows: [],
              totals: {
                people: 0,
                tutoringChange: 0,
                crewChange: 0,
                hoursToAdd: 0,
                monthAmount: 0,
              },
            },
          });
          const schoolMaxLen = locale === "en" ? 41 : 25;
          assertConcise(schoolEmail.subject, schoolMaxLen);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 25: Post-lock crew.submitPatrol live eligibility & feature guard invariants (#1285)", () => {
  const roleArb = fc.constantFrom(
    "HEAD",
    "ADMIN",
    "COORDINATOR",
    "TUTOR",
    "CREW",
    "STUDENT",
    "VIEWER",
  );
  const crewStatusArb = fc.constantFrom(
    "ACTIVE",
    "INACTIVE",
    "OPTED_OUT",
    null,
  );
  const departureArb = fc.oneof(
    fc.constant(null),
    fc.record({
      reason: fc.constantFrom("GRADUATED", "TRANSFERRED", null),
      observerRevoked: fc.boolean(),
      tutorDerived: fc.boolean(),
    }),
  );
  const accountArb: fc.Arbitrary<LiveCrewPatrolAccount> = fc.record({
    role: roleArb,
    crewStatus: crewStatusArb,
    suspendedAt: fc.option(boundedDateArb, { nil: null }),
    mergedIntoId: fc.option(safeIdArb(2, 12), { nil: null }),
    recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
    emailVerifiedAt: fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      boundedDateArb,
    ),
    mustChangePassword: fc.oneof(
      fc.constant(true),
      fc.constant(false),
      fc.constant(undefined),
    ),
    schoolDeparture: departureArb,
  });

  it("matches protectedProcedure + crewProcedure + portalAccess.canParticipate across all role/status/feature states", () => {
    fc.assert(
      fc.property(
        fc.option(accountArb, { nil: null }),
        fc.boolean(),
        (account, crewFeatureEnabled) => {
          const decision = evaluateLiveCrewPatrolEligibility(
            account,
            crewFeatureEnabled,
          );

          if (account === null) {
            expect(decision.allowed).toBe(false);
            if (!decision.allowed) {
              expect(decision.code).toBe("FORBIDDEN");
              expect(decision.reason).toBe("ACCOUNT_MISSING");
            }
            return;
          }

          const access = portalAccess({
            role: account.role,
            suspendedAt: account.suspendedAt,
            mergedIntoId: account.mergedIntoId,
            recoveryVoidedAt: account.recoveryVoidedAt,
            schoolDeparture: account.schoolDeparture
              ? {
                  reason: account.schoolDeparture.reason,
                  observerRevoked:
                    account.schoolDeparture.observerRevoked ?? false,
                  tutorDerived: account.schoolDeparture.tutorDerived ?? false,
                }
              : null,
          });
          const elevated = ["HEAD", "ADMIN", "COORDINATOR"].includes(
            account.role,
          );
          const expectedAllowed =
            crewFeatureEnabled &&
            !account.mergedIntoId &&
            !account.recoveryVoidedAt &&
            !account.suspendedAt &&
            account.mustChangePassword !== true &&
            account.emailVerifiedAt !== null &&
            access.canParticipate &&
            (elevated || account.crewStatus === "ACTIVE");

          expect(decision.allowed).toBe(expectedAllowed);
          if (!decision.allowed) {
            expect(decision.code).toBe("FORBIDDEN");
            expect(decision.message.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("fails closed monotonically whenever any single concurrent revocation, departure, merge, void, suspension, demotion, or CREW disablement occurs", () => {
    const eligibleRoleAndStatusArb = fc.oneof(
      fc.record({
        role: fc.constantFrom("HEAD", "ADMIN", "COORDINATOR"),
        crewStatus: crewStatusArb,
      }),
      fc.record({
        role: fc.constantFrom("CREW", "TUTOR", "STUDENT"),
        crewStatus: fc.constant("ACTIVE" as const),
      }),
    );

    fc.assert(
      fc.property(
        eligibleRoleAndStatusArb,
        boundedDateArb,
        safeIdArb(2, 12),
        fc.constantFrom("GRADUATED", "TRANSFERRED"),
        fc.constantFrom("INACTIVE", "OPTED_OUT", null),
        (identity, timestamp, survivorId, departureReason, revokedStatus) => {
          const base: LiveCrewPatrolAccount = {
            role: identity.role,
            crewStatus: identity.crewStatus,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            emailVerifiedAt: timestamp,
            mustChangePassword: false,
            schoolDeparture: null,
          };

          expect(evaluateLiveCrewPatrolEligibility(base, true)).toEqual({
            allowed: true,
          });

          const mutations: Array<{
            account: LiveCrewPatrolAccount | null;
            crewEnabled: boolean;
          }> = [
            { account: base, crewEnabled: false },
            { account: null, crewEnabled: true },
            { account: { ...base, suspendedAt: timestamp }, crewEnabled: true },
            {
              account: { ...base, mergedIntoId: survivorId },
              crewEnabled: true,
            },
            {
              account: { ...base, recoveryVoidedAt: timestamp },
              crewEnabled: true,
            },
            {
              account: {
                ...base,
                schoolDeparture: {
                  reason: departureReason,
                  observerRevoked: false,
                  tutorDerived: false,
                },
              },
              crewEnabled: true,
            },
            { account: { ...base, role: "VIEWER" }, crewEnabled: true },
            {
              account: { ...base, mustChangePassword: true },
              crewEnabled: true,
            },
            { account: { ...base, emailVerifiedAt: null }, crewEnabled: true },
          ];
          if (!["HEAD", "ADMIN", "COORDINATOR"].includes(base.role)) {
            mutations.push({
              account: { ...base, crewStatus: revokedStatus },
              crewEnabled: true,
            });
          }

          for (const mutated of mutations) {
            const decision = evaluateLiveCrewPatrolEligibility(
              mutated.account,
              mutated.crewEnabled,
            );
            expect(decision.allowed).toBe(false);
            if (!decision.allowed) {
              expect(decision.code).toBe("FORBIDDEN");
              expect(decision.message.length).toBeGreaterThan(0);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 26: Event & weekly reminder scheduleEffectiveFrom, sibling subject isolation, and dual-role tutee-policy gates (#1417, #1418, #1419)", () => {
  const REMINDER_DATE = "2026-10-28"; // Wednesday
  const REMINDER_START = new Date("2026-10-28T07:30:00.000Z"); // 15:30 Asia/Shanghai
  const REMINDER_NOW = new Date(REMINDER_START.getTime() - 3_600_000); // 1h before
  const DISTINCT_SUBJECTS = [
    "Algebra",
    "Geometry",
    "Chemistry",
    "Biology",
    "Literature",
    "Economics",
  ] as const;

  it("suppresses unpublished recurring 24h/1h reminders strictly before Pairing.scheduleEffectiveFrom for both single pairings and PairingGroups (#1417)", async () => {
    const effectiveFromArb = fc.constantFrom<string | null>(
      null,
      "2026-10-19", // Monday before 2026-10-28
      "2026-10-26", // Monday of the week of 2026-10-28
      "2026-10-28", // exact boundary date
      "2026-11-02", // future Monday after 2026-10-28
      "2026-11-09", // two weeks later
    );

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        effectiveFromArb,
        effectiveFromArb,
        async (isGroup, primaryEffectiveFrom, siblingEffectiveFrom) => {
          const groupId = isGroup ? "grp-1" : null;
          const pairings = [
            {
              id: "pair-1",
              groupId,
              subject: "Algebra",
              scheduleConfirmed: true,
              scheduleEffectiveFrom: primaryEffectiveFrom,
              tutorId: "tutor-1",
              tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
              termId: "term-1",
              term: { active: true, startDate: null, endDate: null },
              dayOfWeek: 3,
              startMin: 930,
              endMin: 990,
              roomId: "room-1",
              room: { name: "Room 101" },
              tutees: [
                {
                  tuteeId: "tutee-1",
                  tutee: {
                    id: "tutee-1",
                    englishName: "Emma",
                    status: "ACTIVE",
                    user: { id: "u-tutee-1" },
                  },
                },
              ],
            },
            ...(isGroup
              ? [
                  {
                    id: "pair-2",
                    groupId,
                    subject: "Biology",
                    scheduleConfirmed: true,
                    scheduleEffectiveFrom: siblingEffectiveFrom,
                    tutorId: "tutor-1",
                    tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
                    termId: "term-1",
                    term: { active: true, startDate: null, endDate: null },
                    dayOfWeek: 3,
                    startMin: 930,
                    endMin: 990,
                    roomId: "room-1",
                    room: { name: "Room 101" },
                    tutees: [
                      {
                        tuteeId: "tutee-2",
                        tutee: {
                          id: "tutee-2",
                          englishName: "Liam",
                          status: "ACTIVE",
                          user: { id: "u-tutee-2" },
                        },
                      },
                    ],
                  },
                ]
              : []),
          ];

          const tutorUser = {
            id: "u-tutor-1",
            email: "tutor@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "TUTOR",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: "tutor-1",
            tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
            studentId: null,
            tuteeMember: false,
            emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };

          const queuedRows: Array<{
            userId: string;
            recipient: string;
            event: string;
            context: Record<string, unknown>;
            reminderKey: string;
          }> = [];

          const matchesEffectiveFilter = (
            row: (typeof pairings)[number],
            where: Record<string, unknown> | undefined,
          ): boolean => {
            if (!where) return true;
            if (
              typeof where.dayOfWeek === "number" &&
              row.dayOfWeek !== where.dayOfWeek
            ) {
              return false;
            }
            const andClauses = Array.isArray(where.AND)
              ? (where.AND as Array<Record<string, unknown>>)
              : [];
            const orCandidates = [
              ...(Array.isArray(where.OR) ? [where.OR] : []),
              ...andClauses
                .map((clause) => clause.OR)
                .filter(Array.isArray),
            ] as Array<
              Array<{ scheduleEffectiveFrom?: null | { lte?: string } }>
            >;
            for (const orClause of orCandidates) {
              if (orClause.some((c) => "scheduleEffectiveFrom" in c)) {
                const ok = orClause.some((c) => {
                  if (c.scheduleEffectiveFrom === null) {
                    return row.scheduleEffectiveFrom === null;
                  }
                  if (
                    c.scheduleEffectiveFrom &&
                    typeof c.scheduleEffectiveFrom === "object" &&
                    typeof c.scheduleEffectiveFrom.lte === "string"
                  ) {
                    return (
                      row.scheduleEffectiveFrom !== null &&
                      row.scheduleEffectiveFrom <= c.scheduleEffectiveFrom.lte
                    );
                  }
                  return false;
                });
                if (!ok) return false;
              }
            }
            return true;
          };

          const anyMemberDeferred = pairings.some(
            (p) =>
              p.scheduleEffectiveFrom !== null &&
              REMINDER_DATE < p.scheduleEffectiveFrom,
          );

          const client = {
            $queryRaw: vi.fn(async () => [
              {
                enabled: true,
                hasDueNonRecurring: false,
                hasDueRecurring: true,
              },
            ]),
            programSettings: {
              findUnique: vi.fn(async () => ({
                emailNotificationsEnabled: true,
                notificationLocks: {},
                timeZone: "Asia/Shanghai",
              })),
            },
            programFeature: { findMany: vi.fn(async () => []) },
            scheduledProgramRefresh: { findMany: vi.fn(async () => []) },
            schoolCalendarDay: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            programCalendarDay: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
              findMany: vi.fn(async () => []),
            },
            tutorApplication: { findMany: vi.fn(async () => []) },
            tutorMeeting: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            sessionPlan: { count: vi.fn(async () => 0) },
            sessionPlanCohort: { findMany: vi.fn(async () => []) },
            sessionPlanAssignment: {
              findMany: vi.fn(async () => []),
              count: vi.fn(async () => 0),
            },
            session: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
            },
            pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
            participantConsolidation: { findMany: vi.fn(async () => []) },
            pairing: {
              findUnique: vi.fn(async (args: { where: { id: string } }) =>
                pairings.find((p) => p.id === args.where.id) ?? null,
              ),
              findMany: vi.fn(
                async (args?: { where?: Record<string, unknown> }) => {
                  const where = args?.where;
                  if (where && typeof where.groupId === "string") {
                    return pairings.filter((p) => p.groupId === where.groupId);
                  }
                  if (where && typeof where.id === "string") {
                    return pairings.filter((p) => p.id === where.id);
                  }
                  return pairings.filter((p) =>
                    matchesEffectiveFilter(p, where),
                  );
                },
              ),
            },
            studentProfileOwnership: { findMany: vi.fn(async () => []) },
            user: {
              findMany: vi.fn(async () => [tutorUser]),
              findFirst: vi.fn(async () => tutorUser),
            },
            policyAcceptance: { findFirst: vi.fn(async () => null) },
            retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
            emailDelivery: {
              findMany: vi.fn(async () => []),
              createMany: vi.fn(
                async (args: {
                  data: Array<{
                    userId: string;
                    recipient: string;
                    event: string;
                    context: Record<string, unknown>;
                    reminderKey: string;
                  }>;
                }) => {
                  queuedRows.push(...args.data);
                  return { count: args.data.length };
                },
              ),
              updateMany: vi.fn(async () => ({ count: 0 })),
            },
          };

          const queued = await queueEventReminders(
            client as unknown as DomainDb,
            REMINDER_NOW,
          );

          if (anyMemberDeferred) {
            expect(queued).toBe(0);
            expect(queuedRows).toHaveLength(0);
            // Even a previously queued reminder row for this deferred occurrence must fail validation.
            const syntheticContext = {
              kind: isGroup ? ("tutoring_group" as const) : ("tutoring" as const),
              sourceId: isGroup ? "grp-1" : "pair-1",
              startsAt: REMINDER_START.toISOString(),
              timeZone: "Asia/Shanghai",
              leadMinutes: 60 as const,
              fingerprint: "a".repeat(64),
              emailDetail: { en: "Reminder", zh: "提醒" },
            };
            const valid = await validateEventReminder(
              client as unknown as DomainDb,
              {
                userId: tutorUser.id,
                recipient: tutorUser.email,
                event: "upcoming_tutoring_reminder",
                context: syntheticContext,
                reminderKey: `reminder:${syntheticContext.kind}:${syntheticContext.sourceId}:${syntheticContext.startsAt}:60:${tutorUser.id}:${tutorUser.email}`,
              },
              REMINDER_NOW,
            );
            expect(valid).toBe(false);
          } else {
            expect(queued).toBe(1);
            expect(queuedRows).toHaveLength(1);
            const row = queuedRows[0]!;
            const valid = await validateEventReminder(
              client as unknown as DomainDb,
              row,
              REMINDER_NOW,
            );
            expect(valid).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isolates per-tutee subjects and fingerprints in shared PairingGroups and SessionPlanCohorts without refreshing unaffected siblings (#1418)", async () => {
    const distinctPairArb = fc
      .uniqueArray(fc.constantFrom(...DISTINCT_SUBJECTS), {
        minLength: 3,
        maxLength: 3,
      })
      .map(([subjA, subjB, subjBNext]) => ({ subjA, subjB, subjBNext }));

    await fc.assert(
      fc.asyncProperty(
        distinctPairArb,
        fc.boolean(),
        async ({ subjA, subjB, subjBNext }, isCohort) => {
          const tutorUser = {
            id: "u-tutor",
            email: "tutor@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "TUTOR",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: "tutor-1",
            tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
            studentId: null,
            tuteeMember: false,
            emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };
          const tuteeAUser = {
            id: "u-tutee-a",
            email: "a@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "STUDENT",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: null,
            tutor: null,
            studentId: "st-a",
            tuteeMember: true,
            emails: [{ email: "a@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };
          const tuteeBUser = {
            id: "u-tutee-b",
            email: "b@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "STUDENT",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: null,
            tutor: null,
            studentId: "st-b",
            tuteeMember: true,
            emails: [{ email: "b@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };
          const allUsers = [tutorUser, tuteeAUser, tuteeBUser];

          let currentSubjB = subjB;
          let siblingExcused = false;
          let cohortVersion = 1;

          const buildCohortRow = () => ({
            id: "cohort-1",
            planId: "plan-1",
            version: cohortVersion,
            date: REMINDER_DATE,
            startMin: 930,
            endMin: 990,
            startsAt: REMINDER_START,
            endsAt: new Date(REMINDER_START.getTime() + 60 * 60_000),
            status: "SCHEDULED",
            online: true,
            roomId: null,
            rescheduled: false,
            sourceInvalidated: false,
            refreshSuppressed: false,
            scheduleOverride: null,
            affirmativeAgreementAt: null,
            evidence: {
              tutorId: "tutor-1",
              tuteeIds: ["st-a", "st-b"],
            },
            plan: {
              id: "plan-1",
              termId: "term-1",
              kind: "REGULAR",
              tutorId: "tutor-1",
              groupId: "grp-1",
              pairingId: null,
              timeZone: "Asia/Shanghai",
              term: {
                id: "term-1",
                active: true,
                startDate: null,
                endDate: null,
              },
              tutor: {
                id: "tutor-1",
                status: "ACTIVE",
                englishName: "Alice Tutor",
                user: {
                  id: "u-tutor",
                  role: "TUTOR",
                  suspendedAt: null,
                  tutorAccessRevoked: false,
                  mergedIntoId: null,
                  recoveryVoidedAt: null,
                },
              },
              assignments: [
                {
                  pairingId: "pair-a",
                  subject: subjA,
                  tuteeIds: ["st-a"],
                },
                {
                  pairingId: "pair-b",
                  subject: currentSubjB,
                  tuteeIds: ["st-b"],
                },
              ],
              continuationMembers: [],
              participants: [
                {
                  id: "part-a",
                  cohortId: "cohort-1",
                  tuteeId: "st-a",
                  status: "SCHEDULED",
                  calendarSuppressed: false,
                  tutoringPauseSuppressed: false,
                  tutee: {
                    id: "st-a",
                    status: "ACTIVE",
                    englishName: "Alice Student",
                  },
                },
                {
                  id: "part-b",
                  cohortId: "cohort-1",
                  tuteeId: "st-b",
                  status: "SCHEDULED",
                  calendarSuppressed: false,
                  tutoringPauseSuppressed: false,
                  tutee: {
                    id: "st-b",
                    status: "ACTIVE",
                    englishName: "Bob Student",
                  },
                },
              ],
            },
          });

          const buildGroupPairings = () => [
            {
              id: "pair-a",
              groupId: "grp-1",
              subject: subjA,
              scheduleConfirmed: true,
              scheduleEffectiveFrom: null,
              tutorId: "tutor-1",
              tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
              termId: "term-1",
              term: { active: true, startDate: null, endDate: null },
              dayOfWeek: 3,
              startMin: 930,
              endMin: 990,
              roomId: "room-1",
              room: { name: "Room 101" },
              tutees: [
                {
                  tuteeId: "st-a",
                  tutee: {
                    id: "st-a",
                    englishName: "Alice Student",
                    status: "ACTIVE",
                    user: { id: "u-tutee-a" },
                  },
                },
              ],
            },
            {
              id: "pair-b",
              groupId: "grp-1",
              subject: currentSubjB,
              scheduleConfirmed: true,
              scheduleEffectiveFrom: null,
              tutorId: "tutor-1",
              tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
              termId: "term-1",
              term: { active: true, startDate: null, endDate: null },
              dayOfWeek: 3,
              startMin: 930,
              endMin: 990,
              roomId: "room-1",
              room: { name: "Room 101" },
              tutees: [
                {
                  tuteeId: "st-b",
                  tutee: {
                    id: "st-b",
                    englishName: "Bob Student",
                    status: "ACTIVE",
                    user: { id: "u-tutee-b" },
                  },
                },
              ],
            },
          ];

          const queuedRows: Array<{
            userId: string;
            recipient: string;
            event: string;
            context: {
              fingerprint: string;
              emailDetail: { en: string; zh: string };
              [key: string]: unknown;
            };
            reminderKey: string;
          }> = [];

          const client = {
            $queryRaw: vi.fn(async () => [
              {
                enabled: true,
                hasDueNonRecurring: isCohort,
                hasDueRecurring: !isCohort,
              },
            ]),
            programSettings: {
              findUnique: vi.fn(async () => ({
                emailNotificationsEnabled: true,
                notificationLocks: {},
                timeZone: "Asia/Shanghai",
              })),
            },
            programFeature: { findMany: vi.fn(async () => []) },
            scheduledProgramRefresh: { findMany: vi.fn(async () => []) },
            schoolCalendarDay: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            schoolDeparture: { findUnique: vi.fn(async () => null) },
            programCalendarDay: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
              findMany: vi.fn(async () => []),
            },
            tutorApplication: { findMany: vi.fn(async () => []) },
            tutorMeeting: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            sessionPlan: {
              count: vi.fn(async () => 0),
              findUniqueOrThrow: vi.fn(async () => buildCohortRow().plan),
            },
            sessionPlanCohort: {
              findMany: vi.fn(async () =>
                isCohort
                  ? [
                      {
                        id: "cohort-1",
                        startsAt: REMINDER_START,
                        plan: { timeZone: "Asia/Shanghai" },
                      },
                    ]
                  : [],
              ),
              findUnique: vi.fn(async () =>
                isCohort ? buildCohortRow() : null,
              ),
            },
            sessionPlanAssignment: {
              findMany: vi.fn(async () => []),
              count: vi.fn(async () => 0),
            },
            sessionPlanExecution: { findUnique: vi.fn(async () => null) },
            sessionParticipantExecution: { findMany: vi.fn(async () => []) },
            sessionTuteeExcuse: {
              findMany: vi.fn(async () =>
                siblingExcused
                  ? [{ cohortId: "cohort-1", tuteeId: "st-b", status: "EXCUSED" }]
                  : [],
              ),
            },
            session: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
            },
            pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
            participantConsolidation: { findMany: vi.fn(async () => []) },
            studentContinuationAssignment: { findMany: vi.fn(async () => []) },
            pairing: {
              findMany: vi.fn(
                async (args?: { where?: Record<string, unknown> }) => {
                  const where = args?.where;
                  if (
                    where &&
                    typeof where.dayOfWeek === "number" &&
                    where.dayOfWeek !== 3
                  ) {
                    return [];
                  }
                  return buildGroupPairings();
                },
              ),
            },
            tutor: {
              findUnique: vi.fn(async () => ({
                id: "tutor-1",
                status: "ACTIVE",
                englishName: "Alice Tutor",
              })),
            },
            tutee: {
              findMany: vi.fn(async () => [
                { id: "st-a", status: "ACTIVE", englishName: "Alice Student" },
                { id: "st-b", status: "ACTIVE", englishName: "Bob Student" },
              ]),
            },
            term: {
              findUnique: vi.fn(async () => ({
                id: "term-1",
                active: true,
                startDate: null,
                endDate: null,
              })),
            },
            room: {
              findUnique: vi.fn(async () => ({ name: "Room 101" })),
            },
            studentProfileOwnership: { findMany: vi.fn(async () => []) },
            user: {
              findMany: vi.fn(async () => allUsers),
              findFirst: vi.fn(
                async (args?: { where?: { AND?: Array<{ id?: string }> } }) => {
                  const id = args?.where?.AND?.find((c) => c.id)?.id;
                  return allUsers.find((u) => u.id === id) ?? null;
                },
              ),
            },
            policyAcceptance: { findFirst: vi.fn(async () => null) },
            retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
            emailDelivery: {
              findMany: vi.fn(async () => []),
              createMany: vi.fn(
                async (args: { data: typeof queuedRows }) => {
                  queuedRows.push(...args.data);
                  return { count: args.data.length };
                },
              ),
              updateMany: vi.fn(async () => ({ count: 0 })),
            },
          };

          await queueEventReminders(
            client as unknown as DomainDb,
            REMINDER_NOW,
          );
          const tutorRow = queuedRows.find((r) => r.userId === tutorUser.id);
          const tuteeARow = queuedRows.find((r) => r.userId === tuteeAUser.id);
          const tuteeBRow = queuedRows.find((r) => r.userId === tuteeBUser.id);
          expect(tutorRow).toBeDefined();
          expect(tuteeARow).toBeDefined();
          expect(tuteeBRow).toBeDefined();

          // Tutee A sees strictly subjA, never sibling subjB; Tutee B sees strictly subjB, never subjA.
          expect(tuteeARow!.context.emailDetail.en).toContain(subjA);
          expect(tuteeARow!.context.emailDetail.en).not.toContain(subjB);
          expect(tuteeBRow!.context.emailDetail.en).toContain(subjB);
          expect(tuteeBRow!.context.emailDetail.en).not.toContain(subjA);
          // Tutor sees combined subjects.
          expect(tutorRow!.context.emailDetail.en).toContain(subjA);
          expect(tutorRow!.context.emailDetail.en).toContain(subjB);

          // Mutate sibling B's subject (and excuse sibling B + bump cohort version for cohorts):
          // Tutee A's queued reminder remains bit-for-bit valid without refresh!
          currentSubjB = subjBNext;
          siblingExcused = true;
          cohortVersion += 1;

          const tuteeAStillValid = await validateEventReminder(
            client as unknown as DomainDb,
            tuteeARow!,
            REMINDER_NOW,
            ...(isCohort
              ? [{ preloadedCohort: buildCohortRow() as never }]
              : []),
          );
          expect(tuteeAStillValid).toBe(true);

          // Meanwhile Tutor's old reminder (carrying old subjB / sibling B) is now stale.
          const tutorOldStillValid = await validateEventReminder(
            client as unknown as DomainDb,
            tutorRow!,
            REMINDER_NOW,
            ...(isCohort
              ? [{ preloadedCohort: buildCohortRow() as never }]
              : []),
          );
          expect(tutorOldStillValid).toBe(false);

          if (isCohort) {
            // Excused sibling B's reminder is invalidated too.
            const tuteeBStillValid = await validateEventReminder(
              client as unknown as DomainDb,
              tuteeBRow!,
              REMINDER_NOW,
              { preloadedCohort: buildCohortRow() as never },
            );
            expect(tuteeBStillValid).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces the dual-role tutee-policy consent gate in both weekly schedule digests and 24h/1h event reminders regardless of tutor active/revoked status (#1419)", async () => {
    const tutorStatusArb = fc.constantFrom<
      "ACTIVE" | "OPTED_OUT" | "ARCHIVED" | "PENDING"
    >("ACTIVE", "OPTED_OUT", "ARCHIVED", "PENDING");

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        tutorStatusArb,
        fc.boolean(),
        fc.boolean(),
        async (hasTutorId, tutorStatus, tutorAccessRevoked, hasTuteePolicy) => {
          const dualUser = {
            id: "u-dual",
            email: "dual@example.test",
            emailLocale: "en",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: hasTutorId ? "TUTOR" : "STUDENT",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked,
            tutorId: hasTutorId ? "tutor-dual" : null,
            tutor: hasTutorId
              ? { status: tutorStatus, englishName: "Dual Tutor" }
              : null,
            studentId: "st-dual",
            student: { status: "ACTIVE", englishName: "Dual Tutee" },
            tuteeMember: true,
            emails: [{ email: "dual@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };

          const canActAsTutor =
            hasTutorId && tutorStatus === "ACTIVE" && !tutorAccessRevoked;
          const canActAsTutee = !hasTutorId || hasTuteePolicy;

          const tuteePairing = {
            id: "pair-as-tutee",
            groupId: null,
            subject: "Chemistry",
            scheduleConfirmed: true,
            scheduleEffectiveFrom: null,
            tutorId: "other-tutor",
            tutor: { status: "ACTIVE", englishName: "Other Tutor" },
            termId: "term-1",
            term: { active: true, startDate: null, endDate: null },
            dayOfWeek: 3,
            startMin: 930,
            endMin: 990,
            roomId: "room-1",
            room: { name: "Room 201" },
            tutees: [
              {
                tuteeId: "st-dual",
                tutee: {
                  id: "st-dual",
                  englishName: "Dual Tutee",
                  status: "ACTIVE",
                  user: { id: "u-dual" },
                },
              },
            ],
          };

          const tutorPairing = {
            id: "pair-as-tutor",
            groupId: null,
            subject: "Algebra",
            scheduleConfirmed: true,
            scheduleEffectiveFrom: null,
            tutorId: "tutor-dual",
            tutor: { status: tutorStatus, englishName: "Dual Tutor" },
            termId: "term-1",
            term: { active: true, startDate: null, endDate: null },
            dayOfWeek: 4,
            startMin: 930,
            endMin: 990,
            roomId: "room-2",
            room: { name: "Room 202" },
            tutees: [
              {
                tuteeId: "other-tutee",
                tutee: {
                  id: "other-tutee",
                  englishName: "Other Tutee",
                  status: "ACTIVE",
                  user: { id: "u-other" },
                },
              },
            ],
          };

          const policyAcceptances = hasTuteePolicy
            ? [
                {
                  id: "pa-1",
                  userId: "u-dual",
                  slug: "tutee-policy",
                  acceptedAt: new Date("2026-09-01T00:00:00Z"),
                },
              ]
            : [];

          const queuedRows: Array<{
            userId: string;
            recipient: string;
            event: string;
            context: Record<string, unknown>;
            reminderKey: string;
          }> = [];

          const sharedClient = {
            $queryRaw: vi.fn(async () => [
              {
                enabled: true,
                hasDueNonRecurring: false,
                hasDueRecurring: true,
              },
            ]),
            programSettings: {
              findUnique: vi.fn(async () => ({
                emailNotificationsEnabled: true,
                notificationLocks: {},
                timeZone: "Asia/Shanghai",
                sessionResponseWindowHours: 24,
                meetingExcuseCutoffMinutes: 45,
              })),
            },
            programFeature: { findMany: vi.fn(async () => []) },
            scheduledProgramRefresh: { findMany: vi.fn(async () => []) },
            schoolCalendarDay: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            programCalendarDay: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
              findMany: vi.fn(async () => []),
            },
            tutorApplication: { findMany: vi.fn(async () => []) },
            tutorMeeting: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            sessionPlanCohort: { findMany: vi.fn(async () => []) },
            sessionPlanAssignment: {
              findMany: vi.fn(async () => []),
              count: vi.fn(async () => 0),
            },
            sessionPlan: { count: vi.fn(async () => 0) },
            sessionPlanExecution: { findMany: vi.fn(async () => []) },
            sessionParticipantExecution: { findMany: vi.fn(async () => []) },
            sessionPlanParticipant: { findMany: vi.fn(async () => []) },
            sessionPlanningRequest: { findMany: vi.fn(async () => []) },
            sessionPlanningSuggestion: { findMany: vi.fn(async () => []) },
            sessionPlanningResponseExecution: { findMany: vi.fn(async () => []) },
            sessionTuteeExcuse: { findMany: vi.fn(async () => []) },
            session: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
            },
            pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
            participantConsolidation: { findMany: vi.fn(async () => []) },
            pairing: {
              findUnique: vi.fn(async (args: { where: { id: string } }) =>
                args.where.id === tuteePairing.id ? tuteePairing : null,
              ),
              findMany: vi.fn(
                async (args?: { where?: Record<string, unknown> }) => {
                  const where = args?.where;
                  if (where && "groupId" in where && where.groupId !== null) {
                    return [];
                  }
                  if (
                    where &&
                    typeof where.dayOfWeek === "number" &&
                    where.dayOfWeek !== tuteePairing.dayOfWeek
                  ) {
                    return [];
                  }
                  if (where && "OR" in where && Array.isArray(where.OR)) {
                    const matched: (typeof tuteePairing)[] = [];
                    for (const branch of where.OR as Array<
                      Record<string, unknown>
                    >) {
                      if (
                        branch.tutorId === "tutor-dual" &&
                        canActAsTutor
                      ) {
                        matched.push(tutorPairing);
                      }
                      if (branch.tutees) {
                        matched.push(tuteePairing);
                      }
                    }
                    if (matched.length > 0) return matched;
                  }
                  return [tuteePairing];
                },
              ),
            },
            studentProfileOwnership: { findMany: vi.fn(async () => []) },
            tutee: { findMany: vi.fn(async () => []) },
            user: {
              findUnique: vi.fn(async () => ({
                id: dualUser.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              })),
              findUniqueOrThrow: vi.fn(async () => ({
                id: dualUser.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              })),
              findMany: vi.fn(
                async (args?: {
                  where?: { mergedIntoId?: { not?: null } };
                }) => {
                  if (args?.where?.mergedIntoId?.not === null) return [];
                  return [dualUser];
                },
              ),
              findFirst: vi.fn(async () => dualUser),
            },
            policyAcceptance: {
              findFirst: vi.fn(
                async (args?: {
                  where?: { slug?: string; userId?: string | { in?: string[] } };
                }) => {
                  if (args?.where?.slug !== "tutee-policy") return null;
                  return policyAcceptances[0] ?? null;
                },
              ),
            },
            retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
            emailDelivery: {
              findMany: vi.fn(async () => []),
              createMany: vi.fn(
                async (args: { data: typeof queuedRows }) => {
                  queuedRows.push(...args.data);
                  return { count: args.data.length };
                },
              ),
              updateMany: vi.fn(async () => ({ count: 0 })),
            },
          };

          // 1. Weekly schedule digest evaluation
          const weekly = await evaluateWeeklyScheduleForUser(
            sharedClient as unknown as DomainDb,
            dualUser.id,
            {
              sendDate: "2026-10-25",
              weekStartDate: "2026-10-26",
              weekEndDate: "2026-11-01",
              timeZone: "Asia/Shanghai",
              scheduledAt: new Date("2026-10-25T08:00:00.000Z"),
              windowEnd: new Date("2026-10-25T09:00:00.000Z"),
            },
            {},
            { readOnly: true },
            new Date("2026-10-25T08:10:00.000Z"),
          );

          const weeklyRoles = new Set(
            weekly?.items.map((item) => item.role) ?? [],
          );
          expect(weeklyRoles.has("tutee")).toBe(canActAsTutee);
          expect(weeklyRoles.has("tutor")).toBe(canActAsTutor);

          // 2. 24h/1h event reminders for tuteePairing (dualUser is the tutee, not the tutor)
          const queued = await queueEventReminders(
            sharedClient as unknown as DomainDb,
            REMINDER_NOW,
          );
          expect(queued).toBe(canActAsTutee ? 1 : 0);
          expect(queuedRows).toHaveLength(canActAsTutee ? 1 : 0);
          if (canActAsTutee) {
            const valid = await validateEventReminder(
              sharedClient as unknown as DomainDb,
              queuedRows[0]!,
              REMINDER_NOW,
            );
            expect(valid).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("revives unattempted SKIPPED event reminders on re-eligibility while never reviving attempted/terminal rows and never churning unchanged PENDING siblings (#1418)", async () => {
    const statusArb = fc.constantFrom<
      "SKIPPED" | "PENDING" | "SENT" | "FAILED" | "BLOCKED"
    >("SKIPPED", "PENDING", "SENT", "FAILED", "BLOCKED");

    await fc.assert(
      fc.asyncProperty(
        statusArb,
        fc.boolean(),
        fc.boolean(),
        async (existingStatus, attemptStarted, fingerprintMatches) => {
          const tuteeAUser = {
            id: "u-tutee-a",
            email: "a@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "STUDENT",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: null,
            tutor: null,
            studentId: "st-a",
            tuteeMember: true,
            emails: [{ email: "a@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };
          const tuteeBUser = {
            id: "u-tutee-b",
            email: "b@example.test",
            emailEventReminders: true,
            emailSecondaryRecipients: false,
            role: "STUDENT",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutorAccessRevoked: false,
            tutorId: null,
            tutor: null,
            studentId: "st-b",
            tuteeMember: true,
            emails: [{ email: "b@example.test", verifiedAt: new Date() }],
            notificationPreferences: [],
          };
          const pairings = [
            {
              id: "pair-a",
              groupId: "grp-revive",
              subject: "Algebra",
              scheduleConfirmed: true,
              scheduleEffectiveFrom: null,
              tutorId: "tutor-1",
              tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
              termId: "term-1",
              term: { active: true, startDate: null, endDate: null },
              dayOfWeek: 3,
              startMin: 930,
              endMin: 990,
              roomId: "room-1",
              room: { name: "Room 101" },
              tutees: [
                {
                  tuteeId: "st-a",
                  tutee: {
                    id: "st-a",
                    englishName: "Alice Student",
                    status: "ACTIVE",
                    user: { id: "u-tutee-a" },
                  },
                },
              ],
            },
            {
              id: "pair-b",
              groupId: "grp-revive",
              subject: "Chemistry",
              scheduleConfirmed: true,
              scheduleEffectiveFrom: null,
              tutorId: "tutor-1",
              tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
              termId: "term-1",
              term: { active: true, startDate: null, endDate: null },
              dayOfWeek: 3,
              startMin: 930,
              endMin: 990,
              roomId: "room-1",
              room: { name: "Room 101" },
              tutees: [
                {
                  tuteeId: "st-b",
                  tutee: {
                    id: "st-b",
                    englishName: "Bob Student",
                    status: "ACTIVE",
                    user: { id: "u-tutee-b" },
                  },
                },
              ],
            },
          ];

          type StoredRow = {
            userId: string;
            reminderKey: string;
            status: string;
            attemptStartedAt: Date | null;
            context: Record<string, unknown>;
          };
          const store = new Map<string, StoredRow>();
          const updatedKeys: string[] = [];

          const makeClient = (mode: "seed" | "rerun") => ({
            $queryRaw: vi.fn(async () => [
              {
                enabled: true,
                hasDueNonRecurring: false,
                hasDueRecurring: true,
              },
            ]),
            programSettings: {
              findUnique: vi.fn(async () => ({
                emailNotificationsEnabled: true,
                notificationLocks: {},
                timeZone: "Asia/Shanghai",
              })),
            },
            programFeature: { findMany: vi.fn(async () => []) },
            scheduledProgramRefresh: { findMany: vi.fn(async () => []) },
            schoolCalendarDay: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            programCalendarDay: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
              findMany: vi.fn(async () => []),
            },
            tutorApplication: { findMany: vi.fn(async () => []) },
            tutorMeeting: {
              findMany: vi.fn(async () => []),
              findUnique: vi.fn(async () => null),
            },
            sessionPlan: { count: vi.fn(async () => 0) },
            sessionPlanCohort: { findMany: vi.fn(async () => []) },
            sessionPlanAssignment: {
              findMany: vi.fn(async () => []),
              count: vi.fn(async () => 0),
            },
            session: {
              count: vi.fn(async () => 0),
              findFirst: vi.fn(async () => null),
            },
            pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
            participantConsolidation: { findMany: vi.fn(async () => []) },
            pairing: {
              findMany: vi.fn(
                async (args?: { where?: Record<string, unknown> }) => {
                  const where = args?.where;
                  if (
                    where &&
                    typeof where.dayOfWeek === "number" &&
                    where.dayOfWeek !== 3
                  ) {
                    return [];
                  }
                  return pairings;
                },
              ),
            },
            studentProfileOwnership: { findMany: vi.fn(async () => []) },
            user: {
              findMany: vi.fn(async () => [tuteeAUser, tuteeBUser]),
            },
            policyAcceptance: { findFirst: vi.fn(async () => null) },
            retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
            emailDelivery: {
              findMany: vi.fn(
                async (args?: {
                  where?: {
                    reminderKey?: { in?: string[] };
                    status?: { in?: string[] };
                    attemptStartedAt?: null;
                  };
                }) => {
                  const keys = args?.where?.reminderKey?.in ?? [];
                  const statuses = args?.where?.status?.in;
                  return keys
                    .map((k) => store.get(k))
                    .filter((row): row is StoredRow => {
                      if (!row) return false;
                      if (statuses && !statuses.includes(row.status)) {
                        return false;
                      }
                      if (
                        args?.where &&
                        "attemptStartedAt" in args.where &&
                        args.where.attemptStartedAt === null &&
                        row.attemptStartedAt !== null
                      ) {
                        return false;
                      }
                      return true;
                    });
                },
              ),
              createMany: vi.fn(
                async (args: {
                  data: Array<{
                    userId: string;
                    reminderKey: string;
                    context: Record<string, unknown>;
                  }>;
                }) => {
                  let count = 0;
                  for (const item of args.data) {
                    if (!store.has(item.reminderKey)) {
                      store.set(item.reminderKey, {
                        userId: item.userId,
                        reminderKey: item.reminderKey,
                        status: "PENDING",
                        attemptStartedAt: null,
                        context: item.context,
                      });
                      count += 1;
                    }
                  }
                  return { count };
                },
              ),
              updateMany: vi.fn(
                async (args: {
                  where?: { reminderKey?: string };
                  data?: { status?: string; context?: Record<string, unknown> };
                }) => {
                  if (mode === "rerun" && args.where?.reminderKey) {
                    updatedKeys.push(args.where.reminderKey);
                    const cur = store.get(args.where.reminderKey);
                    if (cur && args.data?.status) {
                      cur.status = args.data.status;
                    }
                  }
                  return { count: 1 };
                },
              ),
            },
          });

          // 1. Seed initial PENDING rows for Tutee A and Tutee B.
          await queueEventReminders(
            makeClient("seed") as unknown as DomainDb,
            REMINDER_NOW,
          );
          const keyA = [...store.values()].find(
            (r) => r.userId === "u-tutee-a",
          )?.reminderKey;
          const keyB = [...store.values()].find(
            (r) => r.userId === "u-tutee-b",
          )?.reminderKey;
          expect(keyA).toBeDefined();
          expect(keyB).toBeDefined();

          // 2. Mutate Tutee A's stored row to the generated status/attempt/fingerprint state.
          const rowA = store.get(keyA!)!;
          rowA.status = existingStatus;
          rowA.attemptStartedAt = attemptStarted
            ? new Date(REMINDER_NOW.getTime() - 60_000)
            : null;
          if (!fingerprintMatches) {
            rowA.context = { ...rowA.context, fingerprint: "0".repeat(64) };
          }

          // 3. Re-run enqueueOccurrence via queueEventReminders.
          await queueEventReminders(
            makeClient("rerun") as unknown as DomainDb,
            REMINDER_NOW,
          );

          // Unchanged PENDING sibling B must never experience updateMany churn.
          expect(updatedKeys).not.toContain(keyB!);

          // Tutee A is revived/refreshed iff unattempted AND (SKIPPED || stale PENDING).
          const shouldRefreshA =
            !attemptStarted &&
            (existingStatus === "SKIPPED" ||
              (existingStatus === "PENDING" && !fingerprintMatches));
          expect(updatedKeys.includes(keyA!)).toBe(shouldRefreshA);
          if (shouldRefreshA) {
            expect(store.get(keyA!)?.status).toBe("PENDING");
          } else {
            expect(store.get(keyA!)?.status).toBe(existingStatus);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("interviewReminderDestination routes assigned panelists to /schedule#tutor-interviews, non-panel qualification applicants to /dashboard#qualification-requests, and fails closed for others (#1491)", () => {
    const idArb = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
    fc.assert(
      fc.property(
        fc.uniqueArray(idArb, { maxLength: 8 }),
        fc.option(idArb, { nil: null }),
        fc.option(idArb, { nil: null }),
        (panelIds, requestedTutorId, recipientTutorId) => {
          const panelSet = new Set(panelIds);
          const destination = interviewReminderDestination(
            panelSet,
            requestedTutorId,
            recipientTutorId,
          );
          if (!recipientTutorId) {
            expect(destination).toBeNull();
          } else if (panelSet.has(recipientTutorId)) {
            expect(destination).toBe("/schedule#tutor-interviews");
          } else if (
            requestedTutorId !== null &&
            recipientTutorId === requestedTutorId
          ) {
            expect(destination).toBe("/dashboard#qualification-requests");
          } else {
            expect(destination).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
