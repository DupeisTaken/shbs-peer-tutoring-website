# Policy revision review: 2026.12.03

[Policy sources and publication](README.md)

The four English/Chinese tutor and tutee documents are review drafts for the current website. Tutor sections I–VIII and tutee sections I–IV follow the legacy sequence. Numbered subsections retain practical expectations while placing the website procedures beside the relevant rule. Chinese uses the current website's 辅导伙伴 / 学习伙伴 terminology.

Revision 2026.12.03 aligns the scheduler, attendance, interview, refresh and tutee-request wording with current website behavior: non-binding dated room assignments, multiple concurrent non-overlapping extra-session proposals, odd-hour (`06:00–22:00`) confirmation prompts, same-day attendance opening (`00:00` in the program timezone) with blocks on prior dates and unscheduled/cancelled/paused/refresh-suppressed sessions, pre-submission attendance review warnings that hold service hours at zero pending management review for sessions of at least 5 minutes, direct Admin/Head chair interview rejection, non-advancing reported grades across school years (requiring academic reconfirmation), and open tutee request self-editing and single-subject drops (3-second confirmation delay, 14-day cooldown with priority-resetting reopen or subject change). Earlier revision 2026.10.14 aligned confirmation-duration wording (two seconds for brief request/proposal reviews, three seconds for withdrawal and consequential approval, and five seconds for policy consent). Published database documents change only through a separately reviewed publication. Historical acceptance snapshots always retain their original wording.

## Legacy source and scope

The source documents are the tutor policy published October 13, 2025 (v.2025.10.13M), and the tutee policy headed April 24, 2025 (footer v.2025.04.25M). Their English and Chinese copies are recoverable from Git at `f30cbc5^:docs/archive/policies-2025/`. The one-day discrepancy in the tutee source is retained here as provenance, not reused as a new effective date. The former handbook-draft files at that revision are redirects, not additional policies.

These drafts describe the repository implementation and preserve compatible program expectations. They do not change application logic, publish a database revision or establish school approval. The separate website privacy notice remains the source for information-handling details.

## Retained structure

| Legacy tutor section | Updated coverage |
| --- | --- |
| I. Tutor Responsibilities | Materials, preparation, reminders, delivery and website attendance |
| II. Attendance Policy | Notice, lateness, rescheduling, room conflicts and participation requests |
| III. Service Hours Accrual | Session credit, implemented rounding, interview and separate crew credit |
| IV. Policy Enforcement and Penalties | Meeting expectations, current deductions and attendance review |
| V. Tutee Disciplinary Guidelines | Requested cards, validation, removal and appeals |
| VI. Automatic Cards Issuance | Actual attendance-triggered rules and corrections |
| VII. Tutor Recruitments | Application, interviews, account setup, qualifications and refresh |
| VIII. Communication Protocols | Announcements, messages, privacy, policy acceptance and account safety |

| Legacy tutee section | Updated coverage |
| --- | --- |
| I. Tutee Responsibilities | Preparation, participation, feedback, communications and account safety |
| II. Attendance Policy | Notice, lateness, rescheduling, accurate records and attendance consequences |
| III. Disciplinary Measures (Card System) | Card validation, thresholds, automatic removal and appeals |
| IV. Pairing and Allocations of Pairs | Recruitment, matching, verification, schedules, withdrawal and renewed consent |

## Rule changes requiring school review

| Topic | Legacy wording | Draft treatment and basis |
| --- | --- | --- |
| Preparation and reminders | Materials preferably 48 hours ahead; reminders/absence notice 24 hours ahead | Retained as human expectations, allowing prompt emergency notice. No automatic website deadline or penalty is claimed. |
| Attendance and feedback submission | Submit surveys within 24 hours of the session | Website attendance within 24 hours; feedback within 24 hours after the recorded session becomes available. The feedback adjustment avoids a deadline expiring before a tutor records the session. |
| Scheduling and room assignments | Planned room bookings cannot overlap; actual room conflicts warn management | Recurring weekly room bookings still avoid overlapping weekly pairings and recurring room blocks. Dated room assignments (reschedules, extra sessions and attendance) are non-binding: occupancy never blocks proposals, offers, agreements or attendance, and an empty-classroom warning lets participants proceed using another available classroom or space. Multiple non-overlapping extra-session proposals may be queued concurrently for the same pairing, and scheduling outside 06:00–22:00 prompts for confirmation without blocking. See [session planning](../../reference/session-planning.md). |
| Attendance opening and review warnings | Future dates blocked; crew flags only | Attendance opens at 00:00 on the planned session's school date in the program timezone with no time-of-day warning; prior dates and unscheduled, cancelled, paused (without explicit agreement) or refresh-suppressed sessions remain blocked. Manually edited odd hours (outside 06:00–22:00) and server-detected anomalies (same-day overlap, duration over 135 minutes / 3× regular length, stale session version, pairing/roster drift, date/pairing mismatch, missing room or legacy group needing repair) open an Edit/Submit confirmation popup. Confirmed submissions of at least 5 minutes with review warnings automatically hold service hours at 0 under a pending review flag and notify management and the tutor; dismissing the flag as valid restores computed hours. Sessions shorter than 5 minutes do not trigger admin review warnings. See [attendance and permissions](../../reference/session-planning.md#attendance-and-permissions). |
| Lateness | Conflicting yellow/red descriptions and “more than 15” versus “15+” | Uses 15 minutes or more, normally classified as unexcused absence with factual review of emergencies. No separate timed or duplicate card. The school should confirm this classification before adoption. |
| Excused absence cards | Every three excused absences produce a red card | Removed as an automatic consequence; current attendance automation issues red cards for unexcused absence. See [discipline rules](../../../src/lib/discipline.ts). |
| Card removal | Two red cards; tutor policy mentions final review | Two effective red cards automatically deactivate an active tutee and remove current-period assignments. Requested cards first require validation. See [removal implementation](../../../src/server/discipline/removal.ts). |
| Appeals | Five school days | Retained with issue-date basis, program calendar, one appeal per card, no suspension of effects during review and conditional restoration. |
| Hour rounding | Nearest half-hour; examples use scheduled duration | Uses recorded duration rounded before the attendance multiplier, with explicit boundary examples matching the [calculator](../../../src/lib/service-hours.ts). Combined blocks count time and distinct present students once. |
| Tutor absence penalties | Three total absences, 1-hour session deductions and 0.125-hour meeting deductions | Not carried forward. Current automation allows three unexcused meeting absences per semester, then deducts 0.25 hours per additional absence. Excused absences do not consume that allowance. Other adjustments require recorded authorized decisions. See [meeting reconciliation](../../../src/server/meeting-hours.ts). |
| Meetings | Monday lunch | Follow published dates. The advance excuse cutoff is 45 minutes before the meeting, leaving a brief window after the 1-hour reminder email. |
| Crew credit | Separate crew membership; no credit interval specified | Eligible sweeps earn 0.5 hours at most once every 20 server minutes across combined accounts. Reused UTC evidence intervals, old observations and cooldown submissions add no hours; corrections preserve prior claims. See [crew instructions](../user-guide.md#crew). |
| Interview panels | At least two tutors | At least three active tutors with accounts and recorded subject qualification; select an Admin or Head chair regardless of other panelists' rank. Coordinators may participate and vote but cannot chair. Missing or demoted legacy chairs need a valid chair assignment before scheduling, new decisions or first completion. Historical hour corrections retain the recorded chair without checking today's management rank; other panel/qualification checks and correction approvals remain. All votes required, majority then chair tie-break; Admin/Head chair acceptance records duration/attendance and atomically applies service hours, initial registration setup and staff notification. Under current management authority, Admin/Head chair rejection also applies directly, and the bundled drafts (`prisma/policies/tutor-policy.{en,zh}.md`) now match this rule (deployed databases that already published an older revision still need a reviewed policy update in **Policy Documents**). See [panel validation](../../../src/server/interviews.ts) and [approval policy](../../../src/lib/approval-policy.ts). |
| Interview format | Topic 24 hours ahead, demonstration 15–20 minutes | Retained as staff-organized expectations, not automatic website constraints. |
| Recruitment and reshuffles | Twice per semester and P&B orientation | Use current recruitment windows, quarter/semester configuration and published orientation arrangements. No automatic fixed calendar is promised. |
| Program refresh and grades | Continuing active tutors advance one grade at the school-year boundary | Program refresh graduates only active tutors with a confirmed grade 12 report for the graduating school year (entering Q4 in quarter mode or at the school-year boundary in semester mode). Reported grades never advance automatically; at a new school year they stay unchanged and continuing participants must reconfirm academic details in **Account Settings**. See [program refresh](../../../src/server/program/refresh.ts). |
| Open request edits and single-subject drops | Availability-only edits without changing subjects | Owners can use **Edit signup answers** on an open request (even after intake closes) to update availability, unassigned subjects and request-local contact/grade/name details without changing original priority, assignments, verified email or signed policy evidence; assigned subjects stay locked to Admin/Head last-resort override. When another active subject remains, tutees can request **Drop Subject…** (approval ends only that pairing and locks the choice for a 14-day cooldown; **Reopen…** or changing it afterward resets matching priority). See [signup editor](../../../src/server/student-signup-editor.ts) and [subject drop rules](../../../src/lib/subject-drop.ts). |
| Agreement | Participation implies agreement | Explicit website acceptance, exact evidence and renewed acceptance of published changes. Reading a PDF alone does not create an acceptance record. |

## Added website procedures

Both audiences receive consistent explanations of current permissions, program timezone, private deliveries and disclosed message supervision, feedback visibility, account recovery and verification, and access retained when a renewal prompt is dismissed. The tutee policy explains queue priority, 24-hour confirmation links, the fixed seven-day post-assignment verification deadline, open-request editing, single-subject drops, request recall and separate withdrawal routes. The tutor policy also covers combined attendance, review flags, qualification versus willingness, crew permissions and semester refresh.

Validate the drafts against the [user guide](../user-guide.md) and [program reference](../program-configuration.md), including enabled modules and school contact arrangements. Only management can decide whether the school adopts these revised program expectations. If the school retains a legacy rule that the website does not enforce, document the staff procedure or implement and test the corresponding behavior before describing it as automatic.

## Printable exports and verification

Run `python scripts/export-policy-pdfs.py` with ReportLab installed to create four A4 PDFs in `output/pdf/`. The exporter reads the four maintained Markdown sources directly; do not edit exported PDFs separately. Windows Arial and Microsoft YaHei fonts are embedded by default; other environments can supply font paths through the script's options. Use `--help` for options. PDFs are generated local artifacts rather than runtime publication inputs.

Run `npm run docs:check` and `npx vitest run src/lib/policy-documents.test.ts src/lib/service-hours.test.ts src/test/properties/governance-approvals-discipline.property.test.ts src/server/policy-acceptance.test.ts`. The document tests check source/catalog consistency, section correspondence between languages and the published rounding examples against the real calculator. Render every exported PDF page and review its typography, Chinese glyphs, tables and page breaks before circulation.

School approval must supply a real effective date and contact route, confirm the changed rules above and approve both languages. Then follow [Publish a revision](README.md#publish-a-revision). Existing acceptance records must be preserved. Repository edits and PDF exports do not update live policies.
