/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Role } from "~/server/auth/config";

class RedirectError extends Error {
  constructor(readonly url: string) {
    super(`REDIRECT:${url}`);
  }
}

class NotFoundError extends Error {
  constructor() {
    super("NOT_FOUND");
  }
}

type MockSession = {
  user?: { id: string; name?: string | null };
  role: Role;
} | null;

type MockDbUser = {
  id?: string;
  role: Role;
  suspendedAt?: Date | null;
  mergedIntoId?: string | null;
  recoveryVoidedAt?: Date | null;
  tutorAccessRevoked?: boolean;
  schoolDeparture?: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  canTranslate?: boolean;
  emailVerifiedAt?: Date | null;
  mustChangePassword?: boolean;
} | null;

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<MockSession>>(),
  findUnique: vi.fn<(args: unknown) => Promise<MockDbUser>>(),
  findUniqueOrThrow: vi.fn<(args: unknown) => Promise<NonNullable<MockDbUser>>>(),
  redirect: vi.fn<(url: string) => void>(),
  notFound: vi.fn<() => void>(),
  pageMetadata: vi.fn<(key: string) => Promise<{ title: string }>>(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    mocks.redirect(url);
    throw new RedirectError(url);
  },
  notFound: (): never => {
    mocks.notFound();
    throw new NotFoundError();
  },
}));

vi.mock("~/server/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: mocks.findUnique,
      findUniqueOrThrow: mocks.findUniqueOrThrow,
    },
  },
}));

vi.mock("~/server/branding-metadata", () => ({
  pageMetadata: mocks.pageMetadata,
}));

vi.mock("~/app/_components/admission-recovery", () => ({
  AdmissionRecovery: ({
    actorId,
    initialAction,
    initialReceipt,
    canInspectRecords,
    coordinator,
  }: {
    actorId?: string;
    initialAction: string;
    initialReceipt: string;
    canInspectRecords: boolean;
    coordinator: boolean;
  }) => (
    <div
      data-testid="admission-recovery"
      data-actor-id={actorId ?? ""}
      data-initial-action={initialAction}
      data-initial-receipt={initialReceipt}
      data-can-inspect-records={String(canInspectRecords)}
      data-coordinator={String(coordinator)}
    />
  ),
}));

vi.mock("~/app/_components/checkpoint-recovery", () => ({
  CheckpointRecovery: ({
    role,
    initialCheckpoint,
    initialReceipt,
  }: {
    role: "ADMIN" | "HEAD" | "COORDINATOR";
    initialCheckpoint: string;
    initialReceipt: string;
  }) => (
    <div
      data-testid="checkpoint-recovery"
      data-role={role}
      data-initial-checkpoint={initialCheckpoint}
      data-initial-receipt={initialReceipt}
    />
  ),
}));

vi.mock("~/app/_components/record-transfer", () => ({
  RecordTransfer: () => <div data-testid="record-transfer" />,
}));

vi.mock("~/app/_components/database-inspector", () => ({
  DatabaseInspector: ({
    initialTable,
    initialKey,
  }: {
    initialTable: string;
    initialKey: string;
  }) => (
    <div
      data-testid="database-inspector"
      data-initial-table={initialTable}
      data-initial-key={initialKey}
    />
  ),
}));

vi.mock("~/app/_components/session-view-state", () => ({
  SessionPagePosition: ({ id, ready }: { id: string; ready?: boolean }) => (
    <div
      data-testid="session-page-position"
      data-id={id}
      data-ready={String(Boolean(ready))}
    />
  ),
}));

vi.mock("~/app/_components/monthly-hours-report", () => ({
  MonthlyHoursReport: ({ id }: { id: string }) => (
    <div data-testid="monthly-hours-report" data-report-id={id} />
  ),
}));

vi.mock("~/app/_components/school-hours-report", () => ({
  SchoolHoursReport: ({ id }: { id: string }) => (
    <div data-testid="school-hours-report" data-report-id={id} />
  ),
}));

vi.mock("~/app/_components/management-actions", () => ({
  ManagementActions: ({ reviewer }: { reviewer: boolean }) => (
    <div data-testid="management-actions" data-reviewer={String(reviewer)} />
  ),
}));

vi.mock("~/app/_components/landing-view", () => ({
  LandingView: ({ preview }: { preview?: boolean }) => (
    <div data-testid="landing-view" data-preview={String(Boolean(preview))} />
  ),
}));

import ApprovalPage, {
  generateMetadata as approvalsMetadata,
} from "./approvals/page";
import DatabasePage, {
  generateMetadata as databaseMetadata,
} from "./database/page";
import RecoveryPage, {
  generateMetadata as recoveryMetadata,
} from "./recovery/page";
import RecordsPage, {
  generateMetadata as recordsMetadata,
} from "./records/page";
import MonthlyHoursReportPage, {
  generateMetadata as monthlyHoursMetadata,
} from "./service-hours/reports/[id]/page";
import SchoolReportPage, {
  generateMetadata as schoolReportMetadata,
} from "./service-hours/school-reports/[id]/page";
import LandingPreviewPage, {
  generateMetadata as landingPreviewMetadata,
} from "~/app/landing-preview/page";

function sessionFor(role: Role, id = "user-1"): NonNullable<MockSession> {
  return { user: { id, name: `${role} User` }, role };
}

function activeAccount(
  role: Role,
  overrides: Partial<NonNullable<MockDbUser>> = {},
): NonNullable<MockDbUser> {
  return {
    id: "user-1",
    role,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    canTranslate: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    ...overrides,
  };
}

async function expectRedirect(
  work: () => Promise<unknown>,
  expectedUrl: string,
): Promise<void> {
  await expect(work()).rejects.toThrow(`REDIRECT:${expectedUrl}`);
  expect(mocks.redirect).toHaveBeenCalledExactlyOnceWith(expectedUrl);
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue(null);
  mocks.findUnique.mockReset().mockResolvedValue(null);
  mocks.findUniqueOrThrow.mockReset();
  mocks.redirect.mockReset();
  mocks.notFound.mockReset();
  mocks.pageMetadata
    .mockReset()
    .mockImplementation(async (key) => ({ title: key }));
});

afterEach(cleanup);

describe("admin/recovery/page", () => {
  it("redirects unauthenticated visitors to /signin without querying the database", async () => {
    await expectRedirect(
      () => RecoveryPage({ searchParams: Promise.resolve({}) }),
      "/signin",
    );
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it.each<Role>(["VIEWER", "TUTOR", "CREW", "STUDENT"])(
    "redirects non-management role %s to /admin",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role));
      mocks.findUnique.mockResolvedValue(activeAccount(role));

      await expectRedirect(
        () => RecoveryPage({ searchParams: Promise.resolve({}) }),
        "/admin",
      );
    },
  );

  it.each([
    ["missing account", null],
    ["suspended admin", activeAccount("ADMIN", { suspendedAt: new Date() })],
    ["merged admin", activeAccount("ADMIN", { mergedIntoId: "target-id" })],
    [
      "recovery-voided head",
      activeAccount("HEAD", { recoveryVoidedAt: new Date() }),
    ],
  ] as const)("redirects %s to /admin", async (_label, account) => {
    mocks.auth.mockResolvedValue(sessionFor("ADMIN"));
    mocks.findUnique.mockResolvedValue(account);

    await expectRedirect(
      () => RecoveryPage({ searchParams: Promise.resolve({}) }),
      "/admin",
    );
  });

  it.each<"ADMIN" | "HEAD">(["ADMIN", "HEAD"])(
    "renders AdmissionRecovery with record inspection and routes admission receipts for %s",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role, "leader-7"));
      mocks.findUnique.mockResolvedValue(activeAccount(role, { id: "leader-7" }));

      render(
        await RecoveryPage({
          searchParams: Promise.resolve({
            action: "restore-admission",
            receipt: "rec-101",
          }),
        }),
      );

      const admission = screen.getByTestId("admission-recovery");
      expect(admission.getAttribute("data-actor-id")).toBe("leader-7");
      expect(admission.getAttribute("data-initial-action")).toBe(
        "restore-admission",
      );
      expect(admission.getAttribute("data-initial-receipt")).toBe("rec-101");
      expect(admission.getAttribute("data-can-inspect-records")).toBe("true");
      expect(admission.getAttribute("data-coordinator")).toBe("false");

      const checkpoint = screen.getByTestId("checkpoint-recovery");
      expect(checkpoint.getAttribute("data-role")).toBe(role);
      expect(checkpoint.getAttribute("data-initial-checkpoint")).toBe("");
      expect(checkpoint.getAttribute("data-initial-receipt")).toBe("");
    },
  );

  it("restricts COORDINATOR props, routes checkpoint receipts, and drops overlong search params", async () => {
    mocks.auth.mockResolvedValue(sessionFor("COORDINATOR", "coord-3"));
    mocks.findUnique.mockResolvedValue(
      activeAccount("COORDINATOR", { id: "coord-3" }),
    );

    render(
      await RecoveryPage({
        searchParams: Promise.resolve({
          action: "a".repeat(201),
          checkpoint: "chk-55",
          receipt: "rec-55",
        }),
      }),
    );

    const admission = screen.getByTestId("admission-recovery");
    expect(admission.getAttribute("data-actor-id")).toBe("");
    expect(admission.getAttribute("data-initial-action")).toBe("");
    expect(admission.getAttribute("data-initial-receipt")).toBe("");
    expect(admission.getAttribute("data-can-inspect-records")).toBe("false");
    expect(admission.getAttribute("data-coordinator")).toBe("true");

    const checkpoint = screen.getByTestId("checkpoint-recovery");
    expect(checkpoint.getAttribute("data-role")).toBe("COORDINATOR");
    expect(checkpoint.getAttribute("data-initial-checkpoint")).toBe("chk-55");
    expect(checkpoint.getAttribute("data-initial-receipt")).toBe("rec-55");
  });
});

describe("admin/records/page", () => {
  it("redirects unauthenticated visitors to /signin", async () => {
    await expectRedirect(() => RecordsPage(), "/signin");
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["COORDINATOR", activeAccount("COORDINATOR")],
    ["VIEWER", activeAccount("VIEWER")],
    ["TUTOR", activeAccount("TUTOR")],
    ["missing user", null],
    ["suspended ADMIN", activeAccount("ADMIN", { suspendedAt: new Date() })],
    ["merged HEAD", activeAccount("HEAD", { mergedIntoId: "other" })],
    [
      "recovery-voided ADMIN",
      activeAccount("ADMIN", { recoveryVoidedAt: new Date() }),
    ],
  ] as const)("redirects %s to /admin", async (_label, user) => {
    mocks.auth.mockResolvedValue(sessionFor(user?.role ?? "ADMIN"));
    mocks.findUnique.mockResolvedValue(user);

    await expectRedirect(() => RecordsPage(), "/admin");
  });

  it.each<"HEAD" | "ADMIN">(["HEAD", "ADMIN"])(
    "renders SessionPagePosition and RecordTransfer for active %s",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role));
      mocks.findUnique.mockResolvedValue(activeAccount(role));

      render(await RecordsPage());

      const position = screen.getByTestId("session-page-position");
      expect(position.getAttribute("data-id")).toBe("records");
      expect(position.getAttribute("data-ready")).toBe("true");
      expect(screen.getByTestId("record-transfer")).toBeTruthy();
    },
  );
});

describe("admin/service-hours report pages", () => {
  const reportPages = [
    {
      name: "monthly report",
      renderPage: (id: string) =>
        MonthlyHoursReportPage({ params: Promise.resolve({ id }) }),
      testId: "monthly-hours-report",
    },
    {
      name: "school report",
      renderPage: (id: string) =>
        SchoolReportPage({ params: Promise.resolve({ id }) }),
      testId: "school-hours-report",
    },
  ] as const;

  describe.each(reportPages)("$name", ({ renderPage, testId }) => {
    it("redirects unauthenticated visitors to /signin", async () => {
      await expectRedirect(() => renderPage("report-1"), "/signin");
      expect(mocks.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it.each([
      ["VIEWER observer", activeAccount("VIEWER")],
      [
        "departed tutor observer",
        activeAccount("TUTOR", {
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        }),
      ],
      ["active TUTOR", activeAccount("TUTOR")],
      ["suspended ADMIN", activeAccount("ADMIN", { suspendedAt: new Date() })],
      ["merged HEAD", activeAccount("HEAD", { mergedIntoId: "merged-id" })],
    ] as const)(
      "redirects %s to /admin/service-hours",
      async (_label, account) => {
        mocks.auth.mockResolvedValue(sessionFor(account.role));
        mocks.findUniqueOrThrow.mockResolvedValue(account);

        await expectRedirect(
          () => renderPage("report-42"),
          "/admin/service-hours",
        );
      },
    );

    it.each<"HEAD" | "ADMIN" | "COORDINATOR">(["HEAD", "ADMIN", "COORDINATOR"])(
      "renders the report with route id for writable management role %s",
      async (role) => {
        mocks.auth.mockResolvedValue(sessionFor(role));
        mocks.findUniqueOrThrow.mockResolvedValue(activeAccount(role));

        render(await renderPage("report-99"));

        expect(
          screen.getByTestId(testId).getAttribute("data-report-id"),
        ).toBe("report-99");
      },
    );
  });
});

describe("admin/approvals/page", () => {
  it("redirects unauthenticated visitors to /signin", async () => {
    await expectRedirect(() => ApprovalPage(), "/signin");
  });

  it.each<Role>(["VIEWER", "TUTOR", "CREW", "STUDENT"])(
    "redirects non-management session role %s to /admin",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role));

      await expectRedirect(() => ApprovalPage(), "/admin");
    },
  );

  it.each([
    ["HEAD", "true"],
    ["ADMIN", "true"],
    ["COORDINATOR", "false"],
  ] as const)(
    "renders ManagementActions for %s with reviewer=%s",
    async (role, expectedReviewer) => {
      mocks.auth.mockResolvedValue(sessionFor(role));

      render(await ApprovalPage());

      expect(
        screen.getByTestId("management-actions").getAttribute("data-reviewer"),
      ).toBe(expectedReviewer);
    },
  );
});

describe("landing-preview/page", () => {
  it("redirects unauthenticated visitors to /", async () => {
    await expectRedirect(() => LandingPreviewPage(), "/");
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["ADMIN without canTranslate", activeAccount("ADMIN", { canTranslate: false })],
    ["TUTOR with canTranslate", activeAccount("TUTOR", { canTranslate: true })],
    [
      "VIEWER with canTranslate",
      activeAccount("VIEWER", { canTranslate: true }),
    ],
    [
      "suspended editor",
      activeAccount("ADMIN", { canTranslate: true, suspendedAt: new Date() }),
    ],
    [
      "unverified editor",
      activeAccount("ADMIN", { canTranslate: true, emailVerifiedAt: null }),
    ],
    [
      "editor with pending password change",
      activeAccount("HEAD", { canTranslate: true, mustChangePassword: true }),
    ],
  ] as const)("redirects ineligible account (%s) to /", async (_label, user) => {
    mocks.auth.mockResolvedValue(sessionFor(user.role));
    mocks.findUnique.mockResolvedValue(user);

    await expectRedirect(() => LandingPreviewPage(), "/");
  });

  it.each<"HEAD" | "ADMIN" | "COORDINATOR">(["HEAD", "ADMIN", "COORDINATOR"])(
    "renders LandingView in preview mode for an eligible %s landing editor",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role));
      mocks.findUnique.mockResolvedValue(
        activeAccount(role, { canTranslate: true }),
      );

      render(await LandingPreviewPage());

      expect(
        screen.getByTestId("landing-view").getAttribute("data-preview"),
      ).toBe("true");
    },
  );
});

describe("admin/database/page", () => {
  it("redirects unauthenticated visitors to /signin without querying the database", async () => {
    await expectRedirect(
      () => DatabasePage({ searchParams: Promise.resolve({}) }),
      "/signin",
    );
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["VIEWER", activeAccount("VIEWER")],
    ["COORDINATOR", activeAccount("COORDINATOR")],
    ["TUTOR", activeAccount("TUTOR")],
    ["CREW", activeAccount("CREW")],
    ["STUDENT", activeAccount("STUDENT")],
    [
      "departed tutor observer",
      activeAccount("TUTOR", {
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        },
      }),
    ],
    [
      "departed student observer",
      activeAccount("STUDENT", {
        schoolDeparture: {
          reason: "TRANSFERRED",
          observerRevoked: false,
          tutorDerived: false,
        },
      }),
    ],
    ["missing account", null],
    ["suspended ADMIN", activeAccount("ADMIN", { suspendedAt: new Date() })],
    ["suspended HEAD", activeAccount("HEAD", { suspendedAt: new Date() })],
    ["merged ADMIN", activeAccount("ADMIN", { mergedIntoId: "survivor-id" })],
    ["merged HEAD", activeAccount("HEAD", { mergedIntoId: "survivor-id" })],
    [
      "recovery-voided ADMIN",
      activeAccount("ADMIN", { recoveryVoidedAt: new Date() }),
    ],
    [
      "recovery-voided HEAD",
      activeAccount("HEAD", { recoveryVoidedAt: new Date() }),
    ],
  ] as const)("redirects %s to /admin", async (_label, account) => {
    mocks.auth.mockResolvedValue(sessionFor(account?.role ?? "ADMIN"));
    mocks.findUnique.mockResolvedValue(account);

    await expectRedirect(
      () => DatabasePage({ searchParams: Promise.resolve({}) }),
      "/admin",
    );
  });

  it.each<Role>(["VIEWER", "COORDINATOR"])(
    "rechecks persisted role and redirects a stale ADMIN session demoted to %s",
    async (persistedRole) => {
      mocks.auth.mockResolvedValue(sessionFor("ADMIN", "demoted-1"));
      mocks.findUnique.mockResolvedValue(
        activeAccount(persistedRole, { id: "demoted-1" }),
      );

      await expectRedirect(
        () =>
          DatabasePage({
            searchParams: Promise.resolve({
              table: "User",
              key: '{"id":"u1"}',
            }),
          }),
        "/admin",
      );
      expect(mocks.findUnique).toHaveBeenCalledWith({
        where: { id: "demoted-1" },
        select: {
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
    },
  );

  it.each<"ADMIN" | "HEAD">(["ADMIN", "HEAD"])(
    "renders DatabaseInspector with preserved initialTable and initialKey for active %s",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role, "admin-9"));
      mocks.findUnique.mockResolvedValue(activeAccount(role, { id: "admin-9" }));

      render(
        await DatabasePage({
          searchParams: Promise.resolve({
            table: "AuditLog",
            key: '{"id":"audit-123"}',
          }),
        }),
      );

      const inspector = screen.getByTestId("database-inspector");
      expect(inspector.getAttribute("data-initial-table")).toBe("AuditLog");
      expect(inspector.getAttribute("data-initial-key")).toBe(
        '{"id":"audit-123"}',
      );
    },
  );

  it.each<"ADMIN" | "HEAD">(["ADMIN", "HEAD"])(
    "preserves independent staff inspector access for retained %s with participant schoolDeparture",
    async (role) => {
      mocks.auth.mockResolvedValue(sessionFor(role, "departed-staff-1"));
      mocks.findUnique.mockResolvedValue(
        activeAccount(role, {
          id: "departed-staff-1",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        }),
      );

      render(
        await DatabasePage({
          searchParams: Promise.resolve({ table: "User" }),
        }),
      );

      const inspector = screen.getByTestId("database-inspector");
      expect(inspector.getAttribute("data-initial-table")).toBe("User");
      expect(inspector.getAttribute("data-initial-key")).toBe("");
    },
  );

  it("drops overlong table and key search params while preserving boundary lengths", async () => {
    mocks.auth.mockResolvedValue(sessionFor("ADMIN"));
    mocks.findUnique.mockResolvedValue(activeAccount("ADMIN"));

    const { unmount } = render(
      await DatabasePage({
        searchParams: Promise.resolve({
          table: "t".repeat(101),
          key: "k".repeat(4097),
        }),
      }),
    );

    expect(
      screen.getByTestId("database-inspector").getAttribute("data-initial-table"),
    ).toBe("");
    expect(
      screen.getByTestId("database-inspector").getAttribute("data-initial-key"),
    ).toBe("");
    unmount();

    render(
      await DatabasePage({
        searchParams: Promise.resolve({
          table: "t".repeat(100),
          key: "k".repeat(4096),
        }),
      }),
    );

    expect(
      screen.getByTestId("database-inspector").getAttribute("data-initial-table"),
    ).toBe("t".repeat(100));
    expect(
      screen.getByTestId("database-inspector").getAttribute("data-initial-key"),
    ).toBe("k".repeat(4096));
  });
});

describe("page metadata titles", () => {
  it("resolves localized pageMetadata keys for all 7 gated pages", async () => {
    expect(await databaseMetadata()).toEqual({ title: "recordInspector.nav" });
    expect(await recoveryMetadata()).toEqual({ title: "recovery.title" });
    expect(await recordsMetadata()).toEqual({ title: "recordTransfer.title" });
    expect(await monthlyHoursMetadata()).toEqual({
      title: "admin.nav.links.serviceHours",
    });
    expect(await schoolReportMetadata()).toEqual({
      title: "admin.nav.links.serviceHours",
    });
    expect(await approvalsMetadata()).toEqual({ title: "approvals.title" });
    expect(await landingPreviewMetadata()).toEqual({
      title: "landing.preview.ribbon.title",
    });
  });
});
