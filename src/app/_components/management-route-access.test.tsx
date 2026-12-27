import { beforeEach, expect, it, vi } from "vitest";
import Support from "../(admin)/admin/student-support/page";
import Interviews from "../(admin)/admin/interviews/page";
import SubjectAvailability from "../(admin)/admin/subject-availability/page";
import LegacyInterview from "../interview-management/page";
import LegacySupport from "../student-support/page";
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  features: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mocks.findUnique } },
}));
vi.mock("~/server/program/features", () => ({ getFeatures: mocks.features }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw Error(`redirect:${path}`);
  },
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("./student-support", () => ({ StudentSupport: () => null }));
vi.mock("./interview-management", () => ({ InterviewManagement: () => null }));
vi.mock("./subject-availability", () => ({ SubjectAvailability: () => null }));
vi.mock("./workflow-shell", () => ({ WorkflowShell: () => null }));
function mockRole(role: string) {
  mocks.auth.mockResolvedValue({ user: { id: `user-${role}` }, role });
  mocks.findUnique.mockResolvedValue({
    id: `user-${role}`,
    role,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: role === "TUTOR" ? "tutor-1" : null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    tutor: role === "TUTOR" ? { id: "tutor-1", status: "ACTIVE" } : null,
  });
}
beforeEach(() => {
  mockRole("HEAD");
  mocks.features.mockResolvedValue({ INTERVIEWS: true });
});
it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "keeps %s staff workflows in management",
  async (role) => {
    mockRole(role);
    expect(await Support()).toBeTruthy();
    expect(await SubjectAvailability()).toBeTruthy();
    await expect(Interviews()).rejects.toThrow(
      "redirect:/admin/applications#interview-records",
    );
    await expect(LegacyInterview()).rejects.toThrow(
      "redirect:/admin/applications#interview-records",
    );
    await expect(LegacySupport()).rejects.toThrow(
      "redirect:/admin/student-support",
    );
  },
);
it.each(["VIEWER", "TUTOR", "STUDENT", "CREW"])(
  "keeps %s out of staff queues while retaining shared feedback",
  async (role) => {
    mockRole(role);
    await expect(Support()).rejects.toThrow("redirect:/student-support");
    await expect(Interviews()).rejects.toThrow("redirect:/");
    await expect(LegacyInterview()).rejects.toThrow("redirect:/");
    await expect(SubjectAvailability()).rejects.toThrow("redirect:/");
    expect(await LegacySupport()).toBeTruthy();
  },
);
it("preserves old interview links and keeps subjects available with interviews disabled", async () => {
  await expect(LegacyInterview()).rejects.toThrow(
    "redirect:/admin/applications#interview-records",
  );
  mocks.features.mockResolvedValue({ INTERVIEWS: false });
  await expect(Interviews()).rejects.toThrow(
    "redirect:/admin/applications#interview-records",
  );
  expect(await SubjectAvailability()).toBeTruthy();
});
