import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "changeme",
  "change-me",
  "change_me",
  "replace-me",
  "replace_me",
  "your-secret-here",
  "your_secret_here",
  "super-secret-value-change-me-in-prod",
  "00000000000000000000000000000000",
]);

const PLACEHOLDER_PREFIX_RE =
  /^(?:change[-_]?me|replace[-_]?me|your[-_]?secret|placeholder|example[-_]?secret|default[-_]?secret|password)/i;

/**
 * Rejects whitespace-padded, low-entropy repeated-character, and common placeholder secrets in prod.
 * @param {string} value
 */
export function isStrongProductionSecret(value) {
  if (typeof value !== "string" || value.length < 32) return false;
  if (value !== value.trim()) return false;
  if (new Set(value).size < 4) return false;
  const lower = value.toLowerCase();
  if (KNOWN_PLACEHOLDER_SECRETS.has(lower)) return false;
  if (PLACEHOLDER_PREFIX_RE.test(value)) return false;
  return true;
}

const isProduction = process.env.NODE_ENV === "production";

export const env = createEnv({
  /**
   * Specify your server-side environment variables schema here. This way you can ensure the app
   * isn't built with invalid env vars.
   */
  server: {
    // Runtime branding: defaults and the browser-safe allowlist live in branding-config.ts.
    APP_TITLE: z.string().optional(),
    TEAM_TITLE: z.string().optional(),
    ORG_NAME: z.string().optional(),
    SUPPORT_EMAIL: z.string().optional(),
    PROGRAM_TERM_LABEL: z.string().optional(),
    // Keys the session JWT and the HMAC that hashes every emailed OTP / registration
    // email-code (see src/server/auth/registration.ts `secret()`). A weak or missing value
    // makes those hashes forgeable, so production startup fails rather than running without it.
    AUTH_SECRET: isProduction
      ? z
          .string()
          .min(32, "AUTH_SECRET must be at least 32 characters in production")
          .refine(
            (v) => v === v.trim(),
            "AUTH_SECRET must not have leading or trailing whitespace",
          )
          .refine(
            isStrongProductionSecret,
            "AUTH_SECRET must not use a placeholder or repeated-character value in production",
          )
      : z.string().optional(),
    // Optional: comma-separated emails granted HEAD only when no HEAD exists yet (empty-Head bootstrap).
    AUTH_BOOTSTRAP_ADMIN_EMAILS: z.string().optional(),
    // Optional bearer token protecting /api/internal/metrics and /api/internal/status.
    OPS_METRICS_TOKEN: isProduction
      ? z
          .string()
          .min(
            32,
            "OPS_METRICS_TOKEN must be at least 32 characters in production",
          )
          .refine(
            (v) => v === v.trim(),
            "OPS_METRICS_TOKEN must not have leading or trailing whitespace",
          )
          .optional()
      : z.string().optional(),
    // Optional previous secret for zero-downtime rotation of signed email capability links.
    EMAIL_CAPABILITY_PREVIOUS_SECRET: isProduction
      ? z
          .string()
          .min(
            32,
            "EMAIL_CAPABILITY_PREVIOUS_SECRET must be at least 32 characters in production",
          )
          .refine(
            (v) => v === v.trim(),
            "EMAIL_CAPABILITY_PREVIOUS_SECRET must not have leading or trailing whitespace",
          )
          .optional()
      : z.string().optional(),
    EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT: z
      .string()
      .refine(
        (v) => !Number.isNaN(Date.parse(v)),
        "EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT must be a valid ISO date string",
      )
      .optional(),
    // Opt-in: inject an artificial 100–500ms delay into every tRPC call in dev (the T3
    // starter default) to surface request waterfalls. Off by default so local dev is snappy.
    TRPC_DEV_DELAY: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    // Dedicated SMTP accounts fall back to the complete legacy pair during rollout.
    // Each sender uses its own password; development retains log delivery.
    // See src/server/email/sender.ts and the email setup notes in docs/guides/deployment.md.
    SMTP_HOST: z.string().default("smtpdm.aliyun.com"),
    SMTP_PORT: z.coerce.number().int().positive().default(465),
    // SMTP login. For Aliyun the username IS the sender address; leave unset to use EMAIL_FROM.
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    // Verified Aliyun sender address (发信地址), e.g. "noreply@mail.example.edu".
    EMAIL_FROM: z.string().email().optional(),
    // Optional display name on the From header (defaults to the app title).
    EMAIL_FROM_NAME: z.string().optional(),
    // Separately verified senders: missing dedicated passwords never borrow legacy credentials.
    EMAIL_SECURITY_FROM: z.string().email().optional(),
    SMTP_SECURITY_USER: z.string().optional(),
    SMTP_SECURITY_PASSWORD: z.string().optional(),
    EMAIL_PROGRAM_FROM: z.string().email().optional(),
    SMTP_PROGRAM_USER: z.string().optional(),
    SMTP_PROGRAM_PASSWORD: z.string().optional(),
    DATABASE_URL: z.string().url(),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
  },

  // Public branding is projected explicitly by the server, never bundled from env.
  client: {},

  /**
   * You can't destruct `process.env` as a regular object in the Next.js edge runtimes (e.g.
   * middlewares) or client-side so we need to destruct manually.
   */
  runtimeEnv: {
    AUTH_SECRET: process.env.AUTH_SECRET,
    AUTH_BOOTSTRAP_ADMIN_EMAILS: process.env.AUTH_BOOTSTRAP_ADMIN_EMAILS,
    OPS_METRICS_TOKEN: process.env.OPS_METRICS_TOKEN,
    EMAIL_CAPABILITY_PREVIOUS_SECRET:
      process.env.EMAIL_CAPABILITY_PREVIOUS_SECRET,
    EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT:
      process.env.EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT,
    TRPC_DEV_DELAY: process.env.TRPC_DEV_DELAY,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASSWORD: process.env.SMTP_PASSWORD,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME,
    EMAIL_SECURITY_FROM: process.env.EMAIL_SECURITY_FROM,
    SMTP_SECURITY_USER: process.env.SMTP_SECURITY_USER,
    SMTP_SECURITY_PASSWORD: process.env.SMTP_SECURITY_PASSWORD,
    EMAIL_PROGRAM_FROM: process.env.EMAIL_PROGRAM_FROM,
    SMTP_PROGRAM_USER: process.env.SMTP_PROGRAM_USER,
    SMTP_PROGRAM_PASSWORD: process.env.SMTP_PROGRAM_PASSWORD,
    DATABASE_URL: process.env.DATABASE_URL,
    NODE_ENV: process.env.NODE_ENV,
    APP_TITLE: process.env.APP_TITLE,
    TEAM_TITLE: process.env.TEAM_TITLE,
    ORG_NAME: process.env.ORG_NAME,
    SUPPORT_EMAIL: process.env.SUPPORT_EMAIL,
    PROGRAM_TERM_LABEL: process.env.PROGRAM_TERM_LABEL,
  },
  /**
   * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially
   * useful for Docker builds.
   */
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  /**
   * Makes it so that empty strings are treated as undefined. `SOME_VAR: z.string()` and
   * `SOME_VAR=''` will throw an error.
   */
  emptyStringAsUndefined: true,
});
