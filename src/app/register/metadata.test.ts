import { expect, it, vi } from "vitest";

vi.mock("~/server/branding-metadata", () => ({
  pageMetadata: async (key: string) => ({ title: key }),
}));
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/program/features", () => ({ getFeatures: async () => ({}) }));
vi.mock("next/headers", () => ({ cookies: async () => new Map() }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (k: string) => k }));

import { generateMetadata as resetMetadata } from "../reset-password/page";
import { generateMetadata as claimMetadata } from "../history/claim/page";
import { generateMetadata as registerMetadata } from "./page";
import { generateMetadata as registerAccountMetadata } from "../register-account/page";

it.each([
  ["reset-password", resetMetadata],
  ["history/claim", claimMetadata],
  ["register", registerMetadata],
  ["register-account", registerAccountMetadata],
])("sets no-referrer and noindex/nofollow metadata on /%s", async (_route, fn) => {
  const meta = await fn();
  expect(meta.referrer).toBe("no-referrer");
  expect(meta.robots).toEqual({ index: false, follow: false });
});
