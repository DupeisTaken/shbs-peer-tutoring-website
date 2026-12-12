import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import superjson from "superjson";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "./api/root";
import { db } from "./db";
import { parseProposal, queueProposal } from "./approvals";
import { mergeLanguages } from "./i18n/languages";
import { approvalReview, reviewTechnicalFields } from "~/lib/approval-review";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const HEAD_PASSWORD = "HeadPassword123!";
const SAMPLE_DATE = new Date("2026-05-01T12:34:56.789Z");
const STALE_DATE = new Date("2020-01-01T00:00:00.000Z");

type CasOperationCase = {
  operation: string;
  tokenKeys: readonly string[];
  baseInput: Record<string, unknown>;
  tokenFields: Record<string, unknown>;
};

const ALL_29_CAS_CASES: readonly CasOperationCase[] = [
  // Catalogue (4)
  {
    operation: "admin.reorderCatalogue",
    tokenKeys: ["expectedIds"],
    baseInput: { kind: "levels", ids: ["lvl-b", "lvl-a"] },
    tokenFields: { expectedIds: ["lvl-a", "lvl-b"] },
  },
  {
    operation: "admin.updateSubjectLevel",
    tokenKeys: ["expectedLevel"],
    baseInput: { id: "lvl-a", name: "Honors Plus" },
    tokenFields: {
      expectedLevel: {
        name: "Honors",
        prefix: "H",
        rank: 1,
        apScored: false,
        active: true,
      },
    },
  },
  {
    operation: "admin.updateSubject",
    tokenKeys: ["expectedSubject"],
    baseInput: { id: "sub-a", name: "Physics", levelId: "lvl-a", active: true },
    tokenFields: {
      expectedSubject: { name: "Math", levelId: "lvl-a", active: true },
    },
  },
  {
    operation: "admin.batchUpdateSubjects",
    tokenKeys: ["expectedSubjects"],
    baseInput: { ids: ["sub-a", "sub-b"], active: false },
    tokenFields: {
      expectedSubjects: [
        { id: "sub-a", levelId: "lvl-a", active: true },
        { id: "sub-b", levelId: null, active: true },
      ],
    },
  },
  // Home CMS (8)
  {
    operation: "home.setImageAlt",
    tokenKeys: ["expectedAlt"],
    baseInput: { id: "img-a", alt: "Campus library" },
    tokenFields: { expectedAlt: null },
  },
  {
    operation: "home.reorderSections",
    tokenKeys: ["expectedIds"],
    baseInput: { ids: ["sec-b", "sec-a"] },
    tokenFields: { expectedIds: ["sec-a", "sec-b"] },
  },
  {
    operation: "home.reorderPages",
    tokenKeys: ["expectedIds"],
    baseInput: { ids: ["page-b", "page-a"] },
    tokenFields: { expectedIds: ["page-a", "page-b"] },
  },
  {
    operation: "home.updateNews",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: { id: "news-a", pinned: true },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  {
    operation: "home.updateSection",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: { id: "sec-a", published: true },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  {
    operation: "home.updatePage",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: { id: "page-a", published: true },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  {
    operation: "home.setAboutMode",
    tokenKeys: ["expectedUseCustom"],
    baseInput: { useCustom: true },
    tokenFields: { expectedUseCustom: false },
  },
  {
    operation: "home.setLayout",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: { owner: "landing", blocks: [] },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  // i18n (2)
  {
    operation: "i18n.setLanguageEnabled",
    tokenKeys: ["expectedEnabled"],
    baseInput: { code: "zh", enabled: false },
    tokenFields: { expectedEnabled: true },
  },
  {
    operation: "i18n.reorderLanguages",
    tokenKeys: ["expectedCodes"],
    baseInput: { codes: ["zh", "en"] },
    tokenFields: { expectedCodes: ["en", "zh"] },
  },
  // Program / Policy / Rooms / Slots / Announcements (8)
  {
    operation: "program.setFeaturePending",
    tokenKeys: ["expectedRevision"],
    baseInput: { key: "CREW", enabled: false },
    tokenFields: { expectedRevision: 2 },
  },
  {
    operation: "admin.updateAnnouncement",
    tokenKeys: ["expectedAnnouncement"],
    baseInput: { id: "ann-a", title: "Updated notice" },
    tokenFields: {
      expectedAnnouncement: {
        title: "Original notice",
        body: "Body text",
        pinned: false,
        active: true,
      },
    },
  },
  {
    operation: "admin.updateTimeSlot",
    tokenKeys: ["expectedSlot"],
    baseInput: {
      id: "slot-a",
      label: "Tue Afternoon",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
      active: true,
    },
    tokenFields: {
      expectedSlot: {
        label: "Mon Afternoon",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    },
  },
  {
    operation: "admin.setPatrolOrder",
    tokenKeys: ["expectedRoomIds"],
    baseInput: { roomIds: ["room-b", "room-a"] },
    tokenFields: { expectedRoomIds: ["room-a", "room-b"] },
  },
  {
    operation: "admin.updateRoom",
    tokenKeys: ["expectedName"],
    baseInput: { id: "room-a", name: "Room 202" },
    tokenFields: { expectedName: "Room 101" },
  },
  {
    operation: "admin.updateRoomUnavailability",
    tokenKeys: ["expectedBlock"],
    baseInput: {
      id: "blk-a",
      dayOfWeek: 3,
      startMin: 600,
      endMin: 660,
      reason: "Exam",
    },
    tokenFields: {
      expectedBlock: {
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
        reason: null,
      },
    },
  },
  {
    operation: "admin.upsertPolicy",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: {
      slug: "tutee-policy",
      locale: "en",
      title: "Tutee Policy",
      body: "Updated rules",
    },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  {
    operation: "admin.deletePolicyLocale",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: { slug: "tutee-policy", locale: "zh" },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
  // Accounts / Rosters (7)
  {
    operation: "admin.setCrewStatus",
    tokenKeys: ["expectedProfileVersion", "expectedStatus"],
    baseInput: { userId: "user-a", status: "INACTIVE" },
    tokenFields: { expectedProfileVersion: 3, expectedStatus: "ACTIVE" },
  },
  {
    operation: "admin.suspendUser",
    tokenKeys: ["expectedProfileVersion"],
    baseInput: { userId: "user-a", reason: "Policy review" },
    tokenFields: { expectedProfileVersion: 4 },
  },
  {
    operation: "admin.reinstateUser",
    tokenKeys: ["expectedProfileVersion"],
    baseInput: { userId: "user-a", reason: "Cleared" },
    tokenFields: { expectedProfileVersion: 5 },
  },
  {
    operation: "admin.setUserCanTutor",
    tokenKeys: ["expectedProfileVersion"],
    baseInput: { userId: "user-a", canTutor: false },
    tokenFields: { expectedProfileVersion: 6 },
  },
  {
    operation: "admin.setUserCanTranslate",
    tokenKeys: ["expectedProfileVersion"],
    baseInput: { userId: "user-a", canTranslate: true },
    tokenFields: { expectedProfileVersion: 7 },
  },
  {
    operation: "admin.setMemberships",
    tokenKeys: ["expectedProfileVersion"],
    baseInput: {
      userId: "user-a",
      membership: {
        rank: "NONE",
        viewer: false,
        tutor: false,
        tutee: true,
        translator: false,
        crew: false,
      },
    },
    tokenFields: { expectedProfileVersion: 8 },
  },
  {
    operation: "admin.assignTuteeToTutor",
    tokenKeys: ["expectedUpdatedAt"],
    baseInput: {
      tuteeId: "tutee-a",
      tutorId: "tutor-a",
      termId: "term-a",
      subject: "Math",
    },
    tokenFields: { expectedUpdatedAt: SAMPLE_DATE },
  },
];

function makeSession(id: string, role: Session["role"]): Session {
  return {
    user: { id, name: `${role} User`, email: `${id}@example.test` },
    role,
    tutorId: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    expires: "2099-01-01T00:00:00Z",
  };
}

function makeCaller(id: string, role: Session["role"]) {
  return createCaller({
    db,
    headers: new Headers(),
    session: makeSession(id, role),
  });
}

function decodeSerializedProposal(
  serialized: Awaited<ReturnType<typeof parseProposal>>,
): Record<string, unknown> {
  return superjson.deserialize<Record<string, unknown>>(
    serialized as unknown as Parameters<typeof superjson.deserialize>[0],
  );
}

describe("Issue #1183: parseProposal & approvalReview sweep across all 29 CAS operations", () => {
  it("covers all 29 distinct audited operations", () => {
    expect(ALL_29_CAS_CASES).toHaveLength(29);
    expect(new Set(ALL_29_CAS_CASES.map((entry) => entry.operation)).size).toBe(
      29,
    );
  });

  it.each(ALL_29_CAS_CASES)(
    "$operation preserves $tokenKeys in parseProposal, accepts omission, and hides them in approvalReview",
    async ({ operation, tokenKeys, baseInput, tokenFields }) => {
      // 1. Token survives parseProposal + superjson round-trip intact.
      const serialized = await parseProposal(operation, {
        ...baseInput,
        ...tokenFields,
      });
      const decoded = decodeSerializedProposal(serialized);
      for (const key of tokenKeys) {
        expect(decoded).toHaveProperty(key);
        expect(decoded[key]).toEqual(tokenFields[key]);
        expect(reviewTechnicalFields.has(key)).toBe(true);
      }

      // 2. Omitted token remains valid for backwards compatibility.
      const withoutToken = await parseProposal(operation, baseInput);
      const decodedWithout = decodeSerializedProposal(withoutToken);
      for (const key of tokenKeys) {
        expect(decodedWithout[key]).toBeUndefined();
      }

      // 3. Technical CAS fields never leak into review presentation.
      const review = approvalReview(operation, decoded, {});
      const surfacedKeys = new Set([
        ...review.changes.map((field) => field.key),
        ...review.unchanged.map((field) => field.key),
        ...review.context.map((entry) => entry.key),
        ...review.removed.map(([key]) => key),
      ]);
      for (const key of tokenKeys) {
        expect(surfacedKeys.has(key)).toBe(false);
      }
    },
  );

  it("preserves explicit null for nullable expectedUpdatedAt and expectedStatus tokens", async () => {
    for (const [operation, input] of [
      [
        "home.setLayout",
        { owner: "landing", blocks: [], expectedUpdatedAt: null },
      ],
      [
        "admin.upsertPolicy",
        {
          slug: "tutee-policy",
          locale: "zh",
          title: "政策",
          body: "内容",
          expectedUpdatedAt: null,
        },
      ],
      [
        "admin.deletePolicyLocale",
        { slug: "tutee-policy", locale: "zh", expectedUpdatedAt: null },
      ],
    ] as const) {
      const serialized = await parseProposal(operation, input);
      const decoded = decodeSerializedProposal(serialized);
      expect(decoded.expectedUpdatedAt).toBeNull();
    }

    const crewSerialized = await parseProposal("admin.setCrewStatus", {
      userId: "user-a",
      status: "ACTIVE",
      expectedStatus: null,
    });
    const crewDecoded = decodeSerializedProposal(crewSerialized);
    expect(crewDecoded.expectedStatus).toBeNull();
  });
});

describe("Issue #1183: live DB CAS enforcement on queued proposals, direct writes, and replay", () => {
  const head = () => makeCaller("cas-head", "HEAD");
  const adminSession = () => makeSession("cas-admin", "ADMIN");

  beforeEach(async () => {
    await resetTestDatabase(db);
    const passwordHash = hashPasswordForTest(HEAD_PASSWORD);
    await db.user.createMany({
      data: [
        {
          id: "cas-head",
          role: "HEAD",
          name: "Head Reviewer",
          email: "cas-head@example.test",
          emailVerifiedAt: new Date(),
          passwordHash,
        },
        {
          id: "cas-admin",
          role: "ADMIN",
          name: "Admin Requester",
          email: "cas-admin@example.test",
          emailVerifiedAt: new Date(),
          passwordHash,
        },
        {
          id: "cas-target",
          role: "CREW",
          name: "Target Student",
          email: "cas-target@example.test",
          emailVerifiedAt: new Date(),
          profileVersion: 2,
          crewStatus: "ACTIVE",
          tuteeMember: true,
        },
        {
          id: "cas-viewer",
          role: "VIEWER",
          name: "Target Viewer",
          email: "cas-viewer@example.test",
          emailVerifiedAt: new Date(),
          profileVersion: 3,
        },
      ],
    });
    await db.term.create({
      data: {
        id: "cas-term",
        name: "CAS Term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
  });

  afterAll(() => db.$disconnect());

  it("enforces catalogue CAS tokens (reorderCatalogue, updateSubjectLevel, updateSubject, batchUpdateSubjects)", async () => {
    const lvl1 = await db.subjectLevel.create({
      data: { id: "lvl-1", name: "Standard", prefix: "", rank: 0, apScored: false, active: true },
    });
    const lvl2 = await db.subjectLevel.create({
      data: { id: "lvl-2", name: "Honors", prefix: "H", rank: 1, apScored: false, active: true },
    });
    const sub1 = await db.subject.create({
      data: { id: "sub-1", name: "Algebra", baseName: "Algebra", levelId: lvl1.id, active: true },
    });
    const sub2 = await db.subject.create({
      data: { id: "sub-2", name: "H Geometry", baseName: "Geometry", levelId: lvl2.id, active: true },
    });

    // 1. admin.reorderCatalogue
    await expect(
      queueProposal(adminSession(), "admin.reorderCatalogue", {
        kind: "levels",
        ids: [lvl2.id, lvl1.id],
        expectedIds: [lvl2.id, lvl1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.reorderCatalogue({
        kind: "levels",
        ids: [lvl2.id, lvl1.id],
        expectedIds: [lvl2.id, lvl1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const reorderReq = await queueProposal(
      adminSession(),
      "admin.reorderCatalogue",
      {
        kind: "levels",
        ids: [lvl2.id, lvl1.id],
        expectedIds: [lvl1.id, lvl2.id],
      },
    );
    await head().approval.decide({
      id: reorderReq.id,
      approve: true,
      note: "Apply reorder",
    });
    expect(
      (
        await db.subjectLevel.findMany({
          orderBy: [{ rank: "asc" }, { id: "asc" }],
          select: { id: true },
        })
      ).map((row) => row.id),
    ).toEqual([lvl2.id, lvl1.id]);
    // Omitted token still succeeds directly
    await head().admin.reorderCatalogue({
      kind: "levels",
      ids: [lvl1.id, lvl2.id],
    });

    // 2. admin.updateSubjectLevel
    const staleLevel = {
      name: "Wrong",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    };
    const matchingLevel = {
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    };
    await expect(
      queueProposal(adminSession(), "admin.updateSubjectLevel", {
        id: lvl1.id,
        name: "Regular",
        expectedLevel: staleLevel,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateSubjectLevel({
        id: lvl1.id,
        name: "Regular",
        expectedLevel: staleLevel,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const levelReq = await queueProposal(
      adminSession(),
      "admin.updateSubjectLevel",
      {
        id: lvl1.id,
        name: "Regular",
        expectedLevel: matchingLevel,
      },
    );
    await head().approval.decide({ id: levelReq.id, approve: true, note: "ok" });
    expect(
      (await db.subjectLevel.findUniqueOrThrow({ where: { id: lvl1.id } })).name,
    ).toBe("Regular");
    await head().admin.updateSubjectLevel({ id: lvl1.id, name: "Standard" });

    // 3. admin.updateSubject
    await expect(
      queueProposal(adminSession(), "admin.updateSubject", {
        id: sub1.id,
        name: "Algebra II",
        levelId: lvl1.id,
        active: true,
        expectedSubject: { name: "Wrong", levelId: lvl1.id, active: true },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateSubject({
        id: sub1.id,
        name: "Algebra II",
        levelId: lvl1.id,
        active: true,
        expectedSubject: { name: "Wrong", levelId: lvl1.id, active: true },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const subjectReq = await queueProposal(
      adminSession(),
      "admin.updateSubject",
      {
        id: sub1.id,
        name: "Algebra II",
        levelId: lvl1.id,
        active: true,
        expectedSubject: { name: "Algebra", levelId: lvl1.id, active: true },
      },
    );
    await head().approval.decide({
      id: subjectReq.id,
      approve: true,
      note: "ok",
    });
    expect(
      (await db.subject.findUniqueOrThrow({ where: { id: sub1.id } })).name,
    ).toBe("Algebra II");
    await head().admin.updateSubject({
      id: sub1.id,
      name: "Algebra",
      levelId: lvl1.id,
      active: true,
    });

    // 4. admin.batchUpdateSubjects
    await expect(
      queueProposal(adminSession(), "admin.batchUpdateSubjects", {
        ids: [sub1.id, sub2.id],
        active: false,
        expectedSubjects: [
          { id: sub1.id, levelId: lvl1.id, active: false },
          { id: sub2.id, levelId: lvl2.id, active: true },
        ],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.batchUpdateSubjects({
        ids: [sub1.id, sub2.id],
        active: false,
        expectedSubjects: [
          { id: sub1.id, levelId: lvl1.id, active: false },
          { id: sub2.id, levelId: lvl2.id, active: true },
        ],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const batchReq = await queueProposal(
      adminSession(),
      "admin.batchUpdateSubjects",
      {
        ids: [sub1.id, sub2.id],
        active: false,
        expectedSubjects: [
          { id: sub1.id, levelId: lvl1.id, active: true },
          { id: sub2.id, levelId: lvl2.id, active: true },
        ],
      },
    );
    await head().approval.decide({ id: batchReq.id, approve: true, note: "ok" });
    expect(
      await db.subject.count({
        where: { id: { in: [sub1.id, sub2.id] }, active: false },
      }),
    ).toBe(2);
    await head().admin.batchUpdateSubjects({
      ids: [sub1.id, sub2.id],
      active: true,
    });
  });

  it("enforces Home CMS CAS tokens across all 8 operations", async () => {
    const img = await db.homeImage.create({
      data: {
        id: "img-1",
        mimeType: "image/png",
        data: Buffer.from([137, 80, 78, 71]),
        byteSize: 4,
        alt: null,
      },
    });
    const sec1 = await db.landingSection.create({
      data: {
        id: "sec-1",
        sortOrder: 0,
        translations: { create: { locale: "en", title: "One", body: "Body 1" } },
      },
    });
    const sec2 = await db.landingSection.create({
      data: {
        id: "sec-2",
        sortOrder: 1,
        translations: { create: { locale: "en", title: "Two", body: "Body 2" } },
      },
    });
    const page1 = await db.customPage.create({
      data: { id: "page-1", slug: "alpha", title: { en: "Alpha" }, navOrder: 0 },
    });
    const page2 = await db.customPage.create({
      data: { id: "page-2", slug: "beta", title: { en: "Beta" }, navOrder: 1 },
    });
    const news = await db.newsPost.create({
      data: {
        id: "news-1",
        translations: { create: { locale: "en", title: "News", body: "Body" } },
      },
    });

    // 5. home.setImageAlt
    await expect(
      queueProposal(adminSession(), "home.setImageAlt", {
        id: img.id,
        alt: "Hero",
        expectedAlt: "Wrong",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.setImageAlt({
        id: img.id,
        alt: "Hero",
        expectedAlt: "Wrong",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const altReq = await queueProposal(adminSession(), "home.setImageAlt", {
      id: img.id,
      alt: "Hero",
      expectedAlt: null,
    });
    await head().approval.decide({ id: altReq.id, approve: true, note: "ok" });
    expect((await db.homeImage.findUniqueOrThrow({ where: { id: img.id } })).alt).toBe("Hero");
    await head().home.setImageAlt({ id: img.id, alt: "Updated" });

    // 6. home.reorderSections
    await expect(
      queueProposal(adminSession(), "home.reorderSections", {
        ids: [sec2.id, sec1.id],
        expectedIds: [sec2.id, sec1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.reorderSections({
        ids: [sec2.id, sec1.id],
        expectedIds: [sec2.id, sec1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.reorderSections({
      ids: [sec2.id, sec1.id],
      expectedIds: [sec1.id, sec2.id],
    });
    await head().home.reorderSections({ ids: [sec1.id, sec2.id] });

    // 7. home.reorderPages
    await expect(
      queueProposal(adminSession(), "home.reorderPages", {
        ids: [page2.id, page1.id],
        expectedIds: [page2.id, page1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.reorderPages({
        ids: [page2.id, page1.id],
        expectedIds: [page2.id, page1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.reorderPages({
      ids: [page2.id, page1.id],
      expectedIds: [page1.id, page2.id],
    });
    await head().home.reorderPages({ ids: [page1.id, page2.id] });

    // 8. home.updateNews
    await expect(
      queueProposal(adminSession(), "home.updateNews", {
        id: news.id,
        pinned: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.updateNews({
        id: news.id,
        pinned: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const newsReq = await queueProposal(adminSession(), "home.updateNews", {
      id: news.id,
      pinned: true,
      expectedUpdatedAt: news.updatedAt,
    });
    await head().approval.decide({ id: newsReq.id, approve: true, note: "ok" });
    expect((await db.newsPost.findUniqueOrThrow({ where: { id: news.id } })).pinned).toBe(true);
    await head().home.updateNews({ id: news.id, pinned: false });

    // 9. home.updateSection
    const freshSec1 = await db.landingSection.findUniqueOrThrow({ where: { id: sec1.id } });
    await expect(
      queueProposal(adminSession(), "home.updateSection", {
        id: sec1.id,
        published: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.updateSection({
        id: sec1.id,
        published: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.updateSection({
      id: sec1.id,
      published: true,
      expectedUpdatedAt: freshSec1.updatedAt,
    });
    await head().home.updateSection({ id: sec1.id, published: false });

    // 10. home.updatePage
    const freshPage1 = await db.customPage.findUniqueOrThrow({ where: { id: page1.id } });
    await expect(
      queueProposal(adminSession(), "home.updatePage", {
        id: page1.id,
        published: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.updatePage({
        id: page1.id,
        published: true,
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.updatePage({
      id: page1.id,
      published: true,
      expectedUpdatedAt: freshPage1.updatedAt,
    });
    await head().home.updatePage({ id: page1.id, published: false });

    // 11. home.setAboutMode
    await expect(
      queueProposal(adminSession(), "home.setAboutMode", {
        useCustom: true,
        expectedUseCustom: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.setAboutMode({ useCustom: true, expectedUseCustom: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.setAboutMode({
      useCustom: true,
      expectedUseCustom: false,
    });
    await head().home.setAboutMode({ useCustom: false });

    // 12. home.setLayout (null on first create, Date on subsequent update)
    await expect(
      queueProposal(adminSession(), "home.setLayout", {
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().home.setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.setLayout({
      owner: "landing",
      blocks: [],
      expectedUpdatedAt: null,
    });
    const layout = await db.pageLayout.findUniqueOrThrow({
      where: { ownerKey: "landing" },
    });
    await expect(
      head().home.setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().home.setLayout({
      owner: "landing",
      blocks: [],
      expectedUpdatedAt: layout.updatedAt,
    });
    await head().home.setLayout({ owner: "landing", blocks: [] });
  });

  it("enforces i18n CAS tokens (setLanguageEnabled, reorderLanguages)", async () => {
    // 13. i18n.setLanguageEnabled
    await expect(
      queueProposal(adminSession(), "i18n.setLanguageEnabled", {
        code: "zh",
        enabled: false,
        expectedEnabled: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().i18n.setLanguageEnabled({
        code: "zh",
        enabled: false,
        expectedEnabled: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const langReq = await queueProposal(
      adminSession(),
      "i18n.setLanguageEnabled",
      {
        code: "zh",
        enabled: false,
        expectedEnabled: true,
      },
    );
    await head().approval.decide({ id: langReq.id, approve: true, note: "ok" });
    expect(
      (await db.language.findUniqueOrThrow({ where: { code: "zh" } })).enabled,
    ).toBe(false);
    await head().i18n.setLanguageEnabled({ code: "zh", enabled: true });

    // 14. i18n.reorderLanguages
    const stored = await db.language.findMany({
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    });
    const currentCodes = mergeLanguages(stored, { includeDisabled: true }).map(
      (row) => row.code,
    );
    const reversed = [...currentCodes].reverse();
    await expect(
      queueProposal(adminSession(), "i18n.reorderLanguages", {
        codes: reversed,
        expectedCodes: reversed,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().i18n.reorderLanguages({
        codes: reversed,
        expectedCodes: reversed,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().i18n.reorderLanguages({
      codes: reversed,
      expectedCodes: currentCodes,
    });
    await head().i18n.reorderLanguages({ codes: currentCodes });
  });

  it("enforces Program / Policy / Rooms / Slots / Announcements CAS tokens across all 8 operations", async () => {
    const ann = await db.announcement.create({
      data: {
        id: "ann-1",
        title: "Notice",
        body: "Details",
        pinned: false,
        active: true,
      },
    });
    const slot = await db.timeSlot.create({
      data: {
        id: "slot-1",
        label: "Mon 3pm",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    });
    const room1 = await db.room.create({
      data: { id: "room-1", name: "Room 101", patrolOrder: 0 },
    });
    const room2 = await db.room.create({
      data: { id: "room-2", name: "Room 102", patrolOrder: 1 },
    });
    const block = await db.roomUnavailability.create({
      data: {
        id: "blk-1",
        roomId: room1.id,
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
        reason: "Assembly",
      },
    });

    // 15. program.setFeaturePending
    await expect(
      queueProposal(adminSession(), "program.setFeaturePending", {
        key: "CREW",
        enabled: false,
        expectedRevision: 9,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().program.setFeaturePending({
        key: "CREW",
        enabled: false,
        expectedRevision: 9,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const featReq = await queueProposal(
      adminSession(),
      "program.setFeaturePending",
      {
        key: "CREW",
        enabled: false,
        expectedRevision: 0,
      },
    );
    await head().approval.decide({ id: featReq.id, approve: true, note: "ok" });
    expect(
      (await db.programFeature.findUniqueOrThrow({ where: { key: "CREW" } }))
        .revision,
    ).toBe(1);
    await head().program.setFeaturePending({ key: "CREW", enabled: true });

    // 16. admin.updateAnnouncement
    await expect(
      queueProposal(adminSession(), "admin.updateAnnouncement", {
        id: ann.id,
        title: "Edited",
        expectedAnnouncement: {
          title: "Stale",
          body: "Details",
          pinned: false,
          active: true,
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateAnnouncement({
        id: ann.id,
        title: "Edited",
        expectedAnnouncement: {
          title: "Stale",
          body: "Details",
          pinned: false,
          active: true,
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.updateAnnouncement({
      id: ann.id,
      title: "Edited",
      expectedAnnouncement: {
        title: "Notice",
        body: "Details",
        pinned: false,
        active: true,
      },
    });
    await head().admin.updateAnnouncement({ id: ann.id, pinned: true });

    // 17. admin.updateTimeSlot
    await expect(
      queueProposal(adminSession(), "admin.updateTimeSlot", {
        id: slot.id,
        label: "Tue 3pm",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        active: true,
        expectedSlot: {
          label: "Wrong",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          active: true,
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateTimeSlot({
        id: slot.id,
        label: "Tue 3pm",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        active: true,
        expectedSlot: {
          label: "Wrong",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          active: true,
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.updateTimeSlot({
      id: slot.id,
      label: "Tue 3pm",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
      active: true,
      expectedSlot: {
        label: "Mon 3pm",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    });
    await head().admin.updateTimeSlot({
      id: slot.id,
      label: "Wed 3pm",
      dayOfWeek: 3,
      startMin: 900,
      endMin: 960,
      active: true,
    });

    // 18. admin.setPatrolOrder
    await expect(
      queueProposal(adminSession(), "admin.setPatrolOrder", {
        roomIds: [room2.id, room1.id],
        expectedRoomIds: [room2.id, room1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setPatrolOrder({
        roomIds: [room2.id, room1.id],
        expectedRoomIds: [room2.id, room1.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.setPatrolOrder({
      roomIds: [room2.id, room1.id],
      expectedRoomIds: [room1.id, room2.id],
    });
    await head().admin.setPatrolOrder({ roomIds: [room1.id, room2.id] });

    // 19. admin.updateRoom
    await expect(
      queueProposal(adminSession(), "admin.updateRoom", {
        id: room1.id,
        name: "Room 201",
        expectedName: "Wrong Name",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateRoom({
        id: room1.id,
        name: "Room 201",
        expectedName: "Wrong Name",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.updateRoom({
      id: room1.id,
      name: "Room 201",
      expectedName: "Room 101",
    });
    await head().admin.updateRoom({ id: room1.id, name: "Room 101" });

    // 20. admin.updateRoomUnavailability
    await expect(
      queueProposal(adminSession(), "admin.updateRoomUnavailability", {
        id: block.id,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        reason: "Meeting",
        expectedBlock: {
          dayOfWeek: 1,
          startMin: 600,
          endMin: 660,
          reason: "Stale",
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.updateRoomUnavailability({
        id: block.id,
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        reason: "Meeting",
        expectedBlock: {
          dayOfWeek: 1,
          startMin: 600,
          endMin: 660,
          reason: "Stale",
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 2,
      startMin: 600,
      endMin: 660,
      reason: "Meeting",
      expectedBlock: {
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
        reason: "Assembly",
      },
    });
    await head().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 3,
      startMin: 600,
      endMin: 660,
      reason: "Club",
    });

    // 21 & 22. admin.upsertPolicy & admin.deletePolicyLocale
    await expect(
      queueProposal(adminSession(), "admin.upsertPolicy", {
        slug: "tutee-policy",
        locale: "zh",
        title: "政策",
        body: "正文",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "zh",
        title: "政策",
        body: "正文",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const createdPolicy = await head().admin.upsertPolicy({
      slug: "tutee-policy",
      locale: "zh",
      title: "政策",
      body: "正文",
      expectedUpdatedAt: null,
    });
    const updatedPolicy = await head().admin.upsertPolicy({
      slug: "tutee-policy",
      locale: "zh",
      title: "政策2",
      body: "正文2",
      expectedUpdatedAt: createdPolicy.updatedAt,
    });
    await expect(
      queueProposal(adminSession(), "admin.deletePolicyLocale", {
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.deletePolicyLocale({
      slug: "tutee-policy",
      locale: "zh",
      expectedUpdatedAt: updatedPolicy.updatedAt,
    });
    // Stale delete against an already-deleted row rejects with CONFLICT
    await expect(
      head().admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: updatedPolicy.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // Omitted token succeeds
    await head().admin.deletePolicyLocale({
      slug: "tutee-policy",
      locale: "zh",
    });
  });

  it("enforces Accounts / Rosters CAS tokens across all 7 operations", async () => {
    // 23. admin.setCrewStatus (expectedProfileVersion + expectedStatus)
    await expect(
      queueProposal(adminSession(), "admin.setCrewStatus", {
        userId: "cas-target",
        status: "INACTIVE",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setCrewStatus({
        userId: "cas-target",
        status: "INACTIVE",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      queueProposal(adminSession(), "admin.setCrewStatus", {
        userId: "cas-target",
        status: "INACTIVE",
        expectedProfileVersion: 2,
        expectedStatus: "OPTED_OUT",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setCrewStatus({
        userId: "cas-target",
        status: "INACTIVE",
        expectedProfileVersion: 2,
        expectedStatus: "OPTED_OUT",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.setCrewStatus({
      userId: "cas-target",
      status: "INACTIVE",
      expectedProfileVersion: 2,
      expectedStatus: "ACTIVE",
    });
    await head().admin.setCrewStatus({
      userId: "cas-target",
      status: "ACTIVE",
    });

    // 24 & 25. admin.suspendUser & admin.reinstateUser
    await expect(
      queueProposal(adminSession(), "admin.suspendUser", {
        userId: "cas-viewer",
        reason: "Review",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.suspendUser({
        userId: "cas-viewer",
        reason: "Review",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.suspendUser({
      userId: "cas-viewer",
      reason: "Review",
      expectedProfileVersion: 3,
    });
    const suspendedViewer = await db.user.findUniqueOrThrow({
      where: { id: "cas-viewer" },
      select: { profileVersion: true, suspendedAt: true },
    });
    expect(suspendedViewer.suspendedAt).not.toBeNull();
    await expect(
      queueProposal(adminSession(), "admin.reinstateUser", {
        userId: "cas-viewer",
        reason: "Cleared",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.reinstateUser({
        userId: "cas-viewer",
        reason: "Cleared",
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.reinstateUser({
      userId: "cas-viewer",
      reason: "Cleared",
      expectedProfileVersion: suspendedViewer.profileVersion,
    });
    await head().admin.suspendUser({ userId: "cas-viewer" });
    await head().admin.reinstateUser({ userId: "cas-viewer" });

    // 26. admin.setUserCanTutor
    const targetBeforeTutor = await db.user.findUniqueOrThrow({
      where: { id: "cas-target" },
      select: { profileVersion: true },
    });
    await expect(
      queueProposal(adminSession(), "admin.setUserCanTutor", {
        userId: "cas-target",
        canTutor: true,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setUserCanTutor({
        userId: "cas-target",
        canTutor: true,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.setUserCanTutor({
      userId: "cas-target",
      canTutor: true,
      expectedProfileVersion: targetBeforeTutor.profileVersion,
    });
    await head().admin.setUserCanTutor({
      userId: "cas-target",
      canTutor: false,
    });

    // 27. admin.setUserCanTranslate
    const targetBeforeTranslate = await db.user.findUniqueOrThrow({
      where: { id: "cas-target" },
      select: { profileVersion: true },
    });
    await expect(
      queueProposal(adminSession(), "admin.setUserCanTranslate", {
        userId: "cas-target",
        canTranslate: true,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setUserCanTranslate({
        userId: "cas-target",
        canTranslate: true,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await head().admin.setUserCanTranslate({
      userId: "cas-target",
      canTranslate: true,
      expectedProfileVersion: targetBeforeTranslate.profileVersion,
    });
    await head().admin.setUserCanTranslate({
      userId: "cas-target",
      canTranslate: false,
    });

    // 28. admin.setMemberships
    const targetBeforeMemberships = await db.user.findUniqueOrThrow({
      where: { id: "cas-target" },
      select: { profileVersion: true },
    });
    const nextMembership = {
      rank: "NONE" as const,
      viewer: false,
      tutor: false,
      tutee: true,
      translator: true,
      crew: true,
    };
    await expect(
      queueProposal(adminSession(), "admin.setMemberships", {
        userId: "cas-target",
        membership: nextMembership,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.setMemberships({
        userId: "cas-target",
        membership: nextMembership,
        confirmPassword: HEAD_PASSWORD,
        expectedProfileVersion: 99,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const membershipReq = await queueProposal(
      adminSession(),
      "admin.setMemberships",
      {
        userId: "cas-target",
        membership: nextMembership,
        expectedProfileVersion: targetBeforeMemberships.profileVersion,
      },
    );
    await head().approval.decide({
      id: membershipReq.id,
      approve: true,
      note: "ok",
      confirmPassword: HEAD_PASSWORD,
    });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: "cas-target" } }))
        .canTranslate,
    ).toBe(true);
    await head().admin.setMemberships({
      userId: "cas-target",
      membership: { ...nextMembership, translator: false },
      confirmPassword: HEAD_PASSWORD,
    });

    // 29. admin.assignTuteeToTutor
    const math = await db.subject.create({
      data: { id: "sub-math", name: "Math", baseName: "Math", active: true },
    });
    const tutor = await db.tutor.create({
      data: {
        id: "tutor-1",
        englishName: "Qualified Tutor",
        username: "qualifiedtutor",
        email: "qtutor@example.test",
        status: "ACTIVE",
      },
    });
    await db.tutorQualification.create({
      data: {
        tutorId: tutor.id,
        subjectId: math.id,
        approvedById: "cas-head",
        status: "APPROVED",
        grants: {
          create: { subjectId: math.id },
        },
      },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "tutee-1",
        englishName: "Waiting Student",
        status: "PENDING",
        intakeTermId: "cas-term",
        firstChoiceId: math.id,
      },
    });
    await expect(
      queueProposal(adminSession(), "admin.assignTuteeToTutor", {
        tuteeId: tutee.id,
        tutorId: tutor.id,
        termId: "cas-term",
        subject: "Math",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      head().admin.assignTuteeToTutor({
        tuteeId: tutee.id,
        tutorId: tutor.id,
        termId: "cas-term",
        subject: "Math",
        expectedUpdatedAt: STALE_DATE,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const assignReq = await queueProposal(
      adminSession(),
      "admin.assignTuteeToTutor",
      {
        tuteeId: tutee.id,
        tutorId: tutor.id,
        termId: "cas-term",
        subject: "Math",
        expectedUpdatedAt: tutee.updatedAt,
      },
    );
    await head().approval.decide({
      id: assignReq.id,
      approve: true,
      note: "ok",
    });
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).status,
    ).toBe("ACTIVE");
    // Omitted expectedUpdatedAt succeeds directly
    await head().admin.assignTuteeToTutor({
      tuteeId: tutee.id,
      tutorId: tutor.id,
      termId: "cas-term",
      subject: "Math",
    });
  });
});
