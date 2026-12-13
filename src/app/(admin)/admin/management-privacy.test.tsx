// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClientProvider } from "@tanstack/react-query";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { projectManagementRead } from "~/server/management-read-models";
import { auditRow, sessionRow, PRIVATE } from "~/test/management-read-fixtures";
import AttendancePage from "./attendance/page";
import AuditPage from "./audit/page";
import { createTestQueryClient } from "~/test/query-client";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        auditLog: { invalidate: vi.fn() },
        auditLogPage: { invalidate: vi.fn() },
      },
    }),
    program: {
      features: { useQuery: () => ({ data: { CREW: false } }) },
    },
    admin: {
      tutors: { useQuery: () => ({ data: [] }) },
      sessions: {
        useQuery: () => ({
          data: projectManagementRead("admin.sessions", [sessionRow]),
        }),
      },
      auditLogPage: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          data: projectManagementRead("admin.auditLogPage", {
            entries: [auditRow],
            hasMore: true,
          }),
        }),
      },
      auditFilterOptions: {
        useQuery: () => ({
          data: projectManagementRead("admin.auditFilterOptions", {
            users: [
              {
                id: "staff",
                label: "Staff One",
                username: "staff",
                former: false,
              },
            ],
            operations: ["student.decideAppeal"],
            entities: ["StudentAppeal"],
          }),
        }),
      },
      undoAudit: { useMutation: () => ({ mutate: vi.fn() }) },
    },
  },
}));
afterEach(cleanup);

it.each([
  { page: "attendance", locale: "en", messages: en },
  { page: "attendance", locale: "zh", messages: zh },
  { page: "audit", locale: "en", messages: en },
  { page: "audit", locale: "zh", messages: zh },
])(
  "renders the $page summary and detail from the observer projection in $locale",
  ({ page, locale, messages }) => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider
          locale={locale}
          messages={messages}
          timeZone="Asia/Shanghai"
        >
          <ReadOnlyProvider value={true}>
            {page === "attendance" ? <AttendancePage /> : <AuditPage />}
          </ReadOnlyProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    expect(document.body.textContent).not.toContain(PRIVATE);
    if (page === "attendance") {
      expect(screen.getByText("Tutor One")).toBeTruthy();
      expect(screen.queryByText("Tutee One")).toBeNull();
      const cells = within(screen.getByRole("table")).getAllByRole("cell");
      expect(cells[5]?.textContent).toBe("1");
    } else {
      const table = screen.getByRole("table", {
        name: messages.admin.audit.title,
      });
      expect(
        within(table).getByRole("cell", {
          name: messages.approvals.review.operations.student_decideAppeal,
        }),
      ).toBeTruthy();
      expect(
        within(table).getByRole("cell", {
          name: messages.auditFilters.kinds.DECISION,
        }),
      ).toBeTruthy();
      expect(
        screen.getByRole("option", {
          name: "Staff One · @staff",
        }),
      ).toBeTruthy();
    }

    // The rollout moves permitted detail out of summary cells. Exercise that
    // lazy boundary with the real server projection, including masked nulls.
    const rowActions = within(document.querySelector("tbody")!);
    const detailTitle =
      page === "attendance"
        ? "Tutor One · Math"
        : `${messages.approvals.review.operations.student_decideAppeal} · Staff One`;
    const detail = rowActions.getByRole("button", {
      name: `${messages.tablePatterns.details}: ${detailTitle}`,
    });
    expect(detail.textContent).toBe(messages.tablePatterns.details);
    detail.focus();
    fireEvent.click(detail);
    const dialog = screen.getByRole("dialog", {
      name: detailTitle,
    });
    expect(document.body.textContent).not.toContain(PRIVATE);
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).getAllByRole("button")).toHaveLength(1);
    if (page === "attendance") {
      expect(within(dialog).getByText("Tutee One")).toBeTruthy();
      expect(
        screen.queryByRole("button", {
          name: new RegExp(messages.corrections.editAttendance),
        }),
      ).toBeNull();
    } else {
      // Observer copy uses only the localized category, never stored action text.
      expect(
        within(dialog).getByText(messages.eventTitles.DECISION, {
          selector: "p",
          exact: true,
        }),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("Staff One", { selector: "p", exact: true }),
      ).toBeTruthy();
      expect(dialog.textContent).not.toContain("Management decision");
      expect(dialog.querySelector("details, pre")).toBeNull();
      expect(rowActions.queryByRole("link")).toBeNull();
    }
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.tablePatterns.close,
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(detail);
  },
);
