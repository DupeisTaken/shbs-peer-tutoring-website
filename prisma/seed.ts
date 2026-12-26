/**
 * Seed script for local/dev databases — a rich, idempotent dataset that demonstrates the
 * full system (subjects/levels, tutors, tutee + tutor requests, pairings, attendance with
 * computed service hours, discipline cards, adjustments, interview workflow, announcements,
 * meetings, notifications).
 *
 * Idempotent: fixed ids + upserts, so it can be run repeatedly. Run with `npm run db:seed`.
 */
import "dotenv/config";
import { seedId } from "./demo-support";
import { createDemoPrismaClient } from "./demo-client";
import {
  DEMO_ADMIN_USER_ID,
  DEMO_PASSWORD,
  DEMO_TERM_NAME,
} from "./demo-constants";
import { seedModernWorkflows } from "./demo-workflows";
import { seedSchoolHoursReport } from "./demo-reporting";
import { seedDemoAcademics } from "./demo-academics";
import { seedDemoScenarios } from "./demo-scenarios";
import {
  DEMO_LESSONS as PAIRINGS,
  demoAssignmentId,
  seedDemoPairings,
} from "./demo-pairings";
import {
  LEVELS,
  ROOMS,
  SUBJECTS,
  TIME_SLOTS,
  daysAgo,
  hm,
  seedCatalogues,
  seedUsername,
} from "./seed-catalogues";
import {
  APPLICATIONS,
  CARDS,
  REGISTRATION_CODES,
  SESSIONS,
  TUTEE_REMOVALS,
  TUTOR_STATUS_REQUESTS,
  seedActivityAndAuditFixtures,
  seedHistoryTerms,
} from "./seed-history";
import { hashPassword } from "../src/server/auth/password";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required to seed.");
const db = createDemoPrismaClient(connectionString);

type Role = "HEAD" | "ADMIN" | "COORDINATOR" | "TUTOR";
type TutorStatus = "ACTIVE" | "PENDING" | "GRADUATED" | "OPTED_OUT" | "ARCHIVED";

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

const TUTORS = [
  { id: seedId("tutor-alice"), firstName: "Alice", lastName: "Chen", altNames: "陈爱丽", email: "alice@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-bob"), firstName: "Bob", lastName: "Liu", altNames: "刘波", email: "bob@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-carol"), firstName: "Carol", lastName: "Wang", altNames: null, email: "carol@example.edu", status: "ACTIVE" as TutorStatus, role: "COORDINATOR" as Role },
  { id: seedId("tutor-david"), firstName: "David", lastName: "Zhao", altNames: "赵大卫", email: "david@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-gina"), firstName: "Gina", lastName: "Hill", altNames: null, email: "gina@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-harold"), firstName: "Harold", lastName: "Adams", altNames: null, email: "harold@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-iris"), firstName: "Iris", lastName: "Patel", altNames: null, email: "iris@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-jason"), firstName: "Jason", lastName: "Kim", altNames: "金在勋", email: "jason@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-karen"), firstName: "Karen", lastName: "Diaz", altNames: null, email: "karen@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-leo"), firstName: "Leo", lastName: "Murphy", altNames: null, email: "leo@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-mona"), firstName: "Mona", lastName: "Rossi", altNames: null, email: "mona@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-nora"), firstName: "Nora", lastName: "Park", altNames: "박노라", email: "nora@example.edu", status: "ACTIVE" as TutorStatus, role: "TUTOR" as Role },
  // Lifecycle showcase — each non-active status so the admin roster + tutor dashboards demo them:
  //  PENDING   -> must self-activate on the dashboard (shows the availability prompt).
  //  OPTED_OUT -> read-only; has a pending reentry request (see TUTOR_STATUS_REQUESTS).
  //  GRADUATED -> aged out; read-only.
  //  ARCHIVED  -> removed from rotation; read-only.
  { id: seedId("tutor-evan"), firstName: "Evan", lastName: "Tutor", altNames: null, email: "evan@example.edu", status: "PENDING" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-oscar"), firstName: "Oscar", lastName: "Brown", altNames: null, email: "oscar@example.edu", status: "OPTED_OUT" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-pia"), firstName: "Pia", lastName: "Novak", altNames: null, email: "pia@example.edu", status: "GRADUATED" as TutorStatus, role: "TUTOR" as Role },
  { id: seedId("tutor-reese"), firstName: "Reese", lastName: "Cole", altNames: null, email: "reese@example.edu", status: "ARCHIVED" as TutorStatus, role: "TUTOR" as Role },
].map((t, i) => {
  // Demo grades cycling 9–12 (some G12s so a year-refresh shows graduation/aging).
  const gradeLevel = 9 + (i % 4);
  return {
    ...t,
    englishName: `${t.firstName} ${t.lastName}`,
    gradeLevel,
    // Usernames are initialised with the class-of year (e.g. "achen29").
    username: seedUsername(t.firstName, t.lastName, gradeLevel),
  };
});

const TUTEES = [
  { id: seedId("tutee-emma"), englishName: "Emma Sun", gradeLevel: "9", firstChoiceId: seedId("course-math") },
  { id: seedId("tutee-frank"), englishName: "Frank Wu", gradeLevel: "10", firstChoiceId: seedId("course-math") },
  { id: seedId("tutee-grace"), englishName: "Grace Lin", gradeLevel: "9", firstChoiceId: seedId("course-physics") },
  { id: seedId("tutee-henry"), englishName: "Henry Xu", gradeLevel: "11", firstChoiceId: seedId("course-english") },
  { id: seedId("tutee-ivy"), englishName: "Ivy Yang", gradeLevel: "10", firstChoiceId: seedId("course-english") },
  { id: seedId("tutee-jack"), englishName: "Jack Zhou", gradeLevel: "12", firstChoiceId: seedId("course-english") },
  { id: seedId("tutee-liam"), englishName: "Liam Foster", gradeLevel: "9", firstChoiceId: seedId("course-math") },
  { id: seedId("tutee-mia"), englishName: "Mia Reed", gradeLevel: "10", firstChoiceId: seedId("course-chemistry") },
  { id: seedId("tutee-noah"), englishName: "Noah Bell", gradeLevel: "11", firstChoiceId: seedId("course-apcalc") },
  { id: seedId("tutee-olivia"), englishName: "Olivia Ward", gradeLevel: "9", firstChoiceId: seedId("course-chemistry") },
  { id: seedId("tutee-peter"), englishName: "Peter Gray", gradeLevel: "12", firstChoiceId: seedId("course-physics") },
  { id: seedId("tutee-quinn"), englishName: "Quinn Lee", gradeLevel: "10", firstChoiceId: seedId("course-spanish") },
  { id: seedId("tutee-rachel"), englishName: "Rachel Cole", gradeLevel: "11", firstChoiceId: seedId("course-apenglit") },
  { id: seedId("tutee-sam"), englishName: "Sam Diaz", gradeLevel: "9", firstChoiceId: seedId("course-apush") },
  { id: seedId("tutee-tina"), englishName: "Tina Hong", gradeLevel: "10", firstChoiceId: seedId("course-apcalc") },
  { id: seedId("tutee-umar"), englishName: "Umar Khan", gradeLevel: "12", firstChoiceId: seedId("course-economics") },
  { id: seedId("tutee-vera"), englishName: "Vera Ng", gradeLevel: "11", firstChoiceId: seedId("course-apcs") },
  { id: seedId("tutee-will"), englishName: "Will Tan", gradeLevel: "9", firstChoiceId: seedId("course-spanish") },
  { id: seedId("tutee-xena"), englishName: "Xena Ross", gradeLevel: "10", firstChoiceId: seedId("course-apush") },
  { id: seedId("tutee-yuki"), englishName: "Yuki Sato", gradeLevel: "11", firstChoiceId: seedId("course-apcs") },
  { id: seedId("tutee-aaron"), englishName: "Aaron Webb", gradeLevel: "9", firstChoiceId: seedId("course-algebra2") },
  { id: seedId("tutee-bella"), englishName: "Bella Cruz", gradeLevel: "10", firstChoiceId: seedId("course-apbio") },
  { id: seedId("tutee-cory"), englishName: "Cory Flynn", gradeLevel: "11", firstChoiceId: seedId("course-precalc") },
  { id: seedId("tutee-dana"), englishName: "Dana Iverson", gradeLevel: "12", firstChoiceId: seedId("course-economics") },
  { id: seedId("tutee-eli"), englishName: "Eli Mercer", gradeLevel: "9", firstChoiceId: seedId("course-apbio") },
  { id: seedId("tutee-faye"), englishName: "Faye Okafor", gradeLevel: "10", firstChoiceId: seedId("course-precalc") },
  { id: seedId("tutee-gabe"), englishName: "Gabe Solis", gradeLevel: "11", firstChoiceId: seedId("course-apbio") },
  { id: seedId("tutee-hana"), englishName: "Hana Kato", gradeLevel: "9", firstChoiceId: seedId("course-precalc") },
  { id: seedId("tutee-ian"), englishName: "Ian Boyd", gradeLevel: "10", firstChoiceId: seedId("course-worldhistory") },
  { id: seedId("tutee-jana"), englishName: "Jana Petrov", gradeLevel: "12", firstChoiceId: seedId("course-apenglit") },
  { id: seedId("tutee-kyle"), englishName: "Kyle Ahmed", gradeLevel: "11", firstChoiceId: seedId("course-apcalc") },
  { id: seedId("tutee-lena"), englishName: "Lena Brooks", gradeLevel: "10", firstChoiceId: seedId("course-spanish") },
];

// Public self-signups awaiting review — ordered earliest-first (priority) by `daysAgo`.
const PENDING_SIGNUPS = [
  { id: seedId("tutee-pending-kate"), englishName: "Kate Park", gradeLevel: "9", email: "kate@example.edu", preferredContact: "Text me at 555-0100 after 4pm", firstChoiceId: seedId("course-chemistry"), secondChoiceId: seedId("course-biology"), slotIds: [seedId("slot-tue-a"), seedId("slot-thu-a")], daysAgo: 6 },
  { id: seedId("tutee-pending-omar"), englishName: "Omar Said", gradeLevel: "10", email: "omar@example.edu", preferredContact: "Email me; I reply within a day", firstChoiceId: seedId("course-apcalc"), secondChoiceId: seedId("course-precalc"), slotIds: [seedId("slot-mon-a"), seedId("slot-wed-a")], daysAgo: 5 },
  { id: seedId("tutee-pending-lily"), englishName: "Lily Tran", gradeLevel: "11", email: "lily@example.edu", preferredContact: "Call after 5pm", firstChoiceId: seedId("course-apenglit"), secondChoiceId: seedId("course-english"), slotIds: [seedId("slot-fri-a")], daysAgo: 3 },
  { id: seedId("tutee-pending-raj"), englishName: "Raj Mehta", gradeLevel: "12", email: "raj@example.edu", preferredContact: "WeChat / text 555-0188", firstChoiceId: seedId("course-apcs"), secondChoiceId: seedId("course-compsci"), slotIds: [seedId("slot-wed-b"), seedId("slot-thu-b")], daysAgo: 2 },
  { id: seedId("tutee-pending-sara"), englishName: "Sara Cohen", gradeLevel: "9", email: "sara@example.edu", preferredContact: "Email preferred", firstChoiceId: seedId("course-spanish"), slotIds: [seedId("slot-tue-b")], daysAgo: 1 },
  { id: seedId("tutee-pending-tom"), englishName: "Tom Becker", gradeLevel: "10", email: "tom@example.edu", preferredContact: "Text 555-0177", firstChoiceId: seedId("course-apush"), secondChoiceId: seedId("course-worldhistory"), slotIds: [seedId("slot-fri-b")], daysAgo: 0 },
  { id: seedId("tutee-pending-uma"), englishName: "Uma Devi", gradeLevel: "10", email: "uma@example.edu", preferredContact: "Email; replies same day", firstChoiceId: seedId("course-apbio"), secondChoiceId: seedId("course-biology"), slotIds: [seedId("slot-thu-a")], daysAgo: 4 },
  { id: seedId("tutee-pending-victor"), englishName: "Victor Lim", gradeLevel: "11", email: "victor@example.edu", preferredContact: "Text 555-0199 evenings", firstChoiceId: seedId("course-apphysics"), secondChoiceId: seedId("course-physics"), slotIds: [seedId("slot-mon-b")], daysAgo: 2 },
  { id: seedId("tutee-pending-wendy"), englishName: "Wendy Cho", gradeLevel: "9", email: "wendy@example.edu", preferredContact: "Email preferred", firstChoiceId: seedId("course-algebra2"), slotIds: [seedId("slot-tue-a")], daysAgo: 0 },
  // Same name + email as the discipline-removed tutee below -> the signup queue flags it as a
  // possible re-signup this quarter (see admin `tutees` bannedMatch). Demonstrates the ban label.
  { id: seedId("tutee-pending-zoe"), englishName: "Zoe Banner", gradeLevel: "11", email: "zoe@example.edu", preferredContact: "Text 555-0220", firstChoiceId: seedId("course-apbio"), secondChoiceId: seedId("course-biology"), slotIds: [seedId("slot-thu-a")], daysAgo: 0 },
];

// Tutees no longer in the program — INACTIVE and detached (no pairings).
const REMOVED_TUTEES = [
  { id: seedId("tutee-yara"), englishName: "Yara Voss", gradeLevel: "10", email: "yara@example.edu", phone: "555-0210" },
  { id: seedId("tutee-zoe"), englishName: "Zoe Banner", gradeLevel: "11", email: "zoe@example.edu", phone: "555-0220" },
];

async function main() {
  // --- Catalogues, active term, policies, settings + historical terms --------
  const term = await seedCatalogues(db);
  await seedHistoryTerms(db);

  // --- Tutors ----------------------------------------------------------------
  for (const t of TUTORS) {
    // A repeat seed must not put a provisional grade back over a confirmed
    // account mirror (especially the graduated fixture's intentional null grade).
    const existing = await db.tutor.findUnique({
      where: { id: t.id },
      select: { user: { select: { academicProfile: true } } },
    });
    const academic = existing?.user?.academicProfile;
    const academicMirror = academic?.confirmedAt
      ? {
          gradeLevel: academic.gradeLevel,
          academicallyGraduated: academic.status === "GRADUATED",
          gradeSchoolYear: academic.schoolYear,
          gradeConfirmedAt: academic.confirmedAt,
        }
      : { gradeLevel: t.gradeLevel };
    const data = {
      firstName: t.firstName,
      lastName: t.lastName,
      englishName: t.englishName,
      alternativeNames: t.altNames,
      username: t.username,
      email: t.email,
      status: t.status,
      ...academicMirror,
    };
    await db.tutor.upsert({
      where: { id: t.id },
      update: data,
      create: { id: t.id, ...data },
    });
  }

  // --- Tutees (active, removed, and pending public signups) ------------------
  for (const tutee of TUTEES) {
    const acceptedIntake = await db.studentSurvey.findFirst({
      where: { tuteeId: tutee.id, confirmedAt: { not: null } },
      select: { id: true },
    });
    const data = {
      englishName: tutee.englishName,
      gradeLevel: tutee.gradeLevel,
      status: "ACTIVE" as const,
      firstChoiceId: tutee.firstChoiceId,
    };
    await db.tutee.upsert({
      where: { id: tutee.id },
      update: acceptedIntake ? {} : data,
      create: { id: tutee.id, ...data, createdAt: daysAgo(45) },
    });
  }

  for (const tutee of REMOVED_TUTEES) {
    const data = {
      englishName: tutee.englishName,
      gradeLevel: tutee.gradeLevel,
      email: tutee.email,
      phone: tutee.phone,
      status: "INACTIVE" as const,
    };
    await db.tutee.upsert({
      where: { id: tutee.id },
      update: data,
      create: { id: tutee.id, ...data },
    });
  }

  for (const p of PENDING_SIGNUPS) {
    const acceptedIntake = await db.studentSurvey.findFirst({
      where: { tuteeId: p.id, confirmedAt: { not: null } },
      select: { id: true },
    });
    const data = {
      englishName: p.englishName,
      gradeLevel: p.gradeLevel,
      email: p.email,
      preferredContact: p.preferredContact,
      status: "PENDING" as const,
      firstChoiceId: p.firstChoiceId,
      secondChoiceId: p.secondChoiceId ?? null,
      signedRulebook: true,
      signatureName: p.englishName,
      signedAt: daysAgo(p.daysAgo),
      createdAt: daysAgo(p.daysAgo),
    };
    await db.tutee.upsert({
      where: { id: p.id },
      update: acceptedIntake ? {} : data,
      create: { id: p.id, ...data },
    });
    for (const slotId of acceptedIntake ? [] : p.slotIds) {
      await db.tuteeAvailability.upsert({
        where: { tuteeId_slotId: { tuteeId: p.id, slotId } },
        update: {},
        create: { tuteeId: p.id, slotId },
      });
    }
  }

  // --- Tutor availability ----------------------------------------------------
  const tutorAvailability = [
    { tutorId: seedId("tutor-alice"), slotId: seedId("slot-mon-a") },
    { tutorId: seedId("tutor-alice"), slotId: seedId("slot-wed-a") },
    { tutorId: seedId("tutor-bob"), slotId: seedId("slot-wed-a") },
    { tutorId: seedId("tutor-carol"), slotId: seedId("slot-fri-a") },
    { tutorId: seedId("tutor-david"), slotId: seedId("slot-tue-a") },
    { tutorId: seedId("tutor-gina"), slotId: seedId("slot-thu-b") },
    { tutorId: seedId("tutor-harold"), slotId: seedId("slot-mon-b") },
    { tutorId: seedId("tutor-iris"), slotId: seedId("slot-tue-b") },
    { tutorId: seedId("tutor-jason"), slotId: seedId("slot-wed-b") },
    { tutorId: seedId("tutor-karen"), slotId: seedId("slot-thu-b") },
    { tutorId: seedId("tutor-leo"), slotId: seedId("slot-fri-b") },
    { tutorId: seedId("tutor-mona"), slotId: seedId("slot-mon-a") },
  ];
  for (const a of tutorAvailability) {
    await db.tutorAvailability.upsert({
      where: { tutorId_slotId: { tutorId: a.tutorId, slotId: a.slotId } },
      update: {},
      create: a,
    });
  }

  // --- Pairings (with rostered tutees) ---------------------------------------
  for (const p of PAIRINGS) {
    // Converted assignments are current user-owned plans; never restore the old compressed roster.
    if (
      await db.pairing.findFirst({
        where: {
          OR: [
            { id: p.id, groupId: { not: null } },
            {
              id: {
                in: p.tuteeIds.slice(1).map((id) => demoAssignmentId(p.id, id)),
              },
            },
          ],
        },
      })
    ) {
      continue;
    }
    const source = SUBJECTS.find((subject) => subject.name === p.subject);
    const displaySubject = source
      ? (await db.subject.findUniqueOrThrow({ where: { id: source.id } })).name
      : p.subject;
    const data = {
      scheduleConfirmed: true,
      subject: displaySubject,
      dayOfWeek: p.day,
      startMin: hm(p.start),
      endMin: hm(p.end),
      tutorId: p.tutorId,
      termId: term.id,
      roomId: p.roomId,
      timeSlotId: p.slotId,
      roomMode: "FIXED" as const,
      roomNeedsAssignment: false,
      roomShortageKey: null,
    };
    await db.pairing.upsert({
      where: { id: p.id },
      update: data,
      create: { id: p.id, ...data, createdAt: daysAgo(44) },
    });
    for (const tuteeId of p.tuteeIds) {
      await db.pairingTutee.upsert({
        where: { pairingId_tuteeId: { pairingId: p.id, tuteeId } },
        update: {},
        create: { pairingId: p.id, tuteeId },
      });
    }
  }

  // --- Dev login users (every tutor + admin) ---------------------------------
  const passwordHash = hashPassword(DEMO_PASSWORD);
  const users = [
    // Every account carries a username (the admin has no tutor, so it's a derived handle).
    // The bootstrap admin gets a two-word name ("Admin A") so it splits cleanly into first/last.
    { id: DEMO_ADMIN_USER_ID, name: "Admin A", email: "admin@example.edu", role: "HEAD" as Role, tutorId: null as string | null, username: "admin" },
    ...TUTORS.map((t) => ({
      id: seedId(`user-${t.email.split("@")[0]}`),
      name: t.englishName,
      email: t.email,
      role: t.role,
      tutorId: t.id,
      username: t.username,
    })),
  ];
  for (const u of users) {
    const data = {
      name: u.name,
      role: u.role,
      tutorId: u.tutorId,
      username: u.username,
      passwordHash,
      emailVerifiedAt: new Date(),
    };
    await db.user.upsert({
      where: { email: u.email },
      update: data,
      create: { id: u.id, email: u.email, ...data },
    });
  }

  // --- Current activity, 25-26 Q1-Q4 history, discipline, patrols, requests --
  const { meetingsCount } = await seedActivityAndAuditFixtures(
    db,
    term,
    passwordHash,
  );

  // --- Custom landing subpages -----------------------------------------------
  // Standalone /p/<slug> pages built from content blocks (as createPage + setLayout + updatePage
  // produce them). Published + shown in the top nav. Fixed block ids keep the layout idempotent.
  // These EN/ZH peer-role examples are development defaults, not a publication migration.
  const SUBPAGES = [
    {
      slug: "about",
      title: { en: "About the Program", zh: "关于同伴辅导项目" },
      navOrder: 0,
      blocks: [
        {
          id: "about-intro",
          type: "RICH_TEXT",
          align: "center",
          text: {
            en: "## About the program\n\nTutors and tutees are fellow students who learn together and support one another. Our peer-tutoring program connects them across subjects, at times they agree on.",
            zh: "## 关于同伴辅导项目\n\n辅导伙伴（Tutor）与学习伙伴（Tutee）都是一起学习、相互支持的同学。项目让大家在不同科目上分享经验、交流问题，并协商合适的辅导时间。",
          },
        },
        {
          id: "about-cols",
          type: "COLUMNS",
          card: true,
          columns: [
            [{ id: "about-c1", type: "RICH_TEXT", text: { en: "**For tutees**\n\nGet free support from fellow students in the subjects you choose.", zh: "**面向学习伙伴**\n\n在你选择的科目上获得同伴的免费学习支持。" } }],
            [{ id: "about-c2", type: "RICH_TEXT", text: { en: "**For tutors**\n\nShare your learning experience, support your peers and earn service hours.", zh: "**面向辅导伙伴**\n\n分享学习经验、支持同伴，并积累服务时数。" } }],
          ],
        },
        {
          id: "about-cta",
          type: "BUTTONS",
          align: "center",
          buttons: [
            { label: { en: "Request a tutor", zh: "申请同伴辅导" }, href: "/tutee", style: "primary" },
            { label: { en: "Become a tutor", zh: "成为辅导伙伴" }, href: "/tutor", style: "secondary" },
          ],
        },
      ],
    },
    {
      slug: "faq",
      title: { en: "Frequently Asked Questions" },
      navOrder: 1,
      blocks: [
        {
          id: "faq-body",
          type: "RICH_TEXT",
          text: {
            en: "### How do I sign up?\n\nUse the **Request a Tutor** button on the home page.\n\n### Is it free?\n\nYes — it's a student-run peer program.\n\n### How are service hours tracked?\n\nTutors log attendance after each session, and hours are calculated automatically.",
          },
        },
      ],
    },
  ];
  for (const p of SUBPAGES) {
    const page = await db.customPage.upsert({
      where: { slug: p.slug },
      update: { title: p.title, published: true, showInNav: true, navOrder: p.navOrder },
      create: {
        slug: p.slug,
        title: p.title,
        published: true,
        showInNav: true,
        navOrder: p.navOrder,
        createdByName: "Admin A",
      },
    });
    await db.pageLayout.upsert({
      where: { ownerKey: `page:${page.id}` },
      update: { blocks: p.blocks, updatedByName: "Admin A" },
      create: { ownerKey: `page:${page.id}`, blocks: p.blocks, updatedByName: "Admin A" },
    });
  }

  await seedModernWorkflows(db, passwordHash);
  console.log("Demo scenario enrichment:", await seedDemoScenarios(db));
  await seedDemoAcademics(db);
  console.log("Demo assignment groups:", await seedDemoPairings(db));
  await seedSchoolHoursReport(db);

  console.log(
    `Seeded: 1 term, ${ROOMS.length} rooms, ${LEVELS.length} levels, ${SUBJECTS.length} subjects, ` +
      `${TIME_SLOTS.length} time slots, ${TUTORS.length} tutors (active + pending/opted-out/graduated/archived), ` +
      `${TUTEES.length} active tutees + ${PENDING_SIGNUPS.length} pending signups + ${REMOVED_TUTEES.length} removed, ` +
      `${await db.pairing.count({ where: { termId: term.id } })} current assignments in ${PAIRINGS.length} teaching blocks, ${SESSIONS.length} sessions, ${CARDS.length} cards, ` +
      `${APPLICATIONS.length} applications, ${meetingsCount} meetings, ` +
      `${TUTOR_STATUS_REQUESTS.length} tutor requests, ${TUTEE_REMOVALS.length} tutee opt-outs/removals, ` +
      `${SUBPAGES.length} custom subpages, ${REGISTRATION_CODES.length} registration codes, ${await db.user.count()} login users ` +
      `(password "${DEMO_PASSWORD}"); history for 25-26 Q1–Q4 (S1 + S2) + active ${DEMO_TERM_NAME}; ` +
      `edge cases: single-name + colliding-handle tutors, opted-out/inactive crew, accepted crew ` +
      `application + outstanding code, suspended viewers (pending + denied appeals), staged toggle.`,
  );
}

main()
  .then(async () => {
    await db.$disconnect();
  })
  .catch(async (e) => {
    console.error(e);
    await db.$disconnect();
    process.exit(1);
  });
