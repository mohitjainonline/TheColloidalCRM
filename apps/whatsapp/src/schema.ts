import { defineSchema } from '@crm/app-sdk';

/**
 * The WhatsApp app's data, for every engine (R7): Postgres, MySQL or a Google Sheet. One store = one workspace.
 * Version 1 has the columns of the former SQL migration 001_init, so stores made before R7 carry on as they are.
 * Customers and products are core's (referenced by id, the name snapshotted for the inbox); orders are the Inventory app's.
 */
export const schema = defineSchema('wa_', [
  { version: 1, tables: {
    conversations: { key: 'id', columns: {
      id: 'uuid',
      wa_account_id: 'uuid',                                   // the business number (core's registry of numbers)
      contact_address: 'text',                                 // the customer's number, +E.164
      customer_id: { type: 'uuid', nullable: true },           // null: not a known customer
      customer_name: { type: 'text', nullable: true },
      state: 'json',                                           // the bot's cart
      window_expires_at: { type: 'timestamp', nullable: true },// Meta's 24-hour service window
      last_message_at: { type: 'timestamp', nullable: true },
      created_at: 'timestamp'
    }, unique: [['wa_account_id', 'contact_address']], index: [['last_message_at']] },
    messages: { key: 'id', columns: {
      id: 'uuid',
      conversation_id: 'uuid',
      direction: 'text',                                       // in | out
      type: 'text',
      body: { type: 'text', nullable: true },
      status: 'text',                                          // queued | sent | delivered | read | failed
      provider_message_id: { type: 'text', nullable: true },
      error: { type: 'text', nullable: true },
      attempts: 'int',
      force_send: 'bool',                                      // policy replies (STOP confirmation, unknown number) go even to opted-out numbers
      sent_by: { type: 'text', nullable: true },
      created_at: 'timestamp'
    }, unique: [['direction', 'provider_message_id']], index: [['conversation_id', 'created_at']] },
    // each inbound WhatsApp message id is processed once (Meta re-delivers)
    processed: { key: 'message_id', columns: { message_id: 'text', received_at: 'timestamp' } },
    // opt-in / opt-out per customer (append-only; the latest row counts)
    consents: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', status: 'text', source: 'text', recorded_at: 'timestamp'
    }, index: [['customer_id', 'recorded_at']] }
  } },
  // what is waiting to be sent (stores from before R7 had a partial index for this; both are fine together)
  { version: 2, addIndex: { messages: [['status', 'created_at']] } },
  // the WhatsApp catalog (2026-12-10): its id, and what was last sent for each product (so unchanged products are not resent)
  { version: 3, tables: {
    catalog_settings: { key: 'id', columns: {
      id: 'text', catalog_id: { type: 'text', nullable: true }, wa_account_id: { type: 'text', nullable: true }, updated_at: 'timestamp'
    } },
    catalog_items: { key: 'product_id', columns: {
      product_id: 'text', status: 'text',                 // synced | skipped | removed | error | pending
      synced_hash: { type: 'text', nullable: true }, error: { type: 'text', nullable: true }, synced_at: 'timestamp'
    } }
  } },
  // message templates (P40, 2026-12-12): the subscriber's templates as Meta last reported them, what One fills in for each
  // variable, and template messages in the chat (what was sent: name, language, the filled-in values)
  { version: 4, tables: {
    templates: { key: 'id', columns: {
      id: 'text',                                          // Meta's template id
      waba_id: 'text', name: 'text', language: 'text', category: 'text', status: 'text',
      quality: { type: 'text', nullable: true },           // GREEN | YELLOW | RED | UNKNOWN
      reason: { type: 'text', nullable: true },            // rejected_reason (REJECTED), or why paused / disabled
      detail: { type: 'text', nullable: true },            // Meta's recommendation (INVALID_FORMAT) or pause title
      components: 'json',
      updated_at: 'timestamp', synced_at: 'timestamp'
    }, index: [['waba_id', 'name']] },
    template_fields: { key: 'id', columns: {
      id: 'text',                                          // waba:name:language
      fields: 'json',                                      // { "body.1": "customer.name", … }
      updated_at: 'timestamp'
    } }
  },
  addColumns: { messages: { template: { type: 'json', nullable: true } } } },
  // a lead's chat (Leads app, 2026-12-17): which lead a number's chat belongs to ("Lead: …" in the inbox), and STOP / START
  // from a number that is not a customer (customers keep theirs in `consents` too)
  { version: 5, tables: {
    number_consents: { key: 'contact_address', columns: { contact_address: 'text', status: 'text', recorded_at: 'timestamp' } }
  },
  addColumns: { conversations: { lead_id: { type: 'uuid', nullable: true }, lead_name: { type: 'text', nullable: true } } } }
]);
