# Public signup protection

Tutee submit (`tutee.requestSignup`, `tutee.submitSurvey`) and resend (`tutee.resendSurvey`), viewer start/resend (`viewer.start`), Crew application/status verification mail (`crew.submitApplication`, `crew.requestStatus`), `program.verifySignupCaptcha`, account-invitation mail (`accountInvitation.email`, `accountInvitation.sendVerification`, `accountInvitation.fromSurvey`), registration email codes (`registration.sendEmailCode`), tutor application submission (`application.submit`), and tutee history account-setup mail (`tuteeHistory.startAccount`) share the `mail` admission lane ([signup-ingress.ts](../../src/server/signup-ingress.ts)). Confirmation, inspection, mailbox verification and completion keep independent admission capacity; exhausting signup mail does not consume it. Existing-account sign-in and password recovery are outside these quotas. Recruitment windows and Viewer/Crew feature switches still apply. This is application abuse mitigation, not network-layer DDoS protection.

## Defaults and tuning

Each admitted operation consumes one count in each applicable quota, even if later
business validation or delivery fails. Limits are fixed windows starting with the
first admission, not monthly traffic estimates. Values below cover these public flows.

| Environment variable | Default | Counts / window |
| --- | --- | --- |
| `SIGNUP_MAIL_GLOBAL` | 400 | `mail` lane (`tutee.requestSignup`, `tutee.submitSurvey`, `tutee.resendSurvey`, `viewer.start`, `crew.submitApplication`, `crew.requestStatus`, `program.verifySignupCaptcha`, `accountInvitation.email`, `accountInvitation.sendVerification`, `accountInvitation.fromSurvey`, `registration.sendEmailCode`, `application.submit`, `tuteeHistory.startAccount`) per 15 minutes, all networks |
| `SIGNUP_MAIL_NETWORK` | 300 | Same, one network |
| `SIGNUP_COMPLETE_GLOBAL` | 2000 | `complete` lane (`tutee.confirmSurvey`, `tutee.inspectSurvey`, `tutee.signupReceipt`, `studentWorkflow.inspectSignupAppeal`, `studentWorkflow.appealSignup`, `accountInvitation.review`, `accountInvitation.enter`, `accountInvitation.verify`, `accountInvitation.verifySurvey`, `accountInvitation.complete`, `registration.check`, `registration.verifyEmail`, `registration.complete`, `viewer.verify`, `viewer.complete`, `crew.verifyApplication`, `tuteeHistory.verifyAccount`, `tuteeHistory.completeAccount`) per 15 minutes |
| `SIGNUP_COMPLETE_NETWORK` | 1200 | Same, one network |
| `SIGNUP_READ_GLOBAL` | 6000 | `read` lane (`tutee.signupBootstrap`, `tutee.signupOptions`, `tutee.surveyPolicy`, `tutee.policy`, `program.profilePolicy`, `program.nameFieldPolicy`, `program.features`, `program.captchaPublic`, `crew.applicationStatus`, `accountInvitation.inspect`, `application.options`, `application.policy`, `studentWorkflow.policyStatus`, `i18n.languages`) per 15 minutes |
| `SIGNUP_READ_NETWORK` | 3000 | Same, one network |
| `SIGNUP_RESEND_SECONDS` | 60 | Minimum interval between mail-producing attempts for one normalized email |

Mail also allows six attempts per normalized email per 15 minutes; completion
allows 20 per email/token. A school can register 100 people with headroom for
multi-step flows and ordinary retries. These numbers are emergency ceilings, not
availability guarantees: an attacker can intentionally exhaust a global budget.
Tune using actual admissions and legitimate peak demand. Invalid overrides fail
closed. Restart the application after changing environment limits.

Before tRPC parsing or `auth()`, tRPC HTTP requests allow at most 20 operations,
a 32 KiB query string, and a five-second body deadline. Ingress cryptographically
verifies Auth.js JWT session cookies (`authjs.session-token` / `__Secure-authjs.session-token`,
including chunked cookies and rotated `AUTH_SECRET_*` keys) before admitting a
request to the 32-slot authenticated concurrency pool (`AUTH_IN_FLIGHT_MAX = 32`),
bypassing `trpc-unauth` limits, or raising the request body cap. Unauthenticated
traffic, forged/expired session cookies, signup-protected batches, and ordinary
authenticated procedures are all capped at 32 KiB, while unauthenticated or
signup-lane traffic stays isolated in a separate 32-slot public pool
(`PUBLIC_IN_FLIGHT_MAX = 32`); bodyless `GET /api/trpc/health` probes stay exempt
so liveness/readiness checks never starve or block shutdown drain. Verified
sessions receive 2 MiB strictly on allowlisted CMS/import/policy procedures and
10 MiB (10,485,760 bytes) at application ingress strictly on single-operation
`recordTransfer.preview` / `recordTransfer.import` calls, bounded to one
concurrent large transfer (`LARGE_TRANSFER_IN_FLIGHT_MAX = 1`); the included
Caddy proxy enforces a stricter decimal `10MB` (10,000,000-byte) request ceiling
upstream, so bodies between 10,000,000 and 10,485,760 bytes receive HTTP 413
from Caddy before reaching Next.js. Each signup-lane operation in a batch counts
separately, including malformed input. Three independent memory burst stores
permit 240 operations/network/minute and 600 globally/minute, with at most 2048
keys each; unknown keys fail closed at capacity. Router admissions also count
against these burst stores. Unauthenticated requests (including forged or expired
session cookies) targeting non-signup tRPC paths are additionally bounded by a
240/IP/minute and 1,200/global/minute burst cap (`trpc-unauth:*` in the shared
in-memory rate-limit store). Shared legacy in-memory limits now have a 10,000-key
hard cap. Bursts reset on restart.

## Durability and concurrency

Run database migrations before starting this version. PostgreSQL `SignupQuota`
counters and `SignupLease` reservations survive process restarts and coordinate
replicas. A short admission transaction commits before business work, so rejected
transactions cannot reset attempts. Global admission precedes identity insertion;
each admission prunes at most 100 expired counters and leases using indexed quota
expiry. No participant/survey/challenge records are deleted by quota cleanup.
Idle expired counters remain until the next admission; storage does not grow while idle.

Eight durable work slots per lane and one slot per active email bound concurrent
signup work without a queue. Slots expire after 120 seconds for crash recovery and
are released on completion/failure. Signup SMTP uses separate connections with a
30-second overall deadline. Recovery/sign-in mail retains its independent pool.
Public concurrent retries cannot rotate tokens or send duplicate mail. SMTP cannot
provide exactly-once delivery after a crash or an ambiguous transport timeout;
retry after the cooldown. Failed tutee mail retains the original timestamp and
place; failed viewer resends restore the previous challenge using a conditional write.

## Trusted network boundary

Set `SIGNUP_TRUST_PROXY=true` only with the included Caddy configuration and an
application port reachable solely by that proxy. Compose sets it for this private
network. Caddy overwrites `X-Signup-Client-IP` with the direct connection address;
signup ignores caller-supplied `X-Forwarded-For` / `X-Real-IP`. Without explicit
trust, or with a malformed/missing value or chain, clients share `unknown`.
IPv4-mapped IPv6 shares the IPv4 bucket; IPv6 uses a canonical /64. A new upstream
proxy requires a reviewed trust configuration; do not blindly trust forwarded chains.

## Operations and verification

Throttles return translated retry guidance. tRPC errors carry `retryAfterSeconds`;
HTTP admission failures include `Retry-After`. Keep form values and retry explicitly.
Logs aggregate fixed event categories at most once per minute, without submitted
addresses, credentials or tokens. SMTP production delivery logs omit recipients.
Development's existing unconfigured mail logger is local-only and still prints
verification mail for development; never use it for participant traffic.

If budgets are repeatedly exhausted, inspect aggregate `signup` events, SMTP
availability and configured limits. Use the existing tutee recruitment/viewer
availability controls for an operational pause. Keep confirmation capacity enabled.
No CAPTCHA or paid service is needed for these protections.

Automated tests (`src/server/signup-ingress.test.ts`, `src/server/signup-admission.test.ts`, `src/server/email/smtp-runtime.test.ts`) exercise concurrent boundary admission, failed transactions, cooldowns, leases, failed SMTP and loopback Nodemailer delivery (exact pinned version in `package.json`) against an isolated local PostgreSQL database with mocked external mail. They establish functional acceptance, not production flood capacity.
