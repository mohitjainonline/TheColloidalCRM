import { defineSchema } from '@crm/app-sdk';

/**
 * The Leads app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one business.
 * - `leads.phone` is E.164 (+91…), `leads.email` lower case: a new lead with the same phone or email (not yet won or
 *   lost long ago) is the SAME lead "coming again" (an activity), not a second one.
 * - `custom` holds the business's own fields (dynamic form, `fields` table) as JSON: works the same on every engine.
 * - `assigned_user_id` / `team_id` are a person / team of the business on the platform (core); "Kya dikhe" → Leads
 *   (own / team / chain / all) is applied with the person's visibility that core signs into every call (N1b).
 * - `sources` are the connectors of the Lead Sources page; secrets (webhook signing secret, IndiaMART key, …) are
 *   sealed by core's vault (`*_sealed`), the webhook token is kept only as a hash.
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
export const schema = defineSchema('ld_', [
  { version: 1, tables: {
    leads: { key: 'id', columns: {
      id: 'uuid',
      number: 'text',                                    // LD-00001
      name: 'text',
      phone: n('text'),
      email: n('text'),
      company: n('text'),
      city: n('text'),
      message: n('text'),
      source: 'text',                                    // manual | webhook | csv | form | whatsapp | email | indiamart | facebook
      source_id: n('uuid'),                              // the connector it came through
      source_ref: n('text'),                             // the provider's own id (IndiaMART query id, Meta leadgen id, …)
      product_id: n('uuid'),                             // a Products app product the lead asked about
      product_name: n('text'),
      stage: 'text',                                     // a stages.key
      lost_reason: n('text'),
      assigned_user_id: n('uuid'),
      team_id: n('uuid'),
      value: { type: 'decimal', scale: 2, nullable: true },
      next_followup_at: n('timestamp'),
      followup_escalated_at: n('timestamp'),
      last_activity_at: 'timestamp',
      tags: n('json'),
      custom: n('json'),
      score: n('text'),                                  // hot | warm | cold (the AI or a person)
      score_reason: n('text'),
      customer_id: n('uuid'),                            // after "Won → customer"
      won_at: n('timestamp'),
      created_by: n('text'),
      created_at: 'timestamp',
      updated_at: 'timestamp',
      deleted_at: n('timestamp')
    }, unique: [['number']], index: [['phone'], ['email'], ['assigned_user_id'], ['stage'], ['source_ref'], ['next_followup_at'], ['deleted_at']] },
    // what happened on a lead: notes, calls, messages, stage moves, "came again", assignment…
    activities: { key: 'id', columns: {
      id: 'uuid',
      lead_id: 'uuid',
      kind: 'text',                                      // note | call | whatsapp | email | meeting | stage | assigned | again | created | won | lost | followup
      body: n('text'),
      detail: n('json'),
      by_user: n('uuid'),
      at: 'timestamp'
    }, index: [['lead_id']] },
    // the pipeline: the business's own stages (kind open / won / lost)
    stages: { key: 'key', columns: { key: 'text', label: 'text', position: 'int', kind: 'text', color: n('text') } },
    // the business's own fields (dynamic form)
    fields: { key: 'key', columns: {
      key: 'text', label: 'text', type: 'text', options: n('json'), required: 'bool', position: 'int', in_list: 'bool', deleted_at: n('timestamp')
    } },
    // public / internal forms made of the fields above
    forms: { key: 'id', columns: {
      id: 'uuid', name: 'text', title: n('text'), intro: n('text'), thank_you: n('text'), field_keys: 'json',
      public: 'bool', product_id: n('uuid'), created_at: 'timestamp', updated_at: 'timestamp'
    } },
    // Lead Sources: one row per connector the business added
    sources: { key: 'id', columns: {
      id: 'uuid',
      kind: 'text',                                      // webhook | csv | email | whatsapp | indiamart | facebook | form | <card kinds>
      name: 'text',
      enabled: 'bool',
      token_hash: n('text'),                             // webhook: sha256 of the secret token in the URL
      secret_sealed: n('text'),                          // webhook HMAC secret / IndiaMART key, sealed by core's vault
      config: n('json'),                                 // mapping, defaults (team, product, stage, person), provider ids
      cursor: n('text'),                                 // IndiaMART: the end of the last window read
      last_run_at: n('timestamp'),
      last_lead_at: n('timestamp'),
      last_error: n('text'),
      leads_count: 'int',
      created_at: 'timestamp'
    } },
    // assignment rules, in order: the first that matches gives the team / people and the method
    rules: { key: 'id', columns: {
      id: 'uuid', name: 'text', position: 'int', enabled: 'bool', conditions: 'json', team_id: n('uuid'), user_ids: n('json'),
      method: 'text', last_user_id: n('uuid')
    } },
    settings: { key: 'key', columns: { key: 'text', value: 'json' } },
    // number series (lead numbers), taken under a lock
    sequences: { key: 'code', columns: { code: 'text', prefix: 'text', next_value: 'int', padding: 'int' } },
    // rate limits of public endpoints (per source / form and minute)
    hits: { key: 'id', columns: { id: 'text', count: 'int', at: 'timestamp' } },
    audit: { key: 'id', columns: { id: 'uuid', action: 'text', entity_id: n('text'), actor: n('text'), detail: n('json'), created_at: 'timestamp' }, index: [['created_at']] }
  } },
  // Lead Sources aage (2026-12-16): a provider's test request (Google Ads "Send test data") is answered, not saved;
  // lead emails that could not be read (no phone / email) wait here for a person ('To check').
  { version: 2,
    addColumns: { sources: { last_test_at: { type: 'timestamp', nullable: true } } },
    tables: {
      mail_review: { key: 'id', columns: {
        id: 'uuid', source_id: 'uuid', message_id: n('text'), from_addr: 'text', from_name: n('text'), subject: 'text', text: 'text',
        provider: n('text'), reason: 'text', status: 'text',            // open | done | dismissed
        lead_id: n('uuid'), created_at: 'timestamp', handled_at: n('timestamp'), handled_by: n('text')
      }, index: [['status', 'created_at']] }
    } },
  // Lead page actions (2026-12-17): click-to-call through the business's own call provider (Exotel): its API key + token
  // sealed by core's vault on the call source; one row per call started from One, so the provider's status callback
  // (a secret per call) finds the lead and the person; each person's own phone for click-to-call in `settings`.
  { version: 3,
    addColumns: { sources: { dial_sealed: { type: 'text', nullable: true } } },
    tables: {
      call_sessions: { key: 'id', columns: {
        id: 'uuid', lead_id: 'uuid', user_id: n('text'), source_id: 'uuid', provider: 'text',
        provider_ref: n('text'),                          // the provider's call id (Exotel Call Sid)
        key_hash: 'text',                                 // sha256 of the per-call secret in the status callback URL
        status: 'text', duration_sec: n('int'), recording_url: n('text'), activity_id: n('uuid'),
        created_at: 'timestamp', ended_at: n('timestamp')
      }, index: [['lead_id', 'created_at']] }
    } },
  // Many forms + conditional fields (2026-12-30): a field may be shown only when another field's answer matches
  // (`show_if` {field, op, value}); each form keeps its own defaults (source, person, team, stage) in `config`.
  { version: 4,
    addColumns: {
      fields: { show_if: { type: 'json', nullable: true } },
      forms: { config: { type: 'json', nullable: true } }
    } }
]);
