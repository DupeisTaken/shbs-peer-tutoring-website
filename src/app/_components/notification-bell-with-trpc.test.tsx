// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { sessionIdentity } from "~/lib/session-identity";
import { TRPCReactProvider, useTRPCProviderIdentity } from "~/trpc/react";
import { NotificationBellWithTRPC } from "./notification-bell-with-trpc";
import { OptionalChunkBoundary } from "./optional-chunk-boundary";

const bellProbe = vi.hoisted(() => ({
  mounted: vi.fn(),
  clients: [] as QueryClient[],
  identities: [] as Array<string | null>,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/about",
}));

vi.mock("./approval-notice", () => ({
  ApprovalNotice: () => null,
}));

vi.mock("./notification-bell", () => ({
  NotificationBell: ({ settingsHref }: { settingsHref?: string }) => {
    const client = useQueryClient();
    const providerIdentity = useTRPCProviderIdentity();
    bellProbe.mounted(settingsHref);
    bellProbe.clients.push(client);
    bellProbe.identities.push(providerIdentity);
    return (
      <button type="button" data-testid="notification-bell">
        Bell ({settingsHref ?? "default"})
      </button>
    );
  },
}));

describe("NotificationBellWithTRPC real identity parity & chunk error isolation (#1215)", () => {
  const realIdentity = sessionIdentity({
    user: { id: "user-42" },
    role: "TUTOR",
    tutorId: "tutor-9",
    sessionVersion: 3,
    historyAccessRevision: 1,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    bellProbe.clients = [];
    bellProbe.identities = [];
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("matches /api/session-identity without reload-looping when mounted with a real session identity", async () => {
    const reload = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload },
    });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ etag: '"abc123"' }),
      json: async () => ({ identity: realIdentity }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <NotificationBellWithTRPC identity={realIdentity} />
      </NextIntlClientProvider>,
    );

    expect(screen.getByTestId("notification-bell")).toBeTruthy();
    expect(bellProbe.identities).toContain(realIdentity);

    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(reload).not.toHaveBeenCalled();
    expect(document.querySelector("[data-identity-checking]")).toBeNull();
  });

  it("fails closed instead of mounting a placeholder 'signed-in' TRPCReactProvider when unenclosed and missing identity", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <NotificationBellWithTRPC />
      </NextIntlClientProvider>,
    );

    expect(screen.queryByTestId("notification-bell")).toBeNull();
    expect(bellProbe.mounted).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reuses the enclosing TRPCReactProvider QueryClient without mounting a second identity verifier", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ identity: realIdentity }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    let enclosingClient: QueryClient | null = null;
    function EnclosingProbe() {
      enclosingClient = useQueryClient();
      return null;
    }

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TRPCReactProvider identity={realIdentity}>
          <EnclosingProbe />
          <NotificationBellWithTRPC />
        </TRPCReactProvider>
      </NextIntlClientProvider>,
    );

    expect(screen.getByTestId("notification-bell")).toBeTruthy();
    expect(enclosingClient).not.toBeNull();
    expect(bellProbe.clients.at(-1)).toBe(enclosingClient);
    expect(bellProbe.identities.at(-1)).toBe(realIdentity);

    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("isolates transient dynamic chunk load failures inside OptionalChunkBoundary without crashing siblings", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    function BrokenChunk(): never {
      const err = new Error("Loading chunk failed");
      err.name = "ChunkLoadError";
      throw err;
    }

    render(
      <div>
        <main>Page remains usable</main>
        <OptionalChunkBoundary>
          <BrokenChunk />
        </OptionalChunkBoundary>
      </div>,
    );

    expect(screen.getByText("Page remains usable")).toBeTruthy();
    consoleError.mockRestore();
  });
});
