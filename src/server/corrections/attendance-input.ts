import { z } from "zod";
import { isNoActualSession } from "~/lib/attendance-submission";

const reason = z.string().trim().min(1, "Explain the correction.").max(1000);
const rating = z.number().int().min(1).max(5).nullable();

export const attendanceCorrectionInput = z
  .object({
    id: z.string(),
    expectedUpdatedAt: z.coerce.date(),
    reason,
    date: z.coerce.date(),
    startMin: z.number().int().min(0).max(1439),
    endMin: z.number().int().min(0).max(1440),
    tutorStatus: z.enum(["PRESENT", "RESCHEDULED", "EXTRA", "TUTOR_ABSENT"]),
    tutorAbsentReason: z.string().trim().max(1000).nullable(),
    comments: z.string().max(5000).nullable(),
    online: z.boolean(),
    actualRoomId: z.string().nullable(),
    ratingPreparedness: rating,
    ratingParticipation: rating,
    ratingUnderstanding: rating,
    ratingBehavior: rating,
    ratingProgress: rating,
    tutees: z
      .array(
        z.object({
          tuteeId: z.string(),
          status: z.enum(["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"]),
          absenceReason: z.string().trim().max(1000).nullable(),
        }),
      )
      .min(1),
  })
  .superRefine((v, c) => {
    const fail = (message: string) =>
      c.addIssue({ code: z.ZodIssueCode.custom, message });
    const noActualSession = isNoActualSession({
      tutorStatus: v.tutorStatus,
      tuteeStatuses: v.tutees.map((t) => t.status),
    });
    const zeroWindow = v.startMin === 0 && v.endMin === 0;
    if (zeroWindow ? !noActualSession : v.endMin <= v.startMin)
      fail("End time must be after start time.");
    if (v.tutorStatus === "TUTOR_ABSENT" && !v.tutorAbsentReason)
      fail("Give a tutor absence reason.");
    if (
      v.tutorStatus !== "TUTOR_ABSENT" &&
      v.tutees.some((t) => t.status === "EXCUSED_ABSENT" && !t.absenceReason)
    )
      fail("Give each excused absence a reason.");
    if (
      v.tutorStatus !== "TUTOR_ABSENT" &&
      v.tutees.some((t) => t.status === "PRESENT") &&
      [
        v.ratingPreparedness,
        v.ratingParticipation,
        v.ratingUnderstanding,
        v.ratingBehavior,
        v.ratingProgress,
      ].some((x) => x === null)
    )
      fail("Complete all five ratings for a held session.");
  });
