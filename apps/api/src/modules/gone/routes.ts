import type { FastifyInstance } from 'fastify';

/**
 * Core's old order, invoice, payment, ledger and stock routes (13f). Those live in the Inventory app now, reached through
 * the gateway at /v1/apps/inventory/... (and its screens in the app). The old addresses answer 410 Gone with the new one,
 * so an old integration fails clearly instead of reading stale data. Payment links moved to the Online payments app (P16).
 */
const GONE: [method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, now: string][] = [
  ['POST', '/v1/orders', '/v1/apps/inventory/orders'],
  ['GET', '/v1/orders', '/v1/apps/inventory/orders'],
  ['GET', '/v1/orders/:id', '/v1/apps/inventory/orders/:id'],
  ['POST', '/v1/orders/:id/approve', '/v1/apps/inventory/orders/:id/approve'],
  ['POST', '/v1/orders/:id/cancel', '/v1/apps/inventory/orders/:id/cancel'],
  ['POST', '/v1/orders/:id/status', '/v1/apps/inventory/orders/:id/status'],
  ['POST', '/v1/orders/:id/invoice', '/v1/apps/inventory/orders/:id/invoice'],
  ['GET', '/v1/invoices', '/v1/apps/inventory/invoices'],
  ['GET', '/v1/invoices/:id', '/v1/apps/inventory/invoices/:id'],
  ['GET', '/v1/invoices/:id/pdf', '/v1/apps/inventory/invoices/:id/pdf'],
  ['POST', '/v1/invoices/:id/void', '/v1/apps/inventory/invoices/:id/void'],
  ['POST', '/v1/payments/manual', '/v1/apps/inventory/payments'],
  ['GET', '/v1/payments', '/v1/apps/inventory/payments'],
  ['GET', '/v1/customers/:id/ledger', '/v1/apps/inventory/customers/:id/ledger'],
  ['GET', '/v1/customers/:id/outstanding', '/v1/apps/inventory/customers/:id/outstanding'],
  ['POST', '/v1/inventory/adjust', '/v1/apps/inventory/stock/adjust'],
  ['GET', '/v1/inventory/:productId/movements', '/v1/apps/inventory/stock/:productId/movements'],
  // P16: payment links are the Online payments app's (its own container)
  ['POST', '/v1/invoices/:id/payment-link', '/v1/apps/payments/invoices/:id/link'],
  ['GET', '/v1/invoices/:id/payment-requests', '/v1/apps/payments/invoices/:id/requests'],
  // P17: the chats inbox is the WhatsApp app's
  ['GET', '/v1/conversations', '/v1/apps/whatsapp/conversations'],
  ['GET', '/v1/conversations/:id/messages', '/v1/apps/whatsapp/conversations/:id/messages'],
  ['POST', '/v1/conversations/:id/messages', '/v1/apps/whatsapp/conversations/:id/messages'],
  // P18: the assistant is the AI app's (connections stay in core: PATCH /v1/ai/connections/:id)
  ['POST', '/v1/ai/connections/:id/test', '/v1/apps/ai/connections/:id/test'],
  ['GET', '/v1/ai/status', '/v1/apps/ai/status'],
  ['GET', '/v1/ai/usage', '/v1/apps/ai/usage'],
  ['POST', '/v1/customers/:id/ai/summary', '/v1/apps/ai/customers/:id/summary'],
  ['POST', '/v1/ai/order-drafts', '/v1/apps/ai/order-drafts'],
  ['POST', '/v1/ai/command', '/v1/apps/ai/command'],
  ['GET', '/v1/ai/proposals', '/v1/apps/ai/proposals'],
  ['GET', '/v1/ai/proposals/:id', '/v1/apps/ai/proposals/:id'],
  ['POST', '/v1/ai/proposals/:id/confirm', '/v1/apps/ai/proposals/:id/confirm'],
  ['POST', '/v1/ai/proposals/:id/reject', '/v1/apps/ai/proposals/:id/reject'],
  // P19: Connect other tools (webhooks) is its own app
  ['GET', '/v1/webhooks/events', '/v1/apps/webhooks/events'],
  ['POST', '/v1/webhooks/endpoints', '/v1/apps/webhooks/endpoints'],
  ['GET', '/v1/webhooks/endpoints', '/v1/apps/webhooks/endpoints'],
  ['PATCH', '/v1/webhooks/endpoints/:id', '/v1/apps/webhooks/endpoints/:id'],
  ['DELETE', '/v1/webhooks/endpoints/:id', '/v1/apps/webhooks/endpoints/:id'],
  ['POST', '/v1/webhooks/endpoints/:id/rotate-secret', '/v1/apps/webhooks/endpoints/:id/rotate-secret'],
  ['POST', '/v1/webhooks/endpoints/:id/test', '/v1/apps/webhooks/endpoints/:id/test'],
  ['GET', '/v1/webhooks/endpoints/:id/deliveries', '/v1/apps/webhooks/endpoints/:id/deliveries']
];

const MOVED: Record<string, { code: string; name: string }> = { inventory: { code: 'inventory', name: 'Inventory' }, payments: { code: 'payments', name: 'Online payments' }, whatsapp: { code: 'whatsapp', name: 'WhatsApp Business' }, ai: { code: 'ai', name: 'AI assistant' }, webhooks: { code: 'webhooks', name: 'Connect other tools' } };
const appOf = (now: string) => now.split('/')[3]!;

export async function goneRoutes(app: FastifyInstance): Promise<void> {
  for (const [method, path, now] of GONE) {
    app.route({ method, url: path, handler: async (_req, reply) => reply.status(410).send({
      error: { code: `moved_to_${MOVED[appOf(now)]!.code}_app`, message: `This moved to the ${MOVED[appOf(now)]!.name} app. Use ${now} instead.` }
    }) });
  }
}
