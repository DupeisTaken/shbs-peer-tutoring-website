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
# 3. Generate Prisma client & pre-source cache anchor
############################
FROM deps AS generated-client
# Generate Prisma client once; cached unless schema, config, or dependencies change.
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma.config.ts tsconfig.json ./
COPY src/server/database-url.ts ./src/server/database-url.ts
RUN npx prisma generate

# Pre-source cache-warming target so `publish` warms both deps/generated-client
# and prod-deps in parallel without running `npm run build` or unpacking help assets.
FROM generated-client AS build-cache-anchor
COPY --from=prod-deps /app/node_modules/prisma/package.json /cache-anchor/prisma.json

############################
# 4. Build
############################
FROM generated-client AS build
# Narrow build inputs so docs/ops/script/migration edits do not invalidate Next build.
COPY next.config.js postcss.config.js tsconfig.build.json ./
COPY messages ./messages
COPY public ./public
COPY docs/guides/help ./docs/guides/help
COPY src ./src
ENV NEXT_TELEMETRY_DISABLED=1
# Env is validated at runtime, not build time. Branding is read by the running server.
# Never pass production secrets or branding as build arguments.
ENV SKIP_ENV_VALIDATION=1
# Production build type-checking can exhaust Node's default 4 GiB V8 heap; scope
# the 6 GiB heap strictly to this RUN command so later stages stay clean.
# Opt-in build-arg lets CI `image` (already gated on `checks`'s full `next typegen`
# + `tsc --noEmit`) skip Next's duplicate TypeScript pass; local builds and
# `image-storage` default to `0` (full check).
ARG SHBS_SKIP_TYPECHECK=0
RUN --mount=type=cache,target=/app/.next/cache NODE_OPTIONS=--max-old-space-size=6144 npm run build
# Stage runtime-only Prisma migrations/assets, entrypoint, and operator scripts after
# `npm run build` so changes here never invalidate the Next build cache while keeping
# the assembled `/app` runtime tree byte-identical to baseline.
COPY prisma ./prisma
COPY entrypoint.sh ./entrypoint.sh
COPY scripts ./scripts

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
RUN --mount=type=bind,from=prod-deps,source=/app/node_modules,target=/runtime-production/node_modules node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --app-root /app

############################
# 5. Runtime (slim, non-root)
############################
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# Upgrade base Alpine packages for upstream OS security fixes, install OpenSSL
# for Prisma, and create the unprivileged runtime user in one layer.
RUN apk upgrade --no-cache \
    && apk add --no-cache openssl \
    && addgroup -S nodejs -g 1001 \
    && adduser -S nextjs -u 1001 -G nodejs

# Dependencies precede changing app files so retained releases share their
# snapshot chain. The assembler guarantees these two outputs do not overlap.
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/dependencies/node_modules ./node_modules
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./

USER nextjs
EXPOSE 3000
ENTRYPOINT ["./entrypoint.sh"]
