// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { TutorWorkspace, tutorWorkspacePanel } from "./tutor-workspace";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
vi.mock("~/app/_components/focus-visible-context", () => ({
  focusVisibleContext: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.mocked(focusVisibleContext).mockClear();
  window.history.replaceState(null, "", "/");
});
function show(locale: "en" | "zh", withChair = false, withRooms = false) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
    >
      <TutorWorkspace
        schedule={
          <div>
            <p>Agenda fixture</p>
            <a href="#chair-interviews">Go to chair</a>
            <a href="/schedule#tutor-interviews">Legacy schedule interviews</a>
          </div>
        }
        pairings={
          <label>
            Pairing draft
            <input />
          </label>
        }
        rooms={
          withRooms ? (
            <div id="room-schedule">
              <p>Room schedule panel</p>
            </div>
          ) : undefined
        }
        preferences={
          <label>
            Preference draft
            <input />
          </label>
        }
        history={<p>Owned history</p>}
        chair={
          withChair ? (
            <div id="chair-interviews">
              <label>
                Chair decision draft
                <input />
              </label>
              <a href="#interview-1">Vote in Schedule</a>
            </div>
          ) : undefined
        }
      />
    </NextIntlClientProvider>,
  );
}
it.each(["en", "zh"] as const)(
  "retains independent drafts and hides inactive controls in %s",
  (locale) => {
    show(locale);
    const t = (locale === "en" ? en : zh).tutor.workspace;
    expect(screen.queryByLabelText("Pairing draft")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: t.pairings }));
    fireEvent.change(screen.getByLabelText("Pairing draft"), {
      target: { value: "Unsaved pairing" },
    });
    fireEvent.click(screen.getByRole("tab", { name: t.preferences }));
    expect(screen.queryByRole("textbox", { name: "Pairing draft" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Preference draft"), {
      target: { value: "Unsaved preference" },
    });
    fireEvent.click(screen.getByRole("tab", { name: t.pairings }));
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Pairing draft" })
        .value,
    ).toBe("Unsaved pairing");
    expect(window.location.hash).toBe("#tutor-pairings");
    act(() => {
      window.history.replaceState(null, "", "#tutor-preferences");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      screen.getByRole<HTMLInputElement>("textbox", {
        name: "Preference draft",
      }).value,
    ).toBe("Unsaved preference");
  },
);
it("opens an explicit legacy target and keeps active tab synced on hashchange/popstate without stealing open-dialog focus", () => {
  const rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  try {
    window.history.replaceState(null, "", "/dashboard#tutor-history");
    show("en");
    expect(
      screen
        .getByRole("tab", { name: en.tutor.workspace.history })
        .getAttribute("aria-selected"),
    ).toBe("true");
    vi.mocked(focusVisibleContext).mockClear();

    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    act(() => {
      window.history.replaceState(null, "", "#tutor-pairings");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(
      screen
        .getByRole("tab", { name: en.tutor.workspace.pairings })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(focusVisibleContext).not.toHaveBeenCalled();

    // Pressing browser Back (popstate) while a dialog is open also keeps tab synced without stealing focus.
    act(() => {
      window.history.replaceState(null, "", "#tutor-preferences");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      screen
        .getByRole("tab", { name: en.tutor.workspace.preferences })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(focusVisibleContext).not.toHaveBeenCalled();
    dialog.remove();

    expect(tutorWorkspacePanel("#session-example")).toBe("schedule");
    expect(tutorWorkspacePanel("#qualification-requests")).toBe("preferences");
    expect(tutorWorkspacePanel("#chair-interviews", false)).toBe("schedule");
    expect(tutorWorkspacePanel("#chair-interviews", true)).toBe("chair");
    expect(tutorWorkspacePanel("#tutor-interviews", true)).toBe("chair");
    expect(tutorWorkspacePanel("#tutor-interviews", false)).toBe("schedule");
    expect(tutorWorkspacePanel("#room-schedule")).toBe("rooms");
    expect(tutorWorkspacePanel("#room-schedule/2027-01-08/room-204")).toBe(
      "rooms",
    );
  } finally {
    rafSpy.mockRestore();
  }
});

it.each(["en", "zh"] as const)(
  "renders the separate Interviews tab before Preferences in %s, retains its draft, and routes chair/schedule hashes cleanly",
  (locale) => {
    const t = (locale === "en" ? en : zh).tutor.workspace;
    const withoutChair = show(locale, false);
    expect(screen.queryByRole("tab", { name: t.chair })).toBeNull();
    expect(
      screen.getAllByRole("tab").map((tab) => tab.textContent),
    ).toEqual([t.schedule, t.pairings, t.preferences, t.history]);
    fireEvent.click(
      screen.getByRole("link", { name: "Legacy schedule interviews" }),
    );
    expect(window.location.hash).toBe("#tutor-appointments");
    withoutChair.unmount();

    window.history.replaceState(null, "", "/dashboard");
    show(locale, true);
    expect(
      screen.getAllByRole("tab").map((tab) => tab.textContent),
    ).toEqual([t.schedule, t.pairings, t.chair, t.preferences, t.history]);
    fireEvent.click(
      screen.getByRole("link", { name: "Legacy schedule interviews" }),
    );
    expect(window.location.hash).toBe("#chair-interviews");
    expect(
      screen.getByRole("tab", { name: t.chair }).getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: t.schedule }));
    const scheduleTab = screen.getByRole("tab", { name: t.schedule });
    const pairingsTab = screen.getByRole("tab", { name: t.pairings });
    const chairTab = screen.getByRole("tab", { name: t.chair });
    const preferencesTab = screen.getByRole("tab", { name: t.preferences });
    const historyTab = screen.getByRole("tab", { name: t.history });
    act(() => {
      pairingsTab.focus();
    });
    act(() => {
      fireEvent.keyDown(pairingsTab, { key: "ArrowRight" });
    });
    expect(document.activeElement).toBe(chairTab);
    act(() => {
      fireEvent.keyDown(chairTab, { key: "ArrowRight" });
    });
    expect(document.activeElement).toBe(preferencesTab);
    act(() => {
      fireEvent.keyDown(preferencesTab, { key: "ArrowRight" });
    });
    expect(document.activeElement).toBe(historyTab);
    act(() => {
      fireEvent.keyDown(historyTab, { key: "Home" });
    });
    expect(document.activeElement).toBe(scheduleTab);
    act(() => {
      fireEvent.keyDown(scheduleTab, { key: "End" });
    });
    expect(document.activeElement).toBe(historyTab);
    fireEvent.click(chairTab);
    expect(window.location.hash).toBe("#chair-interviews");
    fireEvent.change(screen.getByLabelText("Chair decision draft"), {
      target: { value: "Unsaved chair note" },
    });
    fireEvent.click(screen.getByRole("link", { name: "Vote in Schedule" }));
    expect(window.location.hash).toBe("#interview-1");
    expect(
      screen.getByRole("tab", { name: t.schedule }).getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("link", { name: "Go to chair" }));
    expect(window.location.hash).toBe("#chair-interviews");
    expect(
      screen.getByRole<HTMLInputElement>("textbox", {
        name: "Chair decision draft",
      }).value,
    ).toBe("Unsaved chair note");
  },
);
