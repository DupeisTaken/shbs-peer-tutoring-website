/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import {
  ProgramProfileSettings,
  ProfilePolicyEditor,
} from "./program-profile-settings";
import { profilePolicySchema, type ProfilePolicy } from "~/lib/profile-policy";
import { localizeAccountError } from "~/lib/account-error-message";
import { ProfilePolicyHint, ProfilePolicyError } from "./profile-policy";
import { NotificationViewport } from "./ui/top-toast";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const mock = vi.hoisted(() => ({
  mutate: vi.fn(),
  pending: false,
  invalidate: vi.fn(),
  invalidateTargets: {
    profilePolicy: vi.fn(),
    profilePolicySettings: vi.fn(),
    accountMe: vi.fn(),
    adminAccounts: vi.fn(),
    adminTutors: vi.fn(),
    adminTutees: vi.fn(),
    adminAccountAcademics: vi.fn(),
    tutorMe: vi.fn(),
    studentMe: vi.fn(),
    sessionPlanning: vi.fn(),
    tuteeSignupOptions: vi.fn(),
    applicationOptions: vi.fn(),
  },
  setProfilePolicyOnSuccess: undefined as
    | undefined
    | ((result: ProfilePolicy) => Promise<void>),
  requireLatinNames: false,
  requireLatinLegalNames: false,
  error: null as null | {
    message: string;
    data: { code?: string; approvalId?: string };
  },
  settings: undefined as undefined | (ProfilePolicy & { canEdit: boolean }),
  queryError: null as Error | null,
  refetch: vi.fn(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      invalidate: mock.invalidate,
      program: {
        profilePolicy: { invalidate: mock.invalidateTargets.profilePolicy },
        profilePolicySettings: {
          invalidate: mock.invalidateTargets.profilePolicySettings,
        },
      },
      account: { me: { invalidate: mock.invalidateTargets.accountMe } },
      admin: {
        accounts: { invalidate: mock.invalidateTargets.adminAccounts },
        tutors: { invalidate: mock.invalidateTargets.adminTutors },
        tutees: { invalidate: mock.invalidateTargets.adminTutees },
        accountAcademics: {
          invalidate: mock.invalidateTargets.adminAccountAcademics,
        },
      },
      tutor: { me: { invalidate: mock.invalidateTargets.tutorMe } },
      student: { me: { invalidate: mock.invalidateTargets.studentMe } },
      sessionPlanning: {
        invalidate: mock.invalidateTargets.sessionPlanning,
      },
      tutee: {
        signupOptions: { invalidate: mock.invalidateTargets.tuteeSignupOptions },
      },
      application: {
        options: { invalidate: mock.invalidateTargets.applicationOptions },
      },
    }),
    program: {
      profilePolicySettings: {
        useQuery: () => ({
          data: mock.settings,
          error: mock.queryError,
          refetch: mock.refetch,
        }),
      },
      profilePolicy: {
        useQuery: () => ({
          data: {
            requireLatinNames: mock.requireLatinNames,
            requireLatinLegalNames: mock.requireLatinLegalNames,
            offeredGrades: [9, 10, 11, 12],
            currentSchoolYear: "26-27",
          },
        }),
      },
      setProfilePolicy: {
        useMutation: (opts?: {
          onSuccess?: (result: ProfilePolicy) => Promise<void>;
        }) => {
          mock.setProfilePolicyOnSuccess = opts?.onSuccess;
          return {
            mutate: mock.mutate,
            isPending: mock.pending,
            error: mock.error,
          };
        },
      },
    },
  },
}));
const policy = {
  usePreferredNames: false,
  showAlternateNames: false,
  requireLatinNames: true,
  requireLatinLegalNames: false,
  offeredGrades: [9, 10, 11, 12],
};
const wrap = (child: React.ReactNode, chinese = false) => (
  <NextIntlClientProvider
    locale={chinese ? "zh" : "en"}
    messages={chinese ? zh : en}
    timeZone="Asia/Shanghai"
  >
    {child}
  </NextIntlClientProvider>
);
beforeEach(() => {
  vi.clearAllMocks();
  mock.error = null;
  mock.pending = false;
  mock.requireLatinNames = false;
  mock.requireLatinLegalNames = false;
  mock.settings = { ...policy, canEdit: true };
  mock.queryError = null;
  mock.refetch.mockResolvedValue({ isSuccess: true, data: mock.settings });
});
afterEach(cleanup);

it.each([en, zh])(
  "previews preferred names from the default policy in each language",
  (messages) => {
    mock.settings = {
      ...profilePolicySchema.parse({
        requireLatinNames: true,
        requireLatinLegalNames: false,
        offeredGrades: [9, 10, 11, 12],
      }),
      canEdit: true,
    };
    render(
      <NextIntlClientProvider
        locale={messages === en ? "en" : "zh"}
        messages={messages}
      >
        <ProgramProfileSettings />
      </NextIntlClientProvider>,
    );
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: messages.profilePolicy.usePreferredNames,
      }).checked,
    ).toBe(true);
    expect(screen.getByText("Alex Chen")).toBeTruthy();
  },
);

it("replaces initial loading with an actionable error before any settings exist", () => {
  mock.settings = undefined;
  const view = render(wrap(<ProgramProfileSettings />));
  expect(
    screen.getByRole("heading", { name: en.profilePolicy.title }),
  ).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain(
    en.profilePolicy.loading,
  );
  mock.queryError = new Error("offline");
  view.rerender(wrap(<ProgramProfileSettings />));
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    en.profilePolicy.loadFailed,
  );
  fireEvent.click(screen.getByRole("button", { name: en.profilePolicy.retry }));
  expect(mock.refetch).toHaveBeenCalledOnce();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("retains mounted draft fields and the original version through cached query failure and retry", async () => {
  const view = render(wrap(<ProgramProfileSettings />));
  const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Grade 1",
  });
  fireEvent.click(checkbox);
  mock.queryError = new Error("offline");
  view.rerender(wrap(<ProgramProfileSettings />));
  expect(screen.getByRole("checkbox", { name: "Grade 1" })).toBe(checkbox);
  expect(checkbox.checked).toBe(true);
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.profilePolicy.retry }),
    ),
  );
  mock.queryError = null;
  mock.settings = { ...policy, canEdit: true, offeredGrades: [12] };
  view.rerender(wrap(<ProgramProfileSettings />));
  expect(screen.getByRole("checkbox", { name: "Grade 1" })).toBe(checkbox);
  expect(checkbox.checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: en.profilePolicy.save }));
  expect(mock.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      offeredGrades: [1, 9, 10, 11, 12],
      expectedPolicy: policy,
    }),
  );
});

it("resets a conflict draft only after explicit successful reload, never cached data on failed reload", async () => {
  mock.error = {
    message: "PROFILE_POLICY_CHANGED",
    data: { code: "CONFLICT" },
  };
  const view = render(wrap(<ProgramProfileSettings />));
  fireEvent.click(screen.getByRole("checkbox", { name: "Grade 1" }));
  mock.refetch.mockResolvedValueOnce({
    isSuccess: false,
    data: mock.settings,
    error: new Error("offline"),
  });
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.profilePolicy.reload }),
    ),
  );
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Grade 1" }).checked,
  ).toBe(true);
  mock.settings = { ...policy, canEdit: true, offeredGrades: [12] };
  view.rerender(wrap(<ProgramProfileSettings />));
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.profilePolicy.reload }),
    ),
  );
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Grade 1" }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Grade 9" }).checked,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: en.profilePolicy.save }));
  expect(mock.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedPolicy: { ...policy, offeredGrades: [12] },
    }),
  );
});

it("saves the selected grades and toggle against the original policy snapshot", () => {
  const view = render(
    wrap(<ProfilePolicyEditor policy={policy} canEdit onReload={vi.fn()} />),
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: en.profilePolicy.usePreferredNames }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Grade 1" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Grade 9" }));
  view.rerender(
    wrap(
      <ProfilePolicyEditor
        policy={{
          ...policy,
          requireLatinNames: true,
          requireLatinLegalNames: false,
          offeredGrades: [12],
        }}
        canEdit
        onReload={vi.fn()}
      />,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: en.profilePolicy.save }));
  expect(mock.mutate).toHaveBeenCalledWith({
    ...policy,
    usePreferredNames: true,
    offeredGrades: [1, 10, 11, 12],
    expectedPolicy: policy,
  });
});
it("keeps Save enabled when no grades are selected and shows inline FieldError with aria-invalid and focus-first-invalid on submit (#1434)", () => {
  render(
    wrap(
      <ProfilePolicyEditor
        policy={{ ...policy, offeredGrades: [9] }}
        canEdit
        onReload={vi.fn()}
      />,
    ),
  );
  const grade9 = screen.getByRole("checkbox", { name: "Grade 9" });
  const grade1 = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Grade 1",
  });
  const saveButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.profilePolicy.save,
  });
  expect(document.querySelector("form")?.noValidate).toBe(true);

  fireEvent.click(grade9);
  // Save remains enabled and no premature error appears before submit attempt.
  expect(saveButton.disabled).toBe(false);
  expect(screen.queryByText(en.profilePolicy.atLeastOne)).toBeNull();

  // Submitting reveals FieldError, aria-invalid, .field-group-invalid, and focuses first grade checkbox.
  fireEvent.click(saveButton);
  expect(mock.mutate).not.toHaveBeenCalled();
  const errorEl = screen.getByText(en.profilePolicy.atLeastOne).closest("p")!;
  expect(errorEl.id).toBeTruthy();
  const gradesGroup = screen.getByRole("group", {
    name: en.profilePolicy.offeredGrades,
  });
  expect(gradesGroup.getAttribute("aria-invalid")).toBe("true");
  expect(gradesGroup.getAttribute("aria-describedby")).toContain(errorEl.id);
  expect(gradesGroup.querySelector('[data-invalid="true"]')?.className).toContain(
    "field-group-invalid",
  );
  expect(grade1.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(grade1);

  // Re-selecting a grade clears the invalid state and allows saving.
  fireEvent.click(grade1);
  expect(screen.queryByText(en.profilePolicy.atLeastOne)).toBeNull();
  expect(gradesGroup.getAttribute("aria-invalid")).toBeNull();
  fireEvent.click(saveButton);
  expect(mock.mutate).toHaveBeenCalledWith(
    expect.objectContaining({ offeredGrades: [1] }),
  );
});

it("preserves disabled guards on Save when pending or readFailed (#1434)", () => {
  mock.pending = true;
  const view = render(
    wrap(<ProfilePolicyEditor policy={policy} canEdit onReload={vi.fn()} />),
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.profilePolicy.saving,
    }).disabled,
  ).toBe(true);

  mock.pending = false;
  view.rerender(
    wrap(
      <ProfilePolicyEditor
        policy={policy}
        canEdit
        readFailed
        onReload={vi.fn()}
      />,
    ),
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.profilePolicy.save,
    }).disabled,
  ).toBe(true);
});
it("keeps coordinator settings read-only, including direct form submission", () => {
  render(
    wrap(
      <ProfilePolicyEditor
        policy={policy}
        canEdit={false}
        onReload={vi.fn()}
      />,
    ),
  );
  expect(screen.getByText(en.profilePolicy.readOnly)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.profilePolicy.save }),
  ).toBeNull();
  expect(
    screen
      .getByRole("checkbox", { name: "Grade 9" })
      .closest("fieldset[disabled]"),
  ).not.toBeNull();
  fireEvent.submit(document.querySelector("form")!);
  expect(mock.mutate).not.toHaveBeenCalled();
});
it("explains a policy conflict and waits for explicit reload without dropping the draft", () => {
  mock.error = {
    message: "PROFILE_POLICY_CHANGED",
    data: { code: "CONFLICT" },
  };
  const reload = vi.fn();
  render(
    wrap(<ProfilePolicyEditor policy={policy} canEdit onReload={reload} />),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Grade 1" }));
  expect(screen.getByRole("alert").textContent).toContain(
    en.profilePolicy.conflict,
  );
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Grade 1" }).checked,
  ).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: en.profilePolicy.reload }),
  );
  expect(reload).toHaveBeenCalledOnce();
});
it.each([false, true])(
  "shows fixed localized Latin-name guidance (Chinese=%s)",
  (chinese) => {
    const view = render(wrap(<ProfilePolicyHint />, chinese));
    expect(view.container.textContent).toBe(
      (chinese ? zh : en).profilePolicy.nameHint,
    );
    mock.requireLatinNames = true;
    view.rerender(wrap(<ProfilePolicyHint />, chinese));
    expect(
      screen.getByText((chinese ? zh : en).profilePolicy.nameHint),
    ).toBeTruthy();
  },
);
it.each([
  ["PROFILE_LATIN_LEGAL_NAME_REQUIRED", "latinLegalRequired"],
  ["PROFILE_LATIN_NAME_REQUIRED", "latinRequired"],
  ["PROFILE_GRADE_NOT_OFFERED", "gradeNotOffered"],
  ["PROFILE_POLICY_CHANGED", "conflict"],
  ["PROFILE_PROGRAM_YEAR_CHANGED", "yearChanged"],
  ["PROFILE_NO_CURRENT_YEAR", "noCurrentYear"],
] as const)("localizes %s without leaking a server code", (message, key) => {
  render(wrap(<ProfilePolicyError message={message} />, true));
  expect(screen.getByText(zh.profilePolicy[key])).toBeTruthy();
});

it("saves additional-name display independently of preferred-name display", () => {
  render(
    wrap(<ProfilePolicyEditor policy={policy} canEdit onReload={vi.fn()} />),
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: en.profilePolicy.showAlternateNames,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: en.profilePolicy.save }));
  expect(mock.mutate).toHaveBeenCalledWith({
    ...policy,
    showAlternateNames: true,
    expectedPolicy: policy,
  });
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.profilePolicy.usePreferredNames,
    }).checked,
  ).toBe(false);
});

it.each([false, true])(
  "does not apply Latin-name guidance to the other-language field (Chinese=%s)",
  (chinese) => {
    mock.requireLatinNames = true;
    const view = render(wrap(<ProfilePolicyHint field="legal" />, chinese));
    expect(view.container.textContent).toBe("");
    mock.requireLatinLegalNames = true;
    mock.requireLatinNames = false;
    view.rerender(wrap(<ProfilePolicyHint field="legal" />, chinese));
    expect(view.container.textContent).toBe("");
  },
);

it.each([false, true])(
  "keeps a queued Coordinator policy draft in language %s",
  (chinese) => {
    mock.error = { message: "Queued", data: { approvalId: "request-1" } };
    render(
      wrap(
        <ProfilePolicyEditor
          policy={policy}
          canEdit
          canApply={false}
          onReload={vi.fn()}
        />,
        chinese,
      ),
    );
    const messages = chinese ? zh : en;
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: messages.profilePolicy.usePreferredNames,
      }),
    );
    expect(screen.getByRole("status").textContent).toContain(
      messages.approvals.queuedBody,
    );
    expect(
      screen
        .getByRole<HTMLAnchorElement>("link", {
          name: messages.approvals.viewRequest,
        })
        .getAttribute("href"),
    ).toBe("/admin/approvals?request=request-1");
    expect(
      screen.getByRole("button", { name: messages.approvals.requestAdmin }),
    ).toBeTruthy();
    expect(screen.queryByText(messages.profilePolicy.saved)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mock.invalidate).not.toHaveBeenCalled();
  },
);

it.each(
  [false, true].flatMap((chinese) =>
    [
      { mode: "direct", canEdit: true, canApply: true, pending: false },
      { mode: "proposal", canEdit: true, canApply: false, pending: false },
      { mode: "read-only", canEdit: false, canApply: false, pending: false },
      { mode: "saving", canEdit: true, canApply: true, pending: true },
    ].map((mode) => ({ ...mode, chinese, locale: chinese ? "zh" : "en" })),
  ),
)(
  "contains the Names and Grades legend locally in $locale/$mode",
  async ({ chinese, canEdit, canApply, pending }) => {
    mock.pending = pending;
    const messages = chinese ? zh : en;
    render(
      wrap(
        <ProfilePolicyEditor
          policy={policy}
          canEdit={canEdit}
          canApply={canApply}
          onReload={mock.refetch}
        />,
        chinese,
      ),
    );
    const fieldset = screen.getByRole("group", {
      name: messages.profilePolicy.title,
    });
    const legend = within(fieldset).getByText(messages.profilePolicy.title, {
      selector: "legend",
    });
    const grades = within(fieldset).getByRole("group", {
      name: messages.profilePolicy.offeredGrades,
    });
    const gradeLegend = within(grades).getByText(
      messages.profilePolicy.offeredGrades,
      { selector: "legend" },
    );
    expect(legend.parentElement).toBe(fieldset);
    expect(legend.closest("[hidden], [aria-hidden='true']")).toBeNull();
    expect(fieldset.matches(":disabled")).toBe(!canEdit || pending);
    expect(
      within(fieldset).getByRole("checkbox", {
        name: messages.profilePolicy.usePreferredNames,
      }),
    ).toBeTruthy();
    expect(
      within(fieldset).getByRole("checkbox", {
        name: messages.profilePolicy.showAlternateNames,
      }),
    ).toBeTruthy();
    for (const checkbox of within(fieldset).getAllByRole("checkbox"))
      expect(checkbox.matches(":disabled")).toBe(!canEdit || pending);

    // Compile the real utilities and find the closest positioned ancestor.
    // JSDOM proves this local contract; native checks own document/header geometry.
    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    stylesheet.textContent = compiler.build(
      [fieldset, legend, gradeLegend].flatMap((node) => [...node.classList]),
    );
    document.head.append(stylesheet);
    try {
      const style = getComputedStyle(legend);
      expect(style.position).toBe("absolute");
      expect(style.width).toBe("1px");
      expect(style.height).toBe("1px");
      expect(style.overflow).toBe("hidden");
      expect(style.display).not.toBe("none");
      expect(style.visibility).not.toBe("hidden");
      let owner = legend.parentElement;
      while (
        owner &&
        !/^(relative|absolute|fixed|sticky)$/.test(
          getComputedStyle(owner).position,
        )
      )
        owner = owner.parentElement;
      expect(owner).toBe(fieldset);
      const gradeStyle = getComputedStyle(gradeLegend);
      expect(gradeStyle.position).not.toBe("absolute");
      expect(gradeStyle.display).not.toBe("none");
      expect(gradeStyle.visibility).not.toBe("hidden");
      expect(
        screen.getByRole("group", { name: messages.profilePolicy.title }),
      ).toBe(fieldset);
      expect(
        within(fieldset).getByRole("group", {
          name: messages.profilePolicy.offeredGrades,
        }),
      ).toBe(grades);
    } finally {
      stylesheet.remove();
    }
    expect(mock.mutate).not.toHaveBeenCalled();
  },
);

it("invalidates roster, workspace, and sessionPlanning caches after saving profile policy (#1218)", async () => {
  render(
    wrap(<ProfilePolicyEditor policy={policy} canEdit onReload={vi.fn()} />),
  );
  await act(async () => {
    await mock.setProfilePolicyOnSuccess?.({
      ...policy,
      usePreferredNames: true,
    });
  });
  for (const spy of Object.values(mock.invalidateTargets)) {
    expect(spy).toHaveBeenCalledTimes(1);
  }
});

it("emits zero duplicate StatusToasts for queued approvals and save errors and localizes errors in zh (#1431)", () => {
  mock.error = { message: "Queued", data: { approvalId: "policy-approval-1" } };
  const view = render(
    wrap(
      <>
        <NotificationViewport />
        <ProfilePolicyEditor
          policy={policy}
          canEdit
          canApply={false}
          onReload={vi.fn()}
        />
      </>,
      true,
    ),
  );
  const toastStack = document.querySelector("[data-toast-stack]")!;
  expect(toastStack.querySelectorAll("[data-toast-tone]").length).toBe(0);
  expect(screen.getByText(zh.approvals.queuedBody)).toBeTruthy();

  mock.error = { message: "FORBIDDEN", data: { code: "FORBIDDEN" } };
  view.rerender(
    wrap(
      <>
        <NotificationViewport />
        <ProfilePolicyEditor policy={policy} canEdit onReload={vi.fn()} />
      </>,
      true,
    ),
  );
  expect(toastStack.querySelectorAll("[data-toast-tone]").length).toBe(0);
  expect(screen.getByRole("alert").textContent).toContain(
    localizeAccountError("FORBIDDEN", "zh"),
  );
  expect(screen.getByRole("alert").textContent).not.toContain("FORBIDDEN");
});
