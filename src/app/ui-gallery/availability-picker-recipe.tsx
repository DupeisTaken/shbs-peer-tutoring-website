"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  AvailabilitySlotPicker,
  type PickerSlot,
} from "~/app/_components/availability-slot-picker";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { PublicFormCard } from "~/app/_components/public-form-page";

const MIXED_SLOTS: readonly PickerSlot[] = [
  {
    id: "mon-a",
    dayOfWeek: 1,
    startMin: 990,
    endMin: 1035,
    label: "Mon Block A",
  },
  {
    id: "mon-b",
    dayOfWeek: 1,
    startMin: 1040,
    endMin: 1085,
    label: "Mon Block B",
  },
  {
    id: "mon-c",
    dayOfWeek: 1,
    startMin: 1090,
    endMin: 1135,
    label: "Mon Block C",
  },
  {
    id: "tue-b",
    dayOfWeek: 2,
    startMin: 1040,
    endMin: 1085,
    label: "Tue Block B",
  },
  {
    id: "tue-c",
    dayOfWeek: 2,
    startMin: 1090,
    endMin: 1135,
    label: "Tue Block C",
  },
  {
    id: "wed-b",
    dayOfWeek: 3,
    startMin: 1040,
    endMin: 1085,
    label: "Wed Block B",
  },
  {
    id: "wed-c",
    dayOfWeek: 3,
    startMin: 1090,
    endMin: 1135,
    label: "Wed Block C",
  },
  {
    id: "thu-t",
    dayOfWeek: 4,
    startMin: 970,
    endMin: 1015,
    label: "Thu Block T",
  },
  {
    id: "thu-b",
    dayOfWeek: 4,
    startMin: 1040,
    endMin: 1085,
    label: "Thu Block B",
  },
  {
    id: "thu-c",
    dayOfWeek: 4,
    startMin: 1090,
    endMin: 1135,
    label: "Thu Block C",
  },
];

export function AvailabilityPickerRecipe({ locale }: { locale: "en" | "zh" }) {
  const t = useTranslations();
  const [selectedIds, setSelectedIds] = useState<string[]>([
    "mon-b",
    "tue-b",
    "thu-t",
  ]);
  const zhCopy = locale === "zh";

  const toggle = (slotId: string) => {
    setSelectedIds((prev) =>
      prev.includes(slotId)
        ? prev.filter((id) => id !== slotId)
        : [...prev, slotId],
    );
  };

  return (
    <section
      id="gallery-availability-picker"
      className="card min-w-0 space-y-4 p-4 sm:p-5"
    >
      <div className="space-y-1">
        <h3 className="section-title">
          {zhCopy ? "可用时间块网格" : "Availability slot picker"}
        </h3>
        <p className="muted max-w-2xl text-sm leading-relaxed">
          {zhCopy
            ? "即使不同星期的时间块数量不同（例如周二、周三为 2 个，周一、周四为 3 个），所有星期行仍共用同一列宽与对齐网格。"
            : "Every weekday row shares one weekday rail and consistent block column widths even when some weekdays offer 2 blocks beside 3-block weekdays."}
        </p>
        <code className="block text-xs break-words text-slate-500">
          AvailabilitySlotPicker · PublicFormCard (max-w-3xl)
        </code>
      </div>

      {/* Matches `/tutee-signup` (`PublicFormPage wide` -> `max-w-3xl` -> `PublicFormCard`). */}
      <div className="public-form max-w-3xl">
        <PublicFormCard>
          <fieldset className="min-w-0 space-y-3">
            <legend className="section-title">
              {t("signupFields.labels.availability")}
              <FieldRequirement state="required" />
            </legend>
            <AvailabilitySlotPicker
              slots={MIXED_SLOTS}
              selectedIds={selectedIds}
              onToggle={toggle}
            />
          </fieldset>
        </PublicFormCard>
      </div>
    </section>
  );
}
