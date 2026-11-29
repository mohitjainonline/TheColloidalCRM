# Inventory app container. Build context = repo root; needs the base images first (scripts/build-apps.sh inventory).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/inventory ./apps/inventory
RUN npm install --no-save --no-audit --no-fund --ignore-scripts pdfkit@0.21.0 @types/pdfkit@0.17.7 && npx tsc -b apps/inventory

FROM crm-app-base
USER root
WORKDIR /app
# the one package this app needs beyond the SDK: PDF rendering for invoices
RUN npm install --no-save --no-audit --no-fund --ignore-scripts --omit=dev pdfkit@0.21.0 && npm cache clean --force && chown -R node /app/node_modules
WORKDIR /app/apps/inventory
COPY --chown=node apps/inventory/package.json ./package.json
COPY --chown=node --from=build /app/apps/inventory/dist ./dist
COPY --chown=node apps/inventory/migrations ./migrations
COPY --chown=node apps/inventory/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
