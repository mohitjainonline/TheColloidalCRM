# Accounts app container (N3). Build context = repo root; needs the base images first (scripts/build-apps.sh accounts).
# Nothing beyond the SDK: Inventory documents are read through core.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/accounts ./apps/accounts
RUN npx tsc -b apps/accounts

FROM crm-app-base
WORKDIR /app/apps/accounts
COPY --chown=node apps/accounts/package.json ./package.json
COPY --chown=node --from=build /app/apps/accounts/dist ./dist
COPY --chown=node apps/accounts/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
