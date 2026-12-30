import { defineSchema, type ColType, type ColumnDef } from '@crm/app-sdk';

/**
 * The Inventory app's data, for every engine (R8): Postgres, MySQL or a Google Sheet. One store = one workspace.
 * Version 1 has the tables and columns of the former SQL migration 001_init, so stores made before R8 carry on as they
 * are. Money has 2 decimals, quantities 3, tax rates 3. Customers and products live in core (referenced by id, snapshotted
 * where a document needs them). Rules that SQL used to enforce (CHECKs, "one live invoice per order", guarded stock
 * updates) are kept by the app inside its transactions (row locks on SQL, the single writer on a Sheet).
 */
const money: ColumnDef = { type: 'decimal', scale: 2 };
const qty: ColumnDef = { type: 'decimal', scale: 3 };
/** a column that may be empty */
const n = (type: ColType): ColumnDef => ({ type, nullable: true });

export const schema = defineSchema('inv_', [
  { version: 1, tables: {
    settings: { key: 'key', columns: { key: 'text', value: 'text' } },
    sequences: { key: 'code', columns: { code: 'text', prefix: 'text', next_value: 'int', padding: 'int' } },

    // stock: levels are a projection, movements the audit trail
    stock_levels: { key: 'product_id', columns: { product_id: 'uuid', on_hand: qty, reserved: qty, updated_at: 'timestamp' } },
    stock_movements: { key: 'id', columns: {
      id: 'uuid', product_id: 'uuid', movement_type: 'text', qty, ref_type: 'text', ref_id: n('uuid'),
      reason: n('text'), created_by: n('text'), created_at: 'timestamp'
    }, index: [['product_id', 'created_at'], ['ref_type', 'ref_id']] },

    orders: { key: 'id', columns: {
      id: 'uuid', order_no: 'text', customer_id: 'uuid', customer_name: 'text', source: 'text', external_ref: n('text'),
      created_by: n('text'), salesperson_id: n('text'), status: 'text', approval_status: 'text',
      payment_status: 'text', fulfilment_status: 'text', subtotal: money, discount_total: money, tax_total: money, shipping_charge: money,
      total: money, payment_terms_days: n('int'), credit_check: 'json', notes: n('text'), cancel_reason: n('text'),
      created_at: 'timestamp', updated_at: 'timestamp'
    }, unique: [['order_no'], ['source', 'external_ref']], index: [['customer_id', 'created_at']] },
    order_lines: { key: 'id', columns: {
      id: 'uuid', order_id: 'uuid', line_no: 'int', product_id: 'uuid', sku_snapshot: 'text', name_snapshot: 'text', hsn_sac: n('text'),
      qty, uom: 'text', list_price: money, unit_price: money, discount_amt: money, tax_rate: { type: 'decimal', scale: 3 }, tax_amt: money,
      line_total: money, price_source: 'text', price_rule_id: n('uuid'), calc_details: n('json'), track_stock: 'bool', shipped_qty: qty
    }, unique: [['order_id', 'line_no']] },
    order_status_history: { key: 'id', columns: {
      id: 'uuid', order_id: 'uuid', from_status: n('text'), to_status: 'text', changed_by: n('text'),
      reason: n('text'), created_at: 'timestamp'
    }, index: [['order_id', 'created_at']] },

    invoices: { key: 'id', columns: {
      id: 'uuid', invoice_no: 'text', order_id: n('uuid'), customer_id: 'uuid', type: 'text', status: 'text',
      issue_date: 'date', due_date: n('date'), place_of_supply: 'text', taxable_value: money, cgst: money, sgst: money, igst: money,
      shipping_charge: money, total: money, amount_paid: money, seller_snapshot: 'json', buyer_snapshot: 'json', created_at: 'timestamp'
    }, unique: [['invoice_no']], index: [['customer_id', 'issue_date'], ['order_id']] },
    invoice_lines: { key: 'id', columns: {
      id: 'uuid', invoice_id: 'uuid', line_no: 'int', order_line_id: n('uuid'), description: 'text', hsn_sac: n('text'),
      qty, unit_price: money, discount_amt: money, taxable_value: money, tax_rate: { type: 'decimal', scale: 3 }, cgst: money, sgst: money, igst: money,
      line_total: money
    }, unique: [['invoice_id', 'line_no']] },

    payments: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', invoice_id: n('uuid'), method: 'text', amount: money, currency: 'text', status: 'text',
      provider: n('text'), provider_ref: n('text'), recorded_by: n('text'), paid_at: 'timestamp', created_at: 'timestamp'
    }, unique: [['provider', 'provider_ref']], index: [['customer_id', 'paid_at']] },
    payment_allocations: { key: 'id', columns: { id: 'uuid', payment_id: 'uuid', invoice_id: 'uuid', amount: money, created_at: 'timestamp' },
      unique: [['payment_id', 'invoice_id']], index: [['invoice_id']] },

    // customer ledger (what each customer owes): invoices debit, payments credit
    ledger_entries: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', entry_type: 'text', debit: money, credit: money, ref_type: 'text', ref_id: 'uuid', entry_date: 'date',
      narration: n('text'), created_at: 'timestamp'
    }, unique: [['ref_type', 'ref_id', 'entry_type']], index: [['customer_id', 'entry_date']] }
  } },
  // N16 P1 (e-invoice, free portal route): structured addresses, goods/service + UQC + cess per product, round-off and cess
  // on invoices, credit notes (type 'credit_note', credit_of = the invoice), the signed IRN result and e-way bill Part B
  { version: 2, addColumns: {
    invoices: {
      cess: money, round_off: money, credited: money, credit_of: 'uuid', note_reason: 'text', supply_type: 'text', ship_snapshot: 'json',
      irn: 'text', ack_no: 'text', ack_date: 'text', signed_qr: 'text', irn_status: 'text', irn_imported_at: 'timestamp',
      irn_cancelled_at: 'timestamp', irn_cancel_reason: 'text', irn_cancel_remark: 'text',
      vehicle_no: 'text', vehicle_type: 'text', transporter_id: 'text', transporter_name: 'text', trans_mode: 'text', trans_doc_no: 'text',
      trans_doc_date: 'date', distance_km: 'int', ewb_no: 'text', ewb_date: 'text', ewb_valid_till: 'text'
    },
    invoice_lines: { uom: 'text', uqc: 'text', is_service: 'bool', cess_rate: { type: 'decimal', scale: 3 }, cess_amt: money, product_id: 'uuid', credit_of_line: 'int' }
  }, tables: {
    // a customer's billing and shipping address for invoices (key "<customer id>:billing" / ":shipping")
    customer_addresses: { key: 'id', columns: {
      id: 'text', customer_id: 'uuid', type: 'text', legal_name: n('text'), line1: n('text'), line2: n('text'), city: n('text'), pincode: n('text'),
      state_code: n('text'), updated_at: 'timestamp'
    }, index: [['customer_id']] },
    // what GST reporting needs per product (core's product has no such fields): goods or service, UQC, cess
    product_gst: { key: 'product_id', columns: { product_id: 'uuid', is_service: n('bool'), uqc: n('text'), cess_rate: { type: 'decimal', scale: 3, nullable: true }, updated_at: 'timestamp' } }
  } },
  // N17 P1 (export for Tally): what was sent to Tally, when, by whom (the settings live in settings, key 'tally')
  { version: 3, tables: {
    tally_exports: { key: 'id', columns: {
      id: 'uuid', mode: 'text', from_date: n('date'), to_date: n('date'), created_after: n('timestamp'), created_upto: 'timestamp',
      created_by: n('text'), created_at: 'timestamp', counts: 'json', warnings: n('json')
    }, index: [['created_at']] }
  } }
]);
