/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import {
  AcademicDetails,
  AcademicForm,
  AcademicPanel,
} from "./academic-profile";
import type { AcademicSummary } from "~/lib/academics";

const mock = vi.hoisted(() => ({
  own: vi.fn(),
  staff: vi.fn(),
  invalidate: vi.fn(),
  historyInvalidate: vi.fn(),
  refresh: vi.fn(),
  staffQuery: vi.fn(),
  selfQuery: vi.fn(),
  error: null as null | {
    message: string;
    data: { code?: string; approvalId?: string };
  },
  queryError: null as null | { message: string; data?: { code?: string } },
  historyError: null as null | { message: string; data?: { code?: string } },
  role: "STUDENT",
  version: 3,
  policyLoaded: true,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mock.refresh }),
}));
vi.mock("~/trpc/react", () => {
  const summary = {
    status: "REPORTED",
    gradeLevel: 10,
    rawGrade: null,
    schoolYear: "26-27",
    confirmedAt: null,
    needsConfirmation: true,
    expectedGraduationYear: 2029,
  };
  const data = () => ({
    academic: summary,
    profileVersion: mock.version,
    currentSchoolYear: "26-27",
    role: mock.role,
  });
  const query = (staff: boolean) => ({
    useQuery: (_input: unknown, options: { enabled: boolean }) => {
      (staff ? mock.staffQuery : mock.selfQuery)(options);
      return {
        data: mock.queryError ? undefined : { ...data(), history: [] },
        error: mock.queryError,
        isLoading: false,
        refetch: async () => ({ data: data() }),
      };
    },
  });
  const mutation = (staff: boolean) => ({
    useMutation: (options: { onSuccess: () => Promise<void> }) => ({
      error: mock.error,
      isPending: false,
      reset: vi.fn(),
      mutate: (input: unknown) => {
        (staff ? mock.staff : mock.own)(input);
        if (!mock.error) void options.onSuccess();
      },
    }),
  });
  const invalidator = { invalidate: mock.invalidate };
  return {
    api: {
      program: {
        profilePolicy: {
          useQuery: () => ({
            data: mock.policyLoaded
              ? {
                  requireLatinNames: false,
                  offeredGrades: Array.from({ length: 12 }, (_, i) => i + 1),
                  currentSchoolYear: "26-27",
                }
              : undefined,
            refetch: async () => ({ data: {} }),
          }),
        },
      },
      useUtils: () => ({
        account: { me: invalidator, academicHistory: invalidator },
        admin: {
          accountAcademics: invalidator,
          accounts: invalidator,
          tutors: invalidator,
          tutees: invalidator,
        },
        tutor: { me: invalidator, myProfile: invalidator },
        tutorDetails: invalidator,
        tuteeHistory: { invalidate: mock.historyInvalidate },
      }),
      account: {
        me: query(false),
        academicHistory: {
          useQuery: () => ({
            data: mock.historyError ? undefined : [],
            error: mock.historyError,
          }),
        },
        updateAcademics: mutation(false),
      },
      admin: {
        accountAcademics: query(true),
        updateAccountAcademics: mutation(true),
      },
    },
  };
});
const academic: AcademicSummary = {
  status: "REPORTED",
  gradeLevel: 10,
  rawGrade: null,
  schoolYear: "26-27",
  confirmedAt: null,
  needsConfirmation: true,
  expectedGraduationYear: 2029,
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
  mock.queryError = null;
  mock.historyError = null;
  mock.role = "STUDENT";
  mock.version = 3;
  mock.policyLoaded = true;
});
afterEach(cleanup);

it.each([
  { chinese: false, pending: false },
  { chinese: true, pending: false },
  { chinese: false, pending: true },
  { chinese: true, pending: true },
])(
  "contains the academic legend locally (Chinese=$chinese, pending=$pending)",
  async ({ chinese, pending }) => {
    const messages = chinese ? zh : en;
    render(
      wrap(
        <AcademicForm
          snapshot={{
            academic,
            profileVersion: 3,
            currentSchoolYear: "26-27",
          }}
          pending={pending}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />,
        chinese,
      ),
    );
    const fieldset = screen.getByRole<HTMLFieldSetElement>("group", {
      name: messages.academics.edit,
    });
    const legend = screen.getByText(messages.academics.edit, {
      selector: "legend",
    });
    expect(legend.parentElement).toBe(fieldset);
    expect(fieldset.disabled).toBe(pending);
    expect(fieldset.getAttribute("aria-busy")).toBe(String(pending));
    expect(
      screen.getByLabelText(messages.academics.status).matches(":disabled"),
    ).toBe(pending);

    // Exercise installed utilities and local containment. JSDOM does not
    // establish document scroll geometry; real-page verification covers that.
    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    stylesheet.textContent = compiler.build([
      ...fieldset.classList,
      ...legend.classList,
    ]);
    document.head.append(stylesheet);
    try {
      expect(getComputedStyle(fieldset).position).toBe("relative");
      const style = getComputedStyle(legend);
      expect(style.position).toBe("absolute");
      expect(style.width).toBe("1px");
      expect(style.height).toBe("1px");
      expect(style.overflow).toBe("hidden");
      expect(style.clipPath).toBe("inset(50%)");
      let owner = legend.parentElement;
      while (
        owner &&
        !/^(relative|absolute|fixed|sticky)$/.test(
          getComputedStyle(owner).position,
        )
      )
        owner = owner.parentElement;
      expect(owner).toBe(fieldset);
      expect(screen.getByRole("group", { name: messages.academics.edit })).toBe(
        fieldset,
      );
    } finally {
      stylesheet.remove();
    }
  },
);

it.each([false, true])(
  "shows grade, reference, graduation and stale confirmation together (Chinese=%s)",
  (chinese) => {
    render(wrap(<AcademicDetails academic={academic} />, chinese));
    expect(screen.getByText(chinese ? "10 年级" : "Grade 10")).toBeTruthy();
    expect(
      screen.getByText(chinese ? "26-27 学年" : "School year 26-27"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        chinese ? "预计毕业年份：2029" : "Expected graduation: 2029",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText((chinese ? zh : en).academics.needsConfirmation),
    ).toBeTruthy();
  },
);

it.each([false, true])(
  "can omit the roster reference year while keeping graduation and review warnings (Chinese=%s)",
  (chinese) => {
    render(
      wrap(
        <AcademicDetails academic={academic} showSchoolYear={false} />,
        chinese,
      ),
    );
    expect(screen.getByText(chinese ? "10 年级" : "Grade 10")).toBeTruthy();
    expect(
      screen.queryByText(chinese ? "26-27 学年" : "School year 26-27"),
    ).toBeNull();
    expect(
      screen.getByText(
        chinese ? "预计毕业年份：2029" : "Expected graduation: 2029",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText((chinese ? zh : en).academics.needsConfirmation),
    ).toBeTruthy();
  },
);

it.each([null, 10])(
  "preserves raw unknown reports, including migrated numeric grades (%s)",
  (gradeLevel) => {
    render(
      wrap(
        <AcademicDetails
          academic={{
            ...academic,
            status: "UNKNOWN",
            gradeLevel,
            rawGrade: "Year 10 / IB",
            expectedGraduationYear: null,
          }}
        />,
      ),
    );
    expect(screen.getByText(en.academics.unknown)).toBeTruthy();
    expect(screen.getByText("Original report: Year 10 / IB")).toBeTruthy();
    expect(screen.getByText(en.academics.graduationUnknown)).toBeTruthy();
  },
);

it("makes missing and not-applicable data explicit without a graduation guess", () => {
  const view = render(wrap(<AcademicDetails />));
  expect(screen.getByText(en.academics.unknown)).toBeTruthy();
  view.rerender(
    wrap(
      <AcademicDetails
        academic={{
          ...academic,
          status: "NOT_APPLICABLE",
          gradeLevel: null,
          schoolYear: null,
          expectedGraduationYear: null,
          needsConfirmation: false,
        }}
      />,
    ),
  );
  expect(screen.getByText(en.academics.notApplicable)).toBeTruthy();
  expect(screen.queryByText(en.academics.needsConfirmation)).toBeNull();
});

it.each([false, true])(
  "shows and saves graduated without a future estimate (compact=%s)",
  (compact) => {
    const save = vi.fn();
    render(
      wrap(
        <AcademicForm
          snapshot={{ academic, profileVersion: 3, currentSchoolYear: null }}
          pending={false}
          onSave={save}
          onCancel={vi.fn()}
        />,
      ),
    );
    fireEvent.change(screen.getByLabelText(en.academics.status), {
      target: { value: "GRADUATED" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "GRADUATED",
        gradeLevel: null,
        schoolYear: null,
        rawGrade: null,
      }),
    );
    cleanup();
    render(
      wrap(
        <AcademicDetails
          academic={{
            ...academic,
            status: "GRADUATED",
            gradeLevel: null,
            schoolYear: null,
            expectedGraduationYear: null,
            needsConfirmation: false,
          }}
          compact={compact}
        />,
      ),
    );
    expect(screen.getByText(en.academics.graduated)).toBeTruthy();
    expect(screen.queryByText(en.academics.graduationUnknown)).toBeNull();
    // Graduated is an explicit academic status, never an uncertain roster grade.
    expect(screen.queryByText(en.academics.rosterUnknown)).toBeNull();
    expect(screen.queryByText(en.academics.rosterNeedsConfirmation)).toBeNull();
  },
);

it.each([false, true])(
  "uses one review indicator for uncertain grades (Chinese=%s)",
  (chinese) => {
    const messages = chinese ? zh : en;
    const scenarios: (AcademicSummary | undefined)[] = [
      undefined,
      academic, // A reported grade awaiting reconfirmation must not look confirmed.
      { ...academic, status: "UNKNOWN", rawGrade: "11", gradeLevel: null },
      {
        ...academic,
        status: "UNKNOWN",
        rawGrade: "IB year 1",
        needsConfirmation: false,
      },
    ];
    const view = render(wrap(<AcademicDetails compact />, chinese));
    for (const value of scenarios) {
      view.rerender(
        wrap(<AcademicDetails academic={value} compact />, chinese),
      );
      expect(
        Array.from(view.container.querySelectorAll("p"), (p) => p.textContent),
      ).toEqual([messages.academics.rosterNeedsConfirmation]);
    }
  },
);

it("retains confirmed grades and explicit not-applicable status in compact rosters", () => {
  const view = render(
    wrap(
      <AcademicDetails
        academic={{ ...academic, needsConfirmation: false }}
        compact
      />,
    ),
  );
  expect(screen.getByText("Grade 10")).toBeTruthy();
  expect(screen.getByText("Expected graduation: 2029")).toBeTruthy();
  expect(screen.queryByText(en.academics.rosterUnknown)).toBeNull();
  view.rerender(
    wrap(
      <AcademicDetails
        academic={{
          ...academic,
          status: "NOT_APPLICABLE",
          gradeLevel: null,
          schoolYear: null,
          expectedGraduationYear: null,
          needsConfirmation: false,
        }}
        compact
      />,
    ),
  );
  expect(screen.getByText(en.academics.notApplicable)).toBeTruthy();
  expect(screen.queryByText(en.academics.rosterNeedsConfirmation)).toBeNull();
});

it("uses the program year and offered grades while preserving the draft's original version", () => {
  const save = vi.fn();
  const snapshot = {
    academic,
    profileVersion: 3,
    currentSchoolYear: "27-28",
    offeredGrades: [1, 9, 12],
  };
  const view = render(
    wrap(
      <AcademicForm
        snapshot={snapshot}
        pending={false}
        onSave={save}
        onCancel={vi.fn()}
      />,
    ),
  );
  expect(screen.getByRole("option", { name: "Grade 1" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Grade 12" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "Grade 8" })).toBeNull();
  expect(
    screen.queryByRole("textbox", { name: en.academics.schoolYear }),
  ).toBeNull();
  // The legacy grade remains visible, and clicking Confirm highlights the select without saving.
  const confirmButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.academics.confirm,
  });
  expect(confirmButton.disabled).toBe(false);
  fireEvent.click(confirmButton);
  expect(save).not.toHaveBeenCalled();
  expect(
    screen.getByLabelText(en.academics.grade).getAttribute("aria-invalid"),
  ).toBe("true");
  fireEvent.change(screen.getByLabelText(en.academics.grade), {
    target: { value: "9" },
  });
  expect(
    screen.getByLabelText(en.academics.grade).getAttribute("aria-invalid"),
  ).toBeNull();
  expect(screen.getByText("Expected graduation: 2031")).toBeTruthy();
  view.rerender(
    wrap(
      <AcademicForm
        snapshot={{
          ...snapshot,
          profileVersion: 4,
          currentSchoolYear: "28-29",
        }}
        pending={false}
        onSave={save}
        onCancel={vi.fn()}
      />,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      gradeLevel: 9,
      schoolYear: "27-28",
      expectedSchoolYear: "27-28",
      expectedProfileVersion: 3,
    }),
  );
});

it("cannot confirm a reported grade without a current program year", () => {
  const save = vi.fn();
  render(
    wrap(
      <AcademicForm
        snapshot={{ academic, profileVersion: 3, currentSchoolYear: null }}
        pending={false}
        onSave={save}
        onCancel={vi.fn()}
      />,
    ),
  );
  expect(screen.getByText(en.academics.noCurrentYear)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(save).not.toHaveBeenCalled();
});

it("unknown and not-applicable drafts clear canonical numeric grade and year", () => {
  const save = vi.fn();
  render(
    wrap(
      <AcademicForm
        snapshot={{ academic, profileVersion: 3, currentSchoolYear: null }}
        pending={false}
        onSave={save}
        onCancel={vi.fn()}
      />,
    ),
  );
  fireEvent.change(screen.getByLabelText(en.academics.status), {
    target: { value: "UNKNOWN" },
  });
  fireEvent.change(
    screen.getByLabelText(
      new RegExp(`^${en.academics.rawGrade.replace(/[()]/g, "\\$&")}`),
    ),
    { target: { value: "IB year 1" } },
  );
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "UNKNOWN",
      gradeLevel: null,
      schoolYear: null,
      rawGrade: "IB year 1",
    }),
  );
  fireEvent.change(screen.getByLabelText(en.academics.status), {
    target: { value: "NOT_APPLICABLE" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "NOT_APPLICABLE",
      gradeLevel: null,
      schoolYear: null,
      rawGrade: null,
    }),
  );
});

it.each(["STUDENT", "TUTOR", "CREW", "ADMIN", "VIEWER"])(
  "supports self-service without enabling staff queries for %s",
  async (role) => {
    mock.role = role;
    render(wrap(<AcademicPanel />));
    expect(mock.staffQuery).toHaveBeenLastCalledWith({ enabled: false });
    fireEvent.click(screen.getByRole("button", { name: en.academics.review }));
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
    expect(mock.own).toHaveBeenCalledWith(
      expect.objectContaining({ expectedProfileVersion: 3 }),
    );
    expect(mock.staff).not.toHaveBeenCalled();
    await waitFor(() => expect(mock.refresh).toHaveBeenCalledOnce());
    expect(mock.invalidate).toHaveBeenCalledTimes(9);
    expect(mock.historyInvalidate).toHaveBeenCalledOnce();
  },
);

it("staff corrections target the selected account and coordinator proposals do not claim a save", () => {
  mock.error = { message: "Queued", data: { approvalId: "proposal-1" } };
  render(wrap(<AcademicPanel userId="target-user" />));
  expect(mock.selfQuery).toHaveBeenLastCalledWith({ enabled: false });
  fireEvent.click(screen.getByRole("button", { name: en.academics.review }));
  fireEvent.change(
    screen.getByLabelText(new RegExp(`^${en.academics.reason}`)),
    { target: { value: "Verified transcript correction" } },
  );
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(mock.staff).toHaveBeenCalledWith(
    expect.objectContaining({
      userId: "target-user",
      reason: "Verified transcript correction",
    }),
  );
  expect(screen.getByText(en.academics.requested)).toBeTruthy();
  expect(screen.queryByText(en.academics.saved)).toBeNull();
});

it("keeps a stale draft visible with an explicit reload action", () => {
  mock.error = { message: "Conflict", data: { code: "CONFLICT" } };
  render(wrap(<AcademicPanel />));
  fireEvent.click(screen.getByRole("button", { name: en.academics.review }));
  fireEvent.change(screen.getByLabelText(en.academics.grade), {
    target: { value: "8" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
  expect(screen.getByRole("alert").textContent).toBe(en.academics.conflict);
  expect(
    screen.getByRole("button", { name: en.academics.reload }),
  ).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLSelectElement>(en.academics.grade).value,
  ).toBe("8");
  expect(mock.invalidate).not.toHaveBeenCalled();
});

it("waits for the current policy before capturing an academic draft", () => {
  mock.policyLoaded = false;
  render(wrap(<AcademicPanel />));
  const edit = screen.getByRole<HTMLButtonElement>("button", {
    name: en.academics.review,
  });
  expect(edit.disabled).toBe(true);
  fireEvent.click(edit);
  expect(screen.queryByLabelText(en.academics.grade)).toBeNull();
});

it("keeps the related account action inside Academic Details alongside its independent editor", () => {
  render(
    wrap(<AcademicPanel actions={<button>Report school transfer</button>} />),
  );
  const transfer = screen.getByRole("button", {
    name: "Report school transfer",
  });
  expect(transfer.closest("section")?.textContent).toContain(
    en.academics.title,
  );
  fireEvent.click(screen.getByRole("button", { name: en.academics.review }));
  expect(screen.getByLabelText(en.academics.grade)).toBeTruthy();
  expect(transfer.isConnected).toBe(true);
  expect(mock.own).not.toHaveBeenCalled();
});

it("localizes query and academicHistory errors and raw tRPC codes in zh", () => {
  mock.queryError = {
    message: "FORBIDDEN",
    data: { code: "FORBIDDEN" },
  };
  const view = render(wrap(<AcademicPanel />, true));
  const queryAlert = screen.getByRole("alert");
  expect(queryAlert.textContent).toContain("你没有权限执行此操作。");
  expect(
    screen.getByRole("button", { name: zh.uiPatterns.retry }),
  ).toBeTruthy();

  mock.queryError = null;
  mock.historyError = {
    message: "UNAUTHORIZED",
    data: { code: "UNAUTHORIZED" },
  };
  view.rerender(wrap(<AcademicPanel />, true));
  const details = screen
    .getByText(zh.academics.history)
    .closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  const historyAlert = screen.getByRole("alert");
  expect(historyAlert.textContent).toContain("请重新登录以继续。");
  expect(
    screen.getByRole("button", { name: zh.uiPatterns.retry }),
  ).toBeTruthy();
});
