import assert from "node:assert/strict";
import {
  assertNoHorizontalOverflow,
  attachPageMonitors,
  captureFailureArtifacts,
  signInViaCredentialsApi,
} from "./browser.mjs";
import { E2E_ACCOUNTS } from "./fixtures.mjs";

/**
 * Scenario 1 (#1485): Same-user two-tab notification preference race.
 * - Tab A opens `/my-account#notification-preferences` and changes email language to `zh` (unsaved).
 * - Tab B opens the same page, opts out of Private messages email, and saves.
 * - Tab A saves its older draft.
 * - Assert Tab A's mutation submitted ONLY the sparse language change (not stale email opt-in),
 *   and that BOTH `emailLocale = 'zh'` and `messages.emailEnabled = false` survive reload & DB check.
 */
export async function runPreferencesRaceScenario({
  browser,
  baseUrl,
  db,
  fixtures,
}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];
  try {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    pages.push(pageA, pageB);
    const monA = attachPageMonitors(pageA);
    const monB = attachPageMonitors(pageB);

    await signInViaCredentialsApi(pageA, baseUrl, E2E_ACCOUNTS.tutorAlice);

    const url = `${baseUrl}/my-account#notification-preferences`;
    await Promise.all([
      pageA.goto(url, { waitUntil: "domcontentloaded" }),
      pageB.goto(url, { waitUntil: "domcontentloaded" }),
    ]);

    const langSelectA = pageA.locator(
      '#notification-preferences select[aria-labelledby="email-language-label"]',
    );
    const langSelectB = pageB.locator(
      '#notification-preferences select[aria-labelledby="email-language-label"]',
    );
    await Promise.all([langSelectA.waitFor(), langSelectB.waitFor()]);
    assert.equal(await langSelectA.inputValue(), "en");
    assert.equal(await langSelectB.inputValue(), "en");

    await assertNoHorizontalOverflow(pageA, "preferences-desktop-1440");

    // Capture sparse mutation payload submitted by Tab A.
    const tabAMutationBodies = [];
    pageA.on("request", (req) => {
      if (
        req.method() === "POST" &&
        req.url().includes("account.setNotificationPreferences")
      ) {
        tabAMutationBodies.push(req.postData() ?? "");
      }
    });

    // 1. Tab A edits language ONLY (unsaved).
    await langSelectA.selectOption("zh");
    assert.equal(await langSelectA.inputValue(), "zh");

    // 2. Tab B opts out of Private messages email and saves.
    const privateMessagesEmailB = pageB
      .locator("#notification-preferences")
      .getByRole("checkbox", { name: /Private messages.*Email/i })
      .first();
    // Fallback to row-scoped Email checkbox if accessible label doesn't include row title.
    const checkboxB =
      (await privateMessagesEmailB.count()) > 0
        ? privateMessagesEmailB
        : pageB
            .locator("#notification-preferences")
            .locator("text=Private messages")
            .locator("xpath=ancestor::div[contains(@class,'rounded') or contains(@class,'border')][1]")
            .getByRole("checkbox", { name: /Email/i })
            .first();
    await checkboxB.waitFor();
    assert.equal(
      await checkboxB.isChecked(),
      true,
      "Expected Private messages email preference to start enabled in fixture.",
    );
    await checkboxB.uncheck();

    const [resB] = await Promise.all([
      pageB.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("account.setNotificationPreferences"),
      ),
      pageB.locator("#notification-preferences button[type='submit']").click(),
    ]);
    assert.equal(resB.status(), 200, "Tab B preference save should succeed.");
    await pageB.locator('[role="status"]').filter({ hasText: /saved|已保存/i }).first().waitFor({ timeout: 10_000 });

    // 3. Tab A now saves its stale-baseline language edit.
    const [resA] = await Promise.all([
      pageA.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("account.setNotificationPreferences"),
      ),
      pageA.locator("#notification-preferences button[type='submit']").click(),
    ]);
    assert.equal(resA.status(), 200, "Tab A preference save should succeed.");
    await pageA.locator('[role="status"]').filter({ hasText: /saved|已保存/i }).first().waitFor({ timeout: 10_000 });

    // Verify Tab A submitted sparse language-only payload without re-sending unchanged categories.
    assert.equal(tabAMutationBodies.length, 1);
    const parsedBatch = JSON.parse(tabAMutationBodies[0]);
    const tabAInput = parsedBatch?.["0"]?.json ?? parsedBatch?.json;
    assert.equal(
      tabAInput?.emailLocale,
      "zh",
      `Expected Tab A payload to include emailLocale=zh, got: ${tabAMutationBodies[0]}`,
    );
    assert.deepEqual(
      tabAInput?.categories ?? [],
      [],
      `Tab A sparse save must not re-send unchanged category preferences: ${tabAMutationBodies[0]}`,
    );

    // 4. Verify persisted DB state directly AND after fresh browser reload.
    const userRow = await db.query(
      `SELECT "emailLocale" FROM "User" WHERE id = $1`,
      [fixtures.aliceId],
    );
    assert.equal(userRow.rows[0]?.emailLocale, "zh");

    const prefRow = await db.query(
      `SELECT "emailEnabled" FROM "NotificationPreference" WHERE "userId" = $1 AND category = 'messages'`,
      [fixtures.aliceId],
    );
    assert.equal(
      prefRow.rows[0]?.emailEnabled,
      false,
      "Tab A language save must NOT clobber Tab B's email opt-out.",
    );

    await pageA.reload({ waitUntil: "domcontentloaded" });
    await langSelectA.waitFor();
    assert.equal(await langSelectA.inputValue(), "zh");

    monA.assertClean("preferences-tabA");
    monB.assertClean("preferences-tabB");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "preferences-two-tab-race",
    );
    throw error;
  } finally {
    await context.close();
  }
}
