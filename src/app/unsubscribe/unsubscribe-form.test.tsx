// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { UnsubscribeForm } from "./unsubscribe-form";
import {
  informationCategories,
  notificationCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";

const request = vi.fn<typeof fetch>();
const response = (body: unknown, ok = true) =>
  ({ ok, json: async () => body }) as Response;

type CategoryOverride = Partial<{
  enabled: boolean;
  locked: boolean;
  linked: boolean;
}>;

function linkedTopicsFor(
  category: NotificationCategory | "info" | "review" | "reminder",
): readonly NotificationCategory[] {
  if (category === "info") return informationCategories;
  if (category === "review") return ["reviews"];
  if (category === "reminder") return ["reminders"];
  return [category];
}

function makeCategories(
  category: NotificationCategory | "info" | "review" | "reminder" = "messages",
  overrides: Partial<Record<NotificationCategory, CategoryOverride>> = {},
  defaultEnabled = true,
) {
  const linkedSet = new Set(linkedTopicsFor(category));
  return notificationCategories.map((topic) => {
    const patch = overrides[topic];
    const locked = patch?.locked ?? false;
    return {
      category: topic,
      enabled: locked ? true : (patch?.enabled ?? defaultEnabled),
      locked,
      linked: patch?.linked ?? linkedSet.has(topic),
    };
  });
}

const ready = (
  category: NotificationCategory | "info" | "review" | "reminder" = "messages",
  overrides: Partial<Record<NotificationCategory, CategoryOverride>> = {},
  extra: Record<string, unknown> = {},
) =>
  response({
    status: "ready",
    category,
    categories: makeCategories(category, overrides),
    ...extra,
  });

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function view(token?: string, locale: "en" | "zh" = "en") {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
    >
      <UnsubscribeForm token={token} />
    </NextIntlClientProvider>
  );
}

function submitButton() {
  return screen.getByRole("button", {
    name: /Unsubscribe from|Select categories to unsubscribe/,
  });
}

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("public unsubscribe confirmation", () => {
  it.each(["en", "zh"] as const)(
    "retains administrator-required mail while allowing other categories to be stopped in %s",
    async (locale) => {
      const catalog = locale === "en" ? en : zh;
      request.mockResolvedValueOnce(
        response({
          status: "locked",
          category: "messages",
          categories: makeCategories("messages", {
            messages: { locked: true },
          }),
          requiredRemaining: true,
        }),
      );
      request.mockResolvedValueOnce(
        response({
          status: "unsubscribed",
          category: "messages",
          unsubscribedCategories: notificationCategories.filter(
            (c) => c !== "messages",
          ),
          requiredRemaining: true,
        }),
      );
      render(view("required-mail-capability", locale));
      await screen.findByText(
        catalog.unsubscribe.locked.replace(
          "{category}",
          catalog.unsubscribe.messages,
        ),
      );
      const messagesBox = screen.getByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(catalog.unsubscribe.messages),
      });
      expect(messagesBox.disabled).toBe(true);
      expect(messagesBox.checked).toBe(true);
      expect(messagesBox.classList.contains("checkbox-required")).toBe(true);
      expect(
        screen
          .getByText(catalog.unsubscribe.statusRequired)
          .classList.contains("sr-only"),
      ).toBe(true);

      fireEvent.click(
        screen.getByRole("button", { name: catalog.unsubscribe.selectAll }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: catalog.unsubscribe.confirmAll }),
      );
      await screen.findByText(catalog.unsubscribe.successRequired);
      expect(screen.queryByText(catalog.unsubscribe.successAll)).toBeNull();
      expect(request.mock.calls.at(-1)?.[1]?.body).toBe(
        JSON.stringify({ token: "required-mail-capability", scope: "all" }),
      );
    },
  );

  it("shows a newly imposed requirement returned during confirmation without a generic error", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    request.mockResolvedValueOnce(
      response({
        status: "locked",
        category: "messages",
        categories: makeCategories("messages", {
          messages: { locked: true },
        }),
        requiredRemaining: true,
      }),
    );
    render(view("new-requirement"));
    fireEvent.click(
      await screen.findByRole("button", {
        name: en.unsubscribe.confirmCategory,
      }),
    );
    await screen.findByText(
      en.unsubscribe.locked.replace("{category}", en.unsubscribe.messages),
    );
    expect(screen.queryByText(en.unsubscribe.saveError)).toBeNull();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.messages),
      }).disabled,
    ).toBe(true);
  });

  it("allows selecting multiple specific categories across groups and lists them on success", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    request.mockResolvedValueOnce(
      response({
        status: "unsubscribed",
        category: "messages",
        unsubscribedCategories: ["messages", "announcements"],
      }),
    );
    render(view("multi-select-capability"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    const announcementsBox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: (name) => name.startsWith(en.unsubscribe.announcements),
    });
    expect(announcementsBox.checked).toBe(false);
    fireEvent.click(announcementsBox);
    expect(announcementsBox.checked).toBe(true);

    fireEvent.click(
      screen.getByRole("button", {
        name: en.unsubscribe.confirmSelected.replace("{count}", "2"),
      }),
    );
    await screen.findByText(
      en.unsubscribe.successSelected.replace("{count}", "2"),
    );
    expect(screen.getByText(en.unsubscribe.stoppedListLabel)).toBeTruthy();
    expect(screen.getByText(en.unsubscribe.messages)).toBeTruthy();
    expect(screen.getByText(en.unsubscribe.announcements)).toBeTruthy();
    expect(request.mock.calls.at(-1)?.[1]?.body).toBe(
      JSON.stringify({
        token: "multi-select-capability",
        scope: "selected",
        categories: ["messages", "announcements"],
      }),
    );
  });

  it("supports select-all and clear-selection bulk actions", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    render(view("global-bulk-token"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    fireEvent.click(
      screen.getByRole("button", {
        name: en.unsubscribe.selectAll,
      }),
    );
    for (const topic of ["reminders", "tutoring", "attendance"] as const) {
      expect(
        screen.getByRole<HTMLInputElement>("checkbox", {
          name: (name) => name.startsWith(en.unsubscribe[topic]),
        }).checked,
      ).toBe(true);
    }
    fireEvent.click(
      screen.getByRole("button", {
        name: en.unsubscribe.clearSelection,
      }),
    );
    for (const topic of [
      "messages",
      "reminders",
      "tutoring",
      "attendance",
    ] as const) {
      expect(
        screen.getByRole<HTMLInputElement>("checkbox", {
          name: (name) => name.startsWith(en.unsubscribe[topic]),
        }).checked,
      ).toBe(false);
    }
  });

  it.each(["en", "zh"] as const)(
    "qualifies a legacy information unsubscribe when some topics remain required in %s",
    async (locale) => {
      const catalog = locale === "en" ? en : zh;
      request.mockResolvedValueOnce(
        ready("info", { announcements: { locked: true } }, {
          requiredRemaining: true,
        }),
      );
      request.mockResolvedValueOnce(
        response({
          status: "unsubscribed",
          category: "info",
          unsubscribedCategories: informationCategories.filter(
            (topic) => topic !== "announcements",
          ),
          requiredRemaining: true,
        }),
      );
      render(view("legacy-information", locale));
      const count = informationCategories.length - 1;
      fireEvent.click(
        await screen.findByRole("button", {
          name: catalog.unsubscribe.confirmSelected.replace(
            "{count}",
            String(count),
          ),
        }),
      );
      await screen.findByText(
        catalog.unsubscribe.successSelectedRequired.replace(
          "{count}",
          String(count),
        ),
      );
    },
  );

  it.each(notificationCategories)(
    "pre-selects exact %s topic without broadening to other categories",
    async (category) => {
      request.mockResolvedValueOnce(ready(category));
      request.mockResolvedValueOnce(
        response({
          status: "unsubscribed",
          category,
          unsubscribedCategories: [category],
        }),
      );
      render(view("topic-capability"));
      const box = await screen.findByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe[category]),
      });
      expect(box.checked).toBe(true);
      expect(screen.getByText(en.unsubscribe.thisEmail)).toBeTruthy();
      fireEvent.click(
        screen.getByRole("button", { name: en.unsubscribe.confirmCategory }),
      );
      await screen.findByText(en.unsubscribe.successTitle);
      expect(request.mock.calls.at(-1)?.[1]?.body).toBe(
        JSON.stringify({
          token: "topic-capability",
          scope: "selected",
          categories: [category],
        }),
      );
    },
  );

  it.each(["review", "reminder"] as const)(
    "maps legacy %s links to their exact category in both languages",
    async (category) => {
      const topic: NotificationCategory =
        category === "review" ? "reviews" : "reminders";
      for (const locale of ["en", "zh"] as const) {
        request.mockResolvedValueOnce(ready(category));
        request.mockResolvedValueOnce(
          response({
            status: "unsubscribed",
            category,
            unsubscribedCategories: [topic],
          }),
        );
        render(view("synthetic-capability", locale));
        const messages = locale === "en" ? en : zh;
        const box = await screen.findByRole<HTMLInputElement>("checkbox", {
          name: (name) => name.startsWith(messages.unsubscribe[topic]),
        });
        expect(box.checked).toBe(true);
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.unsubscribe.confirmCategory,
          }),
        );
        await screen.findByText(messages.unsubscribe.successTitle);
        expect(request.mock.calls.at(-1)?.[1]?.body).toBe(
          JSON.stringify({
            token: "synthetic-capability",
            scope: "selected",
            categories: [topic],
          }),
        );
        cleanup();
      }
    },
  );

  it("shows a generic invalid link without a request when no token is present", () => {
    render(view());
    expect(screen.getByText(en.unsubscribe.invalidTitle)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("only reads on open, defaults to the linked category, and explains account-wide effects", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    render(view("opaque&token"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(
      "/api/email/unsubscribe?token=opaque%26token",
    );
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.messages),
      }).checked,
    ).toBe(true);
    expect(screen.getByText(en.unsubscribe.accountWide)).toBeTruthy();
    expect(screen.getByText(en.unsubscribe.securityHelp)).toBeTruthy();
    expect(document.body.textContent).not.toContain("opaque&token");
  });

  it("recovers a failed read through GET retry without writing", async () => {
    request.mockRejectedValueOnce(new Error("private detail"));
    request.mockResolvedValueOnce(ready("announcements"));
    render(view("token"));
    await screen.findByText(en.unsubscribe.loadErrorTitle);
    expect(document.body.textContent).not.toContain("private detail");
    fireEvent.click(screen.getByRole("button", { name: en.unsubscribe.retry }));
    const box = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: (name) => name.startsWith(en.unsubscribe.announcements),
    });
    expect(box.checked).toBe(true);
    expect(request.mock.calls.every(([, options]) => !options?.method)).toBe(
      true,
    );
  });

  it("renders invalid capabilities generically, including an HTTP error response", async () => {
    request.mockResolvedValueOnce(response({ status: "invalid" }, false));
    render(view("expired-token"));
    await screen.findByText(en.unsubscribe.invalidTitle);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.body.textContent).not.toContain("expired-token");
  });

  it("rejects a malformed read response and offers recovery", async () => {
    request.mockResolvedValueOnce(
      response({ status: "ready", category: "security" }),
    );
    render(view("token"));
    await screen.findByText(en.unsubscribe.loadErrorTitle);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("requires explicit confirmation and excludes same-turn duplicate writes", async () => {
    const mutation = deferred();
    request.mockResolvedValueOnce(ready("messages"));
    request.mockReturnValueOnce(mutation.promise);
    render(view("capability"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    const form = submitButton().closest("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        token: "capability",
        scope: "selected",
        categories: ["messages"],
      }),
      credentials: "omit",
    });
    expect(screen.getByRole("group").getAttribute("aria-busy")).toBe("true");
    expect(
      screen
        .getByRole("button", {
          name: en.unsubscribe.saving,
        })
        .matches(":disabled"),
    ).toBe(true);
    await act(async () =>
      mutation.resolve(
        response({
          status: "unsubscribed",
          category: "messages",
          unsubscribedCategories: ["messages"],
        }),
      ),
    );
    await screen.findByText(en.unsubscribe.successTitle);
    expect(
      screen
        .getByRole("link", { name: en.unsubscribe.home })
        .getAttribute("href"),
    ).toBe("/");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("preserves selected categories on failure and retries only the deliberate selection", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    request.mockRejectedValueOnce(new Error("transport failed"));
    request.mockResolvedValueOnce(
      response({
        status: "unsubscribed",
        category: "messages",
        unsubscribedCategories: notificationCategories,
      }),
    );
    render(view("token"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    fireEvent.click(
      screen.getByRole("button", { name: en.unsubscribe.selectAll }),
    );
    fireEvent.click(submitButton());
    await screen.findByText(en.unsubscribe.saveError);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.announcements),
      }).checked,
    ).toBe(true);
    fireEvent.click(submitButton());
    await screen.findByText(en.unsubscribe.successAll);
    expect(
      request.mock.calls.slice(1).map(([, options]) => options?.body),
    ).toEqual([
      JSON.stringify({ token: "token", scope: "all" }),
      JSON.stringify({ token: "token", scope: "all" }),
    ]);
  });

  it("allows an already-unsubscribed category to stop other active optional categories", async () => {
    request.mockResolvedValueOnce(
      response({
        status: "already-unsubscribed",
        category: "messages",
        categories: makeCategories("messages", {
          messages: { enabled: false },
        }),
      }),
    );
    request.mockResolvedValueOnce(
      response({
        status: "unsubscribed",
        category: "messages",
        unsubscribedCategories: ["announcements"],
      }),
    );
    render(view("token"));
    await screen.findByText(
      en.unsubscribe.already.replace("{category}", en.unsubscribe.messages),
    );
    expect((submitButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submitButton());
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByText(en.formValidation.selectCategory)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.announcements),
      }),
    );
    expect(screen.queryByText(en.formValidation.selectCategory)).toBeNull();
    fireEvent.click(submitButton());
    await screen.findByText(
      en.unsubscribe.successCategory.replace(
        "{category}",
        en.unsubscribe.announcements,
      ),
    );
  });

  it("shows a read-only overview when all optional categories are already off", async () => {
    request.mockResolvedValueOnce(
      response({
        status: "already-unsubscribed",
        category: "messages",
        categories: makeCategories("messages", {}, false),
      }),
    );
    render(view("all-off-token"));
    await screen.findByText(en.unsubscribe.allOffTitle);
    expect(screen.getByText(en.unsubscribe.allOffHelp)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      screen.getAllByText(en.unsubscribe.statusOff).length,
    ).toBe(notificationCategories.length);
  });

  it("handles a capability becoming invalid between read and confirmation", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    request.mockResolvedValueOnce(response({ status: "invalid" }, false));
    render(view("token"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    fireEvent.click(submitButton());
    await screen.findByText(en.unsubscribe.invalidTitle);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("aborts an old link read and ignores its late result when the token changes", async () => {
    const oldRead = deferred();
    request.mockReturnValueOnce(oldRead.promise);
    request.mockResolvedValueOnce(ready("announcements"));
    const ui = render(view("old"));
    const signal = request.mock.calls[0]?.[1]?.signal;
    ui.rerender(view("new"));
    const annBox = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: (name) => name.startsWith(en.unsubscribe.announcements),
    });
    expect(annBox.checked).toBe(true);
    expect(signal?.aborted).toBe(true);
    await act(async () => oldRead.resolve(ready("messages")));
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.messages),
      }).checked,
    ).toBe(false);
  });

  it("aborts in-flight submission on unmount without applying a stale result", async () => {
    const mutation = deferred();
    request.mockResolvedValueOnce(ready("messages"));
    request.mockReturnValueOnce(mutation.promise);
    const ui = render(view("token"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    fireEvent.click(submitButton());
    const signal = request.mock.calls[1]?.[1]?.signal;
    ui.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      mutation.resolve(
        response({
          status: "unsubscribed",
          category: "messages",
          unsubscribedCategories: ["messages"],
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText(en.unsubscribe.successTitle)).toBeNull(),
    );
  });

  it("omits empty category groups when the server hides unpermitted categories", async () => {
    const participantCategories = makeCategories("tutoring").filter(
      (item) => item.category !== "reviews" && item.category !== "management",
    );
    request.mockResolvedValueOnce(
      response({
        status: "ready",
        category: "tutoring",
        categories: participantCategories,
      }),
    );
    render(view("participant-capability"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    expect(
      screen.queryByRole("heading", {
        name: en.unsubscribe.groups.staffManagement.title,
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("checkbox", {
        name: (name) => name.startsWith(en.unsubscribe.reviews),
      }),
    ).toBeNull();
  });

  it("renders grouped categories and safety explanation in Chinese", async () => {
    request.mockResolvedValueOnce(ready("messages"));
    render(view("token", "zh"));
    await screen.findByText(zh.unsubscribe.choiceTitle);
    for (const group of Object.values(zh.unsubscribe.groups)) {
      expect(screen.getByRole("heading", { name: group.title })).toBeTruthy();
    }
    expect(screen.getByText(zh.unsubscribe.accountWide)).toBeTruthy();
    expect(screen.getByText(zh.unsubscribe.securityHelp)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: zh.unsubscribe.confirmCategory }),
    ).toBeTruthy();
  });

  it("switches to the all-locked view without showing success or error when scope=all returns locked", async () => {
    const allLockedCategories = makeCategories(
      "messages",
      Object.fromEntries(
        notificationCategories.map((category) => [category, { locked: true }]),
      ),
    );
    request.mockResolvedValueOnce(ready("messages"));
    request.mockResolvedValueOnce(
      response({
        status: "locked",
        category: "messages",
        categories: allLockedCategories,
        requiredRemaining: true,
      }),
    );
    render(view("all-locked-race"));
    await screen.findByText(en.unsubscribe.choiceTitle);
    fireEvent.click(
      screen.getByRole("button", { name: en.unsubscribe.selectAll }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.unsubscribe.confirmAll }),
    );
    await screen.findByText(en.unsubscribe.allLockedTitle);
    expect(screen.getByText(en.unsubscribe.allLockedHelp)).toBeTruthy();
    expect(screen.queryByText(en.unsubscribe.successTitle)).toBeNull();
    expect(screen.queryByText(en.unsubscribe.saveError)).toBeNull();
  });
});
