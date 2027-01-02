# One Team phone app: setup guide

**One Team** is One's Android app for your team. It opens One (every page, the same login), calls leads and customers with one tap, shows One's notifications on the phone, and — only if your business turns it on and each person agrees — puts work calls and the phone's own call recordings on the lead or customer they belong to.

It is a direct download (an APK), not from the Play Store yet. iPhone: not yet (iPhones do not let apps read the call log at all).

## What you need

- Android 8 or newer.
- For calls on the timeline: the **Leads** app for leads (calls with customers work without it).
- For recordings: **Google Drive** connected (the same Drive connection as product photos). Recordings go into **your own Drive**; One keeps no copy.
- The phone's own call recorder switched on (in the phone's dialer settings), if you want recordings. Android does not let any app record calls itself; One Team only uploads the files your phone's recorder already makes.

## 1. Turn call tracking on (admin, once)

**Settings → Phone app** (needs the "Turn call tracking on or off" permission; the owner and admins have it):

- **Call tracking**: phones with the app may send their call log (number, incoming / outgoing / missed, time, duration). Off by default.
- **Call recordings**: upload the phone recorder's files to your Google Drive, folder "One – Call recordings – your business". Connect Google Drive here if it is not connected.
- **Upload on Wi-Fi only**: the default for new phones (each person can change it).
- **Keep calls with unknown numbers**: numbers that are no lead or customer stay in **Phone calls**, where you can make a lead from them with one tap.

The table below shows each person's phone, what they allowed, and the last sync.

## 2. Install the app (each person)

1. Open the download link (Settings → Phone app, or the link your admin shares) on the phone.
2. Android asks to allow installing from the browser: allow it once ("Install unknown apps"), install, then you can switch that off again.
3. Open **One Team** and sign in with your usual One login.

Newer versions: the app shows "One Team x.y is available" with a **Download** button.

## 3. Your permission (consent screen)

On first start the app shows what it collects and where it goes, in English and हिंदी, with a switch per feature:

- **Call log** — number, in / out / missed, time and duration of each call, to your company's CRM. Only calls made **after** you allow it are sent, never your older history.
- **Call recordings** — only files of calls that are sent; tap **Pick the recordings folder** and choose the folder your phone's recorder uses (the app opens the picker at the usual place for your phone). No access to any other files.
- **Notifications** — new lead given to you, follow-up due, tickets, AI actions waiting for you.

Android then asks for the call log permission. You can change every switch later: menu → **Phone app permissions**. Signing out in the app stops the sync and removes the phone from One.

## Where recorders save (for picking the folder)

| Phone | Usual folder |
|---|---|
| Samsung | Recordings / Call |
| Xiaomi, Redmi, POCO | MIUI / sound_recorder / call_rec (newer: Recordings / Call recordings) |
| Realme, OPPO, OnePlus (new) | Music / Recordings / Call Recordings |
| OnePlus (older) | Record / PhoneRecord |
| vivo, iQOO | Record / Call |
| Huawei, Honor | Sounds / CallRecord |
| Google Phone app (Pixel, Motorola, Nokia…) | Not readable by other apps: only the call log syncs |

Folder names change with phone updates; if yours is different, pick the folder where your recordings are.

## 4. Using it

- **Call**: the 📞 button on a lead or customer dials directly from the phone (Android asks once to allow phone calls; without it the dialer opens with the number).
- After each call (and every ~15 minutes) the app sends new calls. On a lead's page the call shows as "📞 Call (outgoing, phone) · 3m 5s", with **Open recording** once the file is uploaded. A customer's call is added to their notes.
- **Phone calls** (menu): your calls — and your team's, if your role sees them ("Kya dikhe" → Phone calls). Unknown numbers: **+ Lead**. **▶ Recording** plays it from your Drive.
- Notifications: tapping one opens that page in the app.

## Privacy

- Nothing is read before the person agrees, and only when the business has call tracking on.
- Calls go only to your business's One; recordings only to your business's Google Drive.
- Who sees calls: each person their own; others by their role ("Kya dikhe" → Phone calls).
- Every change of the setting and every consent is in the activity log.
