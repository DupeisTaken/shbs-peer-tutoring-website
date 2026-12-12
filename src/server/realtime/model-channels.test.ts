import { describe, expect, it } from "vitest";
import {
  isNotifyTrackedModel,
  notificationsForModelMutation,
} from "./model-channels";

describe("notificationsForModelMutation auth-revoke filtering", () => {
  it("never emits shbs_auth_revoke on user create/createMany/createManyAndReturn", () => {
    for (const method of ["create", "createMany", "createManyAndReturn"]) {
      expect(
        notificationsForModelMutation("user", method, [
          { data: { email: "new@example.com", role: "STUDENT" } },
        ]),
      ).toEqual([{ channel: "shbs_workers", payload: "scheduled_refresh" }]);
    }
  });

  it("does not emit shbs_auth_revoke on profile-only user updates", () => {
    expect(
      notificationsForModelMutation("user", "update", [
        {
          where: { id: "user-1" },
          data: { name: "Updated Name", profileVersion: { increment: 1 } },
        },
      ]),
    ).toEqual([{ channel: "shbs_workers", payload: "scheduled_refresh" }]);

    expect(
      notificationsForModelMutation("user", "update", [
        {
          where: { id: "user-1" },
          data: { emailLocale: "zh", username: "new-handle" },
        },
      ]),
    ).toEqual([{ channel: "shbs_workers", payload: "scheduled_refresh" }]);

    expect(
      notificationsForModelMutation("user", "updateMany", [
        { where: { id: "user-1" }, data: { emailLocale: "en", role: undefined } },
      ]),
    ).toEqual([{ channel: "shbs_workers", payload: "scheduled_refresh" }]);
  });

  it("emits shbs_auth_revoke on suspendedAt, sessionVersion, and all auth-sensitive user fields", () => {
    const authDatas: Array<Record<string, unknown>> = [
      { role: "ADMIN" },
      { tutorId: "tutor-1" },
      { tutorAccessRevoked: true },
      { crewStatus: "INACTIVE" },
      { canTranslate: true },
      { sessionVersion: { increment: 1 } },
      { suspendedAt: new Date("2026-10-26T08:00:00Z") },
      { suspendedAt: null },
      { mergedIntoId: "user-2" },
      { recoveryVoidedAt: new Date("2026-10-26T08:00:00Z") },
      { historyAccessRevision: { increment: 1 } },
      { mustChangePassword: true },
      { emailVerifiedAt: null },
      { emailVerifiedAt: new Date("2026-10-26T08:00:00Z") },
    ];
    for (const data of authDatas) {
      expect(
        notificationsForModelMutation("user", "update", [
          { where: { id: "user-7" }, data },
        ]),
      ).toEqual([
        { channel: "shbs_workers", payload: "scheduled_refresh" },
        { channel: "shbs_auth_revoke", payload: "user-7" },
      ]);
    }
  });

  it("checks upsert.update, fails safe on missing/non-plain data, and keeps delete + other revoke models", () => {
    expect(
      notificationsForModelMutation("user", "upsert", [
        {
          where: { id: "user-3" },
          create: { email: "a@example.com", role: "TUTOR" },
          update: { name: "Only Name" },
        },
      ]),
    ).toEqual([{ channel: "shbs_workers", payload: "scheduled_refresh" }]);

    expect(
      notificationsForModelMutation("user", "upsert", [
        {
          where: { id: "user-3" },
          create: { email: "a@example.com", role: "TUTOR" },
          update: { role: "COORDINATOR" },
        },
      ]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });

    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-3" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });
    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-3" }, data: new Date() }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });
    expect(
      notificationsForModelMutation("user", "delete", [{ where: { id: "user-5" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-5" });
    expect(
      notificationsForModelMutation("user", "deleteMany", [{}]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "*" });
    expect(
      notificationsForModelMutation("schoolDeparture", "create", [{ data: { userId: "user-6" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-6" });
    expect(
      notificationsForModelMutation("retiredHistoryOwnership", "create", [{}]),
    ).toEqual([{ channel: "shbs_auth_revoke", payload: "*" }]);
    expect(
      notificationsForModelMutation("historyRowOwnership", "deleteMany", [{}]),
    ).toEqual([{ channel: "shbs_auth_revoke", payload: "*" }]);
  });

  it("tracks all 7 home CMS models and emits shbs_i18n:home on writes only", () => {
    const homeModels = [
      "homeContent",
      "newsPost",
      "newsTranslation",
      "landingSection",
      "landingSectionTranslation",
      "customPage",
      "pageLayout",
    ] as const;
    for (const model of homeModels) {
      expect(isNotifyTrackedModel(model)).toBe(true);
      for (const writeMethod of [
        "create",
        "update",
        "upsert",
        "delete",
        "deleteMany",
      ]) {
        expect(notificationsForModelMutation(model, writeMethod, [{}])).toEqual([
          { channel: "shbs_i18n", payload: "home" },
        ]);
      }
      for (const readMethod of ["findMany", "findUnique", "count"]) {
        expect(notificationsForModelMutation(model, readMethod, [{}])).toEqual(
          [],
        );
      }
    }
  });
});
