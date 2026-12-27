import { ZodError } from "zod";
import { env } from "~/env";
import { ApprovalQueued } from "~/server/approvals";
import { EmailDeliveryError } from "~/server/email/sender";
import { SignupRetry } from "~/server/signup-admission";
import {
  isSerializationOrSnapshotConflict,
  SERIALIZATION_CONFLICT_MESSAGE,
} from "~/server/transactions";

/**
 * Translate raw Zod v4 default developer messages into concise, plain-language phrases so
 * validation summaries never expose internal regexes, enum option lists, `cuid`/`UUID`, or JS types.
 * Custom domain messages remain untouched.
 */
export function humanizeValidationIssue(raw: string): string {
  const message = raw.trim();
  if (!message) return "";
  if (
    /^Invalid (?:cuid|cuid2|uuid|ulid)$/i.test(message) ||
    /^Invalid string: must be a valid (?:cuid|cuid2|uuid|ulid)/i.test(message)
  ) {
    return "Invalid selection";
  }
  if (/^Invalid string:/i.test(message)) {
    return "Invalid format";
  }
  if (/^Unrecognized keys?:/i.test(message)) {
    return "Invalid input";
  }
  if (/^Invalid ISO datetime$/i.test(message)) {
    return "Enter a valid date and time";
  }
  if (/^Invalid ISO date$/i.test(message)) {
    return "Enter a valid date";
  }
  if (/^Invalid ISO time$/i.test(message)) {
    return "Enter a valid time";
  }
  if (/^Invalid option: expected one of\b/i.test(message)) {
    return "Choose a valid option";
  }
  const tooSmallString =
    /^Too small: expected string to have >=(\d+) characters?$/i.exec(message);
  if (tooSmallString) {
    const min = Number.parseInt(tooSmallString[1] ?? "0", 10);
    return min <= 1 ? "Required" : `Enter at least ${min} characters`;
  }
  const tooBigString =
    /^Too big: expected string to have <=(\d+) characters?$/i.exec(message);
  if (tooBigString) {
    return `Enter at most ${tooBigString[1]} characters`;
  }
  const tooSmallArray =
    /^Too small: expected array to have >=(\d+) items?$/i.exec(message);
  if (tooSmallArray) {
    const min = Number.parseInt(tooSmallArray[1] ?? "0", 10);
    return min <= 1
      ? "Select at least one item"
      : `Select at least ${min} items`;
  }
  const tooBigArray =
    /^Too big: expected array to have <=(\d+) items?$/i.exec(message);
  if (tooBigArray) {
    return `Select at most ${tooBigArray[1]} items`;
  }
  const tooSmallNumber =
    /^Too small: expected (?:number|int|integer) to be (>=|>)([+-]?\d+(?:\.\d+)?)$/i.exec(
      message,
    );
  if (tooSmallNumber) {
    return tooSmallNumber[1] === ">"
      ? `Enter a value greater than ${tooSmallNumber[2]}`
      : `Enter a value of at least ${tooSmallNumber[2]}`;
  }
  const tooBigNumber =
    /^Too big: expected (?:number|int|integer) to be (<=|<)([+-]?\d+(?:\.\d+)?)$/i.exec(
      message,
    );
  if (tooBigNumber) {
    return tooBigNumber[1] === "<"
      ? `Enter a value less than ${tooBigNumber[2]}`
      : `Enter a value of at most ${tooBigNumber[2]}`;
  }
  if (/^Too (?:small|big): expected (?:number|int|integer) to be\b/i.test(message)) {
    return "Enter a valid number";
  }
  const invalidExpected =
    /^Invalid input: expected ([^,]+)(?:, received (.+))?$/i.exec(message);
  if (invalidExpected) {
    const expected = (invalidExpected[1] ?? "").trim().toLowerCase();
    const received = (invalidExpected[2] ?? "").trim().toLowerCase();
    if (received === "undefined" || received === "null") return "Required";
    if (expected === "int" || expected === "integer")
      return "Enter a whole number";
    if (expected === "number") return "Enter a valid number";
    if (expected === "date") return "Enter a valid date";
    return "Invalid input";
  }
  return message;
}

/**
 * Turn Zod's verbose transport payload into a short form-level message. The flattened field
 * errors remain in `data.zodError` for controls that can render field-level detail; this summary
 * deliberately omits paths and submitted values so it is safe to show beside a form.
 */
export function validationSummary(error: ZodError): string {
  const flattened = error.flatten();
  const messages = [
    ...flattened.formErrors,
    ...Object.values(flattened.fieldErrors).flatMap((items) => items ?? []),
  ];
  // Zod 4 leaves a generic field-error map unknown. Only message strings belong
  // in the public summary; never stringify a field object or submitted value.
  const unique = [
    ...new Set(
      messages
        .filter((message): message is string => typeof message === "string")
        .map(humanizeValidationIssue)
        .filter((message) => message.length > 0),
    ),
  ];
  if (!unique.length) return "Please review the submitted values.";
  // Preserve a shared translation key for name validation instead of embedding a raw
  // server code inside Zod's English summary. Field details remain available below.
  if (unique.length === 1 && unique[0] === "PROFILE_LATIN_NAME_REQUIRED")
    return unique[0];

  const shown = unique.slice(0, 3).join("; ");
  const omitted = unique.length - 3;
  const suffix = omitted > 0 ? `; ${omitted} more issue(s).` : ".";
  return `${
    unique.length === 1
      ? "Please correct the highlighted field: "
      : "Please correct the highlighted fields: "
  }${shown}${suffix}`;
}

/** Apply the transport additions in one testable step before tRPC serializes the error shape. */
export function formatTRPCErrorShape<
  TShape extends { message: string; data: object },
>(shape: TShape, error: { code?: string; cause?: unknown }) {
  const zodError = error.cause instanceof ZodError ? error.cause : null;
  const serializationConflict =
    error.code === "INTERNAL_SERVER_ERROR" &&
    isSerializationOrSnapshotConflict(error.cause);
  const redactInternal =
    !serializationConflict &&
    error.code === "INTERNAL_SERVER_ERROR" &&
    env.NODE_ENV === "production";
  const exposeZodError = zodError !== null && !redactInternal;
  const summary = exposeZodError ? validationSummary(zodError) : null;
  const baseData = redactInternal
    ? (Object.fromEntries(
        Object.entries(shape.data).filter(([key]) => key !== "stack"),
      ) as TShape["data"])
    : shape.data;
  return {
    ...shape,
    ...(serializationConflict &&
    typeof (shape as { code?: unknown }).code === "number"
      ? { code: -32009 }
      : {}),
    message: serializationConflict
      ? SERIALIZATION_CONFLICT_MESSAGE
      : redactInternal
        ? "An unexpected error occurred."
        : (summary ?? shape.message),
    data: {
      ...baseData,
      ...(serializationConflict
        ? {
            code: "CONFLICT",
            ...("httpStatus" in shape.data ? { httpStatus: 409 } : {}),
          }
        : {}),
      approvalId:
        error.cause instanceof ApprovalQueued ? error.cause.approvalId : null,
      zodError: exposeZodError ? zodError.flatten() : null,
      validationSummary: summary,
      retryAfterSeconds:
        error.cause instanceof SignupRetry
          ? error.cause.retryAfterSeconds
          : null,
      emailDeliveryFailed: error.cause instanceof EmailDeliveryError,
    },
  };
}
