import { participantNameLabel } from "~/app/_components/participant-name";
import { compare, type Sort } from "~/app/_components/sortable";
import { pairingEntries } from "~/lib/pairing-groups";
import { pairingScheduleSortValue } from "~/lib/pairing-schedule";
import { matchesPersonSearch } from "~/lib/person-search";
import type { WorkloadProposal } from "~/lib/tutor-workload";
import type { RouterOutputs } from "~/trpc/react";

export type PairingRow = RouterOutputs["admin"]["pairings"][number];
export type AdminTutor = RouterOutputs["admin"]["tutors"][number];
export type AdminSubject = RouterOutputs["admin"]["subjects"][number];
export type AdminTutee = RouterOutputs["admin"]["tutees"][number];
export type AdminRoom = RouterOutputs["admin"]["rooms"][number];
export type AdminTimeSlot = RouterOutputs["admin"]["timeSlots"][number];

export const PAIRING_FILTERS = ["active", "pending", "needsRoom", "all"] as const;
export type PairingFilter = (typeof PAIRING_FILTERS)[number];

export type PairingForm = {
  id: string | null;
  tutorId: string;
  roomId: string;
  roomMode: "AUTO" | "FIXED" | "NONE" | "LEGACY";
  expectedRoomVersion?: number;
  originalRoomMode?: string;
  releaseRoomToAuto: boolean;
  originalAssignment?: string;
  timeSlotId: string;
  subject: string;
  tuteeIds: string[];
};

export const EMPTY_PAIRING_FORM: PairingForm = {
  id: null,
  tutorId: "",
  roomId: "",
  roomMode: "AUTO",
  releaseRoomToAuto: false,
  timeSlotId: "",
  subject: "",
  tuteeIds: [],
};

export type PersonLike = {
  englishName: string;
  username?: string | null;
  user?: { username?: string | null } | null;
  owner?: { username?: string | null } | null;
};

export const accessDenied = (
  error: { data?: { code?: string } | null } | null,
) => error?.data?.code === "FORBIDDEN" || error?.data?.code === "UNAUTHORIZED";

export function formatCalendarDate(date: string, locale: string) {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return date;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

// Presentation reads already projected handles; selected IDs, raw search and writes remain authoritative.
export function formatPersonName(
  person: PersonLike | undefined,
  unnamedLabel: string,
  missingId?: string,
) {
  return person
    ? participantNameLabel(
        person.englishName,
        person.owner?.username ?? person.user?.username ?? person.username,
        unnamedLabel,
      )
    : (missingId ?? unnamedLabel);
}

export function assignmentKey(
  value: Pick<PairingForm, "tutorId" | "subject" | "timeSlotId" | "tuteeIds">,
) {
  return JSON.stringify([
    value.tutorId,
    value.subject,
    value.timeSlotId,
    [...value.tuteeIds].sort(),
  ]);
}

export function loadPairingForm(p: PairingRow): PairingForm {
  const value = {
    id: p.id,
    tutorId: p.tutorId,
    roomId: p.roomId ?? "",
    roomMode: p.roomMode,
    originalRoomMode: p.roomMode,
    expectedRoomVersion: p.roomVersion,
    releaseRoomToAuto: false,
    timeSlotId: p.timeSlotId ?? "",
    subject: p.subject,
    tuteeIds: p.tutees.map((entry) => entry.tuteeId),
  };
  return { ...value, originalAssignment: assignmentKey(value) };
}

// Room operations on one explicit member affect its complete reservation unit.
export function getGroupSubjects(
  pairings: readonly PairingRow[],
  p: PairingRow,
) {
  return p.groupId
    ? pairings
        .filter((member) => member.groupId === p.groupId)
        .map((member) => member.subject)
        .join(" + ")
    : undefined;
}

export function buildPairingPlan(pairings: readonly PairingRow[]) {
  // Only persisted membership forms a lesson; matching clocks never imply a group.
  const pairingsById = new Map(pairings.map((p) => [p.id, p]));
  const planEntries = pairingEntries(
    pairings.map((pairing) => ({
      ...pairing,
      // Eligibility uses live coverage; the management summary retains the full
      // authorized roster, including inactive enrollment evidence.
      tutees: pairing.tutees.filter(
        (student) => student.tutee.status !== "INACTIVE",
      ),
    })),
  );
  const groupByPairingId = new Map<string, (typeof planEntries)[number]>();
  for (const entry of planEntries) {
    if (!entry.groupId) continue;
    for (const p of entry.pairings) groupByPairingId.set(p.id, entry);
  }
  return { pairingsById, planEntries, groupByPairingId };
}

export type PairingPlan = ReturnType<typeof buildPairingPlan>;
export type PairingPlanEntry = PairingPlan["planEntries"][number];
export type PairingTableEntry = Omit<
  PairingPlanEntry,
  "primary" | "pairings"
> & {
  primary: PairingRow;
  pairings: PairingRow[];
  active: boolean;
  sharedSubject: boolean;
  sharedRoster: boolean;
};

export function buildUnassignedRooms(pairings: readonly PairingRow[]) {
  const needsKeys = new Set<string>();
  // Review the complete eligible list, independent of the visible filter. The
  // server validates versions and complete group membership before any write.
  const unassignedRooms: PairingRow[] = [];
  // The count and the visible review use the same reservation units. Explicit
  // groups list their subjects together; independent pairings stay separate.
  const unassignedReservations = new Map<string, PairingRow[]>();
  for (const p of pairings) {
    const key = p.groupId ? "group:" + p.groupId : "pairing:" + p.id;
    if (p.roomNeedsAssignment) needsKeys.add(key);
    if (
      p.scheduleConfirmed &&
      !p.room &&
      !p.roomId &&
      (p.roomMode === "AUTO" || p.roomMode === "LEGACY")
    ) {
      unassignedRooms.push(p);
      let members = unassignedReservations.get(key);
      if (!members) {
        members = [];
        unassignedReservations.set(key, members);
      }
      members.push(p);
    }
  }
  return {
    needsRoomReservations: needsKeys.size,
    unassignedRooms,
    unassignedReservations,
  };
}

export function filterPairingEntries({
  planEntries,
  pairingsById,
  pairingFilter,
  pairingSearch = "",
}: {
  planEntries: readonly PairingPlanEntry[];
  pairingsById: ReadonlyMap<string, PairingRow>;
  pairingFilter: PairingFilter;
  pairingSearch?: string;
}): PairingTableEntry[] {
  // Filter complete reservation units so a saved group's members stay together,
  // including when only one member needs a room or carries a deep link.
  const rosterKey = (p: PairingRow) =>
    JSON.stringify(
      [...new Set(p.tutees.map((student) => student.tuteeId))].sort(),
    );
  const needle = pairingSearch.trim();
  return planEntries
    .map((entry) => {
      const primary = pairingsById.get(entry.primary.id)!;
      const members = entry.pairings.map((p) => pairingsById.get(p.id)!);
      // Enrollment order does not change whether subjects share a roster.
      const primaryRosterKey = rosterKey(primary);
      return {
        ...entry,
        primary,
        pairings: members,
        // An explicit no-physical-room choice resolves the room requirement.
        active: members.every(
          (p) => p.scheduleConfirmed && (p.roomMode === "NONE" || !!p.room),
        ),
        sharedSubject: members.every((p) => p.subject === primary.subject),
        sharedRoster: members.every((p) => rosterKey(p) === primaryRosterKey),
      };
    })
    .filter((entry) => {
      switch (pairingFilter) {
        case "active":
          return entry.active;
        case "pending":
          return !entry.active;
        case "needsRoom":
          return entry.pairings.some((p) => p.roomNeedsAssignment);
        default:
          return true;
      }
    })
    .filter((entry) => {
      if (!needle) return true;
      // Match any member (tutor, tutee, subject, or room) while keeping complete saved groups intact.
      return entry.pairings.some(
        (member) =>
          matchesPersonSearch(member.tutor, needle, [
            member.subject,
            member.room?.name,
          ]) ||
          member.tutees.some((student) =>
            matchesPersonSearch(student.tutee, needle, []),
          ),
      );
    });
}

export function sortPairingEntries({
  entries,
  sort,
  locale,
  personName,
}: {
  entries: readonly PairingTableEntry[];
  sort: Pick<Sort, "key" | "dir">;
  locale: string;
  personName: (person: PersonLike | undefined, missingId?: string) => string;
}): readonly PairingTableEntry[] {
  if (sort.dir === "none") return entries;
  const entrySortValue = (entry: PairingTableEntry): string | number => {
    const p = entry.primary;
    switch (sort.key) {
      case "tutor":
        return personName(p.tutor);
      case "subject":
        return entry.sharedSubject
          ? p.subject
          : entry.pairings.map((member) => member.subject).join(" / ");
      case "when":
        return pairingScheduleSortValue(p);
      case "room":
        return p.scheduleConfirmed ? (p.room?.name ?? "") : "";
      case "tutees":
        return (entry.sharedRoster ? [p] : entry.pairings)
          .flatMap((member) =>
            member.tutees
              .map((student) => personName(student.tutee))
              .sort((a, b) => compare(a, b, locale)),
          )
          .join(" / ");
      default:
        return "";
    }
  };
  const direction = sort.dir === "asc" ? 1 : -1;
  return entries
    .map((entry, position) => ({
      entry,
      position,
      value: entrySortValue(entry),
    }))
    .sort((a, b) => {
      const unknown = Number(a.value === "") - Number(b.value === "");
      return (
        unknown ||
        compare(a.value, b.value, locale) * direction ||
        a.position - b.position
      );
    })
    .map(({ entry }) => entry);
}

export function filterAndSortPairingEntries({
  planEntries,
  pairingsById,
  pairingFilter,
  pairingSearch = "",
  sort,
  locale,
  personName,
}: {
  planEntries: readonly PairingPlanEntry[];
  pairingsById: ReadonlyMap<string, PairingRow>;
  pairingFilter: PairingFilter;
  pairingSearch?: string;
  sort: Pick<Sort, "key" | "dir">;
  locale: string;
  personName: (person: PersonLike | undefined, missingId?: string) => string;
}) {
  const entries = filterPairingEntries({
    planEntries,
    pairingsById,
    pairingFilter,
    pairingSearch,
  });
  const sortedEntries = sortPairingEntries({
    entries,
    sort,
    locale,
    personName,
  });
  return { entries, sortedEntries };
}

export function buildWorkloadProposals({
  form,
  tutees,
  originalPairing,
  selectedSlot,
  workloadsTermId,
  groupStatus,
}: {
  form: PairingForm;
  tutees: readonly AdminTutee[];
  originalPairing: PairingRow | undefined;
  selectedSlot: AdminTimeSlot | undefined;
  workloadsTermId: string | null | undefined;
  groupStatus: PairingPlanEntry["groupStatus"] | undefined;
}): WorkloadProposal[] {
  const hasCurrentRoster = form.tuteeIds.some((id) => {
    const row =
      tutees.find((person) => person.id === id) ??
      originalPairing?.tutees.find((entry) => entry.tuteeId === id)?.tutee;
    return !!row && row.status !== "INACTIVE";
  });
  return [
    {
      replacingPairingId: form.id ?? undefined,
      block:
        selectedSlot &&
        hasCurrentRoster &&
        (originalPairing?.termId ?? workloadsTermId)
          ? {
              id: form.id ?? "proposed-pairing",
              termId: originalPairing?.termId ?? workloadsTermId!,
              // Mirror the server's retained-group rule so an unchanged group
              // does not appear as an extra independent block in workload advice.
              groupId:
                originalPairing?.groupId &&
                groupStatus !== "needsRepair" &&
                originalPairing.tutorId === form.tutorId &&
                originalPairing.timeSlotId === form.timeSlotId &&
                originalPairing.roomMode === form.roomMode &&
                (form.roomMode !== "FIXED" ||
                  originalPairing.roomId === form.roomId)
                  ? originalPairing.groupId
                  : null,
              scheduleConfirmed: true,
              dayOfWeek: selectedSlot.dayOfWeek,
              startMin: selectedSlot.startMin,
              endMin: selectedSlot.endMin,
            }
          : undefined,
    },
  ];
}

export function buildPairingWritePayloads(
  form: PairingForm,
  createKey: string,
  selectedSubjectId: string | undefined,
) {
  const base = {
    ...(form.id ? {} : { clientKey: createKey }),
    tutorId: form.tutorId,
    roomId: form.roomMode === "FIXED" ? form.roomId || undefined : undefined,
    roomMode: form.roomMode === "LEGACY" ? undefined : form.roomMode,
    releaseRoomToAuto: form.releaseRoomToAuto,
    timeSlotId: form.timeSlotId,
    subject: form.subject,
    subjectId: selectedSubjectId,
    tuteeIds: form.tuteeIds,
  };
  const payload = form.id
    ? {
        ...base,
        id: form.id,
        expectedRoomVersion: form.expectedRoomVersion,
        roomId:
          form.roomMode === "LEGACY"
            ? undefined
            : form.roomMode === "FIXED"
              ? form.roomId || null
              : null,
      }
    : base;
  return { base, payload };
}

export function derivePairingEditorContext({
  form,
  pairings,
  subjects,
  timeSlots,
  tutees,
  workloadsTermId,
  groupByPairingId,
  createKey,
}: {
  form: PairingForm;
  pairings: readonly PairingRow[];
  subjects: readonly AdminSubject[];
  timeSlots: readonly AdminTimeSlot[];
  tutees: readonly AdminTutee[];
  workloadsTermId: string | null | undefined;
  groupByPairingId: ReadonlyMap<string, PairingPlanEntry>;
  createKey: string;
}) {
  const roomOnly = !!form.id && form.originalAssignment === assignmentKey(form);
  const activeSlots = timeSlots.filter(
    (s) => s.active || s.id === form.timeSlotId,
  );
  const originalPairing = pairings.find((pairing) => pairing.id === form.id);
  const retainsAssignment =
    !!originalPairing &&
    originalPairing.tutorId === form.tutorId &&
    originalPairing.subject === form.subject &&
    form.tuteeIds.every((id) =>
      originalPairing.tutees.some((row) => row.tuteeId === id),
    );
  const selectedSubject = subjects.find(
    (subject) => subject.name === form.subject,
  );
  const selectedSlot = timeSlots.find((slot) => slot.id === form.timeSlotId);
  const proposals = buildWorkloadProposals({
    form,
    tutees,
    originalPairing,
    selectedSlot,
    workloadsTermId,
    groupStatus: originalPairing
      ? groupByPairingId.get(originalPairing.id)?.groupStatus
      : undefined,
  });
  const { base, payload } = buildPairingWritePayloads(
    form,
    createKey,
    selectedSubject?.id,
  );
  const groupSubjectsText = originalPairing
    ? getGroupSubjects(pairings, originalPairing)
    : undefined;

  return {
    roomOnly,
    activeSlots,
    originalPairing,
    retainsAssignment,
    selectedSubject,
    proposals,
    base,
    payload,
    groupSubjectsText,
  };
}

