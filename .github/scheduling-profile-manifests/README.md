# Reviewed scheduling comparison inputs

Each pull request selects an immutable source control and a reviewed migration manifest. PR #569 binds 112 historical migrations plus two scheduling additions. PR #568 has ten additions with identity, and PR #570 has twenty with identity and recovery. Unrelated pull requests use their own base unless a scoped manifest or explicit manual selection applies.

PR #604 uses the immediate pre-feature main commit
`fd93b1d0b45d9ea196c39c0f2791c1371f6eaeb6` as its scoped control. Its manifest
pins the complete existing migration chain and the retained legacy signup decline
schema/migration. That addition creates decision evidence, journals its changes and
extends the closed-roster trigger with an exact-source decline fence. Existing
scheduling scenarios compare the baseline application under this candidate schema;
the new decline workflow has separate candidate regression evidence and makes no
baseline parity or speedup claim. The comparison policy remains unchanged.

PR #639 uses its integrated main commit
`3d5dddf39df8c5377ada3c8dd0c7f0fa94425246` as its scoped control. This advances its
`7fa85bdf` control to include required notification choices from PR #651, after
earlier controls incorporated recipient labels from PR #640 and tutoring pauses
from PR #606.
Recipient labels are staff-only annotations saved through settings review;
they do not classify archive sources or grant reporting or delivery authority.
Notification locks govern configured notification choices, without classifying
archive evidence or changing issued school-report amounts.
Its manifest pins both schema versions, the unchanged
dependency lock, all 139 historical migrations and the single
`20261108010000_imported_record_provenance` addition.
That migration adds server-owned archive provenance and its recovery journal
trigger; it does not reclassify existing records. The baseline application runs
under the candidate schema for the existing scheduling scenarios, with the
separate native-schema cold control retained. New archive-import, reporting and
admission behavior has separate candidate regression coverage and establishes no
baseline support, semantic parity or speedup claim for those new paths. This
PR-scoped selection changes no comparison or harness guard.

PR #606 uses its integrated pre-feature main commit
`64d55753608e064205fc5788e08687fe99dc5c9a` as both scheduling controls.
This advances the earlier `dfe9be18` pin for upstream account-menu wording,
neutral Edited-badge styling and documentation updates. Scheduling sources,
harness, schema and dependency bytes are unchanged between those baselines.
Its manifest binds all 133 historical migrations and the four tutoring-policy
additions (`20261108010000`, `20261108011000`, `20261108012000`,
`20261108013000`), both complete schema hashes and the unchanged dependency lock.
Those additions introduce explicit legacy-safe notice/pause effects, independent
participant suppression, safe recovery evidence, semantic policy history and its
integrity guards, plus the exact-offer notice lookup index. SQL namespace and
trigger behavior are part of the pinned bytes.

The shared-schema control runs unchanged baseline application sources under this
exact candidate schema. The fixture generator, workload populations, capture
projections and parity/latency criteria are unchanged. The ordinary scheduling
fixtures do not activate tutoring pauses; pause/affirmative-exception behavior has
separate candidate regression evidence. This manifest authorizes only the input
overlay, not a parity result or baseline support for new policy behavior. The
native-schema control remains required, and any additional domain evidence or
procedure-result difference remains subject to the existing comparison rules.
Missing or changed bytes, an unlisted migration or a changed dependency lock still
fail closed. No general or other-PR baseline selection is changed.

PR #651 pins its integrated main base `7fa85bdf903d9cf7fe03ba4a438f45aeb509a7b9`
and all 138 existing migration hashes, including the tutoring-policy and
school-hours recipient-label migrations already on main. Its sole addition,
`20261108010000_notification_choice_locks`, adds the default-empty
`ProgramSettings.notificationLocks` setting and lets the existing email-enqueue
helper apply required category email choices. Existing scheduling scenarios run
with that empty setting in both application arms under the candidate schema,
with the native-schema control retained separately. Required-notification behavior
has candidate-specific regression evidence; this manifest makes no baseline
feature parity or speedup claim. Dependency and historical SQL bytes remain fixed,
and no comparison policy is relaxed.

PR #756 pins its immediate pre-feature main base
`4099869f040d66ab39909f8a28cbbef604cab132` for all existing scheduling scenarios.
Its scoped manifest binds both complete schema hashes, the unchanged dependency
lock, all 143 historical migrations and the sole
`20261116010000_session_refresh_boundary` addition. That migration adds a
default-false `SessionPlanCohort.refreshSuppressed` marker and scheduled-refresh
dirty-source triggers, extends their integrity verifier and invalidates warm
maintenance once. It preserves existing cohort identities and participant
agreement state. Hashes come from immutable Git blob bytes.

The baseline application runs unchanged under this exact candidate schema for
shared-schema measurements; its separately labelled native-schema cold control
remains required. The ordinary fixtures do not schedule a quarter refresh, so
the default-false marker introduces no claimed baseline support for the new
cutoff behavior. Refresh creation, replacement, cancellation, exact boundaries
and the personal-agenda diagnostic correction have separate candidate regression
evidence. This metadata authorizes only the reviewed schema input overlay: it
does not normalize procedure-result changes, waive semantic parity, establish a
speedup or alter another PR's source selection. Any such output difference still
fails the existing comparison until resolved under its declared contract.

The primary control is `223a1b213a7a5167187b057d08a349d30f0087ad`, the original `c113b8efbbfe0c350dc8c0d09aec92c48777d9c6` with newly captured proposal rosters sorted. The catalog-only control is its child `c3947f096a1cf1eb33c02948d0385d46d6838d77`. It adds the ordered room-release helper and its caller. Both catalog arms use the reviewed shared-schema migration that orders sibling invalidations. The original failed measurements remain separately identified.

Each `pr-N-baseline.txt` and `pr-N-catalog-baseline.txt` contains a full SHA followed by LF. Combined PR #570 compares shared captures with the complete identity and recovery projections. Its original-schema cold control captures only the fixed historical projection. Controlled contention diagnostics retain both complete ordered histories. Uncontrolled rounds preserve their independent observed fence order and raw audit chronology.

The first eight reviewed additions implement maintenance metadata, directory partition,
private-history correction, participation transfer, typed identity journaling,
identity scheduling invalidation, exact notification provenance, and the narrowed
student metadata guard. Ten further additions implement scoped compensation,
prospective checkpoints, delivery effects and shared causal roots, workflow drafts,
notification provenance, immutable cancellation, continuation composition,
monotonic history authority and exact late transport acceptance. Historical SQL
and dependency bytes remain unchanged. A nineteenth migration (`20261103060000`)
updates the room booking and blackout guards so only real same-term successors
release a retained source booking. It changes neither the Prisma schema nor the
first eighteen additions.
The twentieth migration (`20261103031000`) keeps the sibling version increments and orders their journal writes.
Hashes use immutable Git blob bytes, matching Linux CI rather than Windows newline
conversion. The comparison helper checks the complete
manifest against those immutable Git blob exports, including the historical
`0_init` migration. This validates the measurement inputs, not workload parity.

This manifest authorizes a controlled measurement setup; it does not establish
feature correctness or passing latency results. The baseline application runs under
the candidate schema, with a separately labelled native-schema cold control. New
identity/recovery-only scenarios require separate candidate evidence. Added domain
evidence remains a real difference when the baseline cannot produce it; it must
not be omitted or relabelled as matching to obtain a passing comparison. The harness must retain
all semantic comparisons and disclose cross-partition variation.

PR #922 pins its integrated main base `25b76b9bdae4bead9956707d975f29daf108fe60`
for all existing scheduling scenarios. Its scoped manifest binds both complete
schema hashes, the unchanged dependency lock, all 147 historical migrations and
the sole `20261201150000_room_allowed_slots` addition. That migration adds a
default-false `Room.restrictToAllowedSlots` flag, the `RoomAllowedSlot` join
table with its `recovery_change_journal` trigger, and PostgreSQL triggers
enforcing allowed catalog time slots for recurring weekly pairings. Existing
ordinary scheduling fixtures leave `restrictToAllowedSlots` false and exercise
no per-room allowlists; allowlist and recurring-only restriction behavior have
separate candidate regression evidence. Hashes come from immutable Git blob
bytes.

PR #964 pins its integrated main base `4984ae7b318e13ebecca77b0734c864d4c162162`
for all existing scheduling scenarios. Its scoped manifest binds both complete
schema hashes, the unchanged dependency lock, all 149 historical migrations and
the sole `20261207150000_pairing_schedule_effective_from` addition. That
migration adds a nullable `Pairing.scheduleEffectiveFrom` (`YYYY-MM-DD`) column
with format CHECK validation, extends `enforce_pairing_group_owner` to keep
group members aligned on `scheduleEffectiveFrom`, and exposes the column in
`public.recovery_safe_row`. Existing ordinary scheduling fixtures leave
`scheduleEffectiveFrom` null; end-of-week cutoff deferral, pre-cutover session
preservation, and `applyNewSchedule` have separate candidate regression
evidence. Hashes come from immutable Git blob bytes.

PR #1339 pins its integrated main base `bed9095db33c337f543296b3b4684526c2b4ce99`
for all existing scheduling scenarios. Its scoped manifest binds both complete
schema hashes, the unchanged dependency lock, all 177 historical migrations and
the sole `20261217010000_tutee_self_excuse_and_timing_settings` addition. That
migration adds configurable operational deadline/interval columns with defaults
to `ProgramSettings`, introduces `SessionTuteeExcuseStatus` and
`SessionTuteeExcuse`, and extends `notification_topic` and
`notification_email_context` for the six tutee self-excuse notification events.
Existing ordinary scheduling fixtures have no `SessionTuteeExcuse` rows and use
default timing settings; tutee self-excuses, late tutor review, manual
`EXCUSED_ABSENT` removal, consecutive-excuse alerts, and configurable intervals
have separate candidate regression evidence. Hashes come from immutable Git blob
bytes.

PR #1344 pins its integrated main base `e8972efbf6d9c26fb8074fdf6e9f71c88e39ef29`
for all existing scheduling scenarios. Its scoped manifest binds both complete
schema hashes, the unchanged dependency lock, all 178 historical migrations and
the sole `20261217020000_tutee_excuse_day_cutoff` addition. That migration adds
calendar-day and toggleable time-of-day cutoff columns (`tuteeSessionExcuseCutoffDays`,
`tuteeSessionExcuseCutoffTimeEnabled`, `tuteeSessionExcuseCutoffMinutes`) with
defaults (`1`, `true`, `1320`) to `ProgramSettings`, retaining the legacy
`tuteeSessionExcuseCutoffHours` column for non-destructive migration compatibility.
Existing ordinary scheduling fixtures use default timing settings and have no
`SessionTuteeExcuse` rows; calendar-day and cutoff-time classification, live-poll
cutoff counts, and Program Settings UI behavior have separate candidate regression
evidence. Hashes come from immutable Git blob bytes.

PR #1346 pins its integrated main base `d312fd6f72250533bf4625df435d51c34646d4bd`
for all existing scheduling scenarios. Its scoped manifest binds both complete
schema hashes, the unchanged dependency lock, all 179 historical migrations and
the three additive migrations (`20261217120000_tutee_excuse_auto_red_card`,
`20261217120100_tutee_excuse_auto_red_card_validate`, and
`20261217120200_idx_disciplinary_card_excuse`). Those migrations add
`ProgramSettings.tuteeExcusedAbsencesPerRedCard` (default `3`), nullable
`DisciplinaryCard.excuseId` with a separately validated `ON DELETE SET NULL`
foreign key and concurrent index, and update `notification_topic` /
`notification_email_context` for `tutee_excuse_red_card` while retaining legacy
columns for non-destructive migration compatibility. Existing ordinary scheduling
fixtures have no `SessionTuteeExcuse` rows; pre-excuse standing summaries, auto
red-card issuance and revocation, and Program Settings UI behavior have separate
candidate regression evidence. Hashes come from immutable Git blob bytes.

Update these inputs only after reviewing every additional migration and schema
change. Missing, changed or unlisted inputs fail comparison. Manual workflow inputs
take precedence; a baseline override requires an explicit selected manifest.
