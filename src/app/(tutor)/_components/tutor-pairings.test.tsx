// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../../messages/en.json";
import zhMessages from "../../../../messages/zh.json";
import esMessages from "../../../../messages/es.json";
import jaMessages from "../../../../messages/ja.json";
import koMessages from "../../../../messages/ko.json";
import elMessages from "../../../../messages/el.json";
import deMessages from "../../../../messages/de.json";
import frMessages from "../../../../messages/fr.json";
import { type Locale } from "~/i18n/config";
import { TutorPairings } from "./tutor-pairings";
import { MergeProvider } from "./merge-context";
const state = vi.hoisted(() => ({
  confirm: vi.fn(async (_options: { message: string }) => false),
  setSlot: vi.fn(),
  remove: vi.fn(),
  recall: vi.fn(),
  error: "",
  pending: false,
  removalPending: false,
  confirmed: true,
  scheduleEffectiveFrom: null as string | null,
  programToday: "2026-12-07",
  nextEffectiveDate: "2026-12-14",
  savedGroup: false,
  sameSubject: false,
  incompleteGroup: false,
  copiedConflict: false,
  otherTerm: false,
  memberTuteeIds: [] as string[],
  name: "Sample Learner",
  username: null as string | null,
  rosterFailure: "",
  availabilityFailure: "",
  availabilityRefetch: vi.fn(),
  refetch: vi.fn(),
  selectedSlotIds: undefined as string[] | undefined,
  slots: [] as {
    id: string;
    label: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
  }[],
  workflowRows: [] as {
    pairingId: string;
    tuteeId: string;
    slots: { id: string }[];
  }[],
  customPairings: null as
    | null
    | {
        id: string;
        subject: string;
        tutees: { tuteeId: string; englishName: string }[];
      }[],
}));
vi.mock("~/app/_components/confirm-dialog", () => ({
  useDialog: () => ({ confirm: state.confirm, dialog: null }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      student: { me: { invalidate: vi.fn() } },
      studentWorkflow: { mine: { invalidate: vi.fn() } },
      pairingGroups: { mine: { invalidate: vi.fn() } },
      notification: {
        list: { invalidate: vi.fn() },
        unreadCount: { invalidate: vi.fn() },
      },
      tutor: {
        myPairings: { invalidate: vi.fn() },
        schedule: { invalidate: vi.fn() },
        myTuteeRemovalRequests: { invalidate: vi.fn() },
      },
    }),
    studentWorkflow: {
      tutorRoster: {
        useQuery: () => ({
          data: state.workflowRows,
          isSuccess: !state.rosterFailure,
          error: state.rosterFailure
            ? {
                message: "Read failed",
                data: {
                  code:
                    state.rosterFailure === "denied"
                      ? "FORBIDDEN"
                      : "INTERNAL_SERVER_ERROR",
                },
              }
            : null,
          refetch: state.refetch,
        }),
      },
    },
    tutor: {
      myPairings: {
        useQuery: () => ({
          isSuccess: true,
          refetch: state.refetch,
          data: state.customPairings
            ? state.customPairings.map((item) => ({
                id: item.id,
                termId: "term",
                groupId: null,
                group: null,
                roomMode: "AUTO",
                roomNeedsAssignment: false,
                roomVersion: 0,
                subject: item.subject,
                scheduleConfirmed: false,
                dayOfWeek: 1,
                startMin: 900,
                endMin: 960,
                room: null,
                roomId: null,
                timeSlotId: null,
                timeSlot: null,
                tutees: item.tutees.map((student) => ({
                  tuteeId: student.tuteeId,
                  tutee: {
                    englishName: student.englishName,
                    user: { username: null },
                  },
                })),
              }))
            : [
                {
                  id: "pairing",
                  termId: "term",
                  groupId: state.savedGroup ? "saved-group" : null,
                  group: state.savedGroup
                    ? { primaryPairingId: "pairing" }
                    : null,
                  roomMode: "FIXED",
                  roomNeedsAssignment: false,
                  roomVersion: 2,
                  subject: "Maths",
                  scheduleConfirmed: state.confirmed,
                  scheduleEffectiveFrom: state.scheduleEffectiveFrom,
                  dayOfWeek: 1,
                  startMin: 900,
                  endMin: 960,
                  room: { name: "A101" },
                  roomId: "room",
                  timeSlotId: "one",
                  timeSlot: null,
                  tutees: [
                    {
                      tuteeId: "tutee",
                      tutee: {
                        englishName: state.name,
                        user: { username: state.username },
                      },
                    },
                    ...(state.savedGroup && !state.incompleteGroup
                      ? state.memberTuteeIds
                          .filter((id) => id !== "tutee")
                          .map((tuteeId) => ({
                            tuteeId,
                            tutee: {
                              englishName: `Learner ${tuteeId}`,
                              user: { username: null },
                            },
                          }))
                      : []),
                  ],
                },
                {
                  id: "merge-pairing",
                  termId: state.otherTerm ? "other-term" : "term",
                  groupId: state.savedGroup ? "saved-group" : null,
                  group: state.savedGroup
                    ? { primaryPairingId: "pairing" }
                    : null,
                  roomMode: "AUTO",
                  roomNeedsAssignment: false,
                  roomVersion: 0,
                  subject:
                    state.savedGroup && !state.sameSubject
                      ? "Physics"
                      : "Maths",
                  scheduleConfirmed: true,
                  dayOfWeek: state.savedGroup ? 1 : 2,
                  startMin: 900,
                  endMin: 960,
                  room: state.savedGroup ? { name: "A101" } : null,
                  roomId: state.savedGroup ? "room" : null,
                  timeSlotId: state.copiedConflict ? null : "one",
                  timeSlot: null,
                  tutees: state.memberTuteeIds.map((tuteeId) => ({
                    tuteeId,
                    tutee: {
                      englishName:
                        tuteeId === "tutee" ? state.name : `Learner ${tuteeId}`,
                      user: { username: null },
                    },
                  })),
                },
              ],
        }),
      },
      myAvailability: {
        useQuery: () => ({
          isSuccess: !state.availabilityFailure,
          error: state.availabilityFailure
            ? {
                message: "Availability read failed",
                data: {
                  code:
                    state.availabilityFailure === "denied"
                      ? "FORBIDDEN"
                      : "INTERNAL_SERVER_ERROR",
                },
              }
            : null,
          refetch: state.availabilityRefetch,
          data: {
            selectedSlotIds: state.selectedSlotIds,
            programToday: state.programToday,
            nextEffectiveDate: state.nextEffectiveDate,
            slots: state.slots.length
              ? state.slots
              : [
                  {
                    id: "one",
                    label: "Monday",
                    dayOfWeek: 1,
                    startMin: 900,
                    endMin: 960,
                  },
                ],
          },
        }),
      },
      myTuteeRemovalRequests: {
        useQuery: () => ({
          isSuccess: true,
          refetch: state.refetch,
          data: state.removalPending
            ? [
                {
                  id: "request",
                  pairingId: "pairing",
                  tuteeId: "tutee",
                  eligibleAt: new Date("2026-10-09T00:00:00Z"),
                },
              ]
            : [],
        }),
      },
      setPairingSlot: { useMutation: () => ({ mutate: state.setSlot }) },
      requestTuteeRemoval: {
        useMutation: () => ({
          mutate: state.remove,
          isPending: state.pending,
          error: state.error ? new Error(state.error) : null,
        }),
      },
      recallTuteeRemoval: { useMutation: () => ({ mutate: state.recall }) },
    },
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.confirm.mockResolvedValue(false);
  state.error = "";
  state.pending = false;
  state.removalPending = false;
  state.confirmed = true;
  state.scheduleEffectiveFrom = null;
  state.programToday = "2026-12-07";
  state.nextEffectiveDate = "2026-12-14";
  state.savedGroup = false;
  state.sameSubject = false;
  state.incompleteGroup = false;
  state.copiedConflict = false;
  state.otherTerm = false;
  state.memberTuteeIds = [];
  state.name = "Sample Learner";
  state.username = null;
  state.rosterFailure = "";
  state.availabilityFailure = "";
  state.selectedSlotIds = undefined;
  state.slots = [];
  state.workflowRows = [];
  state.customPairings = null;
  state.availabilityRefetch.mockResolvedValue({ isSuccess: true });
});
// Exercise each real bundled catalog; default-hidden languages can be published.
const catalogs = {
  en: messages,
  zh: zhMessages,
  es: esMessages,
  ja: jaMessages,
  ko: koMessages,
  el: elMessages,
  de: deMessages,
  fr: frMessages,
} satisfies Record<Locale, typeof messages>;
const element = (active = true, locale: Locale = "en") => (
  <NextIntlClientProvider
    locale={locale}
    timeZone="Asia/Shanghai"
    messages={catalogs[locale]}
  >
    <MergeProvider>
      <TutorPairings active={active} />
    </MergeProvider>
  </NextIntlClientProvider>
);
it("places the default slot before tutee availability and preserves a named participant", () => {
  render(element());
  const select = screen.getAllByRole("combobox")[0]!;
  const participant = screen.getByText("Sample Learner");
  expect(
    select.compareDocumentPosition(participant) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
it("ranks exact mutual selections without changing the saved selection or reviewed mutation payload", async () => {
  state.slots = [
    { id: "one", label: "Original", dayOfWeek: 1, startMin: 900, endMin: 960 },
    { id: "shared", label: "Shared", dayOfWeek: 5, startMin: 900, endMin: 960 },
    {
      id: "same-clock",
      label: "Same clock",
      dayOfWeek: 5,
      startMin: 900,
      endMin: 960,
    },
  ];
  state.selectedSlotIds = ["shared"];
  state.workflowRows = [
    {
      pairingId: "pairing",
      tuteeId: "tutee",
      slots: [{ id: "shared" }, { id: "same-clock" }],
    },
  ];
  render(element());
  const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
  expect([...select.options].map((option) => option.value)).toEqual([
    "",
    "shared",
    "same-clock",
    "one",
  ]);
  expect(select.value).toBe("one");
  expect(select.options[1]?.parentElement?.getAttribute("label")).toBe(
    "Both Available",
  );
  expect(select.options[2]?.parentElement?.getAttribute("label")).toBe(
    "Other Time Slots",
  );
  expect(select.options[1]?.textContent).toBe("Shared · Fri 15:00–16:00");
  expect(select.options[2]?.textContent).toBe("Same clock · Fri 15:00–16:00");
  expect(
    screen.queryByText(
      /Choice availability|Shared by everyone|not selected by you/,
    ),
  ).toBeNull();
  expect(state.setSlot).not.toHaveBeenCalled();
  state.confirm.mockResolvedValue(true);
  fireEvent.change(select, { target: { value: "shared" } });
  await waitFor(() =>
    expect(state.setSlot).toHaveBeenCalledExactlyOnceWith({
      pairingId: "pairing",
      slotId: "shared",
      expectedRoomVersion: 2,
    }),
  );
});
it("keeps an inactive linked schedule visible and puts incomplete or nonmatching availability in Other Time Slots", () => {
  state.slots = [
    { id: "new", label: "Published", dayOfWeek: 1, startMin: 900, endMin: 960 },
  ];
  state.selectedSlotIds = ["new"];
  state.workflowRows = [{ pairingId: "pairing", tuteeId: "tutee", slots: [] }];
  const view = render(element());
  const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
  expect(select.value).toBe("one");
  expect(select.selectedOptions[0]?.textContent).toContain(
    "Current linked slot (not published)",
  );
  expect(select.selectedOptions[0]?.disabled).toBe(true);
  expect(screen.queryByRole("group", { name: "Both Available" })).toBeNull();
  expect(select.options[2]?.parentElement?.getAttribute("label")).toBe(
    "Other Time Slots",
  );
  state.slots.push({
    id: "other",
    label: "Other",
    dayOfWeek: 2,
    startMin: 900,
    endMin: 960,
  });
  state.workflowRows[0]!.slots = [{ id: "other" }];
  view.rerender(element());
  expect(screen.queryByRole("group", { name: "Both Available" })).toBeNull();
  expect(state.setSlot).not.toHaveBeenCalled();
});
it.each([
  ["en", "Both Available", "Other Time Slots", "Mon"],
  ["zh", "双方均有空", "其他时段", "周一"],
  ["es", "Ambos disponibles", "Otras franjas horarias", "lun"],
  ["ja", "双方が対応可能", "その他の時間帯", "月"],
  ["ko", "모두 가능한 시간", "기타 시간대", "월"],
  ["el", "Κοινή διαθεσιμότητα", "Άλλες χρονικές ζώνες", "Δευ"],
  ["de", "Beide verfügbar", "Andere Zeitfenster", "Mo"],
  ["fr", "Disponibilités communes", "Autres créneaux horaires", "lun."],
] as const)(
  "shows concise localized slot groups in %s without repeated guidance",
  (locale, both, _other, day) => {
    state.selectedSlotIds = ["one"];
    state.workflowRows = [
      { pairingId: "pairing", tuteeId: "tutee", slots: [{ id: "one" }] },
    ];
    render(element(true, locale));
    const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
    expect(select.querySelector("optgroup")?.label).toBe(both);
    expect(select.options[1]?.textContent).toBe(`Monday · ${day} 15:00–16:00`);
    expect(select.querySelectorAll("optgroup")).toHaveLength(1);
    // The other independent assignment cannot take the primary's occupied time.
    expect(
      screen
        .getAllByRole<HTMLSelectElement>("combobox")[1]!
        .querySelector("optgroup")?.label,
    ).toBe(catalogs[locale].tutor.pairings.ranking.unavailable);
    expect(select.hasAttribute("aria-describedby")).toBe(false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.setSlot).not.toHaveBeenCalled();
  },
);
it.each(["roster", "availability", "missingTutor", "missingTutee"])(
  "never calls a slot shared after %s availability becomes unknown",
  (failure) => {
    state.selectedSlotIds = ["one"];
    state.workflowRows = [
      { pairingId: "pairing", tuteeId: "tutee", slots: [{ id: "one" }] },
    ];
    const view = render(element());
    const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
    expect(select.querySelector("optgroup")?.label).toBe("Both Available");
    if (failure === "roster") state.rosterFailure = "transport";
    if (failure === "availability") state.availabilityFailure = "transport";
    if (failure === "missingTutor") state.selectedSlotIds = [];
    if (failure === "missingTutee") state.workflowRows = [];
    view.rerender(element());
    expect(select.querySelector("optgroup")?.label).toBe("Other Time Slots");
    expect(select.value).toBe("one");
    expect(select.options[1]?.textContent).toBe("Monday · Mon 15:00–16:00");
    expect(state.setSlot).not.toHaveBeenCalled();
  },
);
it("recomputes saved-group ranking from every distinct current member tutee when roster availability and assignments refresh, without writes", () => {
  state.savedGroup = true;
  // Both learners have all selected subjects. The group-wide denominator
  // deduplicates their repeated subject rows.
  state.memberTuteeIds = ["tutee", "second"];
  state.slots = [
    { id: "one", label: "Original", dayOfWeek: 1, startMin: 900, endMin: 960 },
    {
      id: "primary-only",
      label: "Earlier option",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
    },
    {
      id: "full",
      label: "Later option",
      dayOfWeek: 5,
      startMin: 900,
      endMin: 960,
    },
  ];
  state.selectedSlotIds = ["primary-only", "full"];
  state.workflowRows = [
    {
      pairingId: "pairing",
      tuteeId: "tutee",
      slots: [{ id: "primary-only" }, { id: "full" }],
    },
    {
      pairingId: "merge-pairing",
      tuteeId: "tutee",
      slots: [{ id: "primary-only" }, { id: "full" }],
    },
    { pairingId: "merge-pairing", tuteeId: "second", slots: [{ id: "full" }] },
  ];
  const view = render(element());
  const selection = () => screen.getByRole<HTMLSelectElement>("combobox");
  const optionOrder = () =>
    [...selection().options].map((option) => option.value);
  const optionGroup = (slotId: string) =>
    [...selection().options]
      .find((option) => option.value === slotId)!
      .parentElement?.getAttribute("label");
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(optionOrder()).toEqual(["", "full", "primary-only", "one"]);
  expect(optionGroup("full")).toBe("Both Available");
  expect(optionGroup("primary-only")).toBe("Other Time Slots");

  // A read refresh changes only the second learner's saved availability. The
  // group's control must immediately agree on the newly mutual catalog ID.
  state.workflowRows = state.workflowRows.map((row) =>
    row.tuteeId === "second"
      ? { ...row, slots: [{ id: "primary-only" }] }
      : row,
  );
  view.rerender(element());
  expect(optionOrder()).toEqual(["", "primary-only", "full", "one"]);
  expect(optionGroup("primary-only")).toBe("Both Available");
  expect(optionGroup("full")).toBe("Other Time Slots");

  // A newly assigned member removes unanimity; a stale workflow row must stop
  // contributing once that learner drops out of the current active roster.
  state.memberTuteeIds = ["tutee", "second", "new"];
  state.workflowRows = [
    ...state.workflowRows,
    { pairingId: "merge-pairing", tuteeId: "new", slots: [{ id: "full" }] },
  ];
  view.rerender(element());
  expect(optionGroup("primary-only")).toBe("Other Time Slots");
  expect(optionGroup("full")).toBe("Other Time Slots");
  expect(screen.queryByRole("group", { name: "Both Available" })).toBeNull();
  state.memberTuteeIds = ["tutee", "new"];
  view.rerender(element());
  expect(optionGroup("full")).toBe("Both Available");
  expect(optionGroup("primary-only")).toBe("Other Time Slots");
  expect(selection().value).toBe("one");
  expect(state.confirm).not.toHaveBeenCalled();
  expect(state.setSlot).not.toHaveBeenCalled();
  expect(state.remove).not.toHaveBeenCalled();
  expect(state.recall).not.toHaveBeenCalled();
});
it.each(["learner", null])(
  "uses current account identity or localized unnamed fallback without changing saved names (%s)",
  (username) => {
    state.name = "";
    state.username = username;
    render(element(false));
    expect(
      screen.getByText(username ?? messages.participantNames.unnamed),
    ).toBeTruthy();
    expect(state.setSlot).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  },
);
it.each([
  ["en", "Mon"],
  ["zh", "周一"],
] as const)(
  "localizes %s tutor pairing schedule evidence",
  (locale, weekday) => {
    render(element(false, locale));
    expect(screen.getByText(`${weekday} 15:00–16:00`)).toBeTruthy();
  },
);

it("never exposes an unconfirmed placeholder schedule in Chinese", () => {
  state.confirmed = false;
  render(element(false, "zh"));
  expect(screen.getByText(zhMessages.scheduling.awaiting)).toBeTruthy();
  expect(screen.queryByText("周一 15:00–16:00")).toBeNull();
});
it("inactive tutors keep pairing evidence without schedule/removal/merge writes", () => {
  render(element(false));
  expect(screen.getByText("Sample Learner")).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  );
  expect(
    screen.queryByRole("button", {
      name: messages.tutor.pairings.requestRemoval,
    }),
  ).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});
it("names the changed schedule and cancel performs no write", async () => {
  render(element());
  fireEvent.change(screen.getAllByRole("combobox")[0]!, {
    target: { value: "" },
  });
  await waitFor(() => expect(state.confirm).toHaveBeenCalled());
  expect(state.confirm.mock.calls[0]?.[0].message).toContain("Maths");
  expect(state.setSlot).not.toHaveBeenCalled();
  state.confirm.mockResolvedValue(true);
  fireEvent.change(screen.getAllByRole("combobox")[0]!, {
    target: { value: "" },
  });
  await waitFor(() =>
    expect(state.setSlot).toHaveBeenCalledWith({
      pairingId: "pairing",
      slotId: null,
      expectedRoomVersion: 2,
    }),
  );
});
it("canceling removal writes nothing, while a failed confirmed request retains the reason", async () => {
  const view = render(element());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.tutor.pairings.requestRemoval,
    }),
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Moved to another class" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.pairings.removalSubmit }),
  );
  await waitFor(() => expect(state.confirm).toHaveBeenCalled());
  expect(state.remove).not.toHaveBeenCalled();
  expect(state.confirm.mock.calls[0]?.[0].message).toContain("Sample Learner");
  state.confirm.mockResolvedValue(true);
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.pairings.removalSubmit }),
  );
  await waitFor(() => expect(state.remove).toHaveBeenCalled());
  state.error = "Synthetic failure";
  view.rerender(element());
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Moved to another class",
  );
  expect(screen.getByRole("alert").textContent).toBe("Synthetic failure");
  state.pending = true;
  view.rerender(element());
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.tutor.pairings.removalCancel,
    }).disabled,
  ).toBe(true);
});
it("keeps the learner present during the recall window and permits an inactive tutor to recall", async () => {
  state.removalPending = true;
  render(element(false));
  expect(screen.getByText("Sample Learner")).toBeTruthy();
  expect(screen.queryByText(messages.tutor.pairings.removalPending)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  );
  expect(screen.getByText(messages.tutor.pairings.removalPending)).toBeTruthy();
  expect(screen.getByText(/^Recall window ends:/)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.pairings.removalRecall }),
  );
  await waitFor(() => expect(state.confirm).toHaveBeenCalled());
  expect(state.recall).not.toHaveBeenCalled();
});

it("keeps attendance entry on exact dated sessions rather than pairing merge controls", () => {
  state.savedGroup = true;
  render(element());
  expect(
    screen
      .getByRole("link", { name: messages.sessionPlanning.viewSessions })
      .getAttribute("href"),
  ).toBe("#sessions");
  expect(
    screen.queryByRole("button", { name: messages.pairingGroups.record }),
  ).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it.each(["en", "zh"] as const)(
  "keeps a grouped summary's schedule, room and distinct students readable in %s",
  (locale) => {
    state.savedGroup = true;
    state.memberTuteeIds = ["tutee", "second"];
    render(element(true, locale));
    const roster = within(
      screen.getByRole("list", {
        name: catalogs[locale].pairingGroups.combinedRoster,
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Maths + Physics" }),
    ).toBeTruthy();
    expect(screen.getByText("A101")).toBeTruthy();
    expect(
      screen.getByText(catalogs[locale].roomAllocation.room, {
        selector: "dt",
      }),
    ).toBeTruthy();
    expect(roster.getAllByRole("listitem")).toHaveLength(2);
    expect(roster.getAllByText("Sample Learner")).toHaveLength(1);
    expect(roster.getAllByText("Maths, Physics")).toHaveLength(2);
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(
      screen.getByRole("button", {
        name: catalogs[locale].pairingGroups.split,
      }),
    ).toBeTruthy();
    expect(state.setSlot).not.toHaveBeenCalled();
  },
);

it("names a single shared subject once and exposes direct student Details on the same card", () => {
  state.savedGroup = true;
  state.sameSubject = true;
  state.memberTuteeIds = ["second"];
  render(element(false));
  expect(screen.getAllByText("Maths")).toHaveLength(1);
  expect(
    screen.queryByRole("link", { name: messages.sessionPlanning.viewSessions }),
  ).toBeNull();
  expect(screen.getAllByText("Sample Learner")).toHaveLength(1);
  expect(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  ).toBeTruthy();
  expect(
    screen.getAllByRole("button", {
      name: `${messages.tablePatterns.details}: Learner second`,
    }),
  ).toHaveLength(2);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(state.setSlot).not.toHaveBeenCalled();
});

it("conceals cached Details and forgets its drafts after authoritative denial until fresh recovery", () => {
  const view = render(element());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.tutor.pairings.requestRemoval,
    }),
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Private transient reason" },
  });
  state.rosterFailure = "denied";
  view.rerender(element());
  expect(screen.queryByText("Sample Learner")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.tasks.retry }),
  );
  expect(state.refetch).toHaveBeenCalledTimes(3);
  state.rosterFailure = "transport";
  view.rerender(element());
  expect(screen.queryByText("Sample Learner")).toBeNull();
  state.rosterFailure = "";
  view.rerender(element());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Sample Learner`,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.tutor.pairings.requestRemoval,
    }),
  );
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
  expect(state.remove).not.toHaveBeenCalled();
});

it.each(["denied", "transport"])(
  "recovers a lone availability %s failure using read-only Retry",
  async (failure) => {
    const view = render(element());
    state.availabilityFailure = failure;
    view.rerender(element());
    const retryName =
      failure === "denied"
        ? messages.tutor.tasks.retry
        : messages.roomAllocation.retryRefresh;
    if (failure === "denied")
      expect(screen.queryByText("Sample Learner")).toBeNull();
    else {
      expect(screen.getByText(messages.roomAllocation.readFailed)).toBeTruthy();
      expect(
        screen.getAllByRole<HTMLSelectElement>("combobox")[0]!.disabled,
      ).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: retryName }));
    expect(state.availabilityRefetch).toHaveBeenCalledOnce();
    state.availabilityFailure = "";
    view.rerender(element());
    await waitFor(() =>
      expect(screen.getByText("Sample Learner")).toBeTruthy(),
    );
    expect(state.setSlot).not.toHaveBeenCalled();
  },
);

it("does not claim an allocation was saved when ordinary availability recovery also fails", async () => {
  state.availabilityFailure = "transport";
  state.availabilityRefetch.mockRejectedValueOnce(new Error("Still offline"));
  const view = render(element());
  fireEvent.click(
    screen.getByRole("button", { name: messages.roomAllocation.retryRefresh }),
  );
  await waitFor(() => expect(state.availabilityRefetch).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: messages.roomAllocation.retryRefresh,
      }).disabled,
    ).toBe(false),
  );
  expect(screen.getByText(messages.roomAllocation.readFailed)).toBeTruthy();
  expect(
    screen.queryByText(messages.roomAllocation.savedRefreshFailed),
  ).toBeNull();
  expect(state.setSlot).not.toHaveBeenCalled();
  state.availabilityFailure = "";
  view.rerender(element());
  fireEvent.click(
    screen.getByRole("button", { name: messages.roomAllocation.retryRefresh }),
  );
  await waitFor(() =>
    expect(state.availabilityRefetch).toHaveBeenCalledTimes(2),
  );
  await waitFor(() =>
    expect(screen.queryByText(messages.roomAllocation.readFailed)).toBeNull(),
  );
  expect(state.setSlot).not.toHaveBeenCalled();
});

it("puts copied-interval collisions in disabled Unavailable even when mutually selected and permits adjacency", async () => {
  state.copiedConflict = true;
  state.slots = [
    {
      id: "overlap",
      label: "Partial overlap",
      dayOfWeek: 2,
      startMin: 930,
      endMin: 990,
    },
    {
      id: "adjacent",
      label: "Adjacent",
      dayOfWeek: 2,
      startMin: 960,
      endMin: 1020,
    },
  ];
  state.selectedSlotIds = ["overlap", "adjacent"];
  state.workflowRows = [
    {
      pairingId: "pairing",
      tuteeId: "tutee",
      slots: [{ id: "overlap" }, { id: "adjacent" }],
    },
  ];
  render(element());
  const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
  const overlap = select.querySelector<HTMLOptionElement>(
    'option[value="overlap"]',
  )!;
  expect(overlap.parentElement?.getAttribute("label")).toBe("Unavailable");
  expect(overlap.disabled).toBe(true);
  expect(overlap.textContent).toContain("Overlaps Maths");
  const adjacent = select.querySelector<HTMLOptionElement>(
    'option[value="adjacent"]',
  )!;
  expect(adjacent.disabled).toBe(false);
  expect(adjacent.parentElement?.getAttribute("label")).toBe("Both Available");
  state.confirm.mockResolvedValue(true);
  fireEvent.change(select, { target: { value: "overlap" } });
  expect(state.confirm).not.toHaveBeenCalled();
  expect(state.setSlot).not.toHaveBeenCalled();
  fireEvent.change(select, { target: { value: "adjacent" } });
  await waitFor(() =>
    expect(state.setSlot).toHaveBeenCalledWith({
      pairingId: "pairing",
      slotId: "adjacent",
      expectedRoomVersion: 2,
    }),
  );
});

it("keeps an incomplete saved group visible and blocks scheduling and combined attendance", () => {
  state.savedGroup = true;
  state.incompleteGroup = true;
  state.memberTuteeIds = ["tutee", "second"];
  render(element());
  expect(screen.getByText(messages.pairingGroups.needsRepair)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: messages.pairingGroups.record }),
  ).toBeNull();
  expect(
    screen
      .getAllByRole<HTMLSelectElement>("combobox")
      .every((select) => select.disabled),
  ).toBe(true);
  expect(
    screen.getByRole("button", {
      name: messages.pairingGroups.repairOrSplit,
    }),
  ).toBeTruthy();
  expect(state.setSlot).not.toHaveBeenCalled();
});

it("hides combine checkboxes until Combine groups is triggered and disables combining for empty selections", () => {
  // At rest, no combine checkboxes clutter the cards.
  const view = render(element());
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.pairingGroups.confirmCombine,
    }),
  );

  // Second pairing has no tutees by default -> neither card has a compatible partner,
  // so both combine checkboxes are greyed out and the toolbar explains why.
  const checkboxes = screen.getAllByRole<HTMLInputElement>("checkbox");
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes[0]!.disabled).toBe(true);
  expect(checkboxes[1]!.disabled).toBe(true);
  expect(
    screen.getByText(messages.pairingGroups.noCompatibleGroups),
  ).toBeTruthy();

  // Give second pairing a second student on the same subject -> eligible to combine!
  state.memberTuteeIds = ["second"];
  view.rerender(element());
  const enabledBoxes = screen.getAllByRole<HTMLInputElement>("checkbox");
  expect(enabledBoxes.every((box) => !box.disabled)).toBe(true);
  fireEvent.click(enabledBoxes[0]!);
  expect(screen.getByText(messages.pairingGroups.selectMore)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.pairingGroups.combineSelected,
    }).disabled,
  ).toBe(true);

  fireEvent.click(enabledBoxes[1]!);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.pairingGroups.combineSelected,
    }).disabled,
  ).toBe(false);

  // Cancel exits combine mode and hides checkboxes again.
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.common.cancel,
    }),
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(
    screen.queryByRole("button", {
      name: messages.pairingGroups.combineSelected,
    }),
  ).toBeNull();
});

it("does not reserve a different period's copied interval when multiple legacy periods remain active", () => {
  state.otherTerm = true;
  state.slots = [
    {
      id: "overlap",
      label: "Other period time",
      dayOfWeek: 2,
      startMin: 930,
      endMin: 990,
    },
  ];
  render(element());
  const select = screen.getAllByRole<HTMLSelectElement>("combobox")[0]!;
  const option = select.querySelector<HTMLOptionElement>(
    'option[value="overlap"]',
  )!;
  expect(option.disabled).toBe(false);
  expect(option.parentElement?.getAttribute("label")).toBe("Other Time Slots");
  expect(state.setSlot).not.toHaveBeenCalled();
});

it("greys out incompatible sessions and auto-ticks companion sessions to preserve student × subject coverage", () => {
  state.customPairings = [
    {
      id: "x-a",
      subject: "Algebra",
      tutees: [{ tuteeId: "x", englishName: "Student X" }],
    },
    {
      id: "x-b",
      subject: "Biology",
      tutees: [{ tuteeId: "x", englishName: "Student X" }],
    },
    {
      id: "y-a",
      subject: "Algebra",
      tutees: [{ tuteeId: "y", englishName: "Student Y" }],
    },
    {
      id: "y-b",
      subject: "Biology",
      tutees: [{ tuteeId: "y", englishName: "Student Y" }],
    },
    {
      id: "z-a",
      subject: "Algebra",
      tutees: [{ tuteeId: "z", englishName: "Student Z" }],
    },
  ];
  render(element());
  fireEvent.click(
    screen.getByRole("button", { name: messages.pairingGroups.confirmCombine }),
  );

  const box = (label: string) =>
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: `Select ${label} to combine`,
    });

  // Initially every box can be ticked.
  for (const label of [
    "Algebra (Student X)",
    "Biology (Student X)",
    "Algebra (Student Y)",
    "Biology (Student Y)",
    "Algebra (Student Z)",
  ]) {
    expect(box(label).disabled).toBe(false);
  }

  // Ticking z(A) disables x(B) and y(B), leaving only subject-A sessions available.
  fireEvent.click(box("Algebra (Student Z)"));
  expect(box("Algebra (Student X)").disabled).toBe(false);
  expect(box("Algebra (Student Y)").disabled).toBe(false);
  expect(box("Biology (Student X)").disabled).toBe(true);
  expect(box("Biology (Student Y)").disabled).toBe(true);

  // Unticking z(A) and ticking x(A) leaves x(B), y(A), z(A) available and greys out y(B).
  fireEvent.click(box("Algebra (Student Z)"));
  fireEvent.click(box("Algebra (Student X)"));
  expect(box("Biology (Student X)").disabled).toBe(false);
  expect(box("Algebra (Student Y)").disabled).toBe(false);
  expect(box("Algebra (Student Z)").disabled).toBe(false);
  expect(box("Biology (Student Y)").disabled).toBe(true);

  // Ticking x(B) disables z(A), while ticking y(A) auto-ticks y(B).
  fireEvent.click(box("Biology (Student X)"));
  expect(box("Algebra (Student Z)").disabled).toBe(true);
  expect(box("Algebra (Student Y)").disabled).toBe(false);
  expect(box("Biology (Student Y)").disabled).toBe(false);

  fireEvent.click(box("Algebra (Student Y)"));
  expect(box("Algebra (Student Y)").checked).toBe(true);
  expect(box("Biology (Student Y)").checked).toBe(true);
  expect(screen.getByRole("status").textContent).toContain(
    "Biology (Student Y)",
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.pairingGroups.combineSelected,
    }).disabled,
  ).toBe(false);

  // Unticking y(A) cleanly auto-unticks y(B), returning to [x(A), x(B)].
  fireEvent.click(box("Algebra (Student Y)"));
  expect(box("Algebra (Student Y)").checked).toBe(false);
  expect(box("Biology (Student Y)").checked).toBe(false);
  expect(box("Algebra (Student X)").checked).toBe(true);
  expect(box("Biology (Student X)").checked).toBe(true);
});

it("explains the end-of-week effective date when changing a confirmed slot and renders the pending Starts badge", async () => {
  state.slots = [
    { id: "one", label: "Mon Block A", dayOfWeek: 1, startMin: 900, endMin: 960 },
    { id: "two", label: "Thu Block T", dayOfWeek: 4, startMin: 970, endMin: 1015 },
  ];
  state.confirmed = true;
  state.scheduleEffectiveFrom = "2026-12-14";
  state.programToday = "2026-12-07";
  state.nextEffectiveDate = "2026-12-14";

  render(element());
  expect(screen.getByText(/Starts Mon, Dec 14/)).toBeTruthy();

  fireEvent.change(screen.getAllByRole("combobox")[0]!, {
    target: { value: "two" },
  });
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.confirm.mock.calls[0]?.[0]?.message).toContain("Mon, Dec 14");
  expect(state.confirm.mock.calls[0]?.[0]?.message).toContain("remain as scheduled");

  // Past or null scheduleEffectiveFrom hides the pending badge, and first-time
  // confirmation uses the standard immediate schedule message.
  cleanup();
  state.confirm.mockClear();
  state.confirmed = false;
  state.scheduleEffectiveFrom = null;
  render(element());
  expect(screen.queryByText(/Starts Mon, Dec 14/)).toBeNull();
  fireEvent.change(screen.getAllByRole("combobox")[0]!, {
    target: { value: "two" },
  });
  await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
  expect(state.confirm.mock.calls[0]?.[0]?.message).not.toContain(
    "remain as scheduled",
  );
});
