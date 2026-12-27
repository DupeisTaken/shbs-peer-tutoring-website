import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type * as PasswordModule from "./auth/password";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
let useFastPasswordHash = false;
vi.mock("./auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof PasswordModule>();
  const fastHashCache = new Map<string, string>();
  return {
    ...actual,
    hashPasswordAsync: async (password: string) => {
      if (!useFastPasswordHash) return actual.hashPasswordAsync(password);
      let cached = fastHashCache.get(password);
      if (!cached) {
        cached = actual.hashPassword(password);
        fastHashCache.set(password, cached);
      }
      return cached;
    },
  };
});
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn().mockResolvedValue(undefined) },
  isEmailDeliveryAvailable: () => true,
}));
import { PrismaClient } from "../../generated/prisma";
import { PrismaPg } from "@prisma/adapter-pg";
import { utcDatabaseUrl } from "./database-url";
import { db } from "./db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  reserveSignupQuotas,
  resetSignupBurstsForTest,
  withSignupAdmission,
  withSignupLease,
} from "./signup-admission";
import { createCaller } from "./api/root";
import { currentPolicy } from "./policy-acceptance";
import { emailSender } from "./email/sender";
import { hashCode } from "./auth/registration";
import { resetTestDatabase } from "~/test/db-reset";

const headers = new Headers({ "x-signup-client-ip": "192.0.2.1" });
const caller = () => createCaller({ db, headers, session: null });
// eslint-disable-next-line @typescript-eslint/unbound-method
const send = vi.mocked(emailSender.send);
beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  resetSignupBurstsForTest();
  send.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  useFastPasswordHash = false;
  resetSignupBurstsForTest();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(() => db.$disconnect());

it("cannot overspend the final durable allowance across independent clients or reconnects", async () => {
  const second: PrismaClient = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: utcDatabaseUrl(process.env.DATABASE_URL!),
      max: 2,
    }),
  });
  try {
    const quotas = [{ key: "mail:global", max: 1, windowMs: 900_000 }];
    const results = await Promise.allSettled([
      reserveSignupQuotas(db, quotas),
      reserveSignupQuotas(second, quotas),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await second.$disconnect();
    await expect(reserveSignupQuotas(second, quotas)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
  } finally {
    await second.$disconnect();
  }
});
it("counts failed business operations, normalizes email, and keeps completion independent", async () => {
  const work = vi.fn(async () => {
    throw new Error("business failure");
  });
  await expect(
    withSignupAdmission(db, headers, "mail", " A@EXAMPLE.test ", work),
  ).rejects.toThrow("business failure");
  await expect(
    withSignupAdmission(db, headers, "mail", "a@example.test", work),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(work).toHaveBeenCalledTimes(1);
  vi.stubEnv("SIGNUP_MAIL_GLOBAL", "1");
  await expect(
    withSignupAdmission(db, headers, "mail", "b@example.test", work),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(
    withSignupAdmission(
      db,
      headers,
      "complete",
      "a@example.test",
      async () => "confirmed",
    ),
  ).resolves.toBe("confirmed");
});
it("bounds in-flight work without a queue, releases failures and recovers expired leases", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const first = withSignupLease(
    db,
    "test",
    async () => {
      entered();
      await pending;
    },
    1,
  );
  await started;
  await expect(
    withSignupLease(db, "test", async () => undefined, 1),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  release();
  await first;
  await expect(
    withSignupLease(
      db,
      "test",
      async () => {
        throw Error("failed");
      },
      1,
    ),
  ).rejects.toThrow("failed");
  expect(await db.signupLease.count()).toBe(0);
  await db.signupLease.create({
    data: { slot: "test:1", owner: "crashed", expiresAt: new Date(0) },
  });
  await expect(withSignupLease(db, "test", async () => true, 1)).resolves.toBe(
    true,
  );
});
it("concurrent viewer starts send one mail and failed delivery retains previous proof", async () => {
  const input = {
    name: "Viewer",
    affiliation: "Family",
    email: "one@example.test",
  };
  const results = await Promise.allSettled([
    caller().viewer.start(input),
    caller().viewer.start(input),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
  const before = await db.viewerSignup.findUniqueOrThrow({
    where: { email: input.email },
  });
  await db.signupQuota.deleteMany({
    where: {
      OR: [
        { key: { startsWith: "mail:cooldown:" } },
        { key: { startsWith: "mail:delivery-cooldown:" } },
      ],
    },
  });
  send.mockRejectedValueOnce(new Error("SMTP failed"));
  await expect(caller().viewer.start(input)).rejects.toMatchObject({
    message: "SIGNUP_MAIL_FAILED",
  });
  const after = await db.viewerSignup.findUniqueOrThrow({
    where: { email: input.email },
  });
  expect(after.codeHash).toBe(before.codeHash);
  expect(after.codeExpiresAt).toEqual(before.codeExpiresAt);
});
it("allows 100 mixed registrations, reads, verification and ordinary retries from one school in 15 minutes", async () => {
  const term = await db.term.create({
    data: { name: "Intake", schoolYear: "26-27", quarter: "Q1", active: true },
  });
  await db.subject.create({ data: { id: "math", name: "Math" } });
  await db.policyDocument.create({
    data: {
      slug: "tutee-policy",
      locale: "en",
      title: "Policy",
      body: "Be kind.",
    },
  });
  await db.timeSlot.create({
    data: {
      id: "slot",
      label: "After school",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
    },
  });
  const policy = await currentPolicy(db, "tutee-policy");
  const start = Date.now();
  useFastPasswordHash = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  for (let i = 0; i < 100; i++) {
    vi.setSystemTime(start + i * 8_000);
    await caller().tutee.signupOptions();
    const email = `school-${i}@example.test`;
    if (i % 2 === 0) {
      const submission = {
        clientKey: randomUUID(),
        expectedTermId: term.id,
        englishName: `Student ${String.fromCharCode(65 + (i % 26))}`,
        email,
        firstChoiceId: "math",
        slotIds: ["slot"],
        signatureName: "Student",
        preferredContact: email,
        agreed: true as const,
        policyRevision: policy.revision,
      };
      const signupReceipt = await caller().tutee.requestSignup(submission);
      // Exact transport recovery shares completion capacity, consumes no additional
      // mail allowance and cannot issue another challenge for the accepted demand.
      await expect(caller().tutee.submitSurvey(submission)).resolves.toEqual(
        signupReceipt,
      );
      const lastSignupEmail = send.mock.calls.at(-1)![0];
      const emailCode =
        lastSignupEmail.presentation?.code ??
        /\b([0-9]{6})\b/.exec(lastSignupEmail.text)![1]!;
      const invitation = await caller().accountInvitation.verifySurvey({
        intentId: signupReceipt.intentId,
        email,
        code: emailCode,
      });
      // Each applicant also opts into a copy; the browser handoff retains their
      // existing mailbox proof instead of sending a second mandatory challenge.
      await caller().accountInvitation.email({
        invitationId: invitation.invitationId,
        proof: invitation.proof!,
      });
      const proof = await caller().accountInvitation.enter({
        code: invitation.code!,
        proof: invitation.proof!,
      });
      await caller().accountInvitation.complete({
        ...invitation,
        ...proof,
        proof: proof.proof!,
        reviewed: true,
        password: "StudentPassword42",
      });
    } else {
      await caller().viewer.start({
        name: "Viewer",
        affiliation: "Family",
        email,
      });
      const lastViewerEmail = send.mock.calls.at(-1)![0];
      const code =
        lastViewerEmail.presentation?.code ??
        /\b([0-9]{6})\b/.exec(lastViewerEmail.text)![1]!;
      if (i % 5 === 0)
        await expect(
          caller().viewer.verify({
            email,
            code: hashCode(code) === hashCode("AAAAA") ? "BBBBB" : "AAAAA",
          }),
        ).rejects.toThrow();
      const verified = await caller().viewer.verify({ email, code });
      await caller().accountInvitation.email({
        invitationId: verified.invitationId,
        proof: verified.proof!,
      });
      const proof = await caller().accountInvitation.enter({
        code: verified.code!,
        proof: verified.proof!,
      });
      await caller().accountInvitation.complete({
        ...proof,
        proof: proof.proof!,
        reviewed: true,
        password: "ViewerPassword42",
      });
    }
  }
  expect(await db.user.count()).toBe(100);
  expect(send).toHaveBeenCalledTimes(200);
}, 60_000);

it("serves tutee.signupBootstrap under one durable read admission call and enforces read-lane lease concurrency", async () => {
  await db.term.create({
    data: { name: "Intake", schoolYear: "26-27", quarter: "Q1", active: true },
  });
  await db.subject.create({ data: { id: "math", name: "Math" } });
  await db.policyDocument.create({
    data: {
      slug: "tutee-policy",
      locale: "en",
      title: "Policy",
      body: "Be kind.",
    },
  });
  await db.timeSlot.create({
    data: {
      id: "slot",
      label: "After school",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
    },
  });

  const bootstrap = await caller().tutee.signupBootstrap({ locale: "en" });
  const globalQuota = await db.signupQuota.findUniqueOrThrow({
    where: { key: "read:global" },
  });
  // Bootstrap combines options + policy + captcha under a single durable read quota hit.
  expect(globalQuota.count).toBe(1);
  expect(bootstrap.subjects).toEqual([{ id: "math", name: "Math" }]);
  expect(bootstrap.policy?.title).toBe("Policy");
  expect(bootstrap.captcha).toMatchObject({ enabled: false, version: 0 });
  expect(await db.signupLease.count()).toBe(0);

  // Verify the read-lane durable lease still bounds concurrent reads (8 slots) without falling back to memory.
  const readSlots = 8;
  const releases: Array<() => void> = [];
  let entered = 0;
  let allEntered!: () => void;
  const saturated = new Promise<void>((resolve) => {
    allEntered = resolve;
  });
  const holdRead = () =>
    withSignupAdmission(db, headers, "read", undefined, async () => {
      entered += 1;
      if (entered === readSlots) allEntered();
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return "ok";
    });
  const pendingReads = Array.from({ length: readSlots }, () => holdRead());
  await saturated;
  expect(
    await db.signupLease.count({ where: { slot: { startsWith: "read:" } } }),
  ).toBe(readSlots);
  await expect(
    caller().tutee.signupBootstrap({ locale: "en" }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  for (const release of releases) release();
  await Promise.all(pendingReads);
  expect(
    await db.signupLease.count({ where: { slot: { startsWith: "read:" } } }),
  ).toBe(0);
});
