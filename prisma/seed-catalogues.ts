import type { PrismaClient } from "../generated/prisma";
import {
  DEMO_QUARTER,
  DEMO_SCHOOL_YEAR,
  DEMO_TERM_ID,
  DEMO_TERM_NAME,
} from "./demo-constants";
import { DEFAULT_SUBJECT_LEVELS as LEVELS } from "./default-subject-levels";
import { seedId } from "./demo-support";
import { BUNDLED_POLICIES } from "./policies";
import {
  LOCALES,
  LOCALE_LABELS,
  isDefaultEnabledLocale,
} from "../src/i18n/config";
import { graduationYear } from "../src/lib/period";

export { LEVELS };

/** Active term (26-27 Q1) start — fixed before all back-dated demo data so the Reports page's
 * per-period calendar window includes this quarter's records. */
export const ACTIVE_TERM_CREATED_AT = new Date("2026-05-01T00:00:00Z");

/** First initial + last name + 2-digit class-of year, e.g. "achen29" — mirrors defaultUsername. */
export function seedUsername(
  firstName: string,
  lastName: string,
  gradeLevel: number,
): string {
  const first = firstName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const last = lastName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const yy = String(graduationYear(gradeLevel, DEMO_SCHOOL_YEAR) % 100).padStart(
    2,
    "0",
  );
  return `${first.slice(0, 1)}${last}${yy}`;
}

/** Convert "HH:MM" to minutes from midnight. */
export function hm(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** A Date `n` days before now (for spreading attendance/requests across time). */
export function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

// ---------------------------------------------------------------------------
// Reference catalogues
// ---------------------------------------------------------------------------

export const ROOMS = [
  { id: seedId("room-a101"), name: "A101" },
  { id: seedId("room-a102"), name: "A102" },
  { id: seedId("room-a103"), name: "A103" },
  { id: seedId("room-b201"), name: "B201" },
  { id: seedId("room-b202"), name: "B202" },
  { id: seedId("room-library"), name: "Library" },
  { id: seedId("room-lab1"), name: "Science Lab" },
];

export const ROOM_BLOCKS = [
  {
    id: seedId("block-library-mon"),
    roomId: seedId("room-library"),
    dayOfWeek: 1,
    start: "15:30",
    end: "16:30",
    reason: "Book club",
  },
  {
    id: seedId("block-a101-wed"),
    roomId: seedId("room-a101"),
    dayOfWeek: 3,
    start: "16:00",
    end: "17:00",
    reason: "Faculty meeting",
  },
  {
    id: seedId("block-lab1-thu"),
    roomId: seedId("room-lab1"),
    dayOfWeek: 4,
    start: "15:30",
    end: "16:30",
    reason: "Robotics club",
  },
];

export const SUBJECTS = [
  { id: seedId("course-math"), name: "Mathematics", levelId: seedId("level-standard") },
  { id: seedId("course-algebra2"), name: "Algebra II", levelId: seedId("level-standard") },
  { id: seedId("course-precalc"), name: "Precalculus", levelId: seedId("level-honors") },
  { id: seedId("course-apcalc"), name: "AP Calculus BC", levelId: seedId("level-ap") },
  { id: seedId("course-apstats"), name: "AP Statistics", levelId: seedId("level-ap") },
  { id: seedId("course-physics"), name: "Physics", levelId: seedId("level-ap") },
  { id: seedId("course-apphysics"), name: "AP Physics C", levelId: seedId("level-ap") },
  { id: seedId("course-chemistry"), name: "Chemistry", levelId: seedId("level-ap") },
  { id: seedId("course-biology"), name: "Biology", levelId: seedId("level-standard") },
  { id: seedId("course-apbio"), name: "AP Biology", levelId: seedId("level-ap") },
  { id: seedId("course-english"), name: "English", levelId: seedId("level-honors") },
  { id: seedId("course-apenglit"), name: "AP English Literature", levelId: seedId("level-ap") },
  { id: seedId("course-worldhistory"), name: "World History", levelId: seedId("level-standard") },
  { id: seedId("course-apush"), name: "AP US History", levelId: seedId("level-ap") },
  { id: seedId("course-spanish"), name: "Spanish", levelId: seedId("level-standard") },
  { id: seedId("course-compsci"), name: "Computer Science", levelId: seedId("level-honors") },
  { id: seedId("course-apcs"), name: "AP Computer Science A", levelId: seedId("level-ap") },
  { id: seedId("course-economics"), name: "Economics", levelId: seedId("level-honors") },
];

export const TIME_SLOTS = [
  { id: seedId("slot-mon-a"), label: "Mon block A", dayOfWeek: 1, start: "15:30", end: "16:30" },
  { id: seedId("slot-mon-b"), label: "Mon block B", dayOfWeek: 1, start: "16:45", end: "17:45" },
  { id: seedId("slot-tue-a"), label: "Tue block A", dayOfWeek: 2, start: "15:30", end: "16:30" },
  { id: seedId("slot-tue-b"), label: "Tue block B", dayOfWeek: 2, start: "16:45", end: "17:45" },
  { id: seedId("slot-wed-a"), label: "Wed block A", dayOfWeek: 3, start: "16:00", end: "17:00" },
  { id: seedId("slot-wed-b"), label: "Wed block B", dayOfWeek: 3, start: "17:15", end: "18:15" },
  { id: seedId("slot-thu-a"), label: "Thu block A", dayOfWeek: 4, start: "15:30", end: "16:30" },
  { id: seedId("slot-thu-b"), label: "Thu block B", dayOfWeek: 4, start: "16:45", end: "17:45" },
  { id: seedId("slot-fri-a"), label: "Fri block A", dayOfWeek: 5, start: "15:00", end: "16:15" },
  { id: seedId("slot-fri-b"), label: "Fri block B", dayOfWeek: 5, start: "16:30", end: "17:30" },
];

/**
 * Seed active term, built-in languages, rooms + blackout periods, subject levels
 * + subjects, time slots, bundled policy documents, and staged program settings.
 */
export async function seedCatalogues(db: PrismaClient) {
  // --- Active term -----------------------------------------------------------
  // Deployment init: the program starts at 26-27 Q1. Deactivate any other term first so there is
  // exactly one active Term (getActivePeriod picks the most recent active one), then activate ours.
  await db.term.updateMany({
    where: { id: { not: DEMO_TERM_ID } },
    data: { active: false },
  });
  const term = await db.term.upsert({
    where: { id: DEMO_TERM_ID },
    update: {
      name: DEMO_TERM_NAME,
      schoolYear: DEMO_SCHOOL_YEAR,
      quarter: DEMO_QUARTER,
      active: true,
      createdAt: ACTIVE_TERM_CREATED_AT,
    },
    create: {
      id: DEMO_TERM_ID,
      name: DEMO_TERM_NAME,
      schoolYear: DEMO_SCHOOL_YEAR,
      quarter: DEMO_QUARTER,
      active: true,
      createdAt: ACTIVE_TERM_CREATED_AT,
    },
  });

  // --- Built-in languages ----------------------------------------------------
  // Keep the Language table in sync with bundled locales (src/i18n/config.ts) without
  // overwriting a manager's publish/hide decision on repeat seeds.
  for (let i = 0; i < LOCALES.length; i++) {
    const code = LOCALES[i]!;
    const data = {
      label: LOCALE_LABELS[code],
      sortOrder: i,
      builtIn: true,
    };
    await db.language.upsert({
      where: { code },
      update: data,
      create: { code, ...data, enabled: isDefaultEnabledLocale(code) },
    });
  }

  // --- Rooms (with patrol walk order) + blackout periods ---------------------
  for (const [patrolOrder, room] of ROOMS.entries()) {
    await db.room.upsert({
      where: { id: room.id },
      update: { name: room.name, patrolOrder },
      create: { ...room, patrolOrder },
    });
  }
  for (const b of ROOM_BLOCKS) {
    const data = {
      roomId: b.roomId,
      dayOfWeek: b.dayOfWeek,
      startMin: hm(b.start),
      endMin: hm(b.end),
      reason: b.reason,
    };
    await db.roomUnavailability.upsert({
      where: { id: b.id },
      update: data,
      create: { id: b.id, ...data },
    });
  }

  // --- Subject levels + subjects ---------------------------------------------
  for (const level of LEVELS) {
    await db.subjectLevel.upsert({
      where: { id: level.id },
      update: {
        name: level.name,
        rank: level.rank,
        apScored: level.apScored,
        prefix: level.prefix,
      },
      create: level,
    });
  }
  for (const [rank, subject] of SUBJECTS.entries()) {
    // Stable demo group/variant IDs preserve references when the seed is rerun.
    const prefix =
      LEVELS.find((level) => level.id === subject.levelId)?.prefix ?? "";
    const baseName =
      prefix && subject.name.startsWith(`${prefix} `)
        ? subject.name.slice(prefix.length + 1)
        : subject.name;
    const groupId = `legacy_${subject.id}`;
    await db.courseGroup.upsert({
      where: { id: groupId },
      update: { name: baseName, rank },
      create: { id: groupId, name: baseName, rank },
    });
    const name = [prefix, baseName].filter(Boolean).join(" ");
    const data = { name, levelId: subject.levelId, baseName, groupId };
    await db.subject.upsert({
      where: { id: subject.id },
      update: data,
      create: { id: subject.id, ...data },
    });
  }

  // --- Time slots ------------------------------------------------------------
  for (const s of TIME_SLOTS) {
    const data = {
      label: s.label,
      dayOfWeek: s.dayOfWeek,
      startMin: hm(s.start),
      endMin: hm(s.end),
    };
    await db.timeSlot.upsert({
      where: { id: s.id },
      update: data,
      create: { id: s.id, ...data },
    });
  }

  // --- Bundled policy documents (development-only catalog) -------------------
  for (const policy of BUNDLED_POLICIES) {
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: policy.slug, locale: policy.locale } },
      update: { title: policy.title, version: policy.version, body: policy.body },
      create: policy,
    });
  }

  // --- Staged program feature toggle -----------------------------------------
  // MEETINGS pending OFF demonstrates the staged badge on /admin/program while
  // keeping current state ON so dev data is not hidden.
  await db.programFeature.upsert({
    where: { key: "MEETINGS" },
    update: { pendingEnabled: false, updatedByName: "Admin A" },
    create: {
      key: "MEETINGS",
      enabled: true,
      pendingEnabled: false,
      updatedByName: "Admin A",
    },
  });

  return term;
}
