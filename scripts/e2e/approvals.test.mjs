import assert from "node:assert/strict";
import {
  attachPageMonitors,
  captureFailureArtifacts,
  signInViaCredentialsApi,
} from "./browser.mjs";
import { E2E_ACCOUNTS } from "./fixtures.mjs";

/**
 * Scenario 2: Coordinator proposal -> Admin (not Head) approval replay.
 * - Carol (`COORDINATOR`) submits a new room on `/admin/rooms`.
 * - Correlates ONLY the expected `admin.createRoom` `PRECONDITION_FAILED`
 *   (`ApprovalQueued`) log, verifies a single unique pending proposal exists
 *   in DB (no duplicates) with Carol as requester, and confirms the room does NOT exist yet.
 * - Morgan (`ADMIN`) opens `/admin/approvals?request=<id>`, enters a review note,
 *   and approves.
 * - Verifies exactly one room exists in DB, the approval is `APPROVED` with Morgan
 *   as reviewer and exact note preserved, and after reload the Approved badge renders
 *   with zero remaining Approve buttons.
 */
export async function runApprovalsReplayScenario({
  browser,
  baseUrl,
  db,
  fixtures,
  runId,
}) {
  const carolContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const morganContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];
  const roomName = `E2E Room ${runId}`;
  const reviewNote = `Approved synthetic room ${runId} in E2E replay check.`;

  try {
    const carolPage = await carolContext.newPage();
    const morganPage = await morganContext.newPage();
    pages.push(carolPage, morganPage);

    const carolMon = attachPageMonitors(carolPage);
    const morganMon = attachPageMonitors(morganPage);

    await signInViaCredentialsApi(
      carolPage,
      baseUrl,
      E2E_ACCOUNTS.coordinatorCarol,
    );
    await signInViaCredentialsApi(
      morganPage,
      baseUrl,
      E2E_ACCOUNTS.adminMorgan,
    );

    await carolPage.goto(`${baseUrl}/admin/rooms`, {
      waitUntil: "domcontentloaded",
    });

    const createButton = carolPage
      .getByRole("button", { name: /Request new room|Request room/i })
      .first();
    await createButton.waitFor();
    const roomForm = createButton.locator("xpath=ancestor::form[1]");
    const roomInput = roomForm.locator("input[required]").first();
    await roomInput.waitFor();
    await roomInput.fill(roomName);

    // Narrowly correlate ONLY the single expected management-approval rejection
    // for admin.createRoom during this click (never Head-only or unrelated errors).
    const disposeExpectedRoomError = carolMon.allowExpectedConsoleError(
      (text) =>
        text.includes("admin.createRoom") &&
        (text.includes(
          "Submitted for management approval. No live changes have been applied.",
        ) ||
          text.includes("code: PRECONDITION_FAILED")),
      { maxMatches: 1 },
    );
    const [createResp] = await Promise.all([
      carolPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("admin.createRoom"),
      ),
      createButton.click(),
    ]);
    assert.ok(
      createResp.status() === 412 || createResp.status() === 200,
      `Expected Coordinator room creation HTTP 200 (streamed) or 412, got ${createResp.status()}.`,
    );

    // Wait for the StatusToast's direct link carrying the server-returned approvalId.
    const viewRequestLink = carolPage
      .locator('a[href*="/admin/approvals?request="]')
      .first();
    await viewRequestLink.waitFor({ timeout: 10_000 });
    disposeExpectedRoomError();
    const requestHref = await viewRequestLink.getAttribute("href");
    const uiApprovalId = new URL(requestHref ?? "", baseUrl).searchParams.get(
      "request",
    );
    assert.ok(
      uiApprovalId && uiApprovalId.length > 0,
      `Expected queued approval link to include non-empty request ID, got "${requestHref}".`,
    );

    // Confirm EXACTLY ONE proposal exists in DB (no LIMIT 1 hiding duplicates),
    // owned by Carol, matching the exact approvalId returned to Carol's UI,
    // and confirm the Room itself was NOT created yet.
    const approvalRows = await db.query(
      `SELECT id, state, operation, "requesterId" FROM "ApprovalRequest"
       WHERE operation = 'admin.createRoom' AND payload::text LIKE $1`,
      [`%${roomName}%`],
    );
    assert.equal(
      approvalRows.rowCount,
      1,
      `Expected exactly one queued ApprovalRequest for "${roomName}", found ${approvalRows.rowCount}.`,
    );
    const approvalId = approvalRows.rows[0].id;
    assert.equal(
      uiApprovalId,
      approvalId,
      "Approval ID returned to Coordinator UI must match the unique persisted ApprovalRequest.",
    );
    assert.equal(approvalRows.rows[0].state, "PENDING");
    assert.equal(approvalRows.rows[0].requesterId, fixtures.carolId);

    const preRooms = await db.query(`SELECT id FROM "Room" WHERE name = $1`, [
      roomName,
    ]);
    assert.equal(
      preRooms.rowCount,
      0,
      "Room must NOT exist before administrator approval.",
    );

    // Morgan (ADMIN, not HEAD) opens the exact approval request and approves with a review note.
    await morganPage.goto(
      `${baseUrl}/admin/approvals?request=${encodeURIComponent(approvalId)}`,
      { waitUntil: "domcontentloaded" },
    );

    // Verify the exact room name is rendered before acting.
    await morganPage.getByText(roomName).first().waitFor({ timeout: 10_000 });
    const noteArea = morganPage.locator("textarea").first();
    await noteArea.waitFor();
    await noteArea.fill(reviewNote);

    const approveBtn = morganPage
      .getByRole("button", { name: /^Approve\b/i })
      .first();
    const [decideResp] = await Promise.all([
      morganPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("approval.decide"),
      ),
      approveBtn.click(),
    ]);
    assert.equal(
      decideResp.status(),
      200,
      `Expected Morgan's approval.decide to succeed, got HTTP ${decideResp.status()}.`,
    );
    await approveBtn.waitFor({ state: "detached", timeout: 10_000 });

    // Verify persisted room, terminal APPROVED state, exact reviewer, and review note.
    const postRooms = await db.query(
      `SELECT id, name FROM "Room" WHERE name = $1`,
      [roomName],
    );
    assert.equal(
      postRooms.rowCount,
      1,
      "Expected exactly one persisted Room after approval replay.",
    );

    const postApproval = await db.query(
      `SELECT state, "reviewerId", "reviewNote" FROM "ApprovalRequest" WHERE id = $1`,
      [approvalId],
    );
    assert.equal(postApproval.rows[0]?.state, "APPROVED");
    assert.equal(postApproval.rows[0]?.reviewerId, fixtures.morganId);
    assert.equal(postApproval.rows[0]?.reviewNote, reviewNote);

    // Reopen the exact request, wait for the loaded request card & Approved state,
    // and assert Approve action is no longer offered.
    await morganPage.reload({ waitUntil: "domcontentloaded" });
    await morganPage.getByText(roomName).first().waitFor({ timeout: 10_000 });
    await morganPage
      .getByText(/^Approved$/i)
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await morganPage.getByRole("button", { name: /^Approve\b/i }).count(),
      0,
      "Approved request must not offer a duplicate Approve action after reload.",
    );

    carolMon.assertClean("approvals-carol");
    morganMon.assertClean("approvals-morgan");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "coordinator-approval-replay",
    );
    throw error;
  } finally {
    await carolContext.close();
    await morganContext.close();
  }
}
