# Daily error review

`deploy/error-digest.sh` (timer `crm-error-digest`, 03:20 UTC, installed by `deploy/install-error-digest.sh`) writes
`/data/reports/errors-YYYYMMDD.md` (root-only, 60 days): containers + restarts, disk, backup timers, warnings/errors
from every crm-* app grouped by message/code/route (query strings and long tokens cut out), Postgres and Caddy errors.
A scheduled review (09:17 IST, this Claude session) reads it, fixes code issues with tests (commit, no deploy) and reports.

## Known noise (do not re-investigate)
- `outbox drain failed [28P01]` (or `[3D000] database does not exist`) / `store unreachable` in an app + Postgres `password authentication failed`, a burst
  for ~40 s right after a workspace is deleted (its database roles are dropped; the SDK forgets the tenant within ~40 s).
- `outbox drain failed [core_unavailable]` once in an app: crm-api was being recreated in a deploy for a few seconds; the next drain succeeds.
- `Failed to find Server Action` in crm-web: a browser tab opened before a web deploy; goes away on reload.
- `google sheet connect failed [google_sheet_failed]` / `google_sheets_api_disabled`: until the Google Sheets API is
  enabled in Google Cloud project thecolloidal (owner's action, 2026-12-12).
- Caddy `aborting with incomplete response` (a few a day): the browser closed the connection mid-response (tab closed, phone network); not our error.
- Caddy `tls` info lines about ACME renewal information: normal.

## Deploy lesson (2026-12-31)
- An app that adds an npm dependency must also add it to the two `npm install` lines in its own Dockerfile (app images only carry the SDK's packages from crm-app-base). Inventory's `qrcode-generator` was missed → ERR_MODULE_NOT_FOUND on start; fixed in the Dockerfile. After every app build, check each image can import its package.json dependencies.
