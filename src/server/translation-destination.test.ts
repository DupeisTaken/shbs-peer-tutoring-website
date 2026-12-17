import { beforeEach, afterAll, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "./db";
import { createCaller } from "./api/root";
import { databaseScope } from "./db-scope";
import {
  TRANSLATION_BASELINE,
  assertTranslationReviewTarget,
} from "./translation-destination";
import { proposeTranslation } from "./translation-drafts";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import { resetTestDatabase } from "~/test/db-reset";

const user = (id: string, role: Session["role"], client = db) =>
  createCaller({
    db: client,
    headers: new Headers(),
    session: {
      user: { id, name: "Translation Review" },
      role,
      tutorId: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      expires: "2099-01-01",
    },
  });
const admin = () => user("translation-admin", "ADMIN");
const translator = () => user("translation-author", "STUDENT");
const targets = ["message", "content", "news", "section", "page"] as const;
type Target = (typeof targets)[number];
const write = (target: Target, value: string, staff = false) => {
  const caller = staff ? admin() : translator();
  switch (target) {
    case "message":
      return caller.localization.setString({
        locale: "en",
        key: "common.save",
        value,
      });
    case "content":
      return caller.home.setContent({ locale: "en", key: "tagline", value });
    case "news":
      return caller.home.setNewsTranslation({
        postId: "translation-news",
        locale: "en",
        title: value,
        body: "Body",
      });
    case "section":
      return caller.home.setSectionTranslation({
        sectionId: "translation-section",
        locale: "en",
        title: value,
        body: "Body",
      });
    case "page":
      return caller.home.setPageTitle({
        id: "translation-page",
        locale: "en",
        value,
      });
  }
};
const read = async (target: Target) => {
  switch (target) {
    case "message":
      return (
        await db.messageOverride.findUnique({
          where: { locale_key: { locale: "en", key: "common.save" } },
        })
      )?.value;
    case "content":
      return (
        await db.homeContent.findUnique({
          where: { key_locale: { locale: "en", key: "tagline" } },
        })
      )?.value;
    case "news":
      return (
        await db.newsTranslation.findUniqueOrThrow({
          where: {
            postId_locale: { postId: "translation-news", locale: "en" },
          },
        })
      ).title;
    case "section":
      return (
        await db.landingSectionTranslation.findUniqueOrThrow({
          where: {
            sectionId_locale: {
              sectionId: "translation-section",
              locale: "en",
            },
          },
        })
      ).title;
    case "page":
      return (
        await db.customPage.findUniqueOrThrow({
          where: { id: "translation-page" },
        })
      ).title;
  }
};
const latest = () =>
  db.translationDraft.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
const approve = (draft: { id: string; updatedAt: Date }) =>
  admin().translationReview.decide({
    id: draft.id,
    approve: true,
    expectedUpdatedAt: draft.updatedAt,
  });

beforeEach(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.pathname.endsWith("_test")
  )
    throw Error("Translation tests need an isolated local test database");
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "translation-admin",
        canTranslate: true,
        email: "translation-admin@example.test",
        role: "ADMIN",
      },
      { emailVerifiedAt: new Date(),
        id: "translation-author",
        email: "translation-author@example.test",
        role: "STUDENT",
        canTranslate: true,
      },
    ],
  });
  await db.newsPost.create({
    data: {
      id: "translation-news",
      translations: {
        create: { locale: "en", title: "Original", body: "Body" },
      },
    },
  });
  await db.landingSection.create({
    data: {
      id: "translation-section",
      translations: {
        create: { locale: "en", title: "Original", body: "Body" },
      },
    },
  });
  await db.customPage.create({
    data: {
      id: "translation-page",
      slug: "translation-test",
      title: { en: "Original" },
    },
  });
});
afterAll(() => db.$disconnect());

for (const target of targets) {
  it(
    target +
      ": a concurrent staff save cannot be overwritten by the older draft",
    async () => {
      await write(target, "Proposal");
      const draft = await latest();
      const results = await Promise.allSettled([
        approve(draft),
        write(target, "Staff revision", true),
      ]);
      expect(results[1].status).toBe("fulfilled");
      expect(await read(target)).toEqual(
        target === "page" ? { en: "Staff revision" } : "Staff revision",
      );
    },
  );
  it(
    target + ": approval does not overwrite staff changes after submission",
    async () => {
      await write(target, "Proposed");
      const draft = await latest();
      await write(target, "New live text", true);
      const before = await read(target);
      await expect(approve(draft)).rejects.toThrow("destination text changed");
      expect(await read(target)).toEqual(before);
      expect((await latest()).state).toBe("PENDING");
      expect(
        await db.auditLog.count({ where: { entity: "TranslationDraft" } }),
      ).toBe(0);
    },
  );
  it(
    target + ": concurrent draft approvals publish only one version",
    async () => {
      await write(target, "First proposal");
      const first = await latest();
      await write(target, "Second proposal");
      const second = await latest();
      const results = await Promise.allSettled([
        approve(first),
        approve(second),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        await db.translationDraft.count({ where: { state: "APPROVED" } }),
      ).toBe(1);
      expect(
        await db.translationDraft.count({ where: { state: "PENDING" } }),
      ).toBe(1);
    },
  );
}

it("legacy proposals retain evidence, hide internal metadata and require explicit resubmission", async () => {
  const draft = await db.translationDraft.create({
    data: {
      authorId: "translation-author",
      operation: "localization.setString",
      payload: { locale: "en", key: "common.save", value: "Legacy" },
    },
  });
  await expect(approve(draft)).rejects.toThrow("older draft");
  const { items: rows } = await admin().translationReview.list({ page: 0 });
  expect(rows[0]!.needsResubmission).toBe(true);
  await admin().translationReview.decide({
    id: draft.id,
    approve: false,
    expectedUpdatedAt: draft.updatedAt,
  });
  expect((await latest()).state).toBe("REJECTED");
  await write("message", "New proposal");
  const fresh = (await admin().translationReview.list({ page: 0 })).items[0]!;
  expect(fresh.payload).not.toHaveProperty(TRANSLATION_BASELINE);
  expect(fresh.needsResubmission).toBe(false);
  await approve(fresh);
});

it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
  "%s identifies page-title destinations without a Translator assignment",
  async (role) => {
    await translator().home.setPageTitle({
      id: "translation-page",
      locale: "zh",
      value: "提议标题",
    });
    const draft = await latest();
    await db.user.update({
      where: { id: "translation-admin" },
      data: { role, canTranslate: false },
    });
    const reviewer = user("translation-admin", role);
    const { items: rows } = await reviewer.translationReview.list();
    expect(rows[0]).toMatchObject({
      id: draft.id,
      pageTarget: {
        id: "translation-page",
        state: "current",
        title: { value: "Original", locale: "en" },
        address: "/p/translation-test",
      },
      payload: { id: "translation-page", locale: "zh", value: "提议标题" },
    });
    await expect(reviewer.home.pages()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await db.approvalRequest.count()).toBe(0);
    expect((await latest()).payload).toEqual(draft.payload);
  },
);

it("keeps current page labels distinct from submitted text and destination evidence", async () => {
  await translator().home.setPageTitle({
    id: "translation-page",
    locale: "zh",
    value: "Unrelated proposed title",
  });
  const draft = await latest();
  await db.customPage.update({
    where: { id: "translation-page" },
    data: {
      slug: "renamed-page",
      title: { en: "New English", zh: "当前标题" },
    },
  });
  const { items: rows } = await admin().translationReview.list();
  expect(rows[0]?.pageTarget).toEqual({
    id: "translation-page",
    state: "current",
    title: { value: "当前标题", locale: "zh" },
    address: "/p/renamed-page",
  });
  expect(rows[0]?.payload).toEqual({
    id: "translation-page",
    locale: "zh",
    value: "Unrelated proposed title",
  });
  expect((await latest()).payload).toEqual(draft.payload);
  await expect(approve(draft)).rejects.toThrow("destination text changed");
  expect((await latest()).state).toBe("PENDING");
});

it("distinguishes identically titled pages while retaining author-scoped target reads", async () => {
  await write("page", "First proposal");
  await db.customPage.create({
    data: {
      id: "other-page",
      slug: "another-page",
      title: { en: "Original", fr: "Other-language-only title" },
    },
  });
  await db.user.create({
    data: { emailVerifiedAt: new Date(),
      id: "page-author",
      email: "translation-page-author@example.test",
      role: "STUDENT",
      canTranslate: true,
    },
  });
  await user("page-author", "STUDENT").home.setPageTitle({
    id: "other-page",
    locale: "zh",
    value: "Other proposal",
  });
  const { items: own } = await translator().translationReview.list();
  expect(own).toHaveLength(1);
  expect(own[0]?.pageTarget?.id).toBe("translation-page");
  const { items: all } = await admin().translationReview.list();
  expect(all.map((row) => row.pageTarget?.title?.value)).toEqual([
    "Original",
    "Original",
  ]);
  expect(all.map((row) => row.pageTarget?.address).sort()).toEqual([
    "/p/another-page",
    "/p/translation-test",
  ]);
  expect(JSON.stringify(all)).not.toContain("Other-language-only title");
});

it.each(["ADMIN", "HEAD"] as const)(
  "%s can reject a deleted page draft without Translator assignment",
  async (role) => {
    await write("page", "Retained proposal");
    const draft = await latest();
    // The current page was visible when this review started; deletion races the click.
    expect(
      (await admin().translationReview.list()).items[0]?.pageTarget?.state,
    ).toBe("current");
    await db.customPage.delete({ where: { id: "translation-page" } });
    await db.user.update({
      where: { id: "translation-admin" },
      data: { role, canTranslate: false },
    });
    const { items: rows } = await admin().translationReview.list();
    expect(rows[0]?.pageTarget).toEqual({
      id: "translation-page",
      state: "missing",
      title: null,
      address: null,
    });
    expect(rows[0]?.payload.value).toBe("Retained proposal");
    await expect(approve(draft)).rejects.toMatchObject({
      code: "CONFLICT",
      message: TRANSLATION_PAGE_MISSING,
    });
    expect((await latest()).payload).toEqual(draft.payload);
    expect((await latest()).state).toBe("PENDING");
    expect(await db.approvalRequest.count()).toBe(0);
    expect(
      await db.auditLog.count({ where: { entity: "TranslationDraft" } }),
    ).toBe(0);
    await admin().translationReview.decide({
      id: draft.id,
      approve: false,
      expectedUpdatedAt: draft.updatedAt,
    });
    expect((await latest()).state).toBe("REJECTED");
    expect((await latest()).payload).toEqual(draft.payload);
  },
);

it("blocks a missing page at Coordinator queue admission and preserves queued rejection", async () => {
  await write("page", "Retained Coordinator proposal");
  const draft = await latest();
  await db.user.update({
    where: { id: "translation-author" },
    data: { role: "COORDINATOR", canTranslate: false },
  });
  const coordinator = user("translation-author", "COORDINATOR");
  expect(
    (await coordinator.translationReview.list()).items[0]?.pageTarget?.state,
  ).toBe("current");
  await db.customPage.delete({ where: { id: "translation-page" } });
  const input = {
    id: draft.id,
    approve: true,
    expectedUpdatedAt: draft.updatedAt,
  };
  await expect(
    coordinator.translationReview.decide(input),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: TRANSLATION_PAGE_MISSING,
  });
  expect(await db.approvalRequest.count()).toBe(0);
  expect((await latest()).state).toBe("PENDING");
  expect((await latest()).payload).toEqual(draft.payload);
  // Existing API-only rejection proposals retain their ordinary Coordinator mode.
  await expect(
    coordinator.translationReview.decide({ ...input, approve: false }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const request = await db.approvalRequest.findFirstOrThrow();
  await admin().approval.decide({
    id: request.id,
    approve: true,
    note: "Reject retained draft for deleted page",
  });
  expect((await latest()).state).toBe("REJECTED");
  expect((await latest()).payload).toEqual(draft.payload);
});

it("reports a page deleted after queuing before generic replay fingerprints and keeps both rejection paths", async () => {
  await write("page", "Queued publication");
  const draft = await latest();
  await db.user.update({
    where: { id: "translation-author" },
    data: { role: "COORDINATOR", canTranslate: false },
  });
  await expect(
    user("translation-author", "COORDINATOR").translationReview.decide({
      id: draft.id,
      approve: true,
      expectedUpdatedAt: draft.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const request = await db.approvalRequest.findFirstOrThrow();
  await db.customPage.delete({ where: { id: "translation-page" } });
  await expect(
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "Review queued publication",
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: TRANSLATION_PAGE_MISSING,
  });
  expect(
    (await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } }))
      .state,
  ).toBe("PENDING");
  expect((await latest()).state).toBe("PENDING");
  expect((await latest()).payload).toEqual(draft.payload);
  expect(await db.customPage.count()).toBe(0);
  expect(
    await db.auditLog.count({ where: { entity: "TranslationDraft" } }),
  ).toBe(0);
  await admin().approval.decide({
    id: request.id,
    approve: false,
    note: "Page no longer exists",
  });
  await admin().translationReview.decide({
    id: draft.id,
    approve: false,
    expectedUpdatedAt: draft.updatedAt,
  });
  expect((await latest()).state).toBe("REJECTED");
});

it("distinguishes a deleted page from a legacy draft with a current blank-title target", async () => {
  await db.customPage.update({
    where: { id: "translation-page" },
    data: { title: {} },
  });
  await translator().home.setPageTitle({
    id: "translation-page",
    locale: "zh",
    value: "New saved title",
  });
  const current = await latest();
  expect(
    (await admin().translationReview.list()).items[0]?.pageTarget,
  ).toMatchObject({ state: "current", title: null });
  await approve(current);
  expect(await read("page")).toEqual({ zh: "New saved title" });
  const legacy = await db.translationDraft.create({
    data: {
      authorId: "translation-author",
      operation: "home.setPageTitle",
      payload: {
        id: "translation-page",
        locale: "zh",
        value: "Legacy proposal",
      },
    },
  });
  await expect(approve(legacy)).rejects.toThrow("older draft");
  await db.customPage.delete({ where: { id: "translation-page" } });
  await expect(approve(legacy)).rejects.toMatchObject({
    code: "CONFLICT",
    message: TRANSLATION_PAGE_MISSING,
  });
  expect(
    (await db.translationDraft.findUniqueOrThrow({ where: { id: legacy.id } }))
      .payload,
  ).toEqual(legacy.payload);
});

it("labels published history with current page details and keeps its original proposal", async () => {
  await write("page", "Published proposal");
  const draft = await latest();
  await approve(draft);
  await db.customPage.update({
    where: { id: "translation-page" },
    data: { slug: "later-address", title: { en: "Later saved title" } },
  });
  const { items: rows } = await admin().translationReview.list({
    state: "APPROVED",
  });
  expect(rows[0]?.pageTarget).toMatchObject({
    title: { value: "Later saved title", locale: "en" },
    address: "/p/later-address",
  });
  expect(rows[0]?.payload.value).toBe("Published proposal");
  expect((await latest()).payload).toEqual(draft.payload);
});

it("a deleted custom locale cannot redirect a proposal into English", async () => {
  await db.language.create({ data: { code: "zz", label: "Demo language" } });
  await translator().localization.setString({
    locale: "zz",
    key: "common.save",
    value: "Proposal",
  });
  const draft = await latest();
  // Admin catalogue edits are immediate; the destination guard still stales the draft.
  await admin().i18n.deleteLanguage({ code: "zz" });
  await expect(approve(draft)).rejects.toThrow("destination text changed");
  expect(await db.messageOverride.count()).toBe(0);
});

it("custom-language saves resolve the language on the existing transaction", async () => {
  await db.$transaction(async (tx) => {
    // This new language is invisible to the shared client's separate connection.
    await tx.language.create({
      data: { code: "zz", label: "Uncommitted language" },
    });
    const caller = user("translation-admin", "ADMIN", tx as typeof db);
    await caller.localization.setString({
      locale: "zz",
      key: "common.save",
      value: "Custom text",
    });
  });
  expect(
    await db.messageOverride.findMany({
      select: { locale: true, value: true },
    }),
  ).toEqual([{ locale: "zz", value: "Custom text" }]);
});

it("a failed transactional language lookup cannot write an English fallback", async () => {
  await db.language.create({ data: { code: "zz", label: "Custom language" } });
  await expect(
    db.$transaction(async (tx) => {
      // Prisma returns delegates dynamically; inject a stable failing delegate
      // into this transaction only, without changing the shared database client.
      const failingTx = new Proxy(tx, {
        has(target, key) {
          return key === "$transaction" ? false : Reflect.has(target, key);
        },
        get(target, key, receiver) {
          if (key === "language")
            return {
              findUnique: async () => {
                throw Error("language lookup unavailable");
              },
            };
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      await user(
        "translation-admin",
        "ADMIN",
        failingTx as typeof db,
      ).localization.setString({
        locale: "zz",
        key: "common.save",
        value: "Must not become English",
      });
    }),
  ).rejects.toThrow("language lookup unavailable");
  expect(await db.messageOverride.count()).toBe(0);
  expect(await db.translationDraft.count()).toBe(0);
});

it("unknown languages cannot publish or propose text into English", async () => {
  await write("message", "Keep English", true);
  const input = {
    locale: "unknown-language",
    key: "common.save",
    value: "Must not replace English",
  };
  await expect(admin().localization.setString(input)).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    translator().localization.setString(input),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    db.$transaction((tx) =>
      proposeTranslation(
        tx,
        { role: "STUDENT", user: { id: "translation-author" } },
        "localization.setString",
        input,
      ),
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await read("message")).toBe("Keep English");
  expect(await db.translationDraft.count()).toBe(0);
});

it("deleting a translated parent invalidates its proposal without losing evidence", async () => {
  await write("news", "Proposal");
  const draft = await latest();
  await admin().home.deleteNews({ id: "translation-news" });
  await expect(approve(draft)).rejects.toThrow("destination text changed");
  expect((await latest()).state).toBe("PENDING");
});

it("a later approval failure rolls back both text and draft decision", async () => {
  await write("content", "Proposal");
  const draft = await latest();
  await expect(
    db.$transaction((tx) =>
      databaseScope.run(tx, async () => {
        await approve(draft);
        throw Error("later approval audit failure");
      }),
    ),
  ).rejects.toThrow("later approval audit failure");
  expect(await read("content")).toBeUndefined();
  expect((await latest()).state).toBe("PENDING");
  expect(
    await db.auditLog.count({ where: { entity: "TranslationDraft" } }),
  ).toBe(0);
  await approve(draft);
});

for (const target of targets) {
  it(
    target +
      ": Coordinator submissions remain drafts until an unassigned Admin reviews",
    async () => {
      await db.user.update({
        where: { id: "translation-author" },
        data: { role: "COORDINATOR" },
      });
      await db.user.update({
        where: { id: "translation-admin" },
        data: { canTranslate: false },
      });
      const before = await read(target);
      // The caller deliberately carries its former role: permission checks use the database.
      await write(target, "Coordinator proposal");
      const draft = await latest();
      expect(draft.state).toBe("PENDING");
      expect(await read(target)).toEqual(before);
      expect(await db.approvalRequest.count()).toBe(0);
      await expect(
        translator().translationReview.decide({
          id: draft.id,
          approve: true,
          expectedUpdatedAt: draft.updatedAt,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await read(target)).toEqual(before);
      expect((await latest()).state).toBe("PENDING");
      const request = await db.approvalRequest.findFirstOrThrow();
      await admin().approval.decide({
        id: request.id,
        approve: true,
        note: "Checked destination and translation",
      });
      expect((await latest()).state).toBe("APPROVED");
      expect(await read(target)).toEqual(
        target === "page"
          ? { en: "Coordinator proposal" }
          : "Coordinator proposal",
      );
      expect(
        (
          await db.user.findUniqueOrThrow({
            where: { id: "translation-admin" },
          })
        ).canTranslate,
      ).toBe(false);
      await expect(
        admin().localization.setString({
          locale: "en",
          key: "common.save",
          value: "Unassigned direct edit",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );
}

it("retains draft data and author scoping when filtering history", async () => {
  await write("message", "First draft");
  const rejected = await latest();
  await admin().translationReview.decide({
    id: rejected.id,
    approve: false,
    expectedUpdatedAt: rejected.updatedAt,
  });
  await write("content", "Pending draft");
  await db.user.create({
    data: { emailVerifiedAt: new Date(),
      id: "other-translator",
      email: "other-translator@example.test",
      role: "STUDENT",
      canTranslate: true,
    },
  });
  await user("other-translator", "STUDENT").home.setContent({
    locale: "en",
    key: "tagline",
    value: "Other author",
  });
  const { items: own } = await translator().translationReview.list({
    page: 0,
    state: "PENDING",
  });
  expect(own).toHaveLength(1);
  expect(own[0]!.authorId).toBe("translation-author");
  expect(
    (await admin().translationReview.list({ page: 0, state: "PENDING" })).items,
  ).toHaveLength(2);
  expect(
    (await translator().translationReview.list({ page: 0, state: "REJECTED" }))
      .items,
  ).toMatchObject([{ id: rejected.id }]);
  expect(await db.translationDraft.count()).toBe(3);
  expect(await db.messageOverride.count()).toBe(0);
});

it.each(["HEAD", "ADMIN"] as const)(
  "%s can reject without Translator assignment and cannot edit directly",
  async (role) => {
    await write("content", "Do not publish");
    const draft = await latest();
    await db.user.update({
      where: { id: "translation-admin" },
      data: { role, canTranslate: false },
    });
    await admin().translationReview.decide({
      id: draft.id,
      approve: false,
      expectedUpdatedAt: draft.updatedAt,
    });
    expect((await latest()).state).toBe("REJECTED");
    expect(await read("content")).toBeUndefined();
    await expect(
      admin().home.setContent({
        locale: "en",
        key: "tagline",
        value: "Not assigned",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

it("rejects unassigned Coordinator edits before creating drafts or approval requests", async () => {
  await db.user.update({
    where: { id: "translation-author" },
    data: { role: "COORDINATOR", canTranslate: false },
  });
  await expect(write("message", "Blocked")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await db.translationDraft.count()).toBe(0);
  expect(await db.approvalRequest.count()).toBe(0);
});

it("withdraws draft access immediately after suspension or Translator revocation", async () => {
  await write("message", "Keep evidence");
  await db.user.update({
    where: { id: "translation-author" },
    data: { canTranslate: false },
  });
  await expect(translator().translationReview.list()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.user.update({
    where: { id: "translation-admin" },
    data: { suspendedAt: new Date() },
  });
  await expect(approve(await latest())).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect((await latest()).state).toBe("PENDING");
  expect(await db.messageOverride.count()).toBe(0);
});

it("reports exact hasMore pagination boundary for 30 vs 31 translation drafts (#1123)", async () => {
  const baseTime = new Date("2026-10-01T00:00:00Z").getTime();
  await db.translationDraft.createMany({
    data: Array.from({ length: 30 }, (_, i) => ({
      authorId: "translation-author",
      operation: "localization.setString",
      payload: { locale: "en", key: `common.k${i}`, value: `Val ${i}` },
      createdAt: new Date(baseTime + i * 1000),
    })),
  });
  const exact30 = await admin().translationReview.list({ page: 0 });
  expect(exact30.items).toHaveLength(30);
  expect(exact30.hasMore).toBe(false);

  await db.translationDraft.create({
    data: {
      authorId: "translation-author",
      operation: "localization.setString",
      payload: { locale: "en", key: "common.k30", value: "Val 30" },
      createdAt: new Date(baseTime + 30_000),
    },
  });
  const page0 = await admin().translationReview.list({ page: 0 });
  expect(page0.items).toHaveLength(30);
  expect(page0.hasMore).toBe(true);

  const page1 = await admin().translationReview.list({ page: 1 });
  expect(page1.items).toHaveLength(1);
  expect(page1.hasMore).toBe(false);
});

const writeForLocale = (
  target: Target,
  locale: string,
  value: string,
  staff = false,
) => {
  const caller = staff ? admin() : translator();
  switch (target) {
    case "message":
      return caller.localization.setString({
        locale,
        key: "common.save",
        value,
      });
    case "content":
      return caller.home.setContent({ locale, key: "tagline", value });
    case "news":
      return caller.home.setNewsTranslation({
        postId: "translation-news",
        locale,
        title: value,
        body: "Body",
      });
    case "section":
      return caller.home.setSectionTranslation({
        sectionId: "translation-section",
        locale,
        title: value,
        body: "Body",
      });
    case "page":
      return caller.home.setPageTitle({
        id: "translation-page",
        locale,
        value,
      });
  }
};

for (const target of targets) {
  it(
    target +
      ": rejects unknown or deleted custom locales on keyless direct and draft writes (#1261)",
    async () => {
      await expect(
        writeForLocale(target, "xx-missing", "Must not persist", true),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        writeForLocale(target, "xx-missing", "Must not propose", false),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.translationDraft.count()).toBe(0);
      expect(
        await db.homeContent.count({ where: { locale: "xx-missing" } }),
      ).toBe(0);
      expect(
        await db.newsTranslation.count({ where: { locale: "xx-missing" } }),
      ).toBe(0);
      expect(
        await db.landingSectionTranslation.count({
          where: { locale: "xx-missing" },
        }),
      ).toBe(0);
      expect(
        (
          await db.customPage.findUniqueOrThrow({
            where: { id: "translation-page" },
          })
        ).title,
      ).toEqual({ en: "Original" });
    },
  );

  it(
    target +
      ": deleting (or deleting and recreating) a custom language blocks pending draft approval while keeping rejection available (#1261)",
    async () => {
      await db.language.create({
        data: { code: "zz", label: "Custom Language" },
      });
      await writeForLocale(target, "zz", "Custom proposal");
      const draft = await latest();

      await admin().i18n.deleteLanguage({ code: "zz" });
      await expect(approve(draft)).rejects.toThrow("destination text changed");
      expect((await latest()).state).toBe("PENDING");

      // Coordinator queue admission runs lockTranslationReviewDecision -> assertTranslationCurrent first
      // and rejects with CONFLICT without creating an ApprovalRequest; assertTranslationReviewTarget also
      // independently enforces BAD_REQUEST for deleted custom locales on replay/preflight.
      await db.user.update({
        where: { id: "translation-author" },
        data: { role: "COORDINATOR", canTranslate: false },
      });
      await expect(
        user("translation-author", "COORDINATOR").translationReview.decide({
          id: draft.id,
          approve: true,
          expectedUpdatedAt: draft.updatedAt,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.approvalRequest.count()).toBe(0);
      await expect(
        assertTranslationReviewTarget(db, "translationReview.decide", {
          id: draft.id,
          approve: true,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // Even re-creating the same language code with a fresh createdAt cannot revive the pre-deletion draft.
      await db.language.create({
        data: {
          code: "zz",
          label: "Recreated Language",
          createdAt: new Date(Date.now() + 60_000),
        },
      });
      await expect(approve(draft)).rejects.toThrow("destination text changed");

      // No orphaned custom-locale rows were published.
      expect(
        await db.messageOverride.count({ where: { locale: "zz" } }),
      ).toBe(0);
      expect(await db.homeContent.count({ where: { locale: "zz" } })).toBe(0);
      expect(
        await db.newsTranslation.count({ where: { locale: "zz" } }),
      ).toBe(0);
      expect(
        await db.landingSectionTranslation.count({ where: { locale: "zz" } }),
      ).toBe(0);
      expect(
        (
          await db.customPage.findUniqueOrThrow({
            where: { id: "translation-page" },
          })
        ).title,
      ).toEqual({ en: "Original" });

      // Draft remains rejectable so the queue cannot stall.
      await admin().translationReview.decide({
        id: draft.id,
        approve: false,
        expectedUpdatedAt: draft.updatedAt,
      });
      expect((await latest()).state).toBe("REJECTED");
    },
  );
}

it("rejects direct proposeTranslation calls with unknown locales across all home.* operations (#1261)", async () => {
  const cases: Array<[string, Record<string, string>]> = [
    [
      "home.setContent",
      { locale: "xx-missing", key: "tagline", value: "Draft" },
    ],
    [
      "home.setNewsTranslation",
      {
        postId: "translation-news",
        locale: "xx-missing",
        title: "Title",
        body: "Body",
      },
    ],
    [
      "home.setSectionTranslation",
      {
        sectionId: "translation-section",
        locale: "xx-missing",
        title: "Title",
        body: "Body",
      },
    ],
    [
      "home.setPageTitle",
      { id: "translation-page", locale: "xx-missing", value: "Title" },
    ],
  ];
  for (const [operation, payload] of cases) {
    await expect(
      db.$transaction((tx) =>
        proposeTranslation(
          tx,
          { role: "STUDENT", user: { id: "translation-author" } },
          operation,
          payload,
        ),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  expect(await db.translationDraft.count()).toBe(0);
});
