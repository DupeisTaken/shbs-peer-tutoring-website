# Pull requests

Keep a change focused on its linked [issue](issues.md). Lead the PR description
with the concrete problem and resulting behavior; list the checks, source revision
and any unverified scope. Close delivered issues through the PR, while leaving
broader trackers open until their full scope is complete. Before opening or
merging a PR that changes real functionality or UI, check whether the
[Help catalogue and handbooks](help-catalogue.md#add-or-update-a-guide) (EN/ZH
guides, account-setup content, capture recipes, regenerated exports, and
source-fingerprint advisories) need matching updates and record the outcome in
the [handoff record](verification.md#handoff-record).

For delegated work, the lead integrates the changes, verifies them locally and
batches them into one push. Check queued and active runs before opening a PR,
pushing or requesting a rerun. Four core PR runs (including conditional recovery
rehearsals on the fourth slot) fill the planning budget; include matching
scheduling-profile and network workflows when applying the
[shared capacity budget](verification.md#ci-capacity-and-queue-discipline).

## Pull request size labels

The [PR Size workflow](../../.github/workflows/pr-size.yml) maintains one `code:`
label and at most one `docs:` label whenever a PR is opened, reopened, updated,
edited (including base changes), or switched between draft and ready, across all
target branches and forks.

Size counts added plus deleted lines from the PR's merge base, ignoring whitespace
and blank lines. Binary files count as zero. Tests, documentation and bundled
translation catalogs (`messages/*.json`) are excluded from `code:` size, so a
docs-only or test-only PR receives `code:XS` (never falling back to total diff).
Thresholds measure code/config churn, not review effort or risk.

| Label      | Effective changed lines |
| ---------- | ----------------------- |
| `code:XS`  | 0–9                     |
| `code:S`   | 10–29                   |
| `code:M`   | 30–99                   |
| `code:L`   | 100–499                 |
| `code:XL`  | 500–999                 |
| `code:XXL` | 1,000+                  |

- **Test exclusions:** `test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*`, `*.browser.*`, `*.integration.*`, `scripts/test-*`, `scripts/smoke-*`, `test_*.py`, `*_test.py`.
- **Documentation exclusions:** `docs/**`, plus `README.md` and `AGENTS.md` at any depth.
- **Translation exclusions:** `messages/*.json` (contribute to neither `code:` nor `docs:`).
- **Counted as code/config:** runtime localization code, `prisma/policies/` Markdown inputs, other JSON/Markdown files and lockfiles. Keep exclusions aligned when adding new test or doc paths.

An independent `docs:` label counts additions plus deletions in `docs/**` and
`README.md` / `AGENTS.md` at any depth (0 lines = no `docs:` label; there is no
`docs:XS`):

| Label      | Documentation changed lines |
| ---------- | --------------------------- |
| `docs:S`   | 1–29                        |
| `docs:M`   | 30–99                       |
| `docs:L`   | 100–499                     |
| `docs:XL`  | 500–999                     |
| `docs:XXL` | 1,000+                      |

A docs-only PR can therefore carry `code:XS` + `docs:XL`, while a mixed PR carries
both sizes. The workflow creates missing label definitions, keeps colors and
descriptions in sync, removes any remaining legacy `size:XS`–`size:XXL` labels,
and preserves manual labels (such as `documentation` or custom `size:*` labels).

The `pull_request_target` job uses the built-in GitHub token and reads PR commits
strictly as Git data (never checkouts, installs, builds or cache restores). Because
GitHub blocks `pull_request_target` by default on public repositories, maintain an
active repository Actions event policy (`Settings → Actions → Policies`) scoped
strictly to `.github/workflows/pr-size.yml` with `allowed_events: ["pull_request_target"]`
so only this metadata-only workflow can use that trigger while all other workflows
keep GitHub's default restriction. The GitHub API step retries transient `5xx`
responses (`retries: 3`) while keeping `4xx` failures non-retryable. If fetching
`refs/pull/<number>/head` fails, it falls back once to the API-reported immutable
head SHA from `origin` and verifies the exact SHA before sizing; a missing commit,
SHA mismatch or stale moving ref aborts without writing labels. Run
`npm run test:pr-size` locally to verify sizing logic (also run in CI `checks`).
