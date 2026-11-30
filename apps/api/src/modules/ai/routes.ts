import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Pool } from '@crm/db';
import { notFound } from '@crm/shared';
import { requirePerm } from '../identity/guards.js';
import { audit } from '../common/helpers.js';

const uuid = z.string().uuid();

/**
 * AI in core since P18: only the workspace's AI connections (keys in the vault). Everything that uses them (the provider
 * gateway, summaries, order drafts, the command centre, usage) is the AI assistant app's (apps/ai, /v1/apps/ai/*).
 */
export async function aiConnectionRoutes(app: FastifyInstance, d: { pool: Pool }): Promise<void> {
  app.patch('/v1/ai/connections/:id', { preHandler: requirePerm('integration.manage') }, async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const b = z.object({
      role: z.enum(['primary', 'fallback', 'standby']).optional(),
      model: z.string().regex(/^[A-Za-z0-9._:/-]{1,100}$/).optional()
    }).strict().refine((v) => v.role || v.model, 'Nothing to update').parse(req.body);
    return withTenant(d.pool, req.user.tid, async (c) => {
      const cur = (await c.query(`SELECT id FROM connections WHERE id=$1 AND kind='ai' AND status<>'disconnected'`, [id])).rows[0];
      if (!cur) throw notFound('Connection not found');
      // Exactly one primary: promoting one demotes the previous primary to standby (never silently becomes a fallback).
      if (b.role === 'primary') await c.query(`UPDATE connections SET config = config || '{"role":"standby"}' WHERE kind='ai' AND id<>$1 AND status<>'disconnected' AND COALESCE(config->>'role','primary')='primary'`, [id]);
      const patch = JSON.stringify({ ...(b.role ? { role: b.role } : {}), ...(b.model ? { model: b.model } : {}) });
      const r = (await c.query(`UPDATE connections SET config = config || $2::jsonb WHERE id=$1 RETURNING id, provider, status, config`, [id, patch])).rows[0];
      await audit(c, req.user.tid, req.user.sub, 'ai_connection.update', 'connection', id, b);
      return r;
    });
  });
}
