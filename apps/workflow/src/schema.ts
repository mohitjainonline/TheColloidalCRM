import { defineSchema } from '@crm/app-sdk';

/** The Workflow app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one workspace. */
export const schema = defineSchema('wf_', [
  { version: 1, tables: {
    workflows: { key: 'id', columns: {
      id: 'uuid',
      name: 'text',
      enabled: 'bool',
      trigger: 'json',                                       // { type, ...options }
      conditions: 'json',                                    // [{ field, op, value }] all must hold
      steps: 'json',                                         // [{ type, ...options }]
      recipe: { type: 'text', nullable: true },
      created_by: 'text',                                    // runs with this person's rights (N1b scope)
      cooldown_hours: 'int',                                 // one run per customer / subject in this many hours (0 = off)
      max_per_hour: 'int',
      secret_sealed: { type: 'text', nullable: true },        // webhook steps: signing secret, sealed by core's vault
      last_run_at: { type: 'timestamp', nullable: true },
      last_fired: { type: 'text', nullable: true },          // schedule triggers: the slot that last fired (yyyy-mm-dd hh:mm)
      created_at: 'timestamp',
      updated_at: 'timestamp'
    }, index: [['enabled']] },
    runs: { key: 'id', columns: {
      id: 'uuid',
      workflow_id: 'uuid',
      trigger_type: 'text',
      event_id: 'text',                                      // one run per workflow per event (or per schedule slot / due invoice)
      subject: { type: 'text', nullable: true },             // customer / lead / ticket the run is about (cooldown key)
      status: 'text',                                        // queued | running | waiting | ok | skipped | failed | dry
      depth: 'int',
      next_step: 'int',
      resume_at: { type: 'timestamp', nullable: true },
      context: 'json',
      log: 'json',
      created_at: 'timestamp',
      finished_at: { type: 'timestamp', nullable: true }
    }, unique: [['workflow_id', 'event_id']], index: [['status', 'resume_at'], ['workflow_id', 'created_at']] },
    // what workflow steps changed or messaged: an event about it soon after is one level deeper (loop guard)
    effects: { key: 'id', columns: {
      id: 'uuid',
      entity_id: 'text',
      depth: 'int',
      created_at: 'timestamp'
    }, index: [['entity_id', 'created_at']] }
  } }
]);
