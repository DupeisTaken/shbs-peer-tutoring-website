import { afterAll, beforeEach, expect, it, vi } from "vitest";
import * as codeHelpers from "./code";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mail.send },
  isEmailConfigured: () => true,
  isEmailDeliveryAvailable: () => true,
}));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import {
  issueRegistrationCode,
  resolveUsableCode,
  completeRegistration,
  setEmailVerification,
  confirmEmailCode,
  freshEmailCode,
  hashCode,
} from "./registration";
import {
  REGISTRATION_KINDS,
  type RegistrationKind,
} from "~/lib/registration-kind";
import { setApplicationInvalidity } from "~/server/request-invalidity";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
let ip = 0;

it("bounds replacement-code retries when the random source repeatedly returns the prior code", () => {
  const generator = vi
    .spyOn(codeHelpers, "generateEmailVerificationCode")
    .mockReturnValue("0001");
  try {
    expect(() => freshEmailCode([hashCode("0001")])).toThrow(
      "Could not generate a fresh",
    );
    expect(generator).toHaveBeenCalledTimes(20);
  } finally {
    generator.mockRestore();
  }
});

const actor = (id: string, role: Session["role"] = "HEAD") =>
  createCaller({
    db,
    headers: new Headers({ "x-real-ip": `invite-${++ip}` }),
    session: {
      user: { id, email: `${id}@example.test`, name: id },
      role,
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
const publicCaller = () =>
  createCaller({
    db,
    headers: new Headers({ "x-real-ip": `public-${++ip}` }),
    session: null,
  });
beforeEach(async () => {
  resetRateLimitsForTest();
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test")
    throw Error("Dedicated local test database required");
  const tables = await db.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(
    "TRUNCATE " +
      tables
        .map((t) => '"' + t.tablename.replaceAll('"', '""') + '"')
        .join(",") +
      " CASCADE",
  );
  await db.user.createMany({
    data: ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"].map((role) => ({
      id: role.toLowerCase(),
      role: role as Session["role"],
      email: `${role.toLowerCase()}@example.test`,
      name: role,
      emailVerifiedAt: new Date(),
    })),
  });
  mail.send.mockReset();
});
afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test")
      throw Error("Dedicated local test database required");
    // Retired identity guards intentionally reject deletes; isolated fixture cleanup uses TRUNCATE.
    await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  } finally {
    await db.$disconnect();
  }
});
async function verified(kind: RegistrationKind, email = "new@example.test") {
  const issued = await actor("head").admin.issueRegistrationCode({
    kind,
    email,
  });
  let row = await db.registrationCode.findUniqueOrThrow({
    where: { id: issued.id },
  });
  const staged = await setEmailVerification(row, email);
  if (!staged.ok) throw Error("Expected verification challenge");
  row = await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } });
  const confirmed = await confirmEmailCode(row, staged.emailCode);
  if (!confirmed.ok) throw Error("Expected email verification");
  const verifiedRow = await db.registrationCode.findUniqueOrThrow({
    where: { id: row.id },
  });
  if (!verifiedRow.code) throw Error("Expected an issued invitation code");
  return {
    ...verifiedRow,
    code: verifiedRow.code,
    completionProof: confirmed.completionProof,
  };
}
const profile = {
  firstName: "New",
  lastName: "Person",
  password: "Password123!",
};

it("blocks every unfinished application invitation step and restores the existing grant when cleared", async () => {
  const application = await db.tutorApplication.create({
    data: { name: "New Person", email: "new@example.test", status: "ACCEPTED" },
  });
  const issued = await issueRegistrationCode({ applicationId: application.id, email: application.email });
  let row = await db.registrationCode.findUniqueOrThrow({ where: { id: issued.id } });
  const staged = await setEmailVerification(row, application.email);
  if (!staged.ok) throw Error("Expected verification challenge");
  row = await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } });
  const change = (invalid: boolean, expectedInvalidityVersion: number) =>
    setApplicationInvalidity(db, {
      id: application.id, invalid, expectedInvalidityVersion,
      reason: invalid ? "Private duplicate evidence" : "Verified original request",
    }, { id: "admin", name: "Admin" });
  await change(true, 0);
  expect(await resolveUsableCode(issued.code)).toEqual({ ok: false, error: "not-found" });
  await expect(issueRegistrationCode({ applicationId: application.id })).rejects.toThrow("INVITATION_INVALID");
  await expect(setEmailVerification(row, application.email)).rejects.toThrow("INVITATION_INVALID");
  await expect(confirmEmailCode(row, staged.emailCode)).rejects.toThrow("INVITATION_INVALID");
  await change(false, 1);
  const confirmed = await confirmEmailCode(row, staged.emailCode);
  if (!confirmed.ok) throw Error("Expected verification after clearing");
  row = await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } });
  await change(true, 2);
  await expect(completeRegistration(row, {
    ...profile, completionProof: confirmed.completionProof,
  })).rejects.toThrow("INVITATION_INVALID");
  expect((await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } })).usedAt).toBeNull();
  expect(await db.user.count({ where: { email: application.email } })).toBe(0);
  await change(false, 3);
  expect(await completeRegistration(row, {
    ...profile, completionProof: confirmed.completionProof,
  })).toMatchObject({ ok: true });
  expect(await db.registrationCode.count({ where: { applicationId: application.id } })).toBe(1);
});

it("never reuses the staff-visible key or previous OTP as a mailbox challenge", async () => {
  const issued = await issueRegistrationCode({ kind: "TUTOR" });
  let row = await db.registrationCode.findUniqueOrThrow({
    where: { id: issued.id },
  });
  const [previous, fresh] = ["P7Q9R", "Q8M3N", "X2Z4V"].filter(
    (candidate) => candidate !== row.code,
  );
  const generator = vi
    .spyOn(codeHelpers, "generateEmailVerificationCode")
    .mockReturnValueOnce(previous!);
  try {
    await setEmailVerification(row, "new@example.test");
    row = await db.registrationCode.findUniqueOrThrow({
      where: { id: row.id },
    });
    generator
      .mockReturnValueOnce(issued.code)
      .mockReturnValueOnce(previous!)
      .mockReturnValueOnce(fresh!);
    expect(await setEmailVerification(row, "new@example.test")).toMatchObject({
      ok: true,
      emailCode: fresh,
      stagedHash: hashCode(fresh!),
      prior: {
        pendingEmail: "new@example.test",
        emailCodeHash: hashCode(previous!),
        emailCodeExpiresAt: row.emailCodeExpiresAt,
        emailCodeAttempts: 0,
        emailVerifiedAt: null,
      },
    });
    expect(generator).toHaveBeenCalledTimes(4);
    row = await db.registrationCode.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(await confirmEmailCode(row, issued.code)).toMatchObject({
      ok: false,
    });
    expect(await confirmEmailCode(row, previous!)).toMatchObject({ ok: false });
    expect(await confirmEmailCode(row, fresh!)).toMatchObject({ ok: true });
  } finally {
    generator.mockRestore();
  }
});
it("preserves a Head-selected account handle when tutor registration changes name and grade", async () => {
  const established = await db.user.create({
    data: {
      email: "new@example.test",
      name: "Old Name",
      role: "STUDENT",
      username: "customhandle",
      emailVerifiedAt: new Date(),
    },
  });
  await db.term.create({
    data: {
      name: "Test Term",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const row = await verified("TUTOR");
  expect(
    await completeRegistration(row, {
      ...profile,
      gradeLevel: 11,
      completionProof: row.completionProof,
      authenticatedUserId: established.id,
    }),
  ).toEqual({ ok: true, username: "customhandle" });
  const account = await db.user.findUniqueOrThrow({
    where: { email: "new@example.test" },
    include: { tutor: true },
  });
  expect(account.username).toBe("customhandle");
  expect(account.tutor?.username).toBe("customhandle");
});
it("adopts a new account's provisional roster username instead of regenerating it", async () => {
  // A reported grade now belongs to the active program year, never a free-form client year.
  await db.term.create({
    data: {
      name: "Test Term",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const roster = await db.tutor.create({
    data: {
      englishName: "Old Name",
      email: "new@example.test",
      username: "rosterhandle",
    },
  });
  const row = await verified("TUTOR");
  await db.registrationCode.update({
    where: { id: row.id },
    data: { tutorId: roster.id },
  });
  expect(
    await completeRegistration(
      { ...row, tutorId: roster.id },
      { ...profile, gradeLevel: 12, completionProof: row.completionProof },
    ),
  ).toEqual({ ok: true, username: "rosterhandle" });
});
it("accepts single-token names and optional Latin spelling for new verified accounts", async () => {
  const row = await verified("CREW");
  // No reported grade means no academic suffix or mandatory confirmation; the
  // completion contract still explicitly distinguishes login creation from activation.
  expect(
    await completeRegistration(row, {
      completionProof: row.completionProof,
      firstName: "Xiaoming",
      lastName: "Wang",
      alternativeNames: "王小明",
      password: profile.password,
    }),
  ).toEqual({ ok: true, username: "xwang" });
});
it.each([
  ...REGISTRATION_KINDS.map((kind) => ({ issuer: "head", kind })),
  ...(["TUTOR", "CREW"] as const).map((kind) => ({ issuer: "admin", kind })),
])(
  "completes verified $kind registration issued by $issuer with only the intended participation",
  async ({ issuer, kind }) => {
    const client = publicCaller();
    const issued = await actor(issuer).admin.issueRegistrationCode({
      kind,
      email: "new@example.test",
    });
    expect(issued.emailed).toBe(true);
    const inviteMail = mail.send.mock.lastCall?.[0] as {
      category: string;
      to: string;
      presentation?: {
        code?: string;
        codePurpose?: string;
        action?: { url?: string };
      };
    };
    expect(inviteMail.category).toBe("SECURITY");
    expect(inviteMail.to).toBe("new@example.test");
    expect(inviteMail.presentation?.code).toBe(issued.code);
    expect(inviteMail.presentation?.codePurpose).toBe("invitation");
    expect(inviteMail.presentation?.action?.url).toContain(
      `/register?code=${issued.code}`,
    );
    const checked = await client.registration.check({ code: issued.code });
    expect(checked).toEqual({ ok: true, emailVerified: false });
    expect(checked).not.toHaveProperty("kind");
    expect(checked).not.toHaveProperty("boundEmail");
    expect(checked).not.toHaveProperty("firstName");
    await expect(
      client.registration.complete({
        code: issued.code,
        completionProof: "0".repeat(64),
        ...profile,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const invitation = await client.registration.sendEmailCode({
      code: issued.code,
      email: "new@example.test",
    });
    expect(mail.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: "SECURITY" }),
    );
    const sent = mail.send.mock.lastCall?.[0] as { text: string };
    const otp = / is ([0-9]{4})/.exec(sent.text)?.[1];
    if (!otp) throw Error("No email OTP captured");
    await expect(
      client.registration.verifyEmail({
        code: issued.code,
        emailCode: "WRONG",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const { completionProof } = await client.registration.verifyEmail({
      code: issued.code,
      emailCode: otp,
    });
    await expect(
      client.registration.complete({
        code: issued.code,
        completionProof,
        ...profile,
      }),
    ).rejects.toThrow(/Open the invitation we emailed/);
    expect(
      await db.accountInvitation.findUnique({
        where: { id: invitation.invitationId },
      }),
    ).not.toBeNull();
    expect(
      await db.user.findUnique({ where: { email: "new@example.test" } }),
    ).toBeNull();
    const recipient = await client.accountInvitation.verify({
      invitationId: invitation.invitationId,
      email: "new@example.test",
      code: otp,
    });
    await client.accountInvitation.complete({
      ...profile,
      invitationId: invitation.invitationId,
      proof: recipient.proof,
      reviewed: true,
    });
    const user = await db.user.findUniqueOrThrow({
      where: { email: "new@example.test" },
    });
    expect(user.role).toBe(kind);
    expect(user.personId).toBeTruthy();
    expect(await db.person.findUniqueOrThrow({ where: { id: user.personId! } })).toMatchObject({ primaryUserId: user.id });
    if (user.tutorId)
      expect(await db.tutor.findUniqueOrThrow({ where: { id: user.tutorId } })).toMatchObject({ personId: user.personId });
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(Boolean(user.tutorId)).toBe(kind === "TUTOR");
    expect(user.crewStatus).toBe(kind === "CREW" ? "ACTIVE" : null);
    expect(user.tuteeMember).toBe(false);
    expect(user.canTranslate).toBe(false);
    expect(
      await db.registrationCode.findUnique({ where: { id: issued.id } }),
    ).toMatchObject({ issuedById: issuer, usedByUserId: user.id });
    await expect(
      client.registration.complete({
        code: issued.code,
        completionProof,
        ...profile,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  },
);
it.each(["ADMIN", "COORDINATOR"] as const)(
  "allows Admin and Head to issue, inspect and revoke %s codes directly while excluding Coordinator and Viewer",
  async (kind) => {
    await expect(actor("coordinator").admin.issueRegistrationCode({ kind }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.registrationCode.count()).toBe(0);
    for (const issuer of ["admin", "head"]) {
      const issued = await actor(issuer).admin.issueRegistrationCode({ kind });
      expect(issued.kind).toBe(kind);
      expect(await db.approvalRequest.count()).toBe(0);
      for (const reviewer of ["admin", "head"]) {
        const codes = await actor(reviewer).admin.registrationCodes();
        expect(codes).toHaveLength(1);
        expect(codes[0]).toMatchObject({ id: issued.id, kind });
      }
      for (const id of ["coordinator", "viewer"])
        expect(await actor(id).admin.registrationCodes()).toHaveLength(0);
      await expect(actor("coordinator").admin.revokeRegistrationCode({ id: issued.id }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await resolveUsableCode(issued.code)).ok).toBe(true);
      await actor(issuer).admin.revokeRegistrationCode({ id: issued.id });
      expect(await resolveUsableCode(issued.code)).toEqual({ ok: false, error: "not-found" });
      expect(await db.approvalRequest.count()).toBe(0);
    }
  },
);
it.each(["ADMIN", "COORDINATOR"] as const)(
  "preserves existing primary and secondary account credentials for %s codes",
  async (kind) => {
    await db.accountEmail.create({
      data: {
        email: "alias@example.test",
        userId: "admin",
        verifiedAt: new Date(),
      },
    });
    const before = await db.user.findUniqueOrThrow({ where: { id: "admin" } });
    for (const email of ["admin@example.test", "alias@example.test"]) {
      const row = await verified(kind, email);
      expect(
        await completeRegistration(row, {
          ...profile,
          completionProof: row.completionProof,
        }),
      ).toEqual({
        ok: false,
        error: "email-taken",
      });
      expect(
        (await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } }))
          .usedAt,
      ).toBeNull();
    }
    const after = await db.user.findUniqueOrThrow({ where: { id: "admin" } });
    expect(after).toEqual(before);
  },
);
it.each(["ADMIN", "COORDINATOR"] as const)(
  "rejects expired, revoked and replaced verification evidence for %s",
  async (kind) => {
    const row = await verified(kind);
    await db.registrationCode.update({
      where: { id: row.id },
      data: { expiresAt: new Date(0) },
    });
    await expect(
      completeRegistration(row, {
        ...profile,
        completionProof: row.completionProof,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await db.registrationCode.update({
      where: { id: row.id },
      data: { expiresAt: new Date("2099-01-01"), emailVerifiedAt: null },
    });
    await expect(
      completeRegistration(row, {
        ...profile,
        completionProof: row.completionProof,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await actor("head").admin.revokeRegistrationCode({ id: row.id });
    await expect(
      completeRegistration(row, {
        ...profile,
        completionProof: row.completionProof,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(
      await db.user.findUnique({ where: { email: "new@example.test" } }),
    ).toBeNull();
  },
);
it("rejects Coordinator helper issuance, suspended managers, participation bindings and HEAD codes", async () => {
  await expect(issueRegistrationCode({ kind: "ADMIN", issuedById: "coordinator" }))
    .rejects.toMatchObject({ code: "FORBIDDEN" });
  const tutor = await db.tutor.create({ data: { englishName: "Participation binding fixture" } });
  for (const issuer of ["admin", "head"]) {
    await expect(issueRegistrationCode({ kind: "ADMIN", issuedById: issuer })).resolves.toMatchObject({
      id: expect.any(String) as unknown, code: expect.any(String) as unknown,
    });
    await expect(actor(issuer).admin.issueRegistrationCode({ kind: "ADMIN", tutorId: tutor.id }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(issueRegistrationCode({ kind: "ADMIN", issuedById: issuer, tutorId: tutor.id }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(actor(issuer).admin.issueRegistrationCode({ kind: "HEAD" as "ADMIN" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db.user.update({ where: { id: issuer }, data: { suspendedAt: new Date() } });
    await expect(actor(issuer).admin.issueRegistrationCode({ kind: "ADMIN" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(issueRegistrationCode({ kind: "ADMIN", issuedById: issuer }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await db.registrationCode.count()).toBe(2);
});
it("keeps email binding and public request rate limits", async () => {
  const issued = await actor("head").admin.issueRegistrationCode({
    kind: "ADMIN",
    email: "bound@example.test",
  });
  await expect(
    publicCaller().registration.sendEmailCode({
      code: issued.code,
      email: "other@example.test",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const client = publicCaller();
  for (let i = 0; i < 10; i++)
    await client.registration.check({ code: issued.code });
  await expect(
    client.registration.check({ code: issued.code }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
});

it("serializes competing redemptions and retains used invitation history", async () => {
  const row = await verified("ADMIN");
  const results = await Promise.allSettled([
    completeRegistration(row, {
      ...profile,
      completionProof: row.completionProof,
    }),
    completeRegistration(row, {
      ...profile,
      completionProof: row.completionProof,
    }),
  ]);
  expect(
    results.filter((r) => r.status === "fulfilled" && r.value.ok),
  ).toHaveLength(1);
  expect(await db.user.count({ where: { email: "new@example.test" } })).toBe(1);
  await expect(
    actor("head").admin.revokeRegistrationCode({ id: row.id }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(
    (await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } }))
      .usedByUserId,
  ).not.toBeNull();
});

it.each(REGISTRATION_KINDS)(
  "requires the verifier's completion proof for %s invitations",
  async (kind) => {
    const row = await verified(kind);
    const attacker = publicCaller();
    const inspected = await attacker.registration.check({ code: row.code });
    expect(inspected).toEqual({ ok: true, emailVerified: true });
    expect(inspected).not.toHaveProperty("completionProof");
    expect(inspected).not.toHaveProperty("kind");
    expect(inspected).not.toHaveProperty("pendingEmail");
    await expect(
      attacker.registration.complete({
        code: row.code,
        ...profile,
        completionProof: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.user.findUnique({ where: { email: row.pendingEmail! } }),
    ).toBeNull();
    await expect(
      publicCaller().registration.complete({
        code: row.code,
        ...profile,
        completionProof: row.completionProof,
      }),
    ).rejects.toThrow(/Open the invitation we emailed/);
  },
);

it("expires verified invitation grants and invalidates them when mail is resent", async () => {
  const row = await verified("ADMIN");
  await db.registrationCode.update({
    where: { id: row.id },
    data: { emailCodeExpiresAt: new Date(0) },
  });
  await expect(
    publicCaller().registration.complete({
      code: row.code,
      ...profile,
      completionProof: row.completionProof,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const staged = await setEmailVerification(row, row.pendingEmail!);
  if (!staged.ok) throw Error("Expected resend");
  const replacement = await db.registrationCode.findUniqueOrThrow({
    where: { id: row.id },
  });
  const verifiedAgain = await confirmEmailCode(replacement, staged.emailCode);
  if (!verifiedAgain.ok) throw Error("Expected replacement verification");
  await expect(
    publicCaller().registration.complete({
      code: row.code,
      ...profile,
      completionProof: row.completionProof,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    publicCaller().registration.complete({
      code: row.code,
      ...profile,
      completionProof: verifiedAgain.completionProof,
    }),
  ).rejects.toThrow(/Open the invitation we emailed/);
});

it.each(["TUTOR", "CREW"] as const)(
  "rejects a %s invitation for a retired email without consuming it or changing history",
  async (kind) => {
    const row = await verified(kind);
    const retired = await db.user.create({
      data: {
        email: "new@example.test",
        name: "Retired Person",
        role: "CREW",
        username: "retiredhandle",
        mergedIntoId: "admin",
        passwordHash: null,
      },
    });
    const before = await db.user.findUniqueOrThrow({
      where: { id: retired.id },
    });
    expect(
      await completeRegistration(row, {
        ...profile,
        completionProof: row.completionProof,
      }),
    ).toEqual({ ok: false, error: "email-taken" });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: retired.id } }),
    ).toEqual(before);
    expect(
      (await db.registrationCode.findUniqueOrThrow({ where: { id: row.id } }))
        .usedAt,
    ).toBeNull();
    expect(await db.tutor.count()).toBe(0);
  },
);
