import { z } from 'zod';

/**
 * Conditional fields (2026-12-30): a business's own field may be shown (and required) only when another field's answer
 * matches: "Show Budget when Site type is Office". Conditions chain (A shows B, B shows C); cycles are refused on save.
 * The same check runs for the public form, the in-app add / edit and (as a hint) in the browser: a hidden field's value
 * is dropped, and "required" counts only while the field is shown.
 */
export const COND_OPS = ['equals', 'one_of', 'not_empty', 'gt', 'lt'] as const;
export type CondOp = typeof COND_OPS[number];
export interface Cond { field: string; op: CondOp; value?: string | number | string[] }

export const condSchema = z.object({
  field: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/), op: z.enum(COND_OPS),
  value: z.union([z.string().trim().max(80), z.number().finite(), z.array(z.string().trim().min(1).max(80)).min(1).max(30)]).optional()
}).strict().superRefine((c, ctx) => {
  if (c.op === 'not_empty') return;
  if (c.value === undefined || c.value === '') ctx.addIssue({ code: 'custom', message: 'Say which answer shows the field' });
  if ((c.op === 'gt' || c.op === 'lt') && !Number.isFinite(Number(c.value))) ctx.addIssue({ code: 'custom', message: 'A number is needed for more than / less than' });
});

const asCond = (v: unknown): Cond | null => {
  const o = typeof v === 'string' && v ? (() => { try { return JSON.parse(v) as unknown; } catch { return null; } })() : v;
  return o && typeof o === 'object' && typeof (o as Cond).field === 'string' && COND_OPS.includes((o as Cond).op) ? (o as Cond) : null;
};
export const condOf = (f: { show_if?: unknown }): Cond | null => asCond(f.show_if);

const norm = (v: unknown): string[] => {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (v === true) return ['yes'];
  if (v === false) return [];
  const s = String(v).trim().toLowerCase();
  return s ? [s === 'on' || s === 'true' || s === '1' ? 'yes' : s] : [];
};

/** Does this answer match the condition? (multi-select: any of the picked choices; a ticked box is "yes"). */
export function condMatches(c: Cond, answer: unknown): boolean {
  const got = norm(answer);
  switch (c.op) {
    case 'not_empty': return got.length > 0;
    case 'equals': return got.includes(String(c.value ?? '').trim().toLowerCase());
    case 'one_of': { const want = (Array.isArray(c.value) ? c.value : String(c.value ?? '').split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean); return got.some((g) => want.includes(g)); }
    case 'gt': case 'lt': {
      const n = Number(Array.isArray(answer) ? answer[0] : answer), want = Number(c.value);
      if (answer == null || answer === '' || !Number.isFinite(n) || !Number.isFinite(want)) return false;
      return c.op === 'gt' ? n > want : n < want;
    }
  }
}

/**
 * Which of the business's own fields are shown for these answers (built-in fields are always shown). A field whose
 * condition points to a field that no longer exists is shown; a chain is shown only when every step matches.
 */
export function visibleFields(fields: { key?: unknown; show_if?: unknown }[], values: Record<string, unknown>): Set<string> {
  const byKey = new Map(fields.map((f) => [String(f.key), f]));
  const memo = new Map<string, boolean>();
  const vis = (k: string, depth: number): boolean => {
    if (memo.has(k)) return memo.get(k)!;
    const f = byKey.get(k);
    const c = f ? condOf(f) : null;
    let out = true;
    if (c && depth > 40) out = false;                               // a loop slipped in: hide rather than spin
    else if (c && (byKey.has(c.field) || BUILTIN.has(c.field))) out = vis(c.field, depth + 1) && condMatches(c, values[c.field]);
    memo.set(k, out);
    return out;
  };
  return new Set(fields.map((f) => String(f.key)).filter((k) => vis(k, 0)));
}
const BUILTIN = new Set(['name', 'phone', 'email', 'company', 'city', 'message']);

/** A loop in the conditions (A depends on B … depends on A), as the keys in order, or null. */
export function findCycle(fields: { key?: unknown; show_if?: unknown }[]): string[] | null {
  const dep = new Map(fields.map((f) => [String(f.key), condOf(f)?.field ?? null]));
  for (const start of dep.keys()) {
    const path: string[] = [];
    let k: string | null = start;
    while (k && dep.has(k)) {
      if (path.includes(k)) return [...path.slice(path.indexOf(k)), k];
      path.push(k);
      k = dep.get(k) ?? null;
    }
  }
  return null;
}

/** Plain words for a condition ("only if Site type is Office"), for the no-script form and the screens. */
export function condText(c: Cond, label: (k: string) => string): string {
  const v = Array.isArray(c.value) ? c.value.join(' or ') : String(c.value ?? '');
  const what = { equals: `is ${v}`, one_of: `is ${v}`, not_empty: 'is filled', gt: `is more than ${v}`, lt: `is less than ${v}` }[c.op];
  return `only if ${label(c.field)} ${what}`;
}
