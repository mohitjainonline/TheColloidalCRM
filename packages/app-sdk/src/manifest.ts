import { z } from 'zod';

const slug = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, 'lowercase letters, digits and dashes');
const eventName = z.string().regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/, 'like "order.created"');
const scope = z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z_]*$/, 'like "customers:read"');

export const manifestSchema = z.object({
  slug,
  name: z.string().min(1).max(60),
  tagline: z.string().max(120).default(''),
  icon: z.string().max(8).default(''),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'semver'),
  priceMonthlyInr: z.number().int().nonnegative(),
  trialDays: z.number().int().min(0).max(60).default(0),
  dependsOn: z.array(slug).default([]),
  /** Every table of the app (bookkeeping tables too) starts with this, so several apps can share one store. */
  tablePrefix: z.string().regex(/^[a-z][a-z0-9]{1,5}_$/, '2-6 lowercase letters/digits then "_", like "ord_"'),
  engines: z.array(z.enum(['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'])).min(1),
  permissions: z.array(scope).default([]),
  /** N1: permissions for PEOPLE that this app checks with requirePerm (e.g. "inventory.opening_stock"); shown in Settings → Roles
   *  under the app's name. `roles`: system roles that get it by default. Keys start with "<slug>.". */
  userPermissions: z.array(z.object({ key: z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z_]{1,40}$/), label: z.string().min(2).max(80), roles: z.array(z.string()).default([]) })).default([]),
  /** Internal operations other apps may call (POST /internal/apps/<slug>/<name>); write = refused while read-only. */
  provides: z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/), scope, write: z.boolean().default(false) })).default([]),
  events: z.object({ emits: z.array(eventName).default([]), consumes: z.array(eventName).default([]) }).default({}),
  ui: z.object({
    bundle: z.string().default(''),
    nav: z.array(z.object({ label: z.string(), path: z.string(), icon: z.string().default('') })).default([])
  }).default({}),
  guide: z.object({ setupSteps: z.array(z.string()).default([]), docsUrl: z.string().url().optional() }).default({}),
  needsConnection: z.enum(['ai', 'whatsapp', 'razorpay']).optional()
}).superRefine((m, ctx) => {
  if (m.dependsOn.includes(m.slug)) ctx.addIssue({ code: 'custom', path: ['dependsOn'], message: 'an app cannot depend on itself' });
  for (const p of m.userPermissions) if (!p.key.startsWith(`${m.slug}.`)) ctx.addIssue({ code: 'custom', path: ['userPermissions'], message: `permission "${p.key}" must start with "${m.slug}."` });
  for (const p of m.provides) if (!p.scope.startsWith(`${m.slug}:`)) ctx.addIssue({ code: 'custom', path: ['provides'], message: `scope "${p.scope}" must start with "${m.slug}:"` });
});

export type AppManifest = z.output<typeof manifestSchema>;
export type AppManifestInput = z.input<typeof manifestSchema>;

/** Validates a manifest once at startup; a bad manifest stops the app from booting with a readable message. */
export function defineManifest(input: AppManifestInput): Readonly<AppManifest> {
  const r = manifestSchema.safeParse(input);
  if (!r.success) throw new Error(`Invalid app manifest: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return Object.freeze(r.data);
}
