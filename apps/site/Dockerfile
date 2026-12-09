# Public website container (thecolloidal.com). Build context = repo root:
#   docker build -f apps/site/Dockerfile -t crm-site .
# Next.js exports static pages at build time; at runtime only Caddy serves files (a few MB of RAM, no Node).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/site ./apps/site
COPY docs/guides ./docs/guides
RUN npm ci --workspace=@crm/site --include-workspace-root --ignore-scripts --no-audit --no-fund \
 || npm install --workspace=@crm/site --include-workspace-root --ignore-scripts --no-audit --no-fund
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @crm/site

FROM caddy:2-alpine
COPY apps/site/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/site/out /srv
EXPOSE 8080
USER nobody
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
