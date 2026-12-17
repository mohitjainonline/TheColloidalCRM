# Marketing app container (N5). Build context = repo root; needs the base images first (scripts/build-apps.sh marketing).
# No packages beyond the SDK: WhatsApp, email, Inventory, Leads and the AI are other apps reached through core.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/marketing ./apps/marketing
RUN npx tsc -b apps/marketing

FROM crm-app-base
WORKDIR /app/apps/marketing
COPY --chown=node apps/marketing/package.json ./package.json
COPY --chown=node --from=build /app/apps/marketing/dist ./dist
COPY --chown=node apps/marketing/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
