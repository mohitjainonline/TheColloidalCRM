/**
 * N1b (owner 2026-12-14 / 15): who sees whose records, chosen by the subscriber per role (Settings → Roles → "Kya dikhe"),
 * with an optional override per person (Settings → Team → member).
 *
 * A scope is about PEOPLE: a record belongs to a person (a customer's `assigned_user_id`, later a lead's or an email
 * thread's owner) and a scope says whose records someone sees:
 *   own   – only their own
 *   team  – their own + everyone in the teams they belong to or lead (+ extra teams given to them personally)
 *   chain – team + everyone below them in the reporting chain (reports_to, any depth)
 *   all   – everyone in the business
 *
 * Modules: "customers" covers customers AND everything hanging off a customer (Inventory's orders, invoices, payments
 * and ledger; Online payments; WhatsApp chats and templates; the AI assistant): those follow the customer's assigned
 * person, so one scope is enough and they never disagree. Apps can declare more modules (Leads, Email) in their
 * registry entry (`visibility`); a module is offered only when the business has that app.
 */
export const SCOPES = ['own', 'team', 'chain', 'all'] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_LABELS: Record<Scope, string> = { own: 'Only their own', team: 'Their team(s)', chain: 'Everyone below them (and their teams)', all: 'Everyone' };

/** Switches that are not "whose records" but "may they …". Module-bound switches show only when that module shows. */
export interface VisibilitySwitch { key: string; label: string; module?: string }
export const SWITCHES: VisibilitySwitch[] = [
  { key: 'export', label: 'Can download / export data (lists, reports)' }
];

/** A module someone's scope applies to (core's own; apps add theirs through the registry). */
export interface VisibilityModule { key: string; label: string; app: string; switches?: VisibilitySwitch[] }

/** Stored on roles.visibility and memberships.visibility (the person's override; `teams` = extra teams they see). */
export interface VisibilitySetting { scopes?: Record<string, Scope>; switches?: Record<string, boolean>; teams?: string[] }

const sees = (perms: readonly string[]) => perms.includes('*') || perms.includes('customer.all');

/**
 * A role's scope for a module when the subscriber has not chosen one: everything for the owner and for the roles that
 * see every customer today (admin, sales_manager, accounts, support, read_only: they hold customer.all), otherwise
 * their own. So nothing changes for anyone until a subscriber sets a scope (the old customer.all rule, kept).
 */
export function defaultScope(perms: readonly string[]): Scope { return sees(perms) ? 'all' : 'own'; }

/** Default switches: export for the owner and admin-like roles (those who manage settings), off for others. */
export function defaultSwitch(key: string, perms: readonly string[]): boolean {
  if (perms.includes('*')) return true;
  if (key === 'export') return perms.includes('settings.manage') || perms.includes('team.manage');
  if (key === 'email_unknown') return sees(perms);
  return false;   // e.g. email_private: the owner only, unless given
}

export function isScope(v: unknown): v is Scope { return typeof v === 'string' && (SCOPES as readonly string[]).includes(v); }
