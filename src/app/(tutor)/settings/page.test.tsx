import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));

import TutorSettingsPage from "./page";
import AdminAccountPage from "../../(admin)/admin/account/page";

it("redirects legacy /settings to canonical /my-account", () => {
  expect(() => TutorSettingsPage()).toThrow("redirect:/my-account");
});

it("redirects legacy /admin/account to canonical /my-account", () => {
  expect(() => AdminAccountPage()).toThrow("redirect:/my-account");
});
