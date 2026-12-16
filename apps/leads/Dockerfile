# Leads app container (N4). Build context = repo root; needs the base images first (scripts/build-apps.sh leads).
# No libraries beyond the SDK: CSV, webhooks, IndiaMART and Meta are read with Node's own fetch / crypto.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/leads ./apps/leads
RUN npx tsc -b apps/leads

FROM crm-app-base
WORKDIR /app/apps/leads
COPY --chown=node apps/leads/package.json ./package.json
COPY --chown=node --from=build /app/apps/leads/dist ./dist
COPY --chown=node apps/leads/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
