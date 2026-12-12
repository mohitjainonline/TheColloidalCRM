import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requirePerm, type CoreClient, type CoreProduct, type StoreManager } from '@crm/app-sdk';

/**
 * The workspace's products in its WhatsApp catalog (2026-12-10). Meta's Catalog Batch API (read 2026-12-10):
 *   POST /{catalog_id}/items_batch  { item_type: PRODUCT_ITEM, allow_upsert, requests: [{ method: UPDATE | DELETE, data }] }
 *   data: id (our product id, the "retailer id" that comes back in cart orders), title, description, availability
 *   ("in stock" / "out of stock"), condition "new", brand, price "236.00 INR", link (where to buy: the business's WhatsApp
 *   chat), image_link + additional_image_link (JPEG or PNG, at least 500 x 500, public addresses).
 *   Answer: handles + validation_status [{ retailer_id, errors[{message}], warnings }].
 * The catalog is made in Meta Commerce Manager and connected to the WhatsApp account there (once, by hand); its id is saved
 * here. The access token is the connected number's (a system user token with catalog permissions).
 * Products without a photo are not sent (Meta needs one). A product that did not change since its last sync is not sent
 * again. Deleted products are removed from the catalog; inactive ones are shown "out of stock".
 * Prices in the catalog are the list price with GST; an order is always priced by the Inventory app with the customer's own
 * prices, GST, stock and credit.
 */
export class CatalogApiError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
export interface CatalogApi {
  itemsBatch(a: { accessToken: string; catalogId: string; requests: { method: 'UPDATE' | 'DELETE'; data: Record<string, unknown> }[] }):
    Promise<{ handle: string | null; problems: { retailerId: string; message: string }[] }>;
}

export class MetaCatalogApi implements CatalogApi {
  constructor(private readonly version = 'v21.0', private readonly fetchImpl: typeof fetch = fetch) {}
  async itemsBatch(a: Parameters<CatalogApi['itemsBatch']>[0]) {
    let res: Response;
    try {
      res = await this.fetchImpl(`https://graph.facebook.com/${this.version}/${encodeURIComponent(a.catalogId)}/items_batch`, {
        method: 'POST', headers: { authorization: `Bearer ${a.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ item_type: 'PRODUCT_ITEM', allow_upsert: true, requests: a.requests }), signal: AbortSignal.timeout(30_000)
      });
    } catch { throw new CatalogApiError('meta_unreachable', 'Meta did not respond. Try again in a minute.'); }
    const j = (await res.json().catch(() => ({}))) as { handles?: string[]; validation_status?: { retailer_id?: string; errors?: { message?: string }[] }[]; error?: { code?: number } };
    if (!res.ok) {
      // Meta's own text can echo request details: only our codes go out
      const c = j.error?.code;
      if (c === 190) throw new CatalogApiError('meta_token_invalid', 'Meta did not accept the access token. Reconnect the WhatsApp number with a permanent token.');
      if (c === 200 || c === 10 || res.status === 403) throw new CatalogApiError('meta_no_permission', 'The token may not manage this catalog. Give the system user access to the catalog (and the app catalog permissions).');
      if (c === 100) throw new CatalogApiError('meta_bad_catalog', 'Meta does not know this catalog id, or it is not reachable with this token.');
      if (c === 80014 || res.status === 429) throw new CatalogApiError('meta_rate_limited', 'Meta asks to slow down. Try again in a few minutes.');
      throw new CatalogApiError('meta_error', `Meta refused the update (${res.status}).`);
    }
    const problems = (j.validation_status ?? []).flatMap((v) => (v.errors ?? []).map((e) => ({ retailerId: String(v.retailer_id ?? ''), message: String(e.message ?? 'invalid').slice(0, 300) })));
    return { handle: j.handles?.[0] ?? null, problems };
  }
}

const money = (v: string | number) => Number(v).toFixed(2);
/** The catalog price: what a customer pays at list price, GST included. */
export function catalogPrice(p: Pick<CoreProduct, 'base_price' | 'tax_rate' | 'price_includes_tax'>): string {
  const base = Number(p.base_price);
  return money(p.price_includes_tax ? base : Math.round(base * (1 + Number(p.tax_rate) / 100) * 100) / 100);
}
export function catalogItem(p: CoreProduct, o: { brand: string; chatNumber: string }): Record<string, unknown> {
  const photos = p.photos ?? [];
  return {
    id: p.id, title: p.name.slice(0, 150), description: (p.description?.trim() || p.name).slice(0, 5000),
    availability: p.is_active ? 'in stock' : 'out of stock', condition: 'new', brand: (p.brand?.trim() || o.brand).slice(0, 100),
    price: `${catalogPrice(p)} INR`,
    link: `https://wa.me/${o.chatNumber}?text=${encodeURIComponent(`price ${p.sku}`)}`,
    image_link: photos[0], ...(photos.length > 1 ? { additional_image_link: photos.slice(1, 10) } : {})
  };
}
const hashOf = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

export interface CatalogDeps { core: CoreClient; stores: StoreManager; api: CatalogApi }

export function catalogModule(d: CatalogDeps) {
  const { core, stores } = d;
  const SETTINGS = 'default';

  /** The catalog id, the token and the number to chat on; null when not set up. */
  /**
   * The catalog to fill: the one connected with the WhatsApp number (chosen in Facebook's popup, or made by One in the
   * subscriber's business), unless a catalog id was set by hand (advanced). Plus the token and the number to chat on.
   */
  const target = async (tenantId: string) => {
    const store = await stores.forTenant(tenantId);
    const s = await store.records(({ rec }) => rec.get('catalog_settings', SETTINGS));
    const conns = await core.connections.list(tenantId, 'whatsapp');
    const conn = s?.wa_account_id ? conns.find((c) => String(c.config.waAccountId) === s.wa_account_id) : (conns.find((c) => c.config.catalogId) ?? conns[0]);
    const catalogId = (s?.catalog_id as string | null | undefined) || (conn?.config.catalogId as string | undefined);
    if (!catalogId || !conn?.secrets.accessToken) return null;
    const digits = String(conn.config.displayPhone ?? '').replace(/\D/g, '');
    return { store, catalogId, token: conn.secrets.accessToken, chatNumber: digits };
  };

  /** Send products to the catalog: all active ones (and remove deleted ones), or only the given ids. */
  async function sync(tenantId: string, only?: string[]): Promise<{ sent: number; unchanged: number; skipped: { productId: string; reason: string }[]; removed: number; problems: { productId: string; message: string }[] }> {
    const t = await target(tenantId);
    if (!t) throw new HttpError(422, 'catalog_not_set_up', 'Save your WhatsApp catalog id first (WhatsApp → Catalog), and connect the number.');
    const ws = await core.workspace.get(tenantId);
    const brand = (ws as { name?: string; legalName?: string }).name ?? (ws as { legalName?: string }).legalName ?? 'Our shop';
    // the products: by id, or every page of the workspace's products
    let products: CoreProduct[] = [];
    if (only) { for (const id of only) { const p = await core.products.get(tenantId, id).catch(() => null); if (p) products.push(p); } }
    else for (let offset = 0; ; offset += 100) { const page = await core.products.list(tenantId, { limit: 100, offset }); products = products.concat(page); if (page.length < 100) break; }
    const known = await t.store.records(({ rec }) => rec.find('catalog_items', only ? { product_id: { in: only } } : {}));
    const knownBy = new Map(known.map((k) => [k.product_id as string, k]));
    const requests: { method: 'UPDATE' | 'DELETE'; data: Record<string, unknown> }[] = [];
    const out = { sent: 0, unchanged: 0, skipped: [] as { productId: string; reason: string }[], removed: 0, problems: [] as { productId: string; message: string }[] };
    const marks: { productId: string; hash: string | null; status: string; error: string | null }[] = [];
    for (const p of products) {
      if (!(p.photos ?? []).length) {
        out.skipped.push({ productId: p.id, reason: 'no photo' });
        // shown before (had a photo) and now has none: take it out of the catalog
        if (knownBy.get(p.id)?.status === 'synced') { requests.push({ method: 'DELETE', data: { id: p.id } }); marks.push({ productId: p.id, hash: null, status: 'removed', error: null }); out.removed++; }
        else marks.push({ productId: p.id, hash: null, status: 'skipped', error: 'no photo' });
        continue;
      }
      const item = catalogItem(p, { brand, chatNumber: t.chatNumber });
      const h = hashOf(item);
      if (knownBy.get(p.id)?.synced_hash === h && knownBy.get(p.id)?.status === 'synced') { out.unchanged++; continue; }
      requests.push({ method: 'UPDATE', data: item });
      marks.push({ productId: p.id, hash: h, status: 'synced', error: null });
      out.sent++;
    }
    // deleted in the CRM: remove from the catalog (a single-product sync of a deleted product finds nothing: remove it)
    const present = new Set(products.map((p) => p.id));
    for (const k of known) if (!present.has(k.product_id as string) && k.status === 'synced') {
      requests.push({ method: 'DELETE', data: { id: k.product_id } });
      marks.push({ productId: k.product_id as string, hash: null, status: 'removed', error: null });
      out.removed++;
    }
    const problems = new Map<string, string>();
    for (let i = 0; i < requests.length; i += 1000) {
      const r = await d.api.itemsBatch({ accessToken: t.token, catalogId: t.catalogId, requests: requests.slice(i, i + 1000) });
      for (const p of r.problems) problems.set(p.retailerId, p.message);
    }
    const at = new Date();
    await t.store.records(async ({ rec }) => {
      for (const m of marks) {
        const err = problems.get(m.productId) ?? m.error;
        const row = { status: problems.has(m.productId) ? 'error' : m.status, synced_hash: problems.has(m.productId) ? null : m.hash, error: err, synced_at: at };
        if (await rec.get('catalog_items', m.productId, { forUpdate: true })) await rec.update('catalog_items', { product_id: m.productId }, row);
        else await rec.insert('catalog_items', { product_id: m.productId, ...row });
      }
    });
    out.problems = [...problems].map(([productId, message]) => ({ productId, message }));
    out.sent -= out.problems.length;
    return out;
  }

  const routes = (app: FastifyInstance) => {
    app.get('/catalog', async (req) => {
      requirePerm(req.ctx, 'product.read');
      const store = await req.store();
      const [s, items] = await store.records(async ({ rec }) => [await rec.get('catalog_settings', SETTINGS), await rec.find('catalog_items', {})] as const);
      const count = (st: string) => items.filter((x) => x.status === st).length;
      // what was set up with the WhatsApp number (Facebook's popup / made by One)
      const conn = (await core.connections.list(req.ctx.tenantId, 'whatsapp')).find((c) => c.config.catalogId) ?? (await core.connections.list(req.ctx.tenantId, 'whatsapp'))[0];
      const auto = conn ? { connected: true, catalogId: (conn.config.catalogId as string | undefined) ?? null, catalogName: (conn.config.catalogName as string | undefined) ?? null,
        made: !!conn.config.catalogMade, commerceEnabled: !!conn.config.commerceEnabled, problem: (conn.config.catalogProblem as string | undefined) ?? null } : { connected: false };
      return { auto, manualCatalogId: (s?.catalog_id as string | undefined) ?? null,
        catalogId: (s?.catalog_id as string | undefined) ?? (auto as { catalogId?: string | null }).catalogId ?? null, updatedAt: s?.updated_at ?? null,
        synced: count('synced'), skipped: count('skipped'), errors: items.filter((x) => x.status === 'error').map((x) => ({ productId: x.product_id, message: x.error })),
        lastSyncAt: items.reduce<Date | null>((m, x) => (!m || new Date(x.synced_at as Date) > m ? new Date(x.synced_at as Date) : m), null) };
    });
    app.put('/catalog', async (req) => {
      requirePerm(req.ctx, 'integration.manage');
      const b = z.object({ catalogId: z.string().trim().regex(/^\d{5,25}$/, 'The catalog id is a number (Commerce Manager → Catalog → Settings).').nullable() }).strict().parse(req.body);
      await (await req.store()).records(async ({ rec }) => {
        const row = { catalog_id: b.catalogId, updated_at: new Date() };
        if (await rec.get('catalog_settings', SETTINGS, { forUpdate: true })) await rec.update('catalog_settings', { id: SETTINGS }, row);
        else await rec.insert('catalog_settings', { id: SETTINGS, wa_account_id: null, ...row });
        // another catalog: everything must be sent again
        await rec.delete('catalog_items', {});
      });
      return { ok: true };
    });
    app.post('/catalog/sync', async (req) => {
      requirePerm(req.ctx, 'product.write');
      try { return await sync(req.ctx.tenantId); }
      catch (e) { if (e instanceof CatalogApiError) throw new HttpError(502, e.code, e.message); throw e; }
    });
  };

  /** A product changed in the CRM: send that one again, if the catalog is set up (quietly skipped otherwise). */
  const onProductEvent = async (tenantId: string, productId: string) => {
    if (!(await target(tenantId))) return;
    await sync(tenantId, [productId]).catch(() => { /* the next full sync or change retries; shown on the Catalog page */ });
  };

  return { routes, sync, onProductEvent };
}
