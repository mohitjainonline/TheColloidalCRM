import { defineSchema } from '@crm/app-sdk';

/**
 * The Helpdesk app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one business.
 * - A ticket belongs to a customer of the business (Customers app id + name kept for the list) and may point at one of
 *   their orders / invoices (Inventory app ids + numbers kept).
 * - `assigned_user_id` / `team_id` are a person / team of the business on the platform (core); "Kya dikhe" → Helpdesk
 *   (own / team / chain / all) is applied with the visibility core signs into every call (N1b).
 * - SLA: `first_reply_due` / `solve_due` come from the ticket's category when it is opened; the worker's tick marks a
 *   late ticket (`sla_breached`) and tells the person above the owner once (`escalated_at`).
 * - `feedback`: one row per rating asked on WhatsApp (after a solved ticket, after a delivered order, NPS); the answer
 *   ("1"–"5", 👍 / 👎, "0"–"10" for NPS) comes back as the customer's next message.
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
export const schema = defineSchema('hd_', [
  { version: 1, tables: {
    tickets: { key: 'id', columns: {
      id: 'uuid',
      number: 'text',                                    // TK-00001
      title: 'text',
      description: n('text'),
      customer_id: n('uuid'),
      customer_name: n('text'),
      phone: n('text'),                                  // E.164, for WhatsApp replies and feedback
      email: n('text'),
      order_id: n('uuid'),
      order_no: n('text'),
      invoice_id: n('uuid'),
      invoice_no: n('text'),
      category: 'text',                                  // a categories.key
      priority: 'text',                                  // low | normal | high | urgent
      status: 'text',                                    // new | open | waiting | resolved | closed
      source: 'text',                                    // manual | whatsapp | email | form | feedback
      source_ref: n('text'),                             // the WhatsApp message / mail id it came from (one ticket per message)
      assigned_user_id: n('uuid'),
      team_id: n('uuid'),
      tags: n('json'),
      custom: n('json'),
      first_reply_due: n('timestamp'),
      solve_due: n('timestamp'),
      first_replied_at: n('timestamp'),
      resolved_at: n('timestamp'),
      closed_at: n('timestamp'),
      sla_breached: 'bool',
      escalated_at: n('timestamp'),
      reopened: 'int',
      last_activity_at: 'timestamp',
      created_by: n('text'),
      created_at: 'timestamp',
      updated_at: 'timestamp',
      deleted_at: n('timestamp')
    }, unique: [['number']], index: [['customer_id'], ['phone'], ['assigned_user_id'], ['status'], ['source_ref'], ['deleted_at']] },
    // what happened on a ticket: notes (internal), replies (WhatsApp / email / call), customer messages, status moves…
    activities: { key: 'id', columns: {
      id: 'uuid', ticket_id: 'uuid',
      kind: 'text',                                      // note | whatsapp | email | call | customer | status | assigned | created | escalated | feedback | category | priority
      body: n('text'), detail: n('json'), by_user: n('uuid'), at: 'timestamp'
    }, index: [['ticket_id']] },
    // the business's own categories, each with its SLA and the team that handles it
    categories: { key: 'key', columns: {
      key: 'text', label: 'text', position: 'int', first_reply_hours: 'int', solve_hours: 'int', team_id: n('uuid'), deleted_at: n('timestamp')
    } },
    // the business's own fields (dynamic form, like Leads)
    fields: { key: 'key', columns: {
      key: 'text', label: 'text', type: 'text', options: n('json'), required: 'bool', position: 'int', in_list: 'bool', deleted_at: n('timestamp')
    } },
    // assignment rules, in order: the first that matches gives the team / people and the method
    rules: { key: 'id', columns: {
      id: 'uuid', name: 'text', position: 'int', enabled: 'bool', conditions: 'json', team_id: n('uuid'), user_ids: n('json'), method: 'text', last_user_id: n('uuid')
    } },
    // the public web form (the business's own; plain HTML served by core)
    forms: { key: 'id', columns: {
      id: 'uuid', name: 'text', title: n('text'), intro: n('text'), thank_you: n('text'), category: n('text'), field_keys: 'json', public: 'bool', created_at: 'timestamp', updated_at: 'timestamp'
    } },
    feedback: { key: 'id', columns: {
      id: 'uuid',
      kind: 'text',                                      // ticket | order | nps
      ticket_id: n('uuid'), order_id: n('uuid'), order_no: n('text'),
      customer_id: n('uuid'), customer_name: n('text'), phone: 'text',
      status: 'text',                                    // asked | answered | failed | expired
      rating: n('int'),                                  // 1–5 (👍 = 5, 👎 = 1); NPS 0–10
      comment: n('text'),
      error: n('text'),
      followup_ticket_id: n('uuid'),                     // a bad rating opened this ticket
      asked_at: 'timestamp', answered_at: n('timestamp')
    }, index: [['phone', 'status'], ['ticket_id'], ['order_id'], ['customer_id']] },
    settings: { key: 'key', columns: { key: 'text', value: 'json' } },
    sequences: { key: 'code', columns: { code: 'text', prefix: 'text', next_value: 'int', padding: 'int' } },
    hits: { key: 'id', columns: { id: 'text', count: 'int', at: 'timestamp' } },
    audit: { key: 'id', columns: { id: 'uuid', action: 'text', entity_id: n('text'), actor: n('text'), detail: n('json'), created_at: 'timestamp' }, index: [['created_at']] }
  } }
]);
