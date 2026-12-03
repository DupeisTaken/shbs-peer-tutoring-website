/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { QueuedApprovalNotice } from "./queued-approval-notice";

const mount = (node: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      {node}
    </NextIntlClientProvider>,
  );

afterEach(cleanup);

it("announces with role=status, renders default queued body, and links to /admin/approvals", () => {
  mount(<QueuedApprovalNotice approvalId="req-42" />);

  const status = screen.getByRole("status");
  expect(status.textContent).toContain(en.approvals.queuedBody);
  const link = screen.getByRole("link", { name: en.approvals.viewRequest });
  expect(link.getAttribute("href")).toBe("/admin/approvals?request=req-42");
});

it("renders a custom body instead of the default queued message while keeping role=status", () => {
  mount(
    <QueuedApprovalNotice approvalId="req-99">
      Custom approval review summary
    </QueuedApprovalNotice>,
  );

  const status = screen.getByRole("status");
  expect(status.textContent).toContain("Custom approval review summary");
  expect(status.textContent).not.toContain(en.approvals.queuedBody);
  expect(
    screen
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=req-99");
});

it("omits /admin/approvals links when showLink is false or approvalId is null/omitted", () => {
  const { rerender } = mount(
    <QueuedApprovalNotice approvalId="req-42" showLink={false} />,
  );
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();

  rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <QueuedApprovalNotice approvalId={null} />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();

  rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <QueuedApprovalNotice />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});

it("URL-encodes special characters in approvalId for the /admin/approvals deep link", () => {
  const specialId = "req/1?foo=bar&baz=#frag 100%";
  mount(<QueuedApprovalNotice approvalId={specialId} />);

  const link = screen.getByRole("link", { name: en.approvals.viewRequest });
  expect(link.getAttribute("href")).toBe(
    `/admin/approvals?request=${encodeURIComponent(specialId)}`,
  );
});
