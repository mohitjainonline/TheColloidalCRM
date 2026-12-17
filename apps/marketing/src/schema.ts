import { defineSchema } from '@crm/app-sdk';

/**
 * The Marketing app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one business.
 * - `segments.rules` are the filter rules (JSON); a campaign keeps its own copy, so changing a segment later never
 *   changes who a sent campaign went to.
 * - `recipients` is the frozen list made when the campaign is submitted (with the scope of the person who submitted
 *   it), one row per customer / lead with its status: queued → sent → delivered → read, or failed / skipped / unsubscribed.
 * - `suppressions`: email addresses that unsubscribed (lower case) — never mailed by a campaign again.
 * - `unsub_token` is a random per-recipient token in the unsubscribe link (only this business's store knows it).
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
export const schema = defineSchema('mk_', [
  { version: 1, tables: {
    segments: { key: 'id', columns: {
      id: 'uuid', name: 'text', source: 'text', rules: 'json', created_by: n('text'), created_at: 'timestamp', updated_at: 'timestamp', deleted_at: n('timestamp')
    }, index: [['deleted_at']] },
    campaigns: { key: 'id', columns: {
      id: 'uuid',
      name: 'text',
      source: 'text',                                    // customers | leads
      segment_id: n('uuid'),
      rules: 'json',                                     // the rules used (a copy)
      channel: 'text',                                   // whatsapp | email
      status: 'text',                                    // draft | pending_approval | scheduled | sending | sent | cancelled | rejected
      template: n('json'),                               // WhatsApp: { id, name, language, category }
      values: n('json'),                                 // WhatsApp: the campaign's own values for template blanks (may use {{customer.name}}, {{offer.code}})
      subject: n('text'),                                // email
      body: n('text'),                                   // email
      variant_b: n('json'),                              // A/B: { subject, body } or { template }
      offer_code: n('text'),
      scheduled_at: n('timestamp'),
      submitted_by: n('text'),
      approved_by: n('text'),
      approved_at: n('timestamp'),
      reject_reason: n('text'),
      sent_at: n('timestamp'),                           // the first message went out
      finished_at: n('timestamp'),
      recipients: 'int',
      attribution_days: 'int',
      created_by: 'text',
      created_at: 'timestamp',
      updated_at: 'timestamp'
    }, index: [['status'], ['created_by']] },
    recipients: { key: 'id', columns: {
      id: 'uuid',
      campaign_id: 'uuid',
      kind: 'text',                                      // customer | lead
      ref_id: 'uuid',                                    // the customer / lead
      name: 'text',
      address: n('text'),                                // +91… or an email (lower case)
      assigned_user_id: n('uuid'),
      variant: 'text',                                   // A | B
      status: 'text',
      reason: n('text'),
      provider_id: n('text'),                            // the WhatsApp message id / the email Message-ID
      stage_at_send: n('text'),                          // leads: the stage when the campaign went out
      queued_at: 'timestamp',
      sent_at: n('timestamp'),
      delivered_at: n('timestamp'),
      read_at: n('timestamp'),
      replied_at: n('timestamp'),
      reply: n('text'),
      unsub_token: n('text'),
      unsub_at: n('timestamp')
    }, unique: [['unsub_token']], index: [['campaign_id', 'status'], ['provider_id']] },
    suppressions: { key: 'address', columns: { address: 'text', reason: 'text', campaign_id: n('uuid'), at: 'timestamp' } },
    settings: { key: 'key', columns: { key: 'text', value: 'json' } },
    audit: { key: 'id', columns: { id: 'uuid', action: 'text', entity_id: n('text'), actor: n('text'), detail: n('json'), at: 'timestamp' }, index: [['entity_id']] }
  } }
]);
