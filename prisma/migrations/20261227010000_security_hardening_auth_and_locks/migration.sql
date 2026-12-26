BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "User" ADD COLUMN "sessionRevokedAt" TIMESTAMP(3);
ALTER TABLE "AccountInvitation" ADD COLUMN "createdCredentialsAt" TIMESTAMP(3);
ALTER TABLE "PasswordResetToken" ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'LEGACY';
ALTER TABLE "PasswordResetToken" ALTER COLUMN "purpose" SET DEFAULT 'RESET';

CREATE OR REPLACE FUNCTION advance_account_session_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."historyAccessRevision" < OLD."historyAccessRevision" THEN
  RAISE EXCEPTION 'History access revisions cannot move backwards' USING ERRCODE='23514';
 END IF;
 IF OLD."passwordHash" IS DISTINCT FROM NEW."passwordHash"
    OR OLD."recoveryVoidedAt" IS DISTINCT FROM NEW."recoveryVoidedAt"
    OR OLD."historyAccessRevision" IS DISTINCT FROM NEW."historyAccessRevision"
    OR OLD."twoFactorEnabled" IS DISTINCT FROM NEW."twoFactorEnabled"
    OR OLD."sessionRevokedAt" IS DISTINCT FROM NEW."sessionRevokedAt" THEN
   NEW."sessionVersion" := OLD."sessionVersion" + 1;
 ELSE
   NEW."sessionVersion" := OLD."sessionVersion";
 END IF;
 RETURN NEW;
END $$;

-- Narrowly scoped locking helper so a non-superuser runtime role with column-only
-- AuditLog UPDATE privileges can still acquire the account-deletion serialization lock
-- without holding table-level AuditLog UPDATE/DELETE/TRUNCATE privileges.
CREATE OR REPLACE FUNCTION lock_audit_log_for_account_deletion()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
 LOCK TABLE "AuditLog" IN SHARE ROW EXCLUSIVE MODE;
END $$;
REVOKE ALL ON FUNCTION lock_audit_log_for_account_deletion() FROM PUBLIC;

COMMIT;
