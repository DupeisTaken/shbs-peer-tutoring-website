import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

const smtp = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn(), create: vi.fn() }));
vi.mock("~/env", () => ({
  env: {
    EMAIL_FROM: "sender@example.test",
    SMTP_PASSWORD: "test-only",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: 465,
    NODE_ENV: "test",
  },
}));
vi.mock("nodemailer", () => ({
  default: {
    createTransport: (options: unknown) => {
      smtp.create(options);
      return { sendMail: smtp.send, close: smtp.close };
    },
  },
}));
import { emailSender } from "./sender";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("aborts the actual signup socket at the overall deadline via getSocket, even if SMTP keeps the dialog alive", async () => {
  const server = createServer((peer) => {
    peer.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    vi.useFakeTimers();
    smtp.send.mockImplementationOnce(() => new Promise(() => undefined));
    const attempt = emailSender.send({
      category: "SECURITY",
      signup: true,
      to: "recipient@example.test",
      subject: "Test",
      text: "Test",
    });
    const assertion = expect(attempt).rejects.toThrow("Email delivery failed");
    const options = smtp.create.mock.calls[0]![0] as {
      socket?: Socket;
      getSocket?: (
        opts: { host?: string; port?: number; secure?: boolean },
        cb: (err: Error | null, res?: { connection: Socket; secured: boolean }) => void,
      ) => void;
      secure: boolean;
    };
    expect(options.secure).toBe(true);
    expect(options.socket).toBeUndefined();
    expect(typeof options.getSocket).toBe("function");

    const dialed = await new Promise<{ connection: Socket; secured: boolean }>(
      (resolve, reject) => {
        options.getSocket!(
          { host: "127.0.0.1", port, secure: true },
          (err, res) => {
            if (err || !res) reject(err ?? new Error("Missing socket"));
            else resolve(res);
          },
        );
      },
    );
    expect(dialed.secured).toBe(false);
    expect(dialed.connection.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    expect(dialed.connection.destroyed).toBe(true);
    expect(smtp.close).toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("keeps recovery mail on its independent pool without a signup socket or getSocket hook", async () => {
  smtp.send.mockResolvedValueOnce({
    accepted: ["recipient@example.test"],
    rejected: [],
  });
  await emailSender.send({
    category: "SECURITY",
    to: "recipient@example.test",
    subject: "Recovery",
    text: "Test",
  });
  const options = smtp.create.mock.calls[0]![0] as Record<string, unknown>;
  expect(options.pool).toBe(true);
  expect(options.socket).toBeUndefined();
  expect(options.getSocket).toBeUndefined();
  expect(smtp.close).not.toHaveBeenCalled();
});
