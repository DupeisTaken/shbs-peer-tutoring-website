/**
 * Real loopback TCP SMTP integration tests for src/server/email/sender.ts.
 * Does NOT mock nodemailer: exercises real Nodemailer v10 dialing, AUTH,
 * DATA delivery, implicit TLS upgrade, requireTLS enforcement, and deadline
 * cancellation against ephemeral 127.0.0.1 TCP servers.
 */
import { createServer, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const smtpEnv = vi.hoisted(() => {
  const env: Record<string, string | number | undefined> = {};
  return { env };
});

vi.mock("~/env", () => ({ env: smtpEnv.env }));

import {
  EmailDeliveryError,
  closeTransports,
  emailSender,
  setSmtpTestOverridesForTests,
  verifyEmailTransport,
} from "./sender";

type ServerMode =
  | "ok"
  | "reject-auth"
  | "stall-greeting"
  | "stall-mid-data"
  | "raw-tls-probe";

interface LoopbackSmtpServer {
  port: number;
  connections: number;
  commands: string[];
  authLogins: string[];
  messages: string[];
  firstRawChunk: Promise<Buffer>;
  peerClosed: Promise<void>;
  close: () => Promise<void>;
}

async function startLoopbackSmtpServer(
  mode: ServerMode = "ok",
): Promise<LoopbackSmtpServer> {
  const peers = new Set<Socket>();
  const commands: string[] = [];
  const authLogins: string[] = [];
  const messages: string[] = [];
  let connections = 0;

  let resolveFirstChunk: ((chunk: Buffer) => void) | undefined;
  const firstRawChunk = new Promise<Buffer>((resolve) => {
    resolveFirstChunk = resolve;
  });
  let resolvePeerClosed: (() => void) | undefined;
  const peerClosed = new Promise<void>((resolve) => {
    resolvePeerClosed = resolve;
  });

  const server = createServer((peer) => {
    connections++;
    peers.add(peer);
    peer.on("close", () => {
      peers.delete(peer);
      resolvePeerClosed?.();
    });
    peer.on("error", () => undefined);

    if (mode === "raw-tls-probe") {
      peer.once("data", (chunk: Buffer) => {
        resolveFirstChunk?.(Buffer.from(chunk));
      });
      return;
    }

    if (mode === "stall-greeting") {
      return;
    }

    peer.write("220 127.0.0.1 loopback SMTP\r\n");
    let buffer = "";
    let inData = false;
    let expectingAuthPayload = false;
    let currentMessage = "";

    peer.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let crlf: number;
      while ((crlf = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, crlf);
        buffer = buffer.slice(crlf + 2);

        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(currentMessage);
            currentMessage = "";
            if (mode === "stall-mid-data") {
              // Deliberately never send 250 OK to verify outer deadline abort.
              return;
            }
            peer.write("250 2.0.0 queued\r\n");
          } else {
            // RFC 5321 §4.5.2 dot-unstuffing.
            currentMessage += `${line.startsWith("..") ? line.slice(1) : line}\n`;
          }
          continue;
        }

        if (expectingAuthPayload) {
          expectingAuthPayload = false;
          authLogins.push(Buffer.from(line, "base64").toString("utf8"));
          if (mode === "reject-auth") {
            peer.write("535 5.7.8 Authentication credentials invalid\r\n");
          } else {
            peer.write("235 2.7.0 Authentication successful\r\n");
          }
          continue;
        }

        const verb = line.split(" ")[0]?.toUpperCase() ?? "";
        commands.push(verb);

        if (verb === "EHLO" || verb === "HELO") {
          peer.write("250-127.0.0.1\r\n250 AUTH PLAIN\r\n");
        } else if (verb === "AUTH") {
          const parts = line.split(" ");
          if (parts[1]?.toUpperCase() === "PLAIN" && parts[2]) {
            authLogins.push(Buffer.from(parts[2], "base64").toString("utf8"));
            if (mode === "reject-auth") {
              peer.write("535 5.7.8 Authentication credentials invalid\r\n");
            } else {
              peer.write("235 2.7.0 Authentication successful\r\n");
            }
          } else {
            expectingAuthPayload = true;
            peer.write("334 \r\n");
          }
        } else if (verb === "MAIL" || verb === "RCPT" || verb === "RSET" || verb === "NOOP") {
          peer.write("250 2.1.0 OK\r\n");
        } else if (verb === "DATA") {
          inData = true;
          currentMessage = "";
          peer.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (verb === "QUIT") {
          peer.end("221 2.0.0 Bye\r\n");
        } else {
          peer.write("500 5.5.1 Unrecognized command\r\n");
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected IPv4 loopback server address");
  }

  return {
    port: addr.port,
    get connections() {
      return connections;
    },
    commands,
    authLogins,
    messages,
    firstRawChunk,
    peerClosed,
    async close() {
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

const activeServers: LoopbackSmtpServer[] = [];

async function withServer(mode: ServerMode = "ok"): Promise<LoopbackSmtpServer> {
  const srv = await startLoopbackSmtpServer(mode);
  activeServers.push(srv);
  return srv;
}

beforeEach(() => {
  for (const key of Object.keys(smtpEnv.env)) delete smtpEnv.env[key];
  Object.assign(smtpEnv.env, {
    NODE_ENV: "production",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: 587,
    EMAIL_SECURITY_FROM: "security@example.test",
    SMTP_SECURITY_PASSWORD: "security-loopback-secret",
    EMAIL_PROGRAM_FROM: "program@example.test",
    SMTP_PROGRAM_PASSWORD: "program-loopback-secret",
  });
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  closeTransports();
  setSmtpTestOverridesForTests(undefined);
  delete (globalThis as { mailTransports?: unknown }).mailTransports;
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("sender.ts real loopback SMTP integration (unmocked nodemailer)", () => {
  it("delivers message.signup: true over real TCP through real Nodemailer and closes the peer socket", async () => {
    const srv = await withServer("ok");
    smtpEnv.env.SMTP_PORT = srv.port;
    setSmtpTestOverridesForTests({ ignoreTLS: true });

    await emailSender.send({
      category: "SECURITY",
      signup: true,
      to: "applicant@example.test",
      subject: "Signup verification code",
      text: "Your verification code is 4829.",
    });

    await srv.peerClosed;
    expect(srv.connections).toBe(1);
    expect(srv.commands).toContain("EHLO");
    expect(srv.commands).toContain("AUTH");
    expect(srv.commands).toContain("DATA");
    expect(srv.authLogins[0]).toContain("security@example.test");
    expect(srv.messages).toHaveLength(1);
    const unfolded = srv.messages[0]!.replace(/=\n/g, "");
    expect(unfolded).toContain("Subject: Signup verification code");
    expect(unfolded).toContain("Your verification code is 4829.");
    expect(unfolded).toContain("https://school.example.test/icon.png");
  });

  it("delivers consecutive pooled (signup: false) messages over real TCP and cleans up on closeTransports()", async () => {
    const srv = await withServer("ok");
    smtpEnv.env.SMTP_PORT = srv.port;
    setSmtpTestOverridesForTests({ ignoreTLS: true });

    await emailSender.send({
      category: "PROGRAM",
      to: "tutor1@example.test",
      subject: "First pooled notice",
      text: "Body one",
    });
    await emailSender.send({
      category: "PROGRAM",
      to: "tutor2@example.test",
      subject: "Second pooled notice",
      text: "Body two",
    });

    expect(srv.messages).toHaveLength(2);
    expect(srv.messages[0]).toContain("Body one");
    expect(srv.messages[1]).toContain("Body two");
    expect(srv.authLogins[0]).toContain("program@example.test");

    closeTransports();
    await srv.peerClosed;
  });

  it("verifies real TCP SMTP connectivity, sanitizes auth failures, and fails fast on ECONNREFUSED", async () => {
    const okSrv = await withServer("ok");
    smtpEnv.env.SMTP_PORT = okSrv.port;
    setSmtpTestOverridesForTests({ ignoreTLS: true });

    expect(await verifyEmailTransport("SECURITY")).toBe(true);
    await okSrv.peerClosed;
    expect(okSrv.commands).toContain("EHLO");
    expect(okSrv.commands).toContain("AUTH");
    expect(okSrv.commands).not.toContain("MAIL");
    expect(okSrv.commands).not.toContain("RCPT");
    expect(okSrv.commands).not.toContain("DATA");

    const badAuthSrv = await withServer("reject-auth");
    smtpEnv.env.SMTP_PORT = badAuthSrv.port;
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "security-loopback-secret",
    );

    // Closed ephemeral port -> ECONNREFUSED.
    const ephemeral = await startLoopbackSmtpServer("ok");
    const closedPort = ephemeral.port;
    await ephemeral.close();
    smtpEnv.env.SMTP_PORT = closedPort;
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
  });

  it("aborts stalled-greeting tarpit for both signup delivery and verifyEmailTransport within deadline", async () => {
    const srv1 = await withServer("stall-greeting");
    smtpEnv.env.SMTP_PORT = srv1.port;
    setSmtpTestOverridesForTests({
      ignoreTLS: true,
      greetingTimeoutMs: 5_000,
      socketTimeoutMs: 5_000,
      signupDeadlineMs: 250,
      verifyDeadlineMs: 250,
    });

    const t0 = performance.now();
    await expect(
      emailSender.send({
        category: "SECURITY",
        signup: true,
        to: "applicant@example.test",
        subject: "Stalled greeting",
        text: "Should abort promptly",
      }),
    ).rejects.toBeInstanceOf(EmailDeliveryError);
    expect(performance.now() - t0).toBeLessThan(1_500);
    await srv1.peerClosed;

    const srv2 = await withServer("stall-greeting");
    smtpEnv.env.SMTP_PORT = srv2.port;
    const t1 = performance.now();
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
    expect(performance.now() - t1).toBeLessThan(1_500);
    await srv2.peerClosed;
  });

  it("aborts stalled mid-DATA tarpit for signup delivery within deadline and closes the peer socket", async () => {
    const srv = await withServer("stall-mid-data");
    smtpEnv.env.SMTP_PORT = srv.port;
    setSmtpTestOverridesForTests({
      ignoreTLS: true,
      greetingTimeoutMs: 5_000,
      socketTimeoutMs: 5_000,
      signupDeadlineMs: 300,
    });

    const t0 = performance.now();
    await expect(
      emailSender.send({
        category: "SECURITY",
        signup: true,
        to: "applicant@example.test",
        subject: "Mid-data stall",
        text: "Stalls after dot terminator",
      }),
    ).rejects.toBeInstanceOf(EmailDeliveryError);
    expect(performance.now() - t0).toBeLessThan(1_500);
    await srv.peerClosed;
    expect(srv.messages).toHaveLength(1);
  });

  it("performs implicit TLS handshake over getSocket when secure: true and aborts cleanly on deadline", async () => {
    const srv = await withServer("raw-tls-probe");
    smtpEnv.env.SMTP_PORT = srv.port;
    setSmtpTestOverridesForTests({
      secure: true,
      connectionTimeoutMs: 5_000,
      greetingTimeoutMs: 5_000,
      verifyDeadlineMs: 300,
    });

    const t0 = performance.now();
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_500);
    const firstChunk = await srv.firstRawChunk;
    // TLS record header: 0x16 = Handshake, 0x03 = TLS major version 3.x (ClientHello).
    expect(firstChunk[0]).toBe(0x16);
    expect(firstChunk[1]).toBe(0x03);
    await srv.peerClosed;
  });

  it("enforces requireTLS by default on non-465 ports and rejects plaintext servers without STARTTLS", async () => {
    const srv = await withServer("ok");
    smtpEnv.env.SMTP_PORT = srv.port;
    // No ignoreTLS override: production requireTLS=true must reject plaintext-only EHLO.
    setSmtpTestOverridesForTests(undefined);

    await expect(
      emailSender.send({
        category: "SECURITY",
        signup: true,
        to: "applicant@example.test",
        subject: "Must require TLS",
        text: "Should never send in plaintext",
      }),
    ).rejects.toBeInstanceOf(EmailDeliveryError);
    expect(srv.messages).toHaveLength(0);
    expect(await verifyEmailTransport("SECURITY")).toBe(false);
  });
});
