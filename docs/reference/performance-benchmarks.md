# Live Load, Soak & Chaos Benchmarks

Repeatable end-to-end runtime benchmark and disaster-recovery harness under [`scripts/bench/`](../../scripts/bench/run-live-bench.ts) that boots an isolated **PostgreSQL 16** container (`postgres:16-alpine` with `pg_stat_statements` and production-matched memory/connection settings) and a real production **`next start`** server (`SHBS_LOCK_DAG_ASSERT=1`, `--max-old-space-size=640`) to measure latency, SQL query volume, SSE + authenticated-mutation fanout, memory stability, and lifecycle/chaos/DR resilience.

## Running the harness

Prerequisites: Docker daemon running and an up-to-date production build (`npm run build`).

```bash
# Full run (100 SSE clients, 150s read+mutation soak, 60 req/workload, allocateSlotCohort, cold-start, SIGTERM, backup/restore + operator-site/reconcile DR)
npm run bench:live

# Fast smoke run (40 SSE clients, 30s soak, 24 req/workload)
npm run bench:live -- --quick

# Dedicated loopback ports and explicit report path (artifacts stay in ignored outputs/)
npm run bench:live -- --pg-port 5443 --server-port 3043 --soak-seconds 150 --sse-clients 100 --concurrency 12 --requests 60 --output outputs/bench/custom.json
```

Safety and isolation guarantees:

- Boots a disposable `postgres:16-alpine` Compose service on an ephemeral (or explicit `--pg-port`) loopback port (`shbs_bench_test`, `max_connections=40`) and tears down all containers (including the temporary maintenance PG16 container used for `operator-site`/`operator-reconcile`), volumes, and temp files on exit (`finally` + `SIGINT`/`SIGTERM`).
- Never reads or mutates local `.env` or any existing PostgreSQL container/database.
- Uses isolated ephemeral `AUTH_SECRET`, `OPS_METRICS_TOKEN`, and canonical RFC 2606 HTTPS `AUTH_URL` (`https://bench.shbs-tutoring.invalid`), and explicitly overrides all `SMTP_*`, `EMAIL_*`, `BACKUP_*` upload/heartbeat, and `RESTORE_*` variables to empty/local values so neither Next.js nor `backup.sh`/`restore-rehearsal.sh` can reload external targets from a local `.env`.
- Applies all Prisma migrations, runs `prisma/seed.ts` (`SHBS_DEMO_SEED=1`), and layers deterministic school-scale fixtures ([`seed-scale.ts`](../../scripts/bench/seed-scale.ts)) guarded by [`assertIsolatedTestDatabase`](../../src/server/database-test-safety.ts).

## Verified Post-#1548 Baseline (2026-12-27)

Measured on a Windows x64 workstation (13th Gen Intel Core i5-13400F, 16 logical CPUs, 31.8 GiB RAM, Node `v24.16.0`, Docker `postgres:16-alpine` on `127.0.0.1:5443` + `next start` on `127.0.0.1:3043` + `node:22-alpine` for POSIX `SIGTERM` drain) against post-#1548 `origin/main` (`6bfb16baa`, including #1542 auth hardening, #1544 22 runtime fixes, #1545 architecture refactor, #1546 DB query optimizations, #1547 E2E matrix, and #1548 seam fixes) plus the two live bugs fixed below.

- **Seeded scale dataset**: 158 users (including 100 dedicated eligible SSE accounts), 58 tutors, 178 tutees, 101 pairings (including combined pairing groups + `AUTO` cohort fixtures), 429 sessions, 334 notifications, 73 direct messages, 187 applied migrations.
- **Runtime & DB limits**: PostgreSQL `max_connections=40`, `shared_buffers=128MB`, `work_mem=4MB`, app `DATABASE_POOL_MAX=15`, `NODE_OPTIONS=--max-old-space-size=640`, `SHBS_LOCK_DAG_ASSERT=1` (`0` Lock-DAG violations across the entire run).

### 1. Concurrent HTTP, SSR, tRPC & REST latency (`pg_stat_statements`) vs. Pre-#1546 Baseline

Pre-#1546 baseline values in parentheses are from the 2026-12-26 measurement against `dc1d4b8f7` on the same machine.

| Workload | Category | Conc. | Reqs | `p50` (ms) | `p95` (ms) | `p99` (ms) | Req/s | SQL/req (Pre-#1546) | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | SSR public | 12 | 60 | 107.29 | 127.63 *(182.08)* | 137.70 | 108.87 | **0.00** *(4.50)* | 0 |
| `/about` | SSR public | 12 | 60 | 92.33 | 107.12 *(140.86)* | 107.76 | 127.33 | **0.00** *(4.37)* | 0 |
| `/help` | SSR public | 12 | 60 | 96.76 | 110.40 *(155.91)* | 111.88 | 125.82 | **0.00** *(3.72)* | 0 |
| `/tutee-signup` | SSR public | 8 | 60 | 122.56 | 156.95 *(191.78)* | 168.77 | 61.81 | **22.00** *(36.50)* | 0 |
| `/admin` | SSR auth (`HEAD`/`ADMIN`) | 8 | 45 | 360.38 | 449.11 *(1013.18)* | 494.94 | 21.41 | **52.00** *(134.18)* | 0 |
| `/dashboard` | SSR auth (`TUTOR`) | 8 | 45 | 270.13 | 292.45 *(360.35)* | 297.79 | 28.94 | **33.00** *(24.76)* | 0 |
| `/student` | SSR auth (`STUDENT`) | 8 | 45 | 159.19 | 182.61 *(254.76)* | 182.98 | 48.06 | **16.00** *(24.62)* | 0 |
| `program.features,i18n.languages` | tRPC batch | 6 | 40 | 14.81 | 22.03 *(46.91)* | 22.05 | 377.24 | **0.00** *(0.90)* | 0 |
| `tutee.signupOptions,tutee.surveyPolicy` | tRPC batch (legacy 2-lease) | 4 | 40 | 112.13 | 147.29 *(198.90)* | 169.46 | 33.99 | **55.00** *(78.95)* | 0 |
| `tutee.signupBootstrap` *(new #1546)* | tRPC single-lease | 6 | 40 | 115.87 | 153.35 | 194.04 | 50.64 | **43.00** | 0 |
| `admin.dashboardSummary` *(new #1546)* | tRPC compact read | 8 | 60 | 145.22 | 180.43 | 200.12 | 53.62 | **37.00** | 0 |
| `admin.activityFeed` *(new #1546)* | tRPC compact read | 8 | 60 | 206.38 | 228.17 | 276.97 | 37.95 | **63.00** | 0 |
| `notification.unreadCount` | tRPC read | 12 | 60 | 76.72 | 87.53 | 89.46 | 148.61 | **6.00** | 0 |
| `messaging.inboxPage` | tRPC read | 8 | 60 | 100.26 | 112.39 | 116.98 | 78.08 | **19.00** | 0 |
| `localization.strings` (`zh`) | tRPC translator read | 4 | 60 | 307.75 | 375.00 | 395.94 | 12.77 | **7.00** | 0 |
| `admin.pairings,periodSummary,tutees,pendingSignupCount,navQueueCounts` | tRPC batch (5 proc) | 8 | 60 | 564.98 | 738.36 *(785.67)* | 779.86 | 13.16 | **81.00** *(95.93)* | 0 |
| `admin.activitySummary,sessions,crewSummary` | tRPC batch (3 proc) | 8 | 60 | 316.79 | 373.42 *(447.35)* | 383.56 | 23.63 | **41.05** *(52.80)* | 0 |
| `account.me,notification.unreadCount,list,program.calendar` | tRPC batch (4 proc) | 12 | 60 | 157.13 | 265.44 *(241.00)* | 274.43 | 67.56 | **18.00** *(39.53)* | 0 |
| `tutor.me,myPairings,myMonthlyTotal,sessionPlanning.agenda` | tRPC batch (4 proc) | 8 | 60 | 264.39 | 302.94 *(348.80)* | 318.57 | 29.24 | **98.00** *(119.63)* | 0 |
| `student.me,studentWorkflow.mine` | tRPC batch (2 proc) | 8 | 60 | 240.81 | 270.73 *(313.52)* | 296.76 | 32.99 | **68.87** *(92.27)* | 0 |
| `/api/trpc/health` | REST probe | 16 | 120 | 34.37 | 41.79 *(43.66)* | 41.89 | 447.90 | **0.00** *(0.00)* | 0 |
| `/api/schedule-fingerprint?role=tutor&r=1` (`If-None-Match` 304) | REST live poll | 8 | 35 | 47.24 | 55.88 *(98.16)* | 64.15 | 157.03 | **1.00** *(1.00)* | 0 |
| `tutee.signupOptions` 48× burst | Backpressure probe | 48 | 48 | 199.95 | 335.81 *(382.26)* | 359.44 | 133.26 | **8.83** *(8.83)* | 0 (`8×200`, `40×429`) |

Direct real-PG16 cohort allocator microbenchmark ([`scripts/bench/db-microbench.ts`](../../scripts/bench/db-microbench.ts)):

| Operation | Scope | Iterations | `p50` (ms) | `p95` (ms) | `p99` (ms) | `pg_stat_statements` calls/iter | Lock-DAG violations | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `allocateSlotCohort` (`activeOnly: true`, rolled-back real PG16 tx) | 14 confirmed pairings, 2 combined groups | 30 | 381.62 | 593.57 | 594.62 | 731 *(incl. PL/pgSQL trigger sub-statements)* | 0 | 0 |

Notes:

- `/admin` SSR dropped from `1013.18 ms` `p95` / `134.18` SQL/req to **`449.11 ms` `p95` / `52.00` SQL/req** (`2.26×` faster, `-61%` SQL), and `admin.dashboardSummary` serves the dashboard summary in `180.43 ms` `p95` / `37.00` SQL/req versus the legacy 5-procedure batch (`785.67 ms` `p95` / `95.93` SQL/req — **`4.35×` faster**).
- Public cached SSR (`/`, `/about`, `/help`) and `program.features,i18n.languages` dropped to **`0.00` SQL/req** after warmup.
- `tutee.signupBootstrap` combines options, policy, and CAPTCHA public config under one durable read-admission lease (`43.00` SQL/req vs. `55.00` for legacy 2-procedure options + policy alone, at `50.64` req/s vs. `33.99` req/s).
- Multi-user authenticated concurrency distributes across distinct accounts per role to honor post-#1542 per-user ingress fairness (`MAX_AUTH_IN_FLIGHT_PER_USER=6`, `TRPC_AUTH_MAX_OPS_PER_USER=600/min`); `localization.strings` authenticates as `translator@example.test` (`canTranslate=true`).
- `allocateSlotCohort` executes inside rolled-back real PG16 transactions with `pg_stat_statements.track=all`, which counts internal PL/pgSQL trigger statements (`recovery_change_journal` and sibling `roomVersion` triggers) per updated pairing row alongside batched CTE releases.

### 2. 100-client concurrent SSE fanout, authenticated mutations & 150 s memory soak

| Metric | Measured result |
| --- | --- |
| Concurrent SSE connections (`/api/schedule-events`) | `100 / 100` connected in `331.83 ms` (`activeStreams=100`, `activeUsers=100`) |
| `NOTIFY shbs_schedule` fanout (5 waves × 100 clients) | `500 / 500` delivered (`100%`), `p50` `154.97–160.44 ms`, `p95` `156.05–161.60 ms` (includes `CHANGE_COALESCE_MS = 150 ms`) |
| Authenticated tRPC mutation → SSE fanout (`admin.createRoom`, 3 waves × 100 clients) | `300 / 300` delivered (`100%`), HTTP `200` (`27.1–40.1 ms` mutation latency), SSE `p50` `180.73–191.79 ms`, `p95` `181.87–192.87 ms` |
| Reconnect / jitter resilience (3 waves × 30 clients) | `90 / 90` reconnected cleanly (`0` failures), `activeStreams` restored to `100` |
| PG LISTEN backend drop (`pg_terminate_backend`) | Reconnected in `1031.37 ms` (`disconnectCount: 0 → 1`), `100 / 100` clients received `event: resync` |
| 150 s sustained soak (100 SSE + 2,650 HTTP/tRPC reqs + 235 real authenticated mutations + rolling SSE churn, `SHBS_LOCK_DAG_ASSERT=1`, `--max-old-space-size=640`) | `0` request errors, `0` mutation errors, `0` Lock-DAG violations; steady-state RSS `549.96 → 564.16 MiB` (`peak 564.16 MiB`, slope `+4.52 MiB/min`, down `76.5 MiB` from pre-#1546 peak `640.7 MiB`); `heapUsed` `382.81 → 273.90 MiB` (slope `-9.80 MiB/min`); max event-loop `p95` lag `31.64 ms`; DB pool peak `15/15` (`active=15`, `wait=23`, `errorsTotal=0`) |
| Post-drain listener cleanup | `activeStreams = 0`, `activeUsers = 0` (zero leaked listeners) |

### 3. Chaos, lifecycle & full Disaster-Recovery rehearsal

| Check | Measured result |
| --- | --- |
| Cold-start DB connection burst (40 concurrent reqs, `DATABASE_POOL_MAX=15`) | `40 / 40` HTTP `200`, `p95 = 2328.88 ms` *(pre-#1546: `3821.7 ms`)*, peak `shbs-web = 15/15`, `shbs-pg-listener = 1`, total PG = `17/40`, `dbPool.errorsTotal = 0` |
| Mid-flight POSIX `SIGTERM` graceful drain (20 open SSE + 8 in-flight `/admin` & tRPC batch reqs in `node:22-alpine` standalone, `SHBS_LOCK_DAG_ASSERT=1`) | `/api/trpc/health` → `503`, `/api/internal/status` → `503`, `20/20` SSE closed (`628.11 ms`), **`8/8` in-flight requests completed `200 OK`**, `[shutdown] graceful shutdown complete`, exit code `143` in `2.14 s` |
| Unmodified `scripts/backup.sh` + `scripts/restore-rehearsal.sh` | Backup `2.01 s` (`520,174` bytes `.sql.gz`, `.sha256` & `.backup-status.prom` verified); restore rehearsal `8.38 s` (`status=RESTORE_OK`, `187` migrations, `3/3` core tables, `168` total tables, disposable DB dropped; optional `age` roundtrip skipped on Windows host where `age`/`age-keygen` are not installed) |
| Full `operator-site` → `operator-reconcile` real-PG16 DR roundtrip (separate maintenance PG16 container `shbs_recovery_ops` + `NOLOGIN` source placeholder) | `createSitePlan` `132.8 ms` → `stageSitePlan` `4.995 s` (`SEALED_STAGING_ONLY`, `current-site.dump` SHA-256 verified) → `createSiteReconciliationPlan` `677.5 ms` → `applySiteReconciliation` `3.742 s` (`SECURITY_RECONCILED_SEALED`, `158` accounts reconciled, `0` restored `passwordHash` values remaining, staging DB remained sealed `datallowconn=false`, maintenance container cleaned up) |

## Real bugs surfaced & fixed by the live benchmark

### Post-#1548 live load, soak & DR verification (2026-12-27)

1. **Session-planning infinite `:r1 → :r2 → :r3` publication/invalidation loop for active tutors without eligible login accounts**:
   - **Symptom**: On the first post-#1548 live run, the background `session_planning` worker held `pg_advisory_xact_lock('session-planning')` continuously across the entire benchmark, executing `1,040+` `SessionPlan`/`SessionPlanCohort`/`SessionPlanParticipant` updates in 43 s, degrading `allocateSlotCohort` to `4,112 ms` `p50` (`5,590` SQL/call), and minting `+130` new `:r1`/`:r2`/`:r3` `SessionPlan` revisions on every single sweep without ever draining `SchedulingDirtyEvent`.
   - **Root cause**: `runSessionPlanningWindow` in [`src/server/session-planning/window-and-sweep.ts`](../../src/server/session-planning/window-and-sweep.ts) queried `tx.pairing.findMany` filtering only `tutor: { status: "ACTIVE" }`, while `sourceIsCurrent` in [`src/server/session-planning/source-currency.ts`](../../src/server/session-planning/source-currency.ts) immediately invalidated any plan whose tutor lacked a linked non-`VIEWER`, non-suspended, non-revoked, non-departed `User` account. Each sweep therefore invalidated the previous pass's plans and immediately minted a fresh `:r(N+1)` revision in the same transaction, re-triggering `scheduling_source_dirty` forever. Separately, `reconcileOrdinaryPlans` in [`src/server/session-planning/reconciliation.ts`](../../src/server/session-planning/reconciliation.ts) issued an unconditional `SessionPlan.update` even when `sourceScheduleFingerprint` already equaled `scheduleHash`, firing redundant `scheduling_source_dirty` triggers.
   - **Fix**: Aligned `runSessionPlanningWindow`'s `pairing.findMany` tutor filter with `sourceIsCurrent`'s live-account authority predicate and guarded `reconcileOrdinaryPlans`'s fingerprint write with `plan.sourceScheduleFingerprint !== scheduleHash`. Added unit regression coverage in [`src/server/session-planning/maintenance.test.ts`](../../src/server/session-planning/maintenance.test.ts). Verified warm sweeps now converge to `0` pending dirty events in `23 ms`.

2. **Whole-site DR `operator-reconcile` blocked by production `pg_stat_statements` extension**:
   - **Symptom**: Running the end-to-end `backup.sh` → `operator-site` → `operator-reconcile` DR roundtrip against real PostgreSQL 16 with `pg_stat_statements` enabled (matching production [`docker-compose.yml`](../../docker-compose.yml)) failed closed with `UNREVIEWED_PUBLIC_RECOVERY_SCHEMA`.
   - **Root cause**: `securityManifest` and `readReconciliationSnapshot` in [`src/server/recovery/operator-reconcile.ts`](../../src/server/recovery/operator-reconcile.ts) queried `information_schema.columns WHERE table_schema='public'`, which includes extension-owned views (`public.pg_stat_statements`, `public.pg_stat_statements_info`).
   - **Fix**: Narrowed the public schema catalog query in [`src/server/recovery/operator-reconcile.ts`](../../src/server/recovery/operator-reconcile.ts) to exclude only genuine `pg_stat_statements` extension-owned views (`pg_depend.deptype='e'`, `pg_class.relkind='v'`, `pg_extension.extname='pg_stat_statements'`), preserving strict fail-closed review for all base tables, user views, and other extensions. Added regression coverage in [`src/server/recovery/operator-reconcile.test.ts`](../../src/server/recovery/operator-reconcile.test.ts) and verified the full real-PG16 DR roundtrip (`SEALED_STAGING_ONLY` → `SECURITY_RECONCILED_SEALED`).

### Pre-#1546 live POSIX `SIGTERM` drain verification (2026-12-26)

During the first live POSIX `SIGTERM` drain run against `dc1d4b8f7`, `7/8` to `8/8` mid-flight `/admin` SSR and `/api/trpc/*` requests failed with `terminated` even though the server logged `[shutdown] graceful shutdown complete` and exited `143`.

- **Root cause**: `withInFlightRequest` in [`src/proxy.ts`](../../src/proxy.ts) released as soon as `proxy()` returned `NextResponse.next()` (before App Router SSR rendered), and `withInFlightRequest` in Route Handlers released as soon as the Web `Response` object resolved (before Next.js's `http.Server` finished writing the response body to the TCP socket). Because `NEXT_MANUAL_SIG_HANDLE=1` skips Next's default `server.close()` handler, `process.exit(143)` reset open sockets mid-response.
- **Fix**: [`src/server/shutdown.ts`](../../src/server/shutdown.ts) installs `installHttpServerShutdownTracker()` (wired from [`src/instrumentation.ts`](../../src/instrumentation.ts)) subscribing to Node's built-in `http.server.request.start` `diagnostics_channel`. Every non-probe, non-SSE HTTP request stays counted until `ServerResponse` emits `finish` or `close`, and `closeTrackedHttpServers()` drains observed HTTP servers before `process.exit(143)`. Verified with real-HTTP unit regression tests in [`src/server/shutdown.test.ts`](../../src/server/shutdown.test.ts) and re-confirmed `8/8` mid-flight completions on post-#1548.

[Technical reference](README.md) · [Documentation home](../README.md).
