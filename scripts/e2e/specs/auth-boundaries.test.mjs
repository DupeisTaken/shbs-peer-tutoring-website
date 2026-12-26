import assert from "node:assert/strict";
import {
  E2E_CANONICAL_AUTH_URL,
  attachPageMonitors,
  captureFailureArtifacts,
  signInViaCredentialsApi,
} from "../browser.mjs";
import { DEMO_PASSWORD, E2E_ACCOUNTS } from "../fixtures.mjs";

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };

async function readSession(page) {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    return res.ok ? res.json() : null;
  });
}

async function trpcQuery(context, baseUrl, procedure, input) {
  const query =
    input === undefined
      ? ""
      : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await context.request.get(
    `${baseUrl}/api/trpc/${procedure}${query}`,
  );
  const body = await res.json().catch(() => null);
  return {
    status: res.status(),
    body,
    data: body?.result?.data?.json,
    errorCode: body?.error?.json?.data?.code ?? null,
    errorMessage: body?.error?.json?.message ?? null,
  };
}

async function trpcMutation(context, baseUrl, procedure, input) {
  const res = await context.request.post(`${baseUrl}/api/trpc/${procedure}`, {
    headers: {
      "content-type": "application/json",
      origin: E2E_CANONICAL_AUTH_URL,
    },
    data: JSON.stringify({ json: input }),
  });
  const body = await res.json().catch(() => null);
  return {
    status: res.status(),
    body,
    data: body?.result?.data?.json,
    errorCode: body?.error?.json?.data?.code ?? null,
    errorMessage: body?.error?.json?.message ?? null,
  };
}

async function seedSyntheticTutor(
  db,
  {
    id,
    email,
    username,
    firstName,
    lastName,
    status = "ACTIVE",
    workloadPreferenceVersion = 1,
    preferredAssignedBlocks = 1,
    gradeLevel = 11,
  },
) {
  const englishName = `${firstName} ${lastName}`;
  await db.query(
    `INSERT INTO "Tutor" (
       id, "englishName", "firstName", "lastName", email, username, status,
       "workloadPreferenceVersion", "preferredAssignedBlocks", "gradeLevel"
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::"TutorStatus", $8, $9, $10)`,
    [
      id,
      englishName,
      firstName,
      lastName,
      email,
      username,
      status,
      workloadPreferenceVersion,
      preferredAssignedBlocks,
      gradeLevel,
    ],
  );
  return { id, englishName };
}

async function seedSyntheticUser(
  db,
  {
    id,
    email,
    username,
    firstName,
    lastName,
    role,
    passwordHash,
    schoolYear,
    tutorId = null,
    academicStatus = "REPORTED",
    gradeLevel = 11,
  },
) {
  const name = `${firstName} ${lastName}`;
  await db.query(
    `INSERT INTO "User" (
       id, name, "firstName", "lastName", email, username, "passwordHash",
       role, "emailVerifiedAt", "mustChangePassword", "tutorId"
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::"Role", NOW(), false, $9)`,
    [
      id,
      name,
      firstName,
      lastName,
      email,
      username,
      passwordHash,
      role,
      tutorId,
    ],
  );
  await db.query(
    `INSERT INTO "AcademicProfile" (
       "userId", status, "gradeLevel", "schoolYear", "confirmedAt", "reconfirmRequired"
     )
     VALUES ($1, $2::"AcademicStatus", $3, $4, NOW(), false)`,
    [id, academicStatus, gradeLevel, schoolYear],
  );
  return { id, name, email, username };
}

async function expectRedirectPath(page, url, expectedPath, label) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("is interrupted by another navigation") &&
      !msg.includes("net::ERR_ABORTED")
    ) {
      throw err;
    }
  }
  await page.waitForURL((currentUrl) => currentUrl.pathname === expectedPath, {
    timeout: 15_000,
  });
  assert.equal(
    new URL(page.url()).pathname,
    expectedPath,
    `[${label}] Expected ${url} to redirect to ${expectedPath}, landed on ${page.url()}.`,
  );
}

/**
 * Track 1: Multi-Role Auth, Cross-Tab Sessions & Visibility Boundaries.
 *
 * 1. Concurrent multi-context session isolation across all 7 roles + translator.
 * 2. SchoolDeparture read-only masking, observer PII projection, participation 403, SSE 403.
 * 3. mergedIntoId 2-hop chain (A -> B -> C), immediate live invalidation, and /history
 *    fail-closed RetiredHistoryOwnership boundary.
 * 4. Revoked tutor access via admin.setUserCanTutor with live SSE auth-revoked push.
 * 5. Live SSE cross-tab ProgramCalendarNotice propagation across sibling tabs via
 *    /api/schedule-events + BroadcastChannel("shbs-schedule-poll-v1") without reload.
 */
export async function runAuthBoundariesScenario({
  browser,
  baseUrl,
  db,
  fixtures,
  runId,
}) {
  const openContexts = new Set();
  const pages = [];

  const createTrackedContext = async () => {
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    openContexts.add(context);
    return context;
  };

  const closeTrackedContext = async (context) => {
    if (!context) return;
    openContexts.delete(context);
    await context.close();
  };

  const openMonitoredPage = async (context) => {
    const page = await context.newPage();
    pages.push(page);
    const mon = attachPageMonitors(page);
    return { page, mon };
  };

  let headContext = null;
  let headPage = null;
  let headMon = null;
  const calendarDate = "2099-05-15";
  let createdCalendarVersion = null;

  try {
    const hashRes = await db.query(
      `SELECT "passwordHash" FROM "User" WHERE id = $1`,
      [fixtures.aliceId],
    );
    const passwordHash = hashRes.rows[0]?.passwordHash;
    assert.ok(
      passwordHash,
      "Expected seeded alice@example.edu passwordHash for synthetic Track 1 users.",
    );

    // -----------------------------------------------------------------------
    // 1. Concurrent Multi-Context Session Isolation Across All 7 Roles + Translator
    // -----------------------------------------------------------------------
    const roleSpecs = [
      { key: "head", account: E2E_ACCOUNTS.headAdmin },
      { key: "admin", account: E2E_ACCOUNTS.adminMorgan },
      { key: "coordinator", account: E2E_ACCOUNTS.coordinatorCarol },
      { key: "tutor", account: E2E_ACCOUNTS.tutorAlice },
      { key: "student", account: E2E_ACCOUNTS.tuteeEmma },
      { key: "crew", account: E2E_ACCOUNTS.crewBen },
      { key: "viewer", account: E2E_ACCOUNTS.viewerParent },
      { key: "translator", account: E2E_ACCOUNTS.translatorStudent },
    ];

    const roleSessions = Object.fromEntries(
      await Promise.all(
        roleSpecs.map(async ({ key, account }) => {
          const context = await createTrackedContext();
          const { page, mon } = await openMonitoredPage(context);
          await signInViaCredentialsApi(page, baseUrl, account);
          return [key, { key, account, context, page, mon }];
        }),
      ),
    );

    headContext = roleSessions.head.context;
    headPage = roleSessions.head.page;
    headMon = roleSessions.head.mon;

    await Promise.all([
      // HEAD: /admin and /admin/users editable (no data-readonly)
      (async () => {
        const { page } = roleSessions.head;
        await page.goto(`${baseUrl}/admin`, { waitUntil: "domcontentloaded" });
        const adminMain = page.locator("#admin-content");
        await adminMain.waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/admin");
        assert.equal(
          await adminMain.getAttribute("data-readonly"),
          null,
          "HEAD /admin must not have data-readonly.",
        );

        await page.goto(`${baseUrl}/admin/users`, {
          waitUntil: "domcontentloaded",
        });
        await adminMain.waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/admin/users");
        assert.equal(
          await adminMain.getAttribute("data-readonly"),
          null,
          "HEAD /admin/users must not have data-readonly.",
        );
        await page.locator("#admin-content tbody tr:visible").first().waitFor({
          timeout: 15_000,
        });
      })(),

      // ADMIN (Morgan): /admin and /admin/users editable (no data-readonly)
      (async () => {
        const { page } = roleSessions.admin;
        await page.goto(`${baseUrl}/admin`, { waitUntil: "domcontentloaded" });
        const adminMain = page.locator("#admin-content");
        await adminMain.waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/admin");
        assert.equal(
          await adminMain.getAttribute("data-readonly"),
          null,
          "ADMIN /admin must not have data-readonly.",
        );

        await page.goto(`${baseUrl}/admin/users`, {
          waitUntil: "domcontentloaded",
        });
        await adminMain.waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/admin/users");
        assert.equal(
          await adminMain.getAttribute("data-readonly"),
          null,
          "ADMIN /admin/users must not have data-readonly.",
        );
        await page.locator("#admin-content tbody tr:visible").first().waitFor({
          timeout: 15_000,
        });
      })(),

      // COORDINATOR (Carol): /admin with training/approval notice (no data-readonly) + /dashboard
      (async () => {
        const { page } = roleSessions.coordinator;
        await page.goto(`${baseUrl}/admin`, { waitUntil: "domcontentloaded" });
        const adminMain = page.locator("#admin-content");
        await adminMain.waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/admin");
        assert.equal(
          await adminMain.getAttribute("data-readonly"),
          null,
          "COORDINATOR /admin must not have data-readonly.",
        );
        await page
          .getByText(/Coordinators submit permitted changes for Admin review/i)
          .first()
          .waitFor({ timeout: 10_000 });
        await page
          .locator('a[href="/admin/approvals?status=all"]')
          .first()
          .waitFor({ timeout: 10_000 });

        await page.goto(`${baseUrl}/dashboard`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .locator("#main-content:visible")
          .first()
          .waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/dashboard");
      })(),

      // TUTOR (Alice): /dashboard loads; /admin -> /; /patrol -> /
      (async () => {
        const { page } = roleSessions.tutor;
        await page.goto(`${baseUrl}/dashboard`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .locator("#main-content:visible")
          .first()
          .waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/dashboard");

        await expectRedirectPath(page, `${baseUrl}/admin`, "/", "tutor-/admin");
        await expectRedirectPath(
          page,
          `${baseUrl}/patrol`,
          "/",
          "tutor-/patrol",
        );
      })(),

      // STUDENT (Emma): /student loads; /admin, /dashboard, /patrol -> /
      (async () => {
        const { page } = roleSessions.student;
        await page.goto(`${baseUrl}/student`, {
          waitUntil: "domcontentloaded",
        });
        await page
          .locator("#main-content:visible")
          .first()
          .waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/student");

        await expectRedirectPath(
          page,
          `${baseUrl}/admin`,
          "/",
          "student-/admin",
        );
        await expectRedirectPath(
          page,
          `${baseUrl}/dashboard`,
          "/",
          "student-/dashboard",
        );
        await expectRedirectPath(
          page,
          `${baseUrl}/patrol`,
          "/",
          "student-/patrol",
        );
      })(),

      // CREW (Ben): /patrol loads; /admin -> /
      (async () => {
        const { page } = roleSessions.crew;
        await page.goto(`${baseUrl}/patrol`, { waitUntil: "domcontentloaded" });
        await page
          .locator("#main-content:visible")
          .first()
          .waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).pathname, "/patrol");

        await expectRedirectPath(page, `${baseUrl}/admin`, "/", "crew-/admin");
      })(),

      // VIEWER (Parent): /admin read-only, /student -> /my-account, /patrol -> /,
      // /admin/users refuses admin.accounts with 403
      (async () => {
        const { page, context, mon } = roleSessions.viewer;
        await page.goto(`${baseUrl}/admin`, { waitUntil: "domcontentloaded" });
        await page
          .locator("#admin-content[data-readonly]")
          .waitFor({ timeout: 15_000 });
        await page
          .getByText(/Read-only management access/i)
          .first()
          .waitFor({ timeout: 10_000 });

        await expectRedirectPath(
          page,
          `${baseUrl}/student`,
          "/my-account",
          "viewer-/student",
        );
        await expectRedirectPath(
          page,
          `${baseUrl}/patrol`,
          "/",
          "viewer-/patrol",
        );

        // Allow only the expected 403 console error from VIEWER hitting admin.accounts on /admin/users.
        const disposeViewer403 = mon.allowExpectedConsoleError(
          (text) =>
            text.includes("admin.accounts") ||
            text.includes("status of 403") ||
            text.includes("FORBIDDEN"),
        );
        const accountsRespPromise = page.waitForResponse(
          (res) => res.url().includes("admin.accounts"),
          { timeout: 15_000 },
        );
        await page.goto(`${baseUrl}/admin/users`, {
          waitUntil: "domcontentloaded",
        });
        const uiAccountsResp = await accountsRespPromise;
        assert.ok(
          uiAccountsResp.status() === 403 || uiAccountsResp.status() === 200,
          `Expected VIEWER /admin/users admin.accounts response 403 or streamed 200, got ${uiAccountsResp.status()}.`,
        );

        const directAccounts = await trpcQuery(
          context,
          baseUrl,
          "admin.accounts",
        );
        assert.equal(
          directAccounts.status,
          403,
          `Expected VIEWER direct admin.accounts to return HTTP 403, got ${directAccounts.status}.`,
        );
        assert.equal(directAccounts.errorCode, "FORBIDDEN");
        // Navigate back to /admin so no stray late retry can fire after disposing the matcher.
        await page.goto(`${baseUrl}/admin`, { waitUntil: "domcontentloaded" });
        await page
          .locator("#admin-content[data-readonly]")
          .waitFor({ timeout: 10_000 });
        disposeViewer403();
      })(),

      // TRANSLATOR (Student with canTranslate): /localization loads full editor
      (async () => {
        const { page } = roleSessions.translator;
        await page.goto(`${baseUrl}/localization`, {
          waitUntil: "domcontentloaded",
        });
        assert.equal(new URL(page.url()).pathname, "/localization");
        await page.getByRole("tablist").first().waitFor({
          state: "visible",
          timeout: 15_000,
        });
        await page.locator("h1.page-title").first().waitFor({
          state: "visible",
          timeout: 15_000,
        });
      })(),
    ]);

    // Verify zero cross-context cookie bleed across all 8 isolated contexts.
    await Promise.all(
      roleSpecs.map(async ({ key, account }) => {
        const { page } = roleSessions[key];
        const session = await readSession(page);
        assert.equal(
          session?.user?.email,
          account.identifier,
          `[${key}] Cross-context cookie bleed: expected ${account.identifier}, got ${session?.user?.email}.`,
        );
        assert.equal(
          session?.role,
          account.expectedRole,
          `[${key}] Unexpected role in session: expected ${account.expectedRole}, got ${session?.role}.`,
        );
      }),
    );

    // Assert clean monitors and close the 7 non-Head contexts (reuse Head below).
    for (const { key } of roleSpecs) {
      if (key === "head") continue;
      roleSessions[key].mon.assertClean(`auth-boundaries-role-${key}`);
      await closeTrackedContext(roleSessions[key].context);
    }

    // -----------------------------------------------------------------------
    // 2. SchoolDeparture Read-Only Masking
    // -----------------------------------------------------------------------
    const depTutorId = `e2e-dep-tutor-${runId}`;
    const depUserId = `e2e-dep-user-${runId}`;
    const depEmail = `e2e.departed.${runId}@example.test`;
    const depUsername = `e2edep${runId}`;

    await seedSyntheticTutor(db, {
      id: depTutorId,
      email: depEmail,
      username: depUsername,
      firstName: "Departed",
      lastName: `Tutor${runId}`,
      status: "GRADUATED",
      workloadPreferenceVersion: 1,
      preferredAssignedBlocks: 0,
      gradeLevel: 12,
    });
    await seedSyntheticUser(db, {
      id: depUserId,
      email: depEmail,
      username: depUsername,
      firstName: "Departed",
      lastName: `Tutor${runId}`,
      role: "TUTOR",
      passwordHash,
      schoolYear: fixtures.activeSchoolYear,
      tutorId: depTutorId,
      academicStatus: "GRADUATED",
      gradeLevel: 12,
    });
    await db.query(
      `INSERT INTO "SchoolDeparture" (
         "userId", reason, "effectiveAt", "confirmedAt", source, revision,
         "observerRevoked", "tutorDerived"
       )
       VALUES ($1, 'GRADUATED', NOW(), NOW(), 'HEAD', 1, false, false)`,
      [depUserId],
    );

    const depContext = await createTrackedContext();
    const { page: depPage, mon: depMon } = await openMonitoredPage(depContext);
    await signInViaCredentialsApi(depPage, baseUrl, {
      identifier: depEmail,
      password: DEMO_PASSWORD,
    });

    // On `/dashboard`, SessionAgenda intentionally queries `sessionPlanning.agenda`
    // and latches `useSessionAccessDenied` when the server returns FORBIDDEN
    // ("School departure is confirmed..."). Allow only that narrow expected error.
    const disposeDepartedAgendaErr = depMon.allowExpectedConsoleError(
      (text) =>
        text.includes("sessionPlanning.agenda") &&
        (text.includes("School departure is confirmed") ||
          text.includes("code: FORBIDDEN")),
    );

    await depPage.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    await depPage
      .getByRole("heading", { name: /^Graduated$/i })
      .first()
      .waitFor({ timeout: 15_000 });
    const viewerPortalLink = depPage
      .getByRole("link", { name: /Enter viewer portal/i })
      .first();
    await viewerPortalLink.waitFor({ timeout: 10_000 });
    assert.equal(await viewerPortalLink.getAttribute("href"), "/admin");

    await Promise.all([
      depPage.waitForURL((url) => url.pathname === "/admin", {
        timeout: 15_000,
      }),
      viewerPortalLink.click(),
    ]);
    disposeDepartedAgendaErr();
    await depPage
      .locator("#admin-content[data-readonly]")
      .waitFor({ timeout: 15_000 });
    await depPage
      .getByText(/Read-only management access/i)
      .first()
      .waitFor({ timeout: 10_000 });

    // Server-side observer PII masking on viewer-accessible management reads.
    const depTutorsRes = await trpcQuery(depContext, baseUrl, "admin.tutors");
    assert.equal(depTutorsRes.status, 200);
    assert.ok(
      Array.isArray(depTutorsRes.data) && depTutorsRes.data.length > 0,
      "Expected departed observer admin.tutors read to return tutors.",
    );
    for (const row of depTutorsRes.data) {
      assert.equal(
        row.email,
        null,
        `Observer admin.tutors leaked tutor email for ${row.id}.`,
      );
      if (row.user) {
        assert.equal(
          row.user.email,
          null,
          `Observer admin.tutors leaked user email for ${row.id}.`,
        );
      }
    }

    const depTuteesRes = await trpcQuery(depContext, baseUrl, "admin.tutees");
    assert.equal(depTuteesRes.status, 200);
    assert.ok(
      Array.isArray(depTuteesRes.data) && depTuteesRes.data.length > 0,
      "Expected departed observer admin.tutees read to return tutees.",
    );
    for (const row of depTuteesRes.data) {
      assert.equal(
        row.email,
        null,
        `Observer admin.tutees leaked tutee email for ${row.id}.`,
      );
      assert.equal(
        row.phone,
        null,
        `Observer admin.tutees leaked tutee phone for ${row.id}.`,
      );
    }

    // Participation mutation must be rejected with HTTP 403.
    const depAvailabilityRes = await trpcMutation(
      depContext,
      baseUrl,
      "tutor.setAvailability",
      { slotIds: [] },
    );
    assert.equal(
      depAvailabilityRes.status,
      403,
      `Expected departed tutor.setAvailability to return HTTP 403, got ${depAvailabilityRes.status}.`,
    );
    assert.match(
      depAvailabilityRes.errorMessage ?? "",
      /School departure is confirmed|active tutor/i,
      `Unexpected departed tutor.setAvailability error: "${depAvailabilityRes.errorMessage}".`,
    );

    // SSE schedule stream must return HTTP 403 for departed accounts.
    const depSseRes = await depContext.request.get(
      `${baseUrl}/api/schedule-events`,
    );
    assert.equal(
      depSseRes.status(),
      403,
      `Expected departed GET /api/schedule-events to return HTTP 403, got ${depSseRes.status()}.`,
    );

    depMon.assertClean("auth-boundaries-departed");
    await closeTrackedContext(depContext);

    // -----------------------------------------------------------------------
    // 3. mergedIntoId 2-Hop Chain (A -> B -> C) & /history Fail-Closed Invariant
    // -----------------------------------------------------------------------
    const userA = await seedSyntheticUser(db, {
      id: `e2e-merge-a-${runId}`,
      email: `e2e.merge.a.${runId}@example.test`,
      username: `e2emergea${runId}`,
      firstName: "MergeA",
      lastName: `User${runId}`,
      role: "STUDENT",
      passwordHash,
      schoolYear: fixtures.activeSchoolYear,
    });
    const userB = await seedSyntheticUser(db, {
      id: `e2e-merge-b-${runId}`,
      email: `e2e.merge.b.${runId}@example.test`,
      username: `e2emergeb${runId}`,
      firstName: "MergeB",
      lastName: `User${runId}`,
      role: "STUDENT",
      passwordHash,
      schoolYear: fixtures.activeSchoolYear,
    });
    const userC = await seedSyntheticUser(db, {
      id: `e2e-merge-c-${runId}`,
      email: `e2e.merge.c.${runId}@example.test`,
      username: `e2emergec${runId}`,
      firstName: "MergeC",
      lastName: `User${runId}`,
      role: "STUDENT",
      passwordHash,
      schoolYear: fixtures.activeSchoolYear,
    });

    const retiredTutorA = await seedSyntheticTutor(db, {
      id: `e2e-merge-tutor-a-${runId}`,
      email: `e2e.merge.tutor.a.${runId}@example.test`,
      username: `e2emergeta${runId}`,
      firstName: "Historical",
      lastName: `Source${runId}`,
      status: "ARCHIVED",
      workloadPreferenceVersion: 1,
      preferredAssignedBlocks: 0,
    });
    await db.query(
      `INSERT INTO "TutorProfileOwnership" ("tutorId", "userId", revision)
       VALUES ($1, $2, 1)`,
      [retiredTutorA.id, userA.id],
    );

    // Sign in as B first and verify /my-account loads while live.
    const ctxB = await createTrackedContext();
    const { page: pageB, mon: monB } = await openMonitoredPage(ctxB);
    await signInViaCredentialsApi(pageB, baseUrl, {
      identifier: userB.email,
      password: DEMO_PASSWORD,
    });
    await pageB.goto(`${baseUrl}/my-account`, {
      waitUntil: "domcontentloaded",
    });
    await pageB
      .locator("#main-content:visible")
      .first()
      .waitFor({ timeout: 15_000 });
    assert.equal(new URL(pageB.url()).pathname, "/my-account");

    // Allow expected UNAUTHORIZED errors on `pageB` as soon as B is merged in DB,
    // because background/in-flight tRPC queries on `/my-account` reject immediately.
    const disposeB401 = monB.allowExpectedConsoleError(
      (text) => text.includes("UNAUTHORIZED") || text.includes("status of 401"),
    );

    // Retire A -> B (while B is live), then B -> C (while C is live), forming A -> B -> C.
    await db.query(`UPDATE "User" SET "mergedIntoId" = $2 WHERE id = $1`, [
      userA.id,
      userB.id,
    ]);
    await db.query(`UPDATE "User" SET "mergedIntoId" = $2 WHERE id = $1`, [
      userB.id,
      userC.id,
    ]);

    // Explicitly quarantine A's RetiredHistoryOwnership to verify fail-closed /history
    // despite the 2-hop A -> B -> C retirement chain.
    await db.query(
      `UPDATE "RetiredHistoryOwnership"
       SET "readerUserId" = NULL, state = 'QUARANTINED'
       WHERE "sourceUserId" = $1`,
      [userA.id],
    );

    // Verify A cannot sign in via /api/auth/callback/credentials.
    const ctxA = await createTrackedContext();
    const { page: pageA, mon: monA } = await openMonitoredPage(ctxA);
    await pageA.goto(`${baseUrl}/signin`, { waitUntil: "domcontentloaded" });
    const loginOutcomeA = await pageA.evaluate(
      async ({ identifier, password }) => {
        const csrfRes = await fetch("/api/auth/csrf");
        const { csrfToken } = await csrfRes.json();
        await fetch("/api/auth/callback/credentials", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "X-Auth-Return-Redirect": "1",
          },
          redirect: "manual",
          body: new URLSearchParams({
            identifier,
            password,
            csrfToken,
            callbackUrl: `${window.location.origin}/`,
          }).toString(),
        });
        const sessionRes = await fetch("/api/auth/session", {
          cache: "no-store",
        });
        return sessionRes.ok ? sessionRes.json() : null;
      },
      { identifier: userA.email, password: DEMO_PASSWORD },
    );
    assert.equal(
      loginOutcomeA?.user ?? null,
      null,
      "Retired account A must NOT establish a session via credentials sign-in.",
    );
    monA.assertClean("auth-boundaries-merge-a");
    await closeTrackedContext(ctxA);

    // Verify B's already-open browser session is immediately invalidated.
    // Use ctxB.request (cookie jar) because `pageB` may already be mid-redirect
    // to `/signin` after TRPCReactProvider detects session invalidation.
    const sessionBResp = await ctxB.request.get(`${baseUrl}/api/auth/session`);
    const sessionBAfter = sessionBResp.ok() ? await sessionBResp.json() : null;
    assert.equal(
      sessionBAfter?.user ?? null,
      null,
      "Already-open session for merged account B must immediately become anonymous.",
    );
    await expectRedirectPath(
      pageB,
      `${baseUrl}/my-account`,
      "/signin",
      "merged-B-/my-account",
    );
    disposeB401();
    monB.assertClean("auth-boundaries-merge-b");
    await closeTrackedContext(ctxB);

    // Verify Head's /admin/users hides retired A and B while showing survivor C.
    const headAccounts = await trpcQuery(
      headContext,
      baseUrl,
      "admin.accounts",
    );
    assert.equal(headAccounts.status, 200);
    const accountEmails = new Set(
      (headAccounts.data?.rows ?? []).map((row) => row.email),
    );
    assert.equal(
      accountEmails.has(userC.email),
      true,
      "Survivor C must appear in admin.accounts.",
    );
    assert.equal(
      accountEmails.has(userA.email),
      false,
      "Retired account A must be hidden from admin.accounts.",
    );
    assert.equal(
      accountEmails.has(userB.email),
      false,
      "Retired account B must be hidden from admin.accounts.",
    );

    await headPage.goto(`${baseUrl}/admin/users`, {
      waitUntil: "domcontentloaded",
    });
    const usersSearch = headPage
      .locator('#admin-content input[type="search"]')
      .first();
    await usersSearch.waitFor({ timeout: 15_000 });
    await usersSearch.fill(runId);
    await headPage
      .getByText(`@${userC.username}`)
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await headPage.getByText(`@${userA.username}`).count(),
      0,
      "Retired account A must be hidden on /admin/users.",
    );
    assert.equal(
      await headPage.getByText(`@${userB.username}`).count(),
      0,
      "Retired account B must be hidden on /admin/users.",
    );

    // Sign in as survivor C: /history must fail closed while A's ownership is QUARANTINED.
    const ctxC = await createTrackedContext();
    const { page: pageC, mon: monC } = await openMonitoredPage(ctxC);
    await signInViaCredentialsApi(pageC, baseUrl, {
      identifier: userC.email,
      password: DEMO_PASSWORD,
    });

    const quarantinedRecords = await trpcQuery(
      ctxC,
      baseUrl,
      "tuteeHistory.myTutorRecords",
    );
    assert.equal(quarantinedRecords.status, 200);
    assert.equal(
      (quarantinedRecords.data ?? []).some((r) => r.id === retiredTutorA.id),
      false,
      "Survivor C must NOT see A's tutor history without an ASSIGNED RetiredHistoryOwnership row.",
    );

    await pageC.goto(`${baseUrl}/history`, { waitUntil: "domcontentloaded" });
    await pageC.locator("#tutor-history-title").waitFor({ timeout: 15_000 });
    await pageC
      .locator('section[aria-labelledby="tutor-history-title"]')
      .getByText(/No tutor records are linked to this account/i)
      .waitFor({ timeout: 15_000 });
    assert.equal(
      await pageC.getByText(retiredTutorA.englishName).count(),
      0,
      "Survivor C /history UI must NOT leak A's tutor record while QUARANTINED.",
    );

    // Assert C's quarantined browser page is clean before bumping historyAccessRevision.
    monC.assertClean("auth-boundaries-merge-c-quarantined");

    // Grant explicit RetiredHistoryOwnership (state = 'ASSIGNED') from A to C.
    // The DB trigger advances C.historyAccessRevision and C.sessionVersion automatically.
    await db.query(
      `UPDATE "RetiredHistoryOwnership"
       SET "readerUserId" = $2, state = 'ASSIGNED'
       WHERE "sourceUserId" = $1`,
      [userA.id, userC.id],
    );

    // Old session for C must be rejected after historyAccessRevision bump.
    const staleCRes = await trpcQuery(
      ctxC,
      baseUrl,
      "tuteeHistory.myTutorRecords",
    );
    assert.equal(
      staleCRes.status,
      401,
      `Expected pre-grant session for C to return 401 after historyAccessRevision bump, got ${staleCRes.status}.`,
    );
    await closeTrackedContext(ctxC);

    // Re-sign in C with aligned historyAccessRevision and verify A's history is now visible.
    const ctxCAssigned = await createTrackedContext();
    const { page: pageCAssigned, mon: monCAssigned } =
      await openMonitoredPage(ctxCAssigned);
    await signInViaCredentialsApi(pageCAssigned, baseUrl, {
      identifier: userC.email,
      password: DEMO_PASSWORD,
    });

    const assignedRecords = await trpcQuery(
      ctxCAssigned,
      baseUrl,
      "tuteeHistory.myTutorRecords",
    );
    assert.equal(assignedRecords.status, 200);
    assert.equal(
      (assignedRecords.data ?? []).some((r) => r.id === retiredTutorA.id),
      true,
      "Survivor C MUST see A's tutor history once RetiredHistoryOwnership is ASSIGNED.",
    );

    await pageCAssigned.goto(`${baseUrl}/history`, {
      waitUntil: "domcontentloaded",
    });
    await pageCAssigned
      .locator("#tutor-history-title")
      .waitFor({ timeout: 15_000 });
    await pageCAssigned
      .getByText(retiredTutorA.englishName)
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });

    monCAssigned.assertClean("auth-boundaries-merge-c-assigned");
    await closeTrackedContext(ctxCAssigned);

    // -----------------------------------------------------------------------
    // 4. Revoked Tutor Access (Live Open Tab + SSE auth-revoked Push)
    // -----------------------------------------------------------------------
    const revTutorId = `e2e-rev-tutor-${runId}`;
    const revUserId = `e2e-rev-user-${runId}`;
    const revEmail = `e2e.revoked.${runId}@example.test`;
    const revUsername = `e2erev${runId}`;

    const revTutor = await seedSyntheticTutor(db, {
      id: revTutorId,
      email: revEmail,
      username: revUsername,
      firstName: "Revocable",
      lastName: `Tutor${runId}`,
      status: "ACTIVE",
      workloadPreferenceVersion: 1,
      preferredAssignedBlocks: 1,
    });
    await seedSyntheticUser(db, {
      id: revUserId,
      email: revEmail,
      username: revUsername,
      firstName: "Revocable",
      lastName: `Tutor${runId}`,
      role: "TUTOR",
      passwordHash,
      schoolYear: fixtures.activeSchoolYear,
      tutorId: revTutorId,
    });

    const ctxR = await createTrackedContext();
    const { page: pageRDashboard, mon: monRDashboard } =
      await openMonitoredPage(ctxR);
    await signInViaCredentialsApi(pageRDashboard, baseUrl, {
      identifier: revEmail,
      password: DEMO_PASSWORD,
    });

    const rSsePromise = pageRDashboard.waitForResponse(
      (res) => res.url().includes("/api/schedule-events"),
      { timeout: 15_000 },
    );
    await pageRDashboard.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    const rSseResp = await rSsePromise;
    assert.equal(
      rSseResp.status(),
      200,
      `Expected active tutor R /api/schedule-events HTTP 200, got ${rSseResp.status()}.`,
    );
    assert.match(
      rSseResp.headers()["content-type"] ?? "",
      /text\/event-stream/i,
    );
    await pageRDashboard
      .locator("#main-content:visible")
      .first()
      .waitFor({ timeout: 15_000 });

    // Open sibling tab of R on /my-account in the same context.
    const { page: pageRAccount, mon: monRAccount } =
      await openMonitoredPage(ctxR);
    await pageRAccount.goto(`${baseUrl}/my-account`, {
      waitUntil: "domcontentloaded",
    });
    await pageRAccount
      .locator("#main-content:visible")
      .first()
      .waitFor({ timeout: 15_000 });

    // Narrowly allow expected 401/403 during the instant revocation transition window.
    const disposeRRevokeErr = monRDashboard.allowExpectedConsoleError(
      (text) =>
        text.includes("FORBIDDEN") ||
        text.includes("UNAUTHORIZED") ||
        text.includes("status of 403") ||
        text.includes("status of 401") ||
        text.includes("This action requires a tutor account") ||
        text.includes("Tutor access is required"),
    );

    const revokeRes = await trpcMutation(
      headContext,
      baseUrl,
      "admin.setUserCanTutor",
      { userId: revUserId, canTutor: false },
    );
    assert.equal(
      revokeRes.status,
      200,
      `Expected Head admin.setUserCanTutor(canTutor: false) HTTP 200, got ${revokeRes.status}: ${revokeRes.errorMessage}`,
    );
    assert.equal(revokeRes.data?.ok, true);
    assert.equal(revokeRes.data?.linked, false);

    // Verify DB state immediately.
    const revokedUserRow = await db.query(
      `SELECT "tutorAccessRevoked" FROM "User" WHERE id = $1`,
      [revUserId],
    );
    assert.equal(
      revokedUserRow.rows[0]?.tutorAccessRevoked,
      true,
      "User.tutorAccessRevoked must be true after admin.setUserCanTutor(false).",
    );
    const archivedTutorRow = await db.query(
      `SELECT status FROM "Tutor" WHERE id = $1`,
      [revTutorId],
    );
    assert.equal(
      archivedTutorRow.rows[0]?.status,
      "ARCHIVED",
      "Tutor.status must be ARCHIVED after admin.setUserCanTutor(false).",
    );

    // Open /dashboard tab must react live to SSE auth-revoked -> session-identity-invalidated
    // and redirect away from /dashboard to / without manual reload.
    await pageRDashboard.waitForURL((url) => url.pathname === "/", {
      timeout: 15_000,
    });
    disposeRRevokeErr();

    // Explicit re-navigation to /dashboard must still redirect to /.
    await expectRedirectPath(
      pageRDashboard,
      `${baseUrl}/dashboard`,
      "/",
      "revoked-R-/dashboard",
    );

    // Revoked tutor R must STILL be able to access /history and see their own record.
    await pageRDashboard.goto(`${baseUrl}/history`, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(new URL(pageRDashboard.url()).pathname, "/history");
    await pageRDashboard
      .locator("#tutor-history-title")
      .waitFor({ timeout: 15_000 });
    await pageRDashboard
      .locator("main#main-content")
      .getByText(revTutor.englishName)
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });

    monRDashboard.assertClean("auth-boundaries-revoked-dashboard");
    monRAccount.assertClean("auth-boundaries-revoked-account");
    await closeTrackedContext(ctxR);

    // -----------------------------------------------------------------------
    // 5. Live SSE Cross-Tab Updates (/api/schedule-events + BroadcastChannel)
    // -----------------------------------------------------------------------
    const calendarNoticeReason = `E2E SSE Notice ${runId}`;
    const existingCalRes = await db.query(
      `SELECT version, active FROM "ProgramCalendarDay" WHERE date = $1`,
      [calendarDate],
    );
    const initialCalendarVersion = existingCalRes.rows[0]?.version ?? 0;

    const aliceCtx = await createTrackedContext();
    const { page: tabA, mon: monTabA } = await openMonitoredPage(aliceCtx);
    await signInViaCredentialsApi(tabA, baseUrl, E2E_ACCOUNTS.tutorAlice);

    // Tab A opens /dashboard (Schedule tab) and elects itself SSE leader.
    const tabASsePromise = tabA.waitForResponse(
      (res) => res.url().includes("/api/schedule-events"),
      { timeout: 15_000 },
    );
    const tabAFpPromise = tabA.waitForResponse(
      (res) =>
        res.url().includes("/api/schedule-fingerprint") &&
        (res.status() === 200 || res.status() === 304),
      { timeout: 15_000 },
    );
    await tabA.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
    const [tabASseResp, tabAFpResp] = await Promise.all([
      tabASsePromise,
      tabAFpPromise,
    ]);
    assert.equal(
      tabASseResp.status(),
      200,
      `Expected Alice Tab A /api/schedule-events HTTP 200, got ${tabASseResp.status()}.`,
    );
    assert.match(
      tabASseResp.headers()["content-type"] ?? "",
      /text\/event-stream/i,
    );
    assert.ok(tabAFpResp.status() === 200 || tabAFpResp.status() === 304);
    await tabA.locator("#room-schedule").waitFor({ timeout: 15_000 });

    // Tab B opens /dashboard in the SAME context, sharing BroadcastChannel("shbs-schedule-poll-v1").
    const { page: tabB, mon: monTabB } = await openMonitoredPage(aliceCtx);
    const tabBFpPromise = tabB.waitForResponse(
      (res) =>
        res.url().includes("/api/schedule-fingerprint") &&
        (res.status() === 200 || res.status() === 304),
      { timeout: 15_000 },
    );
    await tabB.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
    await tabBFpPromise;
    await tabB.locator("#room-schedule").waitFor({ timeout: 15_000 });

    assert.equal(
      await tabA.getByText(calendarNoticeReason).count(),
      0,
      "Synthetic SSE calendar notice must not exist on Tab A before mutation.",
    );
    assert.equal(
      await tabB.getByText(calendarNoticeReason).count(),
      0,
      "Synthetic SSE calendar notice must not exist on Tab B before mutation.",
    );

    // Head saves a far-future ProgramCalendarDay NOTICE via real program.setCalendarDay mutation.
    const saveCalRes = await trpcMutation(
      headContext,
      baseUrl,
      "program.setCalendarDay",
      {
        date: calendarDate,
        endDate: calendarDate,
        reason: calendarNoticeReason,
        schedulingEffect: "NOTICE",
        expectedVersion: initialCalendarVersion,
      },
    );
    assert.equal(
      saveCalRes.status,
      200,
      `Expected Head program.setCalendarDay HTTP 200, got ${saveCalRes.status}: ${saveCalRes.errorMessage}`,
    );
    createdCalendarVersion =
      saveCalRes.data?.version ?? initialCalendarVersion + 1;

    // Wait for BOTH Tab A and Tab B to render the new notice LIVE without calling page.reload().
    await Promise.all([
      tabA
        .getByText(calendarNoticeReason)
        .first()
        .waitFor({ state: "visible", timeout: 15_000 }),
      tabB
        .getByText(calendarNoticeReason)
        .first()
        .waitFor({ state: "visible", timeout: 15_000 }),
    ]);

    // Clean up synthetic ProgramCalendarDay before closing Head context (also guarded in finally).
    const removeCalRes = await trpcMutation(
      headContext,
      baseUrl,
      "program.removeCalendarDay",
      {
        date: calendarDate,
        expectedVersion: createdCalendarVersion,
      },
    );
    assert.equal(
      removeCalRes.status,
      200,
      `Expected Head program.removeCalendarDay HTTP 200, got ${removeCalRes.status}: ${removeCalRes.errorMessage}`,
    );
    createdCalendarVersion = null;

    monTabA.assertClean("auth-boundaries-sse-tabA");
    monTabB.assertClean("auth-boundaries-sse-tabB");
    headMon.assertClean("auth-boundaries-role-head");
    await closeTrackedContext(aliceCtx);

    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "track1-auth-boundaries-and-sse",
    );
    throw error;
  } finally {
    if (createdCalendarVersion !== null && headContext) {
      await trpcMutation(headContext, baseUrl, "program.removeCalendarDay", {
        date: calendarDate,
        expectedVersion: createdCalendarVersion,
      }).catch(() => undefined);
    }
    for (const ctx of [...openContexts]) {
      await ctx.close().catch(() => undefined);
    }
    openContexts.clear();
  }
}
