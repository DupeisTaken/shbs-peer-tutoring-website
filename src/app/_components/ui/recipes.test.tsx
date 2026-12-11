/** @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { InlineNotice } from "./patterns";

afterEach(cleanup);

it("keeps notice announcements explicit to avoid nested alerts and announcing static hints", () => {
  const view = render(
    <InlineNotice tone="warning">Static guidance</InlineNotice>,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(
    <InlineNotice tone="error" announcement="alert">
      Refresh failed
    </InlineNotice>,
  );
  expect(screen.getByRole("alert").textContent).toBe("Refresh failed");
  view.rerender(
    <InlineNotice tone="error">
      <p role="alert">Domain error</p>
    </InlineNotice>,
  );
  expect(screen.getAllByRole("alert")).toHaveLength(1);
});
