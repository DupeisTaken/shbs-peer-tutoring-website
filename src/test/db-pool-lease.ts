import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";

const MAX_AUTH_LINE_BYTES = 256;
const AUTH_HANDSHAKE_TIMEOUT_MS = 5_000;
const SLOT_LINE_RE = /^SLOT ([1-9]\d*)$/;

export interface DbSlotLeaseServer {
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

export interface DbSlotLease {
  readonly slotId: number;
  release(): void;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Starts a loopback-only (`127.0.0.1:0`) TCP slot-lease server for `integration-db`
 * fork workers.
 *
 * Why a held TCP lease instead of `VITEST_POOL_ID`:
 * Vitest 4.1.12 has an upstream pool-ID reuse race across `groupOrder` boundaries
 * where `freeWorkerId()` from a finishing `groupOrder: 0` task can run after
 * `groupOrder: 1` starts, handing `VITEST_POOL_ID=1` to two simultaneous workers.
 * Holding an unref'd loopback TCP connection per isolated fork guarantees at most
 * one live OS process ever owns a database clone slot, and the OS kernel closes
 * the socket automatically when the fork process exits or crashes.
 */
export async function startDbSlotLeaseServer(
  slotCount: number,
): Promise<DbSlotLeaseServer> {
  if (!Number.isInteger(slotCount) || slotCount < 1 || slotCount > 16) {
    throw new Error(`Invalid DB lease slot count: ${String(slotCount)}`);
  }
  const token = randomBytes(16).toString("hex");
  const available: number[] = Array.from(
    { length: slotCount },
    (_, i) => i + 1,
  );
  const waiters: Array<{
    socket: net.Socket;
    grant: (slotId: number) => void;
  }> = [];
  const activeSockets = new Set<net.Socket>();
  let closed = false;

  const releaseSlot = (slotId: number) => {
    while (waiters.length > 0) {
      const next = waiters.shift()!;
      if (!next.socket.destroyed) {
        next.grant(slotId);
        return;
      }
    }
    if (!available.includes(slotId)) {
      available.push(slotId);
      available.sort((a, b) => a - b);
    }
  };

  const server = net.createServer((socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    socket.setNoDelay(true);

    let buffer = "";
    let authenticated = false;
    let assignedSlot: number | null = null;
    let released = false;

    const cleanupSocket = () => {
      activeSockets.delete(socket);
      clearTimeout(authTimer);
      const waiterIdx = waiters.findIndex((w) => w.socket === socket);
      if (waiterIdx !== -1) waiters.splice(waiterIdx, 1);
      if (!released && assignedSlot !== null) {
        released = true;
        const slotToFree = assignedSlot;
        assignedSlot = null;
        releaseSlot(slotToFree);
      }
    };

    const authTimer = setTimeout(() => {
      if (!authenticated) socket.destroy();
    }, AUTH_HANDSHAKE_TIMEOUT_MS);

    const grant = (slotId: number) => {
      if (socket.destroyed || closed) {
        releaseSlot(slotId);
        return;
      }
      assignedSlot = slotId;
      socket.write(`SLOT ${slotId}\n`);
    };

    socket.on("data", (chunk: Buffer) => {
      if (authenticated) return;
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_AUTH_LINE_BYTES) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const providedToken = buffer.slice(0, newline).trim();
      clearTimeout(authTimer);
      if (!constantTimeEquals(providedToken, token)) {
        socket.destroy();
        return;
      }
      authenticated = true;
      const freeSlot = available.shift();
      if (freeSlot !== undefined) {
        grant(freeSlot);
      } else {
        waiters.push({ socket, grant });
      }
    });

    socket.on("close", cleanupSocket);
    socket.on("error", cleanupSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to resolve TCP port for DB slot lease server.");
  }

  return {
    port: address.port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        waiters.length = 0;
        for (const socket of activeSockets) {
          socket.destroy();
        }
        activeSockets.clear();
        server.close(() => resolve());
      }),
  };
}

/**
 * Acquires an exclusive database clone slot from `db-pool-setup`'s loopback lease
 * server. The returned TCP connection is unref'd so it never blocks fork shutdown,
 * and stays open until the worker process exits (guaranteeing the previous worker
 * has fully terminated before another worker receives the same clone slot).
 */
export async function acquireDbSlotLease(
  port: number,
  token: string,
  timeoutMs = 30_000,
): Promise<DbSlotLease> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
    throw new Error("Invalid DB slot lease server coordinates.");
  }

  return new Promise<DbSlotLease>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for an exclusive test DB slot lease.`,
        ),
      );
    }, timeoutMs);

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    socket.once("connect", () => {
      socket.write(`${token}\n`);
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_AUTH_LINE_BYTES) {
        fail(new Error("Oversized response from test DB slot lease server."));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      const match = SLOT_LINE_RE.exec(line);
      if (!match?.[1]) {
        fail(new Error(`Unexpected DB slot lease response: ${line}`));
        return;
      }
      const slotId = Number.parseInt(match[1], 10);
      settled = true;
      clearTimeout(timer);
      // Keep the socket open for the lifetime of this fork without preventing clean exit.
      socket.unref();
      resolve({
        slotId,
        release: () => {
          if (!socket.destroyed) socket.destroy();
        },
      });
    });

    socket.once("error", (err) => {
      fail(
        new Error(`Failed to connect to test DB slot lease server: ${err.message}`),
      );
    });

    socket.once("close", () => {
      if (!settled) {
        fail(
          new Error(
            "Test DB slot lease server closed connection before granting a slot.",
          ),
        );
      }
    });
  });
}
