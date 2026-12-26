// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("~/server/db", () => ({
  db: { schoolHoursReport: { findUnique: fixture.findUnique } },
}));
import { GET, HEAD, POST } from "~/app/reports/service-hours/[token]/route";
import { GET as getCsv } from "~/app/reports/service-hours/[token]/csv/route";
import {
  closeShutdownAdmission,
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
} from "./school-hours-link";
import { schoolHoursTestSnapshot } from "./school-hours-test-fixture";
let token: string;
beforeEach(() => {
  resetShutdownStateForTest();
  vi.stubEnv("AUTH_SECRET", "synthetic-public-report-language-secret");
  token = issueSchoolHoursToken("synthetic-report", 1);
  fixture.findUnique.mockReset().mockResolvedValue({
    snapshot: schoolHoursTestSnapshot(),
    linkVersion: 1,
    linkTokenHash: schoolHoursTokenHash(token),
    linkRevokedAt: null,
    supersededById: null,
  });
});
afterEach(() => {
  resetShutdownStateForTest();
  vi.unstubAllEnvs();
});

it.each(["en", "zh"] as const)(
  "keeps CSV bytes canonical and localizes its %s unavailable page",
  async (locale) => {
    const csvRequest = (lang: string) =>
      new Request(
        `https://reports.example.test/reports/service-hours/${token}/csv?lang=${lang}`,
      );
    const params = () => ({ params: Promise.resolve({ token }) });
    const english = await getCsv(csvRequest("en"), params());
    const chinese = await getCsv(csvRequest("zh"), params());
    expect(await chinese.text()).toBe(await english.text());
    expect(chinese.headers.get("Content-Disposition")).toBe(
      english.headers.get("Content-Disposition"),
    );
    fixture.findUnique.mockResolvedValueOnce(null);
    const unavailable = await getCsv(csvRequest(locale), params());
    const doc = new DOMParser().parseFromString(
      await unavailable.text(),
      "text/html",
    );
    expect(unavailable.status).toBe(404);
    expect(unavailable.headers.get("Content-Language")).toBe(locale);
    expect(doc.querySelector("h1")?.textContent).toBe(
      locale === "en" ? "Report unavailable" : "报告不可用",
    );
  },
);

it.each(["en", "zh"] as const)(
  "supports %s on legacy read-only links without a session or forms",
  async (locale) => {
    const response = await GET(
      new Request(
        `https://reports.example.test/reports/service-hours/${token}?lang=${locale}`,
      ),
      { params: Promise.resolve({ token }) },
    );
    const doc = new DOMParser().parseFromString(
      await response.text(),
      "text/html",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Language")).toBe(locale);
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "form-action 'none'",
    );
    expect(doc.documentElement.lang).toBe(locale);
    expect(doc.querySelector("h1")?.textContent).toBe(
      locale === "en" ? "School Report" : "学校报告",
    );
    expect(doc.querySelector("form,script,#reminder")).toBeNull();
    expect(doc.querySelectorAll(".school-summary")).toHaveLength(
      doc.querySelectorAll(".hours-button").length,
    );
    const head = await HEAD(
      new Request(
        `https://reports.example.test/reports/service-hours/${token}?lang=${locale}`,
        { method: "HEAD" },
      ),
      { params: Promise.resolve({ token }) },
    );
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Language")).toBe(locale);
  },
);

it("falls back to English for an unsupported language without reflecting query content", async () => {
  const response = await GET(
    new Request(
      `https://reports.example.test/reports/service-hours/${token}?lang=%22%3E%3Cscript%3E`,
    ),
    { params: Promise.resolve({ token }) },
  );
  const html = await response.text();
  expect(response.headers.get("Content-Language")).toBe("en");
  expect(html).not.toContain("<script>");
  expect(html).toContain("<h1>School Report</h1>");
});

it("returns 503 with report security headers across GET, HEAD, POST and CSV when shutdown admission is closed", async () => {
  closeShutdownAdmission();
  const params = () => ({ params: Promise.resolve({ token }) });

  const getRes = await GET(
    new Request(
      `https://reports.example.test/reports/service-hours/${token}?lang=zh`,
    ),
    params(),
  );
  expect(getRes.status).toBe(503);
  expect(getRes.headers.get("Content-Language")).toBe("zh");
  expect(getRes.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );
  expect(getRes.headers.get("X-Robots-Tag")).toBe(
    "noindex, nofollow, noarchive, nosnippet",
  );

  const headRes = await HEAD(
    new Request(
      `https://reports.example.test/reports/service-hours/${token}?lang=en`,
      { method: "HEAD" },
    ),
    params(),
  );
  expect(headRes.status).toBe(503);
  expect(await headRes.text()).toBe("");
  expect(headRes.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );
  expect(headRes.headers.get("X-Robots-Tag")).toBe(
    "noindex, nofollow, noarchive, nosnippet",
  );

  const postRes = await POST(
    new Request(
      `https://reports.example.test/reports/service-hours/${token}?lang=zh`,
      { method: "POST" },
    ),
    params(),
  );
  expect(postRes.status).toBe(503);
  expect(postRes.headers.get("Content-Language")).toBe("zh");
  expect(postRes.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );

  const csvRes = await getCsv(
    new Request(
      `https://reports.example.test/reports/service-hours/${token}/csv?lang=en`,
    ),
    params(),
  );
  expect(csvRes.status).toBe(503);
  expect(csvRes.headers.get("Content-Language")).toBe("en");
  expect(csvRes.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0, must-revalidate",
  );
  expect(csvRes.headers.get("X-Robots-Tag")).toBe(
    "noindex, nofollow, noarchive, nosnippet",
  );

  expect(fixture.findUnique).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);
});
