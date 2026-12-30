# Verification and handoff

Choose checks for the affected behavior and run them serially on the local machine.
Follow [resource safety](local-development.md#worktree-and-resource-safety) before
setup. A documentation change needs no running app, browser or database.

## Required checks

Run all commands from the repository root:

- `npm run check` runs `next typegen`, ESLint with
  `--max-warnings=0 --cache --cache-location .eslintcache`, and `tsc --noEmit`
  (incremental `tsconfig.tsbuildinfo`; works in a fresh checkout without
  starting the dev server). Fix warning root causes instead of suppressing
  diagnostics.
- Typed lint can exceed Node's default 4 GiB heap; CI scopes
  `NODE_OPTIONS=--max-old-space-size=8192` to `npm run check` only. Scope the same
  override locally if needed and restore the environment afterward.
- Fast local feedback helpers (advisory — still run full `npm run check` before
  handoff): `npm run typecheck:app` checks application sources via
  `tsconfig.app.json`, `npm run lint:sliced` splits ESLint into disjoint app and
  test child processes to stay under 8 GiB RAM, and `npm run check:changed`
  (optional `--fallback-full`) lints and checks formatting on modified files.
- `npm run check:arch` ([`scripts/check-architecture.mjs`](../../scripts/check-architecture.mjs))
  enforces zero static/eager runtime circular dependencies across non-test files
  in `src/` and `scripts/` (lazy dynamic `import()` and deferred `require()`
  stay allowed) and enforces the 1,000-line file-size ratchet in
  [`scripts/architecture-size-budget.json`](../../scripts/architecture-size-budget.json)
  (unlisted files over 1,000 lines fail; grandfathered `legacyCeilings` cannot
  grow and must be pruned once `<= 1,000` lines; opt-in
  `node scripts/check-architecture.mjs --tighten-budget` locks in intermediate
  reductions). CI runs the same live-repo guardrail inside `npm run test:ci` via
  [`scripts/check-architecture.test.mjs`](../../scripts/check-architecture.test.mjs).

| Change | Verify with |
| --- | --- |
| Any commit | `npm run check`, `npm run check:arch`, and relevant tests |
| Documentation | `npm run docs:check` (links, headings, discoverability, issue forms, `help:check`) |
| Pure-logic / domain bug fix | Owning unit test plus [property-based regression suite](#property-based-regression-suites) (`npx vitest run src/test/properties --maxWorkers=1`) |
| Application behavior | Focused tests, then integration suites with `npm test -- --maxWorkers=1` |
| Routes, environment or Prisma | `npm run build` plus relevant tests |
| Runtime image packaging | `npm run test:deployment`, `python3 scripts/test_image_storage_metrics.py`, CI `image` and `image-storage` jobs |
| Schema | Committed migration, `npm run db:migrate`, schema agreement on an isolated DB |
| Demo seed | Run twice on a disposable DB, then `npx tsx --conditions=react-server prisma/verify-demo.ts` |
| Interface copy | Update every catalog in `messages/` per [Writing UI copy](design.md#writing-ui-copy) and run `npx vitest run src/i18n --maxWorkers=1` |
| User interface | Desktop/mobile EN/ZH screenshots and checks of interaction, loading, errors and permissions |
| User-facing behavior or UI (Help & handbooks) | Review affected `src/lib/help/*` guides and `scripts/help-capture-recipes.ts`, run `npm run help:export`, and verify with `npm run help:check` / `npm run docs:check` (watch source-fingerprint drift advisories; see [Help catalogue](help-catalogue.md#add-or-update-a-guide)) |

Integration tests reset fixtures. Use the isolated loopback `shbs_shipping_test`
database per [test setup](local-development.md#5-run-the-tests); never run
destructive tests or demo seeds against real program data.

The [CI workflow](../../.github/workflows/docker-build.yml) runs `checks`
(restoring `tsconfig.tsbuildinfo` on PRs and saving rolling `main` snapshots,
running `npm run check`, SQL migration safety linting via
[`scripts/check-migrations.mjs`](../../scripts/check-migrations.mjs) on new
migrations, `npm run docs:check`, `npm run test:ci`, `npm run test:lint-glob`,
`npm run test:pr-size`, `npm run test:deployment`,
`python3 scripts/test_image_storage_metrics.py`,
`python3 -B scripts/test_help_font.py`,
`python3 -B scripts/test_export_policy_pdfs.py`,
`python3 -B scripts/scheduling-profile/test_resume_extract.py`, `npm run test:recovery`, `npm audit`, `npm --prefix .github/smoke-deps audit`,
plus packaging-comparison and recovery-rehearsal scope detection), three
parallel test shards, `image`
(unpacking CI-baked Help screenshots via `scripts/unpack-help-assets.mjs`,
production Docker build with
opt-in `SHBS_SKIP_TYPECHECK=1` since `checks` already verified `next typegen`
plus full-project type-checking on the same revision, Trivy scan for fixable
`HIGH`/`CRITICAL` OS CVEs, and image/CLI smoke using the slim locked
`.github/smoke-deps` manifest), conditional `image-storage` (layout comparison
only when packaging paths changed), conditional `recovery-rehearsal` (isolated
dual-PostgreSQL recovery rehearsal via
[recovery-rehearsal.yml](../../.github/workflows/recovery-rehearsal.yml) on PRs
touching schema or recovery paths), the required `verify` gate, and `publish`
on `main` (promoting the verified image artifact, attaching a SLSA build
provenance attestation, and warming the GHCR BuildKit cache). Always cite the
current revision's CI run rather than historical test totals.

## CI capacity and queue discipline

Budget every workflow triggered by a PR within the account's 20 standard hosted
runner slots. **Displayed checks are not simultaneous runners.** Core CI has 9
displayed jobs (including conditional `recovery-rehearsal` and the skipped PR
publish job) and uses at most 4 runners at once; PR Size adds 1 check/runner.
**Allow each PR 4 additional concurrent scheduling benchmark slots** when
scheduling profiling triggers. Four core-only PR runs fill the 20-slot budget;
main-branch runs, manual campaigns and other repos share the same pool.

| Workflows triggered for one PR revision | Displayed checks | Conservative peak runners |
| --- | ---: | ---: |
| Core build (including conditional recovery rehearsal) and PR Size | 10 | 5 |
| Core plus admitted scheduling profile | 21 | 9 |
| Also production network observation | 22 | 10 |

- **Scheduling profile** ([scheduling-profile.yml](../../.github/workflows/scheduling-profile.yml))
  triggers automatically on PRs editing **scheduling-specific paths**
  (`src/server/session-planning/**`, `src/server/api/routers/session-planning.ts`,
  `src/server/room-allocation.ts`, `src/server/ordered-pairing-release.ts`,
  `src/server/bulk-room-allocation.ts`, `src/server/database-options.ts`,
  `src/lib/session-planning.ts`, `src/lib/program-time.ts`,
  `src/lib/school-calendar.ts`, and scheduling harness/manifest/workflow files),
  and supports manual `workflow_dispatch` for ad-hoc benchmarks on shared
  dependency or schema changes. Whenever a new scheduler, room allocator, or
  scheduling module/router is added outside those directories, add its path to
  both [scheduling-profile.yml](../../.github/workflows/scheduling-profile.yml)
  (`on.pull_request.paths`) and `SCHEDULING_TRIGGER_PATHS` in
  [dependency-admission.mjs](../../scripts/scheduling-profile/dependency-admission.mjs)
  (plus `BENCHMARKED_ROOT_SPECIFIERS` if a new benchmarked tRPC router is mounted
  on `src/server/api/root.ts`), then run `npm run test:ci` (`group-plan.spec.ts`
  enforces exact agreement between the workflow and admission lists). It adds **11 checks**: planning, 1 serial
  preflight group (5 diagnostics), 8 scenario groups (`cold`, `warm`, `Sunday`,
  `negotiation`, `allocation`, `catalog`, `contention`, `backlog`,
  `max-parallel: 4`) and aggregation across **60 latency partitions and 10
  diagnostics**. Check the admission artifact before calling a green run a
  measured PASS — both clock-deferred (`DEFERRED`) and reviewed non-scheduling
  dependency (`NOT_APPLICABLE`, via `pr-<number>-admission.json` or manual
  `admission-manifest`) runs exit green with workers and aggregation skipped
  (`measured: false`), while scheduling-relevant dependency or code changes fail
  closed (`BLOCKED`) at admission without downstream `Missing PROFILE_CAMPAIGN`
  noise. See the
  [profiling contract](../reference/session-planning.md#request-profiling-and-comparison-contract).
- **Queue discipline:** Check active/queued runs before pushing or rerunning.
  Batch verified changes from subagents into one push. Per-PR concurrency cancels
  superseded revisions; cancel only superseded runs owned by the task.
- **Core shards and gates:** Three balanced shards (`max-parallel: 3`) each use an
  isolated `tmpfs`-backed PostgreSQL 16 service. Inside each shard, disjoint
  Vitest projects ([vitest-projects.ts](../../scripts/vitest-projects.ts)) run
  non-DB suites (`unit-node`, `unit-fork`, `ui-jsdom`) in parallel with a forced
  non-`*_test` `DATABASE_URL` (`groupOrder: 0`), followed by `integration-db`
  (`groupOrder: 1`) across bounded run-scoped per-worker database clones
  (`shbs_shipping_r<runId>_w<N>_test`, `SHBS_TEST_DB_WORKERS=2` and
  `SHBS_TEST_DB_POOL_MAX=8` in CI; serial single-DB default locally). Note that
  Vitest snapshots project file classification at config load (restart watch
  mode after adding or reclassifying test files) and executes projects
  sequentially when `--maxWorkers=1` or `--no-file-parallelism` is passed. Meanwhile `checks` → `image` → conditional
  `image-storage` → conditional `recovery-rehearsal` run sequentially in a
  fourth slot (30-minute timeout per core job, 25 minutes for `rehearse`).
  Required `verify` fails closed on any failed, cancelled, missing, or
  unexpectedly skipped prerequisite (including conditional `image-storage` and
  `recovery-rehearsal`).
- **CI regression tests:** Run `npm run test:ci` after workflow, shard, or
  architecture-budget changes. It runs
  [`scripts/check-architecture.test.mjs`](../../scripts/check-architecture.test.mjs)
  (unit tests plus the live-repo cycle and 1,000-line budget guardrail) and
  `scripts/ci.test.mjs`, which also enforces workflow security invariants across every
  file in `.github/workflows/` and `.github/actions/`: explicit read-only
  top-level `permissions`, 40-character SHA-pinned external actions (Node 24
  native), `persist-credentials: false` on every `actions/checkout`, zero inline
  `${{ ... }}` interpolation in `run:` / `with.script:` blocks, and isolated
  write jobs for release/image publication. After editing the scheduling group
  plan, regenerate worker steps with
  `node scripts/scheduling-profile/generate-workflow.mjs` so CI rejects no drift.

### Shard sizing and dependency/packaging gates

- **Shard sequencer:** [ci-shard-sequencer.ts](../../scripts/ci-shard-sequencer.ts)
  balances `integration-db` and zero-DB suites independently across 3 shards,
  placing the longest files first onto the lightest shard using measured
  durations from [ci-shard-timings.json](../../scripts/ci-shard-timings.json)
  (5 s default for unmeasured files; tie-break by path then shard index). Refresh
  timings after major fixture or dependency changes and run `npm run test:ci` to
  confirm every test file is assigned to exactly one shard.
- **Dependency audit & overrides:** Keep `npm audit` enabled and fix advisories by
  updating lockfile entries within supported ranges. `package.json` maintains
  deliberate scoped overrides (`tools/next-lint-glob` for `@next/eslint-plugin-next`'s
  `fast-glob`, `tools/next-lint-glob/minimatch-compat` for legacy ESLint consumers,
  and `vite` pinned to a patched release) without disabling lint rules or audit
  checks. Run `npm run test:lint-glob` and `npm audit` when changing lint or test
  toolchain dependencies, and remove scoped overrides once upstream ships clean chains.
- **Docker cache & promotion:** `image` and `image-storage` authenticate
  read-only to GHCR (`packages: read` on trusted non-fork runs) and import cache
  from `ghcr.io/<repo>:buildcache` without exporting cache on the required build
  path, because unbounded BuildKit cache export previously stalled jobs before
  smoke checks. `image` opts into `SHBS_SKIP_TYPECHECK=1` (after `checks`
  has already completed full `next typegen`, ESLint, and `tsc --noEmit`), while
  `image-storage` and local Docker builds retain full build-time type-checking.
  Before running `scripts/smoke-image.sh`, `image` scans the built container
  with Trivy (`aquasecurity/trivy-action`) and fails on fixable
  `HIGH`/`CRITICAL` OS CVEs. `main` runs save the smoke-tested image as a
  one-day artifact; `publish` promotes it by verified image ID without
  rebuilding, pushes a SLSA build provenance attestation
  (`actions/attest-build-provenance`, `push-to-registry: true`) for the
  published digest, and then runs a best-effort (`continue-on-error: true`)
  BuildKit cache-warming step exporting `--target build-cache-anchor` (warming
  `deps`, `generated-client`, and `prod-deps` without rebuilding the Next.js
  app) to `ghcr.io/<repo>:buildcache` (`mode=max`). Because `verify` depends on
  conditional `recovery-rehearsal` (skipped on `main`), `publish` gates
  explicitly with `always() && !cancelled()` plus `verify` and `image` success
  (and `main` `push`/`workflow_dispatch`) instead of relying on GitHub Actions'
  implicit transitive `success()` check.
- **Runtime packaging & CLI smoke:** [Dockerfile](../../Dockerfile) installs
  production dependencies in a parallel `prod-deps` stage with BuildKit cache
  mounts (avoiding serial post-build `npm prune`) and runs
  [assemble-runtime.mjs](../../scripts/assemble-runtime.mjs) with
  `--app-root /app` to stage disjoint, deduplicated dependency and application
  trees — pruning build/Studio/pglite/non-PostgreSQL `node_modules` bloat and
  automatically bundling the complete `admin:create`, `identity:reconcile`, and
  `recovery` CLI source graphs from `scripts/runtime-cli-graph.mjs` into three
  runner layers without manual per-file `COPY` lists.
  `npm run test:deployment` guards those CLI graphs (production-only packages
  and database-only environment contracts), and image smoke verifies all three
  CLIs in addition to web boot. Packaging changes trigger `image-storage`, which
  audits baseline vs. candidate `/app` inventories (allowing only pruned
  `node_modules/` bloat removals), runtime configuration, and two-release
  layer-growth proxies. See
  [local packaging checks](local-development.md#runtime-packaging-checks).

## Verify and document a UI change

- For a new reusable pattern, add an interactive `/ui-gallery` example and
  behavior tests. Check [technical boundaries](../reference/technical-report.md#shared-ui-patterns)
  before migrating existing workflows.
- Verify **real application pages** in addition to the gallery — synthetic gallery
  fixtures cannot prove permissions, native browser focus or persisted writes.
- Test four core viewports/locales on the same synthetic record: **desktop EN
  (1440 px)**, **desktop ZH (1440 px)**, **mobile EN (390 px)** and **mobile ZH
  (390 px)** — plus `1024 px` when sizing rules change, 200% enlarged text, long
  labels and all six accent palettes when shared styles change.
- Measure rendered control heights with `getBoundingClientRect()` against the
  [control-height hierarchy](design.md#control-height-hierarchy) and check painted
  foreground/background contrast separately from palette fit.
- Capture clean loaded states and deliberate pending/failure states separately.
  Wait for the specific recovery notice to clear before claiming Retry succeeded.
- For phased migrations or review batches, keep one local HTML rollout report with
  collapsed before/after logs in ignored `outputs/` or `.validation/` — never
  commit reports, screenshots or browser session logs. Preserve earlier reports as
  historical evidence rather than rewriting them.
- Check whether the UI change affects any Help guide steps, visible control
  names, or screenshot capture recipes per
  [Help catalogue maintenance](help-catalogue.md#add-or-update-a-guide),
  regenerating exports with `npm run help:export` and reviewing `npm run help:check`
  source-fingerprint advisories.

## UI pattern gallery

With `npm run dev` running, sign in with a demo account and open `/ui-gallery`
(returns `notFound()` in production). Use its language, accent and form-state
controls to inspect shared components without mutating program data; resize the
real browser window to test responsive breakpoints. Run gallery unit tests without
a database:

```bash
npx vitest run src/app/ui-gallery --maxWorkers=1
```

## UI verification matrix

Use one local synthetic site and one browser session at a time. Record commit,
role, language, viewport, interaction and observed result beside screenshots.

| Surface | Verify in the running application |
| --- | --- |
| Application & interview discovery | Tutor Applications cards and Interview Records: completion separate from admission; newest/oldest completion and application dates, name order, missing dates last, global sorting past 20 rows, result counts/reset, exact deep-link scroll below sticky header without breaking short-target centering or desktop scroll pane; no writes on filter/sort. |
| Additional-qualification review | On `/admin/applications`, rehearse additional-subject and higher-level requests: initially closed review, Cancel/Escape focus return, required notes, direct approval with no reject button, rejection only via chair/voting, server refusal of direct reject, stale Reload, saved-decision refresh recovery (`qualification-review*.test.tsx`, `qualification-applications.test.ts`). |
| Interviews & combined approval | Admin/Head chair and rejected Coordinator chair; legacy missing/demoted chair blocked until valid chair assigned; completed-interview hour corrections preserving legacy chair; all votes, majority/tie, duration/attendance, stale versions, revoked authority, lost-response receipt, saved-but-refresh-failed recovery, no duplicate credits/notices, and stale-evidence notice layout (`>=44 px` replace button below `sm`). |
| Interview setup links | Accepted initial application **Set up account**: active code, linked account, pending verification, restricted/expired/used/missing/conflicting states, failed read Retry; observer denial; **Users & Roles** deep link (including unambiguous registration-code fallback) preserving filters and **Return to directory**; zero writes on open. |
| Tables & long readers | Brief cells; rightmost unboxed text actions reachable before/after local scroll (`24 px` desktop / `44 px` mobile); named keyboard scroll region; populated/empty/error/read-only states. Tall readers (`TableDetails longReader`, room grids, Crew text, Audit evidence, Meetings attendance): sticky Close reachable at deep scroll, no nested sticky action overlap over header, lazy mount, Escape/focus return. |
| Unified Combine records & history links | Users & Roles and participant editors: search all authorized User/Tutor/Tutee records independent of directory filters; preserve selection across searches; Admin vs. Head authority (no false submitted-request claim on denial), Head password, retained-login choice, safe retirement; multi-active review-required grouping; `44 px` checkboxes; failed preview/denial concealment, interrupted-response receipt lookup and read-only Retry; linking multiple accountless archives removes standalone rows while keeping original evidence. |
| Personal tutoring history (`/history`) | Separate received/provided tables, original IDs/periods and stored session hours; independent >50-row pagination for sessions, meetings and amendments; reopening resets cursors and refreshes; cached failure Retry, foreign denial, revoked participation with retained ownership. |
| Forms, dialogs & repeat profile edits | Save scope, pending fields/dismissal, failed-save draft retention, nested Escape/Tab and exact opener focus return, long-content scroll. Profile/username editors: Save → automatic fresh refresh → Save across repeat cycles without closing; Retry refresh without POST; sibling focus and drafts untouched; academic conflict Reload waiting on both academic and policy reads. |
| Account deletion step-up | Users & Roles: fresh consequence/fingerprint review, current singleton/history counts, ownership/intake/Head blockers, stale Reload, delayed password focus, same-turn admission, pending dismissal, accepted-write read recovery (`delete-account.test.ts` proves DB rollback/concurrency). |
| Copy, disclosures & chrome | EN/ZH copy follows [Writing UI copy](design.md#writing-ui-copy): 1–2 sentence inline notices, collapsed secondary rules, prerequisite inputs above gated actions, `FieldRequirement` markers without manual `*`, DB IDs only on name collisions; disclosure target sized independently of arrow glyph contrast. |
| Tutee detail reader | Tutees roster: single rightmost **View details** opening wide dialog with ordered subjects, email copy and lazy paginated history; current vs. historical academics; viewer/observer restriction without private queries. |
| Named destructive review & creation risk | Rooms, hour adjustments, pairings, time slots, subject levels, tutees, registration codes: exact target/consequence, Cancel/Escape without writes, queued vs. applied result, failed-write retry and read-only recovery after Close. Manual New Pairing/Add Tutee/Add Tutor: fresh unchecked `CreationRiskDialog` on every open before fields. |
| Timed confirmations | Schedule-conflict write blocks Escape while pending and retains draft/ticket on error; mandatory policy review blocks Escape while idle while keeping Sign out available. Follow [confirmation timing contract](../reference/technical-report.md#confirmation-timing-contract) for readiness/expiry boundaries, clock jumps and focus resume. |
| Tutor attendance & pairing groups | Attendance: same-turn double-submit admits one POST; failed totals refresh uses read-only Retry; **Record next overdue session** opens the next overdue cohort only after saved totals refresh succeeds. Pairing groups: unified single/combined 50/50 cards, create without time → schedule → split/rejoin, dynamic combine mode dimming incompatible cards and auto-selecting minimal companions with notice, complete student×subject coverage, Both Available/Other/Unavailable slots, stale Reload and read-only Retry. |
| Cached queries & retained editors | Initial loading/error/empty distinct; background failure keeps content/draft with read-only Retry; authoritative denial evicts cache and stays latched across transport errors (`useSessionAccessDenied`). Policy/landing/meeting/translation contexts keep independent drafts across collapse/search/tab changes; policy archives use exact version/language and Crew/appeals conceal evidence on revocation. |
| Feedback audience & recurring schedules | Unknown/loading/failed/cached-true/cached-false audience states without inventing privacy claims; all 7 localized weekdays via `formatWeekday`, active weekday contrast (`>=4.5:1`), unchanged numeric payloads. |
| Invalid requests & public appeals | Tutor Applications and Signup Requests: required reason, invalid badge/filter, clear with reason, Admin direct vs. Coordinator proposal, observer badge without private details, concurrent processing blocked. Emailed appeal page: neutral receipt distinct from Pending/Declined/Cleared notices, rejected-draft retention and read-only recovery. |
| Filters, settings & Preferences | Pressed `ChoiceButton` vs. `SectionTabs`; filter/page resets; `32 px` desktop / `44 px` mobile toolbar heights; Preferences entrance cards (`TimeAvailability`, `SubjectWillingness`, `QualificationRequests`) opening wide `ProfileDialog` with retained drafts across close/reopen and opener focus return. |
| Roster search, creation & grouped workspaces | `matchesPersonSearch` within authorized scope; clearing search preserves filters; selected IDs survive filtering. Pairings/Announcements/Time Slots/Hour Adjustments single creation entry with independent create/edit drafts. Program/Crew/Support tabbed workspaces retain hidden-panel drafts while keeping active reviews/recovery outside hidden panels. |
| Readable historical states & mixed review rows | Measure painted text/glyph contrast (not parent color) on undone audit entries, inactive announcements, zero-value reports and fulfilled requests across all 6 accents. Check Discipline, Service Hours and Session Flags filter/action rows at 1440/390 px and 200% text; Session Flags never labels failed reads as empty. |
| Headers & navigation | Public, patrol, localization, management, tutor (5-tab workspace including unified `Interviews` `#chair-interviews` before `Preferences` for chairs & assigned panelists, and `#room-schedule` inside Schedule), tutee and account headers: `WorkspaceSwitcher` (`[PT] Title ⌄`), desktop unified `[ < [PT] Title ]` back lockup and circular `?` `HelpLink`, sticky `PublicHeader` / `WorkspaceHeaderFrame` focus-reveal, single utility set, `32 px` desktop / `44 px` narrow controls, one H1, no overlap at 200% text; native Back/Forward, `#admin-content` vs. document scroll restoration, popover Escape isolation with open `<dialog>`, and identity changes. |
| Registration, CAPTCHA & reply | EN/ZH green 5-char invitation / blue 6-digit email code inputs, legacy-format acceptance, bound email, separate Viewer/tutee entrypoints, full tutee form before OTP, receipt popup, signed-in **Add access**, HttpOnly handoff cookie (no tokens in URLs/JS storage). Enabled CAPTCHA (isolated local fixture): Verify/Cancel/Retry reachable outside disabled ancestors, single-use server grant. Reply keeps recipient context, separate drafts and focus return. |
| Tutor membership, tutee feedback & history claim | Tutor opt-out: named review, accepted receipt retains ACTIVE status and shows configured opt-out cooldown eligibility (`optOutCooldownDays`, default 7 days), read-only refresh recovery. Tutee feedback: pending locks inputs, background read failure blocks submit until Retry. Historical claim: failed read keeps cached identity with Retry and blocks claim; denial conceals identity and clears confirmation. |

## Rubrics for adding and maintaining tests

Use the smallest test tier that actually proves the changed contract, reuse shared test fixtures so runtime stays bounded, and avoid duplicating coverage already guaranteed elsewhere.

### Choose the right test tier

| What changed | Preferred home | When to add vs. extend |
| --- | --- | --- |
| Pure domain logic, parsers, permissions, formatting, state machines | Owning suite in [`src/test/properties/`](../../src/test/properties/helpers.ts) | Extend the owning `*.property.test.ts` suite with invariants instead of creating a parallel fixed-example unit file. Keep a dedicated unit file only for concrete regression pins not expressed by a property (exact localized error copy, Zod schema shapes, exploit/capacity payloads, or disk fixtures). |
| Server helper / service logic without DB concurrency or schema constraints | Co-located `*.test.ts` (mocked DB/transport) | Add focused unit tests for branch logic, authorization, and error mapping. Do not duplicate end-to-end DB orchestration already covered by a sibling `*.integration.test.ts`. |
| Database transactions, locking, triggers, tRPC routers, multi-step persistence | Real-PostgreSQL integration test (`src/server/**/*.test.ts`) | Required for stale versions, competing writes, authorization freshness, rollbacks, and router mutations or non-trivial queries. Keep files domain-scoped rather than growing monolithic catch-all files. |
| API routes, Server Actions, auth/privacy-gated `page.tsx` files | Co-located `route.test.ts`, `actions.test.ts`, or `page*.test.tsx` | Every new route handler, Server Action, and gated page needs direct auth/redirect/error coverage. Do not copy-paste shared middleware internals (`withInFlightRequest`, `readBoundedRequestBody` stream-cancel) into every route test — verify those once in their owning helper test and route-wide contract scan (`src/app/api/session-identity/route.test.ts`). |
| Interactive React components, hooks, cache recovery, dialogs | Co-located `*.test.tsx` (`@vitest-environment jsdom`) | Test user-visible state transitions, pending locks, draft retention, error recovery, and access-denial concealment. Extend an existing sibling file rather than splitting 1–2 cases into a new file unless `vi.mock` module isolation requires a separate file. |
| Operator, CI, docs, or packaging scripts | `scripts/*.test.{ts,mjs}` or `scripts/**/test_*.py` | Wire every new script test into an always-on CI check (`test:ci`, `docs:check`, `test:deployment`, `test:recovery`, `scripts/smoke-image.sh`, or `.github/workflows/docker-build.yml` `checks`) so tests never go dormant. |
| Visual layout, native browser focus, built container, TLS headers | `scripts/test-*.mjs` or live browser verification | Use for real CSS geometry (`getBoundingClientRect`), standalone build asset tracing, and live Next.js redirect/proxy behavior that `jsdom` cannot prove. |

### Required fixtures and performance standards

- **Isolated DB resets:** Use `resetTestDatabase(db)` from [`src/test/db-reset.ts`](../../src/test/db-reset.ts) in `beforeEach` instead of hand-writing dynamic `pg_tables` `TRUNCATE ... CASCADE` loops. It enforces `assertIsolatedTestDatabase`, caches table discovery, checks `EXISTS` server-side, truncates only non-empty tables, and preserves `ProgramCalendarDay` → `ProgramCalendarPolicyRevision` trigger semantics. Batch multi-row `beforeEach` seeds with `createMany` / `Promise.all` rather than sequential `await db.*.create()` loops.
- **Password hashing:** Use `hashPasswordForTest()` from [`src/test/password-fixture.ts`](../../src/test/password-fixture.ts) in any test that needs realistic `scrypt$` user fixtures without testing password hashing itself. Reserve direct `hashPassword()` calls for password/credential tests.
- **React Query in `jsdom`:** Use `createTestQueryClient()` from [`src/test/query-client.ts`](../../src/test/query-client.ts) (`retry: false, gcTime: Infinity`) so tests neither wait on production retry backoff nor schedule 5-minute GC timers while keeping inactive-cache assertions intact. Use production `createQueryClient()` (`src/trpc/query-client.ts`) only when explicitly testing production `QueryCache`/`MutationCache` hooks (read-receipts, denial latching, save notifications).
- **Tailwind CSS compilation:** Use `getCachedTailwindCompiler()` from [`src/test/tailwind-compiler.ts`](../../src/test/tailwind-compiler.ts) instead of calling `tailwindcss`'s `compile()` inside test bodies or `it.each()`. Assert custom rules in `globals.css` or CSS modules rather than recompiling Tailwind to verify standard utility classes.
- **Static AST & import-graph scans:** Use `getCachedModuleGraph()` / `extractRuntimeImportSpecifiers()` from [`src/test/module-graph.ts`](../../src/test/module-graph.ts) instead of hand-rolling uncached `ts.createSourceFile` + `fs.existsSync`/`fs.statSync` walkers across `src/`. Cache parsed metadata per root (isolating synthetic temp-dir fixtures), respect `"use server"` client boundaries, and either hoist one-shot repo-wide AST scans to module scope (`accessibility-guardrails.test.ts`) or pass an explicit timeout (`>= 10_000` ms, prefer `15_000` ms) on repo-wide AST scans and heavy full-page `jsdom` renders (parallel 4-vCPU CI shards run roughly 2–3× slower than an idle local machine, so tests above ~1.5 s locally can trip Vitest's 5 s default timeout). [`src/test/module-graph.test.ts`](../../src/test/module-graph.test.ts) guards `src/**/*.test.{ts,tsx}` against duplicate AST import-graph walkers and unbounded repo-wide AST-scanning tests/hooks.
- **Deterministic timing:** Avoid unconditional wall-clock sleeps (`setTimeout(..., 50)`, `pg_sleep`) and unmocked heavy encoders inside rate-limit loops. Prefer `vi.useFakeTimers()`, explicit lock/event barriers, or `setTimeout(resolve, 0)` macrotask yields.
- **Retiring historical & redundant tests:** Retire one-off rehearsals of already-applied historical SQL migrations once no live feature depends on them, while retaining live-DB schema/index/trigger invariants (such as [tutoring-policy-migration.test.ts](../../src/server/program/tutoring-policy-migration.test.ts)). When removing or renaming test files, prune stale entries from [ci-shard-timings.json](../../scripts/ci-shard-timings.json) and run `npm run test:ci`.

## Behavior and data-integrity cases

For behavior changes, cover stale versions, competing writes, authorization
changes and transaction rollbacks. Test rejected writes separately from accepted
writes whose synchronization fails. Distinguish database transactions, component
fixtures and live browser checks.

## Property-based regression suites

Pure domain invariants and historical bug fixes are verified with `fast-check`
under [`src/test/properties/`](../../src/test/properties/helpers.ts) without a
live PostgreSQL database (using pure functions and lightweight in-memory or
mock-DB harnesses). Run them locally in a few seconds:

```bash
npx vitest run src/test/properties --maxWorkers=1
```

| Suite | Checked invariants and fixed bug classes |
| --- | --- |
| [scheduling-rooms-time.property.test.ts](../../src/test/properties/scheduling-rooms-time.property.test.ts) | Merged pairing-group session consolidation, per-tutee combined-block attendance/student-overview/feedback consolidation, Cartesian pairing-group eligibility and combine auto-selection, pairing-group recurring-cutoff transitions and dissolved `AUTO`/`NONE` room-release partitioning, weekly overlap and `roomId` non-leakage, room ranking/allowed slots/schedule summaries/opaque legacy IDs, DST-safe wall-clock math, Friday-cutoff next-week Mondays, refresh boundaries, school calendar holidays/tombstones, pause non-resurrection, meeting excuse cutoffs/quarters, RFC 5545 75-octet UTF-8 ICS folding, cross-role participant overlap, session-notice recipient role/destination routing, `SCHEDULING_DIRTY_SOURCE_MODELS` worker-route parity, background worker wake/backoff arbitration, and atomic combined-group punishment restoration (#1104) |
| [attendance-hours-reporting.property.test.ts](../../src/test/properties/attendance-hours-reporting.property.test.ts) | Service-hour formulas and 10/11-minute rounding pivots, lossless fractional display formatting, exact `Prisma.Decimal` carry conservation across multi-month sequences, unconsumed opening-source ownership checks and merged same-month `previousMonthAmount` sums, roster filtering/sorting/subtotals, interview completion optimistic locking and provenance-first clearing, school/monthly UTC month-end scheduling, report privacy allowlists and non-interactive previews, capability token tamper/malleability resistance, and semester meeting-absence allowances |
| [auth-security-signup.property.test.ts](../../src/test/properties/auth-security-signup.property.test.ts) | Open-redirect and dot-segment neutralization, HTTPS `emailOrigin` and role-scoped destinations, registration/email code aliasing and legacy digits, signed 2FA cookie and capability token non-malleability, password bounds/scrypt/timing-safe equality/confirmation budgets, username generation, Latin NFC/NFD name policy and legacy preservation, signup windows/transitions/canonical digests/`editedAt` honesty, unverified request hiding, portal access and profile completion, IPv4-mapped/IPv6 `/64` canonicalization, rate-limit namespaces, bounded request bodies, Auth.js public allowlists, and loopback `*_test` DB safety guards |
| [governance-approvals-discipline.property.test.ts](../../src/test/properties/governance-approvals-discipline.property.test.ts) | Fail-closed approval policy classification, Head exclusivity, Coordinator non-direct/non-reviewer and self-service fences, reversal escalations, JSONB key-order-invariant fingerprints, technical-field stripping, forged `ReviewReference` rejection, cross-entity ID isolation, interview chair/ordering/panel/tie-break rules, qualification partitioning and inheritance, yellow/red card escalation, `correctAttendance` `TUTOR_ABSENT`/appealed-card/evidence-change reconciliation, audit diff algebra, allowlist snapshots, observer read-model minimization, preserved recovery edits, notification locks, reviewer delegation, announcement exclusion dominance, canonical participant/User correction lock plans (#1105), and already-invalid card appeal guards (#1107) |
| [identity-history-recovery.property.test.ts](../../src/test/properties/identity-history-recovery.property.test.ts) | OWASP CSV formula-injection neutralization and RFC-4180 round-trips, record-transfer CSV/ZIP archives and path-traversal rejection, historical import terminal/past-only boundaries, course import and tutor subject defense-in-depth, person search and historical academic CSVs, reconciliation graph termination on cycles/dangling pointers, topological credential-retirement ordering, reviewed recovery schema completeness, original-before-reminder delivery ordering, IPv6 connection handling, and signing-secret rotation |
| [i18n-translations-content.property.test.ts](../../src/test/properties/i18n-translations-content.property.test.ts) | 8-locale config/RTL/fallback/English indelibility, override cache isolation and copy-on-write prototype-pollution guards (`applyClientMessageOverrides`), ICU AST compatibility and one-way numeric relaxation, stateful `fc.commands` model of `createTranslationIntentClient`, CMS `page-blocks` XSS/scheme guards and image magic-byte sniffing, branding secret allowlists, and help access/capture-route/image-budget/annotation invariants |
| [client-state-cache-ci.property.test.ts](../../src/test/properties/client-state-cache-ci.property.test.ts) | Delayed confirmation clock-jump clamping and asymmetric RTT bounds, `settleRefreshes`/`invalidateAndReport` all-settled semantics, `sessionStorage` view-state budgets and quota isolation, stateful clock-independent access-denial latching and read-receipt fencing, observer `maskPii` enforcement, single-member user-filter conjunction, missing-date-last stable application sorting, localized error idempotence and `validationSummary` path non-leakage, `CiShardSequencer` partitioning/LPT balance, runtime image comparison, and parity alias rewriter equivalence |
| [email-patrol-guards.property.test.ts](../../src/test/properties/email-patrol-guards.property.test.ts) | Email HTML escaping, scheme/credential URL rejection and code-box tinting, unverified request-invalidity reason suppression and survey appeal gating, notification email allowlists and generic previews, PG16/PG18 receipt-guard metadata and SQL CHECK AST validation, 20-minute UTC patrol bucketing and clock-skew guards, immutable room-block approval projection, `P2034`/`40001` serialization detection and bounded `UsernameSnapshotConflict` retry, prototype-safe invitation labels, tRPC query-key router predicates, patrol/session window matching (#1102), and cycle-safe transitive merged-crew survivor resolution (#1106) |
| [workspace-access-runtime.property.test.ts](../../src/test/properties/workspace-access-runtime.property.test.ts) | Cross-chunk Prisma runtime safety (`@prisma/client-runtime-utils` externalization, zero `instanceof Prisma.*` checks, flat `Prisma.Sql` composition in `aggregateSessionBlocksSql`/`releasePairingsInOrder`, zero tagged-template `Prisma.Sql` interpolation including helper/alias/reassignment paths, #1241), `serviceHoursSummary` SQL-vs-fallback parity, repo-wide raw SQL table/column/enum-cast/correlated-subquery/unquoted-casing alignment against `prisma/schema.prisma` (#1241 `42703` class), `readSchedulePollFingerprint` fail-closed authorization and bucket isolation, management queue/triage role & feature scoping (`getNavQueueCounts`/`getDashboardTriage`), cross-workspace `portalAccess`/`translationAccess`/`resolveWorkspaceNavigation`/`resolveSignedInLandingLinks` consistency, and realm-independent error classification & non-PII `safeErrorMeta` |
| [memory-bounds.property.test.ts](../../src/test/properties/memory-bounds.property.test.ts) | Memory bounds and OOM-resilience caps: `globalThis.__SHBS_I18N__` SSR bundle registry (`MAX_SSR_I18N_REGISTRY_ENTRIES`), compiled client i18n locale cache (`MAX_COMPILED_LOCALE_CACHE_ENTRIES`) and fast-rejection of invalid locale slugs, message-overrides cache (`MAX_CACHED_OVERRIDE_LOCALES`), `HomeImage` cache byte budget (`HOME_IMAGE_CACHE_MAX_BYTES`) and entry cap (`HOME_IMAGE_CACHE_MAX_ENTRIES`), `resolveDatabasePoolMax` safe-integer clamping into `[1, 50]`, and bounded deterministic `rateLimit` tracking under oversized attacker keys |

- **Authoring rules:** On future bug fixes and feature changes touching pure
  domain logic, parsers, permissions, formatting, or state machines,
  contributors and coding agents should consider adding new invariants or
  updating the owning suite in `src/test/properties/*.property.test.ts` (citing
  the invariant and fix, and never weakening a valid invariant to hide a
  regression). Reuse shared arbitraries from
  [helpers.ts](../../src/test/properties/helpers.ts), use `fast-check` v4 APIs
  only (pass `noNullPrototype: true` on plain-object `fc.dictionary` generators
  and avoid prototype keys unless explicitly probing `Object.hasOwn` safety),
  and keep `numRuns` bounded via `PROP_RUNS` so the suites remain fast and
  seed-stable. Live PostgreSQL lock/transaction races, React DOM/CSS layout,
  static copy prose, and CI YAML/Dockerfiles remain in their owning integration,
  component, and script test suites.
- **CI integration:** No separate workflow is required. [vitest.config.ts](../../vitest.config.ts)
  (`src/**/*.test.{ts,tsx}`) discovers every `*.property.test.ts` file
  automatically, and [ci-shard-sequencer.ts](../../scripts/ci-shard-sequencer.ts)
  balances them across the three `tests (1/3..3/3)` jobs in
  [docker-build.yml](../../.github/workflows/docker-build.yml) (unmeasured files
  use `fallbackMs` from [ci-shard-timings.json](../../scripts/ci-shard-timings.json)
  until timings are refreshed). The `checks` job lints and type-checks all
  property suites under `npm run check`, audits `fast-check` under `npm audit`,
  and verifies 1-to-1 shard coverage under `npm run test:ci`, while required
  `verify` gates merges on all checks and shards. Because `fast-check` is a
  `devDependency`, production Docker images prune it out; `*.property.test.ts`
  files are excluded from `code:` PR-size counts and do not trigger
  [scheduling-profile.yml](../../.github/workflows/scheduling-profile.yml) or
  [recovery-rehearsal.yml](../../.github/workflows/recovery-rehearsal.yml).

## Handoff record

In the PR description, record:
- Linked issue(s), source revision, affected files/pages and shared patterns.
- Checked scenarios, rendered measurements (`getBoundingClientRect()`, EN/ZH,
  desktop/mobile) and exact commands/results.
- Full-suite runs separately from focused reruns, current evidence separately from
  historical reports, and any remaining unverified scope.
- Help catalogue and handbook status for functionality or UI changes (updated
  guides/recipes and `npm run help:export` / `npm run help:check` results, or why
  no Help update was needed, noting any source-fingerprint drift advisory).
- Keep local evidence in ignored `outputs/` or `.validation/`; see
  [documentation ownership](documentation.md#historical-evidence-and-continuation-notes).
