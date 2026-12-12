# Your team: setup guide

Add the people who work in your business, choose what each one can see and do, and remove them when they leave. You do not need any of this if you run One alone: nothing changes for you until you open **Settings → Team**.

## The rules in short

- **One email (or one employee code) = one person = one business.** A person is either an owner or a member of one business, never both. Someone who wants to start their own business on One signs up with a different email.
- An account stays with your business. You can change a member's **role** at any time.
- **Removing someone makes them inactive.** They are signed out at once and cannot sign in. Nothing they did is deleted: orders, notes and payments stay under their name. You can make them active again later, with the same role.
- Each member signs in one of two ways:
  - **Email**: with a password, or Google / Facebook.
  - **Employee code + PIN**: One makes a code like `SHA-07` (your business code plus a number). No email or phone needed. Good for counter and delivery staff.
- You (the owner) and admins always sign in with email.

## 1. Add a member

1. Open **Settings → Team** and press **Add member**.
2. Type their name and choose a **role** (see below).
3. Choose how they sign in:
   - **Email**: type their email. It must be new to One. One makes an **invite link**: press **Send on WhatsApp** or **Copy link** and send it to them. They open it and choose a password (or continue with Google using the same email). The link works once and for 7 days.
   - **Employee code + PIN**: either type a PIN (4 to 6 digits) and tell them, or let them choose it: One makes a **PIN set-up link** for you to send.
4. Press **Add**. Employee codes are shown in the list.

Signing in: everyone uses the same sign-in page. The first box takes an **email or an employee code**. With a code, the second box asks for the PIN.

## 2. Change, reset, remove

Press **Manage** next to a person:

- **Role**: choose another role and press **Save role**. It applies within 15 minutes.
- **How they sign in**: switch between email and employee code. They are signed out and sign in the new way.
- **PIN**: set a new PIN, or let them choose one with a link. After 5 wrong PINs a code is locked for 15 minutes and you get a notification in the bell; a new PIN unlocks it.
- **Make inactive** / **Make active**.

Nobody can change the owner, and the owner cannot make themselves inactive. An admin cannot give anyone more than the admin has.

**Show team activity** lists every change: who did what, and when.

## 3. Roles

**Settings → Roles** lists the ready-made roles (Admin, Sales manager, Salesperson, Accounts, Inventory manager, Support, Read only). They cannot be changed. To change one, open it and save a copy as your own role.

**New role**: give it a name and tick what it may do, for example "See customers", "Take orders", "Record payments". Apps you have added can bring their own ticks, listed under the app's name (for example Inventory: "Enter opening stock").

A role that people use cannot be deleted; move them to another role first.

## Something is not working

- **"Ye email pehle se One par istemal ho rahi hai"**: that email already has a One account (their own business, or another business's team). Ask the member for a different email, or add them with an employee code.
- **"Aapka login employee code se hota hai"** / **"Aapka login email se hota hai"**: they typed the other kind in the first box.
- **"Aapka account is business me inactive hai"**: make them active again in Settings → Team.
- **The link does not work**: links work once and for 7 days. Press **Manage → Make a new invite link** (or "Let them choose (link)" for a PIN).

<!-- team -->
## For the One team

- Code: core `apps/api/src/modules/team/` (service + routes), login in `identity/service.ts`, migration `025_team_roles.sql`, web `apps/web/app/app/settings/team.tsx`, `apps/web/app/join/[token]/page.tsx`.
- Invite emails go through the platform OtpSender. Until a real email sender is configured, the email is not delivered: owners share the link (WhatsApp / copy), which the UI always shows.
- The migration stops if any user has two memberships; it changes no data. Resolve those users by hand first.
<!-- /team -->
