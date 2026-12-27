import assert from "node:assert/strict";
import {
  attachPageMonitors,
  captureFailureArtifacts,
  setLocaleAndThemeCookies,
  signInViaCredentialsApi,
} from "../browser.mjs";
import { E2E_ACCOUNTS } from "../fixtures.mjs";

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const RAW_ERROR_LEAK_RE =
  /Unexpected token|is not valid JSON|Unable to transform response|Failed to fetch|Unknown error|<!doctype/i;

function makeCaddy503Html() {
  return {
    status: 503,
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><body><h1>503 Service Unavailable</h1></body></html>",
  };
}

/**
 * Track 5: Multi-User Real-Time SSE Sync, Double-Submit Guards, Navigation & Deep-Link
 * Auth Redirects, Live EN/ZH Locale Switching Mid-Form, and Offline/5xx Recovery (Post-#1553).
 */
export async function runWorkflowsChaosScenario({
  browser,
  baseUrl,
  db,
  runId,
}) {
  const openContexts = new Set();
  const pages = [];

  const createTrackedContext = async (opts = {}) => {
    const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT, ...opts });
    openContexts.add(ctx);
    return ctx;
  };
  const closeTrackedContext = async (ctx) => {
    openContexts.delete(ctx);
    await ctx.close();
  };
  const openMonitoredPage = async (ctx) => {
    const page = await ctx.newPage();
    pages.push(page);
    return { page, mon: attachPageMonitors(page) };
  };

  try {
    // -------------------------------------------------------------------------
    // 5A. Real-Time SSE Sync: Multi-Tab Lock Failover, Live Approvals/Nav Badge,
    //     Live Messages & Live NotificationBell (Zero Manual Reload)
    // -------------------------------------------------------------------------
    {
      const aliceCtx = await createTrackedContext();
      const carolCtx = await createTrackedContext();
      const morganCtx = await createTrackedContext();
      {
        const { page: aliceTab1, mon: aliceMon1 } =
          await openMonitoredPage(aliceCtx);
        const { page: carolPage, mon: carolMon } =
          await openMonitoredPage(carolCtx);
        const { page: morganPage, mon: morganMon } =
          await openMonitoredPage(morganCtx);

        await Promise.all([
          signInViaCredentialsApi(aliceTab1, baseUrl, E2E_ACCOUNTS.tutorAlice),
          signInViaCredentialsApi(
            carolPage,
            baseUrl,
            E2E_ACCOUNTS.coordinatorCarol,
          ),
          signInViaCredentialsApi(morganPage, baseUrl, E2E_ACCOUNTS.adminMorgan),
        ]);

        // 1) Multi-tab Web Lock SSE failover: Tab 1 (Leader) closes -> Tab 2 takes over cleanly.
        await aliceTab1.goto(`${baseUrl}/dashboard#tutor-schedule`, {
          waitUntil: "domcontentloaded",
        });
        await aliceTab1.waitForFunction(
          async () => {
            const state = await navigator.locks.query();
            return state.held.some(
              (l) => l.name === "shbs-schedule-sse-leader-v1",
            );
          },
          { timeout: 10_000 },
        );

        const { page: aliceTab2, mon: aliceMon2 } =
          await openMonitoredPage(aliceCtx);
        await aliceTab2.goto(`${baseUrl}/dashboard#tutor-schedule`, {
          waitUntil: "domcontentloaded",
        });
        await aliceTab2.locator("h1").first().waitFor({ timeout: 10_000 });

        // Close Tab 1 completely to prove Tab 2 cleanly takes over Web Lock SSE leadership.
        await aliceTab1.close();
        await aliceTab2.waitForFunction(
          async () => {
            const state = await navigator.locks.query();
            return state.held.some(
              (l) => l.name === "shbs-schedule-sse-leader-v1",
            );
          },
          { timeout: 10_000 },
        );

        // 2) Live Approvals + Sidebar Pending Count + NotificationBell (without manual reload)
        await morganPage.goto(`${baseUrl}/admin/approvals`, {
          waitUntil: "domcontentloaded",
        });
        await morganPage.locator("h1").first().waitFor({ timeout: 10_000 });
        await morganPage.waitForFunction(
          async () => {
            const state = await navigator.locks.query();
            return state.held.some(
              (l) => l.name === "shbs-schedule-sse-leader-v1",
            );
          },
          { timeout: 10_000 },
        );

        const slotLabel = `E2eChaos5-Slot-${runId}`;
        await carolPage.goto(`${baseUrl}/admin/time-slots`, {
          waitUntil: "domcontentloaded",
        });
        const addSlotBtn = carolPage
          .getByRole("button", { name: /^Add Slot$/ })
          .first();
        await addSlotBtn.waitFor({ timeout: 10_000 });
        await addSlotBtn.click();
        const addDialog = carolPage
          .locator("dialog[open]")
          .filter({ hasText: "Add Slot" })
          .first();
        await addDialog.waitFor({ timeout: 10_000 });
        await addDialog.getByLabel("Label").fill(slotLabel);
        await addDialog.getByLabel("Day").selectOption("6");
        await addDialog.getByLabel("Start").fill("14:00");
        await addDialog.getByLabel("End").fill("15:00");

        const disposeExpected = carolMon.allowExpectedConsoleError(
          (text) =>
            text.includes("admin.createTimeSlot") &&
            (text.includes("Submitted for management approval") ||
              text.includes("PRECONDITION_FAILED")),
          { maxMatches: 1 },
        );
        await addDialog.getByRole("button", { name: /^Add Slot$/ }).click();
        await addDialog
          .locator('a[href*="/admin/approvals?request="]')
          .first()
          .waitFor({ timeout: 10_000 });
        disposeExpected();

        // Morgan's /admin/approvals MUST show the new queued request LIVE without reload!
        await morganPage
          .getByText(slotLabel)
          .first()
          .waitFor({ timeout: 10_000 });

        // Cleanly reject the synthetic queued request inline on the card so DB stays spotless.
        const approvalCard = morganPage
          .locator("article, section, li, div")
          .filter({ hasText: slotLabel })
          .filter({
            has: morganPage.getByRole("button", {
              name: /^Reject with Feedback$/,
            }),
          })
          .last();
        await approvalCard.locator("textarea").first().fill("E2E chaos cleanup");
        const rejectBtn = approvalCard
          .getByRole("button", { name: /^Reject with Feedback$/ })
          .first();
        await Promise.all([
          morganPage.waitForResponse(
            (res) =>
              res.request().method() === "POST" &&
              res.url().includes("approval.decide"),
          ),
          rejectBtn.click(),
        ]);
        await rejectBtn.waitFor({ state: "detached", timeout: 10_000 });

        // 3) Live Direct Messaging + NotificationBell push (without manual reload)
        await carolPage.goto(`${baseUrl}/admin/messages`, {
          waitUntil: "domcontentloaded",
        });
        await carolPage.locator("h1").first().waitFor({ timeout: 10_000 });
        await carolPage.waitForFunction(
          async () => {
            const state = await navigator.locks.query();
            return state.held.some(
              (l) => l.name === "shbs-schedule-sse-leader-v1",
            );
          },
          { timeout: 10_000 },
        );

        const carolBell = carolPage
          .locator('summary[aria-label*="Notification"]')
          .first();
        await carolBell.waitFor({ timeout: 10_000 });
        await carolPage.waitForTimeout(300);
        const beforeBellLabel = (await carolBell.getAttribute("aria-label")) ?? "";
        const beforeUnread = Number(beforeBellLabel.match(/(\d+)/)?.[1] ?? "0");

        const msgText = `E2eChaos5 live ping ${runId}`;
        await aliceTab2.goto(`${baseUrl}/messages`, {
          waitUntil: "domcontentloaded",
        });
        await aliceTab2.locator("textarea").first().waitFor({ timeout: 10_000 });
        // Select Carol as recipient
        const carolOption = aliceTab2
          .locator("label")
          .filter({ hasText: /Carol Wang/i })
          .first();
        await carolOption.waitFor({ timeout: 10_000 });
        await carolOption.click();
        await aliceTab2.locator("textarea").first().fill(msgText);
        await aliceTab2
          .getByRole("button", { name: /^Send/i })
          .first()
          .click();
        await aliceTab2.getByText(msgText).first().waitFor({ timeout: 10_000 });

        // Carol's /admin/messages MUST receive the message AND increment NotificationBell LIVE within 8s!
        await carolPage.getByText(msgText).first().waitFor({ timeout: 8_000 });
        await carolPage.waitForFunction(
          (prev) => {
            const el = document.querySelector(
              'summary[aria-label*="Notification"]',
            );
            const txt = el?.getAttribute("aria-label") ?? "";
            const count = Number(txt.match(/(\d+)/)?.[1] ?? "0");
            return count > prev;
          },
          beforeUnread,
          { timeout: 8_000 },
        );

        aliceMon1.assertClean("5A-alice1");
        aliceMon2.assertClean("5A-alice2");
        carolMon.assertClean("5A-carol");
        morganMon.assertClean("5A-morgan");
        await Promise.all([
          closeTrackedContext(aliceCtx),
          closeTrackedContext(carolCtx),
          closeTrackedContext(morganCtx),
        ]);
      }
    }

    // -------------------------------------------------------------------------
    // 5B. Double-Submit Same-Tick Chaos Under Latency (/admin/meetings & /admin/rooms)
    // -------------------------------------------------------------------------
    {
      const chairCtx = await createTrackedContext();
      {
        const { page, mon } = await openMonitoredPage(chairCtx);
        await signInViaCredentialsApi(page, baseUrl, E2E_ACCOUNTS.headAdmin);

        // 1) /admin/meetings same-tick double submit under 600ms delay -> exactly 1 TutorMeeting row
        const meetingTitle = `E2eChaos5-Meeting-${runId}`;
        let meetingPostCount = 0;
        let meetingBatchSize = 0;
        await page.route("**/api/trpc/**admin.createMeeting**", async (route) => {
          if (route.request().method() === "POST") {
            meetingPostCount += 1;
            const url = new URL(route.request().url());
            const procs = url.pathname
              .split("/api/trpc/")[1]
              ?.split(",")
              .filter((p) => p === "admin.createMeeting") ?? [];
            meetingBatchSize += procs.length;
            await new Promise((r) => setTimeout(r, 600));
          }
          await route.continue().catch(() => undefined);
        });

        await page.goto(`${baseUrl}/admin/meetings`, {
          waitUntil: "domcontentloaded",
        });
        const meetingForm = page.locator("main form").first();
        const titleInput = meetingForm.getByLabel("Meeting title").first();
        await titleInput.waitFor({ timeout: 10_000 });
        await titleInput.fill(meetingTitle);

        const createMeetingBtn = meetingForm
          .getByRole("button", { name: /^Create$/i })
          .first();
        const meetingResPromise = page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            res.url().includes("admin.createMeeting"),
          { timeout: 10_000 },
        );
        await createMeetingBtn.evaluate((el) => {
          el.click();
          el.click();
          el.click();
        });
        const meetingRes = await meetingResPromise;
        assert.equal(
          meetingRes.status(),
          200,
          `Expected 200 from admin.createMeeting, got ${meetingRes.status()}`,
        );

        await page.getByText(meetingTitle).first().waitFor({ timeout: 10_000 });
        assert.equal(meetingPostCount, 1, "Expected exactly 1 createMeeting POST");
        assert.equal(
          meetingBatchSize,
          1,
          `Expected 1 batched admin.createMeeting call, got ${meetingBatchSize}`,
        );
        const meetingRows = await db.query(
          `SELECT id FROM "TutorMeeting" WHERE title = $1`,
          [meetingTitle],
        );
        assert.equal(
          meetingRows.rowCount,
          1,
          `Expected 1 TutorMeeting row for "${meetingTitle}", found ${meetingRows.rowCount}`,
        );
        await page.unroute("**/api/trpc/**admin.createMeeting**");

        // 2) /admin/rooms same-tick double submit under 600ms delay -> 1 Room row & 0 error alerts
        const roomName = `E2eChaos5-Room-${runId}`;
        let roomBatchSize = 0;
        await page.route("**/api/trpc/**admin.createRoom**", async (route) => {
          if (route.request().method() === "POST") {
            const url = new URL(route.request().url());
            const procs = url.pathname
              .split("/api/trpc/")[1]
              ?.split(",")
              .filter((p) => p === "admin.createRoom") ?? [];
            roomBatchSize += procs.length;
            await new Promise((r) => setTimeout(r, 600));
          }
          await route.continue().catch(() => undefined);
        });

        await page.goto(`${baseUrl}/admin/rooms`, {
          waitUntil: "domcontentloaded",
        });
        const roomForm = page.locator("main form").first();
        const roomNameInput = roomForm.getByLabel(/New room name/i).first();
        await roomNameInput.waitFor({ timeout: 10_000 });
        await roomNameInput.fill(roomName);
        const addRoomBtn = roomForm
          .getByRole("button", { name: /^Add Room$/i })
          .first();
        const roomResPromise = page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            res.url().includes("admin.createRoom"),
          { timeout: 10_000 },
        );
        await addRoomBtn.evaluate((el) => {
          el.click();
          el.click();
        });
        const roomRes = await roomResPromise;
        assert.equal(
          roomRes.status(),
          200,
          `Expected 200 from admin.createRoom, got ${roomRes.status()}`,
        );
        await page.getByText(roomName).first().waitFor({ timeout: 10_000 });
        assert.equal(
          roomBatchSize,
          1,
          `Expected 1 batched admin.createRoom call, got ${roomBatchSize}`,
        );
        const roomRows = await db.query(
          `SELECT id FROM "Room" WHERE name = $1`,
          [roomName],
        );
        assert.equal(roomRows.rowCount, 1);
        const alerts = await page.locator('[role="alert"]').allInnerTexts();
        assert.deepEqual(
          alerts.filter((s) => s.trim().length > 0),
          [],
          `Unexpected alert after double-clicked Add Room: ${alerts.join(" | ")}`,
        );
        await page.unroute("**/api/trpc/**admin.createRoom**");

        mon.assertClean("5B-chair");
        await closeTrackedContext(chairCtx);
      }
    }

    // -------------------------------------------------------------------------
    // 5C. Navigation (/student Back Trap, /dashboard Open-Dialog Back),
    //     Deep-Link Redirects (#fragment, %2F, stripped token/reason),
    //     and Voluntary Cross-Tab Sign-Out
    // -------------------------------------------------------------------------
    {
      // 1) Student Back-button trap regression
      const emmaCtx = await createTrackedContext();
      {
        const { page, mon } = await openMonitoredPage(emmaCtx);
        await signInViaCredentialsApi(page, baseUrl, E2E_ACCOUNTS.tuteeEmma);

        await page.goto(`${baseUrl}/about`, { waitUntil: "domcontentloaded" });
        await page.goto(`${baseUrl}/student`, { waitUntil: "domcontentloaded" });
        const reqTab = page.locator('a[href="/student?view=requests"]').first();
        await reqTab.waitFor({ timeout: 10_000 });
        await reqTab.click();
        await page.waitForURL((u) => u.searchParams.get("view") === "requests", {
          timeout: 10_000,
        });

        await page.goBack({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(800);
        const backUrl = new URL(page.url());
        assert.equal(
          backUrl.pathname,
          "/student",
          `Expected /student after Back, got ${page.url()}`,
        );
        assert.equal(
          backUrl.searchParams.get("view"),
          null,
          `Student Back trap regressed: URL bounced back to ${page.url()}`,
        );
        mon.assertClean("5C-student-back");
        await closeTrackedContext(emmaCtx);
      }

      // 2) Deep-link redirect hygiene + #fragment + %2F preservation + open-dialog Back + cross-tab signout
      const bobCtx = await createTrackedContext();
      {
        const { page: tabA, mon: monA } = await openMonitoredPage(bobCtx);

        // Signed-out visit with spoofed reason + sensitive token + %2F query + #fragment
        await tabA.goto(
          `${baseUrl}/dashboard?reason=password-changed&token=secret123&search=A%2FB#tutor-preferences`,
          { waitUntil: "domcontentloaded" },
        );
        await tabA.waitForURL((u) => u.pathname === "/signin", {
          timeout: 10_000,
        });
        const signinUrl = new URL(tabA.url());
        assert.equal(
          signinUrl.searchParams.get("reason"),
          null,
          "Middleware must NOT copy original reason param onto /signin.",
        );
        assert.equal(
          signinUrl.searchParams.get("token"),
          null,
          "Middleware must NOT copy original token param onto /signin.",
        );
        const cb = signinUrl.searchParams.get("callbackUrl") ?? "";
        assert.equal(
          cb.includes("secret123"),
          false,
          `callbackUrl must strip token param, got "${cb}"`,
        );

        // Sign in through real SignInForm -> verify %2F and #tutor-preferences survive!
        await tabA
          .locator("#signin-identifier")
          .fill(E2E_ACCOUNTS.tutorBob.identifier);
        await tabA
          .locator("#signin-password")
          .fill(E2E_ACCOUNTS.tutorBob.password);
        await Promise.all([
          tabA.waitForURL((u) => u.pathname === "/dashboard", {
            timeout: 15_000,
          }),
          tabA.locator('form button[type="submit"]').first().click(),
        ]);
        const landed = new URL(tabA.url());
        assert.equal(landed.pathname, "/dashboard");
        assert.equal(landed.searchParams.get("search"), "A/B");
        assert.equal(landed.searchParams.get("token"), null);
        assert.equal(landed.hash, "#tutor-preferences");

        // Open-dialog Back sync on /dashboard
        await tabA.goto(`${baseUrl}/dashboard#tutor-pairings`, {
          waitUntil: "domcontentloaded",
        });
        const prefsTab = tabA.getByRole("tab", { name: /Preferences/i }).first();
        await prefsTab.waitFor({ timeout: 10_000 });
        await prefsTab.click();
        await tabA.waitForURL((u) => u.hash === "#tutor-preferences", {
          timeout: 10_000,
        });
        const availBtn = tabA
          .getByRole("button", { name: /availability/i })
          .first();
        await availBtn.waitFor({ timeout: 10_000 });
        await availBtn.click();
        await tabA.locator("dialog[open]").first().waitFor({ timeout: 10_000 });

        await tabA.goBack();
        await tabA.keyboard.press("Escape");
        await tabA
          .locator("dialog[open]")
          .waitFor({ state: "detached", timeout: 10_000 });
        assert.equal(new URL(tabA.url()).hash, "#tutor-pairings");
        const pairingsTab = tabA.getByRole("tab", { name: /Pairings/i }).first();
        assert.equal(
          await pairingsTab.getAttribute("aria-selected"),
          "true",
          "Closing dialog after Back must keep Pairings tab synced with #tutor-pairings.",
        );

        // Voluntary cross-tab Sign-Out: Tab B idle on /dashboard (SSE live), Tab A clicks real Sign Out!
        const { page: tabB, mon: monB } = await openMonitoredPage(bobCtx);
        await tabB.goto(`${baseUrl}/dashboard#tutor-schedule`, {
          waitUntil: "domcontentloaded",
        });
        await tabB.locator("h1").first().waitFor({ timeout: 10_000 });
        await tabB.waitForFunction(
          async () => {
            const state = await navigator.locks.query();
            return state.held.some(
              (l) => l.name === "shbs-schedule-sse-leader-v1",
            );
          },
          { timeout: 10_000 },
        );

        await tabA.goto(`${baseUrl}/my-account`, {
          waitUntil: "domcontentloaded",
        });
        const accountMenu = tabA
          .locator("header details summary")
          .filter({ hasText: /Bob/i })
          .first();
        await accountMenu.waitFor({ timeout: 10_000 });
        await accountMenu.click();
        const signOutBtn = tabA
          .getByRole("button", { name: /Sign Out/i })
          .first();
        await signOutBtn.waitFor({ timeout: 10_000 });
        const disposeAuthErrA = monA.allowExpectedConsoleError(
          (text) =>
            text.includes("UNAUTHORIZED") || text.includes("status of 401"),
        );
        const disposeAuthErrB = monB.allowExpectedConsoleError(
          (text) =>
            text.includes("UNAUTHORIZED") || text.includes("status of 401"),
        );
        await Promise.all([
          tabA.waitForURL((u) => u.pathname === "/", { timeout: 15_000 }),
          signOutBtn.click(),
        ]);

        // Tab B MUST auto-invalidate and redirect away from /dashboard without user touching Tab B!
        await tabB.waitForURL((u) => u.pathname.startsWith("/signin"), {
          timeout: 10_000,
        });
        disposeAuthErrA();
        disposeAuthErrB();

        monA.assertClean("5C-bobA");
        monB.assertClean("5C-bobB");
        await closeTrackedContext(bobCtx);
      }
    }

    // -------------------------------------------------------------------------
    // 5D. Live EN <-> ZH Switching Mid-Form & First-Keystroke Capture Regression
    // -------------------------------------------------------------------------
    {
      const anonCtx = await createTrackedContext();
      {
        await setLocaleAndThemeCookies(anonCtx, baseUrl, { locale: "en" });
        const { page, mon } = await openMonitoredPage(anonCtx);
        await page.goto(`${baseUrl}/tutee-signup`, {
          waitUntil: "domcontentloaded",
        });

        const firstNameInput = page.locator('input[name="firstName"]').first();
        await firstNameInput.waitFor({ timeout: 15_000 });
        await page.waitForFunction(() => {
          const fs = document.querySelector("form fieldset");
          return fs && !fs.hasAttribute("disabled");
        });

        // First-keystroke capture regression: typing "Alice" must NOT drop "A"!
        await firstNameInput.click();
        await page.keyboard.type("Alice");
        assert.equal(
          await firstNameInput.inputValue(),
          "Alice",
          "First keystroke on /tutee-signup must not be swallowed.",
        );

        // Enter non-Latin name + blur -> invalid state; read & check policy agreement
        await firstNameInput.fill("李华");
        await firstNameInput.blur();
        assert.equal(await firstNameInput.getAttribute("aria-invalid"), "true");

        const policyBtn = page
          .locator("form button")
          .filter({ hasText: /policy/i })
          .first();
        await policyBtn.click();
        const policyDialog = page.locator("dialog[open]").first();
        await policyDialog.waitFor({ timeout: 10_000 });
        await policyDialog.evaluate((dlg) => {
          const scroller =
            dlg.querySelector('[role="region"]') ??
            dlg.querySelector("[data-scroll-viewport]") ??
            dlg;
          scroller.scrollTop = scroller.scrollHeight;
          scroller.dispatchEvent(new Event("scroll"));
        });
        await policyDialog
          .getByRole("button", { name: /^I've read this$/i })
          .first()
          .click();
        await policyDialog.waitFor({ state: "detached", timeout: 10_000 });

        const agreeCheckbox = page
          .locator('form input[type="checkbox"]')
          .last();
        await agreeCheckbox.check();
        assert.equal(await agreeCheckbox.isChecked(), true);
        assert.equal(await agreeCheckbox.isDisabled(), false);

        // Track whether <form> EVER unmounts across EN -> ZH -> EN
        await page.evaluate(() => {
          window.__formEverUnmounted = false;
          const observer = new MutationObserver(() => {
            if (!document.querySelector("form")) {
              window.__formEverUnmounted = true;
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
        });

        const langSelect = page.locator("header select[aria-label]").first();
        await langSelect.selectOption("zh");
        await page.waitForFunction(() => document.documentElement.lang === "zh", {
          timeout: 10_000,
        });
        await langSelect.selectOption("en");
        await page.waitForFunction(() => document.documentElement.lang === "en", {
          timeout: 10_000,
        });
        await page.waitForTimeout(400);

        const afterSwitch = await page.evaluate(() => ({
          formEverUnmounted: Boolean(window.__formEverUnmounted),
          hasForm: Boolean(document.querySelector("form")),
          firstName:
            document.querySelector('input[name="firstName"]')?.value ?? "",
          ariaInvalid:
            document
              .querySelector('input[name="firstName"]')
              ?.getAttribute("aria-invalid") ?? null,
        }));
        assert.equal(
          afterSwitch.hasForm,
          true,
          "/tutee-signup must NEVER brick into infinite Loading after EN->ZH->EN.",
        );
        assert.equal(
          afterSwitch.formEverUnmounted,
          false,
          "/tutee-signup <form> must stay mounted across live locale switches.",
        );
        assert.equal(afterSwitch.firstName, "李华");
        assert.equal(afterSwitch.ariaInvalid, "true");
        assert.equal(await agreeCheckbox.isChecked(), true);
        assert.equal(await agreeCheckbox.isDisabled(), false);

        mon.assertClean("5D-signup-locale");
        await closeTrackedContext(anonCtx);
      }
    }

    // -------------------------------------------------------------------------
    // 5E. Offline / 503 Recovery: /api/session-identity Curtain, Server Actions,
    //     Zero Raw Error Leaks, and Full /admin/tutees Single-Retry Recovery
    // -------------------------------------------------------------------------
    {
      const ctx = await createTrackedContext();
      {
        const { page: tab1, mon: mon1 } = await openMonitoredPage(ctx);
        await signInViaCredentialsApi(tab1, baseUrl, E2E_ACCOUNTS.adminMorgan);

        // 1) Transient 503 on /api/session-identity preserves drafts in Tab 1 AND never reloads Tab 2!
        const { page: tab2, mon: mon2 } = await openMonitoredPage(ctx);
        await Promise.all([
          tab1.goto(`${baseUrl}/admin/messages`, {
            waitUntil: "domcontentloaded",
          }),
          tab2.goto(`${baseUrl}/admin/messages`, {
            waitUntil: "domcontentloaded",
          }),
        ]);
        const ta1 = tab1.locator("textarea").first();
        const ta2 = tab2.locator("textarea").first();
        await Promise.all([
          ta1.waitFor({ timeout: 10_000 }),
          ta2.waitFor({ timeout: 10_000 }),
        ]);
        await ta1.fill("TAB1_UNSAVED_DRAFT_KEEP_ME");
        await ta2.fill("TAB2_INNOCENT_DRAFT_KEEP_ME");

        const isExpected503ConsoleError = (text) =>
          text.includes("503") ||
          text.includes("Failed to load resource") ||
          text.includes("unexpected response") ||
          text.includes("Unexpected token") ||
          text.includes("code: CLIENT_ERROR");

        let disposeFaultErr = mon1.allowExpectedConsoleError(
          isExpected503ConsoleError,
        );
        await tab1.route("**/api/session-identity", (route) =>
          route.fulfill(makeCaddy503Html()),
        );
        await tab1.evaluate(() => window.dispatchEvent(new Event("focus")));
        const curtainRetry = tab1
          .getByRole("button", { name: /^Try again$/i })
          .first();
        await curtainRetry.waitFor({ timeout: 10_000 });
        // Tab 2 must STILL have its draft intact (no cross-tab blast reload!)
        assert.equal(await ta2.inputValue(), "TAB2_INNOCENT_DRAFT_KEEP_ME");

        await tab1.unroute("**/api/session-identity");
        disposeFaultErr();
        await curtainRetry.click();
        await curtainRetry.waitFor({ state: "detached", timeout: 10_000 });
        assert.equal(await ta1.inputValue(), "TAB1_UNSAVED_DRAFT_KEEP_ME");

        // 2) Server Action 503 on LanguageSwitcher must NOT crash route or destroy draft!
        disposeFaultErr = mon1.allowExpectedConsoleError(
          isExpected503ConsoleError,
        );
        await tab1.route("**/*", async (route) => {
          const req = route.request();
          if (req.method() === "POST" && req.headers()["next-action"]) {
            await route.fulfill(makeCaddy503Html());
            return;
          }
          await route.continue();
        });
        await tab1
          .locator("header select[aria-label]")
          .first()
          .selectOption("zh");
        await tab1.locator('[role="alert"]').first().waitFor({ timeout: 10_000 });
        assert.equal(
          await tab1.getByText("Could Not Load Page").count(),
          0,
          "503 Server Action on LanguageSwitcher must not crash into RouteErrorPanel.",
        );
        assert.equal(await ta1.inputValue(), "TAB1_UNSAVED_DRAFT_KEEP_ME");
        await tab1.unroute("**/*");
        disposeFaultErr();

        // 3) Caddy 503 HTML on /admin/tutees: zero raw JSON/HTML leak AND single Retry recovers full workspace!
        disposeFaultErr = mon1.allowExpectedConsoleError(
          isExpected503ConsoleError,
        );
        await tab1.route("**/api/trpc/**", (route) =>
          route.fulfill(makeCaddy503Html()),
        );
        await tab1.goto(`${baseUrl}/admin/tutees`, {
          waitUntil: "domcontentloaded",
        });
        const tuteesRetry = tab1
          .getByRole("button", { name: /^Try again$/i })
          .first();
        await tuteesRetry.waitFor({ timeout: 10_000 });
        const bodyText503 = await tab1.evaluate(() => document.body.innerText);
        assert.equal(
          RAW_ERROR_LEAK_RE.test(bodyText503),
          false,
          `Raw parser/HTML error leaked on /admin/tutees 503: ${bodyText503.slice(0, 400)}`,
        );

        await tab1.unroute("**/api/trpc/**");
        disposeFaultErr();
        await tuteesRetry.click();
        await tab1
          .getByRole("button", { name: /Add a Tutee/i })
          .first()
          .waitFor({ timeout: 10_000 });
        await tab1
          .locator("table tbody tr")
          .first()
          .waitFor({ timeout: 10_000 });

        mon1.assertClean("5E-tab1");
        mon2.assertClean("5E-tab2");
        await closeTrackedContext(ctx);
      }
    }

    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "track5-workflows-sse-resilience-chaos",
    );
    throw error;
  } finally {
    for (const ctx of [...openContexts]) {
      await ctx.close().catch(() => undefined);
    }
  }
}
