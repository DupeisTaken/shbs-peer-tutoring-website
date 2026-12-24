/** Presentation only. Keep every participant in the private reporting baseline;
 * a zero net can still contain component changes. Revisions retain unchanged
 * people so recipients can see that an earlier amount must not be applied twice. */
export function schoolHoursVisibleRows<
  T extends { unchanged: boolean },
>(report: { revision: number; rows: readonly T[] }): T[] {
  return report.revision > 1
    ? [...report.rows]
    : report.rows.filter((row) => !row.unchanged);
}

/** A different head invalidates a preview even when both versions are unchanged. */
export function schoolHoursPreviewChanged(
  preview: {
    configVersion: number;
    baselineVersion: number;
    expectedHeadId: string | null;
  },
  settings: {
    config: { version: number; baselineVersion: number };
    headReportId: string | null;
  },
  opening?: { baselineVersion: number; headReportId: string | null },
) {
  return (
    preview.configVersion !== settings.config.version ||
    preview.baselineVersion !== settings.config.baselineVersion ||
    preview.expectedHeadId !== settings.headReportId ||
    (!!opening &&
      (preview.baselineVersion !== opening.baselineVersion ||
        preview.expectedHeadId !== opening.headReportId))
  );
}
