import { z } from 'zod';

/**
 * Segments: rules over the business's customers or leads (N5). Each person or lead becomes a flat "facts" row (from
 * the Customers app, Inventory's purchase figures, the Leads app), and a segment = all rules true (AND).
 * Days fields count whole days up to now; "never ordered" is treated as longer than any number of days (so "no order
 * for 60 days" includes customers who never ordered), and fails `lt` / `lte`.
 */
export const OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'set', 'not_set'] as const;
export type Op = typeof OPS[number];
export const ruleSchema = z.object({ field: z.string().min(1).max(60), op: z.enum(OPS), value: z.unknown().optional() });
export type Rule = z.infer<typeof ruleSchema>;
export const rulesSchema = z.array(ruleSchema).max(20);
export type Source = 'customers' | 'leads';

export interface FieldDef { key: string; label: string; type: 'number' | 'days' | 'text' | 'choice' | 'multi' | 'bool'; options?: { value: string; label: string }[] | null }

/** The fields a segment of customers can use (options are filled in by the app: groups, people, teams, products). */
export function customerFields(o: { groups: { value: string; label: string }[]; people: { value: string; label: string }[]; teams: { value: string; label: string }[]; products: { value: string; label: string }[]; categories: string[]; inventory: boolean }): FieldDef[] {
  const f: FieldDef[] = [
    { key: 'group', label: 'Customer group', type: 'choice', options: o.groups },
    { key: 'assigned_user', label: 'Salesperson', type: 'choice', options: o.people },
    { key: 'team', label: 'Team (of the salesperson)', type: 'multi', options: o.teams },
    { key: 'created_days', label: 'Days since added', type: 'days' },
    { key: 'has_whatsapp', label: 'Has a WhatsApp number', type: 'bool' },
    { key: 'has_email', label: 'Has an email', type: 'bool' }
  ];
  if (o.inventory) f.push(
    { key: 'days_since_order', label: 'Days since last order', type: 'days' },
    { key: 'orders_count', label: 'Number of orders', type: 'number' },
    { key: 'total_spent', label: 'Total bought (₹)', type: 'number' },
    { key: 'outstanding', label: 'Amount due (₹)', type: 'number' },
    { key: 'bought_product', label: 'Bought this product', type: 'multi', options: o.products },
    { key: 'bought_category', label: 'Bought from this category', type: 'multi', options: o.categories.map((c) => ({ value: c, label: c })) }
  );
  return f;
}

/** The fields a segment of leads can use; the business's own lead fields come as `custom.<key>`. */
export function leadFields(o: { stages: { value: string; label: string }[]; sources: string[]; people: { value: string; label: string }[]; teams: { value: string; label: string }[]; custom: { key: string; label: string; type: string; options?: string[] | null }[] }): FieldDef[] {
  const f: FieldDef[] = [
    { key: 'stage', label: 'Stage', type: 'choice', options: o.stages },
    { key: 'source', label: 'Source', type: 'choice', options: o.sources.map((s) => ({ value: s, label: s })) },
    { key: 'product', label: 'Product asked about', type: 'text' },
    { key: 'city', label: 'City', type: 'text' },
    { key: 'assigned_user', label: 'Salesperson', type: 'choice', options: o.people },
    { key: 'team', label: 'Team', type: 'choice', options: o.teams },
    { key: 'score', label: 'AI score', type: 'choice', options: ['hot', 'warm', 'cold'].map((v) => ({ value: v, label: v })) },
    { key: 'days_since_activity', label: 'Days since last activity', type: 'days' },
    { key: 'created_days', label: 'Days since the lead came', type: 'days' },
    { key: 'value', label: 'Deal value (₹)', type: 'number' },
    { key: 'has_whatsapp', label: 'Has a phone / WhatsApp', type: 'bool' },
    { key: 'has_email', label: 'Has an email', type: 'bool' }
  ];
  for (const c of o.custom) {
    const type: FieldDef['type'] = c.type === 'number' ? 'number' : c.type === 'checkbox' ? 'bool' : c.type === 'dropdown' ? 'choice' : c.type === 'multiselect' ? 'multi' : 'text';
    f.push({ key: `custom.${c.key}`, label: c.label, type, options: c.options ? c.options.map((x) => ({ value: x, label: x })) : null });
  }
  return f;
}

const days = (from: unknown, now: number): number | null => { if (!from) return null; const t = new Date(String(from)).getTime(); return Number.isNaN(t) ? null : Math.floor((now - t) / 86400_000); };
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** A customer as facts: core's row + Inventory's figures (when the business has Inventory) + the salesperson's teams. */
export function customerFacts(c: { id: string; group_id: string | null; assigned_user_id: string | null; whatsapp_number: string | null; email: string | null; created_at: string; opening_balance?: string | null },
  stats: { orders: number; total: string; lastOrderAt: string | null; productIds: string[]; ledgerDue: string } | undefined, teamsOf: (uid: string | null) => string[], categoryOf: (productId: string) => string | null, now: number): Record<string, unknown> {
  const productIds = stats?.productIds ?? [];
  return {
    group: c.group_id, assigned_user: c.assigned_user_id, team: teamsOf(c.assigned_user_id), created_days: days(c.created_at, now),
    has_whatsapp: !!c.whatsapp_number, has_email: !!c.email,
    days_since_order: stats?.lastOrderAt ? days(stats.lastOrderAt, now) : null, orders_count: stats?.orders ?? 0, total_spent: num(stats?.total) ?? 0,
    outstanding: (num(c.opening_balance) ?? 0) + (num(stats?.ledgerDue) ?? 0), bought_product: productIds,
    bought_category: [...new Set(productIds.map(categoryOf).filter((x): x is string => !!x))]
  };
}

export function leadFacts(l: { stage: string; source: string; productName: string | null; city: string | null; assignedUserId: string | null; teamId: string | null; score: string | null;
  lastActivityAt: string | null; createdAt: string; value: string | null; phone: string | null; email: string | null; custom: Record<string, unknown> }, now: number): Record<string, unknown> {
  const f: Record<string, unknown> = {
    stage: l.stage, source: l.source, product: l.productName, city: l.city, assigned_user: l.assignedUserId, team: l.teamId, score: l.score,
    days_since_activity: days(l.lastActivityAt, now), created_days: days(l.createdAt, now), value: num(l.value), has_whatsapp: !!l.phone, has_email: !!l.email
  };
  for (const [k, v] of Object.entries(l.custom ?? {})) f[`custom.${k}`] = v;
  return f;
}

const lower = (v: unknown) => String(v ?? '').toLowerCase();
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]);
const empty = (v: unknown) => v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && v.length === 0);

/** One rule against one facts row. `daysField`: null = never (longer than any number of days). */
export function test(facts: Record<string, unknown>, r: Rule, daysField: boolean): boolean {
  const v = facts[r.field];
  switch (r.op) {
    case 'set': return !empty(v);
    case 'not_set': return empty(v);
    case 'contains': {
      const want = lower(r.value); if (!want) return true;
      return list(v).some((x) => lower(x).includes(want));
    }
    case 'in': {
      const want = list(r.value).map((x) => String(x));
      if (!want.length) return true;
      return list(v).some((x) => want.includes(String(x)));
    }
    case 'eq': case 'ne': {
      const same = typeof v === 'boolean' ? v === (r.value === true || r.value === 'true') : Array.isArray(v) ? v.map(String).includes(String(r.value)) : String(v ?? '') === String(r.value ?? '');
      return r.op === 'eq' ? same : !same;
    }
    default: {
      const want = num(r.value); if (want === null) return true;
      const have = num(v);
      if (have === null) return daysField ? r.op === 'gt' || r.op === 'gte' : false;
      return r.op === 'gt' ? have > want : r.op === 'gte' ? have >= want : r.op === 'lt' ? have < want : have <= want;
    }
  }
}

export function matches(facts: Record<string, unknown>, rules: Rule[], fields: FieldDef[]): boolean {
  const type = new Map(fields.map((f) => [f.key, f.type]));
  return rules.every((r) => test(facts, r, type.get(r.field) === 'days'));
}

/** Rules that name a field the source does not have are refused (a typo would otherwise silently match everyone). */
export function checkRules(rules: Rule[], fields: FieldDef[]): string | null {
  const keys = new Set(fields.map((f) => f.key));
  const bad = rules.find((r) => !keys.has(r.field));
  return bad ? `Unknown field "${bad.field}"` : null;
}
