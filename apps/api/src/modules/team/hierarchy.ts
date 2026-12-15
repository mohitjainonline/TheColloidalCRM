import type { PoolClient } from 'pg';
import { withTx, type Pool } from '@crm/db';
import { AppError, SCOPES, SWITCHES, badRequest, defaultScope, defaultSwitch, isScope, notFound, type Scope, type VisibilitySetting } from '@crm/shared';
import { forgetAccess } from '../identity/perms.js';
import { visibilityModules } from '../marketplace/registry.js';

/**
 * N1b (owner 2026-12-14 / 15): the team's hierarchy and "who sees what", in the subscriber's hands.
 *  - Reporting line: each member may report to another member of the SAME business (Agent → TL → AM → Manager; the
 *    subscriber names the roles). No cycles; nobody reports to themselves; the owner reports to nobody.
 *  - Teams: per business (product-wise, area-wise or other), with members and an optional team lead.
 *  - Visibility: per role and module (own / team / chain / all) plus switches (Settings → Roles → "Kya dikhe"), and a
 *    per-person override (scopes, switches, extra teams they see). The calculation is in identity/perms.ts (memberAccess).
 * Everything needs team.manage; the owner's own row and the owner role are never changed. Every change is in the
 * activity log (team.* / role.*) and clears the cached access of the business.
 */
export interface HActor { tid: string; sub: string; perms: string[] }
type Kind = 'product' | 'area' | 'other';

export class HierarchyService {
  constructor(private d: { admin: Pool; installed: (tid: string) => Promise<string[]> }) {}

  private async audit(c: PoolClient, a: HActor, action: string, entity: string, id: string, data?: unknown) {
    await c.query(`INSERT INTO audit_log (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, after_data) VALUES ($1,$2,'user',$3,$4,$5,$6)`,
      [a.tid, a.sub, action, entity, id, data === undefined ? null : JSON.stringify(data)]);
  }

  /** The modules and switches this business can set (its installed apps'), with the scope names. */
  async catalog(tid: string) {
    const installed = new Set(await this.d.installed(tid));
    const modules = visibilityModules(installed);
    return {
      scopes: SCOPES.map((s) => s),
      modules: modules.map((m) => ({ key: m.key, label: m.label, app: m.app })),
      switches: [...SWITCHES.map((s) => ({ key: s.key, label: s.label, module: null as string | null })),
        ...modules.flatMap((m) => m.switches.map((s) => ({ key: s.key, label: s.label, module: m.key as string | null })))]
    };
  }
  private async known(tid: string) {
    const c = await this.catalog(tid);
    // modules of apps not installed are kept as they are (an app turned off and on again keeps its settings)
    const all = visibilityModules();
    return { modules: new Set([...c.modules.map((m) => m.key), ...all.map((m) => m.key)]), switches: new Set([...SWITCHES.map((s) => s.key), ...all.flatMap((m) => m.switches.map((s) => s.key))]) };
  }
  /** A clean visibility setting: only known modules, valid scopes, known switches; teams of this business. */
  private async clean(c: PoolClient, tid: string, v: VisibilitySetting, withTeams: boolean): Promise<VisibilitySetting> {
    const k = await this.known(tid);
    const out: VisibilitySetting = {};
    if (v.scopes) {
      for (const [mod, sc] of Object.entries(v.scopes)) {
        if (!k.modules.has(mod)) throw badRequest(`Unknown module: ${mod}`);
        if (!isScope(sc)) throw badRequest(`Unknown scope for ${mod}: ${String(sc)} (own, team, chain or all)`);
      }
      if (Object.keys(v.scopes).length) out.scopes = v.scopes;
    }
    if (v.switches) {
      for (const [key, on] of Object.entries(v.switches)) {
        if (!k.switches.has(key)) throw badRequest(`Unknown switch: ${key}`);
        if (typeof on !== 'boolean') throw badRequest(`Switch ${key} must be true or false`);
      }
      if (Object.keys(v.switches).length) out.switches = v.switches;
    }
    if (withTeams && v.teams?.length) {
      const ids = [...new Set(v.teams)];
      const found = (await c.query<{ id: string }>('SELECT id FROM teams WHERE tenant_id=$1 AND id = ANY($2::uuid[])', [tid, ids])).rows.length;
      if (found !== ids.length) throw badRequest('Unknown team');
      out.teams = ids;
    }
    return out;
  }

  // ---------------------------------------------------------------- reporting line + per-person override
  /** Who reports to whom, and each person's teams and override (for Settings → Team). */
  async structure(tid: string) {
    const rows = (await this.d.admin.query<{ user_id: string; reports_to: string | null; visibility: VisibilitySetting | null }>(
      'SELECT user_id, reports_to, visibility FROM memberships WHERE tenant_id=$1', [tid])).rows;
    const tm = (await this.d.admin.query<{ user_id: string; team_id: string }>('SELECT user_id, team_id FROM team_members WHERE tenant_id=$1', [tid])).rows;
    const teams = new Map<string, string[]>();
    for (const r of tm) teams.set(r.user_id, [...(teams.get(r.user_id) ?? []), r.team_id]);
    return new Map(rows.map((r) => [r.user_id, { reportsTo: r.reports_to, teams: teams.get(r.user_id) ?? [], visibility: r.visibility ?? null }]));
  }

  /** Set (or clear) whom a member reports to. Same business, not themselves, never a cycle; the owner reports to nobody. */
  async setReportsTo(c: PoolClient, a: HActor, userId: string, isOwner: boolean, to: string | null) {
    if (to !== null) {
      if (isOwner) throw new AppError(400, 'owner_reports_to_none', 'Owner kisi ko report nahi karte.');
      if (to === userId) throw new AppError(400, 'reports_to_self', 'Koi khud ko report nahi kar sakta.');
      const mgr = (await c.query<{ status: string }>('SELECT status FROM memberships WHERE tenant_id=$1 AND user_id=$2', [a.tid, to])).rows[0];
      if (!mgr) throw badRequest('Ye vyakti is business ki team me nahi hai.');
      if (mgr.status === 'deactivated') throw new AppError(400, 'manager_inactive', 'Inactive member ko report nahi kiya ja sakta. Pehle unhe active karein ya kisi aur ko chunein.');
      // a cycle: walking up from the new manager reaches this person
      const up = (await c.query<{ hit: boolean }>(
        `WITH RECURSIVE up AS (
           SELECT user_id, reports_to, 1 AS d FROM memberships WHERE tenant_id=$1 AND user_id=$2
           UNION SELECT m.user_id, m.reports_to, up.d + 1 FROM memberships m JOIN up ON m.user_id = up.reports_to WHERE m.tenant_id=$1 AND up.d < 200)
         SELECT bool_or(user_id = $3) AS hit FROM up`, [a.tid, to, userId])).rows[0];
      if (up?.hit) throw new AppError(400, 'reports_to_cycle', 'Isse reporting ka gol chakkar ban jayega (A → B → A). Kisi aur ko chunein.');
    }
    const before = (await c.query<{ reports_to: string | null }>('SELECT reports_to FROM memberships WHERE tenant_id=$1 AND user_id=$2', [a.tid, userId])).rows[0]?.reports_to ?? null;
    if (before === to) return;
    await c.query('UPDATE memberships SET reports_to=$3 WHERE tenant_id=$1 AND user_id=$2', [a.tid, userId, to]);
    await this.audit(c, a, 'team.reports_to_changed', 'user', userId, { from: before, to });
    forgetAccess(a.tid);
  }

  /** The person's own override (null clears it). Not for the owner (always sees everything). */
  async setOverride(c: PoolClient, a: HActor, userId: string, isOwner: boolean, v: VisibilitySetting | null) {
    if (isOwner) throw new AppError(403, 'owner_protected', 'Owner hamesha sab dekhte hain; inke liye alag setting nahi hoti.');
    const val = v ? await this.clean(c, a.tid, v, true) : null;
    const empty = !val || (!val.scopes && !val.switches && !val.teams);
    await c.query('UPDATE memberships SET visibility=$3 WHERE tenant_id=$1 AND user_id=$2', [a.tid, userId, empty ? null : JSON.stringify(val)]);
    await this.audit(c, a, 'team.visibility_changed', 'user', userId, empty ? { cleared: true } : val);
    forgetAccess(a.tid);
  }

  // ---------------------------------------------------------------- teams
  async teams(tid: string) {
    const t = (await this.d.admin.query<{ id: string; name: string; kind: Kind; lead_user_id: string | null; created_at: Date }>(
      'SELECT id, name, kind, lead_user_id, created_at FROM teams WHERE tenant_id=$1 ORDER BY lower(name)', [tid])).rows;
    const m = (await this.d.admin.query<{ team_id: string; user_id: string }>('SELECT team_id, user_id FROM team_members WHERE tenant_id=$1', [tid])).rows;
    return t.map((x) => ({ id: x.id, name: x.name, kind: x.kind, leadUserId: x.lead_user_id, members: m.filter((r) => r.team_id === x.id).map((r) => r.user_id), createdAt: x.created_at }));
  }
  private async members(c: PoolClient, tid: string, ids: string[]) {
    if (!ids.length) return;
    const n = (await c.query('SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id = ANY($2::uuid[])', [tid, ids])).rowCount;
    if (n !== ids.length) throw badRequest('Team me sirf is business ke log ho sakte hain.');
  }
  private async writeTeam(c: PoolClient, a: HActor, id: string, b: { members?: string[]; leadUserId?: string | null }) {
    if (b.leadUserId) await this.members(c, a.tid, [b.leadUserId]);
    if (b.members) {
      const ids = [...new Set(b.members)];
      await this.members(c, a.tid, ids);
      await c.query('DELETE FROM team_members WHERE team_id=$1', [id]);
      if (ids.length) await c.query('INSERT INTO team_members (team_id, tenant_id, user_id) SELECT $1, $2, unnest($3::uuid[])', [id, a.tid, ids]);
    }
  }
  async createTeam(a: HActor, b: { name: string; kind: Kind; leadUserId?: string | null; members?: string[] }) {
    const r = await withTx(this.d.admin, async (c) => {
      const name = b.name.trim();
      if ((await c.query('SELECT 1 FROM teams WHERE tenant_id=$1 AND lower(name)=lower($2)', [a.tid, name])).rowCount) throw new AppError(409, 'team_exists', 'Is naam ki team pehle se hai.');
      if (b.leadUserId) await this.members(c, a.tid, [b.leadUserId]);
      const id = (await c.query<{ id: string }>('INSERT INTO teams (tenant_id, name, kind, lead_user_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [a.tid, name, b.kind, b.leadUserId ?? null, a.sub])).rows[0]!.id;
      await this.writeTeam(c, a, id, b);
      await this.audit(c, a, 'team.team_created', 'team', id, { name, kind: b.kind, leadUserId: b.leadUserId ?? null, members: b.members?.length ?? 0 });
      return id;
    });
    forgetAccess(a.tid);
    return (await this.teams(a.tid)).find((t) => t.id === r)!;
  }
  async updateTeam(a: HActor, id: string, b: { name?: string; kind?: Kind; leadUserId?: string | null; members?: string[] }) {
    await withTx(this.d.admin, async (c) => {
      const t = (await c.query<{ name: string }>('SELECT name FROM teams WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, a.tid])).rows[0];
      if (!t) throw notFound('Team not found');
      const name = b.name?.trim() || t.name;
      if (name.toLowerCase() !== t.name.toLowerCase() && (await c.query('SELECT 1 FROM teams WHERE tenant_id=$1 AND lower(name)=lower($2)', [a.tid, name])).rowCount) throw new AppError(409, 'team_exists', 'Is naam ki team pehle se hai.');
      if (b.leadUserId) await this.members(c, a.tid, [b.leadUserId]);
      await c.query('UPDATE teams SET name=$3, kind=COALESCE($4, kind), lead_user_id = CASE WHEN $5 THEN $6::uuid ELSE lead_user_id END WHERE id=$1 AND tenant_id=$2',
        [id, a.tid, name, b.kind ?? null, b.leadUserId !== undefined, b.leadUserId ?? null]);
      await this.writeTeam(c, a, id, b);
      await this.audit(c, a, 'team.team_updated', 'team', id, { name, ...(b.kind ? { kind: b.kind } : {}), ...(b.leadUserId !== undefined ? { leadUserId: b.leadUserId } : {}), ...(b.members ? { members: b.members.length } : {}) });
    });
    forgetAccess(a.tid);
    return (await this.teams(a.tid)).find((t) => t.id === id)!;
  }
  async deleteTeam(a: HActor, id: string) {
    await withTx(this.d.admin, async (c) => {
      const t = (await c.query<{ name: string }>('SELECT name FROM teams WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, a.tid])).rows[0];
      if (!t) throw notFound('Team not found');
      // people who were given this team personally lose it
      await c.query(`UPDATE memberships SET visibility = jsonb_set(visibility, '{teams}',
                       COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements_text(visibility->'teams') x WHERE x <> $2::text), '[]'::jsonb))
                      WHERE tenant_id=$1 AND visibility ? 'teams'`, [a.tid, id]);
      await c.query('DELETE FROM teams WHERE id=$1', [id]);
      await this.audit(c, a, 'team.team_deleted', 'team', id, { name: t.name });
    });
    forgetAccess(a.tid);
  }

  // ---------------------------------------------------------------- a role's visibility
  /** The role's effective choice per module and switch (its own setting, else the default). */
  view(perms: string[], v: VisibilitySetting | null, cat: { modules: { key: string }[]; switches: { key: string }[] }) {
    const owner = perms.includes('*');
    const scopes: Record<string, Scope> = {}; const switches: Record<string, boolean> = {};
    for (const m of cat.modules) { const s = v?.scopes?.[m.key]; scopes[m.key] = owner ? 'all' : isScope(s) ? s : defaultScope(perms); }
    for (const s of cat.switches) { const on = v?.switches?.[s.key]; switches[s.key] = owner ? true : typeof on === 'boolean' ? on : defaultSwitch(s.key, perms); }
    return { scopes, switches, custom: !!(v && (v.scopes || v.switches)) };
  }
  async setRoleVisibility(c: PoolClient, a: HActor, role: { id: string; name: string; is_system: boolean; permissions: string[] }, v: VisibilitySetting) {
    if (role.permissions.includes('*')) throw new AppError(403, 'owner_role', 'Owner ka role hamesha sab dekhta hai.');
    const val = await this.clean(c, a.tid, { ...(v.scopes ? { scopes: v.scopes } : {}), ...(v.switches ? { switches: v.switches } : {}) }, false);
    await c.query('UPDATE roles SET visibility=$2 WHERE id=$1', [role.id, JSON.stringify(val)]);
    await this.audit(c, a, 'role.visibility_changed', 'role', role.id, { name: role.name, ...val });
    forgetAccess(a.tid);
  }
}
