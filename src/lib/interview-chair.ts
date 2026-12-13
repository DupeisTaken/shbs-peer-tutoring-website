/** Chair eligibility is independent of other panelists' rank. Coordinators can
 * participate and vote, but only Admin or Head accounts may chair new panels or
 * apply interview decisions directly. */
export function isInterviewChairRole(role: string | null | undefined) {
  return role === "ADMIN" || role === "HEAD";
}

/** Recorded non-Admin/Head assigned chairs (Tutor or Coordinator) may still
 * propose interview rejections into the Admin/Head approval queue. */
export function isInterviewRejectionProposalChairRole(
  role: string | null | undefined,
) {
  return (
    role === "ADMIN" ||
    role === "HEAD" ||
    role === "COORDINATOR" ||
    role === "TUTOR"
  );
}
