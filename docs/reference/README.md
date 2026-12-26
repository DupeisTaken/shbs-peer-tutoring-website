# Technical reference

These documents describe implemented behavior, code ownership, contracts and
compatibility boundaries. They do not approve proposed designs. Contributor
principles and future design work belong in [contributing](../contributing/README.md);
user tasks and operational procedures belong in [guides](../guides/README.md).

| Subject                                                            | Reference                                                                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Architecture, authorization, transactions and feature contracts    | [Technical report](technical-report.md#architecture)                                                                   |
| Prisma schema models grouped by domain (167 models)                | [Schema domain map](schema-domain-map.md)                                                                              |
| Shared UI responsibilities and extension boundaries                | [Shared patterns](technical-report.md#shared-ui-patterns) and [ownership](technical-report.md#ui-extension-boundaries) |
| Name-policy fields, display, legacy data and identity boundaries   | [Name fields](name-fields.md)                                                                                          |
| Identity sources, reader/writer authority, reconciliation and cutover | [Identity lifecycle](identity-lifecycle.md)                                                                         |
| Causal admission recovery, database inspection and operator staging | [Recovery contracts](recovery.md)                                                                                      |
| Notification triggers, recipients, bilingual copy and destinations | [Notification inventory](notification-events.md)                                                                       |
| Dated sessions, agreements, attendance and publication | [Session planning](session-planning.md) |
| Essential scheduling email and private calendar feeds | [Scheduling delivery](session-planning-delivery.md) |
| Individual unreported school hours, schedules and report links | [School reports](school-hours.md) |
| Historical monthly overview snapshots (retired; read-only history & CSV) | [Legacy monthly reports](monthly-service-hours.md) |
| Public signup rate limits, recovery and trusted proxy boundary     | [Signup protection](signup-protection.md)                                                                              |
| Optional CAPTCHA integration and rollout requirements              | [CAPTCHA](captcha.md)                                                                                                  |
| Live load, soak, SSE fanout, and chaos benchmark harness           | [Performance benchmarks](performance-benchmarks.md)                                                                    |

Inspect current source and tests before changing a contract. Historical reports
are available through [Git history](../contributing/documentation.md#historical-evidence-and-continuation-notes)
and do not establish behavior at the current revision.

[Documentation home](../README.md).
