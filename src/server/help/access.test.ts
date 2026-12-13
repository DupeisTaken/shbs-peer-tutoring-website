import { beforeEach, expect, it, vi } from "vitest";
import { getHelpAccess } from "./access";

const mock = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  features: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ auth: mock.auth }));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mock.findUnique } },
}));
vi.mock("~/server/program/features", () => ({ getFeatures: mock.features }));

beforeEach(() => {
  vi.clearAllMocks();
  mock.auth.mockResolvedValue({
    user: { id: "synthetic-account" },
    role: "HEAD",
  });
  mock.features.mockResolvedValue({ CREW: true });
});

const verifiedAt = new Date("2026-09-01T00:00:00Z");

it("does not read private membership state for a visitor", async () => {
  mock.auth.mockResolvedValue(null);
  expect(await getHelpAccess()).toEqual({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  expect(mock.findUnique).not.toHaveBeenCalled();
  expect(mock.features).not.toHaveBeenCalled();
});

it("uses the current account instead of an older elevated session role and rereads after suspension", async () => {
  mock.findUnique
    .mockResolvedValueOnce({
      role: "STUDENT",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      canTranslate: false,
      tutor: null,
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      suspendedAt: new Date(),
    });
  expect(await getHelpAccess()).toEqual({
    audiences: ["public", "account", "student"],
    downloadableAudiences: ["public", "account", "student"],
    canDownload: false,
    authenticated: true,
  });
  expect(await getHelpAccess()).toEqual({
    audiences: ["public", "account"],
    downloadableAudiences: ["public", "account"],
    canDownload: false,
    authenticated: false,
  });
  expect(mock.findUnique).toHaveBeenCalledTimes(2);
  expect(mock.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: "synthetic-account" } }),
  );
});

it("removes crew guidance after module disablement and treats deleted accounts as guests", async () => {
  mock.findUnique
    .mockResolvedValueOnce({
      role: "CREW",
      crewStatus: "ACTIVE",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
    })
    .mockResolvedValueOnce(null);
  mock.features.mockResolvedValue({ CREW: false });
  const crewResult = await getHelpAccess();
  expect(crewResult.audiences).not.toContain("crew");
  expect(crewResult.downloadableAudiences).not.toContain("crew");
  expect(crewResult.authenticated).toBe(true);
  expect(await getHelpAccess()).toEqual({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
});

it("excludes crew from staff downloadableAudiences when CREW module is disabled", async () => {
  for (const role of ["HEAD", "ADMIN", "COORDINATOR"] as const) {
    mock.findUnique.mockResolvedValueOnce({
      role,
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      crewStatus: "ACTIVE",
      canTranslate: true,
      tutor: { status: "ACTIVE" },
    });
    mock.features.mockResolvedValueOnce({ CREW: false });
    const disabled = await getHelpAccess();
    expect(disabled.canDownload).toBe(true);
    expect(disabled.authenticated).toBe(true);
    expect(disabled.audiences).not.toContain("crew");
    expect(disabled.downloadableAudiences).not.toContain("crew");
    expect(disabled.downloadableAudiences).toContain("staff");

    mock.findUnique.mockResolvedValueOnce({
      role,
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      crewStatus: null,
      canTranslate: false,
      tutor: null,
    });
    mock.features.mockResolvedValueOnce({ CREW: true });
    const enabled = await getHelpAccess();
    expect(enabled.downloadableAudiences).toContain("crew");
  }
});

it("fails closed to public-only and unauthenticated for unverified or mustChangePassword accounts", async () => {
  mock.findUnique
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: null,
      mustChangePassword: false,
      crewStatus: "ACTIVE",
      canTranslate: true,
      tutor: { status: "ACTIVE" },
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: true,
      crewStatus: "ACTIVE",
      canTranslate: true,
      tutor: { status: "ACTIVE" },
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: null,
      mustChangePassword: true,
      suspendedAt: new Date(),
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      mustChangePassword: false,
    });

  for (let i = 0; i < 4; i++) {
    expect(await getHelpAccess()).toEqual({
      audiences: ["public"],
      downloadableAudiences: ["public"],
      canDownload: false,
      authenticated: false,
    });
  }
});

it("treats recoveryVoidedAt and stale historyAccessRevision accounts as guests", async () => {
  mock.auth.mockResolvedValue({
    user: { id: "synthetic-account" },
    role: "HEAD",
    historyAccessRevision: 1,
  });
  mock.findUnique
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      recoveryVoidedAt: new Date(),
      historyAccessRevision: 1,
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      recoveryVoidedAt: null,
      historyAccessRevision: 2,
    })
    .mockResolvedValueOnce({
      role: "HEAD",
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      recoveryVoidedAt: null,
      historyAccessRevision: 1,
    });
  expect(await getHelpAccess()).toEqual({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  expect(await getHelpAccess()).toEqual({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  const live = await getHelpAccess();
  expect(live.audiences).toContain("head");
  expect(live.authenticated).toBe(true);
});

it("reuses a pre-resolved session without invoking auth again", async () => {
  expect(await getHelpAccess(null)).toEqual({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  expect(mock.auth).not.toHaveBeenCalled();
  expect(mock.findUnique).not.toHaveBeenCalled();
});
