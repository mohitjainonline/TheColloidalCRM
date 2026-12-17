# Marketing: setup guide

Send a WhatsApp template or an email to the right customers and leads, now or at a set time, and see what came of it: who got it, read it and replied, and the orders and won leads that followed. The AI writes the text in Hindi, English or Hinglish and suggests ideas for coming festivals, with your own AI key.

## What you need

- **WhatsApp Business** (with at least one approved template) and / or the **Email** app (your business mailbox connected).
- **Customers**. For "what they bought" (last order, products, amount due) also **Inventory**. For leads, the **Leads** app.
- For AI help: the **AI assistant** app with your AI connected.

## 1. Choose who gets it (segments)

Marketing → **Segments** → New segment. Choose **Customers** or **Leads**, then add rules. All rules must be true. The count and the first names show as you go.

Examples:

- Customers: *Days since last order* at least 60 (customers who never ordered count too), *Customer group* is Dealers.
- Customers: *Bought from this category* is Paint.
- Leads: *Stage* is Interested, *Days since last activity* at least 7.
- Leads: your own fields too, for example *Budget* at least 50,000.

Or press **✨ From plain words** and write it the way you would say it ("jo dealers 60 din se nahi aaye aur paint kharidte the"). The AI turns it into rules; check them and the count before saving.

You only ever reach the customers and leads you can see yourself (Settings → Roles → "Kya dikhe").

## 2. Make the campaign

Marketing → **+ New campaign**, four steps:

1. **Who**: a saved segment or rules right here.
2. **Channel**: WhatsApp template or email. An offer code is optional; it goes into the message as `{{offer.code}}`.
3. **Message**:
   - WhatsApp: choose an approved template. Blanks linked to the customer's name are filled for each person; for the other blanks type the text, for example `{{offer.code}}`. No template yet? Press **✨ Write a new template with AI**, read it, and send it to Meta for approval (usually minutes to a day).
   - Email: subject and text. You can use `{{customer.name}}`, `{{business.name}}` and `{{offer.code}}`. **✨ Write with AI** drafts it. The unsubscribe line is added at the end of every email.
   - **A/B test**: tick it and give a second template or text; half of the people get each, and the results show which did better.
4. **When**: as soon as it is sent / approved, or at a set time.

Then open the campaign and press **▶ Check and send**: you see how many can be reached and a few people's messages as they will go out.

## 3. Rules that protect you and your customers

- **WhatsApp**: only approved templates. Offers (MARKETING templates) go only to people who have written to you on WhatsApp. Anyone who wrote **STOP** is skipped. These people show as *skipped* with the reason.
- **Email**: every email has an unsubscribe link (and the one-click unsubscribe that Gmail and other mail apps show). Someone who unsubscribes never gets a campaign email again.
- **Pace**: messages go out steadily (by default 20 WhatsApp messages and 10 emails a minute, at most 400 emails a day; Gmail allows about 500 a day).
- **Approval**: campaigns to more people than the limit (Marketing → Settings, default 200) wait for the owner or an admin, who gets a notification.

## 4. See the results

Open a campaign:

- **people / sent / delivered / read / replied / skipped / failed / unsubscribed**, and each person's status and reply;
- **orders** in the days after it went out (Marketing → Settings: how many days, default 7): how many customers ordered, the orders and the amount;
- **leads**: how many were won (and their value) and how many moved forward in the pipeline;
- **✨ Summarise replies**: what people wrote back, with follow-up suggestions.

Leads also get "📣 Campaign" on their timeline.

## 5. Festival calendar

Marketing → **Festival calendar** lists coming festivals and seasons in India with campaign ideas (Navratri, Diwali, Holi, Eid, the wedding season, the financial year end…). Dates marked ≈ can move by a day with your local panchang; Eid depends on the moon. **✨ Campaign ideas with AI** suggests campaigns and offers for the next months.

## Not yet

- The offer code is only text in the message; the discount is not applied to orders automatically.
- Automatic campaigns (a thank-you after every order, a reminder after 30 days without an order) and SMS come later.
- Email opens are not tracked.
