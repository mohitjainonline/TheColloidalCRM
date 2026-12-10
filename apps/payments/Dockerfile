# Online payments app container. Build context = repo root; needs the base images first (scripts/build-apps.sh payments).
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/payments ./apps/payments
# the one package beyond the SDK: the QR code for UPI requests (MIT, no dependencies), same version as package-lock.json
RUN npm install --no-save --ignore-scripts --no-audit --no-fund qrcode-generator@1.5.2
RUN npx tsc -b apps/payments

FROM crm-app-base
WORKDIR /app/apps/payments
COPY --chown=node apps/payments/package.json ./package.json
COPY --chown=node --from=build /app/apps/payments/dist ./dist
COPY --from=build /app/node_modules/qrcode-generator /app/node_modules/qrcode-generator
COPY --chown=node apps/payments/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
