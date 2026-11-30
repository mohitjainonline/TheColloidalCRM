import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from '@crm/db';
import { AppError } from '@crm/shared';
import { appBySlug } from '../marketplace/registry.js';
import type { AppCaller } from './auth.js';

/**
 * The workspace's business profile and the settings business rules need, for apps in their own containers.
 *   GET /internal/core/workspace     scope core:workspace_read
 * Inventory uses it for GST invoices (seller GSTIN, state, address), the business day (timezone) and order rules
 * (credit policy, approval threshold, backorders). Read-only; the profile is edited by people in core.
 */
export const WORKSPACE_READ = 'core:workspace_read';

const stateFromGstin = (g: string | null) => (g && /^\d{2}[A-Z0-9]{13}$/.test(g.trim().toUpperCase()) ? g.trim().slice(0, 2) : null);

export async function coreWorkspaceRoutes(app: FastifyInstance, d: { adminPool: Pool; caller: (req: FastifyRequest) => Promise<AppCaller> }): Promise<void> {
  app.get('/internal/core/workspace', async (req) => {
    const caller = await d.caller(req);
    if (!(appBySlug(caller.slug)?.permissions ?? []).includes(WORKSPACE_READ)) throw new AppError(403, 'forbidden_scope', `${caller.slug} may not do this (needs ${WORKSPACE_READ})`);
    const t = (await d.adminPool.query<{ legal_name: string; display_name: string | null; gstin: string | null; state: string | null; address: unknown; timezone: string; currency: string; settings: Record<string, unknown> | null }>(
      'SELECT legal_name, display_name, gstin, state, address, timezone, currency, settings FROM tenants WHERE id=$1', [caller.tenantId])).rows[0];
    if (!t) throw new AppError(404, 'not_found', 'Workspace not found');
    const s = t.settings ?? {};
    return {
      legalName: t.legal_name, displayName: t.display_name, gstin: t.gstin, state: t.state, address: t.address ?? null,
      stateCode: stateFromGstin(t.gstin) ?? (typeof s.stateCode === 'string' ? s.stateCode : null),
      timezone: t.timezone, currency: t.currency,
      settings: {
        creditPolicy: (['block', 'approval', 'flag'] as const).find((p) => p === s.creditPolicy) ?? 'flag',
        orderApprovalThreshold: s.orderApprovalThreshold == null ? null : String(s.orderApprovalThreshold),
        allowBackorder: s.allowBackorder === true,
        aiLimits: s.aiLimits && typeof s.aiLimits === 'object' ? s.aiLimits : null   // AI app: per-workspace overrides of its default limits
      }
    };
  });
}
