# Products app container (N2 step 2). Build context = repo root; needs the base images first (scripts/build-apps.sh products).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/products ./apps/products
RUN npx tsc -b apps/products

FROM crm-app-base
WORKDIR /app/apps/products
COPY --chown=node apps/products/package.json ./package.json
COPY --chown=node --from=build /app/apps/products/dist ./dist
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
