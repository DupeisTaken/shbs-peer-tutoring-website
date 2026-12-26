import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next-intl/server", () => ({
  getMessages: vi.fn(async () => ({})),
}));
vi.mock("./gallery", () => ({ UIGallery: () => null }));
import UIGalleryPage from "./page";

afterEach(() => vi.unstubAllEnvs());

it("does not expose the gallery in a production build", () => {
  vi.stubEnv("NODE_ENV", "production");
  expect(() => UIGalleryPage()).toThrow("NOT_FOUND");
});

it("allows synthetic examples during development and loads the gallery dynamically", async () => {
  vi.stubEnv("NODE_ENV", "development");
  const element = UIGalleryPage() as ReactElement;
  expect(element).toBeTruthy();
  const AsyncContent = element.type as () => Promise<ReactElement>;
  const resolved = await AsyncContent();
  expect(resolved).toBeTruthy();
});

it("keeps ./gallery behind a compile-time NODE_ENV !== 'production' dynamic import boundary", () => {
  const source = readFileSync(
    path.join(import.meta.dirname, "page.tsx"),
    "utf8",
  );
  expect(source).not.toMatch(/^\s*import\s+.*from\s+["']\.\/gallery["']/m);
  expect(source).toMatch(/NODE_ENV\s*!==\s*["']production["']/);
  expect(source).toMatch(/import\(\s*["']\.\/gallery["']\s*\)/);
});
