import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { memberAccess } from '../identity/perms.js';
import { callAppOp, type AppOpDeps } from '../apps-clients/app-op.js';
import { Operator, chatBody, type Actor, type Exec, type Planner } from './engine.js';
import { PgOperatorStore } from './store.js';
import { MCP_SCOPES, TOOLS, describe, settingsSchema } from './tools.js';
import { mcpRoutes } from './mcp.js';

export interface OperatorDeps {
  adminPool: Pool; innerSecret: string; publicUrl: string;
  ops: AppOpDeps;
  /** tests: a fake model instead of the AI app */
  planner?: Planner;
}

/**
 * N8: the AI operator (chat panel, pending actions, settings) and the One MCP server. Tools run AS the person: a short
 * core token with the person's fresh permissions, through core's own routes and the gateway (which adds their N1b scope).
 */
export async function operatorRoutes(app: FastifyInstance, d: OperatorDeps): Promise<Operator> {
  const store = new PgOperatorStore(d.adminPool);
  const exec: Exec = async (a, step, idem) => {
    const who = await memberAccess(d.adminPool, a.tid, a.sub, { fresh: true });
    if (!who) return { status: 401, body: { error: { code: 'user_inactive', message: 'This person is not active in this business.' } } };
    const jwt = app.jwt.sign({ sub: a.sub, tid: a.tid, perms: who.perms, ai: a.source } as never, { expiresIn: 60 });
    const headers: Record<string, string> = { authorization: `Bearer ${jwt}`, 'x-one-inner': d.innerSecret, 'x-one-via': 'ai' };
    if (idem) headers['idempotency-key'] = idem.slice(0, 200);
    if (step.method !== 'GET') headers['content-type'] = 'application/json';
    const r = await app.inject({ method: step.method, url: step.url, headers, payload: step.method === 'GET' ? undefined : JSON.stringify(step.body ?? {}) });
    let body: unknown;
    try { body = r.json(); } catch { body = r.body.length > 20_000 ? { text: r.body.slice(0, 20_000), truncated: true } : { text: r.body }; }
    return { status: r.statusCode, body };
  };
  const planner: Planner = d.planner ?? aiPlanner(d.ops);
  const op = new Operator({ store, exec, planner });

  const actor = async (req: import('fastify').FastifyRequest): Promise<Actor> => {
    const who = await memberAccess(d.adminPool, req.user.tid, req.user.sub, { fresh: true });
    if (!who) throw new AppError(401, 'unauthenticated', 'Your access to this business has ended.');
    return { tid: req.user.tid, sub: req.user.sub, perms: who.perms, source: 'chat' };
  };
  const use = { preHandler: requirePerm('ai.use') };
  const idP = z.object({ id: z.string().uuid() });

  app.post('/v1/operator/chat', use, async (req) => {
    const b = chatBody.parse(req.body);
    return op.chat(await actor(req), b.text, b.history ?? []);
  });
  app.get('/v1/operator/tools', use, async (req) => ({ data: op.tools(await actor(req)).map((t) => ({ ...describe(t), category: t.category })), all: TOOLS.length }));
  app.get('/v1/operator/actions', use, async (req) => {
    const q = z.object({ status: z.enum(['pending', 'done', 'failed', 'rejected', 'refused', 'expired']).optional(), all: z.enum(['1']).optional() }).parse(req.query);
    // everyone sees their own; a person who manages integrations sees the whole business's AI activity
    const all = q.all === '1' && (req.user.perms.includes('*') || req.user.perms.includes('integration.manage'));
    return { data: await store.list(req.user.tid, all ? null : req.user.sub, q.status) };
  });
  app.post('/v1/operator/actions/:id/confirm', use, async (req) => op.confirm(await actor(req), idP.parse(req.params).id));
  app.post('/v1/operator/actions/:id/reject', use, async (req) => op.reject(await actor(req), idP.parse(req.params).id));
  app.get('/v1/operator/settings', use, async (req) => ({ settings: await store.settings(req.user.tid), today: await store.today(req.user.tid), scopes: MCP_SCOPES,
    mcpUrl: `${d.publicUrl.replace(/\/$/, '')}/api/mcp` }));
  app.put('/v1/operator/settings', { preHandler: requirePerm('integration.manage') }, async (req) => {
    const s = settingsSchema.parse(req.body);
    await store.save(req.user.tid, req.user.sub, s);
    await store.auditPerson(req.user.tid, req.user.sub, 'ai.settings', null, { enabled: s.enabled, mcpEnabled: s.mcpEnabled, dailyCalls: s.dailyCalls, auto: s.auto });
    return { settings: s };
  });

  await mcpRoutes(app, { adminPool: d.adminPool, publicUrl: d.publicUrl, op, store });
  return op;
}

/** The real model: the AI app's operator_plan with the business's own key; a missing key or app is a clear message. */
export function aiPlanner(ops: AppOpDeps): Planner {
  return async (a, input) => {
    try {
      return await callAppOp(ops, 'ai', 'operator_plan', a.tid, { ...input, today: new Date().toISOString().slice(0, 10) }, a.sub);
    } catch (e) {
      if (e instanceof AppError && e.code === 'ai_not_configured')
        throw new AppError(422, 'ai_not_configured', 'No AI key yet: connect your own AI provider first (App Store → AI assistant → Finish setup). Nothing was done.');
      if (e instanceof AppError && e.code === 'app_not_subscribed')
        throw new AppError(403, 'app_not_subscribed', 'The AI operator needs the "AI assistant" app with your own AI key (App Store). Nothing was done.');
      throw e;
    }
  };
}
