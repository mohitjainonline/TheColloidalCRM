import { defineSchema } from '@crm/app-sdk';

/**
 * The Field sales app's data, for every engine. One store = one business.
 * - A shop is a customer of the business (Customers app id + name kept for lists); `shops` keeps only its place (from the
 *   first check-in or set by a manager) and who added it from the field.
 * - `user_id` / `salesman_id` are people of the business on the platform (core); "Kya dikhe" → Field sales (own / team /
 *   chain / all) is applied with the visibility core signs into every call (N1b).
 * - Days are the business's local day as text (YYYY-MM-DD, the workspace's time zone); months YYYY-MM.
 * - A visit's order and payment live in the Inventory app; here only their ids, numbers and amounts for the reports.
 */
const n = (type: 'text' | 'uuid' | 'int' | 'timestamp' | 'json' | 'bool') => ({ type, nullable: true }) as const;
const geo = { type: 'decimal', scale: 6, nullable: true } as const;
const money = { type: 'decimal', scale: 2, nullable: true } as const;
export const schema = defineSchema('fs_', [
  { version: 1, tables: {
    beats: { key: 'id', columns: {
      id: 'uuid', name: 'text',
      weekday: n('int'),                                  // 0 = Sunday … 6 = Saturday; null = any day
      salesman_id: n('uuid'), notes: n('text'), active: 'bool',
      created_by: n('uuid'), created_at: 'timestamp', updated_at: 'timestamp', deleted_at: n('timestamp')
    }, index: [['salesman_id'], ['deleted_at']] },
    beat_shops: { key: 'id', columns: { id: 'uuid', beat_id: 'uuid', customer_id: 'uuid', customer_name: 'text', position: 'int' }, unique: [['beat_id', 'customer_id']], index: [['beat_id']] },
    shops: { key: 'customer_id', columns: {
      customer_id: 'uuid', customer_name: 'text', lat: geo, lng: geo, accuracy_m: n('int'), located_by: n('uuid'), located_at: n('timestamp'),
      added_by: n('uuid'), added_at: n('timestamp')       // a new shop the salesman added from the field (counts for "new shops")
    } },
    attendance: { key: 'id', columns: {
      id: 'uuid', user_id: 'uuid', day: 'text',
      start_at: 'timestamp', start_lat: geo, start_lng: geo, start_acc: n('int'),
      end_at: n('timestamp'), end_lat: geo, end_lng: geo, end_acc: n('int')
    }, unique: [['user_id', 'day']], index: [['day']] },
    visits: { key: 'id', columns: {
      id: 'uuid', user_id: 'uuid', day: 'text', beat_id: n('uuid'), planned: 'bool',
      customer_id: 'uuid', customer_name: 'text',
      status: 'text',                                     // open | done
      in_at: 'timestamp', in_lat: geo, in_lng: geo, in_acc: n('int'),
      distance_m: n('int'), far: 'bool',                  // from the shop's saved place; far = more than the limit
      out_at: n('timestamp'), out_lat: geo, out_lng: geo, out_acc: n('int'),
      outcome: n('text'),                                 // order | no_order | payment | note
      reason: n('text'), note: n('text'),
      order_id: n('uuid'), order_no: n('text'), order_total: money,
      payment_amount: money, payment_method: n('text'), payment_ref: n('text'), payment_id: n('uuid'),
      photo_drive_id: n('text'),                          // later: a photo in the business's own Google Drive (not offered to apps yet)
      created_at: 'timestamp', updated_at: 'timestamp'
    }, index: [['user_id', 'day'], ['day'], ['customer_id'], ['status']] },
    targets: { key: 'id', columns: { id: 'uuid', user_id: 'uuid', month: 'text', orders_value: money, visits: n('int'), new_shops: n('int'), set_by: n('uuid'), updated_at: 'timestamp' },
      unique: [['user_id', 'month']], index: [['month']] },
    settings: { key: 'key', columns: { key: 'text', value: 'json' } },
    audit: { key: 'id', columns: { id: 'uuid', action: 'text', entity_id: n('text'), actor: n('text'), detail: n('json'), created_at: 'timestamp' }, index: [['created_at']] }
  } }
]);
