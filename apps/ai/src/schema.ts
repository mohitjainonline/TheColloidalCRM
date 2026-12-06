import { defineSchema } from '@crm/app-sdk';

/**
 * The AI assistant's data, for every engine (R6): Postgres, MySQL or a Google Sheet. One store = one workspace.
 * Version 1 has the columns of the former SQL migration 001_init, so stores made before R6 carry on as they are.
 * Usage is METADATA only (tokens, latency, status): never prompts, answers or keys.
 */
export const schema = defineSchema('ai_', [
  { version: 1, tables: {
    usage: { key: 'id', columns: {
      id: 'uuid',
      connection_id: 'uuid',                                   // the workspace's AI connection (core's vault)
      feature: 'text',
      model: 'text',
      input_tokens: { type: 'int', nullable: true },
      output_tokens: { type: 'int', nullable: true },
      latency_ms: 'int',
      status: 'text',                                          // ok | error
      error_code: { type: 'text', nullable: true },
      user_id: { type: 'text', nullable: true },
      created_at: 'timestamp'
    }, index: [['created_at']] },
    // what the AI proposed; nothing happens until the person who asked confirms (and still has the right to)
    proposals: { key: 'id', columns: {
      id: 'uuid',
      kind: 'text',                                            // order_draft | cancel_order
      customer_id: { type: 'uuid', nullable: true },
      payload: 'json',
      source_text: { type: 'text', nullable: true },
      status: 'text',                                          // proposed | confirmed | rejected
      result: { type: 'json', nullable: true },
      created_by: 'text',
      created_at: 'timestamp',
      expires_at: 'timestamp',
      decided_at: { type: 'timestamp', nullable: true }
    }, index: [['created_by', 'created_at']] }
  } }
]);
