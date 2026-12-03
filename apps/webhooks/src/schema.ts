import { defineSchema } from '@crm/app-sdk';

/**
 * The Webhooks app's data, for every engine (R4): Postgres, MySQL or a Google Sheet. One store = one workspace.
 * Version 1 has the same tables and columns as the former SQL migration 001_init, so stores created before R4 carry on
 * as they are (their schema_version already says 1).
 */
export const schema = defineSchema('wh_', [
  { version: 1, tables: {
    endpoints: { key: 'id', columns: {
      id: 'uuid',
      url: 'text',
      description: { type: 'text', nullable: true },
      events: 'json',                                         // ["*"] = every event
      secret_sealed: 'text',                                  // sealed by core's vault (opens only for this app and workspace)
      active: 'bool',
      consecutive_failures: 'int',                            // switched off automatically after too many
      last_success_at: { type: 'timestamp', nullable: true },
      last_failure_at: { type: 'timestamp', nullable: true },
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp',
      updated_at: 'timestamp'
    } },
    deliveries: { key: 'id', columns: {
      id: 'uuid',
      endpoint_id: 'uuid',
      event_id: 'text',                                       // one delivery per endpoint per event
      event_type: 'text',
      payload: 'json',                                        // the exact envelope that is sent
      status: 'text',                                         // pending | delivered | failed
      attempts: 'int',
      next_attempt_at: 'timestamp',
      response_status: { type: 'int', nullable: true },       // HTTP status only; response bodies are never stored
      error: { type: 'text', nullable: true },
      created_at: 'timestamp',
      delivered_at: { type: 'timestamp', nullable: true }
    }, unique: [['endpoint_id', 'event_id']], index: [['endpoint_id', 'created_at']] }
  } },
  // the "what is due" index (stores from before R4 had a partial index for this; both are fine together)
  { version: 2, addIndex: { deliveries: [['status', 'next_attempt_at']] } }
]);
