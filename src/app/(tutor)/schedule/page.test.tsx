import { beforeEach, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { APP_TITLE } from "~/server/branding";

const state = vi.hoisted((): { locale: "en" | "zh" } => ({
  locale: "en",
}));
const connection = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("next/server", () => ({
  connection,
}));

vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async () => (key: string) => {
    let value: unknown = state.locale === "zh" ? zh : en;
    for (const part of key.split(".")) {
      value = (value as Record<string, unknown>)[part];
    }
    return String(value);
  }),
}));

import Schedule, { generateMetadata } from "./page";
import Dashboard from "../dashboard/page";

beforeEach(() => {
  vi.clearAllMocks();
  state.locale = "en";
});

it("keeps the legacy schedule URL on the guarded shared tutor workspace", () => {
  expect(Schedule).toBe(Dashboard);
});

it.each([
  ["en", en.tutor.workspace.schedule],
  ["zh", zh.tutor.workspace.schedule],
] as const)(
  "generates a localized runtime-branded title for /schedule in %s",
  async (locale, scheduleTitle) => {
    state.locale = locale;
    const meta = await generateMetadata();
    expect(connection).toHaveBeenCalledTimes(1);
    expect(meta.title).toBe(`${scheduleTitle} · ${APP_TITLE}`);
    expect(meta.title).not.toBe(APP_TITLE);
    expect(meta.description).toBeUndefined();
  },
);
