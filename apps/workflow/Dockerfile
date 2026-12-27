# Workflow app container. Build context = repo root; needs the base images first (scripts/build-apps.sh workflow).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/workflow ./apps/workflow
RUN npx tsc -b apps/workflow

FROM crm-app-base
WORKDIR /app/apps/workflow
COPY --chown=node apps/workflow/package.json ./package.json
COPY --chown=node --from=build /app/apps/workflow/dist ./dist
COPY --chown=node apps/workflow/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
