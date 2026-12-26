import { TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import { getRegisteredAppRouter } from "~/server/api/dispatch";
import type { Prisma } from "../../../generated/prisma";

/** Only registered management mutations may be replayed. Reuse their Zod parsers so
 * invalid input cannot enter the queue and dates/defaults have exactly the usual meaning. */
export async function parseProposal(operation: string, input: unknown) {
  if (
    [
      "monthlyHours.save",
      "monthlyHours.generate",
      "monthlyHours.retry",
    ].includes(operation)
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Monthly overviews have been retired. Use School Month Reports.",
    });
  if (!Object.hasOwn(APPROVAL_OPERATIONS, operation))
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires an administrator.",
    });
  const appRouter = getRegisteredAppRouter();
  const procedure = appRouter._def.procedures[operation];
  if (procedure?._def.type !== "mutation")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown approval operation.",
    });
  let parsed: unknown = input;
  try {
    for (const parser of procedure._def.inputs) {
      // The reviewer reauthenticates role/membership changes at application. Reuse the actual
      // router schema while excluding its credential field from durable requester evidence.
      const schema =
        (operation === "admin.setUserRole" ||
          operation === "admin.setMemberships") &&
        parser instanceof z.ZodObject
          ? parser.omit({ confirmPassword: true })
          : (parser as z.ZodTypeAny);
      parsed = await schema.parseAsync(parsed);
    }
  } catch (cause) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Please check the proposed change.",
      cause,
    });
  }
  const serialized = superjson.serialize(parsed);
  if (JSON.stringify(serialized).length > 128_000)
    throw new TRPCError({
      code: "PAYLOAD_TOO_LARGE",
      message: "Split this proposal into smaller changes.",
    });
  return serialized as unknown as Prisma.InputJsonValue;
}
