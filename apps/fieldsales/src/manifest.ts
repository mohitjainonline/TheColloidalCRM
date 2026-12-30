import { defineManifest } from '@crm/app-sdk';

/**
 * Field sales (N18, owner 2026-12-18): for distributors' salesmen. Beats (a named list of shops per day of the week,
 * given to a salesman), the day (attendance start / end with the phone's location), check-in / check-out at a shop with
 * the distance from the shop's saved place, the visit's outcome (order / no order + reason / payment / note), an order at
 * the visit through the Inventory app with the customer's own prices (core's pricing), a payment collected at the visit
 * (cash / UPI / cheque) into the Inventory ledger, monthly targets with today's achievement and a leaderboard, and the
 * manager's view (today's check-ins with OpenStreetMap links, missed visits, attendance, CSV).
 * Who sees whose visits, beats and attendance: "Kya dikhe" → Field sales (N1b: own / team / chain / all).
 * Offline is not in this app (the N12 Android app will queue visits offline).
 */
export const OPS = [
  // today's numbers for one person (or the business), for other apps / core later (AI, onboarding)
  { name: 'summary', scope: 'fieldsales:read', write: false }
];

export const manifest = defineManifest({
  slug: 'fieldsales',
  name: 'Field sales',
  tagline: 'Beats, shop visits, orders and collections by your salesmen.',
  icon: '🛵',
  version: '0.1.0',
  priceMonthlyInr: 299,
  trialDays: 14,
  dependsOn: ['customers', 'inventory'],
  tablePrefix: 'fs_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // shops = the business's customers (a new shop becomes one); products and the customer's own prices for the order;
  // the team (who reports to whom); the order and the payment go into the Inventory app
  permissions: ['core:customers_read', 'core:customers_write', 'core:products_read', 'core:pricing_read', 'core:workspace_read', 'core:team_read', 'core:notify',
    'inventory:create_order', 'inventory:record_payment', 'inventory:read'],
  userPermissions: [
    { key: 'fieldsales.use', label: 'Field work: start / end the day, check in at shops, take orders and payments', roles: ['admin', 'sales_manager', 'salesperson'] },
    { key: 'fieldsales.plan', label: 'Plan beats and set targets (for the people they see)', roles: ['admin', 'sales_manager'] },
    { key: 'fieldsales.report', label: 'Manager view: live check-ins, missed visits, attendance, leaderboard, CSV', roles: ['admin', 'sales_manager'] },
    { key: 'fieldsales.manage', label: 'Field sales settings (distance limit, no-order reasons)', roles: ['admin'] }
  ],
  provides: OPS,
  events: { emits: ['visit.checked_in', 'visit.completed'], consumes: [] },
  ui: { bundle: '/ui/app.js', nav: [{ label: 'My day', path: '/', icon: '🛵' }, { label: 'Beats', path: '/beats', icon: '🗺️' }, { label: 'Field team', path: '/team', icon: '📍' }] },
  guide: { setupSteps: [
    'Field sales → Beats: make a beat for each route (for example "Monday – Sadar Bazar"), pick the day, the salesman and the shops in visiting order.',
    'Targets: for each salesman, the month\'s order value, visits and new shops.',
    'The salesman opens One on the phone: Start day (the phone asks to share location), then Check in at each shop, take the order or payment, and Check out.',
    'The first check-in saves the shop\'s place; later check-ins farther than the distance limit (Settings, 200 m to start) are flagged.',
    'Who sees whose visits: Settings → Roles → "Kya dikhe" → Field sales (own, team, everyone below them, all).'
  ] }
});
