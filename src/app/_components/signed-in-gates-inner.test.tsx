// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { sessionIdentity } from "~/lib/session-identity";
import { TRPCReactProvider } from "~/trpc/react";
import { ApprovalNotice } from "./approval-notice";
import { SignedInGatesInner } from "./signed-in-gates-inner";

const gateProbe = vi.hoisted(() => ({
  gateClient: null as QueryClient | null,
  policyMounted: vi.fn(),
  profileMounted: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/approvals",
}));

vi.mock("next/dynamic", () => ({
  default: () =>
    function DynamicApprovalNoticeProxy() {
      return <ApprovalNotice />;
    },
}));

vi.mock("./student-policy-gate", () => ({
  StudentPolicyGate: () => {
    gateProbe.gateClient = useQueryClient();
    gateProbe.policyMounted();
    return (
      <button
        type="button"
        onClick={() => {
          void gateProbe.gateClient?.invalidateQueries({
            queryKey: ["workspace-account"],
          });
        }}
      >
        Complete gate
      </button>
    );
  },
}));

vi.mock("./profile-completion-gate", () => ({
  ProfileCompletionGate: () => {
    gateProbe.profileMounted();
    return null;
  },
}));

describe("Unified single TRPCReactProvider across SignedInGates and workspace layout (#1215)", () => {
  const realIdentity = sessionIdentity({
    user: { id: "coord-1" },
    role: "COORDINATOR",
    tutorId: null,
    sessionVersion: 2,
    historyAccessRevision: 0,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    gateProbe.gateClient = null;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shares one QueryClient, one ApprovalNotice, and one /api/session-identity verifier across SignedInGatesInner and a nested workspace TRPCReactProvider", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ identity: realIdentity }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    let workspaceClient: QueryClient | null = null;
    let loadCount = 0;
    function WorkspaceContent() {
      workspaceClient = useQueryClient();
      const accountQuery = useQuery({
        queryKey: ["workspace-account"],
        queryFn: async () => {
          loadCount += 1;
          return `snapshot-${loadCount}`;
        },
        staleTime: Infinity,
      });
      return <p data-testid="workspace-data">{accountQuery.data ?? "loading"}</p>;
    }

    // Mirrors RootLayout wrapping SignedInGates + {children} (where workspace layout
    // also renders <TRPCReactProvider identity={realIdentity}>).
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TRPCReactProvider identity={realIdentity}>
          <SignedInGatesInner identity={realIdentity} />
          <TRPCReactProvider identity={realIdentity}>
            <WorkspaceContent />
          </TRPCReactProvider>
        </TRPCReactProvider>
      </NextIntlClientProvider>,
    );

    await screen.findByText("snapshot-1");
    expect(gateProbe.gateClient).not.toBeNull();
    expect(workspaceClient).toBe(gateProbe.gateClient);

    // Gate completion invalidating on its QueryClient refreshes the active workspace cache.
    fireEvent.click(screen.getByRole("button", { name: "Complete gate" }));
    await screen.findByText("snapshot-2");

    // Coordinator approval-queued toast renders exactly once (not duplicated).
    act(() => {
      window.dispatchEvent(
        new CustomEvent("approval-queued", { detail: "req-99" }),
      );
    });
    expect(screen.getAllByText(en.approvals.queued)).toHaveLength(1);

    // Window focus triggers exactly one /api/session-identity check (not 2x).
    await act(async () => {
      fireEvent(window, new Event("focus"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("fails closed when rendered outside TRPCReactProvider without an explicit identity", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <SignedInGatesInner />
      </NextIntlClientProvider>,
    );
    expect(gateProbe.policyMounted).not.toHaveBeenCalled();
    expect(gateProbe.profileMounted).not.toHaveBeenCalled();
  });
});
