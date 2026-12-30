# Deployment runbook — SHBS Peer Tutoring

Single-VPS deploy (example baseline: 2 vCPU / 4 GB / 40 GB) using Docker Compose
and Caddy (automatic HTTPS). Heavy image builds run in **GitHub Actions → GHCR**;
the VPS only pulls. Always check actual filesystem headroom with the
[storage preflight](#storage-capacity-preflight).

**Quick jump:** [Architecture](#architecture) · [Start fresh](#start-fresh-from-an-existing-deployment) · [Prerequisites](#1-prerequisites) · [Host setup](#2-host-setup-once) · [Runtime settings](#3-configure-runtime-settings-and-secrets) · [Email & quota](#email--aliyun-direct-mail-邮件推送) · [Image build](#4-image-build-ci--ghcr) · [Deploy & bootstrap](#5-deploy) · [Updates](#6-updates) · [Backups](#7-backups) · [Observability & watchdog](#observability--watchdog-alerting) · [Troubleshooting](#troubleshooting) · [Notification & hours delivery](#optional-notification-delivery)

## Architecture

```text
Internet ──443/80──▶ caddy ──▶ app:3000 ──▶ db:5432
                     (TLS)      (Next.js)     (Postgres, internal only)
```

- Only **caddy** publishes ports (`80`/`443`); `app` and `db` stay internal-only.
- `app` waits for `db` (`pg_isready`), runs `prisma migrate deploy`, then starts
  a non-root Node 22 / Next.js 16 standalone server (Prisma 7 / PostgreSQL 16).
- Postgres data lives on `db-data` (including uploaded `HomeImage` bytes); Caddy
  certs live on `caddy-data`.
- GitHub Actions publishes verified images to GHCR; it does **not** deploy to the
  VPS — operators pull and recreate `app`.

### Background workers

`src/instrumentation.ts` starts five persistent Node workers on boot (so a
persistent Node process — not serverless hosting — is required):

| Worker | Cadence | Purpose |
| --- | --- | --- |
| `student-deadline-worker` | Boot + every 60 s (retention sweep every 6 h) | Expires overdue unverified student assignments and prunes expired transient/outbox rows in bounded `FOR UPDATE SKIP LOCKED` batches |
| `scheduled-refresh-worker` | Boot + every 30 s | Checks up to 10 approved program-refresh schedules (see below) |
| `notification-delivery` | Boot + every 30 s | Runs calendar/event reminder sweeps in isolated `try/catch` blocks, then drains outbox batches of 10 up to 20 s or 100 batches (1,000 rows) |
| `session-planning-delivery` | Boot + every 30 s (weekly plan prep every 15 m) | Settles response deadlines and sends `SessionNotice` batches of 10 (5-minute lease; requires configured `PROGRAM` SMTP) |
| `school-hours-worker` | Boot + every 60 s | Generates due monthly school service-hours reports |

**Graceful shutdown contract:** Container startup (`entrypoint.sh`) and
`docker-compose.yml` set `NEXT_MANUAL_SIG_HANDLE=1` and `stop_grace_period: 20s`
so `src/instrumentation.ts` handles `SIGTERM` and `SIGINT` idempotently. On
signal, it synchronously marks shutdown (immediately returning HTTP `503` from
`/api/trpc/health`) and concurrently drains all five workers and in-flight
HTTP/tRPC requests within the shared 10 s `WORKER_DRAIN_GRACE_MS` ceiling before
closing pooled SMTP transports, disconnecting PostgreSQL (`DB_DISCONNECT_GRACE_MS = 5 s`),
and exiting with `143` (`SIGTERM`) or `130` (`SIGINT`). Leaving
`NEXT_MANUAL_SIG_HANDLE` unset outside Compose lets Next.js retain its default
signal handlers, so `gracefulShutdown` drains workers and closes pools without
calling `process.exit` and Next.js may terminate the process before slow drains
complete.

### Scheduled program refresh worker

Checks up to 10 approved refresh schedules serially (earliest first) using
database time and the shared period lock (safe across multiple instances).
Overdue schedules catch up after restart while the reviewed settings and
approving Head's authority remain valid. Transient failures roll back and retry;
five recorded failures pause execution and notify management. Detected review or
authority conflicts block the schedule and notify Admins/Head immediately (even
before due time). See [Schedule a refresh](program-configuration.md#schedule-a-refresh).

## Start fresh from an existing deployment

Use this only when existing deployment data is disposable (otherwise use
[updates](#6-updates)).

> **Warning:** `docker compose down --volumes` deletes the PostgreSQL database
> (all accounts, settings, content and uploaded images) and Caddy's certificate
> volumes. It leaves the Git checkout and host backup files intact.

Confirm the target GHCR image is published before stopping the stack:

1. **Remove containers and volumes:**
   ```bash
   cd /opt/shbs
   docker compose ps
   # Optional safety copy before discarding:
   # bash scripts/backup.sh
   # (umask 077; cp .env ".env.backup-$(date +%Y%m%d-%H%M%S)")
   docker compose down --volumes
   ```
2. **Update checkout and recreate `.env`:**
   ```bash
   git pull --ff-only
   (umask 077; cp .env.example .env)
   chmod 600 .env
   nano .env
   ```
   Configure `DOMAIN`, `APP_IMAGE`, a fresh 32+ char `AUTH_SECRET`, fresh
   URL-safe `POSTGRES_*` credentials, SMTP settings, and unprefixed branding keys
   (`APP_TITLE`, `TEAM_TITLE`, `ORG_NAME`, `SUPPORT_EMAIL`, `PROGRAM_TERM_LABEL`).
3. **Run [storage preflight](#storage-capacity-preflight) and start:**
   ```bash
   docker compose config --quiet
   docker compose pull
   docker compose up -d
   docker compose ps
   docker compose logs --since=10m --tail=100 app
   docker compose exec app node node_modules/prisma/build/index.js migrate status
   ```
   Then run [first-admin bootstrap](#create-the-first-admin-first-deploy), configure
   the program through the website (never run `prisma/seed.ts` in production), and
   complete [verification](#verify-either-update) and
   [pre-intake checks](#verify-before-opening-intake).

## 1. Prerequisites

1. Ubuntu 22.04/24.04 VPS with a public IP.
2. A domain with an **A record pointing at the VPS IP** before first start so
   Caddy's Let's Encrypt challenge succeeds.
3. **Proxy trust boundary:** Keep the app port private behind Caddy. Caddy
   overwrites `X-Signup-Client-IP` (`SIGNUP_TRUST_PROXY=true` in Compose) for
   public signup quotas and replaces visitor-supplied `X-Forwarded-For`/`X-Real-IP`
   for tutor intake and sign-in. See
   [signup protection](../reference/signup-protection.md#trusted-network-boundary),
   [optional CAPTCHA](../reference/captcha.md),
   [code contracts](../reference/technical-report.md#opaque-invitation-codes), and
   [public signup URLs](../reference/technical-report.md#public-signup-url-convention).

## 2. Host setup (once)

```bash
sudo bash scripts/setup.sh       # installs Docker + Compose and configures UFW rules
```

Optional `DEPLOY_USER` adds that non-root user to the `docker` group when run as
root. `setup.sh` allows SSH from any source and does not configure SSH auth or
prove container isolation (Docker manages forwarding rules outside UFW INPUT).

### Effective network and SSH review

For Alibaba Cloud console steps, see the
[Aliyun network verification guide](aliyun-network-verification.md). All steps
below are **read-only** — preserve current SSH auth/root policy, HTTP/HTTPS,
volumes and rules until a separate operator decision authorizes changes. Keep
raw outputs private (never paste `.env`, `docker inspect` or `docker compose config`
into public issues).

#### Collect a private host inventory

Confirm intended policy with the operator first (canonical hostname, public IPs,
SSH port/source/auth policy), then run the read-only collector on the VPS (needs
Bash, coreutils, `ss`/`ip`, Docker CLI; never reads `.env`, invokes `sudo`, or
probes ports; pinned to `unix:///var/run/docker.sock`; caps: 12 containers, 8
networks, 64 KiB/cmd, 8 s/cmd, 120 s total):

```bash
cd /opt/shbs
(umask 077; mkdir -p local-operations)
bash scripts/collect-network-evidence.sh local-operations
```

Creates a mode-700 directory and mode-600 `evidence.txt`. Exit `2` or missing
`finished_utc` means incomplete collection (`OPERATOR VERIFICATION PENDING`);
exit `0` only means commands ran. Expect `app`/`db` unpublished, Caddy publishing
only `80`/`443` with container-local admin (`2019`), and review Docker's active
iptables/nftables forwarding rules ([Docker firewall guide](https://docs.docker.com/engine/network/packet-filtering-firewalls/)).

#### Complete the effective-policy worksheet

Record UTC time, host alias, reviewer, approved policy, evidence reference and
disposition (**verified**, **mismatch**, or **unknown**) for every row:

| Boundary | Required evidence |
| --- | --- |
| Scope & intended access | Canonical domain, DNS A/AAAA, approved 80/443, SSH port/source/auth policy, IPv6/UDP status |
| Listeners & containers | `sudo ss -lntup` (IPv4/IPv6) + `docker compose ps --all` + `docker ps`; explain every listener, confirm `app`/`db` unpublished and no stray stacks/host-network containers |
| Caddy administration | Inspect live startup flags and mounted/API config; confirm admin `2019` is container-local |
| Cloud & host firewall | Attached security groups/ACLs/NAT/EIPs/LBs + `ufw status verbose`, `nft list ruleset` / `iptables-save` (including Docker FORWARD/NAT) |
| Effective SSH policy | Live unit/flags + `sudo sshd -T` (and `-C` per `Match` context) compared against confirmed policy — do not flag approved password/unrestricted SSH as a defect |
| Data & image identity | `git rev-parse HEAD`, `sha256sum Caddyfile docker-compose.yml`, container image IDs, `RepoDigests`, OCI `revision` label matching CI publish run (never rely on mutable `:latest`) |
| Independent external check | Bounded external matrix below correlated with host and cloud rules |

Use `sudo -n timeout --kill-after=1s 8s ...` for privileged read-only checks;
record permission failures as **unknown**.

#### Independent external verification

From an external network outside the VPS/VPC and any interception proxy, test
each approved cell once (3 s connect timeout, 8 s total; no `--insecure`, no
port sweeps or credential probes):

```bash
curl --disable --noproxy '*' --connect-timeout 3 --max-time 8 \
  --silent --show-error --output /dev/null \
  --write-out 'remote=%{remote_ip} code=%{http_code} tls=%{ssl_verify_result}\n' \
  https://tutoring.example.edu/signin
```

- **HTTP/HTTPS (80/443):** HTTP redirects to canonical HTTPS; valid cert serves `/signin` and health.
- **Approved SSH port:** Compare reachability against confirmed source policy; a banner alone does not prove auth policy.
- **Private ports (3000, 5432, 2019, 5555, 8080):** Expect no external service response. A timeout or TCP handshake alone is **inconclusive** — corroborate with host and cloud rules.

Perimeter verification stays **pending** while any row is `unknown` or `mismatch`;
see [remaining cloud checks](aliyun-network-verification.md#status-and-access-needed).

## 3. Configure runtime settings and secrets

Keep the deployment directory (e.g., `/opt/shbs`) and Compose project name stable
for the stack's lifetime so Compose attaches the same `db-data` and `caddy-data`
volumes. For a **first installation only**:

```bash
cd /opt/shbs
[ -f .env ] || (umask 077; cp .env.example .env)
chmod 600 .env
nano .env
docker compose config --quiet
```

Keep production secrets strictly in VPS `.env` (never Git, build args, or
`NEXT_PUBLIC_*`).

| Configuration | Where set / default | How to apply |
| --- | --- | --- |
| App source, `src/app/icon.png`, bundled translations, defaults in `src/lib/branding-config.ts` | Git | Commit → `main` → CI → GHCR → pull `app` |
| `APP_TITLE`, `TEAM_TITLE`, `ORG_NAME`, `SUPPORT_EMAIL`, `PROGRAM_TERM_LABEL` | VPS `.env` (public runtime branding; blank uses defaults; legacy `NEXT_PUBLIC_*` names are ignored) | Recreate `app` (no rebuild) |
| `MESSAGES_OVERRIDE`, `AUTH_BOOTSTRAP_ADMIN_EMAILS` | VPS `.env` (empty default; `MESSAGES_OVERRIDE` is JSON read outside `src/env.js`; `AUTH_BOOTSTRAP_ADMIN_EMAILS` is empty-Head bootstrap only) | Recreate `app` |
| `AUTH_SECRET`, `EMAIL_CAPABILITY_PREVIOUS_SECRET`, `EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT`, `SMTP_PASSWORD`, `SMTP_SECURITY_PASSWORD`, `SMTP_PROGRAM_PASSWORD` | VPS `.env` (32+ char `AUTH_SECRET` with no leading/trailing spaces or placeholders; optional previous capability secret + ISO expiry for zero-downtime rotation) | Recreate `app` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `EMAIL_FROM`, `EMAIL_FROM_NAME`, `EMAIL_SECURITY_FROM`, `SMTP_SECURITY_USER`, `EMAIL_PROGRAM_FROM`, `SMTP_PROGRAM_USER` | VPS `.env` (`smtpdm.aliyun.com`, port `465`, login defaults to sender) | Recreate `app` |
| `ALIYUN_DM_ACCESS_KEY_ID`, `ALIYUN_DM_ACCESS_KEY_SECRET`, `ALIYUN_DM_QUOTA_RESET_TIME_UTC` | VPS `.env` (read directly from `process.env` outside `src/env.js`; optional dashboard quota card) | Recreate `app` |
| `SIGNUP_MAIL_*`, `SIGNUP_COMPLETE_*`, `SIGNUP_READ_*`, `SIGNUP_RESEND_SECONDS` | VPS `.env` (optional tuning; see [signup protection](../reference/signup-protection.md#defaults-and-tuning)) | Recreate `app` |
| `CAPTCHA_PROVIDER`, `ALIYUN_CAPTCHA_*`, `CAPTCHA_BUDGET_*`, `CAPTCHA_CONCURRENCY` | VPS `.env` (optional; see [CAPTCHA reference](../reference/captcha.md)) | Recreate `app` |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_APP_USER`, `POSTGRES_APP_PASSWORD` | VPS `.env` (`POSTGRES_*` required by Compose; optional non-superuser `POSTGRES_APP_USER` runtime role applies strictly to the blue/green `scripts/deploy.sh` lifecycle via `docker-compose.bluegreen.yml`, while single-slot `docker-compose.yml` keeps `POSTGRES_USER` so automatic `entrypoint.sh` migrations succeed) | Keep `POSTGRES_*` fixed for existing `db-data` volume |
| `DATABASE_URL`, `AUTH_URL`, `AUTH_TRUST_HOST`, `SIGNUP_TRUST_PROXY`, `NODE_ENV`, `NEXT_MANUAL_SIG_HANDLE` | Derived by `docker-compose.yml` (`https://${DOMAIN}`, `true`, `true`, `production`, `"1"`) | Do not override in `.env` (non-Compose defaults `SIGNUP_TRUST_PROXY=false`; unsetting `NEXT_MANUAL_SIG_HANDLE` restores Next.js default signal handling) |
| `DOMAIN` | VPS `.env` (real DNS hostname) | Update DNS; recreate `app` **and** `caddy` |
| `APP_IMAGE` | VPS `.env` (`ghcr.io/<owner>/shbs-peer-tutoring-website:latest`) | Pull and recreate `app` |
| `OPS_METRICS_TOKEN` | VPS `.env` (validated in `src/env.js` — 32+ chars in production; **required** in production for `/api/internal/metrics`, `/api/internal/status`, `scripts/deploy.sh`, and `scripts/ops-watchdog.sh` because Next.js 16 populates `x-forwarded-for` from the socket even on loopback requests) | Recreate `app` (also read by `ops-watchdog.sh` and `deploy.sh`) |
| `OPS_ALERT_WEBHOOK_URL` | Host `.env` (optional webhook for `scripts/ops-watchdog.sh` sanitized JSON alerts; optional `OPS_BACKUP_MAX_AGE_SECONDS` defaults to `93600` s and `OPS_ALERT_COOLDOWN_SECONDS` to `1800` s) | Next `ops-watchdog.sh` run |
| `BACKUP_DIR`, `BACKUP_AGE_RECIPIENT`, `BACKUP_DUMP_TIMEOUT`, `BACKUP_UPLOAD_TIMEOUT`, `BACKUP_UPLOAD_RETRIES`, `BACKUP_LOCK_WAIT_TIMEOUT`, `BACKUP_GZIP_LEVEL`, `BACKUP_MIN_FREE_MIB`, `BACKUP_RETENTION_DAYS`, `BACKUP_MAX_LOCAL_MIB`, `BACKUP_RCLONE_REMOTE`, `BACKUP_S3_URI`, `BACKUP_SCP_DEST`, `BACKUP_HEARTBEAT_URL` | Host `.env` (`BACKUP_DIR` defaults to `backups/`; `BACKUP_AGE_RECIPIENT` required for off-host uploads unless temporary `BACKUP_ALLOW_UNENCRYPTED_REMOTE=1`; `3600` s dump / `1800` s upload / `3` upload retries / `60000` ms lock wait; gzip `6` configurable `1..9`; `512` MiB minimum free headroom scaled dynamically against the newest owned archive; `14`-day age rotation; optional local MiB cap and dead-man's-switch URL) | Next `backup.sh` run |

- Leave `SKIP_ENV_VALIDATION` unset in production (any non-empty string disables validation).
- Leave `SKIP_MIGRATIONS` unset (default `0`) for standard single-slot `docker-compose.yml` stacks so `entrypoint.sh` runs `prisma migrate deploy` on boot. `docker-compose.bluegreen.yml` sets `SKIP_MIGRATIONS=1` on `app-blue`/`app-green` because `scripts/deploy.sh` applies pending migrations in a pre-cutover one-shot container.
- Editing `POSTGRES_*` after volume initialization does **not** change Postgres credentials — it breaks app connections and backups.
- All app/Prisma/CLI connections enforce **UTC** sessions independently of the school program timezone or host OS timezone; use `SET TIME ZONE 'UTC'` for manual SQL.

## Email — Aliyun Direct Mail (邮件推送)

Transactional email uses Aliyun Direct Mail over pooled, TLS-enforced SMTP
(`src/server/email/sender.ts`). Every send declares a category (`SECURITY` or
`PROGRAM`), using its dedicated sender pair or falling back to legacy
`EMAIL_FROM` + `SMTP_PASSWORD`. SMTP is required in production for password
resets, registration/viewer verification, and emailed codes (`EMAIL_2FA` defaults
on and requires emailed codes for password changes even if sign-in 2FA is off).

**Console setup** (`https://dm.console.aliyun.com`):
1. Pick a region (Hangzhou → `smtpdm.aliyun.com`; Singapore → `smtpdm-ap-southeast-1.aliyuncs.com`).
2. Add and verify a sending subdomain (**Email Domains → New Domain**) with Aliyun's exact DNS records.
3. Create **Triggered/Transactional** sender addresses and generate a dedicated SMTP password for **each** address.

**Recommended separate senders in `.env`:**

| Category | Messages | Dedicated env vars |
| --- | --- | --- |
| `SECURITY` | Setup/reset links, 2FA/step-up codes, email binding, registration/Viewer/Crew mailbox codes, security alerts | `EMAIL_SECURITY_FROM`, `SMTP_SECURITY_PASSWORD` (optional `SMTP_SECURITY_USER`) |
| `PROGRAM` | Tutee signup confirmation, program/information/message notices, session notices, school reports | `EMAIL_PROGRAM_FROM`, `SMTP_PROGRAM_PASSWORD` (optional `SMTP_PROGRAM_USER`) |

Partial dedicated config falls back to the complete legacy pair; bad credentials
fail closed without switching identities. Recreate `app` after editing `.env`,
then run a real-inbox smoke test (Forgot password for `SECURITY`, test tutee
signup for `PROGRAM`) verifying `From` and SPF/DKIM/DMARC headers on controlled
test inboxes.

### Show the Direct Mail quota on the dashboard

The **Email Quota** card (visible to Admin/Head on `/admin` and **Configuration
→ Program Settings → Deployment Configurations → Delivery Settings**) queries
`DescAccountSummary` at `https://dm.aliyuncs.com/` (`cn-hangzhou`) for
`DailyRemainFreeQuota` (200/day free cap) and `RemainFreeQuota` (one-time free
balance), caching results for 60 s with a 2 s connect / 3 s read timeout and no
retries. Warnings appear at `<= 40` daily or `<= 200` balance remaining; once
`RemainFreeQuota` reaches `0`, the card is hidden on `/admin` and replaced in
**Delivery Settings** with a neutral notice that emails are paid by Aliyun
Direct Mail resource packs (configure quota alerts in the Aliyun console)
([API docs](https://help.aliyun.com/en/direct-mail/api-dm-2015-11-23-descaccountsummary) ·
[limits](https://help.aliyun.com/en/direct-mail/product-overview/limits)).

Set `ALIYUN_DM_ACCESS_KEY_ID` and `ALIYUN_DM_ACCESS_KEY_SECRET` (dedicated RAM
user with `dm:DescAccountSummary` on `*`) and optional
`ALIYUN_DM_QUOTA_RESET_TIME_UTC` (`HH:mm` 24-hour UTC, displayed in
`Asia/Shanghai`; malformed values are treated as unconfigured). Recreate `app`
and compare against the Aliyun console. Clear both keys to hide the card. Lookup
failures never affect SMTP delivery.

## 4. Image build (CI → GHCR)

Pushing to `main` triggers [`.github/workflows/docker-build.yml`](../../.github/workflows/docker-build.yml),
which runs static checks (including the SQL migration safety lint gate
[`scripts/check-migrations.mjs`](../../scripts/check-migrations.mjs) on new
`prisma/migrations/*.sql` files) + 3 parallel test shards, unpacks CI-baked Help
screenshots via `scripts/unpack-help-assets.mjs` from the rolling
`help-assets-latest` release (override via `HELP_ASSETS_RELEASE_TAG`; see
[Help CI baking](help/README.md#ci-baked-screenshots-clean-git-repository)),
builds the production image, scans it with **Trivy**
(`aquasecurity/trivy-action`, failing on fixable `HIGH`/`CRITICAL` OS CVEs),
smoke-tests the image, runs scoped `image-storage` checks, promotes the verified
image artifact by exact ID to `:sha-<7-char>` and `:latest` (rechecking
`origin/main` before each push), and pushes a **SLSA build provenance
attestation** (`actions/attest-build-provenance`) for the published digest to
GHCR.

- `image` imports BuildKit cache read-only (`cache-from` GHCR `:buildcache`)
  with **no `cache-to` export** on the required build path; after `publish`
  promotes the image on `main`, a best-effort post-publish step warms
  `ghcr.io/<owner>/<repo>:buildcache` (`--target build-cache-anchor`, `mode=max`).
- Automated Dependabot version-update PRs are disabled; instead,
  [`.github/workflows/dependency-review-issue.yml`](../../.github/workflows/dependency-review-issue.yml)
  runs monthly (and on manual `workflow_dispatch`) to open or refresh a single
  `enhancement` GitHub Issue summarizing outdated npm packages, `npm audit`
  advisories, LTS Docker base images, and pinned GitHub Actions so maintainers
  or agents can resolve and file PRs deliberately.
- Local/source Docker builds (`docker compose up --build`) fall back cleanly to
  text-only Help unless you first run `npm run help:unpack` or
  `npm run help:capture`.
- For private GHCR packages, authenticate once on the VPS:
  `echo <GITHUB_PAT_with_read:packages> | docker login ghcr.io -u <github-user> --password-stdin`.

## 5. Deploy

Run [storage preflight](#storage-capacity-preflight) first, then:

```bash
docker compose pull
docker compose up -d
docker compose ps
docker compose logs -f app
```

### Storage capacity preflight

Before every image pull or deployment, budget **additional peak allocation** per
distinct filesystem (downloads, unpacked layers, writable layers/logs, DB/WAL
growth, overlapping backups) and run the read-only helper (requires Bash + GNU
`df`/`timeout`/`head`; never touches Docker or `.env`; `PEAK_GIB` in `1..1048576`):

```bash
bash scripts/check-storage-capacity.sh /existing/directory/on/target/filesystem 8
```

Requires `additional peak + max(5 GiB, ceil(20% filesystem capacity))` available
bytes and nonzero free inodes. Exit `0` = `HEADROOM_OK`; `1` = insufficient;
`2` = unknown/error; `64` = bad usage. Stop on any nonzero exit.

### Create the first admin (first deploy)

> ⚠️ **Never run `prisma/seed.ts` in production.** It creates demo accounts with
> `Password123!`.

Run the packaged bootstrap CLI inside `app` (requires a **12–1,024** character
password validated before hashing or opening a database connection, preserving
exact leading/trailing spaces; optional `BOOTSTRAP_ADMIN_NAME` defaults to
`"Program Head"`; creates Head and initial active period when missing, or
promotes a second account to Admin / resets password on rerun;
`AUTH_BOOTSTRAP_ADMIN_EMAILS` only promotes existing accounts on sign-in):

```bash
export BOOTSTRAP_ADMIN_EMAIL='you@school.edu'
export BOOTSTRAP_SCHOOL_YEAR='26-27'
export BOOTSTRAP_QUARTER='Q1'
read -r -s -p 'Initial admin password: ' BOOTSTRAP_ADMIN_PASSWORD
echo
export BOOTSTRAP_ADMIN_PASSWORD
docker compose exec -e BOOTSTRAP_ADMIN_EMAIL -e BOOTSTRAP_ADMIN_PASSWORD \
  -e BOOTSTRAP_SCHOOL_YEAR -e BOOTSTRAP_QUARTER \
  app node node_modules/tsx/dist/cli.mjs scripts/create-admin.ts
unset BOOTSTRAP_ADMIN_PASSWORD
```

Then sign in and configure Subjects & Levels, Time Slots, Rooms, recruitment,
policies and public content through the website.

## 6. Updates

### Application, UI and repository assets

Run [storage preflight](#storage-capacity-preflight) and record current/previous
image IDs first, then:

```bash
cd /opt/shbs
# Only if Compose/Caddy/scripts changed: git pull --ff-only
docker compose pull app
docker compose up -d app
# If docker-compose.yml changed networks or db/caddy config (e.g., upgrading to segmented edge/backend networks), reconcile the full stack:
# docker compose up -d
```

`app` applies pending Prisma migrations automatically as `POSTGRES_USER` while preserving `db-data`,
`.env`, published policies/landing content and translations. (Opt-in least-privilege `POSTGRES_APP_USER`
applies to the blue/green `scripts/deploy.sh` lifecycle below, where migrations run in a dedicated
`POSTGRES_USER` container before `app-blue`/`app-green` start.)

### Zero-downtime blue/green updates

For zero-downtime single-VPS cutovers, combine `docker-compose.yml` with
[`docker-compose.bluegreen.yml`](../../docker-compose.bluegreen.yml) via
[`scripts/deploy.sh`](../../scripts/deploy.sh).

**One-time transition from a standard single-slot stack:** `docker-compose.yml`
mounts `./Caddyfile` (pointing to `app:3000`) without `./.caddy-state` and places
`caddy` on `edge`, `app` on `edge` + `backend`, and `db` on internal `backend`.
Confirm legacy `app` is serving traffic (`docker compose ps`), reconcile `db` and
`app` onto the segmented networks first (so recreating `caddy` onto `edge` never
disconnects it from an older `app` on Compose's legacy `default` network), seed
`.caddy-state/upstream.caddy` to keep routing to `app`, and recreate `caddy` once
with the blue/green overlay (a brief one-time proxy restart; `deploy.sh` fails
closed before migrations if Caddy still has single-slot mounts or if Caddy's
live config disagrees with `.caddy-state/upstream.caddy`):

```bash
cd /opt/shbs
docker compose ps
docker compose up -d db app
mkdir -p -m 755 .caddy-state
printf 'reverse_proxy app:3000 {\n\timport proxy_common\n}\n' > .caddy-state/upstream.caddy
chmod 644 .caddy-state/upstream.caddy
docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml up -d --no-deps --force-recreate caddy
```

If upgrading an existing blue/green stack from pre-segmentation networking,
`scripts/deploy.sh` also runs a preflight network check before migrations that
bridges running `db` and `caddy` containers onto the project's `backend`
(internal) and `edge` networks without interrupting the live slot. After the
cutover succeeds and your rollback window has passed, complete the one-time
post-cutover maintenance step to remove obsolete legacy `default` network
attachments and verify connectivity:

```bash
cd /opt/shbs
docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml up -d db caddy
# Or disconnect obsolete legacy default attachments without recreating containers:
# docker network disconnect <project>_default <db-container>
# docker network disconnect <project>_default <caddy-container>
docker compose -f docker-compose.yml -f docker-compose.bluegreen.yml ps
# Replace <your-domain> with the DOMAIN configured in .env:
curl -fsS "https://<your-domain>/api/trpc/health"
```

Ensure a 32+ character `OPS_METRICS_TOKEN` is set in `.env` so `deploy.sh`'s
`/api/internal/status` readiness probe authenticates against Next.js 16
production.

Then run `scripts/deploy.sh` (the first cutover transitions `app` → `app-blue`
and gracefully stops legacy `app`; subsequent deploys alternate `app-blue` ↔
`app-green` with zero downtime):

```bash
cd /opt/shbs
bash scripts/deploy.sh ghcr.io/<owner>/shbs-peer-tutoring-website:sha-<7-char>
# Or pin by immutable digest:
# bash scripts/deploy.sh ghcr.io/<owner>/shbs-peer-tutoring-website@sha256:<64-hex>
```

- **Immutable pin, locks & preflights:** Rejects mutable tags (such as `:latest`)
  unless `--allow-mutable` is explicitly passed. Requires a nonblank
  `OPS_METRICS_TOKEN` in `.env` for authenticated internal readiness verification
  (override only with `DEPLOY_ALLOW_BLANK_METRICS_TOKEN=1`). Acquires an atomic
  fail-closed `.deploy.lock` mutex (with `owner` provenance including PID, boot
  ID, start ticks, and phase; cleaned up on exit/signal, never auto-broken after
  `SIGKILL`/power loss), refuses to deploy while `$BACKUP_DIR/.backup.lock`
  exists, verifies host physical `MemAvailable` headroom
  (`DEPLOY_MIN_AVAIL_RAM_MIB`, default `256` MiB, skip with
  `--skip-memory-check`) before migrations and slot startup, and verifies that
  the running `caddy` container mounts `Caddyfile.bluegreen` at
  `/etc/caddy/Caddyfile` and `.caddy-state` at `/etc/caddy/state` before pulling
  or running migrations.
  Runs `scripts/check-storage-capacity.sh` (default `4` GiB peak budget via
  `--storage-peak-gib`, skip with `--skip-storage-check`), pulls the image and
  pins its local image ID, and targets the inactive slot (`app-blue` vs
  `app-green`, or `app` → `app-blue` during the first transition, persisted in
  `.caddy-state/upstream.caddy` with `fsync` and imported by
  [`Caddyfile.bluegreen`](../../Caddyfile.bluegreen)). Caller-supplied
  environment overrides take precedence over `.env` in `deploy.sh`, `backup.sh`,
  `restore-rehearsal.sh`, and `ops-watchdog.sh`.
- **Pre-deploy backup & bounded-lock migration:** Runs the zero-engine
  [`scripts/check-migration-state.mjs`](../../scripts/check-migration-state.mjs)
  checker inside the candidate image (aborting immediately before backup on
  failed, checksum-edited, diverged, or `SCHEMA_AHEAD` history unless
  `--allow-schema-ahead` is passed); when pending migrations exist, runs
  `scripts/backup.sh` and fails closed unless an exact published archive path is
  returned, writes a `<archive>.hold` marker (skip with `--skip-backup`),
  acquires `$BACKUP_DIR/.backup.lock`, re-verifies migration state under the
  lock, and runs `prisma migrate deploy` with
  `PRISMA_MIGRATE_PGOPTIONS="-c lock_timeout=2000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000"`
  and `PRISMA_MIGRATE_APPLICATION_NAME=shbs-deploy-migrate` (retrying up to 3
  attempts **strictly** on Prisma's pre-migration advisory lock when
  `_prisma_migrations` is proven unchanged, never auto-resolving failed DDL).
  Any migration failure aborts before cutover without switching the active slot
  and prints sanitized lock/invalid-index diagnostics.
- **Cutover, drain settle, release ledger & safe rollback:** Starts the target
  slot with `SKIP_MIGRATIONS=1` and `--pull never`, monitors container liveness
  (via `docker compose ps --all -q`, fast-failing on missing containers,
  `OOMKilled`, `Restarting`, or crash loops), polls BusyBox `wget`
  `/api/trpc/health` followed by a single capped Node check for
  `/api/internal/status` (`ready: true`, `shuttingDown !== true`) + `/signin`
  SSR warm-up, atomically persists `.caddy-state/upstream.caddy` with `fsync`,
  reloads Caddy, confirms Caddy's live in-memory HTTP config
  (`http://127.0.0.1:2019/config/apps/http`) routes exclusively to the target
  slot, and strictly validates exact HTTP `200` + `result.data.json.ok === true`
  at `https://${DOMAIN}/api/trpc/health`. If cutover reload, upstream
  confirmation, or live health verification fails, `deploy.sh` performs an
  **automatic routing rollback** back to the still-running previous slot before
  stopping the candidate slot; if rollback write, reload, or verification cannot
  be confirmed, it keeps **both** slots running and prints explicit recovery
  commands. On confirmed cutover, it durably writes
  `.caddy-state/release-state.env` (if ledger persistence fails, `deploy.sh`
  exits non-zero, keeps **both** slots running, and prints ledger reconciliation
  steps rather than silently stopping the previous slot), waits
  `DEPLOY_DRAIN_DELAY` (default `3` s) for untracked SSR/keep-alive drain, and
  gracefully stops the previous slot (`--timeout 20`, paired with
  `SHUTDOWN_PRE_DRAIN_MS=5000` inside the app). For fast post-cutover **image
  rollback** without pulling from GHCR, run `bash scripts/deploy.sh --rollback`
  (recreates the previous slot from the local image ID recorded in
  `.caddy-state/release-state.env` with `--pull never`, blocking automatically if
  the last deploy applied migrations unless `--force-across-migrations` is
  passed). Only pass `--allow-schema-ahead` or `--force-across-migrations` when
  the older image is verified backward-compatible with the live database schema
  (expand-only/additive changes; never across destructive migrations or
  pre-carry downgrades).

### Retain current and previous tested images

Keep both the current and previous verified images on disk (`docker inspect`
image ID + `RepoDigests`, not mutable `:latest`). After a confirmed blue/green
cutover to a new image ID, `scripts/deploy.sh` automatically removes older
unreferenced images strictly within the deployed repository by exact full image
ID (`docker image rm`, never `--force` and never broad prune) while preserving
the current image, previous/legacy rollback slot image IDs, and every image
referenced by any running or stopped container; it skips cleanup on rollback,
uncertain routing state, same-image redeployment, or incomplete inspection and
never fails a confirmed deploy on cleanup errors. Retaining an old image does
not make non-reversible migrations safe to downgrade — test rollback against a
backup or deploy a corrective release.

### App runtime settings and branding

`docker compose restart` does **not** reload `.env`. Recreate `app` (and `caddy`
if `DOMAIN` changed):

```bash
cd /opt/shbs
nano .env
docker compose config --quiet
docker compose up -d --force-recreate app         # add `caddy` if DOMAIN changed
```

### Verify either update

```bash
docker compose ps
docker compose logs --since=10m --tail=100 app
curl --fail --show-error --silent https://tutoring.example.edu/signin -o /dev/null
curl --fail --show-error --silent https://tutoring.example.edu/api/trpc/health
curl --fail --show-error --silent https://tutoring.example.edu/icon.png -o /dev/null
```

Expect `result.data.json.ok: true` (`/api/trpc/health` verifies PostgreSQL via a
coalesced `SELECT 1` with a 3 s timeout and 1.5 s healthy cache, failing closed
with HTTP `503` during DB outage or shutdown), clean migration status, expected
titles/tab icon (`TEST_BASE_URL=https://... node --test scripts/test-tab-icon.mjs`),
and verified email sender/subject after SMTP or branding edits.

### Browser response policy and rollout

[Caddyfile](../../Caddyfile) and [proxy.ts](../../src/proxy.ts) enforce layered
boundary headers (including on redirects and upstream errors), while
`next.config.js` disables `X-Powered-By` and Caddy strips `Server`:

| Policy | Current behavior |
| --- | --- |
| HTTPS/HSTS | Auto HTTPS; `max-age=31536000` on exact host (no `includeSubDomains`/`preload`) |
| Framing & isolation | `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Origin-Agent-Cluster: ?1`, `X-Permitted-Cross-Domain-Policies: none` |
| MIME, referrer & capabilities | `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (stricter `no-referrer` / `strict-origin` / `same-origin` retained on capability and report routes), `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()` |
| Content Security Policy | **Enforced** per-request 128-bit nonce CSP (`script-src 'self' 'nonce-<random>' 'strict-dynamic' https://o.alicdn.com`, zero `'unsafe-inline'`/`'unsafe-eval'` in production, explicit Aliyun CAPTCHA resource origins `https://*.alicdn.com` / `https://*.aliyuncs.com` on `style-src`/`img-src`/`font-src`/`connect-src`/`frame-src`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`, `upgrade-insecure-requests` on HTTPS) from Next.js proxy; Caddy enforces the matching static fallback CSP on static assets, 308 redirects, 404s, and upstream errors |
| Proxy IP headers | Overwrites `X-Signup-Client-IP`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Forwarded-Host` at the edge and strips `Forwarded`, `X-Nonce`, `x-middleware-subrequest`, and `x-middleware-override-headers` |
| Request body cap | Enforces scoped `request_body` limits at the reverse proxy boundary (256 KiB default, 2 MiB for allowlisted CMS/import/policy mutations, 2 MiB + 64 KiB for `POST /api/admin/home-images`, 32 MiB strictly for `recordTransfer.{preview,import}`) plus bounded HTTP timeouts (`read_header 10s`, `read_body 15s`, `idle 2m`), while Node tRPC ingress maintains separate 32-slot public and 32-slot authenticated concurrency pools (`/api/trpc/health` exempt) |

Validate and reload after editing `Caddyfile` (keep prior copy for rollback;
recreate only `caddy` if a replaced bind-mount inode is stale):

```bash
docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
# Optional external header probe:
TEST_BASE_URL=https://<host> node --test scripts/test-security-headers.mjs
```

## 7. Backups

```bash
bash scripts/backup.sh         # validated private daily dump + configured offload + rotation
# Cron example (03:00 daily):
# 0 3 * * *  /bin/bash /opt/shbs/scripts/backup.sh >> /var/log/shbs-backup.log 2>&1
```

- **Preflight headroom, atomic validation & SHA-256 sidecars:** Holds
  `BACKUP_DIR/.backup.lock` (recording fail-closed `owner` diagnostics), verifies
  at least `BACKUP_MIN_FREE_MIB` (default `512` MiB, scaled dynamically against
  the newest owned local archive) free space before dumping, writes mode-600
  `pg_dump --encoding=UTF8 --no-owner --no-privileges --lock-wait-timeout=...`
  (excluding purely ephemeral rate-limit/lease/CAPTCHA table data while keeping
  schema intact) through `gzip -6` (configurable via `BACKUP_GZIP_LEVEL=1..9`)
  inside the mode-700 lock dir (bounded by `BACKUP_DUMP_TIMEOUT`, default
  `3600` s), validates gzip integrity and plain SQL header/footer markers in a
  single full-stream `gzip -cd | LC_ALL=C awk` pass under `pipefail`, computes a
  SHA-256 digest, `fsync`s staged files and `$BACKUP_DIR`, and atomically
  hard-links both `<db>-daily-YYYYMMDD-HHMMSS-<10chars>.sql.gz` and its
  `.sha256` sidecar.
- **Off-host copy (client-side `age` encryption):** Optional
  `BACKUP_RCLONE_REMOTE`, `BACKUP_S3_URI`, or `BACKUP_SCP_DEST` in `.env` (host
  CLI required; bounded transient retries via `BACKUP_UPLOAD_RETRIES`, default
  `3`, within shared `BACKUP_UPLOAD_TIMEOUT`, default `1800` s; `scp` sets
  `ServerAliveInterval=30`/`ServerAliveCountMax=3`). Off-host uploads require
  `BACKUP_AGE_RECIPIENT` (failing closed before remote transfer while preserving
  the local `.sql.gz` archive unless temporary `BACKUP_ALLOW_UNENCRYPTED_REMOTE=1`
  is set); `backup.sh` encrypts a private staging copy to `*.sql.gz.age` +
  `*.sql.gz.age.sha256` and uploads only the encrypted pair (archive first,
  sidecar second), keeping the local `.sql.gz` intact for `scripts/deploy.sh`
  and local recovery. All configured transfers must succeed before local
  rotation runs.
- **Retention, byte budget & `.hold` markers:** Rotates only top-level daily
  files (and paired `.sha256` sidecars) for the current DB older than
  `find -mtime +$BACKUP_RETENTION_DAYS` (default `14`, i.e. 15 completed 24-hour
  periods), plus optional oldest-first pruning when total owned unheld daily
  bytes exceed `BACKUP_MAX_LOCAL_MIB`, always keeping the newest file. Any
  `<daily-filename>.hold` marker (including symlinks), legacy filenames, and
  subdirectories (`recovery-hold/`) are exempt from rotation. Pause cron before
  adding/removing holds.
- **Interrupted runs:** Handled signals clean up temp files and lock. After
  `SIGKILL`/power loss, `.backup.lock` deliberately blocks subsequent runs until
  an operator confirms no dump/upload child is running and moves the stale lock
  directory to quarantine.
- **Dead-man's-switch heartbeats (`BACKUP_HEARTBEAT_URL`):** When set in `.env`
  (`http://` or `https://`), `backup.sh` pings `${BACKUP_HEARTBEAT_URL}/start`
  after acquiring `.backup.lock`, `${BACKUP_HEARTBEAT_URL}` on exit `0`, and
  `${BACKUP_HEARTBEAT_URL}/fail` on any failure — including when a run is
  blocked by an existing or stale `.backup.lock` (10 s `curl` timeout; network
  errors warn without masking the backup exit code).
- **Prometheus status telemetry (`.backup-status.prom`):** On every exit
  (including lock-blocked runs), `backup.sh` atomically writes
  `$BACKUP_DIR/.backup-status.prom` with gauges
  `shbs_backup_last_attempt_timestamp_seconds`,
  `shbs_backup_last_success_timestamp_seconds` (retaining the prior success
  timestamp on failures), `shbs_backup_last_exit_code`,
  `shbs_backup_lock_blocked`, `shbs_backup_size_bytes`, and
  `shbs_backup_duration_seconds` for `scripts/ops-watchdog.sh` or a host
  `node_exporter` textfile collector.
- **Bounded PostgreSQL & table retention:** `docker-compose.yml` bounds WAL
  growth (`max_wal_size=256MB`, `wal_compression=pglz`) and tightens autovacuum
  (`autovacuum_vacuum_scale_factor=0.05`) for 40 GiB hosts, while
  `src/server/storage-retention.ts` prunes expired auth tokens, signup staging,
  rate-limit/CAPTCHA entries, revoked calendar tokens, and aged terminal
  non-protected `EmailDelivery` rows (preserving 90-day unsubscribe windows,
  `request_service`, report deliveries, appeals, and recovery-tracked rows).

**Rehearse restore into a disposable database** (never overlay live DB;
`scripts/restore-rehearsal.sh` verifies `.sha256`, single-pass gzip/SQL framing
and dynamic PGDATA headroom, restores with session-scoped
`synchronous_commit=off`, checks applied migrations and core tables, retries
cleanup `dropdb` on exit, and supports `--latest` / `--write-status` for weekly
Prometheus telemetry in `.restore-rehearsal-status.prom`):

```bash
bash scripts/restore-rehearsal.sh backups/<file>.sql.gz
# Or weekly cron rehearsal of the latest verified daily archive:
# bash scripts/restore-rehearsal.sh --latest
# Or rehearse an age-encrypted off-host archive:
# bash scripts/restore-rehearsal.sh --identity /path/to/age-key.txt backups/<file>.sql.gz.age
```

## Observability & watchdog alerting

- **Internal telemetry endpoints (blocked at public edge):**
  [`Caddyfile`](../../Caddyfile) responds `404` to `/api/internal` and
  `/api/internal/*` on the public proxy, restricting both endpoints to the
  internal Docker network or `docker compose exec`:
  - `GET /api/internal/metrics`: Prometheus text exposition
    (`text/plain; version=0.0.4`) covering DB pool gauges and acquire latency,
    PostgreSQL `LISTEN` state, background worker health, tRPC duration/error
    metrics, SMTP delivery telemetry, ingress/SSE stats, event-loop lag, and
    queue backlogs.
  - `GET /api/internal/status`: JSON operational snapshot (`ok`, `ready`,
    `degraded`, `shuttingDown`, `reasons`, `readinessReasons`, `queueReasons`,
    `dbPool`, `pgListener`, `workers`, `sse`, `ingress`, `queues`, `runtime`;
    returns HTTP `503` while shutting down, `200` otherwise). Queue failure
    degradation is scoped to a 24-hour (`86400` s) window (plus actively
    retryable failures), while older terminal rows remain visible under
    `queues.historical` without permanently degrading status or blocking
    blue/green deploys (`ready: true`).
  - Both return `Cache-Control: private, no-store`. Configure a 32+ character
    `OPS_METRICS_TOKEN` in `.env` to authenticate `Authorization: Bearer <token>`
    (constant-time SHA-256 check; `401` on mismatch). Because Next.js 16's
    production server populates `x-forwarded-for` from the socket even on direct
    loopback requests and `/api/internal/*` fails closed (`404`) when forwarding
    headers are present without a configured token, `OPS_METRICS_TOKEN` is
    **required** in production for `scripts/deploy.sh` and `scripts/ops-watchdog.sh`.
    During graceful shutdown, both endpoints bypass fresh DB queries so teardown
    finishes cleanly.
- **PostgreSQL diagnostics & 2 GiB RAM budget:** `docker-compose.yml` budgets
  explicit container and runtime memory ceilings (`app: 1024m` with
  `NODE_OPTIONS=--max-old-space-size=640`, `DATABASE_POOL_MAX=15`, Next.js
  `cacheMaxMemorySize=8 MiB`, and lightweight BusyBox `wget` healthchecks;
  `db: 512m` with
  `shm_size=128m`, `max_connections=40`, `shared_buffers=128MB`,
  `effective_cache_size=384MB`, `work_mem=4MB`, `maintenance_work_mem=64MB`,
  `temp_buffers=8MB`, `wal_buffers=4MB`; `caddy: 192m` with
  `GOMEMLIMIT=140MiB`, `GOGC=50`) — 1,728 MiB combined, preserving ~320 MiB for
  the host kernel and Docker on a 2 GiB VPS (override via `APP_MEM_LIMIT`,
  `DB_MEM_LIMIT`, `CADDY_MEM_LIMIT`, `APP_NODE_OPTIONS`, and `DATABASE_POOL_MAX`
  in `.env`). It also starts `db` with
  `shared_preload_libraries=pg_stat_statements`,
  `log_min_duration_statement=500` (slow queries `>= 500 ms`),
  `log_lock_waits=on`, and `deadlock_timeout=1s` to surface slow statements and
  lock contention in `docker compose logs db` and `pg_stat_statements`.
- **Single-VPS watchdog (`scripts/ops-watchdog.sh`):** Schedule every minute via
  cron or a systemd timer:
  ```bash
  # Cron example (every minute):
  # * * * * *  /bin/bash /opt/shbs/scripts/ops-watchdog.sh >> /var/log/shbs-watchdog.log 2>&1
  ```
  Probes `/api/internal/status` inside the active Compose app container
  (detecting `app-blue`/`app-green` from `.caddy-state/upstream.caddy` —
  matching `scripts/deploy.sh` and `Caddyfile.bluegreen` — and falling back
  directly to `app`; override with `OPS_STATUS_URL`), serializes overlapping
  runs via `flock`, monitors disk/inode usage (`OPS_DISK_WARN_PCT=85`,
  `OPS_INODE_WARN_PCT=85`), stale `.deploy.lock` / `.backup.lock` age
  (alert-only, never auto-removing fail-closed locks), optional Caddy
  split-brain/dual-slot checks (`OPS_CHECK_CADDY_SPLIT_BRAIN=1`,
  `OPS_CHECK_CONTAINERS=1`), `.restore-rehearsal-status.prom` staleness when
  present, and `$BACKUP_DIR/.backup-status.prom` for missing status,
  lock-blocked runs, non-zero exit codes, or stale backups older than
  `OPS_BACKUP_MAX_AGE_SECONDS` (default `93600` s / 26 h; set
  `OPS_CHECK_BACKUP=0` to skip). It also runs a bounded, read-only scan of
  `$BACKUP_DIR/*.hold` (up to `OPS_BACKUP_HOLD_SCAN_LIMIT`, default `100`
  entries) and alerts on excess hold count (`OPS_BACKUP_HOLD_MAX_COUNT`,
  default `3` -> `backup_hold_count_high`), scan truncation
  (`backup_hold_scan_truncated`), scan unavailability/failure
  (`backup_hold_scan_unavailable` / `backup_hold_scan_failed`), or stale holds
  (`OPS_BACKUP_HOLD_MAX_AGE_SECONDS`, default `604800` s / 7 days ->
  `backup_hold_stale`) without ever auto-deleting holds or exposing filenames or
  file contents. Exits non-zero while any alert is active, deduplicates
  identical alert signatures in `$BACKUP_DIR/.ops-watchdog-state` for
  `OPS_ALERT_COOLDOWN_SECONDS` (default `1800` s / 30 m), and posts sanitized
  JSON `alert` / `resolved` payloads (zero secrets or PII, with bounded retries
  committing dedupe state only after delivery) to optional
  `OPS_ALERT_WEBHOOK_URL`.

## Troubleshooting

- **Cert not issued:** Verify DNS A record and ports 80/443.
- **App restarting:** `docker compose logs app` (usually `.env` validation or DB connectivity).
- **Sessions drop across instances:** Confirm identical stable `AUTH_SECRET`, canonical `AUTH_URL` and HTTPS proxy settings.
- **DB healthcheck failing:** `docker compose logs db`; verify `POSTGRES_*` match volume init.

## Public QR domain and regeneration

**Configuration → Program Settings → Recruitment and Refresh → Share Signup Links**
encodes `AUTH_URL` (`https://${DOMAIN}` in Compose; strict public HTTPS origin
required in production — never derived from request `Host`). Regenerate and
replace all four transparent PNGs (`/tutor`, `/tutee`, `/crew`, `/`) after any
domain change and verify each with a scanner over a plain light background.

## Optional notification delivery

All emailed links require canonical HTTPS `AUTH_URL` in production. Outgoing
mail uses the shared Graphite dark renderer with plain-text alternatives, selects
maintained English or Chinese copy from the recipient's saved **Email language**
preference (default English; public signups use selected page language until an
account preference exists), and formats timestamps in the program timezone.
School notifications also use the shared Graphite renderer with **View Month
Report** and omit individual hour rows. See
[notification events](../reference/notification-events.md) and
[program configuration](program-configuration.md#optional-email-notifications).

The `notification-delivery` worker polls every 30 s, runs calendar and event
reminder sweeps in isolated `try/catch` blocks, and drains serial batches of 10
up to a **20-second budget or 100 batches (1,000 rows)** (5-minute row lease):

| Delivery class | Retries & recovery |
| --- | --- |
| Optional account, message, reviewer & reminder mail | 1 admitted SMTP attempt (failed/abandoned admitted attempt becomes `UNCERTAIN`, never auto-replayed); up to 5 pre-admission retries |
| Essential account security (`security`) | Up to 5 attempts with exponential backoff; independent of `emailNotificationsEnabled` |
| Essential request-service (`request_service`) & school reports | Up to 5 attempts under source/version fences; `request_service` stays independent of `emailNotificationsEnabled` |
| Essential `SessionNotice` | Separate worker (30 s poll, batch of 10, 5 attempts, requires `PROGRAM` SMTP); outside general outbox counts |
| Direct auth/setup/signup mail | Caller owns immediate send/resend |

**Email delivery status** (in Delivery settings) tests `SECURITY` and `PROGRAM`
SMTP independently (15 s timeout, 60 s cache) and separates retrying, exhausted
and unreviewed uncertain outcomes. Admin/Head can open **Review outcomes** on the
uncertain-outcomes notice to inspect bounded metadata (event, recipient, attempt
time, status) against provider logs and mark inspected rows as reviewed (setting
`outcomeReviewedAt` / `outcomeReviewedById` without altering `status` or enabling
SMTP replay, clearing both the UI warning and active `/api/internal/status`
degradation). After restoring SMTP, Admin/Head can click **Resend stuck
emails** (queues up to 100 eligible failed/retrying rows; excludes uncertain,
active leases, untouched pending, unconfigured categories, and disabled optional
mail while keeping `security` and `request_service` eligible). Keep `/unsubscribe`
and `/request-appeal` capability URLs out of logs and analytics.

## Monthly service-hours delivery

Active school service-hours reporting runs via the persistent `school-hours-worker`
(boot + every 60 s; see [school-hours reference](../reference/school-hours.md)).
Legacy monthly overviews are retired.

- Automation starts disabled: review opening balances and configure school
  recipients under **Sessions → Service Hours → School reports** before enabling
  (requires Service Hours module, global program mail, and `PROGRAM` SMTP).
- **Log redaction:** Configure reverse-proxy access logs (using the commented
  redacted `log` template in [`Caddyfile`](../../Caddyfile) and
  [`Caddyfile.bluegreen`](../../Caddyfile.bluegreen)) to redact
  `/reports/service-hours/*` and `/api/session-calendar/*` capability paths,
  strip `token`, `callbackUrl`, `code`, and `invitation` query parameters, drop
  `Cookie`/`Authorization` headers, and protect `AUTH_SECRET`.
- **No pre-carry downgrade:** Once a `TENTH_HOUR_CARRY_NONNEGATIVE` edition is
  generated, upgrade all instances together and never roll back to a pre-carry
  binary.

## Verify before opening intake

1. Confirm canonical HTTPS, `/api/trpc/health`, migrations, and DB/image persistence across container recreate.
2. Deliver test signup, password-reset and email-change messages to controlled inboxes (check sender & headers).
3. Publish [reviewed policies](policies/README.md#publish-a-revision) and public content; configure period, subjects, slots, rooms, qualifications, openings and school calendar per [program configuration](program-configuration.md).
4. Rehearse a backup restore into a disposable database and confirm off-host copies.

### Unified person identity migration

The production image ships the read-only identity reconciliation CLI (`REPEATABLE
READ`, `READ ONLY`, exit `0` clean / `2` findings, no mutations):

```bash
docker compose exec -T app npm run --silent identity:reconcile > identity-reconciliation.json
```

See [identity lifecycle](../reference/identity-lifecycle.md#cutover-comparison-and-rollback-limits)
for cutover comparison and rollback limits. Keep private output secure and roll
back only via compatible corrective releases (never delete `Person` metadata,
retirement guards, or audit receipts).

**Upgrade & rollback constraints:**
- Only `scripts/create-admin.ts`, `scripts/reconcile-person-sources.ts`, and
  `scripts/recovery.ts` are packaged in the Docker image. Checkout-only scripts
  such as `scripts/backfill-school-departures.ts` (dry run by default; `--apply`
  to commit) must be run from a trusted source checkout with `DATABASE_URL`:
  ```bash
  npx tsx scripts/backfill-school-departures.ts
  ```
- Do not downgrade application binaries across additive schema/enum contracts
  (`TRANSFERRED` tutor status, `User.mergedIntoId` guards, `Person` grouping,
  patrol interval reservations, or `TENTH_HOUR_CARRY_NONNEGATIVE` reports) —
  always use a compatible corrective release.
