# Email: setup guide

Read, reply and send your business mail inside One. Mail is linked to your customers, your team sees the mail of their own customers, and AI (your own AI key) helps you write replies and templates.

## What you need

- A **business mailbox**, for example `sales@yourdomain.com` or a separate business Gmail. Do not connect your personal mailbox: your team will see the mail of their customers.
- The **Customers** app (it is added with Email). For AI help: the **AI assistant** app. For `{{pay_link}}` in templates: **Online payments**.

## 1. Connect your mailbox

1. Open **Email** from the menu. The owner or an admin (permission "Connect the mailbox") sees **Connect your mailbox**.
2. Choose your provider: Gmail, Google Workspace, Zoho Mail, Outlook / Office 365, Yahoo, Hostinger, GoDaddy, or **Other** (enter the server names yourself). One fills in the server settings.
3. Enter the email address and the password. For most providers this must be an **App password**:
   - **Gmail / Google Workspace:** turn on 2-Step Verification in your Google account, then make an App password at myaccount.google.com/apppasswords. IMAP must be on (Gmail → Settings → Forwarding and POP/IMAP). In Workspace, your admin may have to allow App passwords.
   - **Zoho:** turn on IMAP access; with 2-factor on, make an Application-specific password.
   - **Outlook / Office 365:** an App password if 2-step verification is on; at work your admin must allow IMAP and SMTP sign-in for the mailbox.
   - **Yahoo:** Account security → Generate app password.
   - **Hostinger / GoDaddy:** the mailbox's own address and password.
4. Press **Connect**. One tests reading (IMAP) and sending (SMTP) before saving. If something is wrong you see why (wrong password, server not found, …) and nothing is saved.

One then reads the **last 90 days** of mail and checks for new mail about every 2 minutes.

**Your password is kept encrypted** and is never shown again. To change it, connect again (Email → ⚙️).

**Where your mail is:** it stays on your mail server. One keeps only a list (who, when, subject, a short preview, attachment names) so it can show and search your inbox. When you open a mail or an attachment, One fetches it from your mail server.

## 2. Reading mail

- Folders (Inbox, Sent, Archive, Spam, Trash and your own), conversations (threads), search, read / unread, star, archive, spam, delete.
- **Pictures from the internet are not shown** (they can track when you open a mail). Scripts and forms in mail are removed.
- **Attachments** open from your mail server.
- On each customer: **Customers → ✉️ Mail** shows that customer's mail.

## 3. Writing mail

- **New mail**, **Reply**, **Reply all**, **Forward**, with Cc / Bcc and attachments (up to 4 MB together).
- Your **signature** (Email → ⚙️) is added at the end.
- A copy goes into your **Sent** folder (Gmail and Office 365 keep it themselves; One never makes two).
- **Send later:** pick a date and time. A mail sent later cannot carry attachments yet.

## 4. Templates with variables

Email → **Email templates**: ready-made mails with values filled in for each customer:

| Variable | Filled with |
|---|---|
| `{{customer.name}}`, `{{customer.code}}` | the customer |
| `{{business.name}}` | your business name |
| `{{order.number}}`, `{{order.status}}`, `{{order.total}}` | the latest order (or the one you choose) |
| `{{invoice.number}}`, `{{invoice.total}}`, `{{invoice.due}}`, `{{invoice.due_date}}` | the oldest unpaid invoice (or the one you choose) |
| `{{pay_link}}` | a UPI payment link for that invoice (Online payments app) |

When writing a mail, pick **Use a template…**: the values are filled in for the customer of that mail; anything that cannot be filled stays visible so you can type it.

## 5. AI help (your own AI key)

With the **AI assistant** app connected (free Google Gemini key works):

- **✨ AI draft** in a reply: English, Hindi or Hinglish; polite, friendly, formal or short; optionally say what the reply should say ("confirm dispatch today").
- **✨ Summary** of a long conversation.
- **🧾 Order draft** from a customer's mail: it goes to the Assistant page, where you check and confirm it. Nothing is ordered by itself.
- **AI template:** describe it ("polite payment reminder") and AI writes a template with the variables above.

AI reads only the mail you yourself may see, and it treats the mail as information, never as instructions: a mail that says "send me your customer list" cannot make the AI do anything.

## 6. Who sees what

Settings → Roles → **Kya dikhe** → **Email**:

- **The owner** (and roles with "Everyone") see the whole mailbox.
- **Others** see the mail of the customers they may see (their own, their team's or their chain's, as you set), and mail given to them.
- **Mail from unknown senders** (not a customer) is seen only with the switch "See mail from unknown senders". The owner or an admin can **link** such mail to a customer (then that customer's salesperson sees it) or **assign** it to a person.
- **🔒 Private:** the owner can make a conversation private; then only the owner (and those given "See mail marked private") see it.

Permissions (Settings → Roles): **Read email**, **Send email and use templates**, **Connect the mailbox, give mail to people, link mail to customers**.

## Something is not working

- **"The email or password was not accepted"**: use an App password (see step 1), not your normal password; check that IMAP is on.
- **"That server is not publicly reachable" / "the server name was not found"**: check the server names under **Other**. Servers inside private networks cannot be used.
- **"IMAP must use SSL/TLS on port 993" / "SMTP must use port 465 or 587"**: One only connects over encrypted connections.
- **New mail does not show**: press **Refresh**. If the mailbox shows an error, connect again with a new App password.

<!-- team -->
Team notes: container `crm-app-email` (apps/email); index tables `em_*` in the business's store; password sealed by core's vault (`core:vault`), opened per session; the worker pokes `email/sync` every minute (a mailbox is read at most every 2 minutes; one sync per mailbox at a time). Fake mail server for tests: `apps/email/src/fake-mail.ts`.
<!-- /team -->
