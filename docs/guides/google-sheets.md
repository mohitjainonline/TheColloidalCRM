# Google Sheets as an app's store: setup guide

A small shop can keep an app's data in a Google Sheet in **its own** Google Drive instead of a database. It is the starter option: simple to look at, limited in size and speed. Moving to a database later is supported: **Database** panel → **Move data**.

> **Status (2026-12-02):** connecting a Google Sheet works (P22). Apps start reading and writing their data there once the Sheets adapter ships (P23); until then an app connected to a sheet answers that it cannot use it yet. The sample developer app is the only one that offers the option today.

## For the One team: the platform's Google OAuth app (once)

Every shop connects its own Google account; we need one OAuth client for the platform.

1. **Google Cloud Console** → create a project (for example "One by The Colloidal").
2. **APIs & Services → Library**: enable **Google Sheets API** and **Google Drive API**.
3. **OAuth consent screen**: External; app name **One**; support email; app logo (optional); app domain `https://www.thecolloidal.com`; privacy policy `https://www.thecolloidal.com/privacy`; terms `https://www.thecolloidal.com/terms`; authorised domain `thecolloidal.com`.
   - **Scopes:** add only `.../auth/drive.file` ("See, edit, create and delete only the specific Google Drive files you use with this app"). Nothing else.
   - While the app is in **Testing**, only the test users you list (up to 100) can connect. To open it to everyone, publish the app; `drive.file` is not a restricted scope, so Google's review is the lighter one (verify before publishing).
4. **Credentials → Create credentials → OAuth client ID** → type **Web application**; authorised redirect URI: `https://one.thecolloidal.com/api/v1/data-stores/google/callback`.
5. Put the values in `/data/crm.env` (never in the repository), then run `deploy/backup-secrets.sh` and recreate the api and worker containers:
   ```
   GOOGLE_CLIENT_ID=....apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=...
   GOOGLE_REDIRECT_URL=https://one.thecolloidal.com/api/v1/data-stores/google/callback
   ```
   Without them the Google Sheet option is simply not shown.
6. **Quota:** Google allows about 60 requests a minute per user and 300 per project. Each shop uses its own account, so the per-user limit is per shop; ask Google for a higher **project** quota before many shops use Sheets.

## For a shop: connect a Google Sheet

1. **App Store** → the app → **Database** → **Connect Google Sheet**.
2. Google asks you to sign in and allow One to "see, edit, create and delete only the specific Google Drive files you use with this app". That is all One can open: the one spreadsheet it creates. It cannot see your other files.
3. You come back to One; a spreadsheet named **"One – \<app\> – \<your business\>"** is now in your Google Drive. The **Database** panel shows a link to it.

## What is in the spreadsheet

- One tab per kind of record, named with the app's short prefix (for example `inv_orders`). Row 1 is the header; each row below is one record.
- `_meta`: which version of each app's layout is in the sheet.
- A few tabs the system needs (`…_outbox`, `…_processed_events`, `…_idempotency`, `…_store_owner`).
- All of them are marked **"Managed by One: do not edit"**. Google warns you before you change them by hand; hand edits can be lost or break the app. For your own reports, add separate tabs.

## Limits (starter)

About 2,000 products, 2,000 customers and 200 orders a day, one change at a time, and Google's 10 million cells per spreadsheet. One warns at 70 % and asks you to move to a database at 100 %.

## Disconnect

**Database** panel → **Use workspace database**. Google forgets One's access at once; the spreadsheet stays in your Drive (it is yours). Records already in it are not copied back automatically.

## Moving to a database

When the sheet gets big (or you want speed), open the app's **Database** panel → **Move data…**. Give an **empty** PostgreSQL or MySQL 8 database and a user that can create tables. One tests the connection, then the app copies every record, checks each table on both sides (number of rows and a checksum), and only then switches to the database. While it copies, the app pauses for your workspace (usually seconds). If anything does not match, nothing is switched. The spreadsheet stays in your Drive; One's access to it is removed after the move.
