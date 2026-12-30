import { defineManifest } from '@crm/app-sdk';

/** AI assistant (BYOAI): the workspace's own AI provider; the AI only proposes, a person confirms every write. */
export const manifest = defineManifest({
  slug: 'ai',
  name: 'AI assistant',
  tagline: 'Ask in plain words. Turn messages into orders.',
  icon: '✨',
  version: '0.1.0',
  priceMonthlyInr: 299,
  trialDays: 14,
  dependsOn: [],
  tablePrefix: 'ai_',
  engines: ['postgres', 'mysql', 'sheets', 'mssql', 'mongodb'],
  // keys from core's vault; customers/products matched by core; balances and orders are the Inventory app's
  permissions: ['core:customers_read', 'core:products_read', 'core:workspace_read', 'core:ai_connections', 'inventory:read', 'inventory:create_order', 'inventory:update_order'],
  // N7: the Email app's AI help (drafts, summaries, templates, order drafts) for the person who asks
  provides: [{ name: 'email_assist', scope: 'ai:email_assist', write: true }, { name: 'lead_assist', scope: 'ai:lead_assist', write: true }, { name: 'helpdesk_assist', scope: 'ai:helpdesk_assist', write: true }, { name: 'marketing_assist', scope: 'ai:marketing_assist', write: true }, { name: 'setup_assist', scope: 'ai:setup_assist', write: true }, { name: 'workflow_assist', scope: 'ai:workflow_assist', write: true }, { name: 'operator_plan', scope: 'ai:operator_plan', write: true }],
  events: { emits: [], consumes: [] },
  needsConnection: 'ai',
  guide: { setupSteps: [
    'In One: App Store → AI assistant → Finish setup → "Connect with OpenRouter": sign in at OpenRouter and press Allow. Nothing to copy or type.',
    'Add a little credit at openrouter.ai → Credits (OpenRouter bills you directly). Already have an OpenAI, Claude, Gemini or Azure key? Use "Advanced" instead.',
    'Optional: add a second provider as "fallback"; it is used only when the first one fails (never for blocked or bad requests).',
    'Use the Assistant page: ask questions ("Sharma ka balance?") or paste a customer message to get an order draft. Nothing happens until you confirm.'
  ] }
});
