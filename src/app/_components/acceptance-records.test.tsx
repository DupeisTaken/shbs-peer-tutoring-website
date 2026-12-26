// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { AcceptanceRecords } from "./acceptance-records";
const mocks = vi.hoisted(() => ({ query: vi.fn(), refetch: vi.fn() }));
vi.mock("~/trpc/react", () => ({
  api: { student: { acceptanceRecords: { useQuery: mocks.query } } },
}));
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);
it("shows readable current status and exact historical version/text after expanding disclosure, without raw snapshots", async () => {
  mocks.query.mockReturnValue({
    data: {
      current: [
        {
          slug: "tutee-policy",
          documents: [
            {
              locale: "en",
              title: "Current title",
              version: "v2",
              body: "Current text",
            },
          ],
          acceptedAt: null,
          published: true,
        },
      ],
      more: true,
      rows: [
        {
          id: "history",
          slug: "tutee-policy",
          signature: "Student",
          acceptedAt: new Date("2026-09-01"),
          documents: [
            {
              locale: "en",
              title: "Earlier title",
              version: "v1",
              body: "Exact **earlier** words",
            },
          ],
        },
      ],
    },
  });
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <AcceptanceRecords userId="one" />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("Current revision needs acceptance")).toBeTruthy();
  const titleSpan = screen.getByText("Earlier title · v1", {
    selector: "span",
  });
  expect(titleSpan).toBeTruthy();
  // Markdown snapshot stays deferred while its enclosing disclosure is closed.
  expect(container.querySelector("strong")).toBeNull();
  const outerDetails = titleSpan.closest("details")!;
  outerDetails.open = true;
  fireEvent(outerDetails, new Event("toggle"));
  await waitFor(() =>
    expect(container.querySelector("strong")?.textContent).toBe("earlier"),
  );
  expect(container.querySelector("pre")).toBeNull();
  expect(screen.queryByText("Current text")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(mocks.query).toHaveBeenLastCalledWith(
    { userId: "one", page: 1 },
    { enabled: true },
  );
});
it("renders history failures with a retry", () => {
  mocks.query.mockReturnValue({
    error: { message: "Unavailable" },
    refetch: mocks.refetch,
  });
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AcceptanceRecords userId="one" />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(mocks.refetch).toHaveBeenCalled();
});

it("updates the expanded inner document language when active locale switches from en to zh while preserving same-locale manual toggles", async () => {
  mocks.query.mockReturnValue({
    data: {
      current: [],
      more: false,
      rows: [
        {
          id: "bilingual-history",
          slug: "tutee-policy",
          signature: "Student",
          acceptedAt: new Date("2026-09-01"),
          documents: [
            {
              locale: "en",
              title: "English Policy",
              version: "v1",
              body: "English snapshot body",
            },
            {
              locale: "zh",
              title: "中文政策",
              version: "v1",
              body: "中文快照正文",
            },
          ],
        },
      ],
    },
  });

  const view = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <AcceptanceRecords userId="one" />
    </NextIntlClientProvider>,
  );

  const outerDetails = screen
    .getByText("English Policy · v1", { selector: "span" })
    .closest("details")!;
  outerDetails.open = true;
  fireEvent(outerDetails, new Event("toggle"));

  expect(await screen.findByText("English snapshot body")).toBeTruthy();
  expect(screen.queryByText("中文快照正文")).toBeNull();

  // Manual same-locale expansion of the secondary language survives same-locale rerenders.
  const zhDetails = screen.getByText("中文政策 · zh · v1").closest("details")!;
  zhDetails.open = true;
  fireEvent(zhDetails, new Event("toggle"));
  expect(await screen.findByText("中文快照正文")).toBeTruthy();

  view.rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <AcceptanceRecords userId="one" />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("English snapshot body")).toBeTruthy();
  expect(screen.getByText("中文快照正文")).toBeTruthy();

  // Switching the active locale from en to zh resets inner disclosure selection to zh.
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh} timeZone="Asia/Shanghai">
      <AcceptanceRecords userId="one" />
    </NextIntlClientProvider>,
  );
  expect(await screen.findByText("中文快照正文")).toBeTruthy();
  expect(screen.queryByText("English snapshot body")).toBeNull();
});
