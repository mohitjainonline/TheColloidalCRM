# Build context = repo root.  Used for api, worker and migrate (different commands).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages ./packages
COPY apps/api ./apps/api
RUN npm ci --workspace=@crm/api --include-workspace-root --ignore-scripts || npm install --workspace=@crm/api --include-workspace-root --ignore-scripts
RUN npx tsc -b packages/shared packages/db packages/ports packages/app-sdk apps/api

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY db/migrations ./db/migrations
COPY db/data ./db/data
ENV MIGRATIONS_DIR=/app/db/migrations DATA_MIGRATIONS_DIR=/app/db/data/postgres
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
