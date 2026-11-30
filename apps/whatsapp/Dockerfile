# WhatsApp app container. Build context = repo root; needs the base images first (scripts/build-apps.sh whatsapp).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/whatsapp ./apps/whatsapp
RUN npx tsc -b apps/whatsapp

FROM crm-app-base
WORKDIR /app/apps/whatsapp
COPY --chown=node apps/whatsapp/package.json ./package.json
COPY --chown=node --from=build /app/apps/whatsapp/dist ./dist
COPY --chown=node apps/whatsapp/migrations ./migrations
COPY --chown=node apps/whatsapp/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
