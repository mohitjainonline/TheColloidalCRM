import { z } from 'zod';
import { HttpError, RecordConflict, uuidv7, type RecordsTx, type Records, type Row, type Where } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';
import { resolvePrice, type PriceQuote, type PriceRejection, type PriceRule, type ProductPricingInfo } from './engine.js';

/**
 * The catalogue and prices on the portable records API (Postgres, MySQL, Google Sheets alike). Same rules and the same
 * row shape as core's former modules (catalog/service.ts, pricing/service.ts), so core can forward to these functions
 * without anyone noticing: decimals as exact strings with core's scale, snake_case columns, photo_files for photos.
 * Every change is announced as product.created / product.updated / product.deleted in the same transaction (outbox).
 */
const money = z.coerce.number().min(0).max(999_999_999_999);
const qty = z.coerce.number().positive().max(999_999_999);
const fields = {
  name: z.string().trim().min(1).max(250),
  description: z.string().max(5000).nullable(),
  category: z.string().trim().max(100).nullable(),
  brand: z.string().trim().max(100).nullable(),
  barcode: z.string().trim().max(64).nullable(),
  uom: z.string().trim().min(1).max(20),
  hsnSac: z.string().trim().regex(/^\d{4,8}$/, 'HSN/SAC must be 4-8 digits').nullable(),
  taxRate: z.coerce.number().min(0).max(100),
  mrp: money.nullable(),
  basePrice: money,
  priceIncludesTax: z.boolean(),
  minOrderQty: qty,
  qtyMultiple: qty.nullable(),
  trackStock: z.boolean(),
  isActive: z.boolean()
};
export const createProductSchema = z.object({ sku: z.string().trim().min(1).max(64), ...fields }).partial().required({ sku: true, name: true, basePrice: true });
export const patchProductSchema = z.object(fields).partial().strict();
export type CreateProduct = z.infer<typeof createProductSchema>;
export type PatchProduct = z.infer<typeof patchProductSchema>;

const COLS: Record<keyof typeof fields, string> = { name: 'name', description: 'description', category: 'category', brand: 'brand', barcode: 'barcode', uom: 'uom',
  hsnSac: 'hsn_sac', taxRate: 'tax_rate', mrp: 'mrp', basePrice: 'base_price', priceIncludesTax: 'price_includes_tax',
  minOrderQty: 'min_order_qty', qtyMultiple: 'qty_multiple', trackStock: 'track_stock', isActive: 'is_active' };
const SCALE: Record<string, number> = { tax_rate: 3, mrp: 2, base_price: 2, min_order_qty: 3, qty_multiple: 3 };

/** An exact decimal string with the column's scale (all engines read back the same text). */
export const dec = (v: number | string | null | undefined, scale: number): string | null =>
  v === null || v === undefined || v === '' ? null : formatScaled(parseScaled(typeof v === 'number' ? numText(v) : v, scale), scale);
const numText = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(6).replace(/0+$/, ''));
const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

export interface Actor { userId?: string | null; app?: string }
async function audit(rec: Records, action: string, entityId: string | null, actor: Actor, detail?: unknown) {
  await rec.insert('audit', { id: uuidv7(), action, entity_id: entityId, actor: actor.userId ?? (actor.app ? `app:${actor.app}` : null), detail: (detail ?? null) as Row[string], created_at: new Date() });
}

// ------------------------------------------------------------------ products
const PUBLIC = ['id', 'sku', 'name', 'description', 'category', 'brand', 'barcode', 'uom', 'hsn_sac', 'tax_rate', 'mrp', 'base_price',
  'price_includes_tax', 'min_order_qty', 'qty_multiple', 'track_stock', 'is_active'] as const;
export type ProductRow = Record<(typeof PUBLIC)[number], unknown> & { photo_files: { id: string; mime: string }[] };

async function photoFiles(rec: Records, productIds: string[]): Promise<Map<string, { id: string; mime: string }[]>> {
  const out = new Map<string, { id: string; mime: string }[]>();
  if (!productIds.length) return out;
  const rows = await rec.find('photos', { product_id: { in: productIds } });
  rows.sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || new Date(a.created_at as Date).getTime() - new Date(b.created_at as Date).getTime() || String(a.id).localeCompare(String(b.id)));
  for (const r of rows) { const l = out.get(r.product_id as string) ?? []; l.push({ id: r.id as string, mime: r.mime as string }); out.set(r.product_id as string, l); }
  return out;
}
async function shape(rec: Records, rows: Row[]): Promise<ProductRow[]> {
  const photos = await photoFiles(rec, rows.map((r) => r.id as string));
  return rows.map((r) => ({ ...Object.fromEntries(PUBLIC.map((k) => [k, r[k] ?? null])), photo_files: photos.get(r.id as string) ?? [] }) as ProductRow);
}
const byName = (a: Row, b: Row) => { const x = String(a.name), y = String(b.name); return x < y ? -1 : x > y ? 1 : String(a.id).localeCompare(String(b.id)); };

export interface ProductQuery { q?: string; active?: boolean; ids?: string[]; skus?: string[]; limit: number; offset: number }
/** Same filters as core: name contains, or SKU starts with, the text (any case, literally); active; ids; SKUs (any case). */
export async function listProducts(rec: Records, q: ProductQuery): Promise<ProductRow[]> {
  const skus: Where = q.skus ? { sku_key: { in: q.skus.map((s) => s.toLowerCase()) } } : {};
  const base: Where = { deleted_at: null, ...(q.active !== undefined ? { is_active: q.active } : {}), ...(q.ids ? { id: { in: q.ids } } : {}) };
  let rows: Row[];
  if (q.q != null && q.q !== '') {
    // search pushed down to the store (D-Any follow-up, as Customers): name contains the text, or the SKU starts with it
    // (any case: `sku_key` is the SKU in lower case). Two finds, merged.
    const t = q.q.toLowerCase();
    const byName = await rec.find('products', { ...base, ...skus, name: { contains: q.q } });
    const wanted = q.skus ? new Set(q.skus.map((s) => s.toLowerCase())) : null;
    const bySku = (await rec.find('products', { ...base, sku_key: { startsWith: t } })).filter((r) => !wanted || wanted.has(String(r.sku_key)));
    const seen = new Set<string>();
    rows = [...byName, ...bySku].filter((r) => !seen.has(r.id as string) && !!seen.add(r.id as string));
  } else rows = await rec.find('products', { ...base, ...skus });
  rows.sort(byName);
  return shape(rec, rows.slice(q.offset, q.offset + q.limit));
}
async function live(rec: Records, id: string, forUpdate = false): Promise<Row> {
  const r = await rec.get('products', id, { forUpdate });
  if (!r || r.deleted_at) throw notFound('Product');
  return r;
}
export async function getProduct(rec: Records, id: string): Promise<ProductRow> { return (await shape(rec, [await live(rec, id)]))[0]!; }

const summary = (r: { sku: unknown; name: unknown; base_price: unknown; tax_rate: unknown; is_active: unknown }) =>
  ({ sku: r.sku, name: r.name, basePrice: r.base_price, taxRate: r.tax_rate, isActive: r.is_active });

export async function createProduct(t: RecordsTx, b: CreateProduct, actor: Actor): Promise<ProductRow> {
  const id = uuidv7(); const now = new Date();
  const skuKey = b.sku.toLowerCase();
  if (await t.rec.count('products', { sku_key: skuKey })) throw new HttpError(409, 'conflict', `A product with SKU "${b.sku}" exists already`);
  try {
    await t.rec.insert('products', { id, sku: b.sku, sku_key: skuKey, name: b.name, description: b.description ?? null, category: b.category ?? null, brand: b.brand ?? null,
      barcode: b.barcode ?? null, uom: b.uom ?? 'pcs', hsn_sac: b.hsnSac ?? null, tax_rate: dec(b.taxRate ?? 0, 3)!, mrp: dec(b.mrp, 2), base_price: dec(b.basePrice, 2)!,
      price_includes_tax: b.priceIncludesTax ?? false, min_order_qty: dec(b.minOrderQty ?? 1, 3)!, qty_multiple: dec(b.qtyMultiple, 3), track_stock: b.trackStock ?? true,
      is_active: b.isActive ?? true, created_at: now, updated_at: now, deleted_at: null });
  } catch (e) { if (e instanceof RecordConflict) throw new HttpError(409, 'conflict', `A product with SKU "${b.sku}" exists already`); throw e; }
  await audit(t.rec, 'product.create', id, actor, { sku: b.sku, ...(actor.app ? { app: actor.app } : {}) });
  const row = await getProduct(t.rec, id);
  await t.publish('product.created', { productId: id, ...summary(row) });
  return row;
}

export async function updateProduct(t: RecordsTx, id: string, b: PatchProduct, actor: Actor): Promise<ProductRow> {
  const before = await live(t.rec, id, true);
  const patch: Row = { updated_at: new Date() };
  for (const [k, v] of Object.entries(b)) { const col = COLS[k as keyof typeof COLS]; patch[col] = col in SCALE ? dec(v as number | null, SCALE[col]!) : (v as Row[string]); }
  await t.rec.update('products', { id }, patch);
  await audit(t.rec, 'product.update', id, actor, { before: { basePrice: before.base_price, taxRate: before.tax_rate, isActive: before.is_active }, patch: b, ...(actor.app ? { app: actor.app } : {}) });
  const row = await getProduct(t.rec, id);
  await t.publish('product.updated', { productId: id, ...summary(row), fields: Object.keys(b), before: { basePrice: before.base_price, taxRate: before.tax_rate, isActive: before.is_active } });
  return row;
}

export async function deleteProduct(t: RecordsTx, id: string, actor: Actor): Promise<void> {
  const r = await live(t.rec, id, true);
  await t.rec.update('products', { id }, { deleted_at: new Date(), is_active: false, updated_at: new Date() });
  await audit(t.rec, 'product.delete', id, actor, actor.app ? { app: actor.app } : undefined);
  await t.publish('product.deleted', { productId: id, ...summary({ sku: r.sku, name: r.name, base_price: r.base_price, tax_rate: r.tax_rate, is_active: false }) });
}

export async function countProducts(rec: Records): Promise<number> { return rec.count('products', { deleted_at: null }); }

// ------------------------------------------------------------------ matching a name as people write it
/** pg_trgm's similarity, in code (portable): words padded "  w ", trigram sets, |A∩B| / |A∪B|. */
function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}
export function similarity(a: string, b: string): number {
  const x = trigrams(a), y = trigrams(b);
  if (!x.size || !y.size) return 0;
  let both = 0; for (const t of x) if (y.has(t)) both++;
  return both / (x.size + y.size - both);
}
/** Active products by a name or SKU as a customer writes it: best first, with how sure (0..1); same rule as core had. */
export async function matchProducts(rec: Records, q: string, limit: number) {
  const ql = q.toLowerCase();
  const rows = (await rec.find('products', { deleted_at: null, is_active: true })).map((r) => {
    const sim = Math.max(similarity(String(r.name), q), similarity(String(r.sku), q));
    const exact = String(r.sku_key) === ql || String(r.name).toLowerCase() === ql;
    return { id: r.id as string, sku: r.sku as string, name: r.name as string, sim, exact, skuHit: String(r.sku_key) === ql, nameSim: similarity(String(r.name), q) };
  }).filter((r) => r.skuHit || r.nameSim > 0.2);
  rows.sort((a, b) => Number(b.exact) - Number(a.exact) || b.sim - a.sim || a.name.localeCompare(b.name));
  return rows.slice(0, limit).map(({ id, sku, name, sim, exact }) => ({ id, sku, name, sim, exact }));
}

// ------------------------------------------------------------------ prices
const inWindow = (r: Row, today: string) => (!r.valid_from || String(r.valid_from) <= today) && (!r.valid_to || String(r.valid_to) >= today);
const rule = (r: Row, excluded = false): PriceRule => ({ id: r.id as string, min_qty: String(r.min_qty), price: (r.price as string | null) ?? null,
  discount_pct: (r.discount_pct as string | null) ?? null, discount_amt: (r.discount_amt as string | null) ?? null,
  valid_from: (r.valid_from as string | null) ?? null, valid_to: (r.valid_to as string | null) ?? null, ...(excluded ? { is_excluded: !!r.is_excluded } : {}) });

export async function assignedList(rec: Records, type: 'customer' | 'group', id: string | null): Promise<string | null> {
  if (!id) return null;
  return ((await rec.get('list_assignments', `${type}:${id}`))?.price_list_id as string | null) ?? null;
}

/**
 * THE price of a product for a customer (server-side, never a price from a browser or a message). The customer and its
 * group come from core (customers are core's); the rules from here. Precedence as in ./engine.ts.
 */
/**
 * The customer's and its group's price list: from the Customers app's answer when the workspace's customers are there
 * (N2 step 3: `lists` given; one place for them), else from this app's own assignments (customers still in core).
 */
export interface QuoteCustomer { customerId: string; groupId: string | null; today: string; lists?: { customer: string | null; group: string | null } }
export async function quoteLine(rec: Records, c: QuoteCustomer, productId: string, q: string | number): Promise<PriceQuote | PriceRejection> {
  const p = await rec.get('products', productId);
  if (!p || p.deleted_at) throw notFound('Product');
  const product: ProductPricingInfo = { id: p.id as string, sku: p.sku as string, name: p.name as string, base_price: String(p.base_price), tax_rate: String(p.tax_rate),
    price_includes_tax: !!p.price_includes_tax, min_order_qty: String(p.min_order_qty), qty_multiple: (p.qty_multiple as string | null) ?? null, is_active: !!p.is_active };
  const customerProduct = (await rec.find('customer_prices', { customer_id: c.customerId, product_id: productId })).filter((r) => inWindow(r, c.today))
    .map((r) => ({ ...rule({ ...r, discount_pct: null, discount_amt: null }, true) }));
  const listRules = async (listId: string | null): Promise<PriceRule[]> => {
    if (!listId) return [];
    const l = await rec.get('price_lists', listId);
    if (!l || !l.is_active || !inWindow(l, c.today)) return [];
    return (await rec.find('price_list_items', { price_list_id: listId, product_id: productId })).filter((r) => inWindow(r, c.today)).map((r) => rule(r));
  };
  return resolvePrice({ product, qty: q, today: c.today, customerProduct,
    customerList: await listRules(c.lists ? c.lists.customer : await assignedList(rec, 'customer', c.customerId)),
    groupList: await listRules(c.lists ? c.lists.group : await assignedList(rec, 'group', c.groupId)) });
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const price = z.coerce.number().min(0).max(999_999_999_999);
export const priceListBody = z.object({ name: z.string().trim().min(1).max(120), type: z.enum(['default', 'group', 'customer', 'promotion']), validFrom: date.optional(), validTo: date.optional() });
export const listItemBody = z.object({
  productId: z.string().uuid(), minQty: qty.default(1),
  price: price.optional(), discountPct: z.coerce.number().min(0).max(100).optional(), discountAmt: price.optional(),
  validFrom: date.optional(), validTo: date.optional()
}).refine((v) => [v.price, v.discountPct, v.discountAmt].filter((x) => x !== undefined).length === 1, 'Provide exactly one of price, discountPct, discountAmt');
export const customerPriceBody = z.object({
  customerId: z.string().uuid(), productId: z.string().uuid(), price: price.default(0), minQty: qty.default(1),
  validFrom: date.optional(), validTo: date.optional(), isExcluded: z.boolean().default(false)
});

const listOut = (r: Row) => ({ id: r.id, name: r.name, type: r.type, currency: r.currency, valid_from: r.valid_from ?? null, valid_to: r.valid_to ?? null, is_active: r.is_active });
export async function priceLists(rec: Records) { return (await rec.find('price_lists', {})).sort((a, b) => String(a.name).localeCompare(String(b.name))).map(listOut); }
export async function createPriceList(rec: Records, b: z.infer<typeof priceListBody>, actor: Actor) {
  const id = uuidv7();
  if (await rec.count('price_lists', { name_key: b.name.toLowerCase() })) throw new HttpError(409, 'conflict', `A price list called "${b.name}" exists already`);
  await rec.insert('price_lists', { id, name: b.name, name_key: b.name.toLowerCase(), type: b.type, currency: 'INR', valid_from: b.validFrom ?? null, valid_to: b.validTo ?? null, is_active: true, created_at: new Date() });
  await audit(rec, 'price_list.create', id, actor, b);
  return listOut((await rec.get('price_lists', id))!);
}
async function needList(rec: Records, id: string) { if (!(await rec.get('price_lists', id))) throw notFound('Price list'); }
export async function priceListItems(rec: Records, id: string) {
  await needList(rec, id);
  const items = await rec.find('price_list_items', { price_list_id: id });
  const skus = new Map((await rec.find('products', { id: { in: [...new Set(items.map((i) => i.product_id as string))] } })).map((p) => [p.id as string, p.sku as string]));
  return items.map((i) => ({ id: i.id, product_id: i.product_id, sku: skus.get(i.product_id as string) ?? null, min_qty: i.min_qty, price: i.price ?? null, discount_pct: i.discount_pct ?? null,
    discount_amt: i.discount_amt ?? null, valid_from: i.valid_from ?? null, valid_to: i.valid_to ?? null }))
    .sort((a, b) => String(a.sku).localeCompare(String(b.sku)) || Number(a.min_qty) - Number(b.min_qty));
}
export async function addListItem(rec: Records, listId: string, b: z.infer<typeof listItemBody>, actor: Actor) {
  await needList(rec, listId); await live(rec, b.productId);
  const id = uuidv7();
  const row = { id, price_list_id: listId, product_id: b.productId, min_qty: dec(b.minQty, 3)!, price: dec(b.price, 2), discount_pct: dec(b.discountPct, 3), discount_amt: dec(b.discountAmt, 2),
    valid_from: b.validFrom ?? null, valid_to: b.validTo ?? null, created_at: new Date() };
  const same = (await rec.find('price_list_items', { price_list_id: listId, product_id: b.productId, min_qty: row.min_qty })).some((r) => (r.valid_from ?? null) === row.valid_from);
  if (same) throw new HttpError(409, 'conflict', 'This product already has a price from that quantity and date in this list');
  await rec.insert('price_list_items', row);
  await audit(rec, 'price_list_item.create', listId, actor, { productId: b.productId });
  const { created_at: _c, price_list_id: _l, ...out } = row;
  return out;
}
export async function addCustomerPrice(rec: Records, b: z.infer<typeof customerPriceBody>, actor: Actor) {
  await live(rec, b.productId);
  const id = uuidv7();
  const row = { id, customer_id: b.customerId, product_id: b.productId, price: dec(b.price, 2)!, min_qty: dec(b.minQty, 3)!, valid_from: b.validFrom ?? null, valid_to: b.validTo ?? null,
    is_excluded: b.isExcluded, created_by: actor.userId ?? null, created_at: new Date() };
  await rec.insert('customer_prices', row);
  await audit(rec, 'customer_price.create', b.customerId, actor, { productId: b.productId });
  const { created_by: _b, created_at: _c, ...out } = row;
  return out;
}
export async function customerPrices(rec: Records, customerId: string) {
  const rows = await rec.find('customer_prices', { customer_id: customerId });
  const skus = new Map((await rec.find('products', { id: { in: [...new Set(rows.map((i) => i.product_id as string))] } })).map((p) => [p.id as string, p.sku as string]));
  return rows.map((r) => ({ id: r.id, product_id: r.product_id, sku: skus.get(r.product_id as string) ?? null, price: r.price, min_qty: r.min_qty, valid_from: r.valid_from ?? null, valid_to: r.valid_to ?? null, is_excluded: r.is_excluded }))
    .sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
}
/** The price list of a customer or a group (they are core's; core asks here instead of keeping the id itself). */
export async function assignList(rec: Records, type: 'customer' | 'group', subjectId: string, priceListId: string | null, actor: Actor) {
  if (priceListId) await needList(rec, priceListId);
  const key = `${type}:${subjectId}`;
  if (!(await rec.insertIfAbsent('list_assignments', { id: key, subject_type: type, subject_id: subjectId, price_list_id: priceListId, updated_at: new Date() })))
    await rec.update('list_assignments', { id: key }, { price_list_id: priceListId, updated_at: new Date() });
  await audit(rec, 'price_list.assign', key, actor, { priceListId });
  return { subjectType: type, subjectId, priceListId };
}

// ------------------------------------------------------------------ photos (which Drive files a product has)
export const MAX_PHOTOS = 10;
export async function photos(rec: Records, productId: string) {
  await live(rec, productId);
  return (await photoFiles(rec, [productId])).get(productId) ?? [];
}
export async function photoCheck(rec: Records, productId: string) {
  const p = await live(rec, productId);
  return { sku: p.sku as string, name: p.name as string, count: await rec.count('photos', { product_id: productId }), max: MAX_PHOTOS };
}
const photoChanged = (t: RecordsTx, productId: string) => t.publish('product.updated', { productId, fields: ['photos'] });
export async function addPhoto(t: RecordsTx, b: { productId: string; fileId: string; driveId: string; mime: string; size: number; sha256: string }, actor: Actor) {
  await live(t.rec, b.productId, true);
  const n = await t.rec.count('photos', { product_id: b.productId });
  if (n >= MAX_PHOTOS) throw new HttpError(409, 'too_many_photos', `At most ${MAX_PHOTOS} photos per product.`);
  await t.rec.insert('photos', { id: b.fileId, product_id: b.productId, drive_id: b.driveId, mime: b.mime, size_bytes: b.size, sha256: b.sha256, sort_order: n, created_by: actor.userId ?? null, created_at: new Date() });
  await audit(t.rec, 'product.photo_add', b.productId, actor, { fileId: b.fileId, driveId: b.driveId });
  await photoChanged(t, b.productId);
  return { id: b.fileId, mime: b.mime };
}
export async function removePhoto(t: RecordsTx, productId: string, fileId: string, actor: Actor) {
  const r = await t.rec.get('photos', fileId);
  if (!r || r.product_id !== productId) throw notFound('Photo');
  await t.rec.delete('photos', { id: fileId });
  await audit(t.rec, 'product.photo_remove', productId, actor, { fileId });
  await photoChanged(t, productId);
  return { driveId: r.drive_id as string };
}
export async function mainPhoto(t: RecordsTx, productId: string, fileId: string) {
  const rows = (await t.rec.find('photos', { product_id: productId })).sort((a, b) => Number(a.sort_order) - Number(b.sort_order) || String(a.id).localeCompare(String(b.id)));
  if (!rows.some((r) => r.id === fileId)) throw notFound('Photo');
  const order = [fileId, ...rows.map((r) => r.id as string).filter((x) => x !== fileId)];
  for (const [n, f] of order.entries()) await t.rec.update('photos', { id: f }, { sort_order: n });
  await photoChanged(t, productId);
  return photos(t.rec, productId);
}
/** A photo by its id (for its signed address): the Drive file to fetch. */
export async function photoFile(rec: Records, fileId: string) {
  const r = await rec.get('photos', fileId);
  if (!r) throw notFound('Photo');
  return { driveId: r.drive_id as string, mime: r.mime as string, productId: r.product_id as string };
}
