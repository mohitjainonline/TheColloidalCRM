# Lead providers for One's Lead Sources (checked 2026-12-16)

Only what was read on the provider's own pages is marked "verified". Everything else says how to connect today
(webhook link / email / CSV) without claiming a direct API.

| Provider | How One connects | Who sets it up | Review / partner needed | India | Status in One | Docs |
|---|---|---|---|---|---|---|
| Any website / CRM / Pabbly / Zapier / Make | Webhook link (POST JSON or form data; optional HMAC `X-One-Signature`) | Subscriber, self-serve | No | High | Built | One guide: `docs/guides/leads.md` |
| CSV / Excel (saved as CSV) | Upload, map columns, duplicates shown | Subscriber | No | High | Built | — |
| Own web form | Hosted page + iframe snippet (honeypot, rate limits) | Subscriber | No | High | Built | — |
| WhatsApp (new numbers) | WhatsApp app's `whatsapp.unknown_contact` event | Subscriber (WhatsApp app connected) | No (WhatsApp app's own Meta setup) | High | Built | — |
| Email | "Make lead" on a mail in the Email app | Subscriber (Email app connected) | No | Medium | Built (manual per mail; automatic folder rules later) | — |
| **IndiaMART** | **CRM Pull API** (verified): `GET https://mapi.indiamart.com/wservce/crm/crmListing/v2/?glusr_crm_key=…&start_time=…&end_time=…`; ≤ 7 days per call, ≤ 1 call / 5 min (else CODE 429), wrong key CODE 401, last 365 days; always returns `UNIQUE_QUERY_ID, QUERY_TYPE (W/B/P/BIZ/WA), QUERY_TIME, SENDER_NAME, SENDER_MOBILE or SENDER_EMAIL, SENDER_COUNTRY_ISO`, often `QUERY_MESSAGE` | Subscriber: key from seller panel (Lead Manager → ⋮ → Import/Export Leads → Pull API), comes by email | No (needs a **paid** IndiaMART seller plan) | High | Built (read every ~6 min, dedupe by query id) | https://help.indiamart.com/knowledge-base/lms-crm-integration-v2/ |
| IndiaMART Push API | Push to a CRM URL (mentioned on the same page; not read in detail) | Subscriber | — | High | Later (pull covers it) | (linked from the page above) |
| **Facebook / Instagram lead ads** | Meta **leadgen webhook** (verified: object `page`, field `leadgen`, `{leadgen_id, page_id, form_id, ad_id, created_time}`) → `GET /<leadgen_id>` with the Page token → `field_data[{name, values}]`; Page subscribed with `POST /{page-id}/subscribed_apps?subscribed_fields=leadgen` | Subscriber: "Connect with Facebook" (Facebook Login for Business config `META_LEADS_CONFIG_ID`), chooses Pages | **Yes**: One's Meta app needs Advanced Access for `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`, `ads_management` (App Review) | High | Built (works for the app's own testers until Meta approves) | https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen , https://developers.facebook.com/docs/marketing-api/guides/lead-ads/retrieving |
| Google Ads lead forms | Google Ads can send lead form entries to a webhook URL + key: use the One webhook link (not verified on Google's pages here) | Subscriber | Not checked | Medium | Card with steps; native later | — |
| TradeIndia | Lead emails (Email app → Make lead) or Pabbly / Zapier → webhook link (no API checked) | Subscriber | Not checked | Medium | Card; native later | — |
| JustDial | Lead emails / SMS forwarding or Pabbly / Zapier → webhook link (no API checked) | Subscriber | Not checked | High | Card; native later | — |
| Housing.com, 99acres, MagicBricks | Lead emails; some portals deliver to a CRM webhook on request (ask the account manager) — not verified | Subscriber | Not checked | High (real estate) | Card; native later | — |

**Order we built:** generic first (webhook link, CSV, form, WhatsApp, email) — with them every provider can reach One on
day one; then IndiaMART (self-serve key, highest value for distributors), then Facebook / Instagram lead ads (needs
Meta's review of One's app). Next candidates: Google Ads native webhook settings, IndiaMART Push, TradeIndia / JustDial
APIs once their partner docs are checked.
