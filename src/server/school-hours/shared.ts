import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma, type SchoolHoursSchedule } from "../../../generated/prisma";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "../transactions";
import { lockUsernameNamespace } from "../auth/username-namespace";
import { isSerializationFailure } from "../auth/username-snapshot";
import { databaseScope } from "../db-scope";
import type {
  SchoolHoursComponents,
  SchoolHoursSnapshot,
} from "../school-hours-input";
import {
  SCHOOL_HOURS_KEYS,
  emptySchoolHoursBaseline,
  emptySchoolHoursPeopleOnlyBaseline,
  minusSchoolHoursDecimal,
  parseSchoolHoursBaseline,
  parseSchoolHoursPeopleOnlyBaseline,
  sumSchoolHoursDecimal,
  zeroSchoolHoursComponents,
  type SchoolHoursBaseline,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBlocker,
  type SchoolHoursPeopleOnlyBaseline,
} from "./accounting";

// Match `PostingDecimal` (`school-hours-posting.ts`) so iterative row-by-row ORM
// accumulation and single-step PostgreSQL `numeric` aggregation produce bit-for-bit
// identical IEEE-754 `.toNumber()` values and `contentHash` digests.
export const ExactDecimal = Prisma.Decimal.clone({ precision: 700 });

export const schoolHoursLock = "school-hours-chain";
export const schoolHoursCategory = "school_hours";
export const keys = SCHOOL_HOURS_KEYS;
export const zero = zeroSchoolHoursComponents;
export const sum = sumSchoolHoursDecimal;
export const minus = minusSchoolHoursDecimal;

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const sourceKeyCollator = new Intl.Collator();
export const compareSourceKeys = (a: string, b: string) =>
  sourceKeyCollator.compare(a, b);

const doubleHexBuf = Buffer.allocUnsafe(8);
export function doubleHex(value: number): string {
  doubleHexBuf.writeDoubleBE(value === 0 ? 0 : value, 0);
  return doubleHexBuf.toString("hex");
}

export function compareUtf8(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca >= 0x80 || cb >= 0x80) {
      return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    }
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

export function hashJoinedLines(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
}

export const conflict = () =>
  new TRPCError({
    code: "CONFLICT",
    message: "The school report changed. Reload and review it again.",
  });

export const invalid = (message: string) =>
  new TRPCError({ code: "BAD_REQUEST", message });

export type Blocker = SchoolHoursBlocker;
export type PeopleOnlyBaseline = SchoolHoursPeopleOnlyBaseline;
export type Baseline = SchoolHoursBaseline;
export type Person = SchoolHoursBaselinePerson;

export const emptyPeopleOnlyBaseline = emptySchoolHoursPeopleOnlyBaseline;
export const parsePeopleOnlyBaseline = parseSchoolHoursPeopleOnlyBaseline;
export const emptyBaseline = emptySchoolHoursBaseline;
export const parseBaseline = parseSchoolHoursBaseline;

export const nameSelect = {
  firstName: true,
  lastName: true,
  preferredName: true,
  alternativeNames: true,
  legacyName: true,
} as const;

type NameParts = SchoolHoursSnapshot["rows"][number]["nameParts"];

export type CurrentPerson = {
  beneficiaryId: string;
  exportName: string;
  nameParts: NameParts;
  components: SchoolHoursComponents;
  provenanceUserIds: string[];
  provenanceTutorIds: string[];
  sourceCount: number;
};

export async function snapshotTransaction<T>(
  db: DomainDb,
  work: (tx: TransactionDb) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await inTransaction(db, work, {
        isolationLevel: "RepeatableRead",
      });
    } catch (error) {
      const unique =
        !!error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002";
      if (
        attempt >= 2 ||
        databaseScope.getStore() ||
        !(isSerializationFailure(error) || unique)
      )
        throw error;
    }
  }
}

export async function fence(tx: TransactionDb) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
}

export async function actor(tx: TransactionDb, actorId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorId} FOR SHARE`;
  const user = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      role: true,
      name: true,
      username: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(user.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
  return user;
}

export async function audit(
  tx: TransactionDb,
  userId: string | null,
  operation: string,
  entityId: string,
  details: Prisma.InputJsonObject,
  userName: string | null = null,
) {
  await tx.auditLog.create({
    data: {
      userId,
      userName,
      operation: `schoolHours.${operation}`,
      entity: "SchoolHoursReport",
      entityId,
      action: "Changed school service-hours reporting",
      details,
    },
  });
}

type SchoolHoursConfigRow = Pick<
  SchoolHoursSchedule,
  | "enabled"
  | "recipientEmails"
  | "recipientLabels"
  | "timeZone"
  | "includeStatistics"
  | "dateOverrides"
  | "version"
  | "baselineVersion"
  | "openingReviewedAt"
  | "nextMonth"
  | "nextDueAt"
>;

export const schoolHoursConfigSelect = {
  enabled: true,
  recipientEmails: true,
  recipientLabels: true,
  timeZone: true,
  includeStatistics: true,
  dateOverrides: true,
  version: true,
  baselineVersion: true,
  openingReviewedAt: true,
  nextMonth: true,
  nextDueAt: true,
} as const;

export function schoolHoursConfig(
  row: SchoolHoursConfigRow | null,
  zone: string,
) {
  return {
    enabled: row?.enabled ?? false,
    recipientEmails: row?.recipientEmails ?? [],
    recipientLabels: (row?.recipientLabels ?? {}) as Record<string, string>,
    timeZone: row?.timeZone ?? zone,
    includeStatistics: row?.includeStatistics ?? false,
    dateOverrides: (row?.dateOverrides ?? {}) as Record<string, string>,
    version: row?.version ?? 0,
    baselineVersion: row?.baselineVersion ?? 0,
    openingReviewedAt: row?.openingReviewedAt ?? null,
    nextMonth: row?.nextMonth ?? null,
    nextDueAt: row?.nextDueAt ?? null,
  };
}
