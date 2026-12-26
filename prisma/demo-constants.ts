import { seedId } from "./demo-support";

/** Dev-only login password shared by every seeded demo user. CHANGE before any real use. */
export const DEMO_PASSWORD = "Password123!";

/** School year the seeded active term belongs to (used to derive class-of years). */
export const DEMO_SCHOOL_YEAR = "26-27";

/** Quarter of the seeded active term. */
export const DEMO_QUARTER = "Q1" as const;

/** Display name of the seeded active term. */
export const DEMO_TERM_NAME = `${DEMO_SCHOOL_YEAR} ${DEMO_QUARTER}`;

/** Stable ID of the seeded active term (26-27 Q1). */
export const DEMO_TERM_ID = seedId("term-2026-q1");

/** Stable ID of the seeded bootstrap head-admin user. */
export const DEMO_ADMIN_USER_ID = seedId("user-admin");

/** Deterministic request ID and generation key for the seeded school-hours report. */
export const DEMO_REPORT_REQUEST_ID = "3728c704-7d4e-47a4-af73-9e41f39348e1";
export const DEMO_REPORT_GENERATION_KEY = `manual:${DEMO_ADMIN_USER_ID}:${DEMO_REPORT_REQUEST_ID}`;
