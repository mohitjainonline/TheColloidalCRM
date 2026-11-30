# AI assistant app container. Build context = repo root; needs the base images first (scripts/build-apps.sh ai).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/ai ./apps/ai
RUN npx tsc -b apps/ai

FROM crm-app-base
WORKDIR /app/apps/ai
COPY --chown=node apps/ai/package.json ./package.json
COPY --chown=node --from=build /app/apps/ai/dist ./dist
COPY --chown=node apps/ai/migrations ./migrations
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
