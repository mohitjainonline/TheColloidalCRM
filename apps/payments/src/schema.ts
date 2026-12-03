import { defineSchema } from '@crm/app-sdk';

/**
 * The Online payments app's data, for every engine (R5): Postgres, MySQL or a Google Sheet. One store = one workspace.
 * Version 1 has the columns of the former SQL migration 001_init, so stores made before R5 carry on as they are.
 * A payment request = one payment link at the workspace's own Razorpay account for one invoice (Inventory app).
 */
export const schema = defineSchema('pay_', [
  { version: 1, tables: {
    requests: { key: 'id', columns: {
      id: 'uuid',
      invoice_id: 'uuid',
      invoice_no: 'text',
      customer_id: 'uuid',
      connection_id: 'uuid',
      amount: { type: 'decimal', scale: 2 },
      currency: 'text',
      status: 'text',                                    // creating | created | partially_paid | paid | expired | cancelled | failed
      provider_link_id: { type: 'text', nullable: true },
      short_url: { type: 'text', nullable: true },
      error: { type: 'text', nullable: true },
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp',
      updated_at: 'timestamp'
    }, unique: [['connection_id', 'provider_link_id']], index: [['invoice_id', 'created_at']] },
    // verified webhook events, one row per provider event (the second delivery of the same event changes nothing).
    // Razorpay event ids are unique across Razorpay, so the event id is the key (stores from before R5 key on
    // connection + event id, which means the same).
    gateway_events: { key: 'event_id', columns: {
      connection_id: 'uuid',
      event_id: 'text',
      event_type: 'text',
      result: 'text',
      received_at: 'timestamp'
    } }
  } }
]);
