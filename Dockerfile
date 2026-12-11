# syntax=docker/dockerfile:1

############################
# 1. Install dependencies
############################
FROM node:22-alpine AS deps
WORKDIR /app
# openssl + libc6-compat are needed by Prisma's engines on Alpine.
RUN apk add --no-cache libc6-compat openssl
# .npmrc carries legacy-peer-deps=true (next-auth v5 ⇄ nodemailer optional-peer clash), so
# `npm ci` needs it to resolve. Schema is needed because `postinstall` runs `prisma generate`.
COPY package.json package-lock.json .npmrc ./
# The development-only Next lint override is a local package required by npm ci.
COPY tools/next-lint-glob ./tools/next-lint-glob
COPY prisma ./prisma
RUN npm ci

############################
# 2. Build
############################
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Env is validated at runtime, not build time. Branding is read by the running server.
# Never pass production secrets or branding as build arguments.
ENV SKIP_ENV_VALIDATION=1
RUN npx prisma generate
RUN npm run build

# Keep build-generated Prisma configuration caches as well as the complete
# production graph. Pruning from deps loses files created during generation.
FROM build AS runtime-deps
RUN npm prune --omit=dev --ignore-scripts

# Assemble two disjoint, deduplicated runtime trees before creating final image
# layers:
#   1. /runtime-output/dependencies/node_modules — Next standalone traced runtime
#      plus the pruned Prisma migrate & operator CLI package closure (excluding
#      build compilers, Prisma Studio UI, pglite dev assets, non-Postgres WASMs,
#      source maps, and type declarations).
#   2. /runtime-output/app — standalone server, static assets, public files,
#      generated Prisma client, migrations, prisma.config.ts, package/tsconfig,
#      complete operator CLI graph (resolved from scripts/runtime-cli-graph.mjs),
#      and executable entrypoint.sh.
# Staging everything here eliminates 120+ intermediate COPY layers and prevents
# overlapping runner layers from storing duplicate bytes across retained releases.
FROM build AS runtime-files
COPY --from=runtime-deps /app/node_modules /runtime-production/node_modules
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --app-root /app

############################
# 3. Runtime (slim, non-root)
############################
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Install OpenSSL for Prisma and create the unprivileged runtime user in one layer.
RUN apk add --no-cache openssl \
    && addgroup -S nodejs -g 1001 \
    && adduser -S nextjs -u 1001 -G nodejs

# Dependencies precede changing app files so retained releases share their
# snapshot chain. The assembler guarantees these two outputs do not overlap.
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/dependencies/node_modules ./node_modules
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./

USER nextjs
EXPOSE 3000
ENTRYPOINT ["./entrypoint.sh"]
