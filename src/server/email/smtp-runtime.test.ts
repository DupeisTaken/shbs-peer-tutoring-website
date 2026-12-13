import { createServer, type Socket } from "node:net";
import nodemailer from "nodemailer";
import { expect, it } from "vitest";
import { createBoundedSocketController } from "./sender";

it.each([
  ["Recipient <recipient@example.test>", ["recipient@example.test"]],
  [
    "Recipient (outer(inner) <intruder@example.test>) <recipient@example.test>",
    ["recipient@example.test"],
  ],
  [
    'Team: "Visible; label" <recipient@example.test>;',
    ["recipient@example.test"],
  ],
])("preserves the intended envelope recipient for %s", async (to, expected) => {
  // Use the public runtime boundary with in-memory output: no SMTP connection or
  // external delivery. Comments/display names must not become extra recipients.
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
  });
  try {
    const result = await transport.sendMail({
      from: "sender@example.test",
      to,
      subject: "Parser regression",
      text: "Synthetic only",
    });
    expect(result.envelope.to).toEqual(expected);
  } finally {
    transport.close();
  }
});

it("delivers through a caller-owned socket with the installed SMTP runtime", async () => {
  // Loopback-only SMTP fixture: exercise the real dependency, without credentials,
  // external delivery or TLS exceptions in application configuration.
  let received = "";
  const peers = new Set<Socket>();
  const server = createServer((peer) => {
    peers.add(peer);
    peer.on("close", () => peers.delete(peer));
    peer.write("220 localhost test SMTP\r\n");
    let buffer = "";
    let data = false;
    peer.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data && line === ".") {
          data = false;
          peer.write("250 queued locally\r\n");
        } else if (data) received += line + "\n";
        else if (line.startsWith("EHLO")) peer.write("250 localhost\r\n");
        else if (line === "DATA") {
          data = true;
          peer.write("354 send message\r\n");
        } else if (line === "QUIT") peer.end("221 bye\r\n");
        else peer.write("250 OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected TCP server");
  const controller = createBoundedSocketController();
  const transport = nodemailer.createTransport({
    host: "127.0.0.1",
    port: address.port,
    getSocket: controller.getSocket,
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 1000,
    greetingTimeout: 1000,
    socketTimeout: 1000,
  });
  try {
    const result = await transport.sendMail({
      from: "sender@example.test",
      to: "recipient@example.test",
      subject: "Runtime check",
      text: "Local fixture only",
    });
    expect(result.accepted).toEqual(["recipient@example.test"]);
    expect(received).toContain("Local fixture only");
  } finally {
    controller.abort();
    transport.close();
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([false, true])(
  "verifies through getSocket without sending and releases it (stalled greeting=%s)",
  async (stallGreeting) => {
    // Exercise the installed dependency's verify path, not just mocks of its interface.
    // TLS is disabled only for this synthetic loopback transport, never application mail.
    const commands: string[] = [];
    const peers = new Set<Socket>();
    let resolveAccepted: (() => void) | undefined;
    const serverAccepted = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    let resolvePeerClosed: (() => void) | undefined;
    const peerClosed = new Promise<void>((resolve) => {
      resolvePeerClosed = resolve;
    });
    const server = createServer((peer) => {
      peers.add(peer);
      peer.on("close", () => {
        peers.delete(peer);
        resolvePeerClosed?.();
      });
      resolveAccepted?.();
      if (stallGreeting) return;
      peer.write("220 localhost synthetic SMTP\r\n");
      let buffer = "";
      peer.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let end: number;
        while ((end = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          commands.push(line.split(" ")[0]!);
          if (line.startsWith("EHLO")) {
            peer.write("250-localhost\r\n250 AUTH PLAIN\r\n");
          } else if (line.startsWith("AUTH")) {
            peer.write("235 Authentication successful\r\n");
          } else if (line === "QUIT") {
            peer.end("221 bye\r\n");
          } else {
            peer.write("500 Unexpected command\r\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");
    const controller = createBoundedSocketController();
    const transport = nodemailer.createTransport({
      host: "127.0.0.1",
      port: address.port,
      getSocket: controller.getSocket,
      secure: false,
      ignoreTLS: true,
      auth: { user: "synthetic", pass: "fixture-only" },
      connectionTimeout: 1000,
      greetingTimeout: 1000,
      socketTimeout: 1000,
    });
    try {
      if (stallGreeting) {
        // Cancellation uses the same bounded socket controller as the application's overall deadline.
        // Wait for server accept so this proves a live stalled conversation is terminated.
        const verification = transport.verify();
        void verification.catch(() => undefined);
        await serverAccepted;
        controller.abort("Stalled greeting");
        await expect(verification).rejects.toThrow();
        await peerClosed;
        expect(controller.aborted).toBe(true);
        expect(controller.activeSocketCount).toBe(0);
        expect(commands).toEqual([]);
      } else {
        await expect(transport.verify()).resolves.toBe(true);
        expect(commands).toContain("EHLO");
        expect(commands).toContain("AUTH");
      }
      expect(commands).not.toContain("MAIL");
      expect(commands).not.toContain("RCPT");
      expect(commands).not.toContain("DATA");
    } finally {
      controller.abort();
      transport.close();
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    expect(controller.aborted).toBe(true);
    expect(controller.activeSocketCount).toBe(0);
    expect(server.listening).toBe(false);
  },
);
