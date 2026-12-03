/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import de from "../../../../messages/de.json";
import fr from "../../../../messages/fr.json";
import zh from "../../../../messages/zh.json";
import { QueryFeedback } from "./query-feedback";

afterEach(cleanup);
const copy = {
  loadingTitle: "Loading policy documents",
  errorTitle: "Policy documents could not be loaded",
  retryLabel: "Retry policy documents",
};

it("distinguishes an initial pending read from a loaded empty collection", () => {
  const view = render(
    <QueryFeedback
      {...copy}
      hasData={false}
      loading
      error={false}
      onRetry={vi.fn()}
    />,
  );
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
  view.rerender(
    <QueryFeedback
      {...copy}
      hasData
      loading={false}
      error={false}
      onRetry={vi.fn()}
    />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(view.container.textContent).toBe("");
});

it("keeps initial failure visible while retrying and calls only the supplied recovery", () => {
  const retry = vi.fn();
  const view = render(
    <QueryFeedback {...copy} hasData={false} loading error onRetry={retry} />,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(copy.errorTitle);
  fireEvent.click(screen.getByRole("button", { name: copy.retryLabel }));
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(
    <QueryFeedback
      {...copy}
      hasData={false}
      loading
      error
      retrying
      onRetry={retry}
    />,
  );
  expect(screen.getByRole("button").matches(":disabled")).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain(copy.errorTitle);
});

it("renders cached failure beside a retained feature draft without replacing it", () => {
  const view = render(
    <>
      <input aria-label="Draft" defaultValue="Original" />
      <QueryFeedback
        {...copy}
        hasData
        loading={false}
        error={false}
        onRetry={vi.fn()}
      />
    </>,
  );
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Draft",
  });
  fireEvent.change(input, { target: { value: "Unsaved policy draft" } });
  view.rerender(
    <>
      <input aria-label="Draft" defaultValue="Original" />
      <QueryFeedback
        {...copy}
        hasData
        loading
        error
        retrying
        errorDetail="Connection unavailable"
        onRetry={vi.fn()}
      />
    </>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Connection unavailable",
  );
  expect(screen.getByRole("button").matches(":disabled")).toBe(true);
  expect(screen.getByRole("textbox")).toBe(input);
  expect(input.value).toBe("Unsaved policy draft");
});

it("localizes raw English server errors in non-English locales for both initial and cached failures", () => {
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="Admin access required."
        errorDetail="Sign in again to continue."
        retryLabel="重试"
        hasData={false}
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const initialAlert = screen.getByRole("alert").textContent;
  expect(initialAlert).toContain("需要管理权限。");
  expect(initialAlert).toContain("请重新登录以继续。");
  expect(initialAlert).not.toContain("Admin access required.");
  expect(initialAlert).not.toContain("Sign in again to continue.");

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="Admin access required."
        errorDetail="FORBIDDEN"
        retryLabel="重试"
        hasData
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const cachedAlert = screen.getByRole("alert").textContent;
  expect(cachedAlert).toContain("需要管理权限。");
  expect(cachedAlert).toContain("你没有权限执行此操作。");
  expect(cachedAlert).not.toContain("Admin access required.");
  expect(cachedAlert).not.toContain("FORBIDDEN");
});

it("suppresses unmapped raw English transport errorDetail like Offline in zh while keeping localized titles and details", () => {
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="无法加载此部分"
        errorDetail="Offline"
        retryLabel="重试"
        hasData={false}
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const initialAlert = screen.getByRole("alert").textContent;
  expect(initialAlert).toContain("无法加载此部分");
  expect(initialAlert).not.toContain("Offline");

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="无法加载此部分"
        errorDetail="Failed to fetch"
        retryLabel="重试"
        hasData
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const cachedAlert = screen.getByRole("alert").textContent;
  expect(cachedAlert).toContain("无法加载此部分");
  expect(cachedAlert).not.toContain("Failed to fetch");

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="无法加载此部分"
        errorDetail="请重新登录以继续。"
        retryLabel="重试"
        hasData
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain("请重新登录以继续。");
});

it.each([false, true])(
  "deduplicates identical localized errorTitle and errorDetail in both StatePanel and InlineNotice (hasData=%s)",
  (hasData) => {
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <QueryFeedback
          loadingTitle="正在加载"
          errorTitle="Admin access required."
          errorDetail="Admin access required."
          retryLabel="重试"
          hasData={hasData}
          loading={false}
          error
          onRetry={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    const alertText = screen.getByRole("alert").textContent ?? "";
    expect(alertText.split("需要管理权限。")).toHaveLength(2);
  },
);

it("preserves already-localized pure-ASCII German and punctuation-bearing Chinese details as well as French ReactNode details", () => {
  const view = render(
    <NextIntlClientProvider locale="de" messages={de}>
      <QueryFeedback
        loadingTitle="Laden"
        errorTitle="Fehler beim Laden"
        errorDetail="Das aktuelle Passwort ist falsch."
        retryLabel="Erneut versuchen"
        hasData={false}
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Das aktuelle Passwort ist falsch.",
  );

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <QueryFeedback
        loadingTitle="正在加载"
        errorTitle="无法加载此部分"
        errorDetail="请输入 1–1024 个字符的密码。"
        retryLabel="重试"
        hasData
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "请输入 1–1024 个字符的密码。",
  );

  view.rerender(
    <NextIntlClientProvider locale="fr" messages={fr}>
      <QueryFeedback
        loadingTitle="Chargement"
        errorTitle="Impossible de charger cette section"
        errorDetail={<p>L’opération est en attente…</p>}
        retryLabel="Réessayer"
        hasData
        loading={false}
        error
        onRetry={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "L’opération est en attente…",
  );
});

it.each([
  ["zh", zh, "无法加载此部分"],
  ["de", de, "Dieser Bereich konnte nicht geladen werden"],
  ["fr", fr, "Impossible de charger cette section"],
] as const)(
  "suppresses unmapped Offline and Failed to fetch details in %s",
  (locale, messages, title) => {
    const view = render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <QueryFeedback
          loadingTitle="..."
          errorTitle={title}
          errorDetail="Offline"
          retryLabel="Retry"
          hasData={false}
          loading={false}
          error
          onRetry={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole("alert").textContent).toContain(title);
    expect(screen.getByRole("alert").textContent).not.toContain("Offline");

    view.rerender(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <QueryFeedback
          loadingTitle="..."
          errorTitle={title}
          errorDetail="Failed to fetch"
          retryLabel="Retry"
          hasData
          loading={false}
          error
          onRetry={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole("alert").textContent).toContain(title);
    expect(screen.getByRole("alert").textContent).not.toContain(
      "Failed to fetch",
    );
  },
);
