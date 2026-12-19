# Helpdesk: setup guide

Every complaint or question from your customers becomes a **ticket**, so nothing is forgotten: who has it, by when it must be answered, and what was said. After a ticket is solved, and after an order is delivered, One can ask the customer for a rating on WhatsApp.

## What you need

- The **Helpdesk** app (App Store). It needs **Customers**.
- For replies on WhatsApp: the **WhatsApp Business** app with your number connected. For replies by mail: the **Email** app with your mailbox. Without them you can still call the customer and keep notes.
- For AI drafts and summaries: the **AI assistant** app with your AI key (Google Gemini's free key works).

## 1. Categories and their time (SLA)

Open **Helpdesk → Settings**. Six categories are ready (Delivery, Quality / damage, Billing / payment, Return / replacement, Question, Other). For each one set:

- **Reply (h)**: within how many hours the customer must get a first answer.
- **Solve (h)**: within how many hours it must be solved.
- **Team**: the team that handles it. New tickets of that category go to its members in turn (the team lead hands out, and does not get them).

A ticket that passes its time is marked **Late**: the person who has it and the person above them (their "Reports to") get a notification once.

You can add your own categories (for example "Warranty") and your own fields.

## 2. Where tickets come from

- **WhatsApp**: in a chat press **🎫 Make ticket**. Or set words in **Settings → Tickets by themselves** (for example "complaint, shikayat, damaged"): a customer's message with one of them opens a ticket by itself. When the customer already has an open ticket, their new messages appear on it.
- **Email**: on a mail thread press **🎫 Make ticket**. Or set words for mail: a new mail with one of them in the subject or sender opens a ticket; a reply from the same sender goes on the open ticket.
- **Your web form**: **Settings → Your web form → Make my form**, then share the link (on your website, WhatsApp status, a QR on your bill). The customer gives name, phone, the order number and the problem.
- **By hand**: **+ New ticket** after a phone call or a visit. Choose the customer, and their order or invoice if it is about one.

## 3. Working on a ticket

The ticket page has buttons at the top (on a phone, at the bottom):

- **💬 WhatsApp**: reply inside WhatsApp's 24-hour window, or send an approved template after that. **✨ AI draft** writes a reply in Hindi, English or Hinglish; read it before sending.
- **✉️ Email**: reply from your mailbox.
- **📞 Call**: call from your phone, then log how it went.
- **📝 Note**: a note only your team sees.
- **✨ Summary**: the AI sums up the problem and the next step.
- **✅ Solved** when it is done.

The first reply (WhatsApp, email, or a call where you spoke) stops the "first reply" clock. A solved ticket closes by itself after 7 days (Settings). If the customer writes again, reopen it.

For a **return or replacement**, use the category "Return / replacement" and open the order in Inventory to arrange it. A credit note from the ticket comes later.

## 4. Ratings (feedback)

1. In **WhatsApp templates** make a UTILITY template for the question, for example: "Hi {{1}}, how was your experience with {{2}}? Please reply with a number from 1 to 5." Wait until Meta approves it.
2. In **Helpdesk → Settings → Feedback** choose it as the rating question. Ask after a ticket is solved and / or after an order is delivered (both on by default).

The blanks are filled with the customer's name, then the ticket or order number, then your business name. The customer answers with a number (1–5), stars, 👍 / 👎 or words like "accha" / "bekar". A rating of 1 or 2 opens a ticket by itself, with high priority. Optionally, after a 4 or 5, One sends your Google review link.

**NPS** ("how likely are you to recommend us, 0–10") can be switched on: at most 50 customers a day are asked, each once in 3 months.

## 5. Who sees which ticket

**Settings → Roles → "Kya dikhe" → Helpdesk**: their own tickets, their team's, everyone below them, or all. Tickets nobody has yet are seen only by those who see all, or who have the switch "See tickets nobody has yet". The AI only reads tickets the person can see.

## 6. Dashboard

**Helpdesk dashboard** shows open, late and at-risk tickets, by category, by person and by source, the average time to solve, the share solved on time, the average rating, NPS and unhappy customers. **✨ Ask the AI** tells you what the complaints are mostly about.

## Not yet

- A customer portal (customers logging in to see their tickets): WhatsApp, email and the form cover it for now.
- Click-to-call through a call provider from the ticket page (calls go from your phone).
- A credit note or replacement order made from the ticket.
