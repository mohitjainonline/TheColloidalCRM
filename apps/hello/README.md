# Hello: sample app

This is the smallest complete app on [`@crm/app-sdk`](../../packages/app-sdk). Copy this layout for every new app (see `docs/apps-architecture.md` §8).

| File | What it is |
| --- | --- |
| `src/manifest.ts` | slug `hello`, prefix `hel_`, emits and consumes `greeting.created` |
| `migrations/postgres/001_greetings.sql` | the app's own tables |
| `src/app.ts` | routes `POST /greetings`, `GET /greetings`, `GET /stats`, plus the event handler that fills stats |
| `src/main.ts` | container entry point (env, core client, outbox poller) |
| `src/hello.integration.test.ts` | auth, per-tenant stores, read-only mode, event round trip |

Run locally once core's internal endpoints exist (P5/P8). Until then, set `DEV_DATABASE_URL` so every tenant uses one Postgres:

```
CORE_URL=http://localhost:4000 CORE_PUBLIC_KEY="$(cat core.pub)" APP_PRIVATE_KEY="$(cat hello.key)" \
DEV_DATABASE_URL=postgres://... node apps/hello/dist/main.js
```
