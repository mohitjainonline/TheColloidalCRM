# Field sales app container (N18). Build context = repo root; needs the base images first (scripts/build-apps.sh fieldsales).
# Nothing beyond the SDK: orders and payments go through core to the Inventory app.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/fieldsales ./apps/fieldsales
RUN npx tsc -b apps/fieldsales

FROM crm-app-base
WORKDIR /app/apps/fieldsales
COPY --chown=node apps/fieldsales/package.json ./package.json
COPY --chown=node --from=build /app/apps/fieldsales/dist ./dist
COPY --chown=node apps/fieldsales/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
