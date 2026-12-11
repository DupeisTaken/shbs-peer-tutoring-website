# syntax=docker/dockerfile:1

############################
# 1. Shared build base
############################
FROM node:22-alpine AS base
WORKDIR /app
# openssl + libc6-compat are needed by Prisma's engines on Alpine.
RUN apk add --no-cache libc6-compat openssl

############################
# 2. Install dependencies
############################
FROM base AS deps
# .npmrc carries legacy-peer-deps=true (next-auth v5 ⇄ nodemailer optional-peer clash), so
# `npm ci` needs it to resolve. Skip root `postinstall` (`prisma generate`) so schema edits
# do not invalidate dependency layers, and fetch Prisma's schema-engine binary explicitly.
COPY package.json package-lock.json .npmrc ./
# The development-only Next lint override is a local package required by npm ci.
COPY tools/next-lint-glob ./tools/next-lint-glob
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts \
    && node node_modules/@prisma/engines/scripts/postinstall.js \
    && node node_modules/esbuild/install.js

# Parallel production-only dependency install (avoids serial `npm prune` after build).
FROM base AS prod-deps
COPY package.json package-lock.json .npmrc ./
COPY tools/next-lint-glob ./tools/next-lint-glob
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts \
    && node node_modules/@prisma/engines/scripts/postinstall.js \
    && node node_modules/esbuild/install.js

############################
# 3. Build
############################
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
# Generate Prisma client once; cached unless schema, config, or dependencies change.
COPY prisma ./prisma
COPY prisma.config.ts package.json tsconfig.json ./
COPY src/server/database-url.ts ./src/server/database-url.ts
RUN npx prisma generate
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Env is validated at runtime, not build time. Branding is read by the running server.
# Never pass production secrets or branding as build arguments.
ENV SKIP_ENV_VALIDATION=1
RUN --mount=type=cache,target=/app/.next/cache npm run build

# Merge traced-only packages with production winners and materialize the verified
# operator CLI closure into /runtime-output/app before final image layers.
# Deleting overlaid files in the runner would retain their lower-layer bytes.
FROM build AS runtime-files
COPY --from=prod-deps /app/node_modules /runtime-production/node_modules
# Preserve build-generated Prisma configuration caches created during generation.
RUN if [ -d /app/node_modules/.cache/jiti ]; then mkdir -p /runtime-production/node_modules/.cache && cp -a /app/node_modules/.cache/jiti /runtime-production/node_modules/.cache/jiti; fi
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --include-operator-cli /app

############################
# 4. Runtime (slim, non-root)
############################
FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache openssl
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Run as an unprivileged user.
RUN addgroup -S nodejs -g 1001 && adduser -S nextjs -u 1001 -G nodejs

# Dependencies precede changing app files so retained releases can share their
# snapshot chain. The assembler guarantees these two outputs do not overlap.
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/dependencies/node_modules ./node_modules
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
# Next.js static assets are not included in standalone output.
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public

# Prisma generated client + schema/migrations, and config so the entrypoint can
# run `prisma migrate deploy` at startup. Operator CLI sources (including
# package.json and tsconfig.json) are materialized in /runtime-output/app above.
COPY --from=build --chown=nextjs:nodejs /app/generated ./generated
COPY --from=build --chown=nextjs:nodejs /app/prisma ./prisma
COPY --from=build --chown=nextjs:nodejs /app/prisma.config.ts ./prisma.config.ts

COPY --chown=nextjs:nodejs entrypoint.sh ./entrypoint.sh
RUN chmod +x ./entrypoint.sh

USER nextjs
EXPOSE 3000
ENTRYPOINT ["./entrypoint.sh"]
