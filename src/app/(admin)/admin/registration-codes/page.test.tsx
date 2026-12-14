// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "postcss";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../../../../../messages/en.json";
import chinese from "../../../../../messages/zh.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { downloadCardImage } from "~/lib/download-card-image";
import RegistrationCodesPage from "./page";
import { type RegistrationKind } from "~/lib/registration-kind";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { createTestQueryClient } from "~/test/query-client";

let perfNow = 1_000;
const advanceDelay = () => {
  perfNow += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });
};
const confirmReviewDialog = (confirmLabel: string, reason: string) => {
  const dialog = screen.getByRole("dialog");
  fireEvent.change(
    within(dialog).getByLabelText(
      new RegExp(`^${messages.actionReview.reasonLabel}`),
    ),
    { target: { value: reason } },
  );
  advanceDelay();
  fireEvent.click(within(dialog).getByRole("button", { name: confirmLabel }));
  return dialog;
};

const state = vi.hoisted(
  (): {
    role: string;
    status: string;
    statusReason:
      | "attemptsExhausted"
      | "applicationInvalid"
      | "applicationInactive"
      | "codeMissing"
      | null;
    source: "interview" | "application" | "crewApplication" | "manual";
    applicationId: string | null;
    email: string | null;
    issuedByName: string | null;
    issuedByEmail: string | null;
    code: string | null;
    label: string | null;
    tutorName: string | null;
    expiresAt: Date;
    usedAt: Date | null;
    serverNow: Date | undefined;
    issueError: { message: string; data?: { approvalId?: string } } | null;
    invalidate: () => void;
    invalidateCrewApplications: () => void;
    invalidateCrewIssuedCodes: () => void;
    invalidateTutorApplications: () => void;
    invalidateNavQueueCounts: () => void;
    invalidateActivitySummary: () => void;
    issue: (input: {
      kind: RegistrationKind;
      label?: string;
      email?: string;
      reason?: string;
    }) => void;
    revoke: (input: { id: string; reason?: string }) => void;
  } => ({
    role: "HEAD",
    status: "active",
    statusReason: null,
    source: "manual",
    applicationId: null,
    email: null,
    issuedByName: null,
    issuedByEmail: null,
    code: "TEST5",
    label: "Test invitation",
    tutorName: null,
    expiresAt: new Date("2099-10-16"),
    usedAt: null,
    serverNow: undefined,
    issueError: null,
    invalidate: vi.fn(),
    invalidateCrewApplications: vi.fn(),
    invalidateCrewIssuedCodes: vi.fn(),
    invalidateTutorApplications: vi.fn(),
    invalidateNavQueueCounts: vi.fn(),
    invalidateActivitySummary: vi.fn(),
    issue: vi.fn(),
    revoke: vi.fn(),
  }),
);
const record = () => ({
  id: "invite",
  label: state.label,
  tutorName: state.tutorName,
  email: state.email,
  issuedByName: state.issuedByName,
  issuedByEmail: state.issuedByEmail,
  fromApplication:
    state.source === "interview" || state.source === "application",
  source: state.source,
  applicationId: state.applicationId,
  kind: "TUTOR",
  code: state.code,
  expiresAt: state.expiresAt,
  usedAt: state.usedAt,
  serverNow: state.serverNow,
  status: state.status,
  statusReason: state.statusReason,
});
vi.mock("~/lib/download-card-image", () => ({ downloadCardImage: vi.fn() }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        registrationCodes: { invalidate: state.invalidate },
        crewApplications: { invalidate: state.invalidateCrewApplications },
        crewIssuedCodes: { invalidate: state.invalidateCrewIssuedCodes },
        tutorApplications: { invalidate: state.invalidateTutorApplications },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    account: { me: { useQuery: () => ({ data: { role: state.role } }) } },
    admin: {
      registrationCodes: { useQuery: () => ({ data: [record()] }) },
      issueRegistrationCode: {
        useMutation: (options: {
          onSuccess: (data: ReturnType<typeof record>) => void | Promise<void>;
        }) => ({
          error: state.issueError,
          mutate: (input: {
            kind: RegistrationKind;
            label?: string;
            email?: string;
            reason?: string;
          }) => {
            state.issue(input);
            void options.onSuccess({ ...record(), kind: input.kind });
          },
          mutateAsync: async (input: {
            kind: RegistrationKind;
            label?: string;
            email?: string;
            reason?: string;
          }) => {
            state.issue(input);
            const result = { ...record(), kind: input.kind };
            await options.onSuccess(result);
            return result;
          },
        }),
      },
      revokeRegistrationCode: {
        useMutation: (options: {
          onSuccess: (
            data: null,
            input: { id: string; reason?: string },
          ) => Promise<void>;
        }) => ({
          mutateAsync: async (input: { id: string; reason?: string }) => {
            state.revoke(input);
            await options.onSuccess(null, input);
          },
        }),
      },
    },
  },
}));

function show(readOnly = false, locale: "en" | "zh" = "en") {
  return render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? chinese : messages}
        timeZone="Asia/Shanghai"
      >
        <ReadOnlyProvider value={readOnly}>
          <RegistrationCodesPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}
let queryClient: QueryClient;
beforeEach(() => {
  queryClient = createTestQueryClient();
  vi.clearAllMocks();
  perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  state.role = "HEAD";
  state.status = "active";
  state.statusReason = null;
  state.source = "manual";
  state.applicationId = null;
  state.email = null;
  state.issuedByName = null;
  state.issuedByEmail = null;
  state.code = "TEST5";
  state.label = "Test invitation";
  state.tutorName = null;
  state.expiresAt = new Date("2099-10-16");
  state.usedAt = null;
  state.serverNow = undefined;
  state.issueError = null;
  vi.mocked(downloadCardImage).mockResolvedValue(undefined);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

it.each([
  ["en", "active"],
  ["en", "used"],
  ["en", "expired"],
  ["zh", "active"],
  ["zh", "used"],
  ["zh", "expired"],
] as const)(
  "centers the identity and badges without fixing a wrapped %s %s row height",
  async (locale, status) => {
    state.status = status;
    state.label =
      "Avery Stone — 很长的邀请姓名 " + "LongUnbrokenName".repeat(5);
    const { container } = show(false, locale);
    const text = locale === "zh" ? chinese : messages;
    if (status !== "active") {
      fireEvent.click(
        screen.getByRole("button", {
          name: text.admin.registrationCodes.filter.all,
        }),
      );
    }
    const toggle = screen.getByRole("button", {
      name: `${text.admin.registrationCodes.expand}: ${state.label}`,
    });
    const identity = toggle.parentElement!;
    const label = within(identity).getByText(state.label);
    const line = label.closest("p")!;
    expect(
      line.contains(
        within(identity).getByText(text.admin.registrationCodes.status[status]),
      ),
    ).toBe(true);
    expect(
      line.contains(
        within(identity).getByText(text.admin.registrationCodes.kindTutor),
      ),
    ).toBe(true);

    // Compile the utilities actually rendered by the real page. jsdom has no
    // flex geometry: this guards layout semantics; browser rects verify centers.
    const require = createRequire(import.meta.url);
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n@tailwind utilities;`);
    const candidates = [
      ...new Set(
        [...container.querySelectorAll("[class]")].flatMap((element) => [
          ...element.classList,
        ]),
      ),
    ];
    const rules = parse(compiler.build(candidates));
    function valueFor(element: Element, property: string) {
      let value: string | undefined;
      rules.walkRules((rule) => {
        // Only simple utility selectors participate in these base layout properties.
        if (
          !/^\.[a-z][a-z0-9-]*$/.test(rule.selector) ||
          !element.matches(rule.selector)
        )
          return;
        for (const node of rule.nodes) {
          if (node.type === "decl" && node.prop === property)
            value = node.value;
        }
      });
      return value;
    }
    expect(valueFor(identity, "align-items")).toBe("center");
    expect(valueFor(line, "display")).toBe("flex");
    expect(valueFor(line, "align-items")).toBe("center");
    expect(valueFor(line, "flex-wrap")).toBe("wrap");
    expect(valueFor(label, "min-width")).toMatch(/^0(?:px)?$/);
    expect(valueFor(line, "height")).toBeUndefined();
    for (const name of [
      text.admin.registrationCodes.copy,
      text.admin.registrationCodes.revoke,
    ]) {
      if (status === "active")
        expect(screen.getByRole("button", { name })).toBeTruthy();
      else expect(screen.queryByRole("button", { name })).toBeNull();
    }
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      document.getElementById(toggle.getAttribute("aria-controls")!)?.hidden,
    ).toBe(false);
    expect(state.issue).not.toHaveBeenCalled();
    expect(state.revoke).not.toHaveBeenCalled();
  },
);

describe("registration code export availability", () => {
  it.each(["Synthetic invited tutor", null])(
    "identifies an unlabeled invitation by its tutor or stable id (%s)",
    (name) => {
      state.label = null;
      state.tutorName = name;
      show();
      fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
      expect(screen.getByRole("dialog").textContent).toContain(
        name ?? "invite",
      );
      expect(state.revoke).not.toHaveBeenCalled();
    },
  );
  it("exports newly issued and reopened cards without another mutation", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Issue Code" }));
    const dialog = confirmReviewDialog(
      "Issue Code",
      "Bootstrap management access",
    );
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Export Image" }),
    );
    await waitFor(() => expect(downloadCardImage).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("button", { name: "Export Image" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Expand: Test invitation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export Image" }));
    await waitFor(() => expect(downloadCardImage).toHaveBeenCalledTimes(2));
    expect(state.issue).toHaveBeenCalledOnce();
    expect(state.revoke).not.toHaveBeenCalled();
  });

  it.each([
    ["en", "used"],
    ["en", "expired"],
    ["zh", "used"],
    ["zh", "expired"],
  ] as const)(
    "shows the inactive card without sharing or redemption instructions (%s %s)",
    (locale, status) => {
      state.status = status;
      show(false, locale);
      const text = locale === "zh" ? chinese : messages;
      fireEvent.click(
        screen.getByRole("button", {
          name: text.admin.registrationCodes.filter.all,
        }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: `${text.admin.registrationCodes.expand}: Test invitation`,
        }),
      );
      const code = screen.getByText("TEST5");
      const card = code.closest<HTMLElement>("[data-account-setup-card]")!;
      expect(card).toBeTruthy();
      expect(
        within(card).getByText(text.admin.registrationCodes.kindTutor),
      ).toBeTruthy();
      expect(
        within(card).getByText(text.admin.registrationCodes.invalidNote),
      ).toBeTruthy();
      expect(code.classList.contains("line-through")).toBe(true);
      expect(card.textContent).not.toContain("/register");
      for (const name of ["copy", "revoke", "exportImage"] as const) {
        expect(
          screen.queryByRole("button", {
            name: text.admin.registrationCodes[name],
          }),
        ).toBeNull();
      }
      expect(downloadCardImage).not.toHaveBeenCalled();
      expect(state.issue).not.toHaveBeenCalled();
      expect(state.revoke).not.toHaveBeenCalled();
    },
  );

  it("does not offer export for masked records", () => {
    state.code = null;
    show(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Expand: Test invitation" }),
    );
    expect(screen.queryByRole("button", { name: "Export Image" })).toBeNull();
    expect(screen.queryByText("TEST5")).toBeNull();
  });

  it("removes the freshly issued share card after revocation", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Issue Code" }));
    const issueDialog = confirmReviewDialog(
      "Issue Code",
      "Documented exception issuance",
    );
    await waitFor(() =>
      expect(
        within(issueDialog).getByRole("button", { name: "Close" }),
      ).toBeTruthy(),
    );
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Close" }));
    expect(
      await screen.findByRole("button", { name: "Export Image" }),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(state.revoke).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog").textContent).toContain("Test invitation");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(state.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    confirmReviewDialog("Revoke", "Issued to wrong recipient");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Export Image" })).toBeNull(),
    );
    expect(state.revoke).toHaveBeenCalledWith({
      id: "invite",
      reason: "Issued to wrong recipient",
    });
  });
});

it("lets Coordinators request only participant invitations", () => {
  state.role = "COORDINATOR";
  show();
  expect(
    screen.queryByRole("option", {
      name: messages.admin.registrationCodes.kindAdmin,
    }),
  ).toBeNull();
  expect(
    screen.queryByRole("option", {
      name: messages.admin.registrationCodes.kindCoordinator,
    }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: messages.approvals.requestAdmin }),
  ).toBeTruthy();
});

it.each([
  ["HEAD", "TUTOR", true],
  ["HEAD", "CREW", true],
  ["HEAD", "ADMIN", true],
  ["HEAD", "COORDINATOR", true],
  ["ADMIN", "TUTOR", true],
  ["ADMIN", "CREW", true],
  ["ADMIN", "ADMIN", true],
  ["ADMIN", "COORDINATOR", true],
  ["COORDINATOR", "TUTOR", false],
  ["COORDINATOR", "CREW", false],
] as const)(
  "shows the correct issuance action for %s issuing %s",
  (role, kind, direct) => {
    state.role = role;
    show();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: kind } });
    expect(
      screen.getByRole("button", {
        name: direct
          ? messages.admin.registrationCodes.issue
          : messages.approvals.requestAdmin,
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: direct
          ? messages.approvals.requestAdmin
          : messages.admin.registrationCodes.issue,
      }),
    ).toBeNull();
  },
);

it.each(["TUTOR", "CREW"] as const)(
  "lets Admin issue and share a %s code directly",
  async (kind) => {
    state.role = "ADMIN";
    show();
    // Switching from a management kind must recalculate the action immediately.
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "ADMIN" },
    });
    expect(
      screen.getByRole("button", {
        name: messages.admin.registrationCodes.issue,
      }),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: kind } });
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.admin.registrationCodes.issue,
      }),
    );
    const issueDialog = confirmReviewDialog(
      messages.admin.registrationCodes.issue,
      "Documented manual issuance",
    );
    await waitFor(() =>
      expect(
        within(issueDialog).getByRole("button", { name: "Close" }),
      ).toBeTruthy(),
    );
    fireEvent.click(within(issueDialog).getByRole("button", { name: "Close" }));
    expect(
      await screen.findByRole("button", { name: "Export Image" }),
    ).toBeTruthy();
    expect(state.issue).toHaveBeenCalledWith({
      kind,
      label: undefined,
      email: undefined,
      reason: "Documented manual issuance",
    });
    expect(state.invalidate).toHaveBeenCalledOnce();
    expect(screen.queryByText(messages.approvals.queuedBody)).toBeNull();
  },
);

it("reveals the authorized invitation selected by an incoming interview link without issuing a code", async () => {
  window.history.replaceState(
    null,
    "",
    "/admin/registration-codes#registration-code-invite",
  );
  show();
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", {
          name: `${messages.admin.registrationCodes.collapse}: ${state.label}`,
        })
        .getAttribute("aria-expanded"),
    ).toBe("true"),
  );
  expect(document.getElementById("registration-code-invite")?.hidden).toBe(
    false,
  );
  expect(state.issue).not.toHaveBeenCalled();
  window.history.replaceState(null, "", "/");
});

it.each(["en", "zh"] as const)(
  "annotates auto-issued interview invitations with source, bound email, approver and application link (%s)",
  (locale) => {
    state.source = "interview";
    state.applicationId = "app-123";
    state.email = "applicant@example.test";
    state.issuedByName = "Alex Chair";
    state.issuedByEmail = "chair@example.test";
    show(false, locale);
    const text = locale === "zh" ? chinese : messages;
    expect(
      screen.getByText(text.admin.registrationCodes.source.interview),
    ).toBeTruthy();
    expect(
      screen.getByText(
        text.admin.registrationCodes.boundEmail.replace(
          "{email}",
          "applicant@example.test",
        ),
      ),
    ).toBeTruthy();
    expect(screen.getByText("Alex Chair")).toBeTruthy();
    const link = screen.getByRole("link", {
      name: text.admin.registrationCodes.viewApplication,
    });
    expect(link.getAttribute("href")).toBe(
      "/admin/applications#application-app-123",
    );
  },
);

it("localizes legacy Accepted application issuer text and conceals private links for read-only viewers", () => {
  state.source = "application";
  state.applicationId = "app-legacy";
  state.issuedByName = "Accepted application";
  state.issuedByEmail = null;
  show(true, "zh");
  expect(
    screen.getAllByText(chinese.admin.registrationCodes.source.application),
  ).toHaveLength(2);
  expect(screen.queryByText("Accepted application")).toBeNull();
  expect(
    screen.queryByRole("link", {
      name: chinese.admin.registrationCodes.viewApplication,
    }),
  ).toBeNull();
});

it("renders unavailable invitations as inactive with their reason and without sharing actions", () => {
  state.source = "interview";
  state.status = "unavailable";
  state.statusReason = "applicationInvalid";
  show(false, "en");
  // Default Active filter hides unavailable codes until Inactive/All is selected.
  expect(
    screen.getByText(messages.admin.registrationCodes.emptyFiltered),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.registrationCodes.filter.inactive,
    }),
  );
  expect(
    screen.getByText(messages.admin.registrationCodes.status.unavailable),
  ).toBeTruthy();
  expect(
    screen.getByText(
      messages.admin.registrationCodes.unavailableReason.applicationInvalid,
    ),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: messages.admin.registrationCodes.copy }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", {
      name: messages.admin.registrationCodes.revoke,
    }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.admin.registrationCodes.expand}: Test invitation`,
    }),
  );
  const code = screen.getByText("TEST5");
  expect(code.classList.contains("line-through")).toBe(true);
  expect(
    screen.queryByRole("button", {
      name: messages.admin.registrationCodes.exportImage,
    }),
  ).toBeNull();
});

it("reconciles direct hash links to All when the linked code is hidden by the Active filter", async () => {
  state.status = "used";
  window.history.replaceState(null, "", "/admin/registration-codes#registration-code-invite");
  show(false, "en");
  await waitFor(() =>
    expect(
      screen.getByRole("button", {
        name: messages.admin.registrationCodes.filter.all,
        pressed: true,
      }),
    ).toBeTruthy(),
  );
  expect(screen.getByText("TEST5")).toBeTruthy();
  window.history.replaceState(null, "", "/admin/registration-codes");
});

it("announces non-approval issue errors with role=alert (#1119)", () => {
  state.issueError = { message: "Email already bound to an active code" };
  show(false, "en");
  expect(screen.getByRole("alert").textContent).toBe(
    "Email already bound to an active code",
  );
});

it("confirms clipboard copy and gracefully handles rejected or unavailable clipboard writes (#1119)", async () => {
  const originalClipboard = navigator.clipboard;
  const writeText = vi.fn().mockResolvedValueOnce(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    show(false, "en");
    const copyButton = screen.getByRole("button", {
      name: messages.admin.registrationCodes.copy,
    });
    fireEvent.click(copyButton);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        messages.applicationAccountSetup.copied,
      ),
    );
    expect(writeText).toHaveBeenCalledWith("TEST5");

    writeText.mockRejectedValueOnce(new Error("Permission denied"));
    fireEvent.click(copyButton);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        messages.applicationAccountSetup.copyFailed,
      ),
    );

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    fireEvent.click(copyButton);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        messages.applicationAccountSetup.copyFailed,
      ),
    );
  } finally {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
  }
});

it("invalidates cross-view application, crew, nav-badge, and activity caches on revoke (#1117)", async () => {
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.registrationCodes.revoke,
    }),
  );
  confirmReviewDialog(
    messages.admin.registrationCodes.revoke,
    "No longer needed",
  );
  await waitFor(() => expect(state.invalidate).toHaveBeenCalledTimes(1));
  expect(state.invalidateCrewApplications).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewIssuedCodes).toHaveBeenCalledTimes(1);
  expect(state.invalidateTutorApplications).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});

it("replaces future-tense Expires copy on expired, used, and unavailable codes and transitions active codes via serverNow (#1006)", () => {
  // 1. Expired code shows past-tense Expired {date}, never Expires {date}.
  state.status = "expired";
  state.expiresAt = new Date("2026-09-10T00:00:00.000Z");
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.filter.all }),
  );
  expect(screen.getByText(/Expired Sep 10, 2026/)).toBeTruthy();
  expect(screen.queryByText(/Expires /)).toBeNull();
  cleanup();

  // 2. Used code shows Used {date} when usedAt is recorded, never Expires {date}.
  state.status = "used";
  state.usedAt = new Date("2026-09-12T00:00:00.000Z");
  state.expiresAt = new Date("2026-09-19T00:00:00.000Z");
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.filter.all }),
  );
  expect(screen.getByText(/Used Sep 12, 2026/)).toBeTruthy();
  expect(screen.queryByText(/Expires /)).toBeNull();
  cleanup();

  // 3. Unavailable code omits future-tense Expires {date}.
  state.status = "unavailable";
  state.statusReason = "applicationInvalid";
  state.usedAt = null;
  state.expiresAt = new Date("2099-10-16T00:00:00.000Z");
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.filter.all }),
  );
  expect(screen.queryByText(/Expires /)).toBeNull();
  cleanup();

  // 4. Active code anchored to serverNow stays active under skewed browser clock and expires at monotonic boundary.
  vi.useFakeTimers();
  perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  const serverNow = new Date("2026-10-01T08:00:00.000Z");
  vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
  state.status = "active";
  state.statusReason = null;
  state.serverNow = serverNow;
  state.expiresAt = new Date(serverNow.getTime() + 5_000);
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.filter.all }),
  );
  expect(screen.getByText(/Expires Oct 1, 2026/)).toBeTruthy();
  expect(screen.getByRole("button", { name: messages.admin.registrationCodes.copy })).toBeTruthy();

  perfNow += 5_000;
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(screen.getByText(/Expired Oct 1, 2026/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: messages.admin.registrationCodes.copy })).toBeNull();
  vi.useRealTimers();
});

it("shares parent monotonic clock with lazily expanded ShareCard and keeps Dismiss reachable when an issued code expires (#1006)", async () => {
  vi.useFakeTimers();
  perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  const serverNow = new Date("2026-10-01T08:00:00.000Z");
  state.status = "active";
  state.serverNow = serverNow;
  state.expiresAt = new Date(serverNow.getTime() + 5_000);
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.filter.all }),
  );

  // 1. Expand row AFTER monotonic time has already moved 4 s forward, then move past expiry pre-timer.
  perfNow += 4_000;
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.admin.registrationCodes.expand}: ${state.label}`,
    }),
  );
  perfNow += 2_000; // Total elapsed since serverNow is 6 s (> 5 s), before timer ran.
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.exportImage }),
  );
  expect(downloadCardImage).not.toHaveBeenCalled();
  // Parent sync flipped the code to expired immediately.
  expect(screen.getByText(/Expired Oct 1, 2026/)).toBeTruthy();
  cleanup();

  // 2. Freshly issued ShareCard retains a reachable Dismiss button after expiring while open.
  perfNow = 1_000;
  state.expiresAt = new Date(serverNow.getTime() + 10_000);
  show(false, "en");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.registrationCodes.issue }),
  );
  const issueDialog = confirmReviewDialog(
    messages.admin.registrationCodes.issue,
    "Demo expiry dismiss check",
  );
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(within(issueDialog).getByRole("button", { name: "Close" }));
  expect(
    screen.getByRole("button", { name: messages.common.dismiss }),
  ).toBeTruthy();
  perfNow += 10_000;
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  // Dismiss stays reachable even after the freshly issued card becomes inactive/expired.
  const dismiss = screen.getByRole("button", { name: messages.common.dismiss });
  fireEvent.click(dismiss);
  expect(screen.queryByRole("button", { name: messages.common.dismiss })).toBeNull();
  vi.useRealTimers();
});
