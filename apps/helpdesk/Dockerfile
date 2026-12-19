# Helpdesk app container (N10). Build context = repo root; needs the base images first (scripts/build-apps.sh helpdesk).
# Nothing beyond the SDK: WhatsApp, email, AI and the customer / order lookups go through core to the other apps.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/helpdesk ./apps/helpdesk
RUN npx tsc -b apps/helpdesk

FROM crm-app-base
WORKDIR /app/apps/helpdesk
COPY --chown=node apps/helpdesk/package.json ./package.json
COPY --chown=node --from=build /app/apps/helpdesk/dist ./dist
COPY --chown=node apps/helpdesk/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
