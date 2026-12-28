/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import en from "../../../messages/en.json";
import {
  ChangeReviewRecipe,
  LongFormsAndReadersRecipe,
  ParticipantFormRecipe,
  PublicFormCardRecipe,
  RecipeGallery,
  RecipeIntlProvider,
  RetainedDraftNoticesRecipe,
  SettingRowsRecipe,
} from "./recipes";
import zh from "../../../messages/zh.json";

vi.mock("next/navigation", () => ({ usePathname: () => "/ui-gallery" }));
vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: () => (
    <select aria-label="Language">
      <option>English</option>
    </select>
  ),
}));
vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => <button>Theme</button>,
}));

let originalShowModal: PropertyDescriptor | undefined;
let originalClose: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
  originalShowModal = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  originalClose = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "close",
  );
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalShowModal) {
    Object.defineProperty(
      HTMLDialogElement.prototype,
      "showModal",
      originalShowModal,
    );
  } else {
    delete (HTMLDialogElement.prototype as { showModal?: unknown }).showModal;
  }
  if (originalClose) {
    Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
  } else {
    delete (HTMLDialogElement.prototype as { close?: unknown }).close;
  }
});

it.each(["en", "zh"] as const)(
  "composes the full %s recipe gallery with all key recipe sections",
  (locale) => {
    const view = render(<RecipeGallery locale={locale} state="normal" />);
    const scope = within(view.container);
    const english = locale === "en";
    for (const heading of english
      ? [
          "Long forms and readers",
          "Participant form",
          "Filter toolbar",
          "Setting rows",
          "Preview and change review",
          "Inline feedback with a retained draft",
          "Public form card",
        ]
      : [
          "长表单与阅读弹窗",
          "参与者表单",
          "筛选工具栏",
          "设置行",
          "预览与更改审核",
          "保留草稿的行内反馈",
          "公开表单卡片",
        ]) {
      expect(
        scope.getByRole("heading", { level: 2, name: heading }),
      ).toBeTruthy();
    }
    const participantSection = scope
      .getByRole("heading", {
        level: 2,
        name: english ? "Participant form" : "参与者表单",
      })
      .closest("section")!;
    const messages = english ? en : zh;
    const firstName = within(
      participantSection,
    ).getByLabelText<HTMLInputElement>(
      `${messages.personName.firstName} ${messages.signupFields.required}`,
    );
    expect(firstName.matches(":disabled")).toBe(false);
    view.rerender(<RecipeGallery locale={locale} state="pending" />);
    expect(firstName.matches(":disabled")).toBe(true);
  },
);

it.each(["en", "zh"] as const)(
  "previews the application-only legacy exception without relaxing deliberate structured edits in %s",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const view = render(
      <RecipeIntlProvider locale={locale}>
        <ParticipantFormRecipe locale={locale} state="normal" />
      </RecipeIntlProvider>,
    );
    const scope = within(view.container);
    fireEvent.change(
      scope.getByRole("combobox", {
        name: locale === "zh" ? "姓名要求示例" : "Name requirement example",
      }),
      { target: { value: "legacy-correction" } },
    );
    const first = scope.getByLabelText<HTMLInputElement>(
      `${messages.personName.firstName} ${messages.signupFields.optional}`,
    );
    const last = scope.getByLabelText<HTMLInputElement>(
      `${messages.personName.lastName} ${messages.signupFields.optional}`,
    );
    expect(first.value).toBe("");
    expect(last.required).toBe(false);
    expect(
      scope.getByText(messages.applicationIdentity.legacyRetained),
    ).toBeTruthy();
    fireEvent.change(first, { target: { value: "Xiaoming" } });
    expect(last.required).toBe(true);
    expect(
      scope.getByLabelText<HTMLInputElement>(
        `${messages.personName.preferredName} ${messages.signupFields.required}`,
      ).required,
    ).toBe(true);
  },
);

it.each(["en", "zh"] as const)(
  "opens the lazy long table reader with header Close and restores its %s trigger",
  (locale) => {
    const view = render(
      <RecipeIntlProvider locale={locale}>
        <LongFormsAndReadersRecipe locale={locale} />
      </RecipeIntlProvider>,
    );
    const scope = within(view.container);
    const trigger = scope.getByRole("button", {
      name:
        locale === "en"
          ? "Open long room schedule: Room schedule details"
          : "打开长教室安排: 教室安排详情",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getAllByRole("heading", { level: 3 })).toHaveLength(
      24,
    );
    const close = within(dialog).getByRole("button", {
      name: locale === "en" ? "Close" : zh.accountProfile.close,
    });
    expect(close.parentElement?.className).toContain("sticky top-0");
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  },
);

it.each(["en", "zh"] as const)(
  "wraps full component names in both %s public-card descriptions",
  async (locale) => {
    const view = render(
      <RecipeIntlProvider locale={locale}>
        <PublicFormCardRecipe locale={locale} />
      </RecipeIntlProvider>,
    );
    const scope = within(view.container);
    const section = scope
      .getByRole("heading", {
        name: locale === "en" ? "Public form card" : "公开表单卡片",
      })
      .closest("section")!;
    const descriptions = Array.from(
      section.querySelectorAll<HTMLElement>(
        "header > p, .public-form-card > p",
      ),
    );
    expect(descriptions).toHaveLength(2);
    expect(descriptions[0]!.textContent).toBe(descriptions[1]!.textContent);

    // Compile the classes on the actual consumers: a misspelled/unsupported
    // utility or a fix applied to only one description must fail. jsdom verifies
    // the CSS contract; real EN/ZH 390px checks at 200% verify text geometry.
    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    const candidates = descriptions.flatMap((element) => [
      ...element.classList,
    ]);
    stylesheet.textContent = compiler.build([...new Set(candidates)]);
    document.head.append(stylesheet);
    try {
      for (const description of descriptions) {
        expect(description.textContent).toContain("PublicPageNavigation");
        const style = getComputedStyle(description);
        expect(style.overflowWrap).toBe("break-word");
        expect(style.wordBreak).not.toBe("break-all");
        expect(style.textOverflow).not.toBe("ellipsis");
        expect(["hidden", "clip"]).not.toContain(style.overflowX);
      }
    } finally {
      stylesheet.remove();
    }
  },
);

it.each(["en", "zh"] as const)(
  "keeps the %s failed draft beside a completed independent section",
  (locale) => {
    vi.useFakeTimers();
    const view = render(
      <RecipeIntlProvider locale={locale}>
        <LongFormsAndReadersRecipe locale={locale} />
      </RecipeIntlProvider>,
    );
    const scope = within(view.container);
    const english = locale === "en";
    fireEvent.click(
      scope.getByRole("button", {
        name: english ? "Open wide participant editor" : "打开宽版参与者编辑器",
      }),
    );
    const dialog = screen.getByRole("dialog");
    const draft = within(dialog).getByLabelText<HTMLInputElement>(
      english ? "Draft note" : "草稿备注",
    );
    fireEvent.change(draft, { target: { value: "Keep the failed draft" } });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: english ? "Simulate a failed save" : "模拟保存失败",
      }),
    );
    act(() => {
      vi.advanceTimersByTime(900);
    });
    const savedDraft = within(dialog).getByLabelText<HTMLInputElement>(
      english ? "Independent profile draft" : "独立个人资料草稿",
    );
    fireEvent.change(savedDraft, { target: { value: "Committed section" } });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: english ? "Save the other section" : "保存另一部分",
      }),
    );
    expect(savedDraft.matches(":disabled")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(within(dialog).getByRole("alert")).toBeTruthy();
    expect(
      within(dialog).getByText((english ? en : zh).accountProfile.sectionSaved),
    ).toBeTruthy();
    expect(draft.value).toBe("Keep the failed draft");
    expect(draft.matches(":disabled")).toBe(false);
    expect(savedDraft.matches(":disabled")).toBe(false);
    expect(dialog.getAttribute("aria-busy")).toBe("false");
    expect(savedDraft.closest("fieldset")?.getAttribute("aria-busy")).toBe(
      "false",
    );
    expect(
      within(dialog).queryByRole("button", { name: /Edit again|再次编辑/ }),
    ).toBeNull();
    expect(savedDraft.matches(":disabled")).toBe(false);
    expect(draft.value).toBe("Keep the failed draft");
    expect(within(dialog).getByRole("alert")).toBeTruthy();
    fireEvent.change(savedDraft, { target: { value: "Second correction" } });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: english ? "Save the other section" : "保存另一部分",
      }),
    );
    expect(savedDraft.matches(":disabled")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(savedDraft.matches(":disabled")).toBe(false);
    expect(savedDraft.value).toBe("Second correction");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: (english ? en : zh).accountProfile.close,
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("keeps a nested wide editor draft through Escape and pending failure", () => {
  vi.useFakeTimers();
  const view = render(
    <RecipeIntlProvider locale="en">
      <LongFormsAndReadersRecipe locale="en" />
    </RecipeIntlProvider>,
  );
  const scope = within(view.container);
  const opener = scope.getByRole("button", {
    name: "Open wide participant editor",
  });
  opener.focus();
  fireEvent.click(opener);
  const editor = screen.getByRole("dialog", {
    name: "Participant editor example",
  });
  fireEvent.change(within(editor).getByLabelText("Draft note"), {
    target: { value: "Unsaved note" },
  });
  const review = within(editor).getByRole("button", {
    name: "Review participant change",
  });
  review.focus();
  fireEvent.click(review);
  fireEvent(
    screen.getByRole("dialog", { name: "Review participant change" }),
    new Event("cancel", { bubbles: true, cancelable: true }),
  );
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(document.activeElement).toBe(review);
  fireEvent.click(
    within(editor).getByRole("button", { name: "Simulate a failed save" }),
  );
  expect(
    within(editor).getByRole<HTMLButtonElement>("button", { name: "Close" })
      .disabled,
  ).toBe(true);
  fireEvent(editor, new Event("cancel", { bubbles: true, cancelable: true }));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(900);
  });
  expect(within(editor).getByRole("alert").textContent).toContain(
    "draft is retained",
  );
  expect(
    within(editor).getByLabelText<HTMLInputElement>("Draft note").value,
  ).toBe("Unsaved note");
  fireEvent.click(within(editor).getByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(opener);
});

it("keeps participant drafts mounted across failure, pending and read-only states", () => {
  const view = render(
    <RecipeIntlProvider locale="en">
      <ParticipantFormRecipe locale="en" state="normal" />
    </RecipeIntlProvider>,
  );
  const scope = within(view.container);
  const firstName = scope.getByRole<HTMLInputElement>("textbox", {
    name: /First Name/,
  });
  fireEvent.change(firstName, { target: { value: "Jordan" } });
  view.rerender(
    <RecipeIntlProvider locale="en">
      <ParticipantFormRecipe locale="en" state="error" />
    </RecipeIntlProvider>,
  );
  expect(firstName.value).toBe("Jordan");
  expect(scope.getByRole("alert").textContent).toContain("draft is retained");
  view.rerender(
    <RecipeIntlProvider locale="en">
      <ParticipantFormRecipe locale="en" state="pending" />
    </RecipeIntlProvider>,
  );
  expect(firstName.matches(":disabled")).toBe(true);
  view.rerender(
    <RecipeIntlProvider locale="en">
      <ParticipantFormRecipe locale="en" state="readonly" />
    </RecipeIntlProvider>,
  );
  expect(firstName.matches(":disabled")).toBe(true);
  expect(firstName.value).toBe("Jordan");
});

it("invalidates preview and acknowledgement when its selected change changes", () => {
  const view = render(
    <RecipeIntlProvider locale="en">
      <ChangeReviewRecipe locale="en" />
    </RecipeIntlProvider>,
  );
  const scope = within(view.container);
  fireEvent.click(
    scope.getByRole("button", { name: "Prepare example review" }),
  );
  expect(
    scope.getByRole<HTMLButtonElement>("button", {
      name: "Apply example change",
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    scope.getByRole("checkbox", { name: "I reviewed this example change" }),
  );
  fireEvent.change(
    scope.getByRole("combobox", { name: "Requested room name" }),
    { target: { value: "science" } },
  );
  expect(scope.queryByRole("region", { name: "Review room name" })).toBeNull();
  fireEvent.click(
    scope.getByRole("button", { name: "Prepare example review" }),
  );
  expect(
    scope.getByRole<HTMLInputElement>("checkbox", {
      name: "I reviewed this example change",
    }).checked,
  ).toBe(false);
});

it("demonstrates unknown willingness and retains draft text after a background retry", () => {
  const view = render(
    <RecipeIntlProvider locale="en">
      <SettingRowsRecipe locale="en" />
      <RetainedDraftNoticesRecipe locale="en" />
    </RecipeIntlProvider>,
  );
  const scope = within(view.container);
  expect(scope.getByText("No answer recorded")).toBeTruthy();
  expect(
    scope.getByRole("button", { name: "No" }).getAttribute("aria-pressed"),
  ).toBe("false");
  fireEvent.click(scope.getByRole("button", { name: "No" }));
  expect(scope.queryByText("No answer recorded")).toBeNull();
  expect(
    scope.getByRole("button", { name: "No" }).getAttribute("aria-pressed"),
  ).toBe("true");
  const draft = scope.getByLabelText<HTMLInputElement>("Draft note");
  fireEvent.change(draft, { target: { value: "Still editing" } });
  fireEvent.click(
    scope.getByRole("button", { name: "Simulate background failure" }),
  );
  fireEvent.click(scope.getByRole("button", { name: "Retry refresh" }));
  expect(draft.value).toBe("Still editing");
  expect(
    within(draft.closest("section")!).getByRole("status").textContent,
  ).toContain("draft is unchanged");
});

it("translates the recipe compositions and keeps policy reading separate from consent", () => {
  const view = render(
    <RecipeIntlProvider locale="zh">
      <LongFormsAndReadersRecipe locale="zh" />
    </RecipeIntlProvider>,
  );
  const scope = within(view.container);
  fireEvent.click(scope.getByRole("button", { name: "打开政策阅读器" }));
  const reader = screen.getByRole("dialog", { name: "示例项目政策" });
  expect(within(reader).getByRole("region").className).toContain(
    "overflow-y-auto",
  );
  expect(within(reader).queryByRole("checkbox")).toBeNull();
  expect(within(reader).getAllByRole("button")).toHaveLength(2);
  expect(
    within(reader)
      .getByRole("button", { name: zh.workflow.policyRefresh })
      .closest("footer"),
  ).toBeTruthy();
});
