import { defineSchema } from '@crm/app-sdk';

/**
 * The Customers app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one workspace.
 * Columns and number scales are those of core's former tables (customers, customer_groups, customer_contacts,
 * customer_addresses, customer_notes, consents, vendors), so step 4 can copy rows as they are.
 * - `code` is unique for good (a deleted customer keeps its code, as in core). Codes come from `sequences` (CUS-00001).
 * - A WhatsApp number belongs to one live customer at most (checked by the app; a deleted customer gives it up).
 *   Indexed: every incoming WhatsApp message looks the sender up by number.
 * - `price_list_id` (customer and group) names a price list of the Products app; core checks it exists before saving.
 * - `assigned_user_id` is a person's id on the platform (core): the role scope (own customers only) uses it.
 * - Contacts, addresses, notes, consents and vendors have no screens yet: their tables are here so the move from core
 *   (step 4) keeps everything.
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
export const schema = defineSchema('cus_', [
  { version: 1, tables: {
    customers: { key: 'id', columns: {
      id: 'uuid',
      code: 'text',
      business_name: 'text',
      group_id: n('uuid'),
      price_list_id: n('uuid'),
      assigned_user_id: n('uuid'),
      whatsapp_number: n('text'),
      email: n('text'),
      gstin: n('text'),
      tax_details: n('json'),
      credit_limit: { type: 'decimal', scale: 2, nullable: true },
      credit_policy: n('text'),                               // block | approval | flag
      payment_terms_days: n('int'),
      opening_balance: { type: 'decimal', scale: 2 },
      is_sample: 'bool',
      status: 'text',
      custom_fields: n('json'),
      created_at: 'timestamp',
      updated_at: 'timestamp',
      deleted_at: n('timestamp')
    }, unique: [['code']], index: [['whatsapp_number'], ['assigned_user_id'], ['deleted_at']] },
    groups: { key: 'id', columns: {
      id: 'uuid',
      name: 'text',
      name_key: 'text',                                        // lower case: one group per name
      price_list_id: n('uuid')
    }, unique: [['name_key']] },
    contacts: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', name: 'text', phone: n('text'), email: n('text'), designation: n('text'), is_primary: 'bool'
    }, index: [['customer_id']] },
    addresses: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', type: 'text', line1: n('text'), line2: n('text'), city: n('text'), state: n('text'),
      state_code: n('text'), pincode: n('text'), country: 'text', is_default: 'bool'
    }, index: [['customer_id']] },
    notes: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', type: 'text', body: n('text'), due_at: n('timestamp'), done_at: n('timestamp'),
      assigned_user_id: n('uuid'), created_by: n('uuid'), created_at: 'timestamp'
    }, index: [['customer_id']] },
    consents: { key: 'id', columns: {
      id: 'uuid', customer_id: 'uuid', channel: 'text', status: 'text', source: n('text'), recorded_at: 'timestamp'
    }, index: [['customer_id']] },
    vendors: { key: 'id', columns: {
      id: 'uuid', code: 'text', name: 'text', email: n('text'), phone: n('text'), gstin: n('text'), address: n('json'),
      payment_terms_days: n('int'), notes: n('text'), deleted_at: n('timestamp'), created_at: 'timestamp'
    }, unique: [['code']] },
    // number series (customer codes), taken under a lock
    sequences: { key: 'code', columns: { code: 'text', prefix: 'text', next_value: 'int', padding: 'int' } },
    // who changed what; never secrets
    audit: { key: 'id', columns: {
      id: 'uuid',
      action: 'text',
      entity_id: n('text'),
      actor: n('text'),
      detail: n('json'),
      created_at: 'timestamp'
    }, index: [['created_at']] }
  } }
]);
