BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Drop 4 strictly redundant left-prefix B-tree indexes already covered by wider
-- composite indexes:
--   - MessageOverride_locale_idx       <- MessageOverride_locale_key_key (locale, key)
--   - Notification_userId_readAt_idx   <- Notification_userId_readAt_category_idx (userId, readAt, category)
--   - EmailVerificationCode_userId_idx <- EmailVerificationCode_userId_purpose_consumedAt_idx (userId, purpose, consumedAt)
--   - PasswordResetToken_userId_idx    <- PasswordResetToken_userId_consumedAt_idx (userId, consumedAt)
DROP INDEX IF EXISTS "MessageOverride_locale_idx";
DROP INDEX IF EXISTS "Notification_userId_readAt_idx";
DROP INDEX IF EXISTS "EmailVerificationCode_userId_idx";
DROP INDEX IF EXISTS "PasswordResetToken_userId_idx";
COMMIT;
