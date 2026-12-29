import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  assertNoHorizontalOverflow,
  assertWcag22AaClean,
  attachPageMonitors,
  captureFailureArtifacts,
  loadIsolatedAxeSource,
  setLocaleAndThemeCookies,
  signInViaCredentialsApi,
} from "../browser.mjs";
import { DEMO_PASSWORD, E2E_ACCOUNTS } from "../fixtures.mjs";

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const MOBILE_VIEWPORT = { width: 375, height: 812 };

function pad3(n) {
  return String(n).padStart(3, "0");
}

/**
 * Wait for `<html lang data-theme>` to match the requested surface configuration
 * so every overflow and WCAG 2.2 AA check audits the intended locale and theme.
 */
async function configureAndVisit(
  context,
  page,
  baseUrl,
  route,
  { viewport, locale, theme, colorScheme },
) {
  await setLocaleAndThemeCookies(context, baseUrl, { locale, theme });
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  await page.goto(`${baseUrl}${route}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    ({ expectedLocale, expectedTheme }) =>
      document.documentElement.lang === expectedLocale &&
      document.documentElement.dataset.theme === expectedTheme,
    { expectedLocale: locale, expectedTheme: theme },
    { timeout: 15_000 },
  );
}

/**
 * Wait briefly for any active loading skeletons or `[aria-busy="true"]` regions
 * inside the primary landmark to finish settling before auditing.
 */
async function waitForMainSettled(page, mainSelector = "main") {
  await page.locator(mainSelector).first().waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    (sel) => {
      const root = document.querySelector(sel);
      if (!root) return false;
      return root.querySelector('[aria-busy="true"]') === null;
    },
    mainSelector,
    { timeout: 15_000 },
  );
}

async function auditSurface(page, label, axeSource) {
  await assertNoHorizontalOverflow(page, label);
  await assertWcag22AaClean(page, label, { axeSource });
}

async function assertNoOpenModalGate(page, label) {
  const openDialogCount = await page.locator("dialog[open]").count();
  assert.equal(
    openDialogCount,
    0,
    `[${label}] Expected zero open onboarding/policy modal dialogs, found ${openDialogCount}.`,
  );
}

async function maybeSaveScreenshot(page, filename, { fullPage = true } = {}) {
  const dir = process.env.SHBS_E2E_SCREENSHOT_DIR?.trim();
  if (!dir) return;
  await fsp.mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, filename),
    fullPage,
  });
}

/**
 * Seed worst-case adversarial records into the disposable E2E PostgreSQL database
 * without modifying any existing demo accounts (`alice`, `emma`, `admin`, etc.).
 */
async function seedAdversarialData(db, fixtures, runId) {
  const aliceRes = await db.query(
    `SELECT "passwordHash" FROM "User" WHERE email = $1 LIMIT 1`,
    [E2E_ACCOUNTS.tutorAlice.identifier],
  );
  const passwordHash = aliceRes.rows[0]?.passwordHash;
  assert.ok(
    passwordHash,
    "Expected seeded tutorAlice passwordHash for synthetic empty-student account.",
  );

  const emmaPolicyRes = await db.query(
    `SELECT slug, revision, snapshot, signature
     FROM "PolicyAcceptance"
     WHERE "userId" = $1 AND slug = 'tutee-policy'
     ORDER BY "acceptedAt" DESC
     LIMIT 1`,
    [fixtures.emmaId],
  );
  const emmaPolicy = emmaPolicyRes.rows[0];
  assert.ok(
    emmaPolicy,
    "Expected seeded tuteeEmma 'tutee-policy' PolicyAcceptance row.",
  );

  let activeTermId = fixtures.activeTermId;
  let activeSchoolYear = fixtures.activeSchoolYear;
  if (!activeTermId || !activeSchoolYear) {
    const termRes = await db.query(
      `SELECT id, "schoolYear" FROM "Term" WHERE active = true LIMIT 1`,
    );
    activeTermId = termRes.rows[0]?.id ?? activeTermId;
    activeSchoolYear =
      termRes.rows[0]?.schoolYear ?? activeSchoolYear ?? "26-27";
  }
  assert.ok(activeTermId, "Expected an active Term in the E2E database.");

  // 1. Adversarial long unspaced CJK+Latin User (65+ char name, 75+ char unbreakable email).
  const advUserId = `e2e-adv-user-${runId}`;
  const advUserEmail = `supercalifragilistic.unbreakable.adversarial.${runId}@subdomain.example.invalid`;
  const advUsername = `e2eadv${runId}`.toLowerCase();
  const advUserName =
    "超长无空格中文姓名SupercalifragilisticexpialidociousUnbreakableIdentifier测试用户";
  await db.query(
    `INSERT INTO "User" (
       id, email, username, name, "firstName", "lastName",
       role, "tuteeMember", "emailVerifiedAt", "mustChangePassword"
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'STUDENT'::"Role", true, NOW(), false)`,
    [
      advUserId,
      advUserEmail,
      advUsername,
      advUserName,
      "超长无空格中文名Supercalifragilisticexpialidocious",
      "UnbreakableIdentifier测试用户",
    ],
  );

  // 2. Adversarial long unspaced Room name.
  const advRoomId = `e2e-adv-room-${runId}`;
  const advRoomName = `超长无空格教室名SupercalifragilisticUnbreakableRoomIdentifier${runId}`;
  await db.query(
    `INSERT INTO "Room" (id, name, "programOrder", "patrolOrder", "restrictToAllowedSlots")
     VALUES ($1, $2, 999, 0, false)`,
    [advRoomId, advRoomName],
  );

  // 3. 105 Tutee rows in active term (first 3 with 65+ char unspaced CJK+Latin names & 75+ char emails).
  const tuteeIds = [];
  const tuteeNames = [];
  const tuteeEmails = [];
  const tuteeGrades = [];
  for (let i = 1; i <= 105; i += 1) {
    tuteeIds.push(`e2e-stress-tutee-${runId}-${pad3(i)}`);
    if (i <= 3) {
      tuteeNames.push(
        `超长无空格学习伙伴姓名SupercalifragilisticexpialidociousUnbreakableTutee${i}_${runId}`,
      );
      tuteeEmails.push(
        `supercalifragilistic.unbreakable.tutee.${i}.${runId}@longsubdomain.example.invalid`,
      );
    } else {
      tuteeNames.push(`E2E Stress Tutee ${pad3(i)} ${runId}`);
      tuteeEmails.push(`e2e-stress-tutee-${pad3(i)}-${runId}@example.invalid`);
    }
    tuteeGrades.push(String(9 + (i % 4)));
  }
  await db.query(
    `INSERT INTO "Tutee" (
       id, "englishName", email, "gradeLevel", "intakeTermId", status, "createdAt", "updatedAt"
     )
     SELECT id, name, email, grade, $5, 'ACTIVE'::"TuteeStatus", NOW(), NOW()
     FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[]) AS t(id, name, email, grade)`,
    [tuteeIds, tuteeNames, tuteeEmails, tuteeGrades, activeTermId],
  );

  // 4. 105 AuditLog rows with staggered descending timestamps and long unspaced top entries.
  const auditIds = [];
  const auditUserNames = [];
  const auditActions = [];
  const auditCreatedAts = [];
  const baseMs = Date.now();
  for (let i = 1; i <= 105; i += 1) {
    auditIds.push(`e2e-stress-audit-${runId}-${pad3(i)}`);
    if (i <= 3) {
      auditUserNames.push(
        `超长无空格审计管理员SupercalifragilisticexpialidociousUnbreakableActor${i}_${runId}`,
      );
      auditActions.push(
        `超长无空格审计动作SupercalifragilisticexpialidociousUnbreakableAuditActionPayload_${i}_${runId}`,
      );
    } else {
      auditUserNames.push(`E2E Stress Admin ${pad3(i)}`);
      auditActions.push(`E2E stress audit entry #${pad3(i)} (${runId})`);
    }
    auditCreatedAts.push(new Date(baseMs - (i - 1) * 1000).toISOString());
  }
  await db.query(
    `INSERT INTO "AuditLog" (
       id, kind, operation, "userName", action, entity, undone, "createdAt"
     )
     SELECT id, 'ACTION', 'e2e.stress', uname, act, 'E2EStress', false, ts
     FROM UNNEST($1::text[], $2::text[], $3::text[], $4::timestamptz[]) AS t(id, uname, act, ts)`,
    [auditIds, auditUserNames, auditActions, auditCreatedAts],
  );

  // 5. Fresh zero-record STUDENT user with verified email, complete AcademicProfile & PolicyAcceptance.
  const emptyStudentId = `e2e-empty-student-${runId}`;
  const emptyStudentEmail = `e2e-empty-student-${runId}@example.invalid`;
  const emptyStudentUsername = `e2eempty${runId}`.toLowerCase();
  await db.query(
    `INSERT INTO "User" (
       id, email, username, name, "firstName", "lastName",
       "passwordHash", role, "tuteeMember", "emailVerifiedAt", "mustChangePassword"
     )
     VALUES (
       $1, $2, $3, 'Empty Student', 'Empty', 'Student',
       $4, 'STUDENT'::"Role", true, NOW(), false
     )`,
    [emptyStudentId, emptyStudentEmail, emptyStudentUsername, passwordHash],
  );
  await db.query(
    `INSERT INTO "AcademicProfile" (
       "userId", status, "gradeLevel", "schoolYear", "confirmedAt", "reconfirmRequired"
     )
     VALUES ($1, 'REPORTED'::"AcademicStatus", 10, $2, NOW(), false)`,
    [emptyStudentId, activeSchoolYear],
  );
  await db.query(
    `INSERT INTO "PolicyAcceptance" (
       id, "userId", slug, revision, snapshot, signature, "acceptedAt"
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, 'Empty Student', NOW())`,
    [
      `e2e-empty-policy-${runId}`,
      emptyStudentId,
      emmaPolicy.slug,
      emmaPolicy.revision,
      JSON.stringify(emmaPolicy.snapshot),
    ],
  );

  return {
    advUserName,
    advUsername,
    advRoomName,
    firstAdversarialTuteeName: tuteeNames[0],
    firstAdversarialAuditActor: auditUserNames[0],
    emptyStudentAccount: {
      identifier: emptyStudentEmail,
      password: DEMO_PASSWORD,
    },
  };
}

/**
 * Track 4: Worst-case visual overflow, mobile 375px, EN/ZH, accent-theme &
 * color-scheme contrast, keyboard/focus-trap/skip-link contracts, and
 * WCAG 2.2 AA `axe-core` sweep across public, tutor, empty-student, and admin routes.
 */
export async function runVisualA11ySweepScenario({
  browser,
  baseUrl,
  db,
  fixtures,
  runId,
  axeSource,
}) {
  const resolvedAxeSource = axeSource ?? loadIsolatedAxeSource();
  const seeded = await seedAdversarialData(db, fixtures, runId);

  const contexts = [];
  const pages = [];

  try {
    // =========================================================================
    // Context 1: Anonymous Public Routes + Skip-Link / ThemeSwitcher / LanguageSwitcher
    // =========================================================================
    const anonCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    contexts.push(anonCtx);
    const anonPage = await anonCtx.newPage();
    pages.push(anonPage);
    const anonMon = attachPageMonitors(anonPage);

    // `/` — 1440 EN indigo (light)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await anonPage.locator("main#main-content h1").first().waitFor({
      timeout: 15_000,
    });
    await auditSurface(
      anonPage,
      "home-1440-en-indigo-light",
      resolvedAxeSource,
    );
    await maybeSaveScreenshot(anonPage, "home-desktop-en.png");

    // Keyboard & Skip-Link contract on `/`
    const homeSkipLink = anonPage
      .locator('a.skip-link[href="#main-content"]')
      .first();
    await homeSkipLink.waitFor({ state: "attached", timeout: 10_000 });
    await homeSkipLink.focus();
    const homeSkipBox = await homeSkipLink.boundingBox();
    assert.ok(
      homeSkipBox && homeSkipBox.width > 20 && homeSkipBox.height > 20,
      `Expected focused public skip link to become visible, got bounding box ${JSON.stringify(homeSkipBox)}.`,
    );
    await anonPage.keyboard.press("Enter");
    await anonPage.waitForFunction(
      () => {
        const target = document.getElementById("main-content");
        return Boolean(target && document.activeElement === target);
      },
      null,
      { timeout: 10_000 },
    );

    // Real ThemeSwitcher UI check on `/`
    const themeTrigger = anonPage
      .locator('button[aria-haspopup="dialog"][aria-label="Theme"]')
      .first();
    await themeTrigger.waitFor({ timeout: 10_000 });
    await themeTrigger.click();
    const themeDialog = anonPage
      .locator('[role="dialog"][aria-label="Theme"]')
      .first();
    await themeDialog.waitFor({ state: "visible", timeout: 10_000 });
    await anonPage.keyboard.press("Escape");
    await themeDialog.waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(
      await themeTrigger.evaluate((el) => document.activeElement === el),
      true,
      "Pressing Escape in ThemeSwitcher dialog must return focus to its trigger button.",
    );

    // Real LanguageSwitcher UI check on `/`
    const enLangSelect = anonPage
      .locator('select[aria-label="Language"]')
      .first();
    await enLangSelect.waitFor({ timeout: 10_000 });
    await enLangSelect.selectOption("zh");
    await anonPage.waitForFunction(
      () => document.documentElement.lang === "zh",
      null,
      { timeout: 15_000 },
    );
    const zhLangSelect = anonPage
      .locator('select[aria-label="语言"], select[aria-label="Language"]')
      .first();
    await zhLangSelect.waitFor({ timeout: 10_000 });
    await zhLangSelect.selectOption("en");
    await anonPage.waitForFunction(
      () => document.documentElement.lang === "en",
      null,
      { timeout: 15_000 },
    );

    // `/` — 375 ZH amber (dark)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await anonPage.locator("main#main-content h1").first().waitFor({
      timeout: 15_000,
    });
    await auditSurface(anonPage, "home-375-zh-amber-dark", resolvedAxeSource);

    // `/signin` — 1440 EN indigo (light)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/signin", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await anonPage.locator("#signin-identifier").waitFor({ timeout: 15_000 });
    await auditSurface(
      anonPage,
      "signin-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // `/signin` — 375 ZH amber (dark)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/signin", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await anonPage.locator("#signin-identifier").waitFor({ timeout: 15_000 });
    await auditSurface(anonPage, "signin-375-zh-amber-dark", resolvedAxeSource);

    // `/login` must permanently redirect (308) to `/signin` preserving query params.
    const loginRes = await anonPage.goto(
      `${baseUrl}/login?callbackUrl=%2Fdashboard`,
      { waitUntil: "domcontentloaded" },
    );
    assert.ok(
      loginRes && loginRes.status() === 200,
      `Expected /login to resolve cleanly via redirect to /signin, got HTTP ${loginRes?.status()}.`,
    );
    const loginRedirectResp = await loginRes
      .request()
      .redirectedFrom()
      ?.response();
    assert.equal(
      loginRedirectResp?.status(),
      308,
      "Expected /login to issue a permanent 308 redirect.",
    );
    const landedLoginUrl = new URL(anonPage.url());
    assert.equal(
      landedLoginUrl.pathname,
      "/signin",
      `Expected /login to redirect to /signin, landed on ${anonPage.url()}.`,
    );
    assert.equal(
      landedLoginUrl.searchParams.get("callbackUrl"),
      "/dashboard",
      `Expected /login redirect to preserve callbackUrl query param, got ${anonPage.url()}.`,
    );

    // `/tutee-signup` — 375 ZH amber (light)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/tutee-signup", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "light",
    });
    await anonPage
      .locator("#tutee-signup-subjects select")
      .first()
      .waitFor({ timeout: 15_000 });
    await anonPage.waitForFunction(
      () => {
        const btn = document.querySelector('main button[type="submit"]');
        return Boolean(
          btn &&
          !btn.hasAttribute("disabled") &&
          Number.parseFloat(getComputedStyle(btn).opacity) > 0.95,
        );
      },
      null,
      { timeout: 15_000 },
    );
    await auditSurface(
      anonPage,
      "tutee-signup-375-zh-amber-light",
      resolvedAxeSource,
    );
    // Trigger validation so FormPositionBar renders its mobile error-summary waypoints
    // and confirm WCAG 2.5.3 label-content-name-mismatch stays clean.
    await anonPage.locator('main button[type="submit"]').first().click();
    await anonPage
      .locator("[data-form-error-summary] [data-form-summary-waypoint]")
      .first()
      .waitFor({ timeout: 10_000 });
    await auditSurface(
      anonPage,
      "tutee-signup-validation-375-zh-amber-light",
      resolvedAxeSource,
    );

    // `/tutor-signup` — 375 EN indigo (dark)
    await configureAndVisit(anonCtx, anonPage, baseUrl, "/tutor-signup", {
      viewport: MOBILE_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "dark",
    });
    await anonPage
      .locator("#tutor-signup-subjects select")
      .first()
      .waitFor({ timeout: 15_000 });
    await anonPage.waitForFunction(
      () => {
        const btn = document.querySelector('main button[type="submit"]');
        return Boolean(
          btn &&
          !btn.hasAttribute("disabled") &&
          Number.parseFloat(getComputedStyle(btn).opacity) > 0.95,
        );
      },
      null,
      { timeout: 15_000 },
    );
    await auditSurface(
      anonPage,
      "tutor-signup-375-en-indigo-dark",
      resolvedAxeSource,
    );

    anonMon.assertClean("visual-a11y-anonymous");
    await anonCtx.close();

    // =========================================================================
    // Context 2: Tutor Alice (`/dashboard`)
    // =========================================================================
    const tutorCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    contexts.push(tutorCtx);
    const tutorPage = await tutorCtx.newPage();
    pages.push(tutorPage);
    const tutorMon = attachPageMonitors(tutorPage);

    await signInViaCredentialsApi(tutorPage, baseUrl, E2E_ACCOUNTS.tutorAlice);

    // `/dashboard` — 1440 EN indigo (light)
    await configureAndVisit(tutorCtx, tutorPage, baseUrl, "/dashboard", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await tutorPage.locator("main#main-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await waitForMainSettled(tutorPage, "main#main-content");
    await auditSurface(
      tutorPage,
      "dashboard-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // `/dashboard` — 375 ZH amber (dark)
    await configureAndVisit(tutorCtx, tutorPage, baseUrl, "/dashboard", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await tutorPage.locator("main#main-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await waitForMainSettled(tutorPage, "main#main-content");
    // NotificationBell must not mount a stuck aria-busy status region while closed.
    assert.equal(
      await tutorPage.locator('header [aria-busy="true"]').count(),
      0,
      "Closed NotificationBell must not render an aria-busy=true status region inside <header>.",
    );
    // Open NotificationBell under reducedMotion: "reduce" and verify useClampedPopover
    // stays within viewport gutters instead of clipping off the left edge.
    const bellSummary = tutorPage
      .locator(
        'header details summary[aria-label*="Notifications"], header details summary[aria-label*="通知"]',
      )
      .first();
    await bellSummary.click();
    const bellPopover = tutorPage
      .locator("header details[open] .popover-surface")
      .first();
    await bellPopover.waitFor({ state: "visible", timeout: 10_000 });
    await tutorPage.waitForFunction(
      () =>
        document.querySelector('header details[open] [aria-busy="true"]') ===
        null,
      null,
      { timeout: 10_000 },
    );
    await tutorPage.waitForTimeout(250);
    const bellBox = await bellPopover.boundingBox();
    assert.ok(
      bellBox && bellBox.x >= 14 && bellBox.x + bellBox.width <= 361,
      `Expected NotificationBell popover to remain clamped within 16px viewport gutters under reduced motion, got ${JSON.stringify(bellBox)}.`,
    );
    await tutorPage.keyboard.press("Escape");
    await bellPopover.waitFor({ state: "hidden", timeout: 10_000 });

    // Switch to the Rooms tab, verify the live dated schedule stays overflow-free
    // at 375px, then open Weekly Template with the adversarial ultra-long room
    // name and verify both Combined and Individual Room Schedules stay overflow-free.
    await tutorPage.getByRole("tab", { name: /^(?:教室|Rooms)$/ }).click();
    await waitForMainSettled(tutorPage, "#room-schedule");
    await assertNoHorizontalOverflow(
      tutorPage,
      "dashboard-room-schedule-dated-375-zh",
    );
    await tutorPage
      .locator("#room-schedule")
      .getByRole("button", { name: /每周模板|Weekly Template/i })
      .click();
    await tutorPage
      .locator("#room-schedule")
      .getByText(seeded.advRoomName)
      .first()
      .waitFor({ timeout: 15_000 });
    await assertNoHorizontalOverflow(
      tutorPage,
      "dashboard-room-schedule-combined-375-zh",
    );
    const advRoomPill = tutorPage
      .locator("#room-schedule button.choice-control")
      .filter({ hasText: seeded.advRoomName })
      .first();
    if ((await advRoomPill.getAttribute("aria-pressed")) !== "true") {
      await advRoomPill.click();
    }
    const individualTab = tutorPage
      .locator('#room-schedule [role="tab"]')
      .nth(1);
    await individualTab.click();
    await tutorPage
      .locator("#room-schedule h3")
      .filter({ hasText: seeded.advRoomName })
      .first()
      .waitFor({ timeout: 10_000 });
    await assertNoHorizontalOverflow(
      tutorPage,
      "dashboard-room-schedule-individual-375-zh",
    );

    await auditSurface(
      tutorPage,
      "dashboard-375-zh-amber-dark",
      resolvedAxeSource,
    );
    await maybeSaveScreenshot(tutorPage, "dashboard-375-zh.png");

    tutorMon.assertClean("visual-a11y-tutor-alice");
    await tutorCtx.close();

    // =========================================================================
    // Context 3: Fresh Zero-Record Student (`/student`, `/history`, `/my-account`)
    // =========================================================================
    const studentCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    contexts.push(studentCtx);
    const studentPage = await studentCtx.newPage();
    pages.push(studentPage);
    const studentMon = attachPageMonitors(studentPage);

    await signInViaCredentialsApi(
      studentPage,
      baseUrl,
      seeded.emptyStudentAccount,
    );

    const waitForStudentOverviewReady = async () => {
      await studentPage.locator("main#main-content h1.page-title").waitFor({
        timeout: 15_000,
      });
      await studentPage.waitForFunction(
        () => {
          const scheduleCard = document.querySelector(
            'main#main-content a[href="/student?view=schedule"]',
          );
          const requestsCard = document.querySelector(
            'main#main-content a[href="/student?view=requests"]',
          );
          if (!scheduleCard || !requestsCard) return false;
          return (
            !scheduleCard.textContent?.includes("—") &&
            !requestsCard.textContent?.includes("—")
          );
        },
        null,
        { timeout: 15_000 },
      );
      await waitForMainSettled(studentPage, "main#main-content");
    };

    // `/student` — 1440 EN indigo (light)
    await configureAndVisit(studentCtx, studentPage, baseUrl, "/student", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await waitForStudentOverviewReady();
    await assertNoOpenModalGate(studentPage, "student-1440-en-indigo-light");
    await auditSurface(
      studentPage,
      "student-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // `/student` — 375 ZH amber (dark)
    await configureAndVisit(studentCtx, studentPage, baseUrl, "/student", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await waitForStudentOverviewReady();
    await assertNoOpenModalGate(studentPage, "student-375-zh-amber-dark");
    await auditSurface(
      studentPage,
      "student-375-zh-amber-dark",
      resolvedAxeSource,
    );

    // `/history` — 375 EN indigo (light) — verifies empty states
    await configureAndVisit(studentCtx, studentPage, baseUrl, "/history", {
      viewport: MOBILE_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await studentPage.locator("main#main-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await studentPage
      .locator("main#main-content p.card")
      .filter({ hasText: /No tutee enrollment records/i })
      .first()
      .waitFor({ timeout: 15_000 });
    await studentPage
      .locator('section[aria-labelledby="tutor-history-title"]')
      .getByText(/No tutor records are linked to this account/i)
      .first()
      .waitFor({ timeout: 15_000 });
    await assertNoOpenModalGate(studentPage, "history-375-en-indigo-light");
    await auditSurface(
      studentPage,
      "history-375-en-indigo-light",
      resolvedAxeSource,
    );

    // Optional dev-run evidence screenshot for `/student` empty state at 375px EN
    if (process.env.SHBS_E2E_SCREENSHOT_DIR?.trim()) {
      await configureAndVisit(studentCtx, studentPage, baseUrl, "/student", {
        viewport: MOBILE_VIEWPORT,
        locale: "en",
        theme: "indigo",
        colorScheme: "light",
      });
      await waitForStudentOverviewReady();
      await assertNoOpenModalGate(studentPage, "student-375-en-screenshot");
      await assertNoHorizontalOverflow(
        studentPage,
        "student-375-en-screenshot",
      );
      await maybeSaveScreenshot(studentPage, "student-empty-375-en.png");
    }

    // `/my-account` — 1440 EN indigo (light)
    await configureAndVisit(studentCtx, studentPage, baseUrl, "/my-account", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await studentPage.locator("main#main-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await studentPage
      .locator('main#main-content [role="tablist"]')
      .first()
      .waitFor({ timeout: 15_000 });
    await waitForMainSettled(studentPage, "main#main-content");
    await assertNoOpenModalGate(studentPage, "my-account-1440-en-indigo-light");
    await auditSurface(
      studentPage,
      "my-account-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // `/my-account` — 375 ZH amber (dark)
    await configureAndVisit(studentCtx, studentPage, baseUrl, "/my-account", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await studentPage.locator("main#main-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await studentPage
      .locator('main#main-content [role="tablist"]')
      .first()
      .waitFor({ timeout: 15_000 });
    await waitForMainSettled(studentPage, "main#main-content");
    await assertNoOpenModalGate(studentPage, "my-account-375-zh-amber-dark");
    await auditSurface(
      studentPage,
      "my-account-375-zh-amber-dark",
      resolvedAxeSource,
    );

    studentMon.assertClean("visual-a11y-empty-student");
    await studentCtx.close();

    // =========================================================================
    // Context 4: Head Admin (`/admin`, `/admin/users`, `/admin/tutees`,
    //            `/admin/rooms`, `/admin/approvals`, `/admin/audit`)
    // =========================================================================
    const adminCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    contexts.push(adminCtx);
    const adminPage = await adminCtx.newPage();
    pages.push(adminPage);
    const adminMon = attachPageMonitors(adminPage);

    await signInViaCredentialsApi(adminPage, baseUrl, E2E_ACCOUNTS.headAdmin);

    // `/admin` — 1440 EN indigo (light) + Admin skip link contract
    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await adminPage.locator("main#admin-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    const adminSkipLink = adminPage
      .locator('a.skip-link[href="#admin-content"]')
      .first();
    await adminSkipLink.waitFor({ state: "attached", timeout: 10_000 });
    const adminMainTabIndex = await adminPage
      .locator("main#admin-content")
      .getAttribute("tabindex");
    assert.equal(
      adminMainTabIndex,
      "0",
      `Expected main#admin-content to carry tabindex="0", got "${adminMainTabIndex}".`,
    );
    await adminSkipLink.focus();
    const adminSkipBox = await adminSkipLink.boundingBox();
    assert.ok(
      adminSkipBox && adminSkipBox.width > 20 && adminSkipBox.height > 20,
      `Expected focused admin skip link to become visible, got ${JSON.stringify(adminSkipBox)}.`,
    );
    await adminPage.keyboard.press("Enter");
    await adminPage.waitForFunction(
      () => {
        const target = document.getElementById("admin-content");
        return Boolean(target && document.activeElement === target);
      },
      null,
      { timeout: 10_000 },
    );
    await auditSurface(
      adminPage,
      "admin-1440-en-indigo-light",
      resolvedAxeSource,
    );
    await maybeSaveScreenshot(adminPage, "admin-desktop-badges-en.png", {
      fullPage: false,
    });

    // Mobile 375px `AdminMobileNavigation` focus trap + Escape return focus
    await adminPage.setViewportSize(MOBILE_VIEWPORT);
    const menuTrigger = adminPage
      .locator(
        'button[aria-haspopup="dialog"][aria-label="Menu"], button[aria-haspopup="dialog"][aria-label="菜单"]',
      )
      .first();
    await menuTrigger.waitFor({ state: "visible", timeout: 10_000 });
    await menuTrigger.click();

    const mobileNavDialog = adminPage.locator("dialog[open]:modal").first();
    await mobileNavDialog.waitFor({ state: "visible", timeout: 10_000 });

    const assertFocusInsideMobileDialog = async (stepLabel) => {
      const inside = await adminPage.evaluate(() => {
        const dialog = document.querySelector("dialog[open]:modal");
        const active = document.activeElement;
        return Boolean(dialog && active && dialog.contains(active));
      });
      assert.equal(
        inside,
        true,
        `[AdminMobileNavigation] Focus escaped dialog[open]:modal at ${stepLabel}.`,
      );
    };

    await assertFocusInsideMobileDialog("initial-open");
    for (let i = 1; i <= 15; i += 1) {
      await adminPage.keyboard.press("Tab");
      await assertFocusInsideMobileDialog(`Tab #${i}`);
    }
    for (let i = 1; i <= 5; i += 1) {
      await adminPage.keyboard.press("Shift+Tab");
      await assertFocusInsideMobileDialog(`Shift+Tab #${i}`);
    }

    await adminPage.keyboard.press("Escape");
    await adminPage
      .locator("dialog[open]")
      .waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(
      await menuTrigger.evaluate((el) => document.activeElement === el),
      true,
      "Pressing Escape in AdminMobileNavigation must return focus to the Menu trigger button.",
    );

    // `/admin/users` (adversarial long User) — 1440 EN indigo (light) & 375 ZH amber (dark)
    const waitForAdminUsersReady = async () => {
      await adminPage.locator("main#admin-content h1.page-title").waitFor({
        timeout: 15_000,
      });
      const visibleUsersBody = adminPage.locator(
        "main#admin-content div.card:not([hidden]) tbody",
      );
      await visibleUsersBody
        .getByText(`@${seeded.advUsername}`)
        .first()
        .waitFor({ timeout: 15_000 });
      await visibleUsersBody
        .getByText(/Supercalifragilisticexpialidocious/)
        .first()
        .waitFor({ timeout: 15_000 });
    };

    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/users", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await waitForAdminUsersReady();
    await auditSurface(
      adminPage,
      "admin-users-1440-en-indigo-light",
      resolvedAxeSource,
    );

    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/users", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await waitForAdminUsersReady();
    await auditSurface(
      adminPage,
      "admin-users-375-zh-amber-dark",
      resolvedAxeSource,
    );

    // `/admin/tutees` (105+ Tutees + adversarial long names/emails)
    const waitForAdminTuteesLoaded = async () => {
      await adminPage.locator("main#admin-content h1.page-title").waitFor({
        timeout: 15_000,
      });
      await adminPage.waitForFunction(
        (needle) => {
          const tbody = document.querySelector(
            'main#admin-content tbody[aria-busy="false"]',
          );
          if (!tbody) return false;
          const rows = tbody.querySelectorAll("tr");
          return (
            rows.length >= 105 && (tbody.textContent ?? "").includes(needle)
          );
        },
        seeded.firstAdversarialTuteeName,
        { timeout: 20_000 },
      );
    };

    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/tutees", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await waitForAdminTuteesLoaded();
    await auditSurface(
      adminPage,
      "admin-tutees-1440-en-indigo-light",
      resolvedAxeSource,
    );

    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/tutees", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await waitForAdminTuteesLoaded();
    await auditSurface(
      adminPage,
      "admin-tutees-375-zh-amber-dark",
      resolvedAxeSource,
    );
    await maybeSaveScreenshot(adminPage, "admin-tutees-worstcase-375-zh.png");

    // Zero-match search empty state on `/admin/tutees` (375 ZH)
    const tuteeSearchInput = adminPage
      .locator('main#admin-content input[type="search"]')
      .first();
    await tuteeSearchInput.waitFor({ timeout: 10_000 });
    await tuteeSearchInput.fill("__e2e_zero_matches__");
    await adminPage
      .locator("main#admin-content tbody")
      .getByText(/没有匹配搜索条件的学习伙伴|No tutees match your search/i)
      .first()
      .waitFor({ timeout: 10_000 });
    await auditSurface(
      adminPage,
      "admin-tutees-zero-match-375-zh-amber-dark",
      resolvedAxeSource,
    );
    await tuteeSearchInput.fill("");

    // `/admin/rooms` (adversarial long Room name) — 375 EN indigo (light)
    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/rooms", {
      viewport: MOBILE_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await adminPage.locator("main#admin-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await adminPage
      .locator("main#admin-content")
      .getByText(seeded.advRoomName)
      .first()
      .waitFor({ timeout: 15_000 });
    await auditSurface(
      adminPage,
      "admin-rooms-375-en-indigo-light",
      resolvedAxeSource,
    );
    if (process.env.SHBS_E2E_SCREENSHOT_DIR?.trim()) {
      await adminPage
        .locator("main#admin-content")
        .getByText(seeded.advRoomName)
        .first()
        .scrollIntoViewIfNeeded();
      await maybeSaveScreenshot(adminPage, "admin-rooms-worstcase-375-en.png", {
        fullPage: false,
      });
    }

    // `/admin/approvals` — 375 ZH amber (dark) + `?status=CANCELLED` empty state
    const waitForApprovalsSettled = async () => {
      await adminPage.locator("main#admin-content h1.page-title").waitFor({
        timeout: 15_000,
      });
      await adminPage.waitForFunction(
        () => {
          const main = document.querySelector("main#admin-content");
          if (!main) return false;
          const hasCards = main.querySelector("article") !== null;
          const text = main.textContent ?? "";
          const hasEmpty =
            text.includes("没有符合筛选条件的申请") ||
            text.includes("No requests match these filters");
          return hasCards || hasEmpty;
        },
        null,
        { timeout: 15_000 },
      );
    };

    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/approvals", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await waitForApprovalsSettled();
    await auditSurface(
      adminPage,
      "admin-approvals-375-zh-amber-dark",
      resolvedAxeSource,
    );

    await configureAndVisit(
      adminCtx,
      adminPage,
      baseUrl,
      "/admin/approvals?status=CANCELLED",
      {
        viewport: MOBILE_VIEWPORT,
        locale: "zh",
        theme: "amber",
        colorScheme: "dark",
      },
    );
    await waitForApprovalsSettled();
    const cancelledRes = await db.query(
      `SELECT COUNT(*)::int AS cnt FROM "ApprovalRequest" WHERE state = 'CANCELLED'`,
    );
    if ((cancelledRes.rows[0]?.cnt ?? 0) === 0) {
      await adminPage
        .locator("main#admin-content")
        .getByText(/没有符合筛选条件的申请|No requests match these filters/i)
        .first()
        .waitFor({ timeout: 10_000 });
    }
    await auditSurface(
      adminPage,
      "admin-approvals-cancelled-375-zh-amber-dark",
      resolvedAxeSource,
    );

    // `/admin/audit` (105+ AuditLog rows) — 1440 EN indigo (light) + cursor pagination
    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/audit", {
      viewport: DESKTOP_VIEWPORT,
      locale: "en",
      theme: "indigo",
      colorScheme: "light",
    });
    await adminPage.locator("main#admin-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await adminPage.waitForFunction(
      (needle) => {
        const tbody = document.querySelector("main#admin-content table tbody");
        if (!tbody) return false;
        const rows = tbody.querySelectorAll("tr");
        return (
          rows.length === 100 && (tbody.textContent ?? "").includes(needle)
        );
      },
      seeded.firstAdversarialAuditActor,
      { timeout: 20_000 },
    );

    const auditFirstRowPage1 = await adminPage
      .locator("main#admin-content table tbody tr")
      .first()
      .innerText();
    await auditSurface(
      adminPage,
      "admin-audit-page1-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // Click Next (`Older` in EN) pagination button to verify cursor pagination
    const nextAuditBtn = adminPage
      .locator("main#admin-content")
      .getByRole("button", { name: /^Older$/i });
    const prevAuditBtn = adminPage
      .locator("main#admin-content")
      .getByRole("button", { name: /^Newer$/i });
    await nextAuditBtn.waitFor({ timeout: 10_000 });
    assert.equal(
      await nextAuditBtn.isDisabled(),
      false,
      "Expected Older/Next audit pagination button to be enabled with 105+ rows.",
    );
    await Promise.all([
      adminPage.waitForResponse(
        (res) =>
          res.request().method() === "GET" &&
          res.url().includes("admin.auditLogPage") &&
          res.status() === 200,
        { timeout: 15_000 },
      ),
      nextAuditBtn.click(),
    ]);
    await adminPage.waitForFunction(
      (prevText) => {
        const firstRow = document.querySelector(
          "main#admin-content table tbody tr",
        );
        const rows = document.querySelectorAll(
          "main#admin-content table tbody tr",
        );
        if (!firstRow || rows.length < 5) return false;
        const buttons = Array.from(
          document.querySelectorAll("main#admin-content button"),
        );
        const newerBtn = buttons.find(
          (btn) => btn.textContent?.trim() === "Newer",
        );
        const settledButtons = buttons
          .filter((btn) => !btn.disabled)
          .every(
            (btn) => Number.parseFloat(getComputedStyle(btn).opacity) > 0.95,
          );
        return (
          firstRow.innerText !== prevText &&
          Boolean(newerBtn && !newerBtn.disabled) &&
          settledButtons
        );
      },
      auditFirstRowPage1,
      { timeout: 15_000 },
    );
    assert.equal(
      await prevAuditBtn.isDisabled(),
      false,
      "Expected Newer/Previous audit pagination button to become enabled on page 2.",
    );
    await auditSurface(
      adminPage,
      "admin-audit-page2-1440-en-indigo-light",
      resolvedAxeSource,
    );

    // `/admin/tutors` (ZH) — WCAG 2.5.3 label-content-name-mismatch regression check
    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/tutors", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await adminPage.locator("main#admin-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await waitForMainSettled(adminPage, "main#admin-content");
    await auditSurface(
      adminPage,
      "admin-tutors-375-zh-amber-dark",
      resolvedAxeSource,
    );

    // `/admin/program` (ZH 375px) — ProgramPublicQrLinks WCAG 2.5.3 regression check
    await configureAndVisit(adminCtx, adminPage, baseUrl, "/admin/program", {
      viewport: MOBILE_VIEWPORT,
      locale: "zh",
      theme: "amber",
      colorScheme: "dark",
    });
    await adminPage.locator("main#admin-content h1.page-title").waitFor({
      timeout: 15_000,
    });
    await adminPage
      .locator('a[download^="shbs-tutor-qr-"]')
      .first()
      .scrollIntoViewIfNeeded();
    await auditSurface(
      adminPage,
      "admin-program-qr-375-zh-amber-dark",
      resolvedAxeSource,
    );

    adminMon.assertClean("visual-a11y-head-admin");
    await adminCtx.close();

    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "visual-a11y-sweep",
    );
    throw error;
  } finally {
    for (const ctx of contexts) {
      await ctx.close().catch(() => undefined);
    }
  }
}
