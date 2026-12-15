# Email app container (N7). Build context = repo root; needs the base images first (scripts/build-apps.sh email).
# Beyond the SDK it needs the mail libraries (imapflow: IMAP, nodemailer: SMTP and MIME, mailparser: reading mail,
# sanitize-html: safe HTML). They are installed in their own stage, from the app's own package.json, and copied next
# to the app (apps/email/node_modules), so the shared base image stays as it is.
FROM crm-app-base-build AS build
WORKDIR /app
COPY apps/email ./apps/email
RUN cd /tmp && echo '{"name":"email-build-deps","private":true}' > package.json \
 && npm install --no-audit --no-fund --ignore-scripts imapflow@^2.15.0 mailparser@^3.7.0 nodemailer@^7.0.13 sanitize-html@^2.13.0 @types/mailparser @types/nodemailer @types/sanitize-html \
 && ln -s /tmp/node_modules /app/apps/email/node_modules
RUN npx tsc -b apps/email

FROM node:22-alpine AS deps
WORKDIR /deps
RUN echo '{"name":"email-deps","private":true}' > package.json \
 && npm install --omit=dev --no-audit --no-fund --ignore-scripts imapflow@^2.15.0 mailparser@^3.7.0 nodemailer@^7.0.13 sanitize-html@^2.13.0

FROM crm-app-base
WORKDIR /app/apps/email
COPY --chown=node apps/email/package.json ./package.json
COPY --chown=node --from=build /app/apps/email/dist ./dist
COPY --chown=node --from=deps /deps/node_modules ./node_modules
COPY --chown=node apps/email/ui ./ui
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/_health >/dev/null || exit 1
CMD ["node", "dist/main.js"]
