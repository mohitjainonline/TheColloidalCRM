import { defineSchema } from '@crm/app-sdk';

/**
 * The Products app's data, for every engine (Postgres, MySQL or a Google Sheet). One store = one workspace.
 * Columns and number scales are those of core's former tables (products, price_lists, price_list_items,
 * customer_product_prices, product_files), so step 4 can copy rows as they are.
 * - `sku_key` = the SKU in lower case: unique for good (a deleted product keeps its SKU, as in core).
 * - Customers stay in core: customer prices and price-list assignments keep the customer (or group) id only.
 * - Photos: the image is in the workspace's Google Drive; here only which file belongs to which product, in which order.
 */
export const schema = defineSchema('prd_', [
  { version: 1, tables: {
    products: { key: 'id', columns: {
      id: 'uuid',
      sku: 'text',
      sku_key: 'text',
      name: 'text',
      description: { type: 'text', nullable: true },
      category: { type: 'text', nullable: true },
      brand: { type: 'text', nullable: true },
      barcode: { type: 'text', nullable: true },
      uom: 'text',
      hsn_sac: { type: 'text', nullable: true },
      tax_rate: { type: 'decimal', scale: 3 },
      mrp: { type: 'decimal', scale: 2, nullable: true },
      base_price: { type: 'decimal', scale: 2 },
      price_includes_tax: 'bool',
      min_order_qty: { type: 'decimal', scale: 3 },
      qty_multiple: { type: 'decimal', scale: 3, nullable: true },
      track_stock: 'bool',
      is_active: 'bool',
      created_at: 'timestamp',
      updated_at: 'timestamp',
      deleted_at: { type: 'timestamp', nullable: true }
    }, unique: [['sku_key']], index: [['deleted_at']] },
    // which photos a product has (the image itself: the workspace's Google Drive, file `drive_id`)
    photos: { key: 'id', columns: {
      id: 'uuid',                                              // the photo's id in signed addresses (/v1/media/<token>)
      product_id: 'uuid',
      drive_id: 'text',
      mime: 'text',
      size_bytes: 'int',
      sha256: 'text',
      sort_order: 'int',
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp'
    }, index: [['product_id']] },
    price_lists: { key: 'id', columns: {
      id: 'uuid',
      name: 'text',
      name_key: 'text',                                        // lower case: one list per name
      type: 'text',                                            // default | group | customer | promotion
      currency: 'text',
      valid_from: { type: 'date', nullable: true },
      valid_to: { type: 'date', nullable: true },
      is_active: 'bool',
      created_at: 'timestamp'
    }, unique: [['name_key']] },
    price_list_items: { key: 'id', columns: {
      id: 'uuid',
      price_list_id: 'uuid',
      product_id: 'uuid',
      min_qty: { type: 'decimal', scale: 3 },
      price: { type: 'decimal', scale: 2, nullable: true },
      discount_pct: { type: 'decimal', scale: 3, nullable: true },
      discount_amt: { type: 'decimal', scale: 2, nullable: true },
      valid_from: { type: 'date', nullable: true },
      valid_to: { type: 'date', nullable: true },
      created_at: 'timestamp'
    }, index: [['product_id'], ['price_list_id']] },
    customer_prices: { key: 'id', columns: {
      id: 'uuid',
      customer_id: 'uuid',
      product_id: 'uuid',
      price: { type: 'decimal', scale: 2 },
      min_qty: { type: 'decimal', scale: 3 },
      valid_from: { type: 'date', nullable: true },
      valid_to: { type: 'date', nullable: true },
      is_excluded: 'bool',
      created_by: { type: 'text', nullable: true },
      created_at: 'timestamp'
    }, index: [['customer_id', 'product_id']] },
    // the price list of a customer or of a customer group (customers and groups are core's): key "customer:<id>" / "group:<id>"
    list_assignments: { key: 'id', columns: {
      id: 'text',
      subject_type: 'text',
      subject_id: 'uuid',
      price_list_id: { type: 'uuid', nullable: true },
      updated_at: 'timestamp'
    } },
    // who changed what (price changes are traceable); never secrets
    audit: { key: 'id', columns: {
      id: 'uuid',
      action: 'text',
      entity_id: { type: 'text', nullable: true },
      actor: { type: 'text', nullable: true },
      detail: { type: 'json', nullable: true },
      created_at: 'timestamp'
    }, index: [['created_at']] }
  } }
]);
