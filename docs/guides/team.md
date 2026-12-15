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

- **Role**: choose another role and press **Save role**. It applies within 15 minutes (what they see in apps: at once).
- **Reports to** and **Kya dikhe, just for them**: see section 5.
- **How they sign in**: switch between email and employee code. They are signed out and sign in the new way.
- **PIN**: set a new PIN, or let them choose one with a link. After 5 wrong PINs a code is locked for 15 minutes and you get a notification in the bell; a new PIN unlocks it.
- **Make inactive** / **Make active**.

Nobody can change the owner, and the owner cannot make themselves inactive. An admin cannot give anyone more than the admin has.

**Show team activity** lists every change: who did what, and when.

## 4. Roles

**Settings → Roles** lists the ready-made roles (Admin, Sales manager, Salesperson, Accounts, Inventory manager, Support, Read only). They cannot be changed. To change one, open it and save a copy as your own role.

**New role**: give it a name and tick what it may do, for example "See customers", "Take orders", "Record payments". Apps you have added can bring their own ticks, listed under the app's name (for example Inventory: "Enter opening stock").

A role that people use cannot be deleted; move them to another role first.

## 5. Who reports to whom, teams, and who sees what ("Kya dikhe")

For a bigger team (Agent → Team lead → Area manager → Manager) you decide whose customers each person sees.

- **Reports to**: Settings → Team → **Manage** → **Reports to**: pick their manager in this business. A person cannot report to themselves, the owner reports to nobody, and One refuses a circle (A → B → A).
- **Teams**: Settings → **Teams** → **New team**: a name, the kind (**product-wise**, like "Paints", or **area-wise**, like "North Delhi"), an optional **team lead** and the people in it. One person can be in several teams.
- **Kya dikhe** (per role): Settings → **Roles** → open a role → **Kya dikhe**. For customers (and everything about them: orders, invoices, payments, WhatsApp chats) choose:
  - **Only their own**: customers assigned to them;
  - **Their team(s)**: also the customers of everyone in the teams they are in or lead;
  - **Everyone below them + their teams**: also everyone who reports to them, at any level;
  - **Everyone**.
  Also: **Can download / export data**. The ready-made roles keep their ticks, but you can choose their "Kya dikhe" too. Until you choose, nothing changes: roles that saw every customer still do (Admin, Sales manager, Accounts, Support, Read only), the others see their own.
- **Just for one person**: Settings → Team → **Manage** → **Kya dikhe, just for …**: a different choice for that person, or extra teams they may see. **Back to their role** removes it.
- Changes apply at once. The owner always sees everything. Every change is in **Show team activity**.
- WhatsApp message notifications in the bell reach the person the customer is assigned to and everyone whose "Kya dikhe" includes them (their team lead, their managers).

## Something is not working

- **"Ye email ek subscriber account hai, team member nahi ban sakti"**: that email belongs to someone who runs a business on One. Ask for a different email, or add them with an employee code.
- **"Ye email kisi aur business ki team me hai"**: that person is already in another owner's team. Ask for a different email, or use an employee code.
- **"Ye email team member ke roop me registered hai"** (when signing up): the email is a team member's. Sign up with a different email to run your own business.
- **"Aapka login employee code se hota hai"** / **"Aapka login email se hota hai"**: they typed the other kind in the first box.
- **"Aapka account is business me inactive hai"**: make them active again in Settings → Team.
- **"Isse reporting ka gol chakkar ban jayega"**: the person you chose already reports (directly or further up) to this person. Choose someone else.
- **A manager does not see a customer**: check that the customer is assigned to someone below them (Customers → edit → assigned person), that the people report to them (Team → Reports to) or are in their team (Settings → Teams), and their role's "Kya dikhe".
- **The link does not work**: links work once and for 7 days. Press **Manage → Make a new invite link** (or "Let them choose (link)" for a PIN).

<!-- team -->
## For the One team

- N1b (hierarchy and "Kya dikhe"): migration `027_team_hierarchy.sql` (`memberships.reports_to`, `memberships.visibility`, `roles.visibility`, `teams`, `team_members`), `team/hierarchy.ts`, the calculation in `identity/perms.ts memberAccess` (signed into calls to apps as `vis` / `vsw`), SDK `visibleUsers` / `seesUser` / `switchOn`, web `settings/hierarchy.tsx`. Test `team/hierarchy.integration.test.ts`.
- Code: core `apps/api/src/modules/team/` (service + routes), sign-in in `identity/service.ts`, migration `025_team_roles.sql` (account types, owner / subscriber ids, the trigger), web `apps/web/app/app/settings/team.tsx`, `apps/web/app/app/switcher.tsx`, `apps/web/app/join/[token]/page.tsx`.
- Invite emails go through the platform OtpSender. Until a real email sender is configured, the email is not delivered: owners share the link (WhatsApp / copy), which the UI always shows.
- The migration stops, changing nothing, when a business has no single owner, an account owns a business and is a member elsewhere, or a member works for two owners. Resolve those accounts by hand first.
<!-- /team -->
