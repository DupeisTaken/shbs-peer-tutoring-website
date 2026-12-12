import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterCommitScope, flushCommittedEffects } from "~/server/db-scope";

const smtp = vi.hoisted(() => {
  const env: Record<string, string | number | undefined> = {};
  return {
    env,
    send: vi.fn(),
    verify: vi.fn(),
    create: vi.fn(),
    close: vi.fn(),
  };
});
vi.mock("~/env", () => ({ env: smtp.env }));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: (options: unknown) => {
      smtp.create(options);
      return { sendMail: smtp.send, verify: smtp.verify, close: smtp.close };
    },
  },
}));
import {
  closeTransports,
  emailSender,
  isEmailConfigured,
  isEmailDeliveryAvailable,
  verifyEmailTransport,
  type EmailCategory,
} from "./sender";

const message = (category: EmailCategory) => ({
  category,
  to: "recipient@example.test",
  subject: "Same subject",
  text: "Same text",
});
function legacy() {
  Object.assign(smtp.env, {
    EMAIL_FROM: "legacy@example.test",
    SMTP_PASSWORD: "legacy-test-secret",
  });
}
function dedicated(category: EmailCategory) {
  smtp.env[`EMAIL_${category}_FROM`] = `${category.toLowerCase()}@example.test`;
  smtp.env[`SMTP_${category}_PASSWORD`] = `${category}-test-secret`;
}
beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(smtp.env)) delete smtp.env[key];
  Object.assign(smtp.env, {
    NODE_ENV: "production",
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: 465,
  });
  delete (globalThis as { mailTransports?: unknown }).mailTransports;
  smtp.send.mockResolvedValue({
    accepted: ["recipient@example.test"],
    rejected: [],
  });
  smtp.verify.mockResolvedValue(true);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("purpose-based sender routing", () => {
  it("renders branded mail only after the audited change commits", async () => {
    dedicated("PROGRAM");
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: vi.fn(async () => undefined),
    };
    await afterCommitScope.run(queue, async () => {
      await emailSender.send({
        ...message("PROGRAM"),
        presentation: {
          unsubscribeUrl:
            "https://school.example.test/unsubscribe?token=synthetic",
        },
      });
      expect(smtp.create).not.toHaveBeenCalled();
      expect(smtp.send).not.toHaveBeenCalled();
      expect(queue.effects).toHaveLength(1);
      await flushCommittedEffects();
      await flushCommittedEffects();
    });
    expect(smtp.send).toHaveBeenCalledTimes(1);
    expect(smtp.send).toHaveBeenCalledWith(
      expect.objectContaining({
        html: expect.stringContaining(
          'src="https://school.example.test/icon.png"',
        ) as unknown,
      }),
    );
    const delivered = smtp.send.mock.calls[0]![0] as { html: string };
    expect(delivered.html).toContain(
      "https://school.example.test/unsubscribe?token=synthetic",
    );
    expect(queue.effects).toHaveLength(0);
    expect(queue.onFailure).not.toHaveBeenCalled();
  });

  it("records rejected postcommit SMTP without failing the committed change", async () => {
    dedicated("SECURITY");
    smtp.send.mockResolvedValue({
      accepted: [],
      rejected: ["recipient@example.test"],
    });
    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: vi.fn(async () => undefined),
    };
    await afterCommitScope.run(queue, async () => {
      await emailSender.send(message("SECURITY"));
      expect(smtp.send).not.toHaveBeenCalled();
      await expect(flushCommittedEffects()).resolves.toBeUndefined();
    });
    expect(smtp.send).toHaveBeenCalledTimes(1);
    expect(queue.onFailure).toHaveBeenCalledTimes(1);
    expect(queue.committed).toBe(true);
  });

  it.each(["SECURITY", "PROGRAM"] as const)(
    "adds the canonical footer icon to %s mail even without an action link",
    async (category) => {
      dedicated(category);
      vi.stubEnv("AUTH_URL", "https://school.example.test");
      await emailSender.send(message(category));
      const delivered = smtp.send.mock.calls[0]![0] as {
        html: string;
        text: string;
      };
      expect(delivered.html).toContain(
        'src="https://school.example.test/icon.png"',
      );
      expect(delivered.text).toBe(message(category).text);
    },
  );

  it("preserves explicitly supplied HTML without requiring an icon origin", async () => {
    dedicated("SECURITY");
    vi.stubEnv("AUTH_URL", "invalid-origin");
    await emailSender.send({
      ...message("SECURITY"),
      html: "<p>Custom message</p>",
    });
    expect(smtp.send).toHaveBeenCalledWith(
      expect.objectContaining({ html: "<p>Custom message</p>" }),
    );
  });

  it.each(["SECURITY", "PROGRAM"] as const)(
    "renders the shared action template through the selected %s sender",
    async (category) => {
      dedicated(category);
      const url =
        "https://tutoring.example.test/signin?callbackUrl=%2Fmessages";
      const text = `Review <this> update.\n\n${url}`;
      await emailSender.send({
        ...message(category),
        text,
        presentation: { action: { label: "Review update", url } },
      });
      expect(smtp.send).toHaveBeenCalledWith(
        expect.objectContaining({
          from: expect.objectContaining({
            address: `${category.toLowerCase()}@example.test`,
          }) as unknown,
          text,
          html: expect.stringContaining(`href="${url}"`) as unknown,
        }),
      );
      const delivered = smtp.send.mock.calls[0]![0] as { html: string };
      expect(delivered.html).toContain("Review &lt;this&gt; update.");
      expect(delivered.html).toContain("Review update");
    },
  );
  it("preserves explicitly supplied HTML while routing by purpose", async () => {
    dedicated("PROGRAM");
    await emailSender.send({
      ...message("PROGRAM"),
      html: "<p>Custom HTML</p>",
    });
    expect(smtp.send).toHaveBeenCalledWith(
      expect.objectContaining({ html: "<p>Custom HTML</p>" }),
    );
  });
  it("uses independently authenticated accounts and pools regardless of identical subjects", async () => {
    legacy();
    dedicated("SECURITY");
    dedicated("PROGRAM");
    smtp.env.SMTP_SECURITY_USER = "security-login";
    for (const category of ["SECURITY", "PROGRAM", "SECURITY"] as const)
      await emailSender.send(message(category));
    expect(smtp.create).toHaveBeenCalledTimes(2);
    expect(smtp.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        auth: { user: "security-login", pass: "SECURITY-test-secret" },
        pool: true,
        secure: true,
      }),
    );
    expect(smtp.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        auth: { user: "program@example.test", pass: "PROGRAM-test-secret" },
      }),
    );
    expect(smtp.send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        from: expect.objectContaining({
          address: "security@example.test",
        }) as unknown,
      }),
    );
    expect(smtp.send).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        from: expect.objectContaining({
          address: "program@example.test",
        }) as unknown,
      }),
    );
  });
  it("preserves a single legacy account and shared pool", async () => {
    legacy();
    smtp.env.SMTP_USER = "legacy-login";
    await emailSender.send(message("SECURITY"));
    await emailSender.send(message("PROGRAM"));
    expect(smtp.create).toHaveBeenCalledTimes(1);
    expect(smtp.create).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { user: "legacy-login", pass: "legacy-test-secret" },
      }),
    );
    expect(smtp.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        from: expect.objectContaining({
          address: "legacy@example.test",
        }) as unknown,
      }),
    );
  });
  it.each(["EMAIL_PROGRAM_FROM", "SMTP_PROGRAM_PASSWORD"])(
    "falls back as a whole account when dedicated %s is missing",
    async (missing) => {
      legacy();
      dedicated("SECURITY");
      dedicated("PROGRAM");
      delete smtp.env[missing];
      await emailSender.send(message("SECURITY"));
      await emailSender.send(message("PROGRAM"));
      expect(smtp.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          auth: { user: "legacy@example.test", pass: "legacy-test-secret" },
        }),
      );
      expect(smtp.send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          from: expect.objectContaining({
            address: "legacy@example.test",
          }) as unknown,
        }),
      );
    },
  );
  it.each(["SECURITY", "PROGRAM"] as const)(
    "checks %s availability independently without legacy credentials",
    async (configured) => {
      dedicated(configured);
      const missing = configured === "SECURITY" ? "PROGRAM" : "SECURITY";
      expect(isEmailConfigured(configured)).toBe(true);
      expect(isEmailDeliveryAvailable(configured)).toBe(true);
      expect(isEmailConfigured(missing)).toBe(false);
      expect(isEmailDeliveryAvailable(missing)).toBe(false);
      await expect(emailSender.send(message(missing))).rejects.toThrow(
        "Email delivery is unavailable",
      );
      expect(smtp.send).not.toHaveBeenCalled();
    },
  );
  it("never treats an incomplete dedicated sender plus legacy password as an account", () => {
    smtp.env.EMAIL_SECURITY_FROM = "security@example.test";
    smtp.env.SMTP_PASSWORD = "legacy-test-secret";
    expect(isEmailDeliveryAvailable("SECURITY")).toBe(false);
  });
  it("keeps unconfigured local development email visible", async () => {
    smtp.env.NODE_ENV = "development";
    expect(isEmailDeliveryAvailable("SECURITY")).toBe(true);
    expect(isEmailConfigured("SECURITY")).toBe(false);
    await emailSender.send(message("SECURITY"));
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining("Same text"),
    );
    expect(smtp.create).not.toHaveBeenCalled();
  });
  it("retains STARTTLS enforcement and bounded independent signup delivery via getSocket (never options.socket)", async () => {
    dedicated("SECURITY");
    smtp.env.SMTP_PORT = 587;
    await emailSender.send({ ...message("SECURITY"), signup: true });
    const options = smtp.create.mock.calls[0]![0] as Record<string, unknown>;
    expect(options).toMatchObject({
      secure: false,
      requireTLS: true,
      auth: { user: "security@example.test", pass: "SECURITY-test-secret" },
    });
    expect(options).not.toHaveProperty("pool");
    expect(options).not.toHaveProperty("socket");
    expect(typeof options.getSocket).toBe("function");
    expect(smtp.close).toHaveBeenCalled();

    // After delivery completes, the bounded controller is aborted so no late dial can happen.
    const getSocket = options.getSocket as (
      opts: Record<string, unknown>,
      cb: (err: (Error & { code?: string }) | null) => void,
    ) => void;
    let dialErr: (Error & { code?: string }) | null = null;
    getSocket({}, (err) => {
      dialErr = err;
    });
    expect(dialErr).toBeInstanceOf(Error);
    expect((dialErr as (Error & { code?: string }) | null)?.code).toBe("EABORT");
  });
  it("bounds stalled signup delivery at 30s and aborts its socket controller without timer leaks", async () => {
    vi.useFakeTimers();
    dedicated("SECURITY");
    smtp.send.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = emailSender.send({ ...message("SECURITY"), signup: true });
    const assertion = expect(pending).rejects.toThrow("Email delivery failed");
    const options = smtp.create.mock.calls[0]![0] as {
      socket?: unknown;
      getSocket?: (
        opts: Record<string, unknown>,
        cb: (err: (Error & { code?: string }) | null) => void,
      ) => void;
    };
    expect(options).not.toHaveProperty("socket");
    expect(typeof options.getSocket).toBe("function");
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    let dialErr: (Error & { code?: string }) | null = null;
    options.getSocket?.({}, (err) => {
      dialErr = err;
    });
    expect((dialErr as (Error & { code?: string }) | null)?.code).toBe("EABORT");
    expect(smtp.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["SECURITY", "PROGRAM"] as const)(
    "propagates safe %s failures without leaking provider credentials",
    async (category) => {
      dedicated(category);
      smtp.send.mockRejectedValue(
        new Error("provider echoed SMTP_PASSWORD=private-sentinel"),
      );
      await expect(emailSender.send(message(category))).rejects.toThrow(
        "Email delivery failed",
      );
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        "private-sentinel",
      );
      expect(smtp.create).toHaveBeenCalledTimes(1); // No retry on a different identity after delivery failure.
    },
  );
  it.each([
    { accepted: [], rejected: ["recipient@example.test"] },
    { accepted: [] },
    {},
    { rejected: [] },
  ])("rejects unaccepted SMTP delivery: %j", async (result) => {
    dedicated("SECURITY");
    smtp.send.mockResolvedValue(result);
    await expect(emailSender.send(message("SECURITY"))).rejects.toThrow(
      "Email delivery failed",
    );
  });
  it("verifies the requested category and sanitizes authentication failures", async () => {
    dedicated("PROGRAM");
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
    expect(smtp.create).not.toHaveBeenCalled();
    expect(await verifyEmailTransport("PROGRAM")).toBe(true);
    smtp.verify.mockRejectedValue(new Error("password=private-sentinel"));
    expect(await verifyEmailTransport("PROGRAM")).toBe(false);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "private-sentinel",
    );
    expect(smtp.send).not.toHaveBeenCalled();
    expect(smtp.close).toHaveBeenCalledTimes(2);
    for (const [options] of smtp.create.mock.calls) {
      expect(options).not.toHaveProperty("pool");
      expect(options).not.toHaveProperty("socket");
      const getSocket = (
        options as {
          getSocket?: (
            opts: Record<string, unknown>,
            cb: (err: (Error & { code?: string }) | null) => void,
          ) => void;
        }
      ).getSocket;
      expect(typeof getSocket).toBe("function");
      let dialErr: (Error & { code?: string }) | null = null;
      getSocket?.({}, (err) => {
        dialErr = err;
      });
      expect((dialErr as (Error & { code?: string }) | null)?.code).toBe(
        "EABORT",
      );
    }
  });
  it("bounds stalled diagnostics and aborts only their socket controller", async () => {
    vi.useFakeTimers();
    dedicated("SECURITY");
    smtp.verify.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = verifyEmailTransport("SECURITY");
    const options = smtp.create.mock.calls[0]![0] as {
      socket?: unknown;
      getSocket?: (
        opts: Record<string, unknown>,
        cb: (err: (Error & { code?: string }) | null) => void,
      ) => void;
    };
    expect(options).not.toHaveProperty("socket");
    expect(typeof options.getSocket).toBe("function");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toBe(false);
    let dialErr: (Error & { code?: string }) | null = null;
    options.getSocket?.({}, (err) => {
      dialErr = err;
    });
    expect((dialErr as (Error & { code?: string }) | null)?.code).toBe("EABORT");
    expect(smtp.close).toHaveBeenCalledTimes(1);
    expect(smtp.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("sets dnsTimeout, bounds pooled sends at 35s, omits socket/getSocket, and closes pooled transports on shutdown", async () => {
    vi.useFakeTimers();
    dedicated("PROGRAM");
    smtp.send.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = emailSender.send(message("PROGRAM"));
    const assertion = expect(pending).rejects.toThrow("Email delivery failed");
    const pooledOpts = smtp.create.mock.calls[0]![0] as Record<string, unknown>;
    expect(pooledOpts).toMatchObject({ dnsTimeout: 10_000, pool: true });
    expect(pooledOpts).not.toHaveProperty("socket");
    expect(pooledOpts).not.toHaveProperty("getSocket");
    await vi.advanceTimersByTimeAsync(35_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
    closeTransports();
    expect(smtp.close).toHaveBeenCalledTimes(1);
  });
});
