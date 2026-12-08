import { expect, it, vi } from "vitest";
import { z, ZodError } from "zod";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { ApprovalQueued } from "~/server/approvals";
import { EmailDeliveryError } from "~/server/email/sender";
import { formatTRPCErrorShape, validationSummary } from "./trpc";

it("summarizes repeated field validation failures without exposing paths", () => {
  const schema = z.object({
    observations: z.array(
      z.object({ roomId: z.string().cuid("Invalid room identifier") }),
    ),
  });
  let error: ZodError;
  try {
    schema.parse({
      observations: [{ roomId: "room-a101" }, { roomId: "room-b201" }],
    });
    throw new Error("expected validation to fail");
  } catch (cause) {
    if (!(cause instanceof ZodError)) throw cause;
    error = cause;
  }

  const summary = validationSummary(error);
  expect(summary).toBe(
    "Please correct the highlighted field: Invalid room identifier.",
  );
  expect(summary).not.toContain("room-a101");
  expect(summary).not.toContain("observations");
});

it("keeps distinct validation messages concise and actionable", () => {
  const error = new ZodError([
    { code: "custom", path: ["first"], message: "First is required" },
    { code: "custom", path: ["second"], message: "Second is required" },
    { code: "custom", path: ["third"], message: "Third is required" },
    { code: "custom", path: ["fourth"], message: "Fourth is required" },
  ]);

  expect(validationSummary(error)).toBe(
    "Please correct the highlighted fields: First is required; Second is required; Third is required; 1 more issue(s).",
  );
});

it("uses a useful fallback when Zod reports no message text", () => {
  expect(validationSummary(new ZodError([]))).toBe(
    "Please review the submitted values.",
  );
});

it("humanizes raw Zod v4 developer validation messages without leaking regexes, enums, or cuid/UUID jargon", () => {
  const regexResult = z.object({ month: z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/) }).safeParse({ month: "bad" });
  expect(regexResult.success).toBe(false);
  if (!regexResult.success) {
    const summary = validationSummary(regexResult.error);
    expect(summary).toBe("Please correct the highlighted field: Invalid format.");
    expect(summary).not.toContain("pattern");
    expect(summary).not.toContain("\\d");
  }

  const cuidResult = z.object({ id: z.string().cuid() }).safeParse({ id: "bad" });
  expect(cuidResult.success).toBe(false);
  if (!cuidResult.success) {
    const summary = validationSummary(cuidResult.error);
    expect(summary).toBe("Please correct the highlighted field: Invalid selection.");
    expect(summary).not.toMatch(/cuid/i);
  }

  const enumResult = z.object({ role: z.enum(["ADMIN", "HEAD"]) }).safeParse({ role: "OTHER" });
  expect(enumResult.success).toBe(false);
  if (!enumResult.success) {
    const summary = validationSummary(enumResult.error);
    expect(summary).toBe("Please correct the highlighted field: Choose a valid option.");
    expect(summary).not.toContain("ADMIN");
  }

  const boundsResult = z
    .object({
      title: z.string().min(1),
      note: z.string().max(10),
      rating: z.number().int(),
    })
    .safeParse({ title: "", note: "12345678901", rating: 1.5 });
  expect(boundsResult.success).toBe(false);
  if (!boundsResult.success) {
    expect(validationSummary(boundsResult.error)).toBe(
      "Please correct the highlighted fields: Required; Enter at most 10 characters; Enter a whole number.",
    );
  }
});

it("preserves flattened details and approval metadata in the transport shape", () => {
  const cause = new ZodError([
    { code: "custom", path: ["email"], message: "Use a school email" },
  ]);
  const shape = formatTRPCErrorShape(
    { message: "raw validation payload", data: { code: "BAD_REQUEST" } },
    { cause },
  );
  expect(shape.message).toBe(
    "Please correct the highlighted field: Use a school email.",
  );
  expect(shape.data.zodError).toEqual(cause.flatten());
  expect(shape.data.validationSummary).toBe(shape.message);

  const queued = formatTRPCErrorShape(
    { message: "business rule", data: { code: "FORBIDDEN" } },
    { cause: new ApprovalQueued("approval-123") },
  );
  expect(queued.message).toBe("business rule");
  expect(queued.data.approvalId).toBe("approval-123");
  expect(queued.data.zodError).toBeNull();
  expect(queued.data.emailDeliveryFailed).toBe(false);

  const delivery = formatTRPCErrorShape(
    {
      message: "Email delivery failed. Please try again later.",
      data: { code: "INTERNAL_SERVER_ERROR" },
    },
    { cause: new EmailDeliveryError() },
  );
  expect(delivery.message).toBe("Email delivery failed. Please try again later.");
  expect(delivery.data.emailDeliveryFailed).toBe(true);
});

it("redacts raw INTERNAL_SERVER_ERROR messages in production while preserving non-internal and serialization conflict messages", async () => {
  vi.resetModules();
  vi.doMock("~/env", () => ({
    env: { NODE_ENV: "production" },
  }));
  try {
    const { formatTRPCErrorShape: formatProd } = await import("./trpc");

    const redacted = formatProd(
      {
        message: "PrismaClientKnownRequestError: relation \"users\" leaked details",
        data: { code: "INTERNAL_SERVER_ERROR" },
      },
      { code: "INTERNAL_SERVER_ERROR", cause: new Error("sensitive db detail") },
    );
    expect(redacted.message).toBe("An unexpected error occurred.");

    const forbidden = formatProd(
      {
        message: "Permission denied for this workspace.",
        data: { code: "FORBIDDEN" },
      },
      { code: "FORBIDDEN" },
    );
    expect(forbidden.message).toBe("Permission denied for this workspace.");

    const conflict = formatProd(
      {
        code: -32603,
        message: "could not serialize access due to concurrent update",
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      },
      {
        code: "INTERNAL_SERVER_ERROR",
        cause: Object.assign(new Error("serialization failure"), { code: "40001" }),
      },
    );
    expect(conflict.message).not.toBe("An unexpected error occurred.");
    expect(conflict.data.code).toBe("CONFLICT");
    expect(conflict.data.httpStatus).toBe(409);
  } finally {
    vi.doUnmock("~/env");
    vi.resetModules();
  }
});
