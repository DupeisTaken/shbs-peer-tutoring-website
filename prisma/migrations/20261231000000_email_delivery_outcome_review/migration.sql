BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "EmailDelivery"
  ADD COLUMN "outcomeReviewedAt" TIMESTAMP(3),
  ADD COLUMN "outcomeReviewedById" TEXT;

-- Preserve recovery_delivery_retry_guard while allowing review-only acknowledgement
-- metadata updates (outcomeReviewedAt / outcomeReviewedById) without altering status.
CREATE OR REPLACE FUNCTION recovery_delivery_retry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM "RecoveryDeliveryEffect" e JOIN "RecoveryDeliveryCancellation" c ON c."effectId"=e.id WHERE e."deliveryId"=OLD.id) THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status
      AND NEW."leaseUntil" IS NOT DISTINCT FROM OLD."leaseUntil"
      AND NEW."availableAt" IS NOT DISTINCT FROM OLD."availableAt"
      AND NEW."attemptId" IS NOT DISTINCT FROM OLD."attemptId"
      AND NEW."attemptStartedAt" IS NOT DISTINCT FROM OLD."attemptStartedAt"
      AND NEW.attempts IS NOT DISTINCT FROM OLD.attempts
      AND NEW."completedAt" IS NOT DISTINCT FROM OLD."completedAt"
      AND NEW."lastError" IS NOT DISTINCT FROM OLD."lastError" THEN
      RETURN NEW;
    END IF;
    IF OLD.status IN ('SENDING','UNCERTAIN','UNCERTAIN_RECOVERY','CANCELLED','CANCELLED_RECOVERY') AND NEW.status='SENT'
      AND OLD."attemptId" IS NOT NULL AND OLD."attemptStartedAt" IS NOT NULL
      AND NEW."attemptId"=OLD."attemptId" THEN RETURN NEW; END IF;
    IF NEW.status='SENT' AND OLD.status<>'SENT' THEN
      RAISE EXCEPTION 'Stopped delivery requires exact admitted transport acceptance' USING ERRCODE='23514';
    END IF;
    IF NEW.status IN ('PENDING','SENDING') THEN
      NEW.status:=CASE WHEN OLD.status='SENT' THEN 'SENT' ELSE 'CANCELLED' END;
      NEW."leaseUntil":=NULL;
      NEW."completedAt":=COALESCE(OLD."completedAt",CURRENT_TIMESTAMP);
    END IF;
  END IF;
  RETURN NEW;
END $$;

COMMIT;
