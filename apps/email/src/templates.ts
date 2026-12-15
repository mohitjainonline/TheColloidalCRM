/**
 * Email templates with variables, like {{customer.name}} or {{pay_link}}. One fills them from the CRM (the customer,
 * their latest order or unpaid invoice, a UPI payment link from the Online payments app, the business name) when a
 * person picks a template for a customer; the person sees the result and can change anything before sending.
 */
export const VARIABLES: [string, string][] = [
  ['customer.name', 'Customer name'],
  ['customer.code', 'Customer code'],
  ['business.name', 'Your business name'],
  ['order.number', 'Order number (latest, or the chosen order)'],
  ['order.status', 'Order status'],
  ['order.total', 'Order total'],
  ['invoice.number', 'Invoice number (oldest unpaid, or the chosen invoice)'],
  ['invoice.total', 'Invoice total'],
  ['invoice.due', 'Amount still due'],
  ['invoice.due_date', 'Invoice due date'],
  ['pay_link', 'UPI payment link for the invoice (Online payments app)']
];
const KNOWN = new Set(VARIABLES.map(([k]) => k));
const VAR = /\{\{\s*([a-z_]+(?:\.[a-z_]+)?)\s*\}\}/g;

/** Variables a text uses, in order, once each. */
export function variablesIn(...texts: string[]): string[] {
  const out: string[] = [];
  for (const t of texts) for (const m of t.matchAll(VAR)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}
/** Variables that are not in the list (a typo): the template is refused with their names. */
export const unknownVariables = (...texts: string[]) => variablesIn(...texts).filter((v) => !KNOWN.has(v));

/** The text with each variable replaced; a variable without a value stays visible as [customer.name] so it is noticed. */
export function fill(text: string, values: Record<string, string>): string {
  return text.replace(VAR, (_m, k: string) => (values[k] !== undefined && values[k] !== '' ? values[k]! : `[${k}]`));
}
/** Values a filled text still misses. */
export const missingIn = (values: Record<string, string>, ...texts: string[]) => variablesIn(...texts).filter((v) => !values[v]);

export const money = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const dateText = (v: unknown) => (v ? new Date(String(v)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
