/**
 * Transactional email delivery via Aliyun Direct Mail (邮件推送) over SMTP.
 *
 * Explicit SECURITY/PROGRAM categories select independently credentialed sender accounts.
 * Each falls back to the complete legacy EMAIL_FROM + SMTP_PASSWORD account during rollout.
 * Unconfigured mail is visible in development logs and rejected in production.
 *
 * Aliyun setup: verify a sender domain, create a sender address (发信地址) with an SMTP password,
 * then point the SMTP_* / EMAIL_FROM env vars at it. See docs/guides/deployment.md ("Email — Aliyun
 * Direct Mail"). Node runtime only.
 */
import nodemailer from "nodemailer";
import { connect, type Socket } from "node:net";

import { env } from "~/env";
import { APP_TITLE } from "~/server/branding";
import { renderEmail, type EmailPresentation } from "./template";
import { deferUntilCommit } from "~/server/db-scope";
import { safeErrorMeta } from "~/server/transactions";
import { recordSmtpSend } from "~/server/observability/metrics";
import { emailOrigin } from "./urls";

export type EmailCategory = "SECURITY" | "PROGRAM";

/** Typed SMTP/transport failure so tRPC callers can localize without matching English text. */
export class EmailDeliveryError extends Error {
  constructor(message = "Email delivery failed. Please try again later.") {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

export interface EmailMessage {
  /** Explicit purpose, independent of subject and signup transport deadline. */
  category: EmailCategory;
  /** Public signup uses a separate bounded transport, leaving recovery mail independent. */
  signup?: boolean;
  /** Stable identifier for durable notification retries. */
  messageId?: string;
  to: string;
  subject: string;
  /** Plain-text body (required). */
  text: string;
  /** Optional HTML body. */
  html?: string;
  /** Shared visual hierarchy without changing the required plain-text content. */
  presentation?: EmailPresentation;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

interface SenderAccount {
  key: EmailCategory | "LEGACY";
  address: string;
  user: string;
  password: string;
}

/** Fall back as a complete account; never borrow another sender's SMTP password. */
function senderAccount(category: EmailCategory): SenderAccount | undefined {
  const address =
    category === "SECURITY" ? env.EMAIL_SECURITY_FROM : env.EMAIL_PROGRAM_FROM;
  const password =
    category === "SECURITY"
      ? env.SMTP_SECURITY_PASSWORD
      : env.SMTP_PROGRAM_PASSWORD;
  const user =
    category === "SECURITY" ? env.SMTP_SECURITY_USER : env.SMTP_PROGRAM_USER;
  if (address && password)
    return { key: category, address, user: user ?? address, password };
  if (env.EMAIL_FROM && env.SMTP_PASSWORD) {
    return {
      key: "LEGACY",
      address: env.EMAIL_FROM,
      user: env.SMTP_USER ?? env.EMAIL_FROM,
      password: env.SMTP_PASSWORD,
    };
  }
  return undefined;
}

export function isEmailConfigured(category: EmailCategory): boolean {
  return Boolean(senderAccount(category));
}

/** Local logs count as intentional delivery; production needs this category's complete account. */
export function isEmailDeliveryAvailable(category: EmailCategory): boolean {
  return env.NODE_ENV !== "production" || isEmailConfigured(category);
}

type SmtpGetSocketOptions = {
  host?: string;
  port?: number | string;
  secure?: boolean;
  connectionTimeout?: number;
  localAddress?: string;
};

type SmtpGetSocketResult = {
  connection: Socket;
  secured: boolean;
};

type SmtpGetSocket = (
  options: SmtpGetSocketOptions,
  callback: (err: Error | null, socketOptions?: SmtpGetSocketResult) => void,
) => void;

export interface BoundedSocketController {
  readonly getSocket: SmtpGetSocket;
  readonly aborted: boolean;
  readonly activeSocketCount: number;
  abort(reason?: string): void;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

function createAbortError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "EABORT" });
}

function createConnectTimeoutError(): Error & {
  code: string;
  command: string;
} {
  return Object.assign(new Error("Connection timeout"), {
    code: "ETIMEDOUT",
    command: "CONN",
  });
}

function destroySocketSafely(socket: Socket): void {
  if (socket.destroyed) return;
  if (socket.listenerCount("error") === 0) {
    socket.on("error", () => undefined);
  }
  socket.destroy();
}

/**
 * Tracks live TCP sockets dialed for a bounded SMTP operation via Nodemailer's
 * `getSocket` hook so overall deadlines abort active plain, STARTTLS, or
 * implicit-TLS connections without passing an unconnected `options.socket`.
 */
export function createBoundedSocketController(): BoundedSocketController {
  let aborted = false;
  let abortReason = "SMTP operation aborted";
  const sockets = new Set<Socket>();
  const pendingCancels = new Set<(reason: string) => void>();

  const getSocket: SmtpGetSocket = (opts, callback) => {
    if (aborted) {
      callback(createAbortError(abortReason));
      return;
    }

    const host = opts.host ?? "localhost";
    const parsedPort =
      typeof opts.port === "number"
        ? opts.port
        : typeof opts.port === "string" && opts.port.trim() !== ""
          ? Number(opts.port)
          : Number.NaN;
    const port =
      Number.isInteger(parsedPort) && parsedPort > 0
        ? parsedPort
        : opts.secure
          ? 465
          : 587;
    const connectTimeoutMs =
      opts.connectionTimeout ?? DEFAULT_CONNECT_TIMEOUT_MS;

    let socket: Socket;
    try {
      socket = connect({
        host,
        port,
        localAddress: opts.localAddress,
        autoSelectFamily: true,
      });
    } catch (err) {
      callback(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });

    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanupDialListeners = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      pendingCancels.delete(cancelDial);
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onDialClose);
    };

    const settle = (err: Error | null, result?: SmtpGetSocketResult) => {
      if (settled) return;
      settled = true;
      cleanupDialListeners();
      if (err) {
        socket.on("error", () => undefined);
        destroySocketSafely(socket);
        sockets.delete(socket);
        callback(err);
        return;
      }
      callback(null, result);
    };

    const cancelDial = (reason: string) => {
      settle(createAbortError(reason));
    };

    const onConnect = () => {
      if (aborted) {
        settle(createAbortError(abortReason));
        return;
      }
      // Keep socket tracked until closed so deadline aborts tear down active
      // plain, STARTTLS, or implicit-TLS sessions handed off to SMTPConnection.
      settle(null, { connection: socket, secured: false });
    };

    const onError = (err: Error) => {
      settle(err);
    };

    const onDialClose = () => {
      settle(
        Object.assign(new Error("Socket closed before connect"), {
          code: "ESOCKET",
          command: "CONN",
        }),
      );
    };

    pendingCancels.add(cancelDial);
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onDialClose);

    if (connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)) {
      connectTimer = setTimeout(() => {
        settle(createConnectTimeoutError());
      }, connectTimeoutMs);
      connectTimer.unref?.();
    }
  };

  return {
    getSocket,
    get aborted() {
      return aborted;
    },
    get activeSocketCount() {
      return sockets.size;
    },
    abort(reason = "SMTP operation aborted") {
      if (!aborted) {
        aborted = true;
        abortReason = reason;
      }
      try {
        for (const cancel of Array.from(pendingCancels)) {
          cancel(abortReason);
        }
      } finally {
        pendingCancels.clear();
        for (const socket of Array.from(sockets)) {
          destroySocketSafely(socket);
          sockets.delete(socket);
        }
      }
    },
  };
}

export interface SmtpTestOverrides {
  ignoreTLS?: boolean;
  secure?: boolean;
  connectionTimeoutMs?: number;
  greetingTimeoutMs?: number;
  socketTimeoutMs?: number;
  dnsTimeoutMs?: number;
  signupDeadlineMs?: number;
  pooledDeadlineMs?: number;
  verifyDeadlineMs?: number;
}

let smtpTestOverrides: SmtpTestOverrides | undefined;

/** Vitest-only hook for loopback TCP integration tests; ignored outside Vitest. */
export function setSmtpTestOverridesForTests(
  overrides: SmtpTestOverrides | undefined,
): void {
  if (!process.env.VITEST) {
    throw new Error(
      "setSmtpTestOverridesForTests is only available under Vitest",
    );
  }
  smtpTestOverrides = overrides;
}

// Separate pools prevent authentication reuse across identities. Legacy categories share one.
const globalForEmail = globalThis as unknown as {
  mailTransports?: Map<
    SenderAccount["key"],
    ReturnType<typeof createTransport>
  >;
};

function createTransport(
  account: SenderAccount,
  pool: boolean,
  getSocket?: SmtpGetSocket,
) {
  const overrides = process.env.VITEST ? smtpTestOverrides : undefined;
  const secure = overrides?.secure ?? env.SMTP_PORT === 465;
  const ignoreTLS = overrides?.ignoreTLS ?? false;
  const options = {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    // Aliyun: 465 = implicit TLS (SSL), 587/25/80 = STARTTLS. The login user is the sender address.
    secure,
    // On a STARTTLS port, refuse to fall back to plaintext if the upgrade isn't offered.
    requireTLS: ignoreTLS ? false : !secure,
    ...(ignoreTLS ? { ignoreTLS: true } : {}),
    ...(getSocket ? { getSocket } : {}),
    auth: {
      user: account.user,
      pass: account.password,
    },
    // Long-lived Node server: pool connections instead of dialing Aliyun per message.
    maxConnections: 3,
    maxMessages: 50,
    // Never let a stuck SMTP dialog or DNS lookup hang the request or worker.
    connectionTimeout: overrides?.connectionTimeoutMs ?? 10_000,
    greetingTimeout: overrides?.greetingTimeoutMs ?? 10_000,
    socketTimeout: overrides?.socketTimeoutMs ?? 20_000,
    dnsTimeout: overrides?.dnsTimeoutMs ?? 10_000,
  };
  return pool
    ? nodemailer.createTransport({ ...options, pool: true })
    : nodemailer.createTransport(options);
}

/** Close all pooled SMTP transports during graceful process shutdown. */
export function closeTransports(): void {
  const transports = globalForEmail.mailTransports;
  if (!transports) return;
  for (const transport of transports.values()) {
    try {
      transport.close();
    } catch {
      /* Ignore close errors on shutdown. */
    }
  }
  transports.clear();
}

function transporter(account: SenderAccount) {
  const transports = (globalForEmail.mailTransports ??= new Map<
    SenderAccount["key"],
    ReturnType<typeof createTransport>
  >());
  let transport = transports.get(account.key);
  if (!transport) {
    transport = createTransport(account, true);
    transports.set(account.key, transport);
  }
  return transport;
}

async function sendSmtp(message: EmailMessage, account: SenderAccount) {
  const overrides = process.env.VITEST ? smtpTestOverrides : undefined;
  // Track the real dialed socket via getSocket: SMTPTransport.close() alone does not abort active delivery.
  const socketController = message.signup
    ? createBoundedSocketController()
    : undefined;
  let transport: ReturnType<typeof createTransport> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = performance.now();
  try {
    transport = message.signup
      ? createTransport(account, false, socketController?.getSocket)
      : transporter(account);
    const delivery = transport.sendMail({
      from: {
        name: env.EMAIL_FROM_NAME ?? APP_TITLE,
        address: account.address,
      },
      messageId: message.messageId,
      to: message.to,
      subject: message.subject,
      text: message.text,
      // Keep the shared template independent of the selected SMTP identity.
      html:
        message.html ??
        renderEmail({
          brand: APP_TITLE,
          ...message,
          // Use the canonical public site asset, never a request host or recipient URL.
          iconUrl: `${emailOrigin()}/icon.png`,
        }),
    });
    void delivery.catch(() => undefined);
    const timeoutMs = message.signup
      ? (overrides?.signupDeadlineMs ?? 30_000)
      : (overrides?.pooledDeadlineMs ?? 35_000);
    const result = await Promise.race([
      delivery,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          socketController?.abort("Signup SMTP deadline");
          if (message.signup) transport?.close();
          reject(
            new Error(
              message.signup ? "Signup SMTP deadline" : "SMTP delivery deadline",
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    // Single-recipient mail must be accepted before a flow reports success.
    if (result.rejected?.length || !result.accepted?.length) {
      throw new Error("SMTP recipient rejected");
    }
    recordSmtpSend(
      message.category,
      "delivered",
      (performance.now() - startedAt) / 1000,
    );
    console.info(`[email] ${message.category} delivered`);
  } catch (error) {
    recordSmtpSend(
      message.category,
      "failed",
      (performance.now() - startedAt) / 1000,
    );
    // SMTP exceptions may include credentials or content; log only safe error codes.
    console.error(
      `[email] ${message.category} delivery failed`,
      safeErrorMeta(error),
    );
    throw new EmailDeliveryError();
  } finally {
    clearTimeout(timer);
    if (message.signup) {
      socketController?.abort();
      transport?.close();
    }
  }
}

/**
 * Diagnostic: check SMTP connectivity and authentication without sending a message. This cannot
 * establish sender/recipient acceptance or inbox delivery. Returns false (and logs) when email
 * is unconfigured or the bounded check fails; provider details never leave this boundary.
 */
export async function verifyEmailTransport(
  category: EmailCategory,
): Promise<boolean> {
  const account = senderAccount(category);
  if (!account) return false;
  const overrides = process.env.VITEST ? smtpTestOverrides : undefined;
  // Diagnostics own a separate socket controller: cancelling them must never interrupt delivery pools.
  const socketController = createBoundedSocketController();
  let transport: ReturnType<typeof createTransport> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    transport = createTransport(account, false, socketController.getSocket);
    const verification = transport.verify();
    void verification.catch(() => undefined);
    await Promise.race([
      verification,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          socketController.abort("SMTP diagnostic deadline");
          reject(new Error("SMTP diagnostic deadline"));
        }, overrides?.verifyDeadlineMs ?? 15_000);
        timer.unref?.();
      }),
    ]);
    return true;
  } catch (error) {
    console.error(
      `[email] ${category} transport verify failed`,
      safeErrorMeta(error),
    );
    return false;
  } finally {
    clearTimeout(timer);
    socketController.abort();
    transport?.close();
  }
}

/** Resolve per message so availability checks and delivery use identical category routing. */
export const emailSender: EmailSender = {
  async send(message) {
    // Audited mutations commit their durable evidence before an external recipient is
    // contacted. Outside that scope callers retain synchronous delivery/failure semantics.
    if (deferUntilCommit(() => emailSender.send(message))) return;
    const account = senderAccount(message.category);
    if (account) return sendSmtp(message, account);
    if (env.NODE_ENV === "production") {
      recordSmtpSend(message.category, "unavailable");
      console.warn(`[email] ${message.category} delivery unavailable`);
      throw new Error(
        "Email delivery is unavailable. Contact the program team.",
      );
    }
    console.info(
      `[email] (not configured) category=${message.category} to=${message.to} subject="${message.subject}"\n${message.text}`,
    );
  },
};
