import { performance } from "node:perf_hooks";
import type { IsolatedPgInstance } from "./pg-docker";
import type { RunningNextServer } from "./server-process";
import { buildTrpcBatchUrl, summarizeLatencies } from "./stats";
import type { WorkloadResult } from "./types";

interface WorkloadSpec {
  name: string;
  category: WorkloadResult["category"];
  url: string;
  pathLabel: string;
  concurrency: number;
  warmupRequests: number;
  measuredRequests: number;
  cookie?: string;
  cookies?: readonly string[];
  extraHeaders?: Record<string, string>;
  expectedStatus?: (status: number) => boolean;
  distinctClientIps?: boolean;
  notes?: string;
}

async function runConcurrentHttpBatch(spec: WorkloadSpec): Promise<{
  samplesMs: number[];
  okCount: number;
  errorCount: number;
  statusCounts: Record<string, number>;
  durationMs: number;
}> {
  const samplesMs: number[] = [];
  const statusCounts: Record<string, number> = {};
  let okCount = 0;
  let errorCount = 0;
  let cursor = 0;
  const isOk =
    spec.expectedStatus ??
    (spec.category === "trpc-batch"
      ? (status: number) => status === 200
      : (status: number) => status >= 200 && status < 300);

  const startedAt = performance.now();

  const worker = async (workerIdx: number) => {
    while (true) {
      const idx = cursor++;
      if (idx >= spec.measuredRequests) break;
      const reqStart = performance.now();
      try {
        const headers: Record<string, string> = {
          ...(spec.extraHeaders ?? {}),
        };
        const selectedCookie =
          spec.cookies && spec.cookies.length > 0
            ? spec.cookies[workerIdx % spec.cookies.length]
            : spec.cookie;
        if (selectedCookie) {
          headers.cookie = selectedCookie;
        }
        if (spec.distinctClientIps) {
          // Spread across private 10.x.y.z client IPs using unique idx to avoid collisions.
          const octet3 = Math.floor(idx / 200) % 250;
          const octet4 = (idx % 200) + 1;
          headers["x-signup-client-ip"] = `10.99.${octet3}.${octet4}`;
        }
        const res = await fetch(spec.url, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(20_000),
        });
        let batchHasProcedureError = false;
        if (spec.category === "trpc-batch" && res.status === 200) {
          const text = await res.text();
          try {
            const parsed: unknown = JSON.parse(text);
            if (
              !Array.isArray(parsed) ||
              parsed.some(
                (entry) =>
                  typeof entry !== "object" ||
                  entry === null ||
                  "error" in entry,
              )
            ) {
              batchHasProcedureError = true;
            }
          } catch {
            batchHasProcedureError = true;
          }
        } else {
          // Fully consume body so Node connection reuse and streaming SSR timing are authentic.
          await res.arrayBuffer();
        }
        const elapsed = performance.now() - reqStart;
        samplesMs.push(elapsed);
        const key = batchHasProcedureError
          ? "trpc_batch_error"
          : String(res.status);
        statusCounts[key] = (statusCounts[key] ?? 0) + 1;
        if (!batchHasProcedureError && isOk(res.status)) {
          okCount += 1;
        } else {
          errorCount += 1;
        }
      } catch {
        const elapsed = performance.now() - reqStart;
        samplesMs.push(elapsed);
        statusCounts.network_error = (statusCounts.network_error ?? 0) + 1;
        errorCount += 1;
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(spec.concurrency, spec.measuredRequests) },
    (_, workerIdx) => worker(workerIdx),
  );
  await Promise.all(workers);

  return {
    samplesMs,
    okCount,
    errorCount,
    statusCounts,
    durationMs: performance.now() - startedAt,
  };
}

export async function runHttpAndTrpcWorkloads(options: {
  server: RunningNextServer;
  pg: IsolatedPgInstance;
  concurrency: number;
  requestsPerWorkload: number;
  cookies: {
    admins: readonly string[];
    tutors: readonly string[];
    students: readonly string[];
    translator: string;
  };
}): Promise<WorkloadResult[]> {
  const { server, pg, concurrency, requestsPerWorkload, cookies } = options;
  const baseUrl = server.baseUrl;
  const warmup = Math.min(8, Math.max(2, Math.floor(requestsPerWorkload / 6)));

  // Prime one ETag for the 304 schedule-fingerprint workload.
  let fingerprintEtag: string | null = null;
  try {
    const fpRes = await fetch(
      `${baseUrl}/api/schedule-fingerprint?role=tutor&r=1`,
      {
        headers: {
          cookie: cookies.tutors[0]!,
          "x-signup-client-ip": "10.98.0.1",
        },
      },
    );
    fingerprintEtag = fpRes.headers.get("etag");
    await fpRes.arrayBuffer();
  } catch {
    fingerprintEtag = null;
  }

  const specs: WorkloadSpec[] = [
    // Public SSR routes
    {
      name: "ssr-home",
      category: "ssr-public",
      url: `${baseUrl}/`,
      pathLabel: "/",
      concurrency,
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      distinctClientIps: true,
    },
    {
      name: "ssr-about",
      category: "ssr-public",
      url: `${baseUrl}/about`,
      pathLabel: "/about",
      concurrency,
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      distinctClientIps: true,
    },
    {
      name: "ssr-help",
      category: "ssr-public",
      url: `${baseUrl}/help`,
      pathLabel: "/help",
      concurrency,
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      distinctClientIps: true,
    },
    {
      name: "ssr-tutee-signup",
      category: "ssr-public",
      url: `${baseUrl}/tutee-signup`,
      pathLabel: "/tutee-signup",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      distinctClientIps: true,
    },

    // Authenticated SSR routes (round-robin across distinct accounts per role)
    {
      name: "ssr-admin",
      category: "ssr-auth",
      url: `${baseUrl}/admin`,
      pathLabel: "/admin",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: Math.max(20, Math.floor(requestsPerWorkload * 0.75)),
      cookies: cookies.admins,
      distinctClientIps: true,
    },
    {
      name: "ssr-tutor-dashboard",
      category: "ssr-auth",
      url: `${baseUrl}/dashboard`,
      pathLabel: "/dashboard",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: Math.max(20, Math.floor(requestsPerWorkload * 0.75)),
      cookies: cookies.tutors,
      distinctClientIps: true,
    },
    {
      name: "ssr-student-portal",
      category: "ssr-auth",
      url: `${baseUrl}/student`,
      pathLabel: "/student",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: Math.max(20, Math.floor(requestsPerWorkload * 0.75)),
      cookies: cookies.students,
      distinctClientIps: true,
    },

    // Key tRPC batch queries
    {
      name: "trpc-public-features-languages",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "program.features" },
        { path: "i18n.languages" },
      ]),
      pathLabel: "/api/trpc/program.features,i18n.languages?batch=1",
      // Bounded to <=6 concurrent to stay inside signup-admission's 8-slot DB read lease.
      concurrency: Math.min(concurrency, 6),
      warmupRequests: Math.min(4, warmup),
      measuredRequests: Math.min(requestsPerWorkload, 40),
      distinctClientIps: true,
      notes:
        "Public cached features + languages batch (signup read lane, lease cap 8).",
    },
    {
      name: "trpc-signup-bootstrap",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "tutee.signupOptions" },
        { path: "tutee.surveyPolicy", input: { locale: "en" } },
      ]),
      pathLabel: "/api/trpc/tutee.signupOptions,tutee.surveyPolicy?batch=1",
      // 2 parallel read-lease procedures per batch: 4 batches x 2 = 8 == SIGNUP_READ_LEASE_SLOTS.
      concurrency: Math.min(concurrency, 4),
      warmupRequests: Math.min(4, warmup),
      measuredRequests: Math.min(requestsPerWorkload, 40),
      distinctClientIps: true,
      notes:
        "Legacy /tutee-signup 2-proc bootstrap batch (2 parallel read-lease procedures per batch, bounded to 4x2=8 slots).",
    },
    {
      name: "trpc-signup-bootstrap-v2",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "tutee.signupBootstrap", input: { locale: "en" } },
      ]),
      pathLabel: "/api/trpc/tutee.signupBootstrap?batch=1",
      // Single read-lease procedure per request (cap 8 slots -> <=6 concurrent stays 0 rejections).
      concurrency: Math.min(concurrency, 6),
      warmupRequests: Math.min(4, warmup),
      measuredRequests: Math.min(requestsPerWorkload, 40),
      distinctClientIps: true,
      notes:
        "Post-#1546 consolidated single-lease /tutee-signup bootstrap (options + policy + captcha in 1 admission call).",
    },
    {
      name: "trpc-admin-dashboard-summary",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [{ path: "admin.dashboardSummary" }]),
      pathLabel: "/api/trpc/admin.dashboardSummary?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
      notes:
        "Post-#1546 compact /admin dashboard summary replacing full pairings/tutees/sessions table loads.",
    },
    {
      name: "trpc-admin-activity-feed",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [{ path: "admin.activityFeed" }]),
      pathLabel: "/api/trpc/admin.activityFeed?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
      notes:
        "Post-#1546 server-filtered single-query feed for /admin/activity.",
    },
    {
      name: "trpc-notification-unread-count",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [{ path: "notification.unreadCount" }]),
      pathLabel: "/api/trpc/notification.unreadCount?batch=1",
      concurrency,
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
      notes:
        "Post-#1546 standalone unread notification count query.",
    },
    {
      name: "trpc-messaging-inbox-page",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        {
          path: "messaging.inboxPage",
          input: { page: 0, unreadOnly: false },
        },
      ]),
      pathLabel: "/api/trpc/messaging.inboxPage?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
      notes:
        "Post-#1546 optimized direct-messaging inbox page read.",
    },
    {
      name: "trpc-localization-strings",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "localization.strings", input: { locale: "zh" } },
      ]),
      pathLabel: "/api/trpc/localization.strings?batch=1",
      // Single translator account bounded below MAX_AUTH_IN_FLIGHT_PER_USER=6.
      concurrency: Math.min(concurrency, 4),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookie: cookies.translator,
      distinctClientIps: true,
      notes:
        "Translator localization string table read for zh locale (authenticated as translator@example.test with canTranslate=true).",
    },
    {
      name: "trpc-admin-dashboard-batch",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "admin.pairings" },
        { path: "admin.periodSummary", input: {} },
        { path: "admin.tutees" },
        { path: "admin.pendingSignupCount" },
        { path: "admin.navQueueCounts" },
      ]),
      pathLabel:
        "/api/trpc/admin.pairings,admin.periodSummary,admin.tutees,admin.pendingSignupCount,admin.navQueueCounts?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
      notes:
        "5-procedure /admin batch exercising REQUEST_ACCOUNT_CACHE deduplication.",
    },
    {
      name: "trpc-admin-secondary-batch",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "admin.activitySummary" },
        { path: "admin.sessions" },
        { path: "admin.crewSummary" },
      ]),
      pathLabel:
        "/api/trpc/admin.activitySummary,admin.sessions,admin.crewSummary?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
    },
    {
      name: "trpc-auth-shell-batch",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "account.me" },
        { path: "notification.unreadCount" },
        { path: "notification.list" },
        { path: "program.calendar" },
      ]),
      pathLabel:
        "/api/trpc/account.me,notification.unreadCount,notification.list,program.calendar?batch=1",
      concurrency,
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.admins,
      distinctClientIps: true,
    },
    {
      name: "trpc-tutor-dashboard-batch",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "tutor.me" },
        { path: "tutor.myPairings" },
        { path: "tutor.myMonthlyTotal" },
        {
          path: "sessionPlanning.agenda",
          input: {
            role: "tutor",
            includeRecurringSchedule: true,
            compactNotices: true,
          },
        },
      ]),
      pathLabel:
        "/api/trpc/tutor.me,tutor.myPairings,tutor.myMonthlyTotal,sessionPlanning.agenda?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.tutors,
      distinctClientIps: true,
    },
    {
      name: "trpc-student-portal-batch",
      category: "trpc-batch",
      url: buildTrpcBatchUrl(baseUrl, [
        { path: "student.me", input: { page: 0 } },
        { path: "studentWorkflow.mine" },
      ]),
      pathLabel: "/api/trpc/student.me,studentWorkflow.mine?batch=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload,
      cookies: cookies.students,
      distinctClientIps: true,
    },

    // Lightweight live REST endpoints
    {
      name: "rest-health-probe",
      category: "rest-live",
      url: `${baseUrl}/api/trpc/health`,
      pathLabel: "/api/trpc/health",
      concurrency: Math.max(concurrency, 16),
      warmupRequests: warmup,
      measuredRequests: requestsPerWorkload * 2,
    },
    {
      name: "rest-schedule-fingerprint-304",
      category: "rest-live",
      url: `${baseUrl}/api/schedule-fingerprint?role=tutor&r=1`,
      pathLabel: "/api/schedule-fingerprint?role=tutor&r=1",
      concurrency: Math.min(concurrency, 8),
      warmupRequests: 2,
      // Stay comfortably within per-user 60/min cap.
      measuredRequests: Math.min(35, requestsPerWorkload),
      cookie: cookies.tutors[0]!,
      distinctClientIps: true,
      extraHeaders: fingerprintEtag ? { "if-none-match": fingerprintEtag } : {},
      expectedStatus: (s) => s === 200 || s === 304,
      notes: fingerprintEtag
        ? `Sent If-None-Match: ${fingerprintEtag}`
        : "No ETag available during warmup.",
    },
    {
      name: "backpressure-public-ingress-burst",
      category: "backpressure",
      url: buildTrpcBatchUrl(baseUrl, [{ path: "tutee.signupOptions" }]),
      pathLabel: "/api/trpc/tutee.signupOptions?batch=1 (48x burst)",
      concurrency: 48,
      warmupRequests: 0,
      measuredRequests: 48,
      distinctClientIps: true,
      expectedStatus: (s) => s === 200 || s === 429,
      notes:
        "Intentional 48-way burst against PUBLIC_IN_FLIGHT_MAX=32 / signup read lease=8 to prove clean 429 shedding with 0 5xx.",
    },
  ];

  const results: WorkloadResult[] = [];
  for (const spec of specs) {
    if (spec.warmupRequests > 0) {
      await runConcurrentHttpBatch({
        ...spec,
        measuredRequests: spec.warmupRequests,
      });
    }
    await pg.resetPgStatStatements();
    const run = await runConcurrentHttpBatch(spec);
    const sql = await pg.snapshotPgStatStatements(spec.measuredRequests);
    const latency = summarizeLatencies(run.samplesMs, {
      okCount: run.okCount,
      errorCount: run.errorCount,
      statusCounts: run.statusCounts,
      durationMs: run.durationMs,
    });
    results.push({
      name: spec.name,
      category: spec.category,
      method: "GET",
      path: spec.pathLabel,
      concurrency: spec.concurrency,
      measuredRequests: spec.measuredRequests,
      warmupRequests: spec.warmupRequests,
      latency,
      sql,
      ...(spec.notes ? { notes: spec.notes } : {}),
    });
  }

  return results;
}
