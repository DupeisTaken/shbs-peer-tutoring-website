import { afterEach, expect, it, vi } from "vitest";

const bootstrap = vi.hoisted(() => ({
  findUnique: vi.fn(
    async (): Promise<{
      role: string;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      suspendedAt: Date | null;
    } | null> => ({
      role: "ADMIN",
      mergedIntoId: "surviving-account",
      recoveryVoidedAt: null,
      suspendedAt: null,
    }),
  ),
  count: vi.fn(async () => 0),
  upsert: vi.fn(),
  initialize: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock("~/server/program/bootstrap", () => ({
  initializeProgram: bootstrap.initialize,
}));
vi.mock("../../../generated/prisma", () => ({
  PrismaClient: class {
    async $transaction(
      callback: (tx: {
        $executeRaw: () => Promise<void>;
        user: {
          findUnique: typeof bootstrap.findUnique;
          count: typeof bootstrap.count;
          upsert: typeof bootstrap.upsert;
        };
      }) => Promise<unknown>,
    ) {
      return callback({
        $executeRaw: async () => undefined,
        user: {
          findUnique: bootstrap.findUnique,
          count: bootstrap.count,
          upsert: bootstrap.upsert,
        },
      });
    }
    $disconnect = bootstrap.disconnect;
  },
}));
import { runCreateAdmin } from "../../../scripts/create-admin";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("refuses retired, recovery-voided, and suspended administrator recovery before initialization or credential writes", async () => {
  vi.stubEnv(
    "DATABASE_URL",
    "postgresql://unused:unused@localhost:5432/unused",
  );
  vi.stubEnv("BOOTSTRAP_ADMIN_EMAIL", "retired@example.test");
  vi.stubEnv("BOOTSTRAP_ADMIN_PASSWORD", "TestOnlyPassword123!");

  await expect(runCreateAdmin()).rejects.toThrow("retired login");
  expect(bootstrap.upsert).not.toHaveBeenCalled();
  expect(bootstrap.initialize).not.toHaveBeenCalled();
  expect(bootstrap.disconnect).toHaveBeenCalledTimes(1);

  bootstrap.findUnique.mockResolvedValueOnce({
    role: "HEAD",
    mergedIntoId: null,
    recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
    suspendedAt: null,
  });
  await expect(runCreateAdmin()).rejects.toThrow("recovery-voided");
  expect(bootstrap.upsert).not.toHaveBeenCalled();
  expect(bootstrap.initialize).not.toHaveBeenCalled();
  expect(bootstrap.disconnect).toHaveBeenCalledTimes(2);

  bootstrap.findUnique.mockResolvedValueOnce({
    role: "ADMIN",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: new Date("2026-10-02T00:00:00Z"),
  });
  await expect(runCreateAdmin()).rejects.toThrow("suspended");
  expect(bootstrap.upsert).not.toHaveBeenCalled();
  expect(bootstrap.initialize).not.toHaveBeenCalled();
  expect(bootstrap.disconnect).toHaveBeenCalledTimes(3);
});
