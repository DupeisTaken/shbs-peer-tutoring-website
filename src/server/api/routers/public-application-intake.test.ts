import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type * as Notifications from "~/server/notifications/create";
import type { EmailMessage } from "~/server/email/sender";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mail = vi.hoisted(() => ({ send: vi.fn<(message: EmailMessage) => Promise<void>>() }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mail.send },
  isEmailDeliveryAvailable: () => true,
}));
vi.mock("~/server/notifications/create", async (importOriginal) => {
  const actual = await importOriginal<typeof Notifications>();
  return { ...actual, notifyAdmins: vi.fn(actual.notifyAdmins) };
});

import { db } from "~/server/db";
import { createCaller } from "../root";
import { currentPolicy } from "~/server/policy-acceptance";
import { notifyAdmins } from "~/server/notifications/create";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";
import { stageCrewVerification, verifyCrewApplication } from "~/server/crew/signup";
import {
  APPLICATION_EMAIL_MAX,
  APPLICATION_IP_MAX,
  applicationClientIp,
  applicationLimitKey,
} from "~/server/public-application-intake";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const client = (ip = "192.0.2.1") =>
  createCaller({
    db,
    session: null,
    headers: new Headers({ "x-signup-client-ip": ip }),
  });
const tutorInput = async (email = "applicant@example.test") => ({
  name: "Original applicant",
  email,
  preferredContact: "Email",
  agreed: true as const,
  policyRevision: (await currentPolicy(db, "tutor-policy")).revision,
  subjects: [{ subjectId: "intake-math" }],
});
const crewInput = (email = "applicant@example.test") => ({
  name: "Original applicant",
  email,
  message: "Original message",
});
// These tests isolate durable intake capacity; mailbox admission is covered by
// crew/signup and CAPTCHA tests. Crew reaches this boundary only after its OTP.
async function verifiedCrew(input: ReturnType<typeof crewInput>, ip = "192.0.2.1") {
  await stageCrewVerification(db, input.email, input);
  const code = mail.send.mock.calls.filter(([message]) => message.to === input.email.toLowerCase()).at(-1)?.[0].presentation?.code;
  if (!code) throw Error("Expected crew mailbox challenge");
  await verifyCrewApplication(db, { email: input.email, code }, new Headers({ "x-signup-client-ip": ip }));
  return { ok: true };
}
const bucket = (
  scope: "email" | "ip",
  value: string,
  count: number,
  expired = false,
) =>
  db.publicApplicationRateLimit.create({
    data: {
      key: applicationLimitKey(scope, value),
      count,
      resetsAt: new Date(Date.now() + (expired ? -1_000 : 60_000)),
    },
  });

/** Assert the actual review authority, including exclusion of inactive accounts;
 * retry tests also prove each eligible reviewer receives exactly one notice. */
async function expectReviewerNotifications(roles: readonly string[], copies = 1) {
  const notifications = await db.notification.findMany({
    include: { user: { select: { role: true, suspendedAt: true, mergedIntoId: true } } },
  });
  expect(notifications).toHaveLength(roles.length * copies);
  expect(notifications.map(row => row.user.role).sort()).toEqual(
    Array.from({ length: copies }, () => [...roles]).flat().sort(),
  );
  expect(notifications.every(row => !row.user.suspendedAt && !row.user.mergedIntoId)).toBe(true);
}

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

beforeEach(async () => {
  process.env.SIGNUP_TRUST_PROXY = "true";
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  vi.mocked(notifyAdmins).mockClear();
  mail.send.mockReset().mockResolvedValue(undefined);
  for (const role of ["HEAD", "ADMIN", "COORDINATOR"] as const)
    await db.user.create({
      data: { emailVerifiedAt: new Date(), id: `intake-${role.toLowerCase()}`, name: role, email: `${role}@example.test`, role },
    });
  await db.user.createMany({ data: [
    { emailVerifiedAt: new Date(), id: "intake-suspended-admin", name: "Suspended Admin", email: "suspended-admin@example.test", role: "ADMIN", suspendedAt: new Date() },
    { emailVerifiedAt: new Date(), id: "intake-merged-admin", name: "Retired Admin", email: "merged-admin@example.test", role: "ADMIN", mergedIntoId: "intake-admin" },
  ] });
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Policy",
      body: "Synthetic policy",
    },
  });
  await db.term.create({
    data: { name: "Q1", schoolYear: "26-27", quarter: "Q1", active: true },
  });
  await db.subject.create({ data: { id: "intake-math", name: "Math" } });
});
afterAll(async () => {
  try {
    if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
    else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
  } finally {
    await db.$disconnect();
  }
});

it("serializes concurrent tutor retries across address casing and networks without extra notices", async () => {
  const input = await tutorInput();
  const result = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      client(`192.0.2.${i + 1}`).application.submit({
        ...input,
        email: i % 2 ? input.email.toUpperCase() : input.email,
      }),
    ),
  );
  expect(result).toEqual(Array.from({ length: 6 }, () => ({ ok: true })));
  expect(await db.tutorApplication.count()).toBe(1);
  await expectReviewerNotifications(["ADMIN"]);
  expect(await db.publicApplicationRateLimit.count()).toBe(2);
  expect(
    (await db.publicApplicationRateLimit.findMany()).every(
      (row) => row.count === 1,
    ),
  ).toBe(true);
  await client().application.submit({
    ...input,
    name: "Untrusted replacement",
  });
  expect((await db.tutorApplication.findFirstOrThrow()).name).toBe(input.name);
});

it("serializes crew retries, preserves answers and does not disclose the earlier application", async () => {
  const input = crewInput();
  await stageCrewVerification(db, input.email, input);
  const code = mail.send.mock.calls.at(-1)?.[0].presentation?.code;
  if (!code) throw Error("Expected crew mailbox challenge");
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      verifyCrewApplication(db, {
        email: i % 2 ? input.email.toUpperCase() : input.email,
        code,
      }, new Headers({ "x-signup-client-ip": "192.0.2.1" })),
    ),
  );
  expect(await db.crewApplication.count()).toBe(1);
  await expectReviewerNotifications(["ADMIN"]);
  await expect(
    verifiedCrew({ ...input, message: "Replace this" }),
  ).resolves.toEqual({ ok: true });
  expect((await db.crewApplication.findFirstOrThrow()).message).toBe(
    input.message,
  );
});

it.each(["tutor", "crew"] as const)("uses Head fallback for %s intake when every Admin is suspended or retired, without duplicate retry notices", async (audience) => {
  await db.user.update({ where: { id: "intake-admin" }, data: { suspendedAt: new Date() } });
  const tutor = await tutorInput();
  const crew = crewInput();
  const submit = () => audience === "tutor"
    ? client().application.submit(tutor)
    : verifiedCrew(crew);
  await submit();
  const original = audience === "tutor"
    ? await db.tutorApplication.findFirstOrThrow()
    : await db.crewApplication.findFirstOrThrow();
  await submit();
  await expectReviewerNotifications(["HEAD"]);
  expect(audience === "tutor" ? await db.tutorApplication.findFirstOrThrow() : await db.crewApplication.findFirstOrThrow()).toEqual(original);
  expect((await db.publicApplicationRateLimit.findMany()).every((row) => row.count === 1)).toBe(true);
});

it("treats an interview as pending, while allowing a new submission after a decision", async () => {
  const input = await tutorInput();
  await client().application.submit(input);
  await db.tutorApplication.updateMany({ data: { status: "INTERVIEW" } });
  await client().application.submit(input);
  expect(await db.tutorApplication.count()).toBe(1);
  await db.tutorApplication.updateMany({ data: { status: "REJECTED" } });
  await client().application.submit(input);
  expect(await db.tutorApplication.count()).toBe(2);
  await expectReviewerNotifications(["ADMIN"], 2);
});

it("shares the email allowance between tutor and crew, and rolls back the over-limit transaction", async () => {
  const input = await tutorInput();
  await bucket("email", input.email, APPLICATION_EMAIL_MAX - 1);
  const results = await Promise.allSettled([
    client().application.submit(input),
    verifiedCrew(crewInput(input.email), "192.0.2.2"),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((r) => r.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
  expect(
    (await db.tutorApplication.count()) + (await db.crewApplication.count()),
  ).toBe(1);
  await expectReviewerNotifications(["ADMIN"]);
  expect(
    (
      await db.publicApplicationRateLimit.findUniqueOrThrow({
        where: { key: applicationLimitKey("email", input.email) },
      })
    ).count,
  ).toBe(APPLICATION_EMAIL_MAX);
});

it("serializes the last network allowance across distinct emails", async () => {
  await bucket("ip", "192.0.2.1", APPLICATION_IP_MAX - 1);
  const results = await Promise.allSettled(
    Array.from({ length: 4 }, (_, i) =>
      verifiedCrew(crewInput(`applicant${i}@example.test`)),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(3);
  expect(await db.crewApplication.count()).toBe(1);
  expect(await db.publicApplicationRateLimit.count()).toBe(2);
  await expect(
    verifiedCrew(crewInput("other@example.test"), "192.0.2.2"),
  ).resolves.toEqual({ ok: true });
});

it("keeps retries successful when limits are full, without reserving more capacity", async () => {
  const input = crewInput();
  await verifiedCrew(input);
  await db.publicApplicationRateLimit.updateMany({
    data: { count: APPLICATION_IP_MAX },
  });
  await expect(verifiedCrew(input)).resolves.toEqual({
    ok: true,
  });
  expect(
    (await db.publicApplicationRateLimit.findMany()).every(
      (row) => row.count === APPLICATION_IP_MAX,
    ),
  ).toBe(true);
  await expectReviewerNotifications(["ADMIN"]);
});

it("resets expired email and network windows and prunes old unrelated counters", async () => {
  const input = crewInput();
  await bucket("email", input.email, APPLICATION_EMAIL_MAX, true);
  await bucket("ip", "192.0.2.1", APPLICATION_IP_MAX, true);
  await db.publicApplicationRateLimit.create({
    data: {
      key: "expired",
      count: 999,
      resetsAt: new Date(Date.now() - 8 * 24 * 60 * 60_000),
    },
  });
  await verifiedCrew(input);
  const rows = await db.publicApplicationRateLimit.findMany();
  expect(rows).toHaveLength(2);
  expect(
    rows.every((row) => row.count === 1 && row.resetsAt > new Date()),
  ).toBe(true);
});

it("rolls back application and capacity when notification fan-out fails, then permits a retry", async () => {
  vi.mocked(notifyAdmins).mockRejectedValueOnce(
    new Error("Synthetic notification failure"),
  );
  await expect(verifiedCrew(crewInput())).rejects.toThrow(
    "Synthetic notification failure",
  );
  expect(await db.crewApplication.count()).toBe(0);
  expect(await db.publicApplicationRateLimit.count()).toBe(0);
  expect(await db.notification.count()).toBe(0);
  await expect(verifiedCrew(crewInput())).resolves.toEqual({
    ok: true,
  });
  await expectReviewerNotifications(["ADMIN"]);
});

it("checks policy and subject validity even on retries, without consuming capacity", async () => {
  const input = await tutorInput();
  await client().application.submit(input);
  await expect(
    client().application.submit({ ...input, policyRevision: "stale" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    client().application.submit({
      ...input,
      subjects: [{ subjectId: "missing" }],
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(
    (await db.publicApplicationRateLimit.findMany()).every(
      (row) => row.count === 1,
    ),
  ).toBe(true);
  await expectReviewerNotifications(["ADMIN"]);
});

it("does not reserve capacity while crew is disabled or tutor recruitment is closed", async () => {
  await db.programFeature.create({ data: { key: "CREW", enabled: false } });
  await db.term.updateMany({ data: { tutorSignupEnabled: false } });
  await expect(
    client().crew.submitApplication(crewInput()),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    client().application.submit(await tutorInput()),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.publicApplicationRateLimit.count()).toBe(0);
});

it("canonicalizes trusted IPv6 networks and mapped IPv4, ignores spoofable forwarding headers, and fails closed without SIGNUP_TRUST_PROXY", () => {
  const priorTrustProxy = process.env.SIGNUP_TRUST_PROXY;
  try {
    process.env.SIGNUP_TRUST_PROXY = "true";
    const ip = (value: string) =>
      applicationClientIp(new Headers({ "x-signup-client-ip": value }));
    expect(ip("2001:0DB8:0001:0002::abcd")).toBe(ip("2001:db8:1:2::ffff"));
    expect(ip("::ffff:192.0.2.1")).toBe(ip("192.0.2.1"));
    expect(ip("192.0.2.1, 198.51.100.1")).toBe("unknown");
    expect(ip("not an address")).toBe("unknown");
    expect(ip("fe80::1%en0")).toBe("unknown");
    expect(applicationClientIp(new Headers())).toBe("unknown");
    expect(
      applicationClientIp(
        new Headers({
          "x-forwarded-for": "192.0.2.1",
          "x-real-ip": "192.0.2.2",
        }),
      ),
    ).toBe("unknown");

    delete process.env.SIGNUP_TRUST_PROXY;
    expect(ip("192.0.2.1")).toBe("unknown");
  } finally {
    if (priorTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
    else process.env.SIGNUP_TRUST_PROXY = priorTrustProxy;
  }
});

it("allows neutral historical-claim accounts (tutorId: null, tutorAccessRevoked: true) to submit signed-in tutor applications while blocking revoked tutors (#1045)", async () => {
  const passwordHash = hashPasswordForTest("Password123!");
  const neutral = await db.user.create({
    data: {
      id: "neutral-claim-user",
      name: "Neutral Claim",
      firstName: "Neutral",
      lastName: "Claim",
      email: "neutral-claim@example.test",
      emailVerifiedAt: new Date(),
      passwordHash,
      role: "STUDENT",
      tutorId: null,
      tutorAccessRevoked: true,
    },
  });
  const neutralCaller = createCaller({
    db,
    session: {
      user: { id: neutral.id, name: neutral.name, email: neutral.email },
      role: "STUDENT",
      tutorId: null,
      expires: "2099-01-01T00:00:00.000Z",
    },
    headers: new Headers({ "x-signup-client-ip": "192.0.2.10" }),
  });

  const opts = await neutralCaller.application.options();
  expect(opts.signedInAccount).toMatchObject({
    ready: true,
    tutorId: null,
    tutorAccessRevoked: true,
    hasPendingApplication: false,
  });

  const revision = (await currentPolicy(db, "tutor-policy")).revision;
  await expect(
    neutralCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: revision,
      preferredContact: "Email",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).resolves.toEqual({ ok: true });
  expect(
    await db.tutorApplication.count({ where: { email: neutral.email } }),
  ).toBe(1);
  await expectReviewerNotifications(["ADMIN"]);

  const revokedTutor = await db.tutor.create({
    data: {
      englishName: "Revoked Tutor",
      email: "revoked-tutor@example.test",
      status: "ARCHIVED",
    },
  });
  const revokedUser = await db.user.create({
    data: {
      id: "revoked-tutor-user",
      name: "Revoked Tutor",
      firstName: "Revoked",
      lastName: "Tutor",
      email: "revoked-tutor@example.test",
      emailVerifiedAt: new Date(),
      passwordHash,
      role: "STUDENT",
      tutorId: revokedTutor.id,
      tutorAccessRevoked: true,
    },
  });
  const revokedCaller = createCaller({
    db,
    session: {
      user: {
        id: revokedUser.id,
        name: revokedUser.name,
        email: revokedUser.email,
      },
      role: "STUDENT",
      tutorId: revokedTutor.id,
      expires: "2099-01-01T00:00:00.000Z",
    },
    headers: new Headers({ "x-signup-client-ip": "192.0.2.11" }),
  });

  await expect(
    revokedCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: revision,
      preferredContact: "Email",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    await db.tutorApplication.count({ where: { email: revokedUser.email } }),
  ).toBe(0);
  await expectReviewerNotifications(["ADMIN"]);
});

it("deduplicates signed-in tutor applications across verified secondary emails while permitting reapplication after rejection (#1045)", async () => {
  const passwordHash = hashPasswordForTest("Password123!");
  const user = await db.user.create({
    data: {
      id: "secondary-dedup-user",
      name: "Secondary Dedup",
      firstName: "Secondary",
      lastName: "Dedup",
      email: "primary-dedup@example.test",
      emailVerifiedAt: new Date(),
      passwordHash,
      role: "STUDENT",
    },
  });
  await db.accountEmail.create({
    data: {
      userId: user.id,
      email: "secondary-dedup@example.test",
      verifiedAt: new Date(),
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  const revision = policy.revision;
  const existing = await db.tutorApplication.create({
    data: {
      name: "Secondary Dedup",
      email: "Secondary-Dedup@Example.Test",
      type: "INITIAL",
      status: "PENDING",
      policyRevision: policy.revision,
      policySnapshot: policy.documents,
      policyAcceptedAt: new Date(),
    },
  });
  const signedInCaller = createCaller({
    db,
    session: {
      user: { id: user.id, name: user.name, email: user.email },
      role: "STUDENT",
      tutorId: null,
      expires: "2099-01-01T00:00:00.000Z",
    },
    headers: new Headers({ "x-signup-client-ip": "192.0.2.12" }),
  });

  expect((await signedInCaller.application.options()).signedInAccount).toMatchObject({
    ready: true,
    hasPendingApplication: true,
  });

  await expect(
    signedInCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: revision,
      preferredContact: "Email",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).resolves.toEqual({ ok: true });
  expect(await db.tutorApplication.count()).toBe(1);
  expect(await db.publicApplicationRateLimit.count()).toBe(0);
  expect(await db.notification.count()).toBe(0);

  await db.tutorApplication.update({
    where: { id: existing.id },
    data: { status: "INTERVIEW" },
  });
  await expect(
    signedInCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: revision,
      preferredContact: "Email",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).resolves.toEqual({ ok: true });
  expect(await db.tutorApplication.count()).toBe(1);
  expect(await db.notification.count()).toBe(0);

  await db.tutorApplication.update({
    where: { id: existing.id },
    data: { status: "REJECTED" },
  });
  await expect(
    signedInCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: revision,
      preferredContact: "Email",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).resolves.toEqual({ ok: true });
  expect(await db.tutorApplication.count()).toBe(2);
  await expectReviewerNotifications(["ADMIN"]);
});

it("ignores invalidated public TutorApplication rows in application.options, application.submitSignedIn, and public application.submit (#1266)", async () => {
  const email = "applicant@example.test";
  const user = await db.user.create({
    data: {
      id: "verified-applicant-1266",
      name: "Verified Applicant",
      email,
      role: "STUDENT",
      passwordHash: hashPasswordForTest("Pass1234!"),
      emailVerifiedAt: new Date(),
      mustChangePassword: false,
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");

  // Unauthenticated party submits a bogus public tutor application using the verified user's email.
  await client("192.0.2.20").application.submit({
    name: "Spoofed Applicant",
    email,
    preferredContact: "Spoofed contact",
    agreed: true,
    policyRevision: policy.revision,
    subjects: [{ subjectId: "intake-math" }],
  });
  const bogus = await db.tutorApplication.findFirstOrThrow();
  await db.notification.deleteMany();

  const signedInCaller = createCaller({
    db,
    session: {
      user: { id: user.id, name: user.name, email: user.email },
      role: "STUDENT",
      tutorId: null,
      expires: "2099-01-01T00:00:00.000Z",
    },
    headers: new Headers({ "x-signup-client-ip": "192.0.2.21" }),
  });

  // Before invalidation, the pending bogus row blocks new submissions.
  expect(
    (await signedInCaller.application.options()).signedInAccount,
  ).toMatchObject({ ready: true, hasPendingApplication: true });

  // Staff flag the bogus row as invalid while its status remains PENDING (and also test INTERVIEW).
  await db.tutorApplication.update({
    where: { id: bogus.id },
    data: {
      invalidatedAt: new Date(),
      invalidReason: "Unverified bogus submission",
      invalidatedById: "intake-admin",
      invalidatedByName: "ADMIN",
    },
  });

  expect(
    (await signedInCaller.application.options()).signedInAccount,
  ).toMatchObject({ ready: true, hasPendingApplication: false });

  await db.tutorApplication.update({
    where: { id: bogus.id },
    data: { status: "INTERVIEW" },
  });
  expect(
    (await signedInCaller.application.options()).signedInAccount,
  ).toMatchObject({ ready: true, hasPendingApplication: false });

  // Verified user can now submit their real application via application.submitSignedIn.
  await expect(
    signedInCaller.application.submitSignedIn({
      agreed: true,
      policyRevision: policy.revision,
      preferredContact: "Real Discord @verified",
      subjects: [{ subjectId: "intake-math" }],
    }),
  ).resolves.toEqual({ ok: true });

  const activeApps = await db.tutorApplication.findMany({
    where: { invalidatedAt: null },
  });
  expect(activeApps).toHaveLength(1);
  expect(activeApps[0]).toMatchObject({
    name: "Verified Applicant",
    email,
    preferredContact: "Real Discord @verified",
    status: "PENDING",
  });
  await expectReviewerNotifications(["ADMIN"]);

  // Once the real application is also flagged invalid, public application.submit is not suppressed either.
  await db.tutorApplication.update({
    where: { id: activeApps[0]!.id },
    data: {
      invalidatedAt: new Date(),
      invalidReason: "Superseded",
      invalidatedById: "intake-admin",
      invalidatedByName: "ADMIN",
    },
  });
  await client("192.0.2.22").application.submit({
    name: "Fresh Public Applicant",
    email,
    preferredContact: "Fresh contact",
    agreed: true,
    policyRevision: policy.revision,
    subjects: [{ subjectId: "intake-math" }],
  });
  expect(
    await db.tutorApplication.count({ where: { invalidatedAt: null } }),
  ).toBe(1);
  await expectReviewerNotifications(["ADMIN"], 2);
});
