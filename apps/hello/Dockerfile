# Hello app container (P10). Build context = repo root; needs the base images first (scripts/build-apps.sh hello).
# Every app's Dockerfile looks like this: compile on crm-app-base-build, copy only dist/, migrations/ and ui/ onto crm-app-base.

FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/hello ./apps/hello
RUN npx tsc -b apps/hello

FROM crm-app-base
WORKDIR /app/apps/hello
COPY --chown=node apps/hello/package.json ./package.json
COPY --chown=node --from=build /app/apps/hello/dist ./dist
COPY --chown=node apps/hello/migrations ./migrations
COPY --chown=node apps/hello/ui ./ui
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
