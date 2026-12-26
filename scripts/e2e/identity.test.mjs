import assert from "node:assert/strict";
import { attachPageMonitors, captureFailureArtifacts } from "./browser.mjs";
import { E2E_ACCOUNTS } from "./fixtures.mjs";

/**
 * Scenario 5: Real `/signin` form authentication, native `<dialog>` Escape focus
 * return + retained draft across reopen, and cross-tab sign-out invalidation.
 */
export async function runIdentityAndModalScenario({ browser, baseUrl }) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];
  try {
    const pageA = await context.newPage();
    pages.push(pageA);
    const monA = attachPageMonitors(pageA);

    // 1. Authenticate via the real /signin form (verifying real browser cookies + CSRF).
    await pageA.goto(`${baseUrl}/signin`, { waitUntil: "domcontentloaded" });
    await pageA.locator("#signin-identifier").waitFor();
    await pageA
      .locator("#signin-identifier")
      .fill(E2E_ACCOUNTS.tutorAlice.identifier);
    await pageA
      .locator("#signin-password")
      .fill(E2E_ACCOUNTS.tutorAlice.password);
    await Promise.all([
      pageA.waitForURL((url) => !url.pathname.startsWith("/signin"), {
        timeout: 15_000,
      }),
      pageA.locator('form button[type="submit"]').first().click(),
    ]);

    // 2. Open `/dashboard#tutor-preferences` and exercise native <dialog> Escape focus + retained draft.
    await pageA.goto(`${baseUrl}/dashboard#tutor-preferences`, {
      waitUntil: "domcontentloaded",
    });
    const opener = pageA.getByRole("button", { name: /availability/i }).first();
    await opener.waitFor();
    await opener.click();

    const dialog = pageA.locator("dialog[open]").first();
    await dialog.waitFor();
    assert.equal(
      await dialog.evaluate((el) => el.matches(":modal")),
      true,
      "Availability editor dialog must open as a native top-layer :modal.",
    );

    // Toggle a ChoiceButton time slot inside the dialog without saving, then press Escape.
    const slotButton = dialog.locator("button[aria-pressed]").first();
    await slotButton.waitFor({ timeout: 10_000 });
    const initialPressed = await slotButton.getAttribute("aria-pressed");
    await slotButton.click();
    const toggledPressed = initialPressed === "true" ? "false" : "true";
    assert.equal(await slotButton.getAttribute("aria-pressed"), toggledPressed);

    await pageA.keyboard.press("Escape");
    await pageA.locator("dialog[open]").waitFor({ state: "detached" });

    // Focus must return to the exact opener button.
    const focusedSameOpener = await opener.evaluate(
      (el) => document.activeElement === el,
    );
    assert.equal(
      focusedSameOpener,
      true,
      "Closing availability dialog with Escape must restore focus to opener button.",
    );

    // Reopen dialog and assert unsaved draft was retained.
    await opener.click();
    await dialog.waitFor();
    await dialog
      .locator("button[aria-pressed]")
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await dialog
        .locator("button[aria-pressed]")
        .first()
        .getAttribute("aria-pressed"),
      toggledPressed,
      "Reopening availability dialog must retain unsaved draft.",
    );
    await pageA.keyboard.press("Escape");
    await pageA.locator("dialog[open]").waitFor({ state: "detached" });

    // 3. Cross-tab sign-out: open sibling tab B, sign out via CSRF + signout endpoint,
    // verify session becomes anonymous and protected navigation requires sign-in.
    const pageB = await context.newPage();
    pages.push(pageB);
    const monB = attachPageMonitors(pageB);

    await pageB.goto(`${baseUrl}/my-account`, {
      waitUntil: "domcontentloaded",
    });
    // After signing out on Tab B, in-flight/refetched queries on the still-mounted
    // /my-account page are expected to reject with TRPCClientError: UNAUTHORIZED.
    monB.allowExpectedConsoleError(
      (text) =>
        text.includes("TRPCClientError: UNAUTHORIZED") ||
        text.includes("code: UNAUTHORIZED") ||
        text.includes("status of 401"),
    );
    await pageB.evaluate(async () => {
      const { csrfToken } = await (await fetch("/api/auth/csrf")).json();
      await fetch("/api/auth/signout", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "X-Auth-Return-Redirect": "1",
        },
        body: new URLSearchParams({
          csrfToken,
          callbackUrl: `${window.location.origin}/signin`,
        }).toString(),
      });
    });

    const sessionAfter = await pageA.evaluate(async () => {
      const res = await fetch("/api/auth/session");
      return res.ok ? res.json() : null;
    });
    assert.equal(
      sessionAfter?.user ?? null,
      null,
      "Session endpoint in Tab A must be anonymous after sign-out in Tab B.",
    );

    // Navigating Tab A to a protected route must redirect to /signin.
    await pageA.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
    await pageA.waitForURL((url) => url.pathname.startsWith("/signin"), {
      timeout: 15_000,
    });

    monA.assertClean("identity-tabA");
    monB.assertClean("identity-tabB");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "identity-modal-and-cross-tab-signout",
    );
    throw error;
  } finally {
    await context.close();
  }
}
