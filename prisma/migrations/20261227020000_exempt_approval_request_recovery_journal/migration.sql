-- ApprovalRequest is an orchestration/review queue table rather than a live
-- domain entity whose writes belong to causal participant/session recovery
-- graphs. Dropping recovery_change_journal prevents review queue activity from
-- poisoning unrelated checkpoints while keeping ApprovalRequest immutable audit
-- trails and approval receipts intact.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS recovery_change_journal ON "ApprovalRequest";

COMMIT;
