import type { PrismaClient } from "../../../generated/prisma";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import { signupSettings } from "~/lib/signup-fields";
import { tuteeContactConfig } from "~/lib/signup-contact-config";

/** Read per submission, not from a process cache: an open form must obey the latest settings. */
export async function getSignupSettings(
  db: Pick<PrismaClient, "programSettings">,
) {
  const settings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  return signupSettings(settings?.signupFields);
}

/** Reads both field requirement states and tutee contact methods/samples in one query. */
export async function getSignupSettingsBundle(
  db: Pick<PrismaClient, "programSettings">,
) {
  const settings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  const raw = settings?.signupFields;
  const hasStoredContactConfig =
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    Object.hasOwn(raw, "tuteeContact");
  return {
    fields: signupSettings(raw),
    contactConfig: tuteeContactConfig(raw),
    hasStoredContactConfig,
    secondaryEmailBindingEnabled:
      settings?.secondaryEmailBindingEnabled ?? true,
    subjectDropCooldownDays:
      settings?.subjectDropCooldownDays ??
      DEFAULT_PROGRAM_TIMING_SETTINGS.subjectDropCooldownDays,
  };
}
