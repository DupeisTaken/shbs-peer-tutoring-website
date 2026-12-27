import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { lockEntity, type TransactionDb } from "./transactions";
import {
  assertTranslationCurrent,
  assertTranslationDraftLocaleAndContent,
} from "./translation-destination";

export const translationReviewDecisionInput = z.object({
  id: z.string(),
  approve: z.boolean(),
  expectedUpdatedAt: z.coerce.date(),
});

/** Raw request admission uses the resolver's unchanged schema before any queue write. */
export function parseTranslationReviewDecision(value: unknown) {
  const parsed = translationReviewDecisionInput.safeParse(value);
  if (!parsed.success)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Please check the translation draft decision.",
      cause: parsed.error,
    });
  return parsed.data;
}

/** The caller holds translation:destinations until its decision/proposal commits.
 * Keep the same destination -> draft lock order for queue admission and replay. */
export async function lockTranslationReviewDecision(
  tx: TransactionDb,
  input: z.output<typeof translationReviewDecisionInput>,
) {
  await lockEntity(tx, `translation:${input.id}`);
  const draft = await tx.translationDraft.findUnique({
    where: { id: input.id },
  });
  if (!draft) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Translation draft not found.",
    });
  }
  if (
    draft.state !== "PENDING" ||
    draft.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "This draft changed or was already reviewed.",
    });
  if (input.approve) {
    await assertTranslationCurrent(tx, draft.operation, draft.payload);
    await assertTranslationDraftLocaleAndContent(
      tx,
      draft.operation,
      draft.payload,
    );
  }
  // Rejecting unsafe/legacy evidence must stay available without adopting a new
  // version or pretending that its publication payload passed validation.
  return draft;
}
