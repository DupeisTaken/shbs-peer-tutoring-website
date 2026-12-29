import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  E2E_CANONICAL_AUTH_URL,
  attachPageMonitors,
  captureFailureArtifacts,
  signInViaCredentialsApi,
} from "../browser.mjs";
import { DEMO_PASSWORD, E2E_ACCOUNTS } from "../fixtures.mjs";

const BUILTIN_LOCALES = new Set([
  "en",
  "zh",
  "es",
  "ja",
  "ko",
  "el",
  "de",
  "fr",
]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function formatDateTimeInTz(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function addDays(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isoWeekday(dateKey) {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay() || 7;
}

function minToHm(minutes) {
  const h = String(Math.floor(minutes / 60)).padStart(2, "0");
  const m = String(minutes % 60).padStart(2, "0");
  return `${h}:${m}`;
}

/** Convert a YYYY-MM-DD + minute-of-day wall clock in `timeZone` into a UTC Date. */
function parseProgramWallClock(dateKey, minuteOfDay, timeZone) {
  const target = `${dateKey}T${minToHm(minuteOfDay)}`;
  const wallMs = Date.parse(`${target}:00Z`);
  const offsets = new Set();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const probe = wallMs + hours * 3_600_000;
    const shown = Date.parse(
      `${formatDateTimeInTz(new Date(probe), timeZone)}:00Z`,
    );
    offsets.add(shown - probe);
  }
  const matches = [...offsets]
    .map((offset) => new Date(wallMs - offset))
    .filter((d) => formatDateTimeInTz(d, timeZone) === target);
  if (matches.length !== 1) {
    throw new Error(
      `Failed to resolve unique instant for ${target} in ${timeZone}.`,
    );
  }
  return matches[0];
}

function isSchoolDay(dateKey, schoolDayOverrides) {
  const override = schoolDayOverrides.get(dateKey);
  if (override !== undefined) return override;
  return isoWeekday(dateKey) <= 5;
}

function isPausedByExistingCalendar(dateKey, activePauses) {
  return activePauses.some(
    (row) => dateKey >= row.date && dateKey <= row.endDate,
  );
}

/** Execute a non-batched tRPC POST mutation using a browser context's authenticated cookies. */
async function postTrpc(context, baseUrl, procedure, input, meta) {
  const body = meta ? { json: input, meta } : { json: input };
  const res = await context.request.post(`${baseUrl}/api/trpc/${procedure}`, {
    headers: {
      "content-type": "application/json",
      origin: E2E_CANONICAL_AUTH_URL,
    },
    data: body,
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  return {
    status: res.status(),
    ok: res.ok(),
    data: payload?.result?.data?.json ?? null,
    error: payload?.error?.json ?? null,
    raw: payload,
  };
}

/** Fill and submit an open AttendanceForm dialog. */
async function fillAttendanceDialog(
  dialog,
  { startTime, endTime, ratingValue = 4, comments },
) {
  const startInput = dialog.locator("#attendance-start");
  const endInput = dialog.locator("#attendance-end");
  await startInput.waitFor({ timeout: 10_000 });
  await startInput.fill(startTime);
  await endInput.fill(endTime);

  const ratingGroups = dialog.locator('[role="radiogroup"]');
  const groupCount = await ratingGroups.count();
  assert.equal(
    groupCount,
    5,
    `Expected 5 Likert rating radiogroups in attendance dialog, found ${groupCount}.`,
  );
  const choiceIndex = ratingValue - 1;
  for (let i = 0; i < groupCount; i += 1) {
    const label = ratingGroups.nth(i).locator("label").nth(choiceIndex);
    await label.click();
    const checked = await label.locator('input[type="radio"]').isChecked();
    assert.equal(
      checked,
      true,
      `Expected rating group ${i + 1} option ${ratingValue} to be checked.`,
    );
  }

  const commentsInput = dialog.locator("#attendance-comments");
  await commentsInput.fill(comments);
}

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

/** Seed isolated Track 3 tutor, tutee, pairing, cohorts, and verified signup user. */
async function seedTrack3Fixtures(db, fixtures, runId) {
  const [
    termRes,
    settingsRes,
    aliceRes,
    policyDocsRes,
    languagesRes,
    schoolDaysRes,
    programDaysRes,
  ] = await Promise.all([
    db.query(
      `SELECT id, "schoolYear", quarter, "startDate", "endDate"
       FROM "Term" WHERE active = true LIMIT 1`,
    ),
    db.query(`SELECT "timeZone" FROM "ProgramSettings" WHERE id = 'program'`),
    db.query(`SELECT "passwordHash" FROM "User" WHERE email = $1 LIMIT 1`, [
      E2E_ACCOUNTS.tutorAlice.identifier,
    ]),
    db.query(
      `SELECT locale, title, body, version FROM "PolicyDocument"
       WHERE slug = 'tutor-policy' ORDER BY locale ASC`,
    ),
    db.query(`SELECT code FROM "Language"`),
    db.query(
      `SELECT date, "isSchoolDay" FROM "SchoolCalendarDay" WHERE active = true`,
    ),
    db.query(
      `SELECT date, "endDate", "schedulingEffect", active FROM "ProgramCalendarDay"`,
    ),
  ]);

  const term = termRes.rows[0];
  assert.ok(term, "Expected an active Term for Track 3 E2E scenario.");
  const termId = fixtures.activeTermId ?? term.id;
  const schoolYear = fixtures.activeSchoolYear ?? term.schoolYear;
  const timeZone = settingsRes.rows[0]?.timeZone ?? "Asia/Shanghai";
  const passwordHash = aliceRes.rows[0]?.passwordHash;
  assert.ok(
    passwordHash,
    "Expected Alice's passwordHash to clone for isolated Track 3 accounts.",
  );

  // Use a dedicated isolated room so Track 3's pairing and dated cohorts never
  // collide with demo room bookings or RoomUnavailability blocks.
  const roomId = `e2e-t3-room-${runId}`;
  const roomName = `E2E T3 Room ${runId}`;
  await db.query(
    `INSERT INTO "Room" (id, name, "programOrder", "patrolOrder", "restrictToAllowedSlots")
     VALUES ($1, $2, 999, 999, false)`,
    [roomId, roomName],
  );
  const room = { id: roomId, name: roomName };

  const existingLangCodes = new Set(languagesRes.rows.map((r) => r.code));
  const activePolicyDocs = policyDocsRes.rows
    .filter(
      (doc) =>
        BUILTIN_LOCALES.has(doc.locale) || existingLangCodes.has(doc.locale),
    )
    .map((doc) => ({
      locale: doc.locale,
      title: doc.title,
      body: doc.body,
      version: doc.version,
    }));
  assert.ok(
    activePolicyDocs.some((d) => d.locale === "en" && d.body.trim()),
    "Expected published English tutor-policy document.",
  );
  const tutorPolicyRevision = sha256(JSON.stringify(activePolicyDocs));

  const schoolDayOverrides = new Map(
    schoolDaysRes.rows.map((r) => [r.date, Boolean(r.isSchoolDay)]),
  );
  const activePauses = programDaysRes.rows.filter(
    (r) => r.active && r.schedulingEffect === "PAUSE_REGULAR",
  );
  const allProgramDayStartDates = new Set(
    programDaysRes.rows.map((r) => r.date),
  );

  const now = new Date();
  const schoolToday = formatDateTimeInTz(now, timeZone).slice(0, 10);
  const todayWeekday = isoWeekday(schoolToday);
  const windowStart = addDays(schoolToday, 1 - todayWeekday);
  const windowEnd = addDays(windowStart, 13);

  const termStart = term.startDate
    ? new Date(term.startDate).toISOString().slice(0, 10)
    : null;
  const termEnd = term.endDate
    ? new Date(term.endDate).toISOString().slice(0, 10)
    : null;

  // Pick 4 distinct recent past school dates (Cohorts 1, 2, 2b, 3), all strictly < schoolToday
  // so endsAt < NOW() and canRecordAttendance === true immediately.
  const pastDates = [];
  for (let back = 1; back <= 90 && pastDates.length < 4; back += 1) {
    const candidate = addDays(schoolToday, -back);
    if (termStart && candidate < termStart) break;
    if (
      isSchoolDay(candidate, schoolDayOverrides) &&
      !isPausedByExistingCalendar(candidate, activePauses)
    ) {
      pastDates.push(candidate);
    }
  }
  if (pastDates.length < 4) {
    // Fallback ignoring termStart if active term just started today.
    for (let back = 1; back <= 90 && pastDates.length < 4; back += 1) {
      const candidate = addDays(schoolToday, -back);
      if (
        !pastDates.includes(candidate) &&
        isSchoolDay(candidate, schoolDayOverrides) &&
        !isPausedByExistingCalendar(candidate, activePauses)
      ) {
        pastDates.push(candidate);
      }
    }
  }
  assert.equal(
    pastDates.length,
    4,
    `Expected 4 distinct past school dates for Track 3 cohorts, got ${pastDates.length}.`,
  );

  // Pick 1 future school date strictly > schoolToday and within [windowStart, windowEnd]
  // with no pre-existing ProgramCalendarDay row on that start date (expectedVersion = 0).
  let futurePauseDate = null;
  for (
    let candidate = addDays(schoolToday, 1);
    candidate <= windowEnd;
    candidate = addDays(candidate, 1)
  ) {
    if (termEnd && candidate > termEnd) break;
    if (
      isSchoolDay(candidate, schoolDayOverrides) &&
      !isPausedByExistingCalendar(candidate, activePauses) &&
      !allProgramDayStartDates.has(candidate)
    ) {
      futurePauseDate = candidate;
      break;
    }
  }
  assert.ok(
    futurePauseDate,
    `Expected an available future school date between ${addDays(schoolToday, 1)} and ${windowEnd}.`,
  );

  const latinTag = runIdToLatinTag(runId);
  const tutorId = `e2e-t3-tutor-${runId}`;
  const tutorUserId = `e2e-t3-user-${runId}`;
  const tutorLastName = `Tutor${latinTag}`;
  const tutorName = `Track ${tutorLastName}`;
  const tutorEmail = `e2e-t3-tutor-${runId}@example.invalid`;
  const tutorUsername = `e2et3${runId}`;
  const tuteeId = `e2e-t3-tutee-${runId}`;
  const tuteeLastName = `Student${latinTag}`;
  const tuteeName = `Track ${tuteeLastName}`;
  const pairingId = `e2e-t3-pair-${runId}`;
  const subject = "Mathematics";
  const futureWeekday = isoWeekday(futurePauseDate);
  const startMin = 900; // 15:00
  const endMin = 945; // 15:45 (45 min required by SessionPlanCohort_clock_check)

  await db.query(
    `INSERT INTO "Tutor" (
       id, "firstName", "lastName", "englishName", "nameFieldsConfirmed",
       username, email, status, "preferredAssignedBlocks",
       "workloadPreferenceVersion", "gradeLevel", "gradeSchoolYear",
       "gradeConfirmedAt", "updatedAt"
     ) VALUES ($1, $2, $3, $4, true, $5, $6, 'ACTIVE', 1, 1, 11, $7, NOW(), NOW())`,
    [
      tutorId,
      "Track",
      tutorLastName,
      tutorName,
      tutorUsername,
      tutorEmail,
      schoolYear,
    ],
  );

  await db.query(
    `INSERT INTO "User" (
       id, name, "firstName", "lastName", email, username, "passwordHash",
       "mustChangePassword", "emailVerifiedAt", role, "tutorId",
       "emailLocale", "gradeLevel"
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, false, NOW(), 'TUTOR', $8, 'en', 11)`,
    [
      tutorUserId,
      tutorName,
      "Track",
      tutorLastName,
      tutorEmail,
      tutorUsername,
      passwordHash,
      tutorId,
    ],
  );

  await db.query(
    `INSERT INTO "AcademicProfile" (
       "userId", status, "gradeLevel", "schoolYear", "confirmedAt", "reconfirmRequired"
     ) VALUES ($1, 'REPORTED', 11, $2, NOW(), false)`,
    [tutorUserId, schoolYear],
  );

  await db.query(
    `INSERT INTO "PolicyAcceptance" (
       id, "userId", slug, revision, snapshot, signature
     ) VALUES ($1, $2, 'tutor-policy', $3, $4::jsonb, $5)`,
    [
      `e2e-t3-pol-${runId}`,
      tutorUserId,
      tutorPolicyRevision,
      JSON.stringify(activePolicyDocs),
      tutorName,
    ],
  );

  // Seed at least one active TutorAvailability slot so TutorOnboardingGate
  // does not intercept `/dashboard` on initial navigation.
  const activeSlotRes = await db.query(
    `SELECT id FROM "TimeSlot" WHERE active = true ORDER BY "dayOfWeek" ASC, "startMin" ASC LIMIT 1`,
  );
  if (activeSlotRes.rows[0]?.id) {
    await db.query(
      `INSERT INTO "TutorAvailability" ("tutorId", "slotId")
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [tutorId, activeSlotRes.rows[0].id],
    );
  }

  await db.query(
    `INSERT INTO "Tutee" (
       id, "englishName", "firstName", "lastName", email, "gradeLevel",
       status, "updatedAt"
     ) VALUES ($1, $2, $3, $4, $5, '10', 'ACTIVE', NOW())`,
    [
      tuteeId,
      tuteeName,
      "Track",
      tuteeLastName,
      `e2e-t3-tutee-${runId}@example.invalid`,
    ],
  );

  await db.query(
    `INSERT INTO "Pairing" (
       id, subject, "dayOfWeek", "startMin", "endMin", "scheduleConfirmed",
       "tutorId", "termId", "roomId", "roomMode"
     ) VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, 'FIXED')`,
    [
      pairingId,
      subject,
      futureWeekday,
      startMin,
      endMin,
      tutorId,
      termId,
      room.id,
    ],
  );

  await db.query(
    `INSERT INTO "PairingTutee" ("pairingId", "tuteeId") VALUES ($1, $2)`,
    [pairingId, tuteeId],
  );

  const rosterHash = sha256(JSON.stringify([[pairingId, subject, [tuteeId]]]));
  const createCohort = async ({ key, date, generationKey }) => {
    const planId = `e2e-t3-plan-${key}-${runId}`;
    const cohortId = `e2e-t3-cohort-${key}-${runId}`;
    const participantId = `e2e-t3-part-${key}-${runId}`;
    const startsAt = parseProgramWallClock(date, startMin, timeZone);
    const endsAt = new Date(startsAt.getTime() + 45 * 60_000);

    await db.query(
      `INSERT INTO "SessionPlan" (
         id, "generationKey", "tutorId", "termId", "originalDate", "timeZone",
         kind, "sourceFingerprint", "sourceScheduleFingerprint", "updatedAt"
       ) VALUES ($1, $2, $3, $4, $5, $6, 'REGULAR', $7, '', NOW())`,
      [planId, generationKey, tutorId, termId, date, timeZone, rosterHash],
    );
    await db.query(
      `INSERT INTO "SessionPlanAssignment" (
         "planId", "pairingId", subject, "tuteeIds", "primary"
       ) VALUES ($1, $2, $3, $4::jsonb, true)`,
      [planId, pairingId, subject, JSON.stringify([tuteeId])],
    );
    await db.query(
      `INSERT INTO "SessionPlanCohort" (
         id, "planId", date, "startMin", "endMin", "startsAt", "endsAt",
         "roomId", online, rescheduled, "sourceInvalidated",
         "refreshSuppressed", status, version, "updatedAt"
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, false, false, false, 'SCHEDULED', 1, NOW())`,
      [cohortId, planId, date, startMin, endMin, startsAt, endsAt, room.id],
    );
    await db.query(
      `INSERT INTO "SessionPlanParticipant" (
         id, "planId", "tuteeId", "cohortId", status, "scheduleOverride",
         "calendarSuppressed", "tutoringPauseSuppressed", version, "updatedAt"
       ) VALUES ($1, $2, $3, $4, 'SCHEDULED', false, false, false, 1, NOW())`,
      [participantId, planId, tuteeId, cohortId],
    );
    return { planId, cohortId, date, startsAt, endsAt };
  };

  const cohort1 = await createCohort({
    key: "c1",
    date: pastDates[0],
    generationKey: `e2e-t3-${runId}:c1:${pastDates[0]}`,
  });
  const cohort2 = await createCohort({
    key: "c2",
    date: pastDates[1],
    generationKey: `e2e-t3-${runId}:c2:${pastDates[1]}`,
  });
  const cohort2b = await createCohort({
    key: "c2b",
    date: pastDates[2],
    generationKey: `e2e-t3-${runId}:c2b:${pastDates[2]}`,
  });
  const cohort3 = await createCohort({
    key: "c3",
    date: pastDates[3],
    generationKey: `e2e-t3-${runId}:c3:${pastDates[3]}`,
  });
  const cohort4 = await createCohort({
    key: "c4",
    date: futurePauseDate,
    generationKey: `regular:${termId}:${pairingId}:${futurePauseDate}:${rosterHash}`,
  });

  // Seed an isolated verified student user (with no prior StudentSurvey or Tutee)
  // so Test 4 exercises the live /tutee-signup retired-slot validation path
  // (`tutee.submitSignedInSurvey` -> `normalizeStudentSignupAnswers`) without
  // tripping the production-mode disabled SMTP guard in `stageStudentSignupIntent`.
  const retireUserId = `e2e-t3-retire-user-${runId}`;
  const retireEmail = `e2e-retire-${runId}@example.invalid`;
  const retireUsername = `e2eret${runId}`;
  const retireLastName = `Test${latinTag}`;
  const retireName = `Retire ${retireLastName}`;
  await db.query(
    `INSERT INTO "User" (
       id, name, "firstName", "lastName", email, username, "passwordHash",
       "mustChangePassword", "emailVerifiedAt", role, "emailLocale", "gradeLevel"
     ) VALUES ($1, $2, 'Retire', $3, $4, $5, $6, false, NOW(), 'STUDENT', 'en', 10)`,
    [
      retireUserId,
      retireName,
      retireLastName,
      retireEmail,
      retireUsername,
      passwordHash,
    ],
  );
  await db.query(
    `INSERT INTO "AcademicProfile" (
       "userId", status, "gradeLevel", "schoolYear", "confirmedAt", "reconfirmRequired"
     ) VALUES ($1, 'REPORTED', 10, $2, NOW(), false)`,
    [retireUserId, schoolYear],
  );

  return {
    termId,
    schoolYear,
    timeZone,
    schoolToday,
    roomId: room.id,
    tutorId,
    tutorUserId,
    tutorName,
    tutorAccount: {
      identifier: tutorEmail,
      password: DEMO_PASSWORD,
    },
    tuteeId,
    pairingId,
    cohort1,
    cohort2,
    cohort2b,
    cohort3,
    cohort4,
    retireEmail,
    retireName,
    retireAccount: {
      identifier: retireEmail,
      password: DEMO_PASSWORD,
    },
  };
}

/**
 * Track 3: Attendance, Service Hours & Multi-User Contention.
 * 1A. Real browser attendance recording + 10/11-min rounding pivot (71m -> 3.0h)
 *     + tutor dashboard & admin `/admin/service-hours` verification.
 * 1B. Two-tab conflicting attendance submission (Tab A wins, Tab B gets CONFLICT,
 *     zero double-crediting) + true concurrent `Promise.all` same-payload idempotency.
 * 2. Unusual duration (>135m) warning modal -> review hold (`shCount = 0`,
 *    PENDING `SessionFlag`) -> Admin dismissal on `/admin/session-flags` releasing
 *    5.0h (`5h` -> `10h`).
 * 3. Break-period (`ProgramCalendarDay` `PAUSE_REGULAR`) reconciliation pausing
 *    future Cohort 4, hiding Record Attendance, showing ProgramCalendarNotice,
 *    and rejecting direct `tutor.submitAttendance` with `CONFLICT`.
 * 4. Retired `TimeSlot` handling during live `/tutee-signup` submission
 *    (`BAD_REQUEST` + zero DB rows + gone on reload) and graceful tutor
 *    `AvailabilityEditor` save filtering out inactive slots.
 */
export async function runAttendanceContentionScenario({
  browser,
  baseUrl,
  db,
  fixtures,
  runId,
}) {
  const seed = await seedTrack3Fixtures(db, fixtures, runId);

  const tutorContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const adminContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const signupContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const anonContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const pages = [];

  let createdBreakDay = null;

  try {
    const tutorPageA = await tutorContext.newPage();
    const adminPage = await adminContext.newPage();
    pages.push(tutorPageA, adminPage);
    const monA = attachPageMonitors(tutorPageA);
    const monAdmin = attachPageMonitors(adminPage);

    await Promise.all([
      signInViaCredentialsApi(tutorPageA, baseUrl, seed.tutorAccount),
      signInViaCredentialsApi(adminPage, baseUrl, E2E_ACCOUNTS.adminMorgan),
    ]);

    // =========================================================================
    // 1A. Real Browser Attendance Recording + Rounding Pivot (71 min -> 3.0 h)
    // =========================================================================
    await tutorPageA.goto(`${baseUrl}/dashboard#attendance`, {
      waitUntil: "domcontentloaded",
    });

    const cohort1Card = tutorPageA.locator(`#session-${seed.cohort1.cohortId}`);
    await cohort1Card.waitFor({ timeout: 15_000 });
    await cohort1Card
      .getByRole("button", { name: /^Record attendance$/i })
      .click();

    const dialog1 = tutorPageA.locator("dialog[open]").first();
    await dialog1.waitFor({ timeout: 10_000 });
    await fillAttendanceDialog(dialog1, {
      startTime: "15:00",
      endTime: "16:11", // 71 min -> roundToHalfHour(71)=1.5h * factor(2) = 3.0h
      ratingValue: 4,
      comments: `E2E rounding check ${runId}`,
    });

    const [submit1Resp] = await Promise.all([
      tutorPageA.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutor.submitAttendance"),
      ),
      dialog1.getByRole("button", { name: /^Submit Attendance$/i }).click(),
    ]);
    assert.equal(
      submit1Resp.status(),
      200,
      `Expected Cohort 1 submitAttendance HTTP 200, got ${submit1Resp.status()}.`,
    );
    await tutorPageA
      .locator('[role="status"]')
      .filter({ hasText: /Saved\./i })
      .first()
      .waitFor({ timeout: 10_000 });

    await dialog1.getByRole("button", { name: /^Close$/i }).click();
    await dialog1.waitFor({ state: "detached", timeout: 10_000 });

    const c1Sessions = await db.query(
      `SELECT id, "durationMin", "shFactor", "shCount", comments
       FROM "Session" WHERE "planningCohortId" = $1`,
      [seed.cohort1.cohortId],
    );
    assert.equal(
      c1Sessions.rowCount,
      1,
      `Expected exactly 1 Session row for Cohort 1, found ${c1Sessions.rowCount}.`,
    );
    assert.equal(c1Sessions.rows[0].durationMin, 71);
    assert.equal(c1Sessions.rows[0].shFactor, 2);
    assert.equal(Number(c1Sessions.rows[0].shCount), 3);

    const c1Cohort = await db.query(
      `SELECT status FROM "SessionPlanCohort" WHERE id = $1`,
      [seed.cohort1.cohortId],
    );
    assert.equal(c1Cohort.rows[0]?.status, "RECORDED");

    // Verify Tutor Dashboard Service Hours displays 3 h.
    await tutorPageA.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    const hoursSection = tutorPageA.locator(
      'section[aria-label="Service Hours"]',
    );
    await hoursSection.waitFor({ timeout: 10_000 });
    const hoursText1 = await hoursSection.innerText();
    assert.match(
      hoursText1,
      /\b3\s*h\b/i,
      `Expected Service Hours section to show 3 h after Cohort 1, got: ${hoursText1}`,
    );

    // Verify Admin sees T's 3 hours on /admin/service-hours.
    await adminPage.goto(`${baseUrl}/admin/service-hours`, {
      waitUntil: "domcontentloaded",
    });
    const searchInput = adminPage.locator('input[type="search"]').first();
    await searchInput.waitFor({ timeout: 15_000 });
    await searchInput.fill(seed.tutorName);
    const adminTutorRow = adminPage
      .locator("tbody tr")
      .filter({ hasText: seed.tutorName })
      .first();
    await adminTutorRow.waitFor({ timeout: 10_000 });
    const adminRowText = await adminTutorRow.innerText();
    assert.match(
      adminRowText,
      /\b3(\.0+)?\b/,
      `Expected /admin/service-hours row for ${seed.tutorName} to reflect 3 hours, got: ${adminRowText}`,
    );

    // =========================================================================
    // 1B. Two-Tab Conflicting Submission & Concurrent Same-Payload Idempotency
    // =========================================================================
    const tutorPageB = await tutorContext.newPage();
    pages.push(tutorPageB);
    const monB = attachPageMonitors(tutorPageB);

    await Promise.all([
      tutorPageA.goto(`${baseUrl}/dashboard#attendance`, {
        waitUntil: "domcontentloaded",
      }),
      tutorPageB.goto(`${baseUrl}/dashboard#attendance`, {
        waitUntil: "domcontentloaded",
      }),
    ]);

    const c2CardA = tutorPageA.locator(`#session-${seed.cohort2.cohortId}`);
    const c2CardB = tutorPageB.locator(`#session-${seed.cohort2.cohortId}`);
    await Promise.all([
      c2CardA.waitFor({ timeout: 15_000 }),
      c2CardB.waitFor({ timeout: 15_000 }),
    ]);

    await Promise.all([
      c2CardA.getByRole("button", { name: /^Record attendance$/i }).click(),
      c2CardB.getByRole("button", { name: /^Record attendance$/i }).click(),
    ]);

    const dialog2A = tutorPageA.locator("dialog[open]").first();
    const dialog2B = tutorPageB.locator("dialog[open]").first();
    await Promise.all([
      dialog2A.waitFor({ timeout: 10_000 }),
      dialog2B.waitFor({ timeout: 10_000 }),
    ]);

    const tabAWinnerComment = `Tab A winner ${runId}`;
    const tabBLoserComment = `Tab B loser ${runId}`;
    await Promise.all([
      fillAttendanceDialog(dialog2A, {
        startTime: "15:00",
        endTime: "15:45", // 45 min -> 1.0h * 2 = 2.0h
        ratingValue: 5,
        comments: tabAWinnerComment,
      }),
      fillAttendanceDialog(dialog2B, {
        startTime: "15:00",
        endTime: "15:45",
        ratingValue: 3,
        comments: tabBLoserComment,
      }),
    ]);

    // Tab A submits first and succeeds.
    const [submit2AResp] = await Promise.all([
      tutorPageA.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutor.submitAttendance"),
      ),
      dialog2A.getByRole("button", { name: /^Submit Attendance$/i }).click(),
    ]);
    assert.equal(submit2AResp.status(), 200);
    await tutorPageA
      .locator('[role="status"]')
      .filter({ hasText: /Saved\./i })
      .first()
      .waitFor({ timeout: 10_000 });
    await dialog2A.getByRole("button", { name: /^Close$/i }).click();
    await dialog2A.waitFor({ state: "detached", timeout: 10_000 });

    // Tab B submits with conflicting comments -> must reject with CONFLICT alert.
    const disposeTabBConflict = monB.allowExpectedConsoleError(
      (text) =>
        (text.includes("tutor.submitAttendance") &&
          (/Attendance already exists for this block/i.test(text) ||
            /already exists/i.test(text) ||
            /CONFLICT/i.test(text))) ||
        text.includes("status of 409"),
      { maxMatches: 2 },
    );
    const [submit2BResp] = await Promise.all([
      tutorPageB.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutor.submitAttendance"),
      ),
      dialog2B.getByRole("button", { name: /^Submit Attendance$/i }).click(),
    ]);
    assert.ok(
      submit2BResp.status() === 409 || submit2BResp.status() === 200,
      `Expected Tab B conflict response HTTP 409 or 200 (streamed), got ${submit2BResp.status()}.`,
    );
    await tutorPageB
      .locator('[role="alert"]')
      .filter({ hasText: /already exists/i })
      .first()
      .waitFor({ timeout: 10_000 });
    disposeTabBConflict();

    const c2Sessions = await db.query(
      `SELECT id, "durationMin", "shFactor", "shCount", comments
       FROM "Session" WHERE "planningCohortId" = $1`,
      [seed.cohort2.cohortId],
    );
    assert.equal(
      c2Sessions.rowCount,
      1,
      `Expected exactly 1 Session row for Cohort 2, found ${c2Sessions.rowCount}.`,
    );
    assert.equal(c2Sessions.rows[0].comments, tabAWinnerComment);
    assert.equal(Number(c2Sessions.rows[0].shCount), 2);

    const hoursAfterC2 = await db.query(
      `SELECT COALESCE(SUM("shCount"), 0) AS total FROM "Session" WHERE "tutorId" = $1`,
      [seed.tutorId],
    );
    assert.equal(
      Number(hoursAfterC2.rows[0].total),
      5,
      "Tutor total hours after Cohort 1 (3h) + Cohort 2 (2h) must equal 5h.",
    );

    monB.assertClean("attendance-tutor-tabB");
    await tutorPageB.close();

    // True concurrent same-payload idempotency via simultaneous Promise.all POSTs
    // against fresh Cohort 2b (4-min block -> 0h so running milestone stays 5h).
    const idempotentPayload = {
      cohortId: seed.cohort2b.cohortId,
      expectedCohortVersion: 1,
      pairingId: seed.pairingId,
      date: `${seed.cohort2b.date}T00:00:00.000Z`,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId: seed.tuteeId, status: "PRESENT" }],
      startMin: 900,
      endMin: 904,
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      comments: `Idempotent burst ${runId}`,
      actualRoomId: seed.roomId,
      online: false,
    };
    const [idemRes1, idemRes2] = await Promise.all([
      postTrpc(
        tutorContext,
        baseUrl,
        "tutor.submitAttendance",
        idempotentPayload,
        { values: { date: ["Date"] } },
      ),
      postTrpc(
        tutorContext,
        baseUrl,
        "tutor.submitAttendance",
        idempotentPayload,
        { values: { date: ["Date"] } },
      ),
    ]);
    assert.equal(
      idemRes1.status,
      200,
      `Expected first idempotent burst call HTTP 200, got ${idemRes1.status}: ${JSON.stringify(idemRes1.raw)}`,
    );
    assert.equal(
      idemRes2.status,
      200,
      `Expected second idempotent burst call HTTP 200, got ${idemRes2.status}: ${JSON.stringify(idemRes2.raw)}`,
    );
    assert.ok(
      idemRes1.data?.id && idemRes1.data.id === idemRes2.data?.id,
      `Expected identical session.id from concurrent idempotent calls, got ${idemRes1.data?.id} vs ${idemRes2.data?.id}.`,
    );

    const c2bSessions = await db.query(
      `SELECT id FROM "Session" WHERE "planningCohortId" = $1`,
      [seed.cohort2b.cohortId],
    );
    assert.equal(
      c2bSessions.rowCount,
      1,
      `Expected exactly 1 Session row for Cohort 2b after concurrent burst, found ${c2bSessions.rowCount}.`,
    );

    // =========================================================================
    // 2. Review Hold (SessionFlag) & Admin Dismissal Credit Release on Cohort 3
    // =========================================================================
    // Use reload() rather than same-URL goto("/dashboard#attendance") (which is a
    // Chromium no-op when already on that hash) so fresh SSR Service Hours load.
    await tutorPageA.reload({ waitUntil: "domcontentloaded" });
    await tutorPageA
      .locator('section[aria-label="Service Hours"]')
      .getByText(/^5\s*h$/i)
      .first()
      .waitFor({ timeout: 10_000 });

    const cohort3Card = tutorPageA.locator(`#session-${seed.cohort3.cohortId}`);
    await cohort3Card.waitFor({ timeout: 15_000 });
    await cohort3Card
      .getByRole("button", { name: /^Record attendance$/i })
      .click();

    const dialog3 = tutorPageA.locator("dialog[open]").first();
    await dialog3.waitFor({ timeout: 10_000 });
    await fillAttendanceDialog(dialog3, {
      startTime: "14:00",
      endTime: "16:30", // 150 min (>135 min -> unusual_duration warning + credit hold)
      ratingValue: 5,
      comments: `E2E unusual duration hold ${runId}`,
    });

    await dialog3.getByRole("button", { name: /^Submit Attendance$/i }).click();

    const warningModal = tutorPageA
      .locator("dialog[open]:modal")
      .filter({ hasText: /Confirm Attendance Submission/i })
      .last();
    await warningModal.waitFor({ timeout: 10_000 });

    const [submit3Resp] = await Promise.all([
      tutorPageA.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutor.submitAttendance"),
      ),
      warningModal.getByRole("button", { name: /^Submit Anyway$/i }).click(),
    ]);
    assert.equal(submit3Resp.status(), 200);
    await tutorPageA
      .locator('[role="status"]')
      .filter({ hasText: /Saved\./i })
      .first()
      .waitFor({ timeout: 10_000 });

    const c3SessionRes = await db.query(
      `SELECT id, "durationMin", "shFactor", "shCount"
       FROM "Session" WHERE "planningCohortId" = $1`,
      [seed.cohort3.cohortId],
    );
    assert.equal(c3SessionRes.rowCount, 1);
    const c3Session = c3SessionRes.rows[0];
    assert.equal(c3Session.durationMin, 150);
    assert.equal(
      c3Session.shFactor,
      0,
      "Held session must start with shFactor = 0.",
    );
    assert.equal(
      Number(c3Session.shCount),
      0,
      "Held session must start with shCount = 0.",
    );

    const flagRes = await db.query(
      `SELECT id, expected, observed, state
       FROM "SessionFlag" WHERE "sessionId" = $1`,
      [c3Session.id],
    );
    assert.equal(
      flagRes.rowCount,
      1,
      "Expected 1 PENDING SessionFlag for held Cohort 3.",
    );
    assert.equal(flagRes.rows[0].expected, -1);
    assert.equal(flagRes.rows[0].observed, -1);
    assert.equal(flagRes.rows[0].state, "PENDING");
    const flagId = flagRes.rows[0].id;

    // Reload Tutor dashboard -> Service Hours must remain 5 h while held.
    await tutorPageA.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    const hoursHeldText = await tutorPageA
      .locator('section[aria-label="Service Hours"]')
      .innerText();
    assert.match(
      hoursHeldText,
      /\b5\s*h\b/i,
      `Expected Service Hours to remain 5 h while Cohort 3 is held, got: ${hoursHeldText}`,
    );

    // Admin dismisses the pending flag via /admin/session-flags UI.
    await adminPage.goto(`${baseUrl}/admin/session-flags`, {
      waitUntil: "domcontentloaded",
    });
    const flagCard = adminPage
      .locator("section.card")
      .filter({ hasText: seed.tutorName })
      .first();
    await flagCard.waitFor({ timeout: 15_000 });
    await flagCard.getByRole("button", { name: /^Dismiss as Valid$/i }).click();

    const dismissModal = adminPage
      .locator("dialog[open]:modal")
      .filter({ hasText: seed.tutorName })
      .first();
    await dismissModal.waitFor({ timeout: 10_000 });
    await dismissModal
      .locator("textarea")
      .fill(`Verified extended session ${runId}`);

    const [decideFlagResp] = await Promise.all([
      adminPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("admin.decideSessionFlag"),
      ),
      dismissModal.getByRole("button", { name: /^Dismiss as Valid$/i }).click(),
    ]);
    assert.equal(decideFlagResp.status(), 200);
    await dismissModal.waitFor({ state: "detached", timeout: 10_000 });

    const postFlagRes = await db.query(
      `SELECT state, "resolvedById" FROM "SessionFlag" WHERE id = $1`,
      [flagId],
    );
    assert.equal(postFlagRes.rows[0]?.state, "DISMISSED");
    assert.equal(postFlagRes.rows[0]?.resolvedById, fixtures.morganId);

    const postC3Session = await db.query(
      `SELECT "shFactor", "shCount" FROM "Session" WHERE id = $1`,
      [c3Session.id],
    );
    assert.equal(postC3Session.rows[0]?.shFactor, 2);
    assert.equal(
      Number(postC3Session.rows[0]?.shCount),
      5,
      "Dismissing Cohort 3 flag must release roundToHalfHour(150)*2 = 5.0h.",
    );

    // Reload Tutor dashboard -> Service Hours must reflect released 10 h.
    await tutorPageA.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    await tutorPageA
      .locator('section[aria-label="Service Hours"]')
      .getByText(/^10\s*h$/i)
      .first()
      .waitFor({ timeout: 10_000 });

    // =========================================================================
    // 3. Break-Period (ProgramCalendarDay PAUSE_REGULAR) Sessions
    // =========================================================================
    const breakReason = `E2E Break Period ${runId}`;
    const setBreakRes = await postTrpc(
      adminContext,
      baseUrl,
      "program.setCalendarDay",
      {
        date: seed.cohort4.date,
        endDate: seed.cohort4.date,
        reason: breakReason,
        schedulingEffect: "PAUSE_REGULAR",
        expectedVersion: 0,
      },
    );
    assert.equal(
      setBreakRes.status,
      200,
      `Expected program.setCalendarDay HTTP 200, got ${setBreakRes.status}: ${JSON.stringify(setBreakRes.raw)}`,
    );
    createdBreakDay = {
      date: seed.cohort4.date,
      version: setBreakRes.data?.version ?? 1,
    };

    const pausedCohortDb = await db.query(
      `SELECT c.status, c.version, p."tutoringPauseSuppressed"
       FROM "SessionPlanCohort" c
       JOIN "SessionPlanParticipant" p ON p."cohortId" = c.id
       WHERE c.id = $1`,
      [seed.cohort4.cohortId],
    );
    assert.equal(pausedCohortDb.rows[0]?.status, "CANCELLED");
    assert.equal(pausedCohortDb.rows[0]?.tutoringPauseSuppressed, true);
    const pausedCohortVersion = pausedCohortDb.rows[0]?.version ?? 2;

    // 1) In the default Upcoming Schedule view on `/dashboard`, ScheduleNotices
    // displays the active break pause AND the paused regular cohort is suppressed
    // from upcoming attendance duties (`isCohortInUpcomingAgenda` returns false).
    await tutorPageA.goto(`${baseUrl}/dashboard`, {
      waitUntil: "domcontentloaded",
    });

    await tutorPageA
      .getByText(breakReason)
      .first()
      .waitFor({ timeout: 15_000 });
    await tutorPageA
      .getByText(/Regular tutoring paused/i)
      .first()
      .waitFor({ timeout: 10_000 });
    await tutorPageA.locator("#session-agenda-title").waitFor({
      timeout: 15_000,
    });
    assert.equal(
      await tutorPageA.locator(`#session-${seed.cohort4.cohortId}`).count(),
      0,
      "Paused regular cohort must be suppressed from the Upcoming agenda view.",
    );

    // 2) Deep-linking to `#session-<cohort4Id>` switches to the All view where
    // the paused/cancelled cohort renders without any Record attendance action.
    await tutorPageA.goto(
      `${baseUrl}/dashboard#session-${seed.cohort4.cohortId}`,
      { waitUntil: "domcontentloaded" },
    );
    const cohort4Card = tutorPageA.locator(`#session-${seed.cohort4.cohortId}`);
    await cohort4Card.waitFor({ timeout: 15_000 });
    await cohort4Card
      .getByText(/Regular tutoring paused|Cancelled/i)
      .first()
      .waitFor({ timeout: 10_000 });
    assert.equal(
      await cohort4Card
        .getByRole("button", { name: /Record attendance/i })
        .count(),
      0,
      "Paused break-period cohort must not render a Record attendance button.",
    );

    // Direct tutor.submitAttendance targeting the paused cohort (using schoolToday
    // so the future-date guard doesn't mask the paused/cancelled CONFLICT check)
    // must fail closed with CONFLICT.
    const pausedSubmitRes = await postTrpc(
      tutorContext,
      baseUrl,
      "tutor.submitAttendance",
      {
        cohortId: seed.cohort4.cohortId,
        expectedCohortVersion: pausedCohortVersion,
        pairingId: seed.pairingId,
        date: `${seed.schoolToday}T00:00:00.000Z`,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: seed.tuteeId, status: "PRESENT" }],
        startMin: 900,
        endMin: 945,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        comments: `Blocked paused submit ${runId}`,
        actualRoomId: seed.roomId,
        online: false,
      },
      { values: { date: ["Date"] } },
    );
    assert.equal(
      pausedSubmitRes.status,
      409,
      `Expected paused cohort submitAttendance HTTP 409 CONFLICT, got ${pausedSubmitRes.status}: ${JSON.stringify(pausedSubmitRes.raw)}`,
    );
    assert.equal(pausedSubmitRes.error?.data?.code, "CONFLICT");

    // =========================================================================
    // 4. Retired Signup Slot Handling (TimeSlot.active = false)
    // =========================================================================
    const retiredSlotLabel = `E2E Retire Slot ${runId}`;
    const createSlotRes = await postTrpc(
      adminContext,
      baseUrl,
      "admin.createTimeSlot",
      {
        label: retiredSlotLabel,
        dayOfWeek: 7, // Sunday
        startMin: 540, // 09:00
        endMin: 600, // 10:00
      },
    );
    assert.equal(
      createSlotRes.status,
      200,
      `Expected admin.createTimeSlot HTTP 200, got ${createSlotRes.status}: ${JSON.stringify(createSlotRes.raw)}`,
    );
    const retiredSlotId = createSlotRes.data?.id;
    assert.ok(retiredSlotId, "Expected created synthetic TimeSlot id.");

    // Open Tutor T's AvailabilityEditor FIRST (and leave it open) BEFORE
    // filling /tutee-signup so signupPage stays the focused active tab and
    // does not fire a window-focus `tutee.signupOptions` refetch before submit.
    await tutorPageA.goto(`${baseUrl}/dashboard#tutor-preferences`, {
      waitUntil: "domcontentloaded",
    });
    const editAvailBtn = tutorPageA
      .locator("#tutor-preferences")
      .getByRole("button", { name: /Edit availability/i })
      .first();
    await editAvailBtn.waitFor({ timeout: 15_000 });
    await editAvailBtn.click();

    const availDialog = tutorPageA.locator("dialog[open]").first();
    await availDialog.waitFor({ timeout: 10_000 });
    const tutorRetiredSlotBtn = availDialog
      .locator('[role="group"] button')
      .filter({ hasText: retiredSlotLabel })
      .first();
    await tutorRetiredSlotBtn.waitFor({ timeout: 10_000 });
    if ((await tutorRetiredSlotBtn.getAttribute("aria-pressed")) !== "true") {
      await tutorRetiredSlotBtn.click();
    }
    assert.equal(
      await tutorRetiredSlotBtn.getAttribute("aria-pressed"),
      "true",
      "Expected retired slot to be selected in Tutor AvailabilityEditor before retirement.",
    );

    const tutorOtherSlotBtn = availDialog
      .locator('[role="group"] button')
      .filter({ hasText: /\(\d{2}:\d{2}–\d{2}:\d{2}\)/ })
      .filter({ hasNotText: retiredSlotLabel })
      .first();
    await tutorOtherSlotBtn.waitFor({ timeout: 10_000 });
    if ((await tutorOtherSlotBtn.getAttribute("aria-pressed")) !== "true") {
      await tutorOtherSlotBtn.click();
    }
    assert.equal(
      await tutorOtherSlotBtn.getAttribute("aria-pressed"),
      "true",
      "Expected active slot to remain selected in Tutor AvailabilityEditor.",
    );

    // Now open /tutee-signup in a fresh verified student context so it remains
    // focused while Admin retires the slot via API.
    const signupPage = await signupContext.newPage();
    pages.push(signupPage);
    const monSignup = attachPageMonitors(signupPage);
    await signInViaCredentialsApi(signupPage, baseUrl, seed.retireAccount);
    await signupPage.goto(`${baseUrl}/tutee-signup`, {
      waitUntil: "domcontentloaded",
    });

    const subjectSelects = signupPage.locator("#tutee-signup-subjects select");
    await subjectSelects.first().waitFor({ timeout: 15_000 });
    const firstSelect = subjectSelects.nth(0);
    const secondSelect = subjectSelects.nth(1);

    // Wait until the form fieldset is enabled (options + policy + captcha settled).
    await signupPage.waitForFunction(
      () => {
        const fs = document
          .querySelector("#tutee-signup-identity")
          ?.closest("fieldset");
        return Boolean(fs && !fs.disabled);
      },
      null,
      { timeout: 15_000 },
    );

    // Fill any required identity/contact inputs that aren't already prefilled.
    const identitySection = signupPage.locator("#tutee-signup-identity");
    const gradeSelect = identitySection.locator("select").first();
    if ((await gradeSelect.count()) > 0 && !(await gradeSelect.inputValue())) {
      const gradeOpts = await gradeSelect
        .locator("option")
        .evaluateAll((opts) => opts.map((o) => o.value).filter(Boolean));
      assert.ok(gradeOpts.length > 0);
      await gradeSelect.selectOption(gradeOpts[0]);
    }
    const emailContactBtn = identitySection
      .locator('[role="group"] button')
      .filter({ hasText: /^Email$/i })
      .first();
    if ((await emailContactBtn.count()) > 0) {
      await emailContactBtn.click();
    }
    const reqInputs = identitySection.locator("input[required]");
    const reqCount = await reqInputs.count();
    for (let i = 0; i < reqCount; i += 1) {
      const input = reqInputs.nth(i);
      const isReadOnly = (await input.getAttribute("readonly")) !== null;
      if (!isReadOnly && (await input.inputValue()).trim() === "") {
        const type = (await input.getAttribute("type")) ?? "text";
        await input.fill(type === "tel" ? "555-0199" : "Email");
      }
    }

    // Select 2 distinct subjects.
    const subjectOpts = await firstSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => o.value).filter(Boolean));
    assert.ok(
      subjectOpts.length >= 2,
      `Expected >=2 active signup subjects, found ${subjectOpts.length}.`,
    );
    await firstSelect.selectOption(subjectOpts[0]);
    await secondSelect.selectOption(subjectOpts[1]);

    // Check BOTH the synthetic slot AND one other active slot (2-slot minimum).
    const availSection = signupPage.locator("#tutee-signup-availability");
    const retiredSlotChoice = availSection
      .locator("label")
      .filter({ hasText: retiredSlotLabel })
      .first();
    await retiredSlotChoice.waitFor({ timeout: 10_000 });
    await retiredSlotChoice.click();
    assert.equal(
      await retiredSlotChoice.locator('input[type="checkbox"]').isChecked(),
      true,
    );

    const otherSlotChoice = availSection
      .locator("label")
      .filter({ hasNotText: retiredSlotLabel })
      .first();
    await otherSlotChoice.waitFor({ timeout: 10_000 });
    await otherSlotChoice.click();
    assert.equal(
      await otherSlotChoice.locator('input[type="checkbox"]').isChecked(),
      true,
    );

    // Complete policy agreement + signature.
    const agreementSection = signupPage.locator("#tutee-signup-agreement");
    const agreeCheckbox = agreementSection
      .locator('input[type="checkbox"]')
      .first();
    await agreeCheckbox.waitFor();
    if (await agreeCheckbox.isDisabled()) {
      await agreementSection.locator("button").first().click();
      const policyDialog = signupPage.locator("dialog:modal");
      await policyDialog.waitFor({ timeout: 10_000 });
      const scrollRegion = policyDialog.locator('[role="region"]').first();
      await scrollRegion.waitFor();
      await scrollRegion.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      const doneBtn = policyDialog
        .getByRole("button", { name: /I've read this|^Done$/i })
        .first();
      await doneBtn.waitFor({ timeout: 10_000 });
      await doneBtn.click();
      await policyDialog.waitFor({ state: "detached", timeout: 10_000 });
    }
    await agreeCheckbox.check();
    const signatureInput = agreementSection
      .locator('input:not([type="checkbox"])')
      .first();
    if ((await signatureInput.count()) > 0) {
      await signatureInput.fill(seed.retireName);
    }

    // Admin now retires the synthetic slot while BOTH forms remain open.
    const retireSlotRes = await postTrpc(
      adminContext,
      baseUrl,
      "admin.updateTimeSlot",
      {
        id: retiredSlotId,
        label: retiredSlotLabel,
        dayOfWeek: 7,
        startMin: 540,
        endMin: 600,
        active: false,
      },
    );
    assert.equal(
      retireSlotRes.status,
      200,
      `Expected admin.updateTimeSlot retire HTTP 200, got ${retireSlotRes.status}: ${JSON.stringify(retireSlotRes.raw)}`,
    );

    // Submit the stale /tutee-signup tab immediately (without reloading).
    const disposeRetiredSlotError = monSignup.allowExpectedConsoleError(
      (text) =>
        ((text.includes("tutee.submitSignedInSurvey") ||
          text.includes("tutee.submitSurvey")) &&
          (text.includes(
            "Choose distinct active subjects and available time slots",
          ) ||
            text.includes("code: BAD_REQUEST"))) ||
        text.includes("status of 400"),
      { maxMatches: 2 },
    );
    const [retireSubmitResp] = await Promise.all([
      signupPage.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          (res.url().includes("tutee.submitSignedInSurvey") ||
            res.url().includes("tutee.submitSurvey")),
      ),
      signupPage.locator('main button[type="submit"]').first().click(),
    ]);
    assert.ok(
      retireSubmitResp.status() === 400 || retireSubmitResp.status() === 200,
      `Expected stale retired-slot signup rejection HTTP 400 or 200 (streamed), got ${retireSubmitResp.status()}.`,
    );
    await signupPage
      .locator('[role="alert"]')
      .filter({
        hasText: /Choose distinct active subjects and available time slots/i,
      })
      .first()
      .waitFor({ timeout: 10_000 });
    disposeRetiredSlotError();

    // Verify 0 StudentSignupIntent / StudentSurvey rows persisted for retireEmail.
    const [intentCountRes, surveyCountRes] = await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS count FROM "StudentSignupIntent" WHERE email = $1`,
        [seed.retireEmail],
      ),
      db.query(
        `SELECT COUNT(*)::int AS count FROM "StudentSurvey" WHERE email = $1`,
        [seed.retireEmail],
      ),
    ]);
    assert.equal(
      intentCountRes.rows[0]?.count,
      0,
      "Retired-slot signup rejection must not create StudentSignupIntent rows.",
    );
    assert.equal(
      surveyCountRes.rows[0]?.count,
      0,
      "Retired-slot signup rejection must not create StudentSurvey rows.",
    );

    // Fresh anonymous /tutee-signup load must no longer list the retired slot.
    const anonPage = await anonContext.newPage();
    pages.push(anonPage);
    const monAnon = attachPageMonitors(anonPage);
    await anonPage.goto(`${baseUrl}/tutee-signup`, {
      waitUntil: "domcontentloaded",
    });
    await anonPage
      .locator("#tutee-signup-availability label")
      .first()
      .waitFor({ timeout: 15_000 });
    assert.equal(
      await anonPage
        .locator("#tutee-signup-availability")
        .getByText(retiredSlotLabel)
        .count(),
      0,
      "Retired TimeSlot must no longer appear in #tutee-signup-availability on fresh load.",
    );

    // Save Tutor T's still-open AvailabilityEditor containing the retired slot:
    // must succeed cleanly without error and NOT persist the inactive slot.
    const [saveAvailResp] = await Promise.all([
      tutorPageA.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          res.url().includes("tutor.setAvailability"),
      ),
      availDialog.getByRole("button", { name: /^Save Availability$/i }).click(),
    ]);
    assert.equal(
      saveAvailResp.status(),
      200,
      `Expected tutor.setAvailability to succeed gracefully with retired slot, got HTTP ${saveAvailResp.status()}.`,
    );
    await tutorPageA
      .locator('[role="status"]')
      .filter({ hasText: /Saved\./i })
      .first()
      .waitFor({ timeout: 10_000 });
    await tutorRetiredSlotBtn.waitFor({ state: "detached", timeout: 10_000 });

    const tutorAvailDb = await db.query(
      `SELECT "slotId" FROM "TutorAvailability" WHERE "tutorId" = $1`,
      [seed.tutorId],
    );
    const savedSlotIds = tutorAvailDb.rows.map((r) => r.slotId);
    assert.ok(
      savedSlotIds.length >= 1,
      "Expected active slot to be persisted in TutorAvailability.",
    );
    assert.equal(
      savedSlotIds.includes(retiredSlotId),
      false,
      "Inactive retired TimeSlot must NOT be persisted in TutorAvailability.",
    );

    monA.assertClean("attendance-tutor-tabA");
    monAdmin.assertClean("attendance-admin");
    monSignup.assertClean("attendance-signup-retire");
    monAnon.assertClean("attendance-anon-tutee-signup");
    return { pages };
  } catch (error) {
    error.__e2eArtifactDir = await captureFailureArtifacts(
      pages,
      "track3-attendance-hours-and-contention",
    );
    throw error;
  } finally {
    if (createdBreakDay) {
      await postTrpc(adminContext, baseUrl, "program.removeCalendarDay", {
        date: createdBreakDay.date,
        expectedVersion: createdBreakDay.version,
      }).catch(() => undefined);
    }
    await Promise.allSettled([
      tutorContext.close(),
      adminContext.close(),
      signupContext.close(),
      anonContext.close(),
    ]);
  }
}
