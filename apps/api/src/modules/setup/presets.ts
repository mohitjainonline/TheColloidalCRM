/**
 * N20 Setup Assistant presets (owner 2026-12-20: "business start me pooch liya jaye kya business hai, kitne employee
 * hain, aur sab apne aap ban jaye"). Plain data, one per business type, so set-up works WITHOUT any AI (owner: low
 * cost). Everything here is applied through One's own APIs (apps, roles, team, teams, Leads / Helpdesk settings, Email
 * templates), so the usual checks and audit apply. Roles are the ready-made ones (shared DEFAULT_ROLES); a preset only
 * gives them names the business knows.
 */
export type BusinessType = 'distributor' | 'manufacturer' | 'retail' | 'real_estate' | 'education' | 'clinic' | 'services' | 'other';
export interface PresetRole { key: string; label: string; role: string }   // role = a ready-made role name
export interface LeadField { key: string; label: string; type: 'text' | 'number' | 'phone' | 'email' | 'dropdown' | 'multiselect' | 'date' | 'checkbox' | 'location'; options?: string[] }
export interface Preset {
  type: BusinessType; label: string; labelHi: string;
  apps: string[];                       // App Store slugs (dependencies are added too)
  staff: PresetRole[];                  // what the business calls its people → which ready-made role
  team: string;                         // one team for the sales people (N1b)
  leadStages: { key: string; label: string; kind: 'open' | 'won' | 'lost' }[];
  leadFields: LeadField[];
  helpdesk: { key: string; label: string; firstReplyHours: number; solveHours: number }[];
  whatsappStarters: string[];           // WhatsApp app starter template keys: only suggested (sent to Meta by the owner)
  emailTemplates: { name: string; subject: string; body: string }[];
  productColumns: string[];             // a sample CSV header for the products import
}

const STAGES_B2B = [
  { key: 'new', label: 'New', kind: 'open' as const }, { key: 'contacted', label: 'Contacted', kind: 'open' as const },
  { key: 'interested', label: 'Interested', kind: 'open' as const }, { key: 'quotation', label: 'Quotation sent', kind: 'open' as const },
  { key: 'won', label: 'Won', kind: 'won' as const }, { key: 'lost', label: 'Lost', kind: 'lost' as const }];
const HELP_GOODS = [
  { key: 'delivery', label: 'Delivery', firstReplyHours: 4, solveHours: 48 }, { key: 'quality', label: 'Quality / damage', firstReplyHours: 4, solveHours: 72 },
  { key: 'billing', label: 'Billing', firstReplyHours: 8, solveHours: 72 }, { key: 'return', label: 'Return', firstReplyHours: 8, solveHours: 120 },
  { key: 'question', label: 'Question', firstReplyHours: 8, solveHours: 48 }];
const HELP_SERVICE = [
  { key: 'service', label: 'Service issue', firstReplyHours: 4, solveHours: 48 }, { key: 'billing', label: 'Billing', firstReplyHours: 8, solveHours: 72 },
  { key: 'appointment', label: 'Appointment', firstReplyHours: 2, solveHours: 24 }, { key: 'question', label: 'Question', firstReplyHours: 8, solveHours: 48 }];
const SALES_STAFF: PresetRole[] = [
  { key: 'manager', label: 'Sales manager', role: 'sales_manager' }, { key: 'sales', label: 'Salesman', role: 'salesperson' },
  { key: 'accounts', label: 'Accountant', role: 'accounts' }, { key: 'store', label: 'Godown / stock', role: 'inventory_manager' },
  { key: 'support', label: 'Support / office', role: 'support' }, { key: 'viewer', label: 'View only', role: 'read_only' }];
const PAY_REMINDER = { name: 'Payment reminder', subject: 'Payment due for invoice {{invoice.number}}',
  body: 'Dear {{customer.name}},\n\nThis is a gentle reminder that {{invoice.due}} is due for invoice {{invoice.number}}.\nYou can pay by UPI here: {{pay_link}}\n\nThank you,\n{{business.name}}' };
const ORDER_CONFIRM = { name: 'Order confirmation', subject: 'Your order {{order.number}} is confirmed',
  body: 'Dear {{customer.name}},\n\nThank you for your order {{order.number}} ({{order.total}}). We will let you know when it is dispatched.\n\n{{business.name}}' };
const THANKS = { name: 'Thank you for the payment', subject: 'Payment received, thank you',
  body: 'Dear {{customer.name}},\n\nWe have received your payment. Thank you for your business!\n\n{{business.name}}' };
const GOODS_STARTERS = ['order_confirmed', 'order_dispatched', 'invoice_payment_link', 'payment_reminder', 'payment_received', 'new_product'];
const GOODS_COLUMNS = ['sku', 'name', 'price', 'gst_rate', 'unit', 'category'];

export const PRESETS: Record<BusinessType, Preset> = {
  distributor: { type: 'distributor', label: 'Distributor / wholesaler', labelHi: 'Distributor / thok vyapari',
    apps: ['customers', 'products', 'inventory', 'payments', 'whatsapp', 'leads', 'helpdesk'], staff: SALES_STAFF, team: 'Sales',
    leadStages: STAGES_B2B, leadFields: [
      { key: 'dealer_type', label: 'Dealer type', type: 'dropdown', options: ['Retailer', 'Sub-dealer', 'Contractor', 'Other'] },
      { key: 'monthly_volume', label: 'Monthly volume (₹)', type: 'number' }, { key: 'area', label: 'Area', type: 'location' }],
    helpdesk: HELP_GOODS, whatsappStarters: GOODS_STARTERS, emailTemplates: [ORDER_CONFIRM, PAY_REMINDER, THANKS], productColumns: GOODS_COLUMNS },
  manufacturer: { type: 'manufacturer', label: 'Manufacturer', labelHi: 'Manufacturer / nirmata',
    apps: ['customers', 'products', 'inventory', 'payments', 'whatsapp', 'leads', 'email'], staff: SALES_STAFF, team: 'Sales',
    leadStages: [...STAGES_B2B.slice(0, 3), { key: 'sample', label: 'Sample sent', kind: 'open' }, ...STAGES_B2B.slice(3)],
    leadFields: [{ key: 'requirement', label: 'Requirement', type: 'text' }, { key: 'quantity', label: 'Quantity', type: 'number' },
      { key: 'buyer_type', label: 'Buyer type', type: 'dropdown', options: ['Distributor', 'Retailer', 'Export', 'Brand / OEM'] }],
    helpdesk: HELP_GOODS, whatsappStarters: GOODS_STARTERS, emailTemplates: [ORDER_CONFIRM, PAY_REMINDER, THANKS], productColumns: [...GOODS_COLUMNS, 'hsn'] },
  retail: { type: 'retail', label: 'Retail shop', labelHi: 'Dukaan (retail)',
    apps: ['customers', 'products', 'inventory', 'payments', 'whatsapp', 'marketing'], staff: SALES_STAFF.filter((s) => ['manager', 'sales', 'accounts', 'store'].includes(s.key)), team: 'Shop',
    leadStages: STAGES_B2B, leadFields: [{ key: 'interest', label: 'Looking for', type: 'text' }],
    helpdesk: HELP_GOODS, whatsappStarters: [...GOODS_STARTERS, 'back_in_stock'], emailTemplates: [ORDER_CONFIRM, THANKS], productColumns: GOODS_COLUMNS },
  real_estate: { type: 'real_estate', label: 'Real estate', labelHi: 'Property / real estate',
    apps: ['customers', 'leads', 'whatsapp', 'email', 'marketing'], staff: SALES_STAFF.filter((s) => ['manager', 'sales', 'accounts', 'support'].includes(s.key)), team: 'Sales',
    leadStages: [{ key: 'new', label: 'New', kind: 'open' }, { key: 'contacted', label: 'Contacted', kind: 'open' }, { key: 'site_visit', label: 'Site visit', kind: 'open' },
      { key: 'negotiation', label: 'Negotiation', kind: 'open' }, { key: 'booked', label: 'Booked', kind: 'won' }, { key: 'lost', label: 'Lost', kind: 'lost' }],
    leadFields: [{ key: 'budget', label: 'Budget (₹)', type: 'number' }, { key: 'bhk', label: 'BHK', type: 'dropdown', options: ['1', '2', '3', '4+', 'Plot', 'Shop / office'] },
      { key: 'location', label: 'Preferred location', type: 'location' }, { key: 'site_visit_date', label: 'Site visit date', type: 'date' }],
    helpdesk: HELP_SERVICE, whatsappStarters: ['payment_reminder', 'payment_received'], emailTemplates: [PAY_REMINDER, THANKS], productColumns: ['sku', 'name', 'price', 'gst_rate'] },
  education: { type: 'education', label: 'Coaching / education', labelHi: 'Coaching / shiksha',
    apps: ['customers', 'leads', 'whatsapp', 'helpdesk', 'marketing', 'payments', 'inventory', 'products'], staff: [
      { key: 'counsellor', label: 'Counsellor', role: 'salesperson' }, { key: 'manager', label: 'Centre manager', role: 'sales_manager' },
      { key: 'accounts', label: 'Fees / accounts', role: 'accounts' }, { key: 'support', label: 'Front desk', role: 'support' }], team: 'Admissions',
    leadStages: [{ key: 'new', label: 'New enquiry', kind: 'open' }, { key: 'contacted', label: 'Contacted', kind: 'open' }, { key: 'demo', label: 'Demo class', kind: 'open' },
      { key: 'admitted', label: 'Admitted', kind: 'won' }, { key: 'lost', label: 'Lost', kind: 'lost' }],
    leadFields: [{ key: 'course', label: 'Course', type: 'text' }, { key: 'class', label: 'Class / level', type: 'text' },
      { key: 'batch', label: 'Batch timing', type: 'dropdown', options: ['Morning', 'Afternoon', 'Evening', 'Weekend'] }],
    helpdesk: HELP_SERVICE, whatsappStarters: ['invoice_payment_link', 'payment_reminder', 'payment_received'], emailTemplates: [PAY_REMINDER, THANKS], productColumns: ['sku', 'name', 'price', 'gst_rate'] },
  clinic: { type: 'clinic', label: 'Clinic / health', labelHi: 'Clinic / swasthya',
    apps: ['customers', 'leads', 'whatsapp', 'helpdesk', 'payments', 'inventory', 'products'], staff: [
      { key: 'reception', label: 'Reception', role: 'support' }, { key: 'manager', label: 'Clinic manager', role: 'sales_manager' }, { key: 'accounts', label: 'Billing', role: 'accounts' }], team: 'Front desk',
    leadStages: [{ key: 'new', label: 'New enquiry', kind: 'open' }, { key: 'booked', label: 'Appointment booked', kind: 'open' }, { key: 'visited', label: 'Visited', kind: 'won' }, { key: 'lost', label: 'Not interested', kind: 'lost' }],
    leadFields: [{ key: 'concern', label: 'Concern', type: 'text' }, { key: 'appointment', label: 'Appointment date', type: 'date' }],
    helpdesk: HELP_SERVICE, whatsappStarters: ['invoice_payment_link', 'payment_received'], emailTemplates: [THANKS], productColumns: ['sku', 'name', 'price', 'gst_rate'] },
  services: { type: 'services', label: 'Services', labelHi: 'Sevayein (services)',
    apps: ['customers', 'leads', 'whatsapp', 'helpdesk', 'payments', 'inventory', 'products', 'email'], staff: SALES_STAFF.filter((s) => ['manager', 'sales', 'accounts', 'support'].includes(s.key)), team: 'Sales',
    leadStages: STAGES_B2B, leadFields: [{ key: 'service', label: 'Service needed', type: 'text' }, { key: 'budget', label: 'Budget (₹)', type: 'number' }],
    helpdesk: HELP_SERVICE, whatsappStarters: ['invoice_payment_link', 'payment_reminder', 'payment_received'], emailTemplates: [PAY_REMINDER, THANKS], productColumns: ['sku', 'name', 'price', 'gst_rate'] },
  other: { type: 'other', label: 'Other', labelHi: 'Anya',
    apps: ['customers', 'products', 'inventory', 'payments'], staff: SALES_STAFF, team: 'Sales',
    leadStages: STAGES_B2B, leadFields: [], helpdesk: HELP_GOODS, whatsappStarters: ['order_confirmed', 'payment_reminder', 'payment_received'],
    emailTemplates: [ORDER_CONFIRM, PAY_REMINDER], productColumns: GOODS_COLUMNS }
};
export const BUSINESS_TYPES = Object.keys(PRESETS) as BusinessType[];

/** Extra apps from the answers: orders from IndiaMART / website / ads → Leads; email orders → Email; WhatsApp → WhatsApp. */
export function appsFor(p: Preset, orderFrom: string[]): string[] {
  const s = new Set(p.apps);
  if (orderFrom.some((o) => ['indiamart', 'website', 'ads'].includes(o))) s.add('leads');
  if (orderFrom.includes('whatsapp')) s.add('whatsapp');
  if (orderFrom.includes('email')) s.add('email');
  return [...s];
}

/** A best guess of the business type from "what do you sell", without AI (owner: works for free). */
export function guessType(sells: string): BusinessType | null {
  const t = sells.toLowerCase();
  const has = (...w: string[]) => w.some((x) => t.includes(x));
  if (has('flat', 'plot', 'property', 'real estate', 'bhk', 'apartment')) return 'real_estate';
  if (has('coaching', 'tuition', 'course', 'classes', 'school', 'academy')) return 'education';
  if (has('clinic', 'doctor', 'dental', 'hospital', 'physio', 'diagnostic')) return 'clinic';
  if (has('manufactur', 'factory', 'production', 'oem')) return 'manufacturer';
  if (has('distribut', 'wholesale', 'stockist', 'dealer', 'thok')) return 'distributor';
  if (has('shop', 'store', 'retail', 'dukaan', 'boutique')) return 'retail';
  if (has('service', 'repair', 'agency', 'consult', 'salon', 'travel')) return 'services';
  return null;
}
