# Lead providers for One's Lead Sources (checked 2026-12-16)

How each lead provider can deliver leads into One's Leads app, from the providers' own documentation wherever it
exists. "Verified" = we read the provider's official page; "vendor guides" = only CRM vendors' / Pabbly's help pages
describe it (no official page found); "not found" = no official, public way found. Nothing here guesses an endpoint.

**Who sets it up:** *self-serve* = the subscriber does it in their own provider panel; *provider team* = the provider's
account manager switches it on; *One's review* = the provider must approve One's app first (platform owner's job).

| Provider | How leads reach One | Who sets it up | Review needed | Subscriber's cost | India | What One has | Source of truth |
|---|---|---|---|---|---|---|---|
| **IndiaMART (real time)** | Push API: IndiaMART POSTs each lead (JSON `{CODE, STATUS, RESPONSE:{…}}`) to a webhook listener URL | self-serve (Lead Manager → CRM Integration → Push API → "Other", URL + OTP) | no | paid seller plan | high | ✅ connector `indiamart_push` | verified: [Push API](https://help.indiamart.com/knowledge-base/integration-of-indiamarts-lead-manager-crm-push-api-with-third-party-crms-real-time-push-of-leads/) (the page shows the body as JSON with CODE; the lead fields are the Pull API's — `RESPONSE` read with the same names) |
| **IndiaMART (pull)** | Pull API `crmListing/v2` with the seller's key, ≤ 7 days per call, once per 5 min | self-serve (Lead Manager → Import/Export → Pull API) | no | paid seller plan | high | ✅ connector `indiamart` | verified: [Pull API](https://help.indiamart.com/knowledge-base/lms-crm-integration-v2/) |
| **Google Ads lead forms** | Google POSTs JSON to the advertiser's webhook URL: `lead_id`, `google_key`, `is_test`, `user_column_data[{column_id, string_value}]`; check `google_key`; ignore unknown fields | self-serve (lead form asset → lead delivery → webhook URL + key; "Send test data") | no | Google Ads spend | high | ✅ connector `google_ads` (link token = key; tests answered, not saved) | verified: [implementation](https://developers.google.com/google-ads/webhook/docs/implementation), [testing](https://developers.google.com/google-ads/webhook/docs/testing). `column_id` list: FULL_NAME, FIRST_NAME, LAST_NAME, EMAIL, PHONE_NUMBER(_VERIFIED), POSTAL_CODE, STREET_ADDRESS, COMPANY_NAME, JOB_TITLE, WORK_EMAIL, WORK_PHONE (CITY not in the reference we saw) |
| **Facebook / Instagram lead ads** | Meta "leadgen" Page webhook → read the lead (`GET /<leadgen_id>`) with the Page token | subscriber: Connect with Facebook | **One's review**: `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`, `ads_management` | ad spend | high | ✅ connector `facebook` (N4) | verified: [leadgen webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-leadgen) |
| **JustDial** | JustDial calls the CRM's URL (GET with query parameters, per vendor guides); no public field list | **provider team** (send the link to the JustDial account manager) | no | paid listing | high | ✅ connector `justdial` (usual names read; mapping after the first lead) + lead emails | vendor guides only (LeadSquared, Kylas, Edesy). Not found: official API page |
| **TradeIndia** | Seller panel shows "My Inquiry API" (user ID, profile ID, key) but no public documentation of the endpoint / response | — | — | paid plan | high | guide: lead emails, or Pabbly / Zapier → webhook link | vendor guides (Kylas, LeadSquared, Neodove) describe the credentials only. Not found: official API docs — **no native connector until TradeIndia's docs are available** |
| **ExportersIndia, Sulekha** | enquiry emails | self-serve | no | paid plan | medium | guide: lead emails | not found: public lead API |
| **99acres, MagicBricks, Housing.com, NoBroker, Square Yards** | enquiry emails; webhook / CRM delivery only when the portal's account manager sets it up (Housing: API credentials on request; MagicBricks: a pull URL on request) | provider team / self-serve (emails) | no | paid listing | high (real estate) | ✅ lead emails (rules + reader) + webhook link on request | vendor guides only (LeadSquared, Pabbly, Sell.do, ANAROCK). Not found: self-serve builder API |
| **LinkedIn lead gen forms** | Lead Sync API (`r_marketing_leadgen_automation`) | **One's review**: add "Lead Sync API" product to One's LinkedIn app, access form, verified company page | yes | ad spend | medium | guide: Zapier / Pabbly → webhook link | verified: [getting access](https://learn.microsoft.com/en-us/linkedin/marketing/lead-sync/getting-access-leadsync) |
| **Exotel** | Passthru applet in the call flow calls the URL with `CallSid`, `CallFrom`, `CallTo` (sync or async) | self-serve (call flow) | no | Exotel plan | high | ✅ connector `call` (provider exotel; GET or POST) | verified: [Passthru guide](https://developer.exotel.com/docs/app-bazaar/passthru-applet-guide). Docs differ on GET vs POST — both accepted |
| **MyOperator** | webhooks (2025: HTTPS + POST + JSON; `_cl` caller with country code, `_cr` without, `_ai` call id, `_cm` contact name); older in-call webhooks: `caller_number` | self-serve | no | MyOperator plan | high | ✅ connector `call` (provider myoperator) | support articles: [after-call webhook](https://support.myoperator.com/portal/en/kb/articles/after-call-webhook), [payload v2](https://support.myoperator.com/portal/en/kb/articles/what-is-the-exact-payload-structure-for-every-myoperator-webhook-v2-event) (articles disagree on details) |
| **Knowlarity, Servetel, other telephony** | call webhooks whose field names are chosen in their panel | self-serve | no | plan | medium | ✅ connector `call` (usual caller field names tried; the caller field can be named) | not found: Knowlarity's public developer docs |
| **Typeform** | webhook POST: `form_response{token, definition.fields, answers[], hidden}` | self-serve (Connect → Webhooks) | no | Typeform plan | medium | ✅ connector `typeform` (answers by question title) | [example payload](https://www.typeform.com/developers/webhooks/example-payload/) (read through a mirror and vendor guides; the official page did not open for us) |
| **Jotform, WordPress (Elementor Pro, WPForms, Contact Form 7), Google Forms** | the form tool's webhook option (Google Forms: Apps Script / Pabbly / Zapier) | self-serve | no | — | medium | guide: webhook link | general knowledge of the tools; no provider page read |
| **Pabbly Connect, Zapier, Make** | "Webhook / POST" action to any URL | self-serve | no | their plan | high (Pabbly in India) | webhook link (works with thousands of apps) | — |
| **Own website, own CRM** | POST JSON / form to the link; optional HMAC `X-One-Signature` | self-serve | no | — | — | ✅ webhook link, public form (N4) | — |

## What One built (2026-12-16, branch `n4-sources`)

- **Link connectors** (same private token link as "Webhook link", read in the provider's own shape): `google_ads`,
  `indiamart_push`, `call` (Exotel / MyOperator / Knowlarity / Servetel / other), `justdial`, `typeform`. Core's door
  `/api/public/leads/<business>/hook/<source>` takes POST and now GET (query → fields), and answers these providers 200.
- **Lead emails (rules)**: the Email app hands new inbox mails that match the business's rules (a portal by its sending
  domain; words in sender / subject) to the Leads app, which reads labelled lines ("Name:", "Mobile No:", "City:",
  "Requirement:"…) and phone / email in the text. A mail without either waits in **To check**. No portal publishes its
  mail layout, so the reader is generic on purpose; the mail's words are data only.
- **Marketplace page**: cards by category (works with everything, B2B marketplaces, ads and social, property portals,
  calls, forms and tools), badges Connected / Available / Guide only, search, a **Test** button per link source (the
  provider's sample through the source's mapping, nothing saved).

## Recommended next

1. TradeIndia native connector — as soon as TradeIndia's "My Inquiry API" documentation is available (ask a seller to
   share the API page from their panel, or TradeIndia support).
2. LinkedIn Lead Sync — platform owner applies for the product on One's LinkedIn app.
3. Portal-specific mail readers — tune with real sample mails from subscribers (the generic reader + "To check" covers
   them until then).
