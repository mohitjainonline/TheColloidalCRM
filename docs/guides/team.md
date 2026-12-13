# Your team: setup guide

Add the people who work in your business, choose what each one can see and do, and remove them when they leave. You do not need any of this if you run One alone: nothing changes for you until you open **Settings → Team**.

## The rules in short

- **One email = one One account**, and every account is one of two kinds, decided when it is made:
  - **Business owner** (you signed up): you can run **more than one business** in the same account. Settings → Business details → **Your businesses → + Add another business**.
  - **Team member** (joined by your invite, or got an employee code): works in one or more of **your** businesses, with a different role in each. A team member cannot start their own business with that email, and cannot join another owner's team with it.
- An owner's email cannot join anyone's team. If the person also runs their own business on One, ask them for a different email for your team.
- **Removing someone makes them inactive in that business.** They are signed out of it at once and cannot sign in there. Nothing they did is deleted, and their other businesses with you are not affected. You can make them active again later, with the same role.
- Each member signs in one of two ways:
  - **Email**: with a password, or Google / Facebook.
  - **Employee code + PIN**: One makes a code like `SHA-07` (your business code plus a number). No email or phone needed. Good for counter and delivery staff.
- You and your admins always sign in with email.

## 1. Add a member

1. Open **Settings → Team** and press **Add member**.
2. Type their name and choose a **role** (see below).
3. Choose how they sign in:
   - **Email**: type their email. One makes an **invite link**: press **Send on WhatsApp** or **Copy link** and send it to them. They open it and choose a password (or continue with Google using the same email). The link works once and for 7 days.
   - **Employee code + PIN**: either type a PIN (4 to 6 digits) and tell them, or let them choose it: One makes a **PIN set-up link** for you to send.
4. Press **Add**. Employee codes are shown in the list.

**Someone who already works in another of your businesses**: press **Add from my other businesses** (you and anyone you made an admin can do this), pick the person and their role here. They join at once, with the same email or employee code; no invite needed.

Invites by email arrive from One's own email address with a **Join the team** button. You can also copy the link or send it on WhatsApp.

## 2. Signing in

Everyone uses the same sign-in page. The first box takes an **email or an employee code**; with a code, the second box asks for the PIN.

Someone with more than one business (an owner with several, or a member who works in several of yours) chooses the business after signing in; the one used last is on top. Inside, the business name at the top of the screen is a switcher.

## 3. Change, reset, remove

Press **Manage** next to a person:

- **Role**: choose another role and press **Save role**. It applies within 15 minutes.
- **How they sign in**: switch between email and employee code. They are signed out and sign in the new way.
- **PIN**: set a new PIN, or let them choose one with a link. After 5 wrong PINs a code is locked for 15 minutes and you get a notification in the bell; a new PIN unlocks it.
- **Make inactive** / **Make active**.

Nobody can change the owner, and the owner cannot make themselves inactive. An admin cannot give anyone more than the admin has.

**Show team activity** lists every change: who did what, and when.

## 4. Roles

**Settings → Roles** lists the ready-made roles (Admin, Sales manager, Salesperson, Accounts, Inventory manager, Support, Read only). They cannot be changed. To change one, open it and save a copy as your own role.

**New role**: give it a name and tick what it may do, for example "See customers", "Take orders", "Record payments". Apps you have added can bring their own ticks, listed under the app's name (for example Inventory: "Enter opening stock").

A role that people use cannot be deleted; move them to another role first.

## Something is not working

- **"Ye email ek subscriber account hai, team member nahi ban sakti"**: that email belongs to someone who runs a business on One. Ask for a different email, or add them with an employee code.
- **"Ye email kisi aur business ki team me hai"**: that person is already in another owner's team. Ask for a different email, or use an employee code.
- **"Ye email team member ke roop me registered hai"** (when signing up): the email is a team member's. Sign up with a different email to run your own business.
- **"Aapka login employee code se hota hai"** / **"Aapka login email se hota hai"**: they typed the other kind in the first box.
- **"Aapka account is business me inactive hai"**: make them active again in Settings → Team.
- **The link does not work**: links work once and for 7 days. Press **Manage → Make a new invite link** (or "Let them choose (link)" for a PIN).

<!-- team -->
## For the One team

- Code: core `apps/api/src/modules/team/` (service + routes), sign-in in `identity/service.ts`, migration `025_team_roles.sql` (account types, owner / subscriber ids, the trigger), web `apps/web/app/app/settings/team.tsx`, `apps/web/app/app/switcher.tsx`, `apps/web/app/join/[token]/page.tsx`.
- Invite emails go through the platform OtpSender. Until a real email sender is configured, the email is not delivered: owners share the link (WhatsApp / copy), which the UI always shows.
- The migration stops, changing nothing, when a business has no single owner, an account owns a business and is a member elsewhere, or a member works for two owners. Resolve those accounts by hand first.
<!-- /team -->
