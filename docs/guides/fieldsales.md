# Field sales: setup guide

For distributors whose salesmen visit shops. Plan each salesman's **beats** (routes), and on the phone the salesman starts the day, **checks in** at each shop, takes the **order** with that shop's own prices, **collects payment** (cash, UPI or cheque) and checks out. Managers see today's check-ins live, the shops not visited yet, attendance, targets and a leaderboard.

## What you need

- The **Field sales** app (App Store). It needs **Customers** and **Inventory** (orders and payments are kept in Inventory, so invoices, stock and the customer's ledger stay in one place).
- Your shops as **customers**, and your **products** with prices (price lists and customer prices work as everywhere in One).
- Salesmen as **team members** (Settings → Team). The role **Salesperson** can do field work; **Sales manager** can also plan beats, set targets and see the field team.
- A phone with a browser (Chrome on Android works best). Location must be allowed for One's site. No app to install, no paid maps.

## 1. Beats (routes)

Open **Field sales → Beats → New beat**:

- **Name**, for example "Monday – Sadar Bazar".
- **Day**: the day of the week it is visited (or "Any day").
- **Salesman**: who visits it.
- **Shops in visiting order**: search and add shops; use ↑ / ↓ to change the order.

A salesman can have a beat for each day. A manager plans beats only for the people they see (their team).

## 2. The salesman's day (on the phone)

1. **▶ Start day**. The phone asks to share location the first time; allow it. The start time and place are kept (attendance).
2. Today's beat shows the shops in order. At a shop press **Check in**. The place and its accuracy (for example "±15 m") are saved.
   - The **first** good check-in at a shop saves the shop's place. Later check-ins farther than the limit (200 m to start) are flagged **⚠ far from shop**, and managers get a notification.
   - A shop not on today's beat: **🏪 Check in at another shop**. A brand-new shop: **➕ New shop** (it becomes your customer, given to that salesman, with its place from the phone).
3. In the shop:
   - The shop's **outstanding** and last orders are shown.
   - **🧾 Take order**: search products, set quantities; the total uses **this customer's prices** with GST. **Place order** makes the order in Inventory (one order per visit; the usual credit limit and approval rules apply).
   - **💰 Collect payment**: amount and cash / UPI / cheque (with the UTR or cheque number). It goes into the customer's ledger in Inventory and is set against their oldest unpaid invoices.
4. **✓ Check out** with the outcome: Order, No order (pick a reason), Payment, or a Note.
5. **⏹ End day** at the end.

There is no offline mode yet: the phone needs internet at each step. (The One Android app will keep visits offline.)

## 3. Targets

**Field team → Targets**: for each salesman for the month, the **order value**, **visits** and **new shops**. The salesman sees today's numbers and the month's progress on **My day**.

## 4. Field team (managers)

- **Today**: who has started, every check-in (latest first) with the time, outcome, order and payment, and a **📍 map** link (OpenStreetMap, free); check-ins far from the shop; the shops on today's beats **not visited yet**; attendance.
- **Leaderboard**: salesmen by order value this month, with visits, new shops, money collected and % of target.
- **Attendance**: any days (up to 3 months at a time), and **⬇ CSV** of attendance and of all visits (with outcome, order, payment, distance and map link) for Excel or Google Sheets.
- **Settings** (admin): the distance limit, how accurate a location must be to save a shop's place, whether location is required, and your no-order reasons.

A manager can also set or clear a shop's saved place (for example after the shop moved).

## 5. Who sees whose visits

**Settings → Roles → "Kya dikhe" → Field sales**: a salesman sees only their own day; a team lead their team's; the owner everything. The same rule decides whose beats, targets, attendance and CSV rows a person sees.

## Not yet

- A photo at check-in (kept in your own Google Drive, like product photos) is planned.
- Offline visits come with the One Android app.
