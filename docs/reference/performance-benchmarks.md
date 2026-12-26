# Live Load, Soak & Chaos Benchmarks

Repeatable end-to-end runtime benchmark harness under [`scripts/bench/`](../../scripts/bench/run-live-bench.ts) that boots an isolated **PostgreSQL 16** container (`postgres:16-alpine` with `pg_stat_statements` and production-matched memory/connection settings) and a real production **`next start`** server to measure latency, SQL query volume, SSE fanout, memory stability, and lifecycle/chaos resilience.

## Running the harness

Prerequisites: Docker daemon running and an up-to-date production build (`npm run build`).

```bash
# Full run (100 SSE clients, 150s memory soak, 60 req/workload, cold-start, SIGTERM, backup/restore)
npm run bench:live

# Fast smoke run (40 SSE clients, 30s soak, 24 req/workload)
npm run bench:live -- --quick

# Custom parameters and explicit report path (artifacts stay in ignored outputs/)
npm run bench:live -- --soak-seconds 180 --sse-clients 100 --concurrency 12 --requests 60 --output outputs/bench/custom.json
```

Safety and isolation guarantees:

- Boots a disposable `postgres:16-alpine` Compose service on an ephemeral loopback port (`shbs_bench_test`, `max_connections=40`) and tears down its container, volumes, and temp files on exit (`finally` + `SIGINT`/`SIGTERM`).
- Never reads or mutates local `.env` or any existing PostgreSQL container/database.
- Uses isolated ephemeral `AUTH_SECRET` and `OPS_METRICS_TOKEN`, and explicitly overrides all `SMTP_*`, `EMAIL_*`, `BACKUP_*` upload/heartbeat, and `RESTORE_*` variables to empty/local values so neither Next.js nor `backup.sh`/`restore-rehearsal.sh` can reload external targets from a local `.env`.
- Applies all Prisma migrations, runs `prisma/seed.ts` (`SHBS_DEMO_SEED=1`), and layers deterministic school-scale fixtures ([`seed-scale.ts`](../../scripts/bench/seed-scale.ts)) guarded by [`assertIsolatedTestDatabase`](../../src/server/database-test-safety.ts).

## Verified baseline (2026-12-26)

Measured on a Windows x64 workstation (13th Gen Intel Core i5-13400F, 16 logical CPUs, 31.8 GiB RAM, Node `v24.16.0`, Docker `postgres:16-alpine` + `node:22-alpine` for POSIX `SIGTERM` drain) against base revision `dc1d4b8f7` with the graceful-shutdown fix in [`src/server/shutdown.ts`](../../src/server/shutdown.ts) and [`src/instrumentation.ts`](../../src/instrumentation.ts).

- **Seeded scale dataset**: 158 users (including 100 dedicated eligible SSE accounts), 56 tutors, 175 tutees, 98 pairings, 429 sessions, 314 notifications, 184 applied migrations.
- **Database limits**: PostgreSQL `max_connections=40`, `shared_buffers=128MB`, `work_mem=4MB`, app `DATABASE_POOL_MAX=15`.

### 1. Concurrent HTTP, SSR, tRPC & REST latency (`pg_stat_statements`)

| Workload | Category | Conc. | Reqs | `p50` (ms) | `p95` (ms) | `p99` (ms) | Req/s | SQL/req | Errors |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `/` | SSR public | 12 | 60 | 116.19 | 182.08 | 182.56 | 92.99 | 4.50 | 0 |
| `/about` | SSR public | 12 | 60 | 128.30 | 140.86 | 185.34 | 92.96 | 4.37 | 0 |
| `/help` | SSR public | 12 | 60 | 111.89 | 155.91 | 156.80 | 100.62 | 3.72 | 0 |
| `/tutee-signup` | SSR public | 8 | 60 | 140.45 | 191.78 | 193.19 | 53.15 | 36.50 | 0 |
| `/admin` | SSR auth (`HEAD`) | 8 | 45 | 873.32 | 1013.18 | 1015.37 | 8.61 | 134.18 | 0 |
| `/dashboard` | SSR auth (`TUTOR`) | 8 | 45 | 303.62 | 360.35 | 365.53 | 26.00 | 24.76 | 0 |
| `/student` | SSR auth (`STUDENT`) | 8 | 45 | 225.56 | 254.76 | 256.34 | 35.39 | 24.62 | 0 |
| `program.features,i18n.languages` | tRPC batch | 6 | 40 | 31.62 | 46.91 | 46.95 | 180.62 | 0.90 | 0 |
| `tutee.signupOptions,tutee.surveyPolicy` | tRPC batch (read lease) | 4 | 40 | 152.60 | 198.90 | 243.62 | 25.82 | 78.95 | 0 |
| `admin.pairings,periodSummary,tutees,pendingSignupCount,navQueueCounts` | tRPC batch (5 proc) | 8 | 60 | 674.39 | 785.67 | 847.45 | 11.40 | 95.93 | 0 |
| `admin.activitySummary,sessions,crewSummary` | tRPC batch (3 proc) | 8 | 60 | 353.73 | 447.35 | 449.60 | 21.13 | 52.80 | 0 |
| `account.me,notification.unreadCount,list,program.calendar` | tRPC batch (4 proc) | 12 | 60 | 216.43 | 241.00 | 250.78 | 55.20 | 39.53 | 0 |
| `tutor.me,myPairings,myMonthlyTotal,sessionPlanning.agenda` | tRPC batch (4 proc) | 8 | 60 | 277.24 | 348.80 | 379.51 | 26.63 | 119.63 | 0 |
| `student.me,studentWorkflow.mine` | tRPC batch (2 proc) | 8 | 60 | 238.10 | 313.52 | 344.52 | 31.33 | 92.27 | 0 |
| `/api/trpc/health` | REST probe | 16 | 120 | 34.79 | 43.66 | 43.82 | 448.48 | 0.00 | 0 |
| `/api/schedule-fingerprint?role=tutor&r=1` (`If-None-Match` 304) | REST live poll | 8 | 35 | 46.68 | 98.16 | 103.26 | 143.16 | 1.00 | 0 |
| `tutee.signupOptions` 48× burst | Backpressure probe | 48 | 48 | 240.63 | 382.26 | 401.69 | 119.25 | 8.83 | 0 (`8×200`, `40×429`) |

Notes:

- `tutee.signupOptions,tutee.surveyPolicy` executes 2 procedures in parallel, each acquiring a DB `read` lease from the 8-slot `signup-admission` pool (`4 × 2 = 8` stays at 0 rejections; bursting 48× cleanly sheds 40 excess requests with HTTP `429` and zero `5xx`).
- `/api/trpc/health` serves 448 req/s at `0.00` SQL/req via its 1.5 s coalesced probe cache; `/api/schedule-fingerprint` executes exactly `1.00` SQL/req via its single-statement CTE and returns `304 Not Modified` on ETag match.

### 2. 100-client concurrent SSE fanout, reconnect & 150 s memory soak

| Metric | Measured result |
| --- | --- |
| Concurrent SSE connections (`/api/schedule-events`) | `100 / 100` connected in `324.2 ms` (`activeStreams=100`, `activeUsers=100`) |
| `NOTIFY shbs_schedule` fanout (5 waves × 100 clients) | `500 / 500` delivered (`100%`), `p50` `153.5–168.2 ms`, `p95` `154.4–168.8 ms` (includes `CHANGE_COALESCE_MS = 150 ms`) |
| Reconnect / jitter resilience (3 waves × 30 clients) | `90 / 90` reconnected cleanly (`0` failures), `activeStreams` restored to `100` |
| PG LISTEN backend drop (`pg_terminate_backend`) | Reconnected in `1031.4 ms` (`disconnectCount: 0 → 1`), `100 / 100` clients received `event: resync` |
| 150 s sustained soak (100 SSE + 3,838 HTTP/tRPC reqs + 14 fanouts + rolling SSE churn) | `0` request errors; GC troughs stayed flat at `270–272 MiB` `heapUsed` (`611–618 MiB` RSS, `640.7 MiB` peak RSS); max event-loop `p95` lag `41.7 ms` |
| Post-drain listener cleanup | `activeStreams = 0`, `activeUsers = 0` (zero leaked listeners) |

### 3. Chaos & lifecycle checks

| Check | Measured result |
| --- | --- |
| Cold-start DB connection burst (40 concurrent reqs, `DATABASE_POOL_MAX=15`) | `40 / 40` HTTP `200`, `p95 = 3821.7 ms`, peak `shbs-web = 15/15`, `shbs-pg-listener = 1`, total PG = `17/40`, `dbPool.errorsTotal = 0` |
| Mid-flight POSIX `SIGTERM` graceful drain (20 open SSE + 8 in-flight `/admin` & tRPC batch reqs in `node:22-alpine` standalone) | `/api/trpc/health` → `503`, `/api/internal/status` → `503`, `20/20` SSE closed (`880.2 ms` incl. Docker CLI IPC), **`8/8` in-flight requests completed `200 OK`**, `[shutdown] graceful shutdown complete`, exit code `143` in `2.87 s` |
| Unmodified `scripts/backup.sh` + `scripts/restore-rehearsal.sh` | Backup `4.41 s` (`1,112,200` bytes `.sql.gz`, `.sha256` & `.backup-status.prom` verified); restore rehearsal `11.32 s` (`status=RESTORE_OK`, `184` migrations, `3/3` core tables, `168` total tables, disposable DB dropped) |

## Real bug surfaced & fixed by the live benchmark

During the first live POSIX `SIGTERM` drain run against `origin/main` (`dc1d4b8f7`), `7/8` to `8/8` mid-flight `/admin` SSR and `/api/trpc/*` requests failed with `terminated` even though the server logged `[shutdown] graceful shutdown complete` and exited `143`.

- **Root cause**: `withInFlightRequest` in [`src/proxy.ts`](../../src/proxy.ts) released as soon as `proxy()` returned `NextResponse.next()` (before App Router SSR rendered), and `withInFlightRequest` in Route Handlers released as soon as the Web `Response` object resolved (before Next.js's `http.Server` finished writing the response body to the TCP socket). Because `NEXT_MANUAL_SIG_HANDLE=1` skips Next's default `server.close()` handler, `process.exit(143)` reset open sockets mid-response.
- **Fix**: [`src/server/shutdown.ts`](../../src/server/shutdown.ts) now installs `installHttpServerShutdownTracker()` (wired from [`src/instrumentation.ts`](../../src/instrumentation.ts)) subscribing to Node's built-in `http.server.request.start` `diagnostics_channel`. Every non-probe, non-SSE HTTP request stays counted until `ServerResponse` emits `finish` or `close`, and `closeTrackedHttpServers()` drains observed HTTP servers before `process.exit(143)`. Verified with real-HTTP unit regression tests in [`src/server/shutdown.test.ts`](../../src/server/shutdown.test.ts) and confirmed `8/8` mid-flight completions in the live `node:22-alpine` benchmark.

[Technical reference](README.md) · [Documentation home](../README.md).
