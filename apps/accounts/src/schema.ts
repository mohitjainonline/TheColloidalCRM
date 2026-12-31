import { defineSchema } from '@crm/app-sdk';

/**
 * The Accounts app's books, for every engine. One store = one business's books.
 * - Money is decimal with 2 places in the store and paise (bigint) in the code; never floating point.
 * - Days are text YYYY-MM-DD (the business's day); the financial year runs April–March.
 * - Seeded groups / ledgers have readable ids ('sundry_debtors', 'cash', 'output_cgst'); the subscriber's own ones a uuid.
 * - A posted voucher is never edited: a correction is a reversal voucher (`reversal_of`) plus a new one.
 * - `source_posts` makes posting from Inventory idempotent: one row per source document ('inv:<id>', 'pay:<id>'), with the
 *   document as it was posted (GSTR-1 is built from these).
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
const money = { type: 'decimal', scale: 2 } as const;
const moneyN = { type: 'decimal', scale: 2, nullable: true } as const;
const rate = { type: 'decimal', scale: 3, nullable: true } as const;
export const schema = defineSchema('acc_', [
  { version: 1, tables: {
    groups: { key: 'id', columns: {
      id: 'text', name: 'text', parent_id: n('text'),
      nature: 'text',                 // asset | liability | income | expense
      direct: 'bool',                 // P&L: direct (trading account) or indirect
      seeded: 'bool', position: 'int', created_at: 'timestamp'
    } },
    ledgers: { key: 'id', columns: {
      id: 'text', name: 'text', group_id: 'text',
      party_type: n('text'), party_id: n('text'),      // customer (core / Customers app id) or vendor (acc_vendors id)
      gstin: n('text'), state_code: n('text'),
      opening: moneyN,                                  // + debit, − credit, at the books start date
      opening_bills: n('json'),                         // open debtor / creditor bills at the start: [{ ref, date, amount }]
      seeded: 'bool', active: 'bool', created_at: 'timestamp'
    }, index: [['group_id'], ['party_type', 'party_id']] },
    bank_accounts: { key: 'ledger_id', columns: { ledger_id: 'text', bank_name: n('text'), account_no: n('text'), ifsc: n('text'), updated_at: 'timestamp' } },
    vouchers: { key: 'id', columns: {
      id: 'uuid', type: 'text',                         // sales | credit_note | receipt | purchase | expense | payment | journal | contra | reversal
      number: 'text', date: 'text', narration: n('text'),
      source: n('text'), source_ref: n('text'),         // 'inventory' + 'inv:<id>' / 'pay:<id>'; 'bill' + bill id; null = by hand
      status: 'text',                                   // posted | reversed
      reversal_of: n('uuid'), reversed_by: n('uuid'),
      amount: money,                                    // total of the debits
      note: n('text'),                                  // e.g. "dated 2027-04-01: the period till 2027-03-31 is locked"
      created_by: n('text'), created_at: 'timestamp'
    }, unique: [['number']], index: [['date'], ['source_ref'], ['type', 'date']] },
    entries: { key: 'id', columns: {
      id: 'uuid', voucher_id: 'uuid', line_no: 'int', ledger_id: 'text', date: 'text', dr: money, cr: money,
      bill_ref: n('text')                               // the invoice / bill this line settles or raises (ageing, Tally bill-wise)
    }, index: [['voucher_id'], ['ledger_id', 'date'], ['date']] },
    source_posts: { key: 'source_ref', columns: {
      source_ref: 'text', kind: 'text',                 // invoice | credit_note | payment
      status: 'text',                                   // posted | reversed | skipped
      voucher_id: n('uuid'), reversal_id: n('uuid'), doc_date: 'text', doc_no: n('text'), amount: money,
      doc: 'json', reason: n('text'), updated_at: 'timestamp'
    }, index: [['doc_date'], ['kind', 'doc_date']] },
    event_log: { key: 'event_id', columns: {
      event_id: 'text', type: 'text', source_ref: n('text'),
      status: 'text',                                   // posted | duplicate | skipped | waiting | failed | reversed
      voucher_id: n('uuid'), error: n('text'), attempts: 'int', payload: n('json'), created_at: 'timestamp', updated_at: 'timestamp'
    }, index: [['status'], ['created_at']] },
    vendors: { key: 'id', columns: {
      id: 'uuid', name: 'text', gstin: n('text'), state_code: n('text'), pan: n('text'), phone: n('text'), email: n('text'),
      bank: n('json'), terms_days: n('int'), customer_id: n('text'),   // optional link to a customer when the vendor is the same party
      ledger_id: 'text', created_at: 'timestamp', deleted_at: n('timestamp')
    }, index: [['deleted_at']] },
    bills: { key: 'id', columns: {
      id: 'uuid', kind: 'text',                         // bill (from a vendor, to pay later) | expense (paid at once from cash / bank)
      vendor_id: n('uuid'), vendor_name: n('text'), bill_no: n('text'), bill_key: n('text'), bill_date: 'text', due_date: n('text'),
      supplier_state: n('text'), reverse_charge: 'bool',
      taxable: money, cgst: money, sgst: money, igst: money, cess: money, itc: money, blocked: money, round_off: money, total: money, paid: money,
      paid_from: n('text'), status: 'text', voucher_id: n('uuid'), reversal_id: n('uuid'),
      photo_drive_id: n('text'),                        // later: the bill's photo in the business's own Drive (no core op for apps yet)
      notes: n('text'), created_by: n('text'), created_at: 'timestamp'
    }, index: [['vendor_id'], ['bill_date'], ['bill_key'], ['status']] },
    bill_lines: { key: 'id', columns: {
      id: 'uuid', bill_id: 'uuid', line_no: 'int', ledger_id: 'text', description: n('text'), hsn: n('text'), rate,
      taxable: money, cgst: money, sgst: money, igst: money, cess: money,
      itc: 'text'                                       // eligible | blocked (section 17(5)) — reverse charge is on the bill
    }, index: [['bill_id']] },
    bill_payments: { key: 'id', columns: {
      id: 'uuid', vendor_id: 'uuid', date: 'text', amount: money, from_ledger_id: 'text', reference: n('text'), allocations: 'json',
      voucher_id: 'uuid', status: 'text', created_by: n('text'), created_at: 'timestamp'
    }, index: [['vendor_id'], ['date']] },
    periods: { key: 'id', columns: { id: 'uuid', action: 'text', locked_until: n('text'), previous: n('text'), reason: n('text'), by_user: n('text'), at: 'timestamp' }, index: [['at']] },
    closing_stock: { key: 'date', columns: { date: 'text', amount: money, note: n('text'), by_user: n('text'), updated_at: 'timestamp' } },
    exports: { key: 'id', columns: { id: 'uuid', kind: 'text', period: n('text'), from_date: n('text'), to_date: n('text'), counts: n('json'), by_user: n('text'), at: 'timestamp' }, index: [['at']] },
    notes: { key: 'id', columns: { id: 'uuid', voucher_id: n('uuid'), body: 'text', by_user: n('text'), at: 'timestamp' }, index: [['voucher_id']] },
    sequences: { key: 'code', columns: { code: 'text', next_value: 'int' } },
    settings: { key: 'key', columns: { key: 'text', value: 'json' } },
    audit: { key: 'id', columns: { id: 'uuid', action: 'text', entity_id: n('text'), actor: n('text'), detail: n('json'), created_at: 'timestamp' }, index: [['created_at']] }
  } }
]);
