"use client";

import { useCallback, useId, useMemo, useRef, useState } from "react";
import { NextIntlClientProvider } from "next-intl";
import { ChevronDownIcon } from "~/app/_components/icons";
import { QualifiedTutorListboxPanel } from "~/app/_components/qualified-tutor-listbox-panel";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  classifyAndSortAssignmentTutors,
  formatTutorWorkloadCompact,
} from "~/lib/tutor-assignment-options";

// Inline synthetic-preview copy so this client gallery recipe never bundles
// the full `messages/*.json` catalogs into client chunks.
const GALLERY_ASSIGNMENT_MESSAGES = {
  en: {
    unqualified: "Not qualified",
    willing: "Willing",
    unwilling: "Not willing",
    availableGroup: "Available",
    availableGroupChecking: "Qualified (checking availability…)",
    availableGroupUnverified: "Qualified (availability unavailable)",
    unavailableGroup: "Not available",
    matchingTimes: "{count, plural, one {# matching time} other {# matching times}}",
    noMatchingTimes: "No matching times",
    atCapacity: "At capacity",
    overCapacity: "Over capacity",
    willingnessUnset: "Willingness not set",
    noAvailableTutors: "No tutors are currently available.",
    noneAvailable:
      "No qualified tutors are currently available. You can still select a tutor from Not available if needed.",
    groupHelpMatching:
      "Available tutors are qualified, below their preferred session limit, and share free times. Tutors marked Not willing appear at the bottom of Available.",
    matchingLoading: "Loading schedule and willingness…",
    matchingUnavailable:
      "Schedule and willingness details are temporarily unavailable.",
    searchTutors: "Filter tutors",
    searchTutorsPlaceholder: "Filter tutors…",
    noMatchingTutors: "No tutors match your search.",
    clearSelection: "Clear",
  },
  zh: {
    unqualified: "未具备资格",
    willing: "愿意",
    unwilling: "不愿",
    availableGroup: "可分配",
    availableGroupChecking: "具备资格（正在核对可用状态…）",
    availableGroupUnverified: "具备资格（可用状态暂不可用）",
    unavailableGroup: "暂不可用",
    matchingTimes: "{count} 个共同可用时间",
    noMatchingTimes: "无共同可用时间",
    atCapacity: "已达上限",
    overCapacity: "已超上限",
    willingnessUnset: "未设置意愿",
    noAvailableTutors: "当前没有可直接分配的辅导伙伴。",
    noneAvailable:
      "具备资格的辅导伙伴当前暂不可用。你仍可从“暂不可用”中选择。",
    groupHelpMatching:
      "“可分配”包含具备资格、未达次数上限且有共同可用时间的辅导伙伴（不愿辅导的排在该组末尾）。",
    matchingLoading: "正在加载可用时间与意愿…",
    matchingUnavailable: "可用时间与意愿信息暂时无法加载。",
    searchTutors: "筛选辅导伙伴",
    searchTutorsPlaceholder: "筛选辅导伙伴…",
    noMatchingTutors: "没有符合筛选条件的辅导伙伴。",
    clearSelection: "清除",
  },
} as const;

// Strictly synthetic identities for /ui-gallery examples (never real participants).
const GALLERY_TUTORS = [
  { id: "maya", englishName: "Maya Patel", username: "mpatel" },
  { id: "noah", englishName: "Noah Bennett", username: "nbennett" },
  { id: "elena", englishName: "Elena Morales", username: "emorales" },
  { id: "devon", englishName: "Devon Park", username: "dpark" },
  { id: "hannah", englishName: "Hannah Brooks", username: "hbrooks" },
  { id: "owen", englishName: "Owen Gallagher", username: "ogallagher" },
  { id: "priya", englishName: "Priya Nair", username: "pnair" },
  { id: "liam", englishName: "Liam Rivera", username: "lrivera" },
  { id: "sofia", englishName: "Sofia Alvarez", username: "salvarez" },
  { id: "caleb", englishName: "Caleb Foster", username: "cfoster" },
  { id: "chloe", englishName: "Chloe Kim", username: "ckim" },
];

const GALLERY_WORKLOADS = new Map([
  ["maya", { id: "maya", count: 0, preferredMaximum: 2 }],
  ["noah", { id: "noah", count: 1, preferredMaximum: 2 }],
  ["elena", { id: "elena", count: 1, preferredMaximum: 1 }],
  ["devon", { id: "devon", count: 0, preferredMaximum: 2 }],
  ["hannah", { id: "hannah", count: 0, preferredMaximum: 1 }],
  ["owen", { id: "owen", count: 1, preferredMaximum: 1 }],
  ["priya", { id: "priya", count: 4, preferredMaximum: 3 }],
  ["liam", { id: "liam", count: 2, preferredMaximum: 2 }],
  ["sofia", { id: "sofia", count: 2, preferredMaximum: null }],
  ["caleb", { id: "caleb", count: 0, preferredMaximum: 1 }],
  ["chloe", { id: "chloe", count: 1, preferredMaximum: 2 }],
]);

const GALLERY_SLOTS: Record<string, string[]> = {
  maya: ["s1", "s2", "s3"],
  noah: ["s2"],
  elena: ["s1", "s2"],
  devon: ["s1", "s2"],
  hannah: ["s1", "s3"],
  owen: [],
  priya: ["s1", "s2"],
  liam: ["s2"],
  sofia: [],
  caleb: [],
  chloe: ["s1", "s2"],
};

/**
 * Interactive preview of the grouped tutor assignment picker (`QualifiedTutorSelect`)
 * for `/ui-gallery`, exercising both a healthy mix (Available with willing/unset/not-willing
 * ordering + Not available) and a constrained subject with 0 currently available tutors.
 */
export function TutorAssignmentPickerRecipe({
  locale,
}: {
  locale: "en" | "zh";
}) {
  const zh = locale === "zh";
  const [scenario, setScenario] = useState<"mixed" | "noneAvailable">("mixed");
  const [value, setValue] = useState("");
  const [open, setOpen] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLLabelElement>(null);
  const triggerId = useId();
  const labelId = useId();
  const valueId = useId();
  const listboxId = useId();

  const qualifiedIds = useMemo(
    () =>
      scenario === "mixed"
        ? new Set([
            "maya",
            "noah",
            "elena",
            "devon",
            "hannah",
            "owen",
            "priya",
            "liam",
            "sofia",
          ])
        : new Set(["elena", "owen", "priya", "liam", "sofia"]),
    [scenario],
  );

  const willingnessByTutor = useMemo(
    () =>
      new Map<string, boolean>([
        ["maya", true],
        ["noah", true],
        ["elena", false],
        ["devon", false],
        ["liam", false],
      ]),
    [],
  );

  const classified = useMemo(
    () =>
      classifyAndSortAssignmentTutors({
        tutors: GALLERY_TUTORS,
        qualifiedIds,
        workloadsByTutorId: GALLERY_WORKLOADS,
        workloadUnknown: false,
        hasMatchingContext: true,
        matchingReady: true,
        willingnessByTutor,
        slotIdsByTutor: GALLERY_SLOTS,
        uniqueTuteeSlots: ["s1", "s2", "s3"],
      }),
    [qualifiedIds, willingnessByTutor],
  );

  const selectedEntry = useMemo(
    () =>
      classified.available.find((e) => e.tutor.id === value) ??
      classified.unavailable.find((e) => e.tutor.id === value),
    [classified, value],
  );

  const optionName = useCallback(
    (tutor: { englishName: string }) => tutor.englishName,
    [],
  );

  const subjectName =
    scenario === "mixed"
      ? zh
        ? "代数 II"
        : "Algebra II"
      : zh
        ? "荣誉化学"
        : "Honors Chemistry";
  const labelText = zh
    ? `为${subjectName}选择辅导伙伴`
    : `Choose a tutor for ${subjectName}`;

  const previewMessages = GALLERY_ASSIGNMENT_MESSAGES[locale];

  const selectedWarningLabel = selectedEntry
    ? selectedEntry.group === "unavailable"
      ? previewMessages.unavailableGroup
      : selectedEntry.willing === false
        ? previewMessages.unwilling
        : null
    : null;

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Shanghai"
      messages={{ assignmentQualification: previewMessages }}
    >
      <div className="space-y-3 border-t border-slate-100 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-semibold text-slate-900">
              {zh
                ? "分组辅导伙伴选择器（QualifiedTutorSelect）"
                : "Grouped tutor assignment picker (QualifiedTutorSelect)"}
            </h4>
            <p className="muted mt-0.5 text-xs">
              {zh
                ? "将辅导伙伴明确分为“可分配”（不愿辅导排在末尾）与“暂不可用”（显示原因），使用通俗易懂的“共同可用时间”文案并支持搜索筛选。"
                : "Separates tutors into Available (tutors marked Not willing sorted last) and Not available with plain-language reasons, matching times, and instant filtering."}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <ChoiceButton
              selected={scenario === "mixed"}
              onClick={() => {
                setScenario("mixed");
                setValue("");
              }}
            >
              {zh ? "有可分配辅导伙伴" : "Available + unavailable"}
            </ChoiceButton>
            <ChoiceButton
              selected={scenario === "noneAvailable"}
              onClick={() => {
                setScenario("noneAvailable");
                setValue("");
              }}
            >
              {zh ? "全部暂不可用（荣誉化学）" : "None available (Honors Chem)"}
            </ChoiceButton>
          </div>
        </div>

        <div className="max-w-xl">
          <div className="grid w-full min-w-0 gap-x-3 gap-y-0 lg:grid-cols-[minmax(0,1fr)_auto]">
            <div className="row-span-2 grid min-w-0 grid-rows-subgrid text-sm">
              <label
                ref={labelRef}
                id={labelId}
                htmlFor={triggerId}
                className="block pb-1.5 text-xs font-medium text-slate-600"
              >
                {labelText}
              </label>
              <button
                ref={triggerRef}
                id={triggerId}
                type="button"
                role="combobox"
                aria-labelledby={
                  selectedEntry ? `${labelId} ${valueId}` : labelId
                }
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listboxId : undefined}
                onClick={() => {
                  if (open) setOpen(false);
                  else {
                    setPortalTarget(
                      triggerRef.current?.closest("dialog") ?? document.body,
                    );
                    setOpen(true);
                  }
                }}
                className="focus:border-focus-ring flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-start text-base shadow-xs transition-[border-color,box-shadow,background-color] hover:border-slate-400 hover:bg-slate-50/70 focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-focus-ring)_14%,transparent)] focus:outline-hidden lg:min-h-10 lg:self-center lg:text-sm"
              >
                <span
                  id={valueId}
                  className="flex min-w-0 flex-1 items-center gap-1.5"
                >
                  {selectedEntry ? (
                    <>
                      <span className="min-w-0 truncate font-medium text-slate-900">
                        {selectedEntry.tutor.englishName}
                      </span>{" "}
                      <span
                        aria-hidden="true"
                        className="shrink-0 text-xs text-slate-400"
                      >
                        ·
                      </span>{" "}
                      <span
                        className={`shrink-0 text-xs font-medium tabular-nums ${
                          selectedEntry.atCapacity
                            ? "text-amber-800"
                            : "text-slate-600"
                        }`}
                      >
                        {formatTutorWorkloadCompact(
                          selectedEntry.workloadCount,
                          selectedEntry.preferredMaximum,
                          selectedEntry.workloadKnown,
                        )}
                      </span>
                      {selectedWarningLabel && (
                        <>
                          {" "}
                          <span
                            aria-hidden="true"
                            className="shrink-0 text-xs text-slate-400"
                          >
                            ·
                          </span>{" "}
                          <span className="shrink-0 text-xs font-medium text-amber-800">
                            {selectedWarningLabel}
                          </span>
                        </>
                      )}
                    </>
                  ) : (
                    <span className="min-w-0 truncate text-slate-500">
                      {zh ? "选择辅导伙伴" : "Choose a tutor"}
                    </span>
                  )}
                </span>
                <ChevronDownIcon
                  className={`h-4 w-4 shrink-0 text-slate-500 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
                />
              </button>
            </div>
            <p className="pt-1.5 text-xs text-slate-600 lg:col-start-1 lg:row-start-3">
              {classified.available.length === 0
                ? previewMessages.noneAvailable
                : previewMessages.groupHelpMatching}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-2.5 lg:col-start-2 lg:row-start-2 lg:pt-0">
              <Button
                variant="primary"
                className="min-h-11 lg:min-h-10 lg:min-w-[7.5rem]"
              >
                {zh ? "分配" : "Assign"}
              </Button>
            </div>
          </div>

          {open && portalTarget && (
            <QualifiedTutorListboxPanel
              listboxId={listboxId}
              label={labelText}
              value={value}
              totalTutorCount={GALLERY_TUTORS.length}
              available={classified.available}
              unavailable={classified.unavailable}
              optionName={optionName}
              showingRetained={false}
              retainedWorkloadSuffix="?"
              availabilityConfidence="verified"
              hasMatchingContext={true}
              matchingLoading={false}
              matchingError={false}
              initialFocus="selected"
              focusRequestSeq={0}
              triggerRef={triggerRef}
              labelRef={labelRef}
              portalTarget={portalTarget}
              onSelect={(id) => {
                setValue(id);
                closeMenu(true);
              }}
              onClose={closeMenu}
            />
          )}
        </div>
      </div>
    </NextIntlClientProvider>
  );
}
