import { assertPrimaryName } from "~/server/program/profile-policy";
import { fullPersonName } from "~/lib/person-name";
import {
  configuredProfileNames,
  getNameFieldPolicy,
} from "~/server/program/name-fields";
import {
  lockUsernameNamespace,
  ensureUserUsername,
} from "~/server/auth/username-core";
import { lockAccountProfile } from "~/server/account-profile-lock";
export { lockAccountProfile } from "~/server/account-profile-lock";
import { TRPCError } from "@trpc/server";
import { staleConflict } from "~/server/concurrency";
import { syncAccountPerson } from "~/server/person-identity";
import { inTransaction, type DomainDb } from "~/server/transactions";

/** The account owns identity; mirrors are compatibility fields, never evidence of ownership.
 * Historical signatures, submissions and audit actor snapshots deliberately do not change. */
export async function updateAccountProfile(
  db: DomainDb,
  userId: string,
  input: {
    name?: string;
    firstName?: string;
    lastName?: string;
    preferredName?: string | null;
    alternativeNames?: string | null;
    expectedProfileVersion?: number;
    expectedTutorId?: string;
    expectedStudentId?: string;
  } = {},
  options: {
    management?: boolean;
    requireExpectedVersion?: boolean;
    skipLock?: boolean;
  } = {},
) {
  return inTransaction(db, async (tx) => {
    if (!options.skipLock) {
      await lockUsernameNamespace(tx);
      await lockAccountProfile(tx, userId);
    }
    const current = await tx.user.findUnique({ where: { id: userId } });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Account not found.",
      });
    }
    if (current.mergedIntoId || current.recoveryVoidedAt)
      throw new TRPCError({
        code: "CONFLICT",
        message: "Cannot edit a retired or recovery-voided account.",
      });
    // Self-service profile edits recheck suspension after locking so a
    // concurrent suspension cannot be bypassed while waiting on identity locks.
    if (options.management !== true && current.suspendedAt)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account is suspended.",
      });
    const nameStates = (await getNameFieldPolicy(tx)).policies[current.role];
    const shouldWriteName = (
      key: "firstName" | "lastName" | "preferredName" | "alternativeNames",
    ) =>
      input[key] !== undefined &&
      (options.management === true || nameStates[key] !== "hidden") &&
      (input[key]?.trim() ?? "") !== (current[key]?.trim() ?? "");
    const latinEdited = (
      ["firstName", "lastName", "preferredName"] as const
    ).some(shouldWriteName);
    if (
      (options.requireExpectedVersion === true &&
        input.expectedProfileVersion === undefined) ||
      (input.expectedProfileVersion !== undefined &&
        current.profileVersion !== input.expectedProfileVersion)
    )
      staleConflict();
    if (
      (input.expectedTutorId && current.tutorId !== input.expectedTutorId) ||
      (input.expectedStudentId && current.studentId !== input.expectedStudentId)
    )
      staleConflict();
    const explicit =
      input.firstName !== undefined ||
      input.lastName !== undefined ||
      input.preferredName !== undefined ||
      input.alternativeNames !== undefined
        ? await configuredProfileNames(
            tx,
            {
              ...current,
              ...input,
              firstName: input.firstName ?? current.firstName ?? "",
              lastName: input.lastName ?? current.lastName ?? "",
            },
            current,
            current.role,
            options.management,
          )
        : null;
    let name =
      explicit && latinEdited
        ? fullPersonName(explicit)
        : (input.name?.trim() ?? current.legacyName ?? current.name);
    if (!name?.trim() && !current.username) {
      name = await ensureUserUsername(userId, tx, {
        namelessIdentity: true,
        skipLock: true,
      });
    }
    // A full display string cannot safely replace structured fields (it may include
    // a preferred name or another script). Require the current editor for that change.
    if (
      !explicit &&
      current.firstName &&
      input.name !== undefined &&
      input.name.trim() !== current.name
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Update the first and last name fields to change this profile.",
      });
    // Validate each intentional name change independently against the locked profile.
    if (
      input.name !== undefined &&
      !explicit &&
      input.name.trim() !== current.name?.trim()
    )
      // A display label may append another script. The original unsplit name is
      // also an unchanged identity, not an intentional replacement of that label.
      await assertPrimaryName(
        tx,
        input.name,
        current.firstName ? current.name : (current.legacyName ?? current.name),
      );

    const alternative =
      explicit?.alternativeNames?.trim() ??
      input.alternativeNames?.trim() ??
      "";
    const alternativeNames = !shouldWriteName("alternativeNames")
      ? current.alternativeNames
      : alternative.length === 0
        ? null
        : alternative;
    const updated = await tx.user.update({
      where: { id: userId },
      data: {
        name,
        alternativeNames,
        ...(explicit
          ? {
              firstName: shouldWriteName("firstName")
                ? explicit.firstName
                : current.firstName,
              lastName: shouldWriteName("lastName")
                ? explicit.lastName
                : current.lastName,
              preferredName: shouldWriteName("preferredName")
                ? (explicit.preferredName ?? null)
                : current.preferredName,
            }
          : {}),
        profileVersion: { increment: 1 },
      },
    });
    if (name || explicit) {
      // Mirror explicit fields directly; a display label can contain a preferred name
      // and a second script and must never be split back into identity fields.
      const identity = {
        firstName: updated.firstName,
        lastName: updated.lastName,
        preferredName: updated.preferredName,
        alternativeNames: updated.alternativeNames,
        legacyName: updated.legacyName,
      };
      if (current.tutorId)
        await tx.tutor.update({
          where: { id: current.tutorId },
          data: {
            englishName: updated.name ?? updated.username ?? "",
            ...identity,
            ...(latinEdited ? { nameFieldsConfirmed: true } : {}),
          },
        });
      if (current.studentId)
        await tx.tutee.update({
          where: { id: current.studentId },
          data: {
            englishName: updated.name ?? updated.username ?? "",
            ...identity,
          },
        });
    }
    // Signup, provisioning and current-profile relinking already converge here.
    // Keep directory identity in sync without turning grouping into access.
    const personId = await syncAccountPerson(tx, userId);
    return { ...updated, personId };
  });
}
