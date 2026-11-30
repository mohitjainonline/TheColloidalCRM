# Webhooks (Connect other tools) app container. Build context = repo root; needs the base images first (scripts/build-apps.sh webhooks).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/webhooks ./apps/webhooks
RUN npx tsc -b apps/webhooks

FROM crm-app-base
WORKDIR /app/apps/webhooks
COPY --chown=node apps/webhooks/package.json ./package.json
COPY --chown=node --from=build /app/apps/webhooks/dist ./dist
COPY --chown=node apps/webhooks/migrations ./migrations
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
