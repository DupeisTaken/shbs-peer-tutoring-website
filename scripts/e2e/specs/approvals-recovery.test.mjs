import assert from "node:assert/strict";
import {
  E2E_CANONICAL_AUTH_URL,
  attachPageMonitors,
  captureFailureArtifacts,
  signInViaCredentialsApi,
} from "../browser.mjs";
import { E2E_ACCOUNTS } from "../fixtures.mjs";

const SYNTHETIC_DAY_OF_WEEK = 6; // Saturday (avoids seeded Mon–Fri weekday slots)
const SYNTHETIC_START_TIME = "10:00";
const SYNTHETIC_END_TIME = "11:00";
const SYNTHETIC_START_MIN = 600;
const SYNTHETIC_END_MIN = 660;

/**
 * Map a hex runId to pure Latin letters so seeded tutor names always pass
 * `isLatinPrimaryName` (which rejects digits) while staying unique per run.
 */
function runIdToLatinTag(runId) {
  const letters = [...String(runId).toLowerCase()]
    .map((ch) => {
      const nibble = Number.parseInt(ch, 16);
      if (!Number.isNaN(nibble) && nibble >= 0 && nibble < 16) {
        return String.fromCharCode(97 + nibble);
      }
      return ch >= "a" && ch <= "z" ? ch : "x";
    })
    .join("");
  return letters.charAt(0).toUpperCase() + letters.slice(1);
}

/** Open the Add Slot modal on `/admin/time-slots`, populate fields, and return handles. */
async function prepareTimeSlotCreateModal(
  page,
  {
    label,
    dayOfWeek = String(SYNTHETIC_DAY_OF_WEEK),
    startTime = SYNTHETIC_START_TIME,
    endTime = SYNTHETIC_END_TIME,
  },
) {
  const addTrigger = page.getByRole("button", { name: /^Add Slot$/ }).first();
  await addTrigger.waitFor({ timeout: 10_000 });
  await addTrigger.click();

  const dialog = page
    .locator("dialog[open]")
    .filter({ hasText: "Add Slot" })
    .first();
  await dialog.waitFor({ timeout: 10_000 });

  await dialog.getByLabel("Label").fill(label);
  await dialog.getByLabel("Day").selectOption(dayOfWeek);
  await dialog.getByLabel("Start").fill(startTime);
  await dialog.getByLabel("End").fill(endTime);

  const submitBtn = dialog.getByRole("button", { name: /^Add Slot$/ }).first();
  await submitBtn.waitFor();
  return { dialog, submitBtn };
}

/**
 * Submit a time-slot creation as Carol (`COORDINATOR`), narrowly allow the
 * single expected queued-approval rejection log, verify `QueuedApprovalNotice`
 * and PostgreSQL state (0 TimeSlots, 1 PENDING ApprovalRequest), and close the
 * modal cleanly for any subsequent submissions.
 */
async function queueTimeSlotAsCoordinator({
  carolPage,
  carolMon,
  baseUrl,
  db,
  fixtures,
  label,
}) {
  const { dialog, submitBtn } = await prepareTimeSlotCreateModal(carolPage, {
    label,
  });

  // Scope strictly inside the dialog's own scroll viewport so an earlier global
  // StatusToast moved into `<dialog>` by `registerModalToastHost` (`[data-toast-viewport]`)
  // can never be mistaken for this dialog's freshly rendered `QueuedApprovalNotice`.
  const dialogScroll = dialog.locator("[data-scroll-viewport]");
  assert.equal(
    await dialogScroll.locator('a[href*="/admin/approvals?request="]').count(),
    0,
    "Freshly opened Add Slot dialog must not contain a stale QueuedApprovalNotice.",
  );

  const disposeExpectedSlotError = carolMon.allowExpectedConsoleError(
    (text) =>
      text.includes("admin.createTimeSlot") &&
      (text.includes(
        "Submitted for management approval. No live changes have been applied.",
      ) ||
        text.includes("code: PRECONDITION_FAILED")),
    { maxMatches: 1 },
  );

  let createResp;
  try {
    [createResp] = await Promise.all([
      carolPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("admin.createTimeSlot"),
      ),
      submitBtn.click(),
    ]);
    assert.ok(
      createResp.status() === 200 || createResp.status() === 412,
      `Expected Coordinator time-slot creation HTTP 200 (streamed) or 412, got ${createResp.status()}.`,
    );

    const viewRequestLink = dialogScroll
      .locator('a[href*="/admin/approvals?request="]')
      .first();
    await viewRequestLink.waitFor({ timeout: 10_000 });
    const requestHref = await viewRequestLink.getAttribute("href");
    const uiApprovalId = new URL(requestHref ?? "", baseUrl).searchParams.get(
      "request",
    );
    assert.ok(
      uiApprovalId && uiApprovalId.length > 0,
      `Expected QueuedApprovalNotice link to carry non-empty request ID, got "${requestHref}".`,
    );

    const closeBtn = dialog.getByRole("button", { name: /^Close$/ }).first();
    await closeBtn.click();
    await dialog.waitFor({ state: "detached", timeout: 10_000 });

    const preSlots = await db.query(
      `SELECT id FROM "TimeSlot" WHERE label = $1`,
      [label],
    );
    assert.equal(
      preSlots.rowCount,
      0,
      `TimeSlot "${label}" must NOT exist before management approval.`,
    );

    const approvalRows = await db.query(
      `SELECT id, state, operation, "requesterId"
       FROM "ApprovalRequest"
       WHERE operation = 'admin.createTimeSlot' AND payload::text LIKE $1`,
      [`%${label}%`],
    );
    assert.equal(
      approvalRows.rowCount,
      1,
      `Expected exactly one PENDING ApprovalRequest for "${label}", found ${approvalRows.rowCount}.`,
    );
    const approval = approvalRows.rows[0];
    assert.equal(
      uiApprovalId,
      approval.id,
      "QueuedApprovalNotice approval ID must match persisted ApprovalRequest ID.",
    );
    assert.equal(approval.state, "PENDING");
    assert.equal(approval.operation, "admin.createTimeSlot");
    assert.equal(approval.requesterId, fixtures.carolId);

    return approval.id;
  } finally {
    disposeExpectedSlotError();
  }
}

/** Open `/admin/approvals?request=<id>`, enter a review note, and approve or reject. */
async function decideApprovalInUi(
  page,
  baseUrl,
  { approvalId, expectedText, note, approve },
) {
  await page.goto(
    `${baseUrl}/admin/approvals?request=${encodeURIComponent(approvalId)}`,
    { waitUntil: "domcontentloaded" },
  );
  await page.getByText(expectedText).first().waitFor({ timeout: 10_000 });

  const noteArea = page.locator("textarea").first();
  await noteArea.waitFor({ timeout: 10_000 });
  await noteArea.fill(note);

  const actionBtn = page
    .getByRole("button", {
      name: approve ? /^Approve and Apply$/ : /^Reject with Feedback$/,
    })
    .first();
  await actionBtn.waitFor({ timeout: 10_000 });

  const [decideResp] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes("approval.decide"),
    ),
    actionBtn.click(),
  ]);
  assert.equal(
    decideResp.status(),
    200,
    `Expected approval.decide HTTP 200, got ${decideResp.status()}.`,
  );
  await actionBtn.waitFor({ state: "detached", timeout: 10_000 });
}

/** Query the single `ACTION` AuditLog row recorded for a created `TimeSlot`. */
async function querySlotCreationAudit(db, slotId) {
  const res = await db.query(
    `SELECT id, entity, action, operation, kind, "userId", "approvalId", details
     FROM "AuditLog"
     WHERE kind = 'ACTION'
       AND operation = 'admin.createTimeSlot'
       AND details->'changes'->0->'after'->0->>'id' = $1`,
    [slotId],
  );
  assert.equal(
    res.rowCount,
    1,
    `Expected exactly 1 ACTION AuditLog row for TimeSlot ${slotId}, found ${res.rowCount}.`,
  );
  return res.rows[0];
}

/** Query the `SUBMISSION` and `DECISION` governance AuditLog rows for an approval. */
async function queryGovernanceAudits(db, approvalId) {
  const res = await db.query(
    `SELECT id, entity, "entityId", action, operation, kind, "userId", "approvalId", details
     FROM "AuditLog"
     WHERE "approvalId" = $1 AND kind IN ('SUBMISSION', 'DECISION')
     ORDER BY "createdAt" ASC, id ASC`,
    [approvalId],
  );
  const submissions = res.rows.filter((row) => row.kind === "SUBMISSION");
  const decisions = res.rows.filter((row) => row.kind === "DECISION");
  assert.equal(
    submissions.length,
    1,
    `Expected exactly 1 SUBMISSION AuditLog row for approval ${approvalId}, found ${submissions.length}.`,
  );
  assert.equal(
    decisions.length,
    1,
    `Expected exactly 1 DECISION AuditLog row for approval ${approvalId}, found ${decisions.length}.`,
  );
  return { submission: submissions[0], decision: decisions[0] };
}

/**
 * Track 2: Coordinator Approval-Replay Parity & Causal Recovery/Undo Roundtrips.
 *
 * 1. Coordinator Approval-Replay Parity vs. Direct Admin Execution (`admin.createTimeSlot`):
 *    - Path A: Morgan (`ADMIN`) directly creates a Saturday time slot via `/admin/time-slots`.
 *    - Path B: Carol (`COORDINATOR`) queues an identical slot → Morgan approves via `/admin/approvals`.
 *      Verifies exact PostgreSQL parity across `TimeSlot` columns, `AuditLog` execution rows
 *      (`direct.approvalId === null` vs `replay.approvalId === approvalId`), and governance
 *      `SUBMISSION`/`DECISION` rows.
 *    - Path C: Head (`HEAD`) approval replay parity + Morgan rejection control (0 rows created).
 *
 * 2. Causal Recovery / Undo Roundtrip (`/admin/recovery`) + Legacy Undo Fail-Closed Check:
 *    - Verifies legacy `admin.undoAudit` fails closed with HTTP 412 (`PRECONDITION_FAILED`)
 *      mentioning `"Legacy undo"`.
 *    - Seeds an isolated synthetic `ACTIVE` Tutor (never mutating shared demo accounts), drives
 *      `ACTIVE` → `ARCHIVED` via `/admin/tutors` (`Save Staff Profile Override?` 3s review delay)
 *      to auto-capture a `PARTICIPANT_TUTOR` checkpoint, then performs reviewed restoration on
 *      `/admin/recovery` (verifying initial disabled confirm button during 3s review delay).
 *    - Verifies DB state restoration (`Tutor.status === 'ACTIVE'`), `RecoveryReceipt`, `REVERSAL`
 *      `AuditLog`, idempotent reload UI (`"Restoration already recorded"` + disabled review button
 *      + rendered receipt reason), and restored Active badge on `/admin/tutors`.
 */
export async function runApprovalsRecoveryScenario({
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
  const headContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];

  const directLabel = `E2E Direct Slot ${runId}`;
  const replayLabel = `E2E Replay Slot ${runId}`;
  const headReplayLabel = `E2E Head Replay Slot ${runId}`;
  const rejectedLabel = `E2E Rejected Slot ${runId}`;

  const morganApprovalNote = `Approved parity slot ${runId}`;
  const headApprovalNote = `Head approved parity slot ${runId}`;
  const rejectNote = `Rejected synthetic slot ${runId}`;

  const runLatinTag = runIdToLatinTag(runId);
  const syntheticTutorId = `e2e-recov-tutor-${runId}`;
  const syntheticFirstName = "Recov";
  const syntheticLastName = `Synth${runLatinTag}`;
  const syntheticFullName = `${syntheticFirstName} ${syntheticLastName}`;
  const syntheticUsername = `e2erecov${runId}`;
  const syntheticEmail = `e2e-recov-${runId}@example.test`;
  const archiveReason = `E2E archive synthetic tutor ${runId}`;
  const restorationReason = `E2E causal recovery parity check ${runId}`;
  const syntheticSlotLabels = [directLabel, replayLabel, headReplayLabel];

  try {
    const [carolPage, morganPage, headPage] = await Promise.all([
      carolContext.newPage(),
      morganContext.newPage(),
      headContext.newPage(),
    ]);
    pages.push(carolPage, morganPage, headPage);

    const carolMon = attachPageMonitors(carolPage);
    const morganMon = attachPageMonitors(morganPage);
    const headMon = attachPageMonitors(headPage);

    await Promise.all([
      signInViaCredentialsApi(
        carolPage,
        baseUrl,
        E2E_ACCOUNTS.coordinatorCarol,
      ),
      signInViaCredentialsApi(morganPage, baseUrl, E2E_ACCOUNTS.adminMorgan),
      signInViaCredentialsApi(headPage, baseUrl, E2E_ACCOUNTS.headAdmin),
    ]);

    // ------------------------------------------------------------------------
    // Part 1A: Direct Admin Execution (`admin.createTimeSlot` on /admin/time-slots)
    // ------------------------------------------------------------------------
    await morganPage.goto(`${baseUrl}/admin/time-slots`, {
      waitUntil: "domcontentloaded",
    });
    const { dialog: directDialog, submitBtn: directSubmit } =
      await prepareTimeSlotCreateModal(morganPage, { label: directLabel });

    const [directCreateResp] = await Promise.all([
      morganPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("admin.createTimeSlot"),
      ),
      directSubmit.click(),
    ]);
    assert.equal(
      directCreateResp.status(),
      200,
      `Expected Morgan direct admin.createTimeSlot HTTP 200, got ${directCreateResp.status()}.`,
    );
    await directDialog.waitFor({ state: "detached", timeout: 10_000 });
    await morganPage
      .locator("table")
      .getByText(directLabel)
      .first()
      .waitFor({ timeout: 10_000 });

    // ------------------------------------------------------------------------
    // Part 1B: Coordinator Queued -> Admin Approval Replay + Exact Parity Check
    // ------------------------------------------------------------------------
    await carolPage.goto(`${baseUrl}/admin/time-slots`, {
      waitUntil: "domcontentloaded",
    });
    const replayApprovalId = await queueTimeSlotAsCoordinator({
      carolPage,
      carolMon,
      baseUrl,
      db,
      fixtures,
      label: replayLabel,
    });

    await decideApprovalInUi(morganPage, baseUrl, {
      approvalId: replayApprovalId,
      expectedText: replayLabel,
      note: morganApprovalNote,
      approve: true,
    });

    const [directSlotRes, replaySlotRes, replayApprovalRes] = await Promise.all(
      [
        db.query(
          `SELECT id, label, "dayOfWeek", "startMin", "endMin", active
         FROM "TimeSlot" WHERE label = $1`,
          [directLabel],
        ),
        db.query(
          `SELECT id, label, "dayOfWeek", "startMin", "endMin", active
         FROM "TimeSlot" WHERE label = $1`,
          [replayLabel],
        ),
        db.query(
          `SELECT id, state, "reviewerId", "reviewNote"
         FROM "ApprovalRequest" WHERE id = $1`,
          [replayApprovalId],
        ),
      ],
    );
    assert.equal(directSlotRes.rowCount, 1, "Expected 1 direct TimeSlot row.");
    assert.equal(
      replaySlotRes.rowCount,
      1,
      "Expected 1 replayed TimeSlot row.",
    );

    const directSlot = directSlotRes.rows[0];
    const replaySlot = replaySlotRes.rows[0];
    assert.equal(directSlot.dayOfWeek, SYNTHETIC_DAY_OF_WEEK);
    assert.equal(directSlot.startMin, SYNTHETIC_START_MIN);
    assert.equal(directSlot.endMin, SYNTHETIC_END_MIN);
    assert.equal(directSlot.active, true);

    assert.equal(
      replaySlot.dayOfWeek,
      directSlot.dayOfWeek,
      "Replayed TimeSlot dayOfWeek must match direct execution.",
    );
    assert.equal(
      replaySlot.startMin,
      directSlot.startMin,
      "Replayed TimeSlot startMin must match direct execution.",
    );
    assert.equal(
      replaySlot.endMin,
      directSlot.endMin,
      "Replayed TimeSlot endMin must match direct execution.",
    );
    assert.equal(
      replaySlot.active,
      directSlot.active,
      "Replayed TimeSlot active flag must match direct execution.",
    );

    assert.equal(replayApprovalRes.rows[0]?.state, "APPROVED");
    assert.equal(replayApprovalRes.rows[0]?.reviewerId, fixtures.morganId);
    assert.equal(replayApprovalRes.rows[0]?.reviewNote, morganApprovalNote);

    const [directAudit, replayAudit, replayGov] = await Promise.all([
      querySlotCreationAudit(db, directSlot.id),
      querySlotCreationAudit(db, replaySlot.id),
      queryGovernanceAudits(db, replayApprovalId),
    ]);

    assert.equal(replayAudit.entity, directAudit.entity);
    assert.equal(replayAudit.action, directAudit.action);
    assert.equal(replayAudit.operation, directAudit.operation);
    assert.equal(replayAudit.operation, "admin.createTimeSlot");
    assert.equal(replayAudit.kind, directAudit.kind);
    assert.equal(replayAudit.kind, "ACTION");
    assert.equal(directAudit.userId, fixtures.morganId);
    assert.equal(replayAudit.userId, fixtures.morganId);
    assert.equal(directAudit.details?.outcome, "APPLIED");
    assert.equal(replayAudit.details?.outcome, "APPLIED");
    assert.equal(directAudit.details?.actorRole, "ADMIN");
    assert.equal(replayAudit.details?.actorRole, "ADMIN");
    assert.equal(directAudit.details?.changes?.[0]?.entity, "TimeSlot");
    assert.equal(replayAudit.details?.changes?.[0]?.entity, "TimeSlot");
    assert.equal(directAudit.details?.changes?.[0]?.write, "create");
    assert.equal(replayAudit.details?.changes?.[0]?.write, "create");
    assert.equal(
      directAudit.approvalId,
      null,
      "Direct Admin execution AuditLog must have approvalId === null.",
    );
    assert.equal(
      replayAudit.approvalId,
      replayApprovalId,
      "Approval-replayed execution AuditLog must reference approvalId.",
    );

    assert.equal(replayGov.submission.userId, fixtures.carolId);
    assert.equal(replayGov.submission.entity, "ApprovalRequest");
    assert.equal(replayGov.submission.entityId, replayApprovalId);
    assert.equal(replayGov.submission.operation, "admin.createTimeSlot");
    assert.equal(replayGov.submission.details?.outcome, "PENDING");
    assert.equal(replayGov.submission.details?.requesterRole, "COORDINATOR");

    assert.equal(replayGov.decision.userId, fixtures.morganId);
    assert.equal(replayGov.decision.entity, "ApprovalRequest");
    assert.equal(replayGov.decision.entityId, replayApprovalId);
    assert.equal(replayGov.decision.operation, "admin.createTimeSlot");
    assert.equal(replayGov.decision.details?.outcome, "APPROVED");
    assert.equal(replayGov.decision.details?.note, morganApprovalNote);
    assert.equal(replayGov.decision.details?.reviewerRole, "ADMIN");

    // ------------------------------------------------------------------------
    // Part 1C: Head Approval Replay Parity + Rejection Control
    // ------------------------------------------------------------------------
    const headApprovalId = await queueTimeSlotAsCoordinator({
      carolPage,
      carolMon,
      baseUrl,
      db,
      fixtures,
      label: headReplayLabel,
    });

    await decideApprovalInUi(headPage, baseUrl, {
      approvalId: headApprovalId,
      expectedText: headReplayLabel,
      note: headApprovalNote,
      approve: true,
    });

    const [headSlotRes, headApprovalRes, headGov] = await Promise.all([
      db.query(
        `SELECT id, label, "dayOfWeek", "startMin", "endMin", active
         FROM "TimeSlot" WHERE label = $1`,
        [headReplayLabel],
      ),
      db.query(
        `SELECT state, "reviewerId", "reviewNote"
         FROM "ApprovalRequest" WHERE id = $1`,
        [headApprovalId],
      ),
      queryGovernanceAudits(db, headApprovalId),
    ]);
    assert.equal(
      headSlotRes.rowCount,
      1,
      "Expected 1 Head-replayed TimeSlot row.",
    );
    const headSlot = headSlotRes.rows[0];
    assert.equal(headSlot.dayOfWeek, directSlot.dayOfWeek);
    assert.equal(headSlot.startMin, directSlot.startMin);
    assert.equal(headSlot.endMin, directSlot.endMin);
    assert.equal(headSlot.active, true);
    assert.equal(headApprovalRes.rows[0]?.state, "APPROVED");
    assert.equal(headApprovalRes.rows[0]?.reviewerId, fixtures.headId);
    assert.equal(headApprovalRes.rows[0]?.reviewNote, headApprovalNote);

    const headAudit = await querySlotCreationAudit(db, headSlot.id);
    assert.equal(headAudit.entity, directAudit.entity);
    assert.equal(headAudit.action, directAudit.action);
    assert.equal(headAudit.operation, "admin.createTimeSlot");
    assert.equal(headAudit.kind, "ACTION");
    assert.equal(headAudit.userId, fixtures.headId);
    assert.equal(headAudit.approvalId, headApprovalId);
    assert.equal(headAudit.details?.outcome, "APPLIED");
    assert.equal(headAudit.details?.actorRole, "HEAD");
    assert.equal(headAudit.details?.changes?.[0]?.entity, "TimeSlot");
    assert.equal(headAudit.details?.changes?.[0]?.write, "create");

    assert.equal(headGov.submission.userId, fixtures.carolId);
    assert.equal(headGov.submission.details?.outcome, "PENDING");
    assert.equal(headGov.decision.userId, fixtures.headId);
    assert.equal(headGov.decision.details?.outcome, "APPROVED");
    assert.equal(headGov.decision.details?.note, headApprovalNote);
    assert.equal(headGov.decision.details?.reviewerRole, "HEAD");

    // Rejection control: Carol queues a slot, Morgan rejects -> 0 TimeSlots created.
    const rejectApprovalId = await queueTimeSlotAsCoordinator({
      carolPage,
      carolMon,
      baseUrl,
      db,
      fixtures,
      label: rejectedLabel,
    });

    await decideApprovalInUi(morganPage, baseUrl, {
      approvalId: rejectApprovalId,
      expectedText: rejectedLabel,
      note: rejectNote,
      approve: false,
    });

    const [
      rejectedSlotsRes,
      rejectedApprovalRes,
      rejectedActionAudits,
      rejectGov,
    ] = await Promise.all([
      db.query(`SELECT id FROM "TimeSlot" WHERE label = $1`, [rejectedLabel]),
      db.query(
        `SELECT state, "reviewerId", "reviewNote"
           FROM "ApprovalRequest" WHERE id = $1`,
        [rejectApprovalId],
      ),
      db.query(
        `SELECT id FROM "AuditLog"
           WHERE "approvalId" = $1 AND kind = 'ACTION'`,
        [rejectApprovalId],
      ),
      queryGovernanceAudits(db, rejectApprovalId),
    ]);
    assert.equal(
      rejectedSlotsRes.rowCount,
      0,
      "Rejected proposal must create 0 TimeSlot rows.",
    );
    assert.equal(rejectedApprovalRes.rows[0]?.state, "REJECTED");
    assert.equal(rejectedApprovalRes.rows[0]?.reviewerId, fixtures.morganId);
    assert.equal(rejectedApprovalRes.rows[0]?.reviewNote, rejectNote);
    assert.equal(
      rejectedActionAudits.rowCount,
      0,
      "Rejected proposal must produce 0 ACTION AuditLog rows.",
    );
    assert.equal(rejectGov.submission.userId, fixtures.carolId);
    assert.equal(rejectGov.submission.details?.outcome, "PENDING");
    assert.equal(rejectGov.decision.userId, fixtures.morganId);
    assert.equal(rejectGov.decision.details?.outcome, "REJECTED");
    assert.equal(rejectGov.decision.details?.note, rejectNote);

    await morganPage.reload({ waitUntil: "domcontentloaded" });
    await morganPage
      .getByText(rejectedLabel)
      .first()
      .waitFor({ timeout: 10_000 });
    await morganPage
      .getByText(/^Rejected$/i)
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await morganPage
        .getByRole("button", { name: /^Approve and Apply$/ })
        .count(),
      0,
      "Rejected request must not offer Approve after reload.",
    );
    assert.equal(
      await morganPage
        .getByRole("button", { name: /^Reject with Feedback$/ })
        .count(),
      0,
      "Rejected request must not offer Reject after reload.",
    );

    // Clean up our 3 synthetic Saturday time slots before Part 2 (and also in finally on abort).
    await db.query(`DELETE FROM "TimeSlot" WHERE label = ANY($1::text[])`, [
      syntheticSlotLabels,
    ]);

    // ------------------------------------------------------------------------
    // Part 2A: Legacy `admin.undoAudit` Fail-Closed Verification
    // ------------------------------------------------------------------------
    const undoResp = await morganContext.request.post(
      `${baseUrl}/api/trpc/admin.undoAudit`,
      {
        data: { json: { auditId: "nonexistent" } },
        headers: {
          "content-type": "application/json",
          origin: E2E_CANONICAL_AUTH_URL,
          "x-trpc-source": "nextjs-react",
        },
      },
    );
    assert.equal(
      undoResp.status(),
      412,
      `Expected legacy admin.undoAudit to fail closed with HTTP 412, got ${undoResp.status()}.`,
    );
    const undoBody = await undoResp.json();
    const undoCode =
      undoBody?.error?.json?.data?.code ?? undoBody?.error?.data?.code;
    const undoMessage = String(
      undoBody?.error?.json?.message ?? undoBody?.error?.message ?? "",
    );
    assert.equal(
      undoCode,
      "PRECONDITION_FAILED",
      `Expected PRECONDITION_FAILED for legacy admin.undoAudit, got ${JSON.stringify(undoBody)}.`,
    );
    assert.ok(
      undoMessage.includes("Legacy undo"),
      `Expected legacy admin.undoAudit message to mention "Legacy undo", got "${undoMessage}".`,
    );

    // ------------------------------------------------------------------------
    // Part 2B: Seed Isolated Synthetic ACTIVE Tutor (zero mutation to demo accounts)
    // ------------------------------------------------------------------------
    // Roster-only (unlinked) ACTIVE Tutor keeps `admin.updateTutor`'s status transition
    // confined to `Tutor.status` without invoking `syncAccountPerson` (which increments
    // `Person.revision` and intentionally marks a linked identity binding as changed).
    await db.query(
      `INSERT INTO "Tutor" (
         id, "firstName", "lastName", "englishName", "nameFieldsConfirmed",
         username, email, status, "preferredAssignedBlocks", "workloadPreferenceVersion",
         "gradeLevel", "academicallyGraduated", "gradeSchoolYear", "gradeConfirmedAt"
       ) VALUES (
         $1, $2, $3, $4, true,
         $5, $6, 'ACTIVE'::"TutorStatus", 1, 1,
         11, false, $7, NOW()
       )`,
      [
        syntheticTutorId,
        syntheticFirstName,
        syntheticLastName,
        syntheticFullName,
        syntheticUsername,
        syntheticEmail,
        fixtures.activeSchoolYear,
      ],
    );

    // ------------------------------------------------------------------------
    // Step 1: Drive ACTIVE -> ARCHIVED via /admin/tutors (auto-captures checkpoint)
    // ------------------------------------------------------------------------
    await morganPage.goto(`${baseUrl}/admin/tutors`, {
      waitUntil: "domcontentloaded",
    });
    const searchInput = morganPage.locator('input[type="search"]').first();
    await searchInput.waitFor({ timeout: 10_000 });
    await searchInput.fill(syntheticUsername);

    const syntheticRow = morganPage
      .locator("tbody tr")
      .filter({ hasText: syntheticFullName })
      .first();
    await syntheticRow.waitFor({ timeout: 10_000 });
    await syntheticRow.getByText(/^Active$/).waitFor({ timeout: 10_000 });

    await syntheticRow.getByRole("button", { name: /^Edit Profile$/ }).click();

    const editDialog = morganPage
      .locator("dialog[open]")
      .filter({ hasText: "Edit Profile" })
      .first();
    await editDialog.waitFor({ timeout: 10_000 });

    const statusSelect = editDialog.locator('select[name="status"]');
    await statusSelect.waitFor({ timeout: 10_000 });
    await statusSelect.selectOption("ARCHIVED");

    await editDialog.getByRole("button", { name: /^Save profile$/ }).click();

    const overrideModal = morganPage
      .locator("dialog[open]")
      .filter({ hasText: "Save Staff Profile Override?" })
      .first();
    await overrideModal.waitFor({ timeout: 10_000 });

    await overrideModal.locator("textarea").fill(archiveReason);

    // Wait for the 3s INTERVENTION_REVIEW_DELAY_MS countdown to enable Save profile.
    const overrideConfirmBtn = overrideModal
      .locator("button:not([disabled])", { hasText: /Save profile/i })
      .first();
    await overrideConfirmBtn.waitFor({ timeout: 10_000 });

    const [updateTutorResp] = await Promise.all([
      morganPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("admin.updateTutor"),
      ),
      overrideConfirmBtn.click(),
    ]);
    assert.equal(
      updateTutorResp.status(),
      200,
      `Expected admin.updateTutor HTTP 200, got ${updateTutorResp.status()}.`,
    );
    await overrideModal
      .getByText("Change applied.")
      .waitFor({ timeout: 10_000 });

    const [archivedTutorRes, checkpointRes] = await Promise.all([
      db.query(`SELECT status FROM "Tutor" WHERE id = $1`, [syntheticTutorId]),
      db.query(
        `SELECT id, "actionId", adapter, "sourceEntity", "sourceId"
         FROM "RecoveryCheckpoint"
         WHERE adapter = 'PARTICIPANT_TUTOR' AND "sourceId" = $1
         ORDER BY "createdAt" DESC`,
        [syntheticTutorId],
      ),
    ]);
    assert.equal(
      archivedTutorRes.rows[0]?.status,
      "ARCHIVED",
      "Expected synthetic Tutor status to be ARCHIVED after profile override.",
    );
    assert.equal(
      checkpointRes.rowCount,
      1,
      `Expected 1 auto-captured PARTICIPANT_TUTOR RecoveryCheckpoint for ${syntheticTutorId}, found ${checkpointRes.rowCount}.`,
    );
    const checkpoint = checkpointRes.rows[0];
    assert.equal(checkpoint.sourceEntity, "Tutor");

    // ------------------------------------------------------------------------
    // Step 2: Reviewed Restoration on /admin/recovery (with 3s review delay check)
    // ------------------------------------------------------------------------
    await morganPage.goto(`${baseUrl}/admin/recovery`, {
      waitUntil: "domcontentloaded",
    });
    const checkpointRow = morganPage
      .locator("tbody tr")
      .filter({ hasText: syntheticTutorId })
      .first();
    await checkpointRow
      .waitFor({ state: "visible", timeout: 8_000 })
      .catch(() => undefined);
    if (await checkpointRow.isVisible()) {
      await checkpointRow.getByRole("button", { name: /^Compare$/ }).click();
    } else {
      await morganPage.getByLabel("Checkpoint reference").fill(checkpoint.id);
      await morganPage
        .getByRole("button", { name: /^Inspect checkpoint$/ })
        .click();
    }

    const reviewSection = morganPage.locator(
      'section[aria-label="Reviewed Restoration"]',
    );
    await reviewSection.waitFor({ timeout: 10_000 });
    await reviewSection
      .getByText(syntheticTutorId)
      .first()
      .waitFor({ timeout: 10_000 });
    await reviewSection
      .getByText(/^Complete$/)
      .first()
      .waitFor({ timeout: 10_000 });
    await reviewSection
      .getByText(/^Eligible for review$/)
      .first()
      .waitFor({ timeout: 10_000 });

    await reviewSection
      .getByLabel("Restoration reason")
      .fill(restorationReason);
    await reviewSection
      .getByRole("button", { name: /^Review restoration$/ })
      .click();

    const restoreModal = morganPage
      .locator("dialog[open]")
      .filter({ hasText: "Confirm the Reviewed Restoration" })
      .first();
    await restoreModal.waitFor({ timeout: 10_000 });

    const restoreConfirmBtn = restoreModal.locator("button.btn-danger").first();
    await restoreConfirmBtn.waitFor({ timeout: 5_000 });
    assert.equal(
      await restoreConfirmBtn.isDisabled(),
      true,
      "Restore confirmation button must start disabled during the 3-second review delay.",
    );

    const enabledRestoreConfirmBtn = restoreModal
      .locator("button.btn-danger:not([disabled])", {
        hasText: /Restore reviewed checkpoint/i,
      })
      .first();
    await enabledRestoreConfirmBtn.waitFor({ timeout: 10_000 });

    const [restoreResp] = await Promise.all([
      morganPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("recovery.restoreCheckpoint"),
      ),
      enabledRestoreConfirmBtn.click(),
    ]);
    assert.equal(
      restoreResp.status(),
      200,
      `Expected recovery.restoreCheckpoint HTTP 200, got ${restoreResp.status()}.`,
    );
    await restoreModal.waitFor({ state: "detached", timeout: 10_000 });

    const receiptSection = morganPage.locator(
      'section[aria-label="Recovery Receipt"]',
    );
    await receiptSection.waitFor({ timeout: 10_000 });
    await receiptSection
      .getByText(restorationReason)
      .first()
      .waitFor({ timeout: 10_000 });

    // ------------------------------------------------------------------------
    // Step 3: Verify DB State Restoration, Receipt, REVERSAL Audit & Reload UI
    // ------------------------------------------------------------------------
    const [restoredTutorRes, receiptRes, reversalAuditRes] = await Promise.all([
      db.query(`SELECT status FROM "Tutor" WHERE id = $1`, [syntheticTutorId]),
      db.query(
        `SELECT id, "actionId", "actorId", reason, channel
         FROM "RecoveryReceipt"
         WHERE "actionId" = $1`,
        [checkpoint.actionId],
      ),
      db.query(
        `SELECT id, kind, operation, entity, "entityId", "userId", details
         FROM "AuditLog"
         WHERE kind = 'REVERSAL'
           AND operation = 'recovery.restoreCheckpoint'
           AND "entityId" = $1`,
        [syntheticTutorId],
      ),
    ]);

    assert.equal(
      restoredTutorRes.rows[0]?.status,
      "ACTIVE",
      "Expected synthetic Tutor status to be restored to ACTIVE.",
    );
    assert.equal(
      receiptRes.rowCount,
      1,
      "Expected exactly 1 RecoveryReceipt for the restored checkpoint.",
    );
    const receipt = receiptRes.rows[0];
    assert.equal(receipt.reason, restorationReason);
    assert.equal(receipt.channel, "WEBSITE");
    assert.equal(receipt.actorId, fixtures.morganId);

    assert.equal(
      reversalAuditRes.rowCount,
      1,
      "Expected exactly 1 REVERSAL AuditLog row for recovery.restoreCheckpoint.",
    );
    const reversalAudit = reversalAuditRes.rows[0];
    assert.equal(reversalAudit.entity, "Tutor");
    assert.equal(reversalAudit.userId, fixtures.morganId);
    assert.equal(reversalAudit.details?.checkpointId, checkpoint.id);
    assert.equal(reversalAudit.details?.receiptId, receipt.id);

    // Reload the exact checkpoint URL and confirm idempotent receipt + no double-restore.
    await morganPage.goto(
      `${baseUrl}/admin/recovery?checkpoint=${encodeURIComponent(checkpoint.id)}`,
      { waitUntil: "domcontentloaded" },
    );
    const reloadedReview = morganPage.locator(
      'section[aria-label="Reviewed Restoration"]',
    );
    await reloadedReview.waitFor({ timeout: 10_000 });
    await reloadedReview
      .getByText(/^Restoration already recorded$/)
      .first()
      .waitFor({ timeout: 10_000 });
    const reloadedReviewBtn = reloadedReview
      .getByRole("button", { name: /^Review restoration$/ })
      .first();
    await reloadedReviewBtn.waitFor({ timeout: 10_000 });
    assert.equal(
      await reloadedReviewBtn.isDisabled(),
      true,
      "Review restoration button must remain disabled after restoration is recorded.",
    );

    const reloadedReceipt = morganPage.locator(
      'section[aria-label="Recovery Receipt"]',
    );
    await reloadedReceipt.waitFor({ timeout: 10_000 });
    await reloadedReceipt
      .getByText(restorationReason)
      .first()
      .waitFor({ timeout: 10_000 });

    // Confirm restored Active status renders on `/admin/tutors`.
    const tutorsLoadPromise = morganPage.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        res.url().includes("admin.tutors") &&
        res.status() === 200,
      { timeout: 15_000 },
    );
    await morganPage.goto(`${baseUrl}/admin/tutors`, {
      waitUntil: "domcontentloaded",
    });
    await tutorsLoadPromise;
    const postSearchInput = morganPage.locator('input[type="search"]').first();
    await postSearchInput.waitFor({ timeout: 10_000 });
    await postSearchInput.fill("");
    await postSearchInput.fill(syntheticFullName);

    const restoredRow = morganPage
      .locator("tbody tr")
      .filter({ hasText: syntheticFullName })
      .first();
    await restoredRow.waitFor({ timeout: 10_000 });
    await restoredRow.getByText(/^Active$/).waitFor({ timeout: 10_000 });

    carolMon.assertClean("approvals-recovery-carol");
    morganMon.assertClean("approvals-recovery-morgan");
    headMon.assertClean("approvals-recovery-head");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "track2-approvals-parity-and-recovery",
    );
    throw error;
  } finally {
    await db
      .query(`DELETE FROM "TimeSlot" WHERE label = ANY($1::text[])`, [
        syntheticSlotLabels,
      ])
      .catch(() => undefined);
    await carolContext.close();
    await morganContext.close();
    await headContext.close();
  }
}
