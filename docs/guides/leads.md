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
- **Your own web form**: Leads → Settings → Web forms → + Form. Share the link (WhatsApp, Instagram bio, QR code) or copy
  the website snippet. Bots are stopped and entries per minute are limited.
- **WhatsApp new numbers**: when someone who is not a customer writes to your WhatsApp Business number, a lead is made
  (needs the WhatsApp app connected).
- **Email**: in the Email app open a mail and press **Make lead**.
- **IndiaMART** (paid IndiaMART seller plan): IndiaMART seller panel → Lead Manager → ⋮ → Import/Export Leads → Pull API →
  generate the key (it comes to your email). Paste it in One. New leads come in within about 5 minutes.
- **Facebook / Instagram lead ads**: press **Connect with Facebook**, sign in and choose the Page your ads run from.

The same person coming again (same phone or email) is added to their existing lead ("came again"), not made twice.

## 3. Your pipeline, fields and rules

Leads → **Settings**:

- **Stages**: rename, add, reorder. Keep one Won and one Lost stage (Lost asks for a reason).
- **Your own fields**: ask what matters (budget, site type, visit date, photo link…). They show on every lead and can
  be used in forms and rules.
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

Open a lead: change the stage, give it to someone, set the next follow-up, log a call / WhatsApp / meeting / note, open
WhatsApp with a message ready. With the AI assistant connected: **Summary + next step**, **Score** (hot / warm / cold)
and **Draft follow-up** (WhatsApp or email; Hinglish, English or Hindi). AI drafts are for you to read and change.

When they buy: **Won → customer** makes the customer (name, phone, email, owner) and moves the lead to Won.

<!-- team -->
Team notes: platform setup for Facebook lead ads — env `META_LEADS_CONFIG_ID` (Facebook Login for Business configuration
on META_APP_ID with pages_show_list, pages_read_engagement, pages_manage_metadata, leads_retrieval, ads_management), the
Page webhook (object Page, field leadgen) pointing to `https://one.thecolloidal.com/api/webhooks/whatsapp` with the same
verify token, and Meta App Review for those permissions before other businesses can connect. Redirect URI to allow in
the Meta app: `https://one.thecolloidal.com/api/v1/leads/facebook/callback`.
<!-- /team -->
