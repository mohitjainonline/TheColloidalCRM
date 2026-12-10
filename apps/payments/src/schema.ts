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
  } },
  // Free UPI collection (2026-12-10): the merchant's own UPI ID, one payment request per invoice amount, and the history of
  // every status change. Money goes straight to the merchant's UPI ID; a request is paid only when the merchant approves
  // the UTR (or, later, an authorised provider confirms it). One store = one workspace, so tenant_id is for exports/checks.
  { version: 2, tables: {
    merchant_settings: { key: 'id', columns: {
      id: 'text',                                        // always 'default': one configuration per workspace
      tenant_id: 'text',
      merchant_name: 'text',                             // shown in the customer's UPI app (pn)
      upi_id: 'text',                                    // VPA, e.g. shop@okicici (not a secret: it is on every QR)
      business_name: 'text',
      qr_code_path: { type: 'text', nullable: true },    // optional uploaded QR (not used in v1: the generated QR carries amount and reference)
      instructions: { type: 'text', nullable: true },
      link_days: 'int',                                  // a request stays payable this many days
      is_active: 'bool',
      created_at: 'timestamp',
      updated_at: 'timestamp'
    } },
    transactions: { key: 'id', columns: {
      id: 'uuid',
      tenant_id: 'text',
      invoice_id: 'uuid',
      invoice_no: 'text',
      customer_id: 'uuid',
      customer_name: 'text',
      reference: 'text',                                 // PAY-XXXXXXXX: in the UPI note and the merchant's statement
      amount: { type: 'decimal', scale: 2 },
      currency: 'text',
      method: 'text',                                    // upi_direct (later: an authorised provider's name)
      upi_txn_id: { type: 'text', nullable: true },      // UTR given by the customer or the merchant
      status: 'text',                                    // pending | utr_submitted | approving (a moment) | paid | rejected | expired | failed
      payment_id: { type: 'text', nullable: true },      // the Inventory payment once approved
      initiated_at: 'timestamp',
      utr_submitted_at: { type: 'timestamp', nullable: true },
      verified_at: { type: 'timestamp', nullable: true },
      verified_by: { type: 'text', nullable: true },
      expires_at: 'timestamp',
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp',
      updated_at: 'timestamp'
    }, unique: [['reference']], index: [['invoice_id', 'created_at'], ['status', 'created_at'], ['upi_txn_id']] },
    verification_logs: { key: 'id', columns: {
      id: 'uuid',
      transaction_id: 'uuid',
      action: 'text',                                    // created | utr_submitted | approved | rejected | expired | replaced
      previous_status: { type: 'text', nullable: true },
      new_status: 'text',
      remarks: { type: 'text', nullable: true },
      action_by: 'text',                                 // a user id, or 'customer' / 'system' / a provider
      created_at: 'timestamp'
    }, index: [['transaction_id', 'created_at']] }
  } },
  // several UPI IDs per workspace (e.g. two bank accounts or two shops): one is the default, each request names the one it
  // pays into, and keeps a copy of that UPI ID and name, so a link already sent never changes when an ID is edited or removed
  { version: 3, tables: {
    upi_accounts: { key: 'id', columns: {
      id: 'uuid',
      label: 'text',                                     // e.g. "HDFC current", "Shop 2"
      merchant_name: 'text',                             // shown in the customer's UPI app (pn)
      upi_id: 'text',
      is_default: 'bool',
      is_active: 'bool',                                 // removed IDs stay (old requests point at them), inactive
      created_at: 'timestamp',
      updated_at: 'timestamp'
    }, index: [['is_active', 'created_at']] }
  },
  addColumns: { transactions: {
    upi_account_id: { type: 'uuid', nullable: true },
    payee_upi_id: { type: 'text', nullable: true },
    payee_name: { type: 'text', nullable: true }
  } } }
]);
