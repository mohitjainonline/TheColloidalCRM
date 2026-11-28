# Shared base for every app container (P10). Build context = repo root. Built by scripts/build-apps.sh:
#   docker build -f deploy/apps/base.Dockerfile --target build -t crm-app-base-build .
#   docker build -f deploy/apps/base.Dockerfile -t crm-app-base .
# "build" stage: Node + the app SDK compiled + TypeScript (each app compiles on top of it).
# final stage: Node + the app SDK and its runtime dependencies only (fastify, pg, zod). Apps add a few MB on top.
# Rule: an app uses only what the SDK brings. An app that needs another package installs it in its own Dockerfile.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/app-sdk ./packages/app-sdk
RUN npm ci --workspace=@crm/app-sdk --include-workspace-root --ignore-scripts --no-audit --no-fund \
 || npm install --workspace=@crm/app-sdk --include-workspace-root --ignore-scripts --no-audit --no-fund
RUN npx tsc -b packages/app-sdk

FROM node:22-alpine AS runtime-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/app-sdk/package.json ./packages/app-sdk/package.json
RUN npm ci --workspace=@crm/app-sdk --omit=dev --ignore-scripts --no-audit --no-fund \
 || npm install --workspace=@crm/app-sdk --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages/app-sdk/package.json ./packages/app-sdk/package.json
COPY --from=build /app/packages/app-sdk/dist ./packages/app-sdk/dist
USER node
