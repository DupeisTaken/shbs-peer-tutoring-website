// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  isInaccessible,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { compile } from "tailwindcss";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { SessionViewProvider } from "./session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";
import CrewPage from "../(admin)/admin/crew/page";
import { ReadOnlyProvider } from "./read-only";
import {
  HIGH_RISK_REVIEW_DELAY_MS,
  INTERVENTION_REVIEW_DELAY_MS,
} from "~/lib/confirmation-timing";

const state = vi.hoisted(() => ({
  status: "ACTIVE",
  patrols: 2,
  hours: 1,
  requestKind: "OPT_OUT",
  empty: [],
  issuedCodes: [] as {
    id: string;
    name: string;
    code: string | null;
    expiresAt: Date;
  }[],
  commit: vi.fn(),
  refresh: vi.fn<(name: string) => Promise<void>>(),
  error: null as Error | null,
  readError: null as null | { scope: string; code?: string },
  coldRead: "",
  canonicalName: undefined as string | null | undefined,
  username: null as string | null,
  refetch: vi.fn(),
}));
vi.mock("@trpc/react-query", () => ({
  getQueryKey: (procedure: { name: string }) => [procedure.name],
}));
vi.mock("./patrol-corrections", () => ({ PatrolCorrections: () => null }));
vi.mock("./email-details", () => ({ EmailDetails: () => null }));
vi.mock("~/trpc/react", () => ({
  api: {
    account: {
      me: {
        useQuery: () => ({
          data: { id: "head-1", role: "HEAD" },
          isSuccess: true,
          isFetching: false,
          error: null,
        }),
      },
    },
    useUtils: () => ({
      admin: new Proxy(
        {},
        {
          get: (_target, name) => ({
            invalidate: () => state.refresh(String(name)),
          }),
        },
      ),
    }),
    admin: new Proxy(
      {},
      {
        get: (_target, name) => ({
          name: String(name),
          useQuery: () => ({
            error:
              state.readError?.scope === name
                ? {
                    message: "Synthetic read failure",
                    data: { code: state.readError.code },
                  }
                : null,
            isSuccess:
              state.readError?.scope !== name && state.coldRead !== name,
            isFetching: false,
            refetch: state.refetch,
            data:
              state.coldRead === name
                ? undefined
                : name === "crewRoster"
                  ? [
                      {
                        id: "member-1",
                        name: "Synthetic crew member",
                        canonicalName: state.canonicalName,
                        username: state.username,
                        status: state.status,
                        crewOnly: true,
                        tutor: null,
                        patrols: state.patrols,
                        hours: state.hours,
                      },
                    ]
                  : name === "crewApplications"
                    ? [
                        {
                          id: "app-1",
                          name: "Synthetic applicant",
                          email: "applicant@example.test",
                          message:
                            "Original application.\n\n" +
                            "Full application evidence. ".repeat(30),
                        },
                      ]
                    : name === "crewRequests"
                      ? [
                          {
                            id: "request-1",
                            member: "Synthetic requester",
                            kind: state.requestKind,
                            approvable: true,
                            reason:
                              "Original request.\n\n" +
                              "Full request evidence. ".repeat(30),
                          },
                        ]
                      : name === "crewIssuedCodes"
                        ? state.issuedCodes
                        : state.empty,
          }),
          useMutation: (options?: {
            onSuccess?: (data: unknown, input: unknown) => unknown;
          }) => ({
            mutate: vi.fn(),
            isPending: false,
            mutateAsync: async (input: unknown) => {
              state.commit(String(name), input);
              if (state.error) throw state.error;
              await options?.onSuccess?.({ code: "synthetic-code" }, input);
              return {};
            },
          }),
        }),
      },
    ),
  },
}));
let queryClient: QueryClient;
let clockNow = 0;

function finishReviewDelay(ms: number) {
  clockNow += ms;
  fireEvent.focus(window);
}

beforeEach(() => {
  clockNow = 0;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  state.status = "ACTIVE";
  state.issuedCodes = [];
  state.patrols = 2;
  state.hours = 1;
  state.requestKind = "OPT_OUT";
  sessionStorage.clear();
  state.error = null;
  state.readError = null;
  state.coldRead = "";
  state.canonicalName = undefined;
  state.username = null;
  vi.resetAllMocks();
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  state.refresh.mockResolvedValue(undefined);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it.each(["crew.handle", null])(
  "uses only current projected identity for a nameless crew summary (%s)",
  (username) => {
    state.canonicalName = "  ";
    state.username = username;
    show(true);
    fireEvent.click(
      screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
    );
    const label = username ?? en.participantNames.unnamed;
    expect(screen.getByRole("cell", { name: label })).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: `View details: ${label}` }),
    );
    expect(screen.getByRole("dialog", { name: label })).toBeTruthy();
    expect(state.commit).not.toHaveBeenCalled();
    expect(state.canonicalName).toBe("  ");
  },
);
// Mirror the verified management layout so remounts exercise real session state.
const show = (readOnly = false, locale = "en") =>
  render(<CrewPage />, {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale={locale}
          messages={locale === "zh" ? zh : en}
          timeZone="UTC"
        >
          <SessionViewProvider identity="head" pathname="/admin/crew" verified>
            <ReadOnlyProvider value={readOnly}>{children}</ReadOnlyProvider>
          </SessionViewProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>
    ),
  });

it.each(["en", "zh"])(
  "contains the accessible issued-code label locally in %s",
  async (locale) => {
    const messages = locale === "zh" ? zh : en;
    // This inert fixture has no persisted invitation or redemption authority.
    const code = "SYNTHETIC-NOT-A-CODE";
    state.issuedCodes = [
      {
        id: "synthetic-issued-code",
        name: "Synthetic accepted applicant",
        code,
        expiresAt: new Date("2030-01-01T00:00:00Z"),
      },
      {
        id: "synthetic-masked-code",
        name: "Synthetic masked applicant",
        code: null,
        expiresAt: new Date("2030-01-01T00:00:00Z"),
      },
    ];
    const { container } = show(false, locale);
    expect(
      screen.getByRole("heading", { name: messages.admin.crew.issuedHeading }),
    ).toBeTruthy();
    expect(screen.getByText("Synthetic masked applicant")).toBeTruthy();
    const surfaces = container.querySelectorAll<HTMLElement>(
      '[data-code-purpose="invitation"]',
    );
    expect(surfaces).toHaveLength(1);
    const surface = surfaces[0]!;
    const label = within(surface).getByText(
      messages.admin.crew.codeIssued.replace("{code}", code),
    );
    const visible = within(surface).getByText(code, { exact: true });
    expect(label.parentElement).toBe(surface);
    expect(visible.getAttribute("aria-hidden")).toBe("true");

    // Exercise the real owner and installed utilities; JSDOM does not prove
    // document scroll geometry. Native short-window checks establish that.
    const compiler = await compile("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    stylesheet.textContent = compiler.build([
      ...surface.classList,
      ...label.classList,
    ]);
    document.head.append(stylesheet);
    try {
      expect(getComputedStyle(surface).position).toBe("relative");
      const style = getComputedStyle(label);
      expect(style.position).toBe("absolute");
      expect(style.width).toBe("1px");
      expect(style.height).toBe("1px");
      expect(style.overflow).toBe("hidden");
      expect(style.clipPath).toBe("inset(50%)");
      let owner = label.parentElement;
      while (
        owner &&
        !/^(relative|absolute|fixed|sticky)$/.test(
          getComputedStyle(owner).position,
        )
      )
        owner = owner.parentElement;
      expect(owner).toBe(surface);
      expect(isInaccessible(label)).toBe(false);
      expect(isInaccessible(visible)).toBe(true);
      expect(getComputedStyle(visible).display).not.toBe("none");
      expect(getComputedStyle(visible).visibility).not.toBe("hidden");
    } finally {
      stylesheet.remove();
    }
    expect(state.commit).not.toHaveBeenCalled();
  },
);
it.each(["en", "zh"])(
  "shows known zero crew totals in the %s roster",
  (locale) => {
    state.patrols = 0;
    state.hours = 0;
    show(true, locale);
    fireEvent.click(
      screen.getByRole("tab", {
        name: (locale === "zh" ? zh : en).admin.crew.panels.roster,
      }),
    );
    const row = screen.getByText("Synthetic crew member").closest("tr")!;
    expect(within(row).getByRole("cell", { name: "0" })).toBeTruthy();
    expect(within(row).getByRole("cell", { name: "0.0 h" })).toBeTruthy();
  },
);
const cases = [
  [
    en.admin.crew.softRemove,
    "setCrewStatus",
    { userId: "member-1", status: "INACTIVE" },
    "Synthetic crew member",
  ],
  [
    en.admin.crew.delete,
    "deleteCrewMember",
    { userId: "member-1", reason: "Crew-only login retired" },
    "Synthetic crew member",
  ],
  [
    en.admin.crew.accept,
    "decideCrewApplication",
    { applicationId: "app-1", action: "ACCEPT" },
    "Synthetic applicant",
  ],
  [
    en.admin.crew.reject,
    "decideCrewApplication",
    { applicationId: "app-1", action: "REJECT" },
    "Synthetic applicant",
  ],
  [
    en.admin.crew.approve,
    "decideCrewRequest",
    { requestId: "request-1", action: "APPROVE" },
    "Synthetic requester",
  ],
  [
    en.admin.crew.deny,
    "decideCrewRequest",
    { requestId: "request-1", action: "DENY" },
    "Synthetic requester",
  ],
] as const;

it("keeps full application/request evidence readable before a decision, including for read-only viewers", () => {
  show(true);
  for (const [kind, name, text] of [
    ["Application", "Synthetic applicant", "Full application evidence."],
    ["Request", "Synthetic requester", "Full request evidence."],
  ] as const) {
    fireEvent.click(
      screen.getByRole("button", {
        name: `View details: Original ${kind} · ${name}`,
      }),
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent?.split(text)).toHaveLength(31);
    expect(
      within(dialog).getByRole("button", { name: "Close" }).parentElement
        ?.className,
    ).toContain("sticky");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  }
  expect(state.commit).not.toHaveBeenCalled();
});

it("places complete original evidence inside the existing consequential review", () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: en.admin.crew.accept }));
  expect(
    screen.getByRole("dialog").textContent?.split("Full application evidence."),
  ).toHaveLength(31);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: en.admin.crew.approve }));
  expect(
    screen.getByRole("dialog").textContent?.split("Full request evidence."),
  ).toHaveLength(31);
  expect(state.commit).not.toHaveBeenCalled();
});

it("distinguishes one failed initial queue from loaded empty and keeps sibling queues usable", () => {
  state.coldRead = "crewApplications";
  state.readError = { scope: "crewApplications" };
  show();
  expect(screen.queryByText(en.admin.crew.applicationsEmpty)).toBeNull();
  expect(screen.getByText("Synthetic requester")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: `Retry ${en.admin.crew.applicationsHeading}`,
    }),
  );
  expect(state.refetch).toHaveBeenCalledOnce();
  expect(state.commit).not.toHaveBeenCalled();
});

it("revokes only the affected review and keeps denied evidence concealed until successful recovery", () => {
  const view = show();
  queryClient.setQueryData(["crewApplications"], [{ message: "Private" }]);
  fireEvent.click(screen.getByRole("button", { name: en.admin.crew.accept }));
  state.readError = { scope: "crewRoster" };
  view.rerender(<CrewPage />);
  expect(screen.getByRole("dialog").textContent).toContain(
    "Full application evidence.",
  );
  state.readError = { scope: "crewApplications", code: "FORBIDDEN" };
  view.rerender(<CrewPage />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(queryClient.getQueryData(["crewApplications"])).toBeUndefined();
  state.readError = { scope: "crewApplications" };
  view.rerender(<CrewPage />);
  expect(
    screen.queryByRole("button", { name: en.admin.crew.accept }),
  ).toBeNull();
  state.readError = null;
  view.rerender(<CrewPage />);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.admin.crew.accept }));
  expect(screen.getByRole("dialog").textContent).toContain(
    "Full application evidence.",
  );
  expect(state.commit).not.toHaveBeenCalled();
});
it.each(cases)(
  "reviews %s without writing on Cancel and retains a rejected action",
  async (label, operation, input, name) => {
    state.error = new Error("Synthetic crew rejection");
    show();
    if (operation === "setCrewStatus" || operation === "deleteCrewMember")
      fireEvent.click(
        screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
      );
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByRole("dialog").textContent).toContain(name);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(state.commit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: label }));
    const dialog = screen.getByRole("dialog");
    if (operation === "deleteCrewMember") {
      fireEvent.change(within(dialog).getByRole("textbox"), {
        target: { value: "Crew-only login retired" },
      });
      finishReviewDelay(HIGH_RISK_REVIEW_DELAY_MS);
    } else if (operation === "setCrewStatus") {
      finishReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
    }
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: label === en.admin.crew.delete ? en.common.delete : label,
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Synthetic crew rejection",
    );
    expect(state.commit).toHaveBeenCalledExactlyOnceWith(operation, input);
    expect(state.refresh).not.toHaveBeenCalled();
  },
);
it("holds every refresh after accepted crew activation and retries only reads", async () => {
  state.status = "INACTIVE";
  let resolve!: () => void;
  state.refresh.mockImplementation((name: string) =>
    name === "crewSummary"
      ? new Promise<void>((done) => {
          resolve = done;
        })
      : Promise.reject(new Error("Read failed")),
  );
  show();
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
  );
  fireEvent.click(screen.getByRole("button", { name: en.admin.crew.enable }));
  finishReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.admin.crew.enable,
    }),
  );
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(5));
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
  await act(async () => resolve());
  expect(screen.getByRole("alert").textContent).toContain(
    "could not be refreshed",
  );
  state.refresh.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      en.actionReview.applied,
    ),
  );
  expect(state.commit).toHaveBeenCalledExactlyOnceWith("setCrewStatus", {
    userId: "member-1",
    status: "ACTIVE",
  });
});
it("withholds consequential actions from a viewer", () => {
  show(true);
  for (const [label] of cases)
    expect(screen.queryByRole("button", { name: label })).toBeNull();
});

it.each(["en", "zh"])(
  "keeps the crew reentry academic guard localized in %s",
  async (locale) => {
    const messages = locale === "zh" ? zh : en;
    state.requestKind = "REENTRY";
    state.error = new Error("ACADEMIC_CONFIRMATION_REQUIRED");
    show(false, locale);
    fireEvent.click(
      screen.getByRole("button", { name: messages.admin.crew.approve }),
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.admin.crew.approve,
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      messages.academics.confirmationRequired,
    );
    expect(screen.getByRole("dialog").textContent).not.toContain(
      "ACADEMIC_CONFIRMATION_REQUIRED",
    );
    expect(state.refresh).not.toHaveBeenCalled();
  },
);

it("restores an authorized crew panel without retaining reviewed decisions", () => {
  const view = show(true);
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
  );
  view.unmount();
  show(true);
  expect(
    screen
      .getByRole("tab", { name: en.admin.crew.panels.roster })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(state.commit).not.toHaveBeenCalled();
});

it.each([
  ["application-app-1", "crewApplications"],
  ["request-request-1", "crewRequests"],
] as const)(
  "reveals a delayed canonical %s source ahead of a remembered roster without replacing it",
  async (anchor, source) => {
    const key = viewStateKey("head", "/admin/crew", "crew-panel-v1", "");
    writeViewState(sessionStorage, key, "roster");
    window.history.replaceState(null, "", `/admin/crew#${anchor}`);
    state.coldRead = source;
    // Geometry is explicit: this verifies selection/focus lifetime, not layout.
    const rects = vi
      .spyOn(Element.prototype, "getClientRects")
      .mockImplementation(function (this: Element) {
        return { length: this.closest("[hidden]") ? 0 : 1 } as DOMRectList;
      });
    const previousScroll = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView",
    );
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scroll,
    });
    try {
      const view = show(false);
      expect(
        screen
          .getByRole("tab", { name: en.admin.crew.panels.review })
          .getAttribute("aria-selected"),
      ).toBe("true");
      expect(document.getElementById(anchor)).toBeNull();
      state.coldRead = "";
      view.rerender(<CrewPage />);
      await waitFor(() =>
        expect(document.activeElement).toBe(document.getElementById(anchor)),
      );
      expect(scroll).toHaveBeenCalledOnce();
      expect(JSON.parse(sessionStorage.getItem(key)!)).toBe("roster");
      fireEvent.click(
        screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
      );
      view.rerender(<CrewPage />);
      expect(
        screen
          .getByRole("tab", { name: en.admin.crew.panels.roster })
          .getAttribute("aria-selected"),
      ).toBe("true");
      expect(scroll).toHaveBeenCalledOnce();
      expect(state.commit).not.toHaveBeenCalled();
    } finally {
      rects.mockRestore();
      if (previousScroll)
        Object.defineProperty(
          Element.prototype,
          "scrollIntoView",
          previousScroll,
        );
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      window.history.replaceState(null, "", "/");
    }
  },
);
it("drops a denied remembered roster but still lets staff visit its read-only Retry state", () => {
  const key = viewStateKey("head", "/admin/crew", "crew-panel-v1", "");
  writeViewState(sessionStorage, key, "roster");
  state.readError = { scope: "crewRoster", code: "FORBIDDEN" };
  const view = show(true);
  expect(
    screen
      .getByRole("tab", { name: en.admin.crew.panels.review })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(JSON.parse(sessionStorage.getItem(key)!)).toBe("review");
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.crew.panels.roster }),
  );
  expect(
    screen.getByRole("button", {
      name: `Retry ${en.admin.crew.rosterHeading}`,
    }),
  ).toBeTruthy();
  expect(screen.queryByText("Synthetic crew member")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: `Retry ${en.admin.crew.rosterHeading}`,
    }),
  );
  expect(state.refetch).toHaveBeenCalledOnce();
  expect(state.commit).not.toHaveBeenCalled();
  state.readError = null;
  view.rerender(<CrewPage />);
  expect(screen.getByText("Synthetic crew member")).toBeTruthy();
});
