import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type BackfillAccount = {
  id: string;
  studentId: string | null;
  suspendedAt: Date | null;
  tutorAccessRevoked: boolean;
  role: string;
};

export type BackfillDepartureInput = {
  userId: string;
  action: "GRADUATED";
  expectedRevision: 0;
  explanation: string;
};

export type BackfillDependencies = {
  findGraduatedWithoutDeparture: (
    cursor?: string,
  ) => Promise<BackfillAccount[]>;
  findOwnedStudentIds: (userId: string) => Promise<string[]>;
  countActiveStudents: (params: {
    studentId: string | null;
    ownedIds: string[];
  }) => Promise<number>;
  applyDeparture: (input: BackfillDepartureInput) => Promise<unknown>;
  log?: (line: string) => void;
};

export type BackfillSummary = {
  mode: "apply" | "dry-run";
  eligible: number;
  skipped: number;
  confirmed: number;
};

export const BACKFILL_EXPLANATION =
  "Backfilled explicit pre-existing tutor graduation; account identity retained.";

export function parseBackfillArgs(argv: readonly string[]): { apply: boolean } {
  return { apply: argv.includes("--apply") };
}

export function shouldSkipBackfillAccount(
  account: Pick<BackfillAccount, "suspendedAt" | "tutorAccessRevoked" | "role">,
  activeStudentCount: number,
): boolean {
  return (
    account.suspendedAt !== null ||
    account.tutorAccessRevoked ||
    account.role === "VIEWER" ||
    activeStudentCount > 0
  );
}

/** Explicit operator migration, never a runtime status-to-permission shortcut.
 * Default is a dry run. Repeated application skips already-confirmed accounts. */
export async function runBackfillSchoolDepartures(
  deps: BackfillDependencies,
  { apply }: { apply: boolean },
): Promise<BackfillSummary> {
  const log = deps.log ?? console.log;
  let cursor: string | undefined;
  let eligible = 0;
  let skipped = 0;
  let confirmed = 0;

  while (true) {
    const accounts = await deps.findGraduatedWithoutDeparture(cursor);
    if (!accounts.length) break;
    for (const account of accounts) {
      cursor = account.id;
      const ownedIds = await deps.findOwnedStudentIds(account.id);
      const activeStudent = await deps.countActiveStudents({
        studentId: account.studentId,
        ownedIds,
      });
      if (shouldSkipBackfillAccount(account, activeStudent)) {
        skipped++;
        log(
          JSON.stringify({
            userId: account.id,
            result: "manual-review",
            reason:
              "revoked, suspended, exclusive Viewer or active learning participation",
          }),
        );
        continue;
      }
      eligible++;
      log(
        JSON.stringify({
          userId: account.id,
          result: apply ? "applying" : "eligible",
        }),
      );
      if (apply) {
        await deps.applyDeparture({
          userId: account.id,
          action: "GRADUATED",
          expectedRevision: 0,
          explanation: BACKFILL_EXPLANATION,
        });
        confirmed++;
      }
    }
  }

  const summary: BackfillSummary = {
    mode: apply ? "apply" : "dry-run",
    eligible,
    skipped,
    confirmed,
  };
  log(JSON.stringify(summary));
  return summary;
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await import("dotenv/config");
  const [{ db }, { changeSchoolDeparture }] = await Promise.all([
    import("../src/server/db"),
    import("../src/server/school-departure"),
  ]);
  try {
    await runBackfillSchoolDepartures(
      {
        findGraduatedWithoutDeparture: (cursor) =>
          db.user.findMany({
            where: {
              tutor: { status: "GRADUATED" },
              schoolDeparture: { is: null },
            },
            include: { tutor: true },
            orderBy: { id: "asc" },
            take: 100,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          }),
        findOwnedStudentIds: async (userId) =>
          (
            await db.studentProfileOwnership.findMany({
              where: { userId },
              select: { tuteeId: true },
            })
          ).map((o) => o.tuteeId),
        countActiveStudents: ({ studentId, ownedIds }) =>
          db.tutee.count({
            where: {
              status: { in: ["ACTIVE", "PENDING"] },
              OR: [{ id: studentId ?? "" }, { id: { in: ownedIds } }],
            },
          }),
        applyDeparture: (input) =>
          changeSchoolDeparture(db, input, null, "LEGACY_GRADUATED_TUTOR"),
      },
      parseBackfillArgs(process.argv),
    );
  } finally {
    await db.$disconnect();
  }
}
