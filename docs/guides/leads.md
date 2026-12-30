# Leads: setup guide

Every enquiry from every source in one place, given to the right person, followed up before it goes cold.

## 1. Add the app

App Store → **Leads** → Add. It needs the Customers app (a won lead becomes a customer).

## 2. Connect your lead sources

Leads → **Lead sources**. Each card says how to set it up.

- **Webhook link** (your website, Pabbly, Zapier, Make, another CRM): press Add, copy the private link (shown once) and
  paste it where your tool sends leads. Send JSON or form data with fields like `name`, `phone`, `email`, `company`,
  `city`, `product`, `message`. Different field names? Open the source's Settings and map them
  (`their_field = phone`, `size = custom.site_size`). For your own server you can require a signature.
- **CSV file**: upload, match the columns, see which rows are already leads, import.
- **Your own web forms**: Leads → **Forms** → + New form. Make as many as you need (website, Instagram bio, a poster
  QR, an event stall). Each has its own questions and order, heading, thank-you text, and what its leads get: a source
  name (Website, Instagram, QR…), a person or team (else your assignment rules decide), a stage and a product / need.
  Switch a form off and its link says "not available". Each form card has **Copy link**, **Share on WhatsApp** and
  **Copy website code** (paste it into your website to show the form there). Bots are stopped and entries per minute
  are limited.
- **WhatsApp new numbers**: when someone who is not a customer writes to your WhatsApp Business number, a lead is made
  (needs the WhatsApp app connected).
- **Email**: in the Email app open a mail and press **Make lead**.
- **IndiaMART** (paid IndiaMART seller plan): IndiaMART seller panel → Lead Manager → ⋮ → Import/Export Leads → Pull API →
  generate the key (it comes to your email). Paste it in One. New leads come in within about 5 minutes.
- **Facebook / Instagram lead ads**: press **Connect with Facebook**, sign in and choose the Page your ads run from.
- **IndiaMART (real time)** (paid seller plan): press Add, copy the link. IndiaMART seller panel → Lead Manager → CRM
  Integration → Push API → choose "Other", paste the link as the Webhook Listener URL and confirm with the OTP. Each
  enquiry arrives within seconds. (The 5-minute Pull API above also works; use one of the two.)
- **Google Ads lead forms**: press Add: One shows a link **and a key**. Google Ads → your lead form asset → lead
  delivery (webhook): paste the link and the key, then press "Send test data". The test is checked and shown on the
  source ("Test received"), but not saved as a lead.
- **Calls (Exotel, MyOperator, Knowlarity, Servetel)**: press Add, choose your provider, copy the link. Exotel: add a
  Passthru applet with the link in your call flow. MyOperator: add the link as an after-call webhook. Others: add it as
  the call webhook; if One cannot find the caller's number, write the field's name in the source's Settings. Every call
  (or missed call) becomes a lead; a caller who is already a lead is added to it.
- **JustDial**: press Add, copy the link and send it to your JustDial account manager (JustDial switches it on; there is
  no screen for it). Check the fields when the first lead arrives.
- **Typeform**: press Add, copy the link. Typeform → your form → Connect → Webhooks → add the link.
- **Lead emails (rules)**: connect your mailbox in the Email app, then add this source. Choose which mails count: a
  portal (IndiaMART, JustDial, TradeIndia, 99acres, MagicBricks, Housing.com, NoBroker, Square Yards, Sulekha,
  ExportersIndia), a sender, or words in the subject. One reads the name, phone, email, city and requirement from each
  new matching mail. A mail without a phone or email waits in **To check** (on Lead sources): fill in the details and
  press Make lead, or Not a lead.
- **No direct connector yet** (TradeIndia, LinkedIn, property portals' own systems, WordPress forms, Google Forms,
  Jotform): their cards show how to bring the leads in with lead emails, the webhook link, or Pabbly / Zapier / Make.

Every link source has a **Test** button: it runs that provider's sample request through your field mapping and shows the
lead it would make. Nothing is saved.

The same person coming again (same phone or email) is added to their existing lead ("came again"), not made twice.

## 3. Your pipeline, fields and rules

Leads → **Settings**:

- **Stages**: rename, add, reorder. Keep one Won and one Lost stage (Lost asks for a reason).
- **Your own fields**: ask what matters (budget, site type, visit date, photo link…). They show on every lead and can
  be used in forms and rules.
- **Questions that appear only when needed**: in the form builder (or Settings → a field → **Show when…**) tick
  "Show this when", then pick the question and the answer: *is* / *is one of* / *is filled* / *is more than* / *is less
  than*. Example: "Office size" shows only when "Site type is Office", and "Floors" only when "Office size is more
  than 1000". Chains are fine; a circle (A needs B, B needs A) is refused. A hidden question is not asked, its answer
  is not saved, and "required" counts only while it is shown — on the public form and when adding or editing a lead
  here. The form builder shows a live preview: try answers and watch questions appear. A field used by another
  field's condition must be on the same form, and cannot be removed until that condition is changed.
- On the public form, questions appear and hide as people answer. If their browser runs no scripts, every question
  is shown with a note like "(only if Site type is Office)", and One checks the same rules when the form is sent.
- **Assignment rules**: "if the product has *paint* → Paints team, round-robin", "IndiaMART → Ravi and Sita, least busy".
  The first rule that matches wins. The team lead (TL) is not given leads by round-robin; they hand out and check.
  Each source can also send its leads to one person or team directly.
- **Follow-ups**: when a follow-up is due the owner gets a reminder; if it is late by the hours you choose, the person
  they report to is told.

## 4. Who sees which lead

Settings → Roles → **"Kya dikhe" → Leads**: their own, their team's, everyone below them, or all. Leads nobody has yet
are seen by people who see all, or who have the switch "See leads nobody has yet". Giving a lead to someone needs
"Give leads to people", and only within the people you can see.

## 5. Working a lead

Open a lead: change the stage, give it to someone, set the next follow-up, log a call / WhatsApp / meeting / note.

The buttons at the top (at the bottom on a phone) contact the lead, and everything lands on one timeline:

- **📞 Call**: on a phone, your dialler opens with the number; afterwards press **Log call** (how it went, a note,
  the next follow-up; **✨ Tidy with AI** turns rough notes into a clean one). On a computer you see the number and a
  QR code to scan with your phone. **Click-to-call with Exotel:** Lead sources → Calls (Exotel) → **Click-to-call**:
  enter your Exotel API key, token, Account SID, region and ExoPhone once. Then **Call** rings *your* phone first and
  connects the lead, who sees your business number; the result, the talk time and the recording link come on the
  timeline by themselves. Other call providers: use your phone for now.
- **💬 WhatsApp**: with the WhatsApp Business app connected, you message the lead from One. Within 24 hours of their
  last message you can type freely; otherwise WhatsApp allows only an approved template (the blanks are filled with the
  lead's name, product and your business name — check them). A number that wrote STOP gets nothing. The chat shows on
  the lead and in WhatsApp chats as "Lead: …". Without the app, WhatsApp opens with a message ready.
- **✉️ Email**: with the Email app's mailbox connected, write from the lead page (a template, an AI draft, or a reply in
  the last conversation); the lead's earlier mails show here. Without it, your mail program opens. With the AI assistant connected: **Summary + next step**, **Score** (hot / warm / cold)
and **Draft follow-up** (WhatsApp or email; Hinglish, English or Hindi). AI drafts are for you to read and change.

When they buy: **Won → customer** makes the customer (name, phone, email, owner) and moves the lead to Won.

<!-- team -->
Team notes: platform setup for Facebook lead ads — env `META_LEADS_CONFIG_ID` (Facebook Login for Business configuration
on META_APP_ID with pages_show_list, pages_read_engagement, pages_manage_metadata, leads_retrieval, ads_management), the
Page webhook (object Page, field leadgen) pointing to `https://one.thecolloidal.com/api/webhooks/whatsapp` with the same
verify token, and Meta App Review for those permissions before other businesses can connect. Redirect URI to allow in
the Meta app: `https://one.thecolloidal.com/api/v1/leads/facebook/callback`.
<!-- /team -->
