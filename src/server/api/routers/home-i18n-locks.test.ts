import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { db } from "~/server/db";
import { pageOwnerKey } from "~/server/home/pages";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const adminSession = makeSession(
  "cms-lock-admin",
  "ADMIN",
  "CMS Lock Admin",
  "cms-lock-admin@example.test",
);
const admin2Session = makeSession(
  "cms-lock-admin-2",
  "ADMIN",
  "CMS Lock Admin 2",
  "cms-lock-admin-2@example.test",
);
const headSession = makeSession(
  "cms-lock-head",
  "HEAD",
  "CMS Lock Head",
  "cms-lock-head@example.test",
);
const translatorSession = makeSession(
  "cms-lock-translator",
  "TUTOR",
  "CMS Lock Translator",
  "cms-lock-translator@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

const SAMPLE_PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function seedImage(id: string) {
  return db.homeImage.create({
    data: {
      id,
      mimeType: "image/png",
      data: SAMPLE_PNG,
      byteSize: SAMPLE_PNG.byteLength,
      alt: "Fixture image",
      createdByName: adminSession.user.name,
    },
  });
}

/**
 * Wait deterministically for PostgreSQL to report at least `minWaiters`
 * blocked advisory-lock requests in `pg_locks`.
 */
async function waitForAdvisoryLockWaiters(
  minWaiters = 1,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count
      FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory'
        AND NOT l.granted
        AND a.datname = current_database()`;
    if (Number(rows[0]?.count ?? 0) >= minWaiters) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return false;
}

/**
 * Holds `identity:username-namespace` while `runMutation()` starts and blocks
 * on the advisory lock, then runs `mutateBeforeRelease(tx)` inside the holding
 * transaction before committing so the waiting mutation must re-check live state.
 */
async function runWhileNamespaceLocked<T>(
  mutateBeforeRelease: (
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
  ) => Promise<void>,
  runMutation: () => Promise<T>,
) {
  let announce!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const holder = db
    .$transaction(
      async (tx) => {
        await lockUsernameNamespace(tx);
        announce();
        await gate;
        await mutateBeforeRelease(tx);
      },
      { timeout: 10_000 },
    )
    .then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => {
        announce();
        return { status: "rejected" as const, reason };
      },
    );

  await ready;

  const waiter = runMutation().then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );

  let observedWait = false;
  try {
    observedWait = await waitForAdvisoryLockWaiters(1);
  } finally {
    release();
  }

  // Always settle both transactions before asserting so no waiter leaks into a subsequent test.
  const [holderResult, waiterResult] = await Promise.all([holder, waiter]);
  expect(holderResult).toMatchObject({ status: "fulfilled" });
  expect(observedWait).toBe(true);
  return waiterResult;
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: adminSession.user.id,
        name: adminSession.user.name,
        email: adminSession.user.email!,
        role: "ADMIN",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: admin2Session.user.id,
        name: admin2Session.user.name,
        email: admin2Session.user.email!,
        role: "ADMIN",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: headSession.user.id,
        name: headSession.user.name,
        email: headSession.user.email!,
        role: "HEAD",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: translatorSession.user.id,
        name: translatorSession.user.name,
        email: translatorSession.user.email!,
        role: "TUTOR",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("home.setLayout validation & concurrency (#1381)", () => {
  it("rejects nonexistent page:<id> owners with NOT_FOUND without creating orphaned PageLayout rows", async () => {
    const admin = callerFor(adminSession);
    const missingOwner = "page:missingpage001";

    await expect(
      admin.home.setLayout({
        owner: missingOwner,
        blocks: [{ id: "rt-1", type: "RICH_TEXT", text: { en: "Orphan" } }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      admin.home.setLayout({
        owner: missingOwner,
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: missingOwner } }),
    ).toBeNull();
  });

  it("rejects missing HomeImage references across IMAGE blocks, nested COLUMNS, RICH_TEXT, captions, and BUTTONS while allowing empty placeholders and valid images", async () => {
    const admin = callerFor(adminSession);
    await seedImage("img-valid-1");
    await seedImage("img-valid-2");

    // Empty placeholder IMAGE block (imageId: "") and existing image IDs succeed.
    await expect(
      admin.home.setLayout({
        owner: "landing",
        blocks: [
          { id: "ph", type: "IMAGE", imageId: "" },
          {
            id: "real",
            type: "IMAGE",
            imageId: "img-valid-1",
            caption: { en: "Linked /api/images/img-valid-2?v=1" },
          },
          {
            id: "cols",
            type: "COLUMNS",
            columns: [[{ id: "c-img", type: "IMAGE", imageId: "img-valid-2" }]],
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    const invalidBlockCases = [
      [
        {
          id: "bad-top",
          type: "IMAGE" as const,
          imageId: "img-missing-top",
        },
      ],
      [
        {
          id: "bad-col",
          type: "COLUMNS" as const,
          columns: [
            [
              {
                id: "nested-missing",
                type: "IMAGE" as const,
                imageId: "img-missing-nested",
              },
            ],
          ],
        },
      ],
      [
        {
          id: "bad-md",
          type: "RICH_TEXT" as const,
          text: { en: "![broken](/api/images/img-missing-md)" },
        },
      ],
      [
        {
          id: "bad-cap",
          type: "IMAGE" as const,
          imageId: "img-valid-1",
          caption: { en: "See /api/images/img-missing-cap" },
        },
      ],
      [
        {
          id: "bad-btn",
          type: "BUTTONS" as const,
          buttons: [
            {
              label: { en: "Download" },
              href: "/api/images/img-missing-btn",
              style: "primary" as const,
            },
          ],
        },
      ],
    ];

    for (const blocks of invalidBlockCases) {
      await expect(
        admin.home.setLayout({ owner: "landing", blocks }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("rejects deleted or unknown custom locales in PageLayout blocks while allowing built-in and active custom locales", async () => {
    const admin = callerFor(adminSession);
    await admin.i18n.addLanguage({ code: "zz", label: "Test ZZ" });

    await expect(
      admin.home.setLayout({
        owner: "landing",
        blocks: [
          {
            id: "rt-zz",
            type: "RICH_TEXT",
            text: { en: "Hello", zz: "Halo" },
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    await admin.i18n.deleteLanguage({ code: "zz" });

    for (const blocks of [
      [{ id: "rt-1", type: "RICH_TEXT" as const, text: { en: "Hi", zz: "Halo" } }],
      [
        {
          id: "img-1",
          type: "IMAGE" as const,
          imageId: "",
          caption: { en: "Cap", zz: "Cap ZZ" },
        },
      ],
      [
        {
          id: "btn-1",
          type: "BUTTONS" as const,
          buttons: [
            {
              label: { en: "Go", zz: "Go ZZ" },
              href: "/about",
              style: "primary" as const,
            },
          ],
        },
      ],
      [
        {
          id: "cols-1",
          type: "COLUMNS" as const,
          columns: [
            [
              {
                id: "col-rt",
                type: "RICH_TEXT" as const,
                text: { en: "Col", zz: "Col ZZ" },
              },
            ],
          ],
        },
      ],
    ]) {
      await expect(
        admin.home.setLayout({ owner: "landing", blocks }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message:
          "This language is no longer available. Reload and choose an existing language.",
      });
    }
  });

  it("serializes home.setLayout against concurrent home.deleteImage in both orderings", async () => {
    const admin = callerFor(adminSession);

    // Ordering A: deleteImage commits while setLayout waits -> setLayout rejects with BAD_REQUEST.
    await seedImage("img-race-a");
    const afterDelete = await runWhileNamespaceLocked(
      async (tx) => {
        await lockEntity(tx, "translation:destinations");
        await lockEntity(tx, "home:images");
        await tx.homeImage.delete({ where: { id: "img-race-a" } });
      },
      () =>
        admin.home.setLayout({
          owner: "landing",
          blocks: [{ id: "b-a", type: "IMAGE", imageId: "img-race-a" }],
        }),
    );
    expect(afterDelete).toMatchObject({
      status: "rejected",
      reason: { code: "BAD_REQUEST" },
    });
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: "landing" } }),
    ).toBeNull();

    // Ordering B: setLayout commits reference while deleteImage waits -> deleteImage rejects with CONFLICT.
    await seedImage("img-race-b");
    const afterSetLayout = await runWhileNamespaceLocked(
      async (tx) => {
        await lockEntity(tx, "translation:destinations");
        await lockEntity(tx, "home:images");
        await lockEntity(tx, "home:layout:landing");
        await tx.pageLayout.upsert({
          where: { ownerKey: "landing" },
          update: {
            blocks: [{ id: "b-b", type: "IMAGE", imageId: "img-race-b" }],
          },
          create: {
            ownerKey: "landing",
            blocks: [{ id: "b-b", type: "IMAGE", imageId: "img-race-b" }],
          },
        });
      },
      () => admin.home.deleteImage({ id: "img-race-b" }),
    );
    expect(afterSetLayout).toMatchObject({
      status: "rejected",
      reason: { code: "CONFLICT" },
    });
    expect(
      await db.homeImage.findUnique({ where: { id: "img-race-b" } }),
    ).not.toBeNull();
  });

  it("serializes home.setLayout against concurrent home.deletePage so no orphaned PageLayout can be written", async () => {
    const admin = callerFor(adminSession);
    const page = await admin.home.createPage({ title: "Ephemeral Guide" });
    const owner = pageOwnerKey(page.id);

    const outcome = await runWhileNamespaceLocked(
      async (tx) => {
        await lockEntity(tx, "translation:destinations");
        await lockEntity(tx, "home:page-slugs");
        await lockEntity(tx, `home:layout:${owner}`);
        await tx.pageLayout.deleteMany({ where: { ownerKey: owner } });
        await tx.customPage.delete({ where: { id: page.id } });
      },
      () =>
        admin.home.setLayout({
          owner,
          blocks: [{ id: "rt-orphan", type: "RICH_TEXT", text: { en: "Hi" } }],
          expectedUpdatedAt: null,
        }),
    );

    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { code: "NOT_FOUND" },
    });
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: owner } }),
    ).toBeNull();
  });

  it("serializes home.setLayout against concurrent i18n.deleteLanguage in both orderings without leaving zombie locales", async () => {
    const admin = callerFor(adminSession);

    // Ordering A: deleteLanguage commits while setLayout waits -> setLayout rejects with BAD_REQUEST.
    await admin.i18n.addLanguage({ code: "zz", label: "Test ZZ" });
    const afterDeleteLang = await runWhileNamespaceLocked(
      async (tx) => {
        await lockEntity(tx, "translation:destinations");
        await lockEntity(tx, "i18n:languages");
        await tx.language.deleteMany({ where: { code: "zz" } });
      },
      () =>
        admin.home.setLayout({
          owner: "landing",
          blocks: [
            { id: "rt-1", type: "RICH_TEXT", text: { en: "Hi", zz: "Halo" } },
          ],
        }),
    );
    expect(afterDeleteLang).toMatchObject({
      status: "rejected",
      reason: { code: "BAD_REQUEST" },
    });
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: "landing" } }),
    ).toBeNull();

    // Ordering B: setLayout commits zz block while deleteLanguage waits -> deleteLanguage strips zz.
    await admin.i18n.addLanguage({ code: "zz", label: "Test ZZ" });
    const deleteResult = await runWhileNamespaceLocked(
      async (tx) => {
        await lockEntity(tx, "translation:destinations");
        await lockEntity(tx, "home:images");
        await lockEntity(tx, "home:layout:landing");
        await tx.pageLayout.upsert({
          where: { ownerKey: "landing" },
          update: {
            blocks: [
              { id: "rt-1", type: "RICH_TEXT", text: { en: "Hi", zz: "Halo" } },
            ],
          },
          create: {
            ownerKey: "landing",
            blocks: [
              { id: "rt-1", type: "RICH_TEXT", text: { en: "Hi", zz: "Halo" } },
            ],
          },
        });
      },
      () => admin.i18n.deleteLanguage({ code: "zz" }),
    );
    expect(deleteResult).toMatchObject({
      status: "fulfilled",
      value: { ok: true },
    });
    expect(await db.language.findUnique({ where: { code: "zz" } })).toBeNull();
    expect(
      (await db.pageLayout.findUniqueOrThrow({ where: { ownerKey: "landing" } }))
        .blocks,
    ).toEqual([{ id: "rt-1", type: "RICH_TEXT", text: { en: "Hi" } }]);
  });

  it("handles true head-to-head races (setLayout vs deleteImage, deletePage, and deleteLanguage) without deadlocks or broken invariants", async () => {
    const admin = callerFor(adminSession);
    const head = callerFor(headSession);

    async function raceBoth<A, B>(runA: () => Promise<A>, runB: () => Promise<B>) {
      let announce!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        announce = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const barrier = db.$transaction(
        async (tx) => {
          await lockUsernameNamespace(tx);
          announce();
          await gate;
        },
        { timeout: 10_000 },
      );
      await ready;
      const a = runA().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      const b = runB().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      let bothBlocked = false;
      try {
        bothBlocked = await waitForAdvisoryLockWaiters(2);
      } finally {
        release();
      }
      await barrier;
      expect(bothBlocked).toBe(true);
      return Promise.all([a, b]);
    }

    // 1. setLayout vs deleteImage
    await seedImage("img-head2head");
    const [layoutImgRes, delImgRes] = await raceBoth(
      () =>
        admin.home.setLayout({
          owner: "landing",
          blocks: [{ id: "img-h2h", type: "IMAGE", imageId: "img-head2head" }],
        }),
      () => head.home.deleteImage({ id: "img-head2head" }),
    );
    const imgRow = await db.homeImage.findUnique({
      where: { id: "img-head2head" },
    });
    const layoutRow = await db.pageLayout.findUnique({
      where: { ownerKey: "landing" },
    });
    if (layoutImgRes.status === "fulfilled") {
      expect(delImgRes).toMatchObject({
        status: "rejected",
        reason: { code: "CONFLICT" },
      });
      expect(imgRow).not.toBeNull();
      expect(layoutRow).not.toBeNull();
    } else {
      expect(layoutImgRes).toMatchObject({
        status: "rejected",
        reason: { code: "BAD_REQUEST" },
      });
      expect(delImgRes).toMatchObject({
        status: "fulfilled",
        value: { ok: true },
      });
      expect(imgRow).toBeNull();
      expect(layoutRow).toBeNull();
    }

    // 2. setLayout vs deletePage
    const page = await head.home.createPage({ title: "Race Page" });
    const owner = pageOwnerKey(page.id);
    const [layoutPageRes, delPageRes] = await raceBoth(
      () =>
        admin.home.setLayout({
          owner,
          blocks: [{ id: "rt-p", type: "RICH_TEXT", text: { en: "Race" } }],
        }),
      () => head.home.deletePage({ id: page.id }),
    );
    expect(delPageRes).toMatchObject({
      status: "fulfilled",
      value: { ok: true },
    });
    if (layoutPageRes.status === "rejected") {
      expect(layoutPageRes.reason).toMatchObject({ code: "NOT_FOUND" });
    }
    expect(
      await db.customPage.findUnique({ where: { id: page.id } }),
    ).toBeNull();
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: owner } }),
    ).toBeNull();

    // 3. setLayout vs deleteLanguage
    await db.pageLayout.deleteMany({ where: { ownerKey: "landing" } });
    await head.i18n.addLanguage({ code: "zz", label: "Race ZZ" });
    const [layoutLangRes, delLangRes] = await raceBoth(
      () =>
        admin.home.setLayout({
          owner: "landing",
          blocks: [
            { id: "rt-l", type: "RICH_TEXT", text: { en: "Race", zz: "ZZ" } },
          ],
        }),
      () => head.i18n.deleteLanguage({ code: "zz" }),
    );
    expect(delLangRes).toMatchObject({
      status: "fulfilled",
      value: { ok: true },
    });
    if (layoutLangRes.status === "rejected") {
      expect(layoutLangRes.reason).toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(await db.language.findUnique({ where: { code: "zz" } })).toBeNull();
    const afterLangLayout = await db.pageLayout.findUnique({
      where: { ownerKey: "landing" },
    });
    if (afterLangLayout) {
      expect(afterLangLayout.blocks).toEqual([
        { id: "rt-l", type: "RICH_TEXT", text: { en: "Race" } },
      ]);
    }
  });

  it("preserves Serializable approval.decide replay for home.setLayout and home.reorderSections", async () => {
    const coordinatorId = "cms-lock-coordinator";
    await db.user.create({
      data: {
        id: coordinatorId,
        name: "CMS Coordinator",
        email: "cms-lock-coordinator@example.test",
        role: "COORDINATOR",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
    });
    const coordinator = callerFor(
      makeSession(
        coordinatorId,
        "COORDINATOR",
        "CMS Coordinator",
        "cms-lock-coordinator@example.test",
      ),
    );
    const head = callerFor(headSession);
    const page = await head.home.createPage({ title: "Queued Page" });
    const s1 = await head.home.createSection({ title: "Sec 1", body: "B1" });
    const s2 = await head.home.createSection({ title: "Sec 2", body: "B2" });

    await expect(
      coordinator.home.setLayout({
        owner: pageOwnerKey(page.id),
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const layoutReq = await db.approvalRequest.findFirstOrThrow({
      where: { requesterId: coordinatorId, operation: "home.setLayout" },
    });
    await expect(
      head.approval.decide({
        id: layoutReq.id,
        approve: true,
        note: "Approve queued layout",
      }),
    ).resolves.toMatchObject({ state: "APPROVED" });

    expect(
      (
        await db.pageLayout.findUniqueOrThrow({
          where: { ownerKey: pageOwnerKey(page.id) },
        })
      ).blocks,
    ).toEqual([]);

    await expect(
      coordinator.home.reorderSections({
        ids: [s2.id, s1.id],
        expectedIds: [s1.id, s2.id],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const reorderReq = await db.approvalRequest.findFirstOrThrow({
      where: { requesterId: coordinatorId, operation: "home.reorderSections" },
    });
    await expect(
      head.approval.decide({
        id: reorderReq.id,
        approve: true,
        note: "Approve queued section reorder",
      }),
    ).resolves.toMatchObject({ state: "APPROVED" });

    const sections = await db.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    expect(sections.map((s) => s.id)).toEqual([s2.id, s1.id]);
  });
});

describe("post-lock live actor verification across all home.ts & i18n.ts mutations (#1382)", () => {
  type RevocationState = "demoted" | "suspended" | "merged" | "recoveryVoided";

  async function applyRevocation(
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
    userId: string,
    state: RevocationState,
  ) {
    await tx.user.update({
      where: { id: userId },
      data:
        state === "demoted"
          ? { role: "COORDINATOR" }
          : state === "suspended"
            ? { suspendedAt: new Date() }
            : state === "merged"
              ? { mergedIntoId: headSession.user.id }
              : { recoveryVoidedAt: new Date() },
    });
  }

  it.each(["demoted", "suspended", "merged", "recoveryVoided"] as const)(
    "rejects home.setLayout and home.reorderSections when actor becomes %s while waiting on locks",
    async (state) => {
      const head = callerFor(headSession);
      const admin = callerFor(adminSession);
      const admin2 = callerFor(admin2Session);
      const s1 = await head.home.createSection({ title: "S1", body: "B1" });
      const s2 = await head.home.createSection({ title: "S2", body: "B2" });

      const setLayoutOutcome = await runWhileNamespaceLocked(
        (tx) => applyRevocation(tx, adminSession.user.id, state),
        () =>
          admin.home.setLayout({
            owner: "landing",
            blocks: [{ id: "h", type: "HERO" }],
          }),
      );
      expect(setLayoutOutcome).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        await db.pageLayout.findUnique({ where: { ownerKey: "landing" } }),
      ).toBeNull();

      const reorderOutcome = await runWhileNamespaceLocked(
        (tx) => applyRevocation(tx, admin2Session.user.id, state),
        () => admin2.home.reorderSections({ ids: [s2.id, s1.id] }),
      );
      expect(reorderOutcome).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      const sections = await db.landingSection.findMany({
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });
      expect(sections.map((s) => s.id)).toEqual([s1.id, s2.id]);
    },
  );

  it("rejects ALL remaining home.ts adminProcedure mutations when actor is concurrently demoted under lock", async () => {
    const admin = callerFor(adminSession);
    const head = callerFor(headSession);

    // Seed baseline records using Head so Admin mutations all have valid targets.
    const post = await head.home.createNews({ title: "News", body: "Body" });
    await db.newsTranslation.create({
      data: { postId: post.id, locale: "zh", title: "新闻", body: "正文" },
    });
    const image = await seedImage("img-actor-check");
    const section = await head.home.createSection({
      title: "Section",
      body: "Body",
    });
    await db.landingSectionTranslation.create({
      data: {
        sectionId: section.id,
        locale: "zh",
        title: "板块",
        body: "正文",
      },
    });
    const page1 = await head.home.createPage({ title: "Page One" });
    const page2 = await head.home.createPage({ title: "Page Two" });

    const cases: Array<{ name: string; run: () => Promise<unknown> }> = [
      {
        name: "createNews",
        run: () => admin.home.createNews({ title: "Blocked", body: "No" }),
      },
      {
        name: "updateNews",
        run: () => admin.home.updateNews({ id: post.id, pinned: true }),
      },
      {
        name: "removeNewsTranslation",
        run: () =>
          admin.home.removeNewsTranslation({ postId: post.id, locale: "zh" }),
      },
      {
        name: "deleteNews",
        run: () => admin.home.deleteNews({ id: post.id }),
      },
      {
        name: "setImageAlt",
        run: () => admin.home.setImageAlt({ id: image.id, alt: "Blocked" }),
      },
      {
        name: "deleteImage",
        run: () => admin.home.deleteImage({ id: image.id }),
      },
      {
        name: "createSection",
        run: () => admin.home.createSection({ title: "Blocked", body: "No" }),
      },
      {
        name: "updateSection",
        run: () => admin.home.updateSection({ id: section.id, published: true }),
      },
      {
        name: "removeSectionTranslation",
        run: () =>
          admin.home.removeSectionTranslation({
            sectionId: section.id,
            locale: "zh",
          }),
      },
      {
        name: "deleteSection",
        run: () => admin.home.deleteSection({ id: section.id }),
      },
      {
        name: "createPage",
        run: () => admin.home.createPage({ title: "Blocked Page" }),
      },
      {
        name: "updatePage",
        run: () => admin.home.updatePage({ id: page1.id, published: true }),
      },
      {
        name: "reorderPages",
        run: () => admin.home.reorderPages({ ids: [page2.id, page1.id] }),
      },
      {
        name: "setAboutMode",
        run: () => admin.home.setAboutMode({ useCustom: true }),
      },
      {
        name: "deletePage",
        run: () => admin.home.deletePage({ id: page1.id }),
      },
    ];

    for (const c of cases) {
      await db.user.update({
        where: { id: adminSession.user.id },
        data: { role: "ADMIN", suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null },
      });
      const outcome = await runWhileNamespaceLocked(
        (tx) => applyRevocation(tx, adminSession.user.id, "demoted"),
        c.run,
      );
      // home.updateNews runs inside Serializable runAuditedMutation, so a concurrent
      // UsernameNamespaceGuard bump surfaces as CONFLICT before any row write;
      // ReadCommitted mutations observe the demotion directly under User FOR SHARE -> FORBIDDEN.
      const expectedCodes =
        c.name === "updateNews" ? ["FORBIDDEN", "CONFLICT"] : ["FORBIDDEN"];
      expect(outcome.status, `expected ${c.name} to reject`).toBe("rejected");
      if (outcome.status === "rejected") {
        expect(
          expectedCodes,
          `expected ${c.name} code to be in ${expectedCodes.join("/")}`,
        ).toContain((outcome.reason as { code?: string }).code);
      }
    }

    // Verify ZERO mutations committed.
    expect(await db.newsPost.count()).toBe(1);
    expect(
      (await db.newsPost.findUniqueOrThrow({ where: { id: post.id } })).pinned,
    ).toBe(false);
    expect(
      await db.newsTranslation.count({ where: { postId: post.id, locale: "zh" } }),
    ).toBe(1);
    expect(
      (await db.homeImage.findUniqueOrThrow({ where: { id: image.id } })).alt,
    ).toBe("Fixture image");
    expect(await db.landingSection.count()).toBe(1);
    expect(
      await db.landingSectionTranslation.count({
        where: { sectionId: section.id, locale: "zh" },
      }),
    ).toBe(1);
    expect(await db.customPage.count()).toBe(2);
    expect(
      (await db.customPage.findUniqueOrThrow({ where: { id: page1.id } }))
        .published,
    ).toBe(false);
    expect(await db.homeContent.count()).toBe(0);
  }, 30_000);

  it.each(["demoted", "suspended", "merged", "recoveryVoided"] as const)(
    "rejects i18n.setLanguageEnabled and i18n.reorderLanguages when actor becomes %s while waiting on locks",
    async (state) => {
      const admin = callerFor(adminSession);
      const admin2 = callerFor(admin2Session);
      await callerFor(headSession).i18n.addLanguage({
        code: "zz",
        label: "Test ZZ",
      });

      const enableOutcome = await runWhileNamespaceLocked(
        (tx) => applyRevocation(tx, adminSession.user.id, state),
        () => admin.i18n.setLanguageEnabled({ code: "zz", enabled: true }),
      );
      expect(enableOutcome).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        (await db.language.findUniqueOrThrow({ where: { code: "zz" } })).enabled,
      ).toBe(false);

      const reorderOutcome = await runWhileNamespaceLocked(
        (tx) => applyRevocation(tx, admin2Session.user.id, state),
        () => admin2.i18n.reorderLanguages({ codes: ["zz", "en"] }),
      );
      expect(reorderOutcome).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        (await db.language.findUniqueOrThrow({ where: { code: "zz" } }))
          .sortOrder,
      ).toBeGreaterThan(0);
    },
  );

  it("rejects concurrently deleted actor (tx.user.delete) across both lockActiveHomeAdmin (inTransaction) and withTranslationWrite paths", async () => {
    const head = callerFor(headSession);
    const admin = callerFor(adminSession);
    const admin2 = callerFor(admin2Session);
    const translator = callerFor(translatorSession);
    const s1 = await head.home.createSection({ title: "Del S1", body: "B1" });
    const s2 = await head.home.createSection({ title: "Del S2", body: "B2" });

    // 1. lockActiveHomeAdmin (inTransaction) path: home.reorderSections
    const reorderOutcome = await runWhileNamespaceLocked(
      async (tx) => {
        await tx.user.delete({ where: { id: adminSession.user.id } });
      },
      () => admin.home.reorderSections({ ids: [s2.id, s1.id] }),
    );
    expect(reorderOutcome).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN", message: "Administrator access required." },
    });
    const sections = await db.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    expect(sections.map((s) => s.id)).toEqual([s1.id, s2.id]);

    // 2. withTranslationWrite (HEAD/ADMIN) path: home.setLayout
    const setLayoutOutcome = await runWhileNamespaceLocked(
      async (tx) => {
        await tx.user.delete({ where: { id: admin2Session.user.id } });
      },
      () =>
        admin2.home.setLayout({
          owner: "landing",
          blocks: [{ id: "h-del", type: "HERO" }],
        }),
    );
    expect(setLayoutOutcome).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN", message: "Administrator access required." },
    });
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey: "landing" } }),
    ).toBeNull();

    // 3. withTranslationWrite (allowTranslator) path: i18n.addLanguage
    const addLangOutcome = await runWhileNamespaceLocked(
      async (tx) => {
        await tx.user.delete({ where: { id: translatorSession.user.id } });
      },
      () => translator.i18n.addLanguage({ code: "zz", label: "Test ZZ" }),
    );
    expect(addLangOutcome).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN", message: "Translation access required." },
    });
    expect(await db.language.findUnique({ where: { code: "zz" } })).toBeNull();
  });

  it.each([
    "revokedTranslator",
    "demotedToViewer",
    "suspended",
    "merged",
    "recoveryVoided",
  ] as const)(
    "rejects i18n.addLanguage when translator actor becomes %s while waiting on locks",
    async (state) => {
      const translator = callerFor(translatorSession);

      // Note: PostgreSQL CHECK constraint `User_viewer_exclusive` prevents persisting
      // `role = 'VIEWER'` with `canTranslate = true` at the DB layer; the application-level
      // defense-in-depth `role !== "VIEWER"` guard (even if `canTranslate` stayed true) is
      // independently proven in `src/server/api/routers/i18n-reorder.test.ts`.
      if (state === "demotedToViewer") {
        await expect(
          db.user.update({
            where: { id: translatorSession.user.id },
            data: { role: "VIEWER", canTranslate: true },
          }),
        ).rejects.toThrow(/User_viewer_exclusive/i);
      }

      const outcome = await runWhileNamespaceLocked(
        async (tx) => {
          await tx.user.update({
            where: { id: translatorSession.user.id },
            data:
              state === "revokedTranslator"
                ? { canTranslate: false }
                : state === "demotedToViewer"
                  ? { role: "VIEWER", canTranslate: false }
                  : state === "suspended"
                    ? { suspendedAt: new Date() }
                    : state === "merged"
                      ? { mergedIntoId: headSession.user.id }
                      : { recoveryVoidedAt: new Date() },
          });
        },
        () => translator.i18n.addLanguage({ code: "zz", label: "Test ZZ" }),
      );

      expect(outcome).toMatchObject({
        status: "rejected",
        reason: {
          code: "FORBIDDEN",
          message: "Translation access required.",
        },
      });
      expect(
        await db.language.findUnique({ where: { code: "zz" } }),
      ).toBeNull();
    },
  );

  it("serializes concurrent i18n.addLanguage calls cleanly with BAD_REQUEST instead of uncaught P2002", async () => {
    const translator = callerFor(translatorSession);
    const admin = callerFor(adminSession);

    // Hold the namespace lock until BOTH concurrent addLanguage callers are blocked on it.
    let announce!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const holder = db.$transaction(
      async (tx) => {
        await lockUsernameNamespace(tx);
        announce();
        await gate;
      },
      { timeout: 10_000 },
    );
    await ready;

    const first = translator.i18n
      .addLanguage({ code: "pt-BR", label: "Português (Brasil)" })
      .then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
    const second = admin.i18n
      .addLanguage({ code: "pt-br", label: "Portuguese" })
      .then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );

    let bothWaiting = false;
    try {
      bothWaiting = await waitForAdvisoryLockWaiters(2);
    } finally {
      release();
    }

    await holder;
    expect(bothWaiting).toBe(true);

    const results = await Promise.all([first, second]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]).toMatchObject({ value: { ok: true } });
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      reason: {
        code: "BAD_REQUEST",
        message: "That language already exists.",
      },
    });
    expect(
      await db.language.count({ where: { code: "pt-br" } }),
    ).toBe(1);
  });
});
