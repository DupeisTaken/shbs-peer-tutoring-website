/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { nameFieldPolicyQueries } from "~/test/name-field-policy-fixtures";
import { AccountProfileEditor } from "./account-profile-editor";
import { AccountUsernameEditor } from "./account-username-editor";
import { AcademicPanel } from "./academic-profile";
import { TutorProfileEditor } from "./tutor-profile-editor";
import { TuteeEditor } from "./tutee-editor";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./school-departure", () => ({
  SchoolDeparturePanel: () => null,
}));
vi.mock("./membership-editor", () => ({
  MembershipEditor: () => null,
}));
vi.mock("./tutor-history-link", () => ({
  TutorHistorySection: () => null,
}));
vi.mock("./tutee-history", () => ({
  TuteeHistoryLinkForm: () => null,
}));
vi.mock("./combine-records", () => ({
  CombineRecords: () => null,
}));

const state = vi.hoisted(() => ({
  updateAccountProfile: vi.fn(),
  updateAccountUsername: vi.fn(),
  updateAccountAcademics: vi.fn(),
  updateTutor: vi.fn(),
  updateTutee: vi.fn(),
  tutorsFetch: vi.fn(),
  tuteesFetch: vi.fn(),
  accountsFetch: vi.fn(),
  accountAcademics: {
    academic: {
      status: "REPORTED" as const,
      gradeLevel: 10,
      rawGrade: null,
      schoolYear: "26-27",
      expectedGraduationYear: 2029,
      confirmedAt: new Date("2026-09-01T00:00:00Z"),
      needsConfirmation: false,
    },
    profileVersion: 1,
    history: [],
  },
  staffAcademicOnSuccess: undefined as undefined | (() => Promise<void>),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      account: {
        me: { invalidate: vi.fn().mockResolvedValue(undefined) },
        academicHistory: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      admin: {
        accounts: {
          invalidate: vi.fn().mockResolvedValue(undefined),
          fetch: state.accountsFetch,
        },
        accountDetails: { invalidate: vi.fn().mockResolvedValue(undefined) },
        accountAcademics: { invalidate: vi.fn().mockResolvedValue(undefined) },
        tutors: {
          invalidate: vi.fn().mockResolvedValue(undefined),
          fetch: state.tutorsFetch,
        },
        tutees: {
          invalidate: vi.fn().mockResolvedValue(undefined),
          fetch: state.tuteesFetch,
        },
      },
      tuteeHistory: { invalidate: vi.fn().mockResolvedValue(undefined) },
      tutor: {
        me: { invalidate: vi.fn().mockResolvedValue(undefined) },
        myProfile: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      tutorDetails: { invalidate: vi.fn().mockResolvedValue(undefined) },
      tutee: { signupOptions: { invalidate: vi.fn().mockResolvedValue(undefined) } },
      studentWorkflow: {
        mine: { invalidate: vi.fn().mockResolvedValue(undefined) },
        tutorRoster: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      sessionPlanning: {
        agenda: { invalidate: vi.fn().mockResolvedValue(undefined) },
        history: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      pairingGroups: { mine: { invalidate: vi.fn().mockResolvedValue(undefined) } },
    }),
    program: {
      ...nameFieldPolicyQueries(),
      profilePolicy: {
        useQuery: () => ({
          data: {
            requireLatinNames: true,
            requireLatinLegalNames: false,
            usePreferredNames: true,
            showAlternateNames: true,
            offeredGrades: [9, 10, 11, 12],
            currentSchoolYear: "26-27",
          },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
    },
    account: {
      me: { useQuery: () => ({ data: undefined, isLoading: false, error: null }) },
      academicHistory: { useQuery: () => ({ data: [], isFetching: false }) },
      updateAcademics: {
        useMutation: () => ({
          mutate: vi.fn(),
          reset: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
    },
    admin: {
      subjects: {
        useQuery: () => ({
          data: [
            { id: "math", name: "Mathematics", active: true },
            { id: "phys", name: "Physics", active: true },
          ],
          isLoading: false,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      timeSlots: {
        useQuery: () => ({
          data: [
            { id: "slot-1", label: "Mon A", active: true },
            { id: "slot-2", label: "Tue B", active: true },
          ],
          isLoading: false,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      accountAcademics: {
        useQuery: () => ({
          data: state.accountAcademics,
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      updateAccountAcademics: {
        useMutation: (opts?: {
          onSuccess?: () => Promise<void>;
          onSettled?: () => void;
        }) => {
          state.staffAcademicOnSuccess = opts?.onSuccess;
          return {
            mutate: (input: unknown) => {
              state.updateAccountAcademics(input);
              void opts?.onSuccess?.().finally(() => opts?.onSettled?.());
            },
            reset: vi.fn(),
            isPending: false,
            error: null,
          };
        },
      },
      updateAccountProfile: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          mutate: (input: unknown) => {
            state.updateAccountProfile(input);
            opts?.onSettled?.();
          },
          reset: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
      updateAccountUsername: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          mutate: (input: unknown) => {
            state.updateAccountUsername(input);
            opts?.onSettled?.();
          },
          reset: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
      updateTutor: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          mutate: (input: unknown) => {
            state.updateTutor(input);
            opts?.onSettled?.();
          },
          mutateAsync: state.updateTutor,
          reset: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
      updateTutee: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          mutate: (input: unknown) => {
            state.updateTutee(input);
            opts?.onSettled?.();
          },
          reset: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
    },
  },
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
    {ui}
  </NextIntlClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  state.accountAcademics = {
    academic: {
      status: "REPORTED",
      gradeLevel: 10,
      rawGrade: null,
      schoolYear: "26-27",
      expectedGraduationYear: 2029,
      confirmedAt: new Date("2026-09-01T00:00:00Z"),
      needsConfirmation: false,
    },
    profileVersion: 1,
    history: [],
  };
});

afterEach(cleanup);

describe("Optimistic concurrency prevents silent overwrites across account & roster editors (#1218)", () => {
  it("AccountProfileForm atomically syncs names and version when clean, and keeps old fence when dirty", () => {
    const baseProfile = {
      userId: "u1",
      username: "alice",
      name: "Alice Smith",
      firstName: "Alice",
      lastName: "Smith",
      preferredName: null,
      legacyName: null,
      alternativeNames: null,
      profileVersion: 1,
    };
    const view = render(
      wrap(
        <AccountProfileEditor
          profile={baseProfile}
          onClose={vi.fn()}
          canApply
        />,
      ),
    );
    const firstInput = () =>
      screen.getByLabelText<HTMLInputElement>(/^First Name/);
    expect(firstInput().value).toBe("Alice");

    // Remote admin renames Alice -> Alicia at profileVersion 2 while form is clean.
    view.rerender(
      wrap(
        <AccountProfileEditor
          profile={{
            ...baseProfile,
            name: "Alicia Smith",
            firstName: "Alicia",
            profileVersion: 2,
          }}
          onClose={vi.fn()}
          canApply
        />,
      ),
    );
    // Displayed field AND fence both adopt v2 ("Alicia"), never pairing stale "Alice" with v2.
    expect(firstInput().value).toBe("Alicia");
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.save }),
    );
    expect(state.updateAccountProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: "Alicia",
        expectedProfileVersion: 2,
      }),
    );

    // Once the user dirties the form, a later version bump MUST NOT advance expectedProfileVersion.
    state.updateAccountProfile.mockClear();
    fireEvent.change(firstInput(), { target: { value: "Alina" } });
    view.rerender(
      wrap(
        <AccountProfileEditor
          profile={{
            ...baseProfile,
            name: "Alison Smith",
            firstName: "Alison",
            profileVersion: 3,
          }}
          onClose={vi.fn()}
          canApply
        />,
      ),
    );
    expect(firstInput().value).toBe("Alina");
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.save }),
    );
    expect(state.updateAccountProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: "Alina",
        expectedProfileVersion: 2,
      }),
    );
  });

  it("AccountUsernameEditor atomically adopts updated username with newer version when clean", () => {
    const view = render(
      wrap(
        <AccountUsernameEditor
          userId="u1"
          username="oldhandle"
          profileVersion={1}
        />,
      ),
    );
    const usernameInput = () =>
      screen.getByRole<HTMLInputElement>("textbox", {
        name: en.accountProfile.username,
      });
    expect(usernameInput().value).toBe("oldhandle");

    // Remote admin changes username to "remotehandle" at version 2 while form is clean.
    view.rerender(
      wrap(
        <AccountUsernameEditor
          userId="u1"
          username="remotehandle"
          profileVersion={2}
        />,
      ),
    );
    // Input displays "remotehandle" alongside version 2 (cannot silently overwrite with "oldhandle").
    expect(usernameInput().value).toBe("remotehandle");
    fireEvent.change(
      screen.getByRole("textbox", {
        name: new RegExp(`^${en.actionReview.reasonLabel}`),
      }),
      { target: { value: "Confirm handle" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.saveUsername }),
    );
    expect(state.updateAccountUsername).toHaveBeenCalledWith({
      userId: "u1",
      username: "remotehandle",
      expectedProfileVersion: 2,
      reason: "Confirm handle",
    });
  });

  it("AcademicPanel.beginEdit always pairs data.academic with its own data.profileVersion", async () => {
    // Cached accountAcademics is still at v1 (Grade 10) even when parent account is at v5.
    state.accountAcademics.profileVersion = 1;
    render(wrap(<AcademicPanel userId="u1" canApply />));
    fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
    fireEvent.change(
      screen.getByRole("textbox", { name: new RegExp(`^${en.academics.reason}`) }),
      { target: { value: "Confirm grade" } },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
    });
    expect(state.updateAccountAcademics).toHaveBeenCalledWith(
      expect.objectContaining({
        gradeLevel: 10,
        expectedProfileVersion: 1,
      }),
    );
  });

  it("TutorProfileForm.syncAfterAcademicSave syncs all fields + draftKey when clean, and aborts if user types mid-fetch", async () => {
    const t1 = new Date("2026-10-01T10:00:00Z");
    const t2 = new Date("2026-10-01T10:05:00Z");
    const t3 = new Date("2026-10-01T10:10:00Z");
    const baseRow = {
      id: "tutor-1",
      englishName: "Alice Smith",
      firstName: "Alice",
      lastName: "Smith",
      preferredName: null,
      legacyName: null,
      alternativeNames: null,
      email: "alice@example.test",
      username: "alice",
      gradeLevel: 10,
      academicallyGraduated: false,
      historicalGrade: false,
      status: "ACTIVE" as const,
      updatedAt: t1,
      user: {
        id: "u1",
        email: "alice@example.test",
        profileVersion: 1,
      },
    };

    // Case 1: clean form adopts remote edits to names, status, email, AND updatedAt together.
    state.tutorsFetch.mockResolvedValueOnce([
      {
        ...baseRow,
        englishName: "Alicia Smith",
        firstName: "Alicia",
        status: "PENDING" as const,
        updatedAt: t2,
        user: {
          id: "u1",
          email: "alicia@example.test",
          profileVersion: 2,
        },
      },
    ]);

    render(
      wrap(
        <TutorProfileEditor
          row={baseRow as never}
          onClose={vi.fn()}
          canApply
        />,
      ),
    );

    // Trigger academic save inside the dialog -> invokes syncAfterAcademicSave().
    fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
    fireEvent.change(
      screen.getByRole("textbox", { name: new RegExp(`^${en.academics.reason}`) }),
      { target: { value: "Grade confirmed" } },
    );
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));

    await waitFor(() => {
      expect(
        screen.getByLabelText<HTMLInputElement>(/^First Name/).value,
      ).toBe("Alicia");
    });
    expect(
      screen.getByLabelText<HTMLInputElement>(
        new RegExp(`^${en.admin.tutors.colEmail}`),
      ).value,
    ).toBe("alicia@example.test");
    expect(
      screen.getByLabelText<HTMLSelectElement>(en.admin.tutors.colStatus).value,
    ).toBe("PENDING");

    // Case 2: user starts typing in First Name WHILE syncAfterAcademicSave fetch is in flight.
    let resolveFetch!: (rows: unknown[]) => void;
    state.tutorsFetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
    fireEvent.change(
      screen.getByRole("textbox", { name: new RegExp(`^${en.academics.reason}`) }),
      { target: { value: "Second confirmation" } },
    );
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));

    await waitFor(() => expect(state.tutorsFetch).toHaveBeenCalledTimes(2));
    // User types while fetch is still pending.
    fireEvent.change(screen.getByLabelText(/^First Name/), {
      target: { value: "TypedMidFetch" },
    });

    await act(async () => {
      resolveFetch([
        {
          ...baseRow,
          englishName: "RemoteOverwrite Smith",
          firstName: "RemoteOverwrite",
          status: "PENDING" as const,
          updatedAt: t3,
          user: { id: "u1", email: "remote@example.test", profileVersion: 3 },
        },
      ]);
    });

    // User's typed value is preserved AND expectedUpdatedAt stays at t2 (not silently bumped to t3).
    expect(screen.getByLabelText<HTMLInputElement>(/^First Name/).value).toBe(
      "TypedMidFetch",
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.save }),
    );
    expect(state.updateTutor).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: "TypedMidFetch",
        expectedUpdatedAt: t2,
      }),
    );
  });

  it("TuteeProfileForm.syncAfterAcademicSave remounts uncontrolled inputs + updates fence when clean, and aborts on mid-fetch edits", async () => {
    const t1 = new Date("2026-10-01T10:00:00Z");
    const t2 = new Date("2026-10-01T10:05:00Z");
    const t3 = new Date("2026-10-01T10:10:00Z");
    const baseRow = {
      id: "tutee-1",
      englishName: "Bob Lee",
      firstName: "Bob",
      lastName: "Lee",
      preferredName: null,
      legacyName: null,
      alternativeNames: null,
      email: "bob@example.test",
      phone: "111-1111",
      preferredContact: "Email",
      notes: "Original note",
      gradeLevel: "10",
      academicallyGraduated: false,
      historicalGrade: false,
      historical: false,
      enrollmentCorrection: null,
      status: "UNMATCHED" as const,
      firstChoiceId: "math",
      secondChoiceId: null,
      availabilities: [{ slot: { id: "slot-1" } }],
      updatedAt: t1,
      user: {
        id: "u2",
        email: "bob@example.test",
        profileVersion: 1,
      },
      owner: null,
    };

    state.tuteesFetch.mockResolvedValueOnce([
      {
        ...baseRow,
        englishName: "Robert Lee",
        firstName: "Robert",
        phone: "999-9999",
        notes: "Remote note",
        firstChoiceId: "phys",
        availabilities: [{ slot: { id: "slot-2" } }],
        updatedAt: t2,
        user: { id: "u2", email: "bob@example.test", profileVersion: 2 },
      },
    ]);

    render(wrap(<TuteeEditor row={baseRow as never} onClose={vi.fn()} canApply />));

    fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
    fireEvent.change(
      screen.getByRole("textbox", { name: new RegExp(`^${en.academics.reason}`) }),
      { target: { value: "Grade confirmed" } },
    );
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));

    // Uncontrolled inputs (phone, notes, firstChoice, availability checkboxes) AND names all sync!
    await waitFor(() => {
      expect(
        screen.getByLabelText<HTMLInputElement>(en.profileCorrection.phone).value,
      ).toBe("999-9999");
    });
    expect(
      screen.getByLabelText<HTMLInputElement>(/^First Name/).value,
    ).toBe("Robert");
    expect(
      screen.getByLabelText<HTMLTextAreaElement>(en.profileCorrection.notes).value,
    ).toBe("Remote note");
    expect(
      screen.getByLabelText<HTMLSelectElement>(en.profileCorrection.first).value,
    ).toBe("phys");
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Tue B" }).checked,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: "Mon A" }).checked,
    ).toBe(false);

    // Mid-fetch edit in an uncontrolled field (notes) aborts sync and keeps t2 fence.
    let resolveFetch!: (rows: unknown[]) => void;
    state.tuteesFetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
    fireEvent.change(
      screen.getByRole("textbox", { name: new RegExp(`^${en.academics.reason}`) }),
      { target: { value: "Another grade check" } },
    );
    fireEvent.click(screen.getByRole("button", { name: en.academics.confirm }));
    await waitFor(() => expect(state.tuteesFetch).toHaveBeenCalledTimes(2));

    fireEvent.change(
      screen.getByLabelText(en.profileCorrection.notes),
      { target: { value: "Edited mid-fetch" } },
    );

    await act(async () => {
      resolveFetch([
        {
          ...baseRow,
          englishName: "ShouldNotClobber Lee",
          firstName: "ShouldNotClobber",
          notes: "Remote v3 note",
          updatedAt: t3,
          user: { id: "u2", email: "bob@example.test", profileVersion: 3 },
        },
      ]);
    });

    expect(
      screen.getByLabelText<HTMLTextAreaElement>(en.profileCorrection.notes).value,
    ).toBe("Edited mid-fetch");
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCorrection.save }),
    );
    expect(state.updateTutee).toHaveBeenCalledWith(
      expect.objectContaining({
        notes: "Edited mid-fetch",
        expectedUpdatedAt: t2,
      }),
    );
  });
});
