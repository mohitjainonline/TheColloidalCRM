import { HttpError } from '../errors.js';
import { signToken, type KeyInput } from '../auth/tokens.js';
import type { OutgoingEvent } from '../events/outbox.js';
import type { StoreConfig, StoreResolver } from '../store/types.js';

export interface CoreClientOptions {
  coreUrl: string;          // http://core:4000 on the internal network
  appSlug: string;
  privateKey: KeyInput;     // this app's service key; core holds the matching public key
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CallOptions { tenantId: string; method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; userId?: string }

/** A customer as core returns it (customers stay in core as shared master data). */
export interface CoreCustomer {
  id: string; code: string; business_name: string; group_id: string | null; price_list_id: string | null; assigned_user_id: string | null;
  whatsapp_number: string | null; email: string | null; gstin: string | null; credit_limit: string | null; credit_policy: string | null;
  payment_terms_days: number | null; opening_balance: string; status: string; created_at: string; updated_at: string;
}
/** A product as core returns it to apps (no stock columns: stock belongs to Inventory; no customer prices: use pricing.quote). */
export interface CoreProduct {
  id: string; sku: string; name: string; description: string | null; category: string | null; brand: string | null; barcode: string | null;
  uom: string; hsn_sac: string | null; tax_rate: string; mrp: string | null; base_price: string; price_includes_tax: boolean;
  min_order_qty: string; qty_multiple: string | null; track_stock: boolean; is_active: boolean;
  /** public addresses of the product's photos, main first (JPEG or PNG, at least 500 x 500) */
  photos?: string[];
}
export interface ProductInput {
  sku: string; name: string; basePrice: number; description?: string | null; category?: string | null; brand?: string | null; barcode?: string | null;
  uom?: string; hsnSac?: string | null; taxRate?: number; mrp?: number | null; priceIncludesTax?: boolean; minOrderQty?: number;
  qtyMultiple?: number | null; trackStock?: boolean; isActive?: boolean;
}
/** One priced line from core's pricing engine, or the reason it cannot be sold (ok: false). */
export type QuoteLine = { productId: string; qty: string | number } & (
  | { ok: true; sku: string; name: string; listPrice: string; unitPrice: string; discountAmt: string; taxableValue: string; taxRate: string; taxAmt: string;
      lineTotal: string; priceIncludesTax: boolean; priceSource: 'customer_product' | 'customer_list' | 'group_list' | 'base'; priceRuleId: string | null; [k: string]: unknown }
  | { ok: false; code: 'product_inactive' | 'excluded' | 'invalid_qty' | 'below_min_qty' | 'qty_multiple'; message: string });

/** Business profile and the settings order rules need, from core. */
export interface CoreWorkspace {
  legalName: string; displayName: string | null; gstin: string | null; state: string | null; stateCode: string | null; address: unknown;
  timezone: string; currency: string;
  settings: { creditPolicy: 'block' | 'approval' | 'flag'; orderApprovalThreshold: string | null; allowBackorder: boolean; aiLimits?: Record<string, number> | null };
}

/** A connected account of the workspace (e.g. its Razorpay keys), decrypted by core for the one app allowed to use it. Never log it. */
export interface CoreConnection { id: string; provider: string; label: string | null; status?: string; lastError?: string | null; config: Record<string, unknown>; secrets: Record<string, string> }
/** A fuzzy match from core (similarity 0..1; exact = the code/SKU or the whole name matched). */
export interface CoreMatch { id: string; sim: number; exact: boolean }

export interface CoreTeam {
  members: { userId: string; name: string; role: string; reportsTo: string | null; teamIds: string[]; active: boolean }[];
  teams: { id: string; name: string; kind: string; leadUserId: string | null }[];
}
export interface CustomerInput {
  businessName: string; code?: string; groupId?: string | null; priceListId?: string | null; assignedUserId?: string | null; whatsappNumber?: string | null;
  email?: string | null; gstin?: string | null; creditLimit?: number | null; creditPolicy?: 'block' | 'approval' | 'flag' | null; paymentTermsDays?: number | null;
}

/**
 * Everything an app asks of core: other apps' internal APIs (always routed through core, which checks permissions and
 * the tenant's entitlement), event publishing, and its store configuration.
 */
export class CoreClient {
  constructor(private readonly o: CoreClientOptions) {}

  /**
   * Customers, from core. Manifest permissions: core:customers_read for list/get, core:customers_write for create/update.
   * Changes are announced as customer.created / customer.updated events (consume them to keep a local copy current).
   */
  readonly customers = {
    /** `asUser`: made for this person, so only the customers they see come back (N1b: own / team / chain / all, by core). */
    list: (tenantId: string, q: { q?: string; groupId?: string; ids?: string[]; whatsapp?: string; assignedTo?: string; limit?: number; offset?: number } = {}, o: { asUser?: string | null } = {}) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, Array.isArray(v) ? v.join(',') : String(v));
      return this.request<{ data: CoreCustomer[] }>(`/internal/core/customers${p.size ? `?${p}` : ''}`, tenantId, 'GET', undefined, o.asUser ?? undefined).then((r) => r.data);
    },
    /** `asUser`: made for this person: a customer they do not see answers 404. */
    get: (tenantId: string, id: string, o: { asUser?: string | null } = {}) => this.request<CoreCustomer & { group_name?: string | null }>(`/internal/core/customers/${encodeURIComponent(id)}`, tenantId, 'GET', undefined, o.asUser ?? undefined),
    /** Customers by a name or code as people type it, best first (core's similarity search). assignedTo limits to one person's customers. */
    match: (tenantId: string, q: string, o: { assignedTo?: string; limit?: number; asUser?: string | null } = {}) => {
      const p = new URLSearchParams({ q });
      if (o.assignedTo) p.set('assignedTo', o.assignedTo);
      if (o.limit) p.set('limit', String(o.limit));
      return this.request<{ data: (CoreMatch & { code: string; business_name: string })[] }>(`/internal/core/customers/match?${p}`, tenantId, 'GET', undefined, o.asUser ?? undefined).then((r) => r.data);
    },
    create: (tenantId: string, input: CustomerInput, userId?: string) => this.request<CoreCustomer>('/internal/core/customers', tenantId, 'POST', input, userId),
    update: (tenantId: string, id: string, patch: Partial<CustomerInput>, userId?: string) => this.request<CoreCustomer>(`/internal/core/customers/${encodeURIComponent(id)}`, tenantId, 'PATCH', patch, userId)
  };

  /** Products, from core. Permissions: core:products_read for list/get, core:products_write for create/update. Events: product.*. */
  readonly products = {
    list: (tenantId: string, q: { q?: string; active?: boolean; ids?: string[]; skus?: string[]; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, Array.isArray(v) ? v.join(',') : String(v));
      return this.request<{ data: CoreProduct[] }>(`/internal/core/products${p.size ? `?${p}` : ''}`, tenantId, 'GET').then((r) => r.data);
    },
    get: (tenantId: string, id: string) => this.request<CoreProduct>(`/internal/core/products/${encodeURIComponent(id)}`, tenantId, 'GET'),
    /** Active products by a name or SKU as a customer writes it, best first (core's similarity search). */
    match: (tenantId: string, q: string, limit = 3) =>
      this.request<{ data: (CoreMatch & { sku: string; name: string })[] }>(`/internal/core/products/match?${new URLSearchParams({ q, limit: String(limit) })}`, tenantId, 'GET').then((r) => r.data),
    create: (tenantId: string, input: ProductInput, userId?: string) => this.request<CoreProduct>('/internal/core/products', tenantId, 'POST', input, userId),
    update: (tenantId: string, id: string, patch: Partial<Omit<ProductInput, 'sku'>>, userId?: string) => this.request<CoreProduct>(`/internal/core/products/${encodeURIComponent(id)}`, tenantId, 'PATCH', patch, userId)
  };

  /** The workspace's business profile and order settings (permission core:workspace_read). */
  readonly workspace = {
    get: (tenantId: string) => this.request<CoreWorkspace>('/internal/core/workspace', tenantId, 'GET')
  };

  /** Prices for a customer from core's engine (permission core:pricing_read). Always price order lines with this. */
  readonly pricing = {
    quote: (tenantId: string, customerId: string, lines: { productId: string; qty: number }[]) =>
      this.request<{ lines: QuoteLine[] }>('/internal/core/pricing/quote', tenantId, 'POST', { customerId, lines }).then((r) => r.lines)
  };

  /**
   * The workspace's connected accounts of one kind (permission core:payment_connections_read for 'payment',
   * core:whatsapp_connections_read for 'whatsapp'). Fetch when
   * needed, keep only in memory, never log. `id` narrows to one connection (disconnected ones are never returned).
   */
  readonly connections = {
    list: (tenantId: string, kind: 'payment' | 'whatsapp' | 'ai', id?: string, o: { includeErrored?: boolean } = {}) => {
      const p = new URLSearchParams();
      if (id) p.set('id', id);
      if (o.includeErrored) p.set('all', '1');
      return this.request<{ data: CoreConnection[] }>(`/internal/core/connections/${kind}${p.size ? `?${p}` : ''}`, tenantId, 'GET').then((r) => r.data);
    },
    /** AI app: report that the provider rejected a key (status 'error'), or that it works again ('connected'). */
    health: (tenantId: string, id: string, status: 'connected' | 'error', error: string | null) =>
      this.request<{ ok: true }>(`/internal/core/connections/ai/${encodeURIComponent(id)}/health`, tenantId, 'POST', { status, error })
  };

  /**
   * Core's vault (permission core:vault): seal a secret of this app before storing it, open it when it is needed. A sealed
   * value opens only for this app, in this workspace, for the same ref. Keep opened values in memory only; never log them.
   */
  readonly vault = {
    seal: (tenantId: string, ref: string, value: string) => this.request<{ sealed: string }>('/internal/core/vault/seal', tenantId, 'POST', { ref, value }).then((r) => r.sealed),
    open: (tenantId: string, ref: string, sealed: string) => this.request<{ value: string }>('/internal/core/vault/open', tenantId, 'POST', { ref, sealed }).then((r) => r.value)
  };

  /**
   * Tell the workspace's people about something new (permission core:notify): it shows in the bell. `perm` = who may see
   * it; with `allPerm`, only people who have it or `userId`. Same `groupKey` within a day = one notification with a count.
   * `link` is a place in the shell (/app/...). Never put secrets or more than a short preview in it.
   */
  readonly notifications = {
    notify: (tenantId: string, n: { kind: string; title: string; body?: string; link?: string; perm: string; allPerm?: string; userId?: string; groupKey?: string }) =>
      this.request<{ id: string }>('/internal/core/notifications', tenantId, 'POST', n)
  };

  /**
   * The business's team (scope core:team_read, N4): active members with their reporting line and teams, and the teams.
   * For routing leads to a team and escalating up the reporting line. Never anything about other businesses.
   */
  readonly team = {
    list: (tenantId: string) => this.request<CoreTeam>('/internal/core/team', tenantId, 'GET')
  };

  /**
   * Facebook / Instagram lead ads (scope core:facebook_pages, N4): the business connects its Pages with Facebook's own
   * window (core keeps the Page tokens in its vault and receives the lead webhooks); the app asks for the window's link
   * and the list of connected Pages.
   */
  readonly facebookPages = {
    connectUrl: (tenantId: string, userId: string) => this.request<{ url: string | null; available: boolean }>('/internal/core/facebook-pages/connect-url', tenantId, 'GET', undefined, userId),
    list: (tenantId: string) => this.request<{ data: { pageId: string; name: string; status: string; connectedAt: string }[] }>('/internal/core/facebook-pages', tenantId, 'GET'),
    disconnect: (tenantId: string, pageId: string, userId: string) => this.request<{ ok: true }>(`/internal/core/facebook-pages/${encodeURIComponent(pageId)}`, tenantId, 'DELETE', undefined, userId)
  };

  /**
   * Public payment pages (UPI collection): core signs a link for one of the app's payment requests (scope core:pay_links).
   * The token names the workspace and the request and cannot be changed without breaking the signature; the page reads
   * everything else (amount, UPI ID) from the app, never from the link.
   */
  readonly payLinks = {
    sign: (tenantId: string, transactionId: string) =>
      this.request<{ token: string; url: string }>('/internal/core/pay-links', tenantId, 'POST', { transactionId })
  };

  /**
   * N9b External channel (scope core:channel_send): reply on a thread of the business's own messaging tool; core queues it
   * and sends the tool a signed "send this message" webhook. `userId`: the person it is done for (shown in the thread).
   */
  readonly channel = {
    send: (tenantId: string, m: { threadId: string; text: string }, userId?: string) =>
      this.request<{ id: string; status: string }>('/internal/core/channel/send', tenantId, 'POST', m, userId)
  };

  /** Calls another app's internal API, e.g. call('inventory', '/reserve', { tenantId, method: 'POST', body }). */
  call<T = unknown>(targetApp: string, path: string, c: CallOptions): Promise<T> {
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(targetApp)) throw new Error(`bad app slug "${targetApp}"`);
    if (!path.startsWith('/')) throw new Error('path must start with "/"');
    return this.request<T>(`/internal/apps/${targetApp}${path}`, c.tenantId, c.method ?? 'GET', c.body, c.userId);
  }

  /** Hands a batch of one tenant's outbox events to core's event bus. */
  async publishEvents(events: OutgoingEvent[]): Promise<void> {
    const tenants = new Set(events.map((e) => e.tenantId));
    if (tenants.size !== 1) throw new Error('publishEvents takes events of exactly one tenant');
    await this.request('/internal/events', [...tenants][0]!, 'POST', { source: this.o.appSlug, events });
  }

  /** Where this tenant's data for this app lives (core decrypts the credentials from its vault). */
  storeConfig(tenantId: string, o: { move?: string } = {}): Promise<StoreConfig> {
    // with `move`: the store a running move copies into (R9), not the current one
    return this.request<StoreConfig>(`/internal/datastores/${this.o.appSlug}${o.move ? `?move=${encodeURIComponent(o.move)}` : ''}`, tenantId, 'GET');
  }

  private async request<T>(path: string, tenantId: string, method: string, body?: unknown, userId?: string): Promise<T> {
    const token = signToken(this.o.privateKey, { iss: `app:${this.o.appSlug}`, sub: `app:${this.o.appSlug}`, aud: 'core', tid: tenantId, uid: userId });
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.o.coreUrl.replace(/\/$/, '') + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000)
      });
    } catch {
      throw new HttpError(503, 'core_unavailable', 'The platform is not reachable right now. Try again in a moment.');
    }
    const text = await res.text();
    const json = text ? (() => { try { return JSON.parse(text) as unknown; } catch { return undefined; } })() : undefined;
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new HttpError(res.status, err?.code ?? 'upstream_error', err?.message ?? `Request to ${path} failed (${res.status})`);
    }
    return json as T;
  }
}

/** Store resolver backed by core, with a short cache so every request does not ask core again. */
export function coreResolver(client: CoreClient, ttlMs = 30_000): StoreResolver {
  const cache = new Map<string, { at: number; cfg: StoreConfig }>();
  return {
    async resolve(tenantId) {
      const hit = cache.get(tenantId);
      if (hit && Date.now() - hit.at < ttlMs) return hit.cfg;
      const cfg = await client.storeConfig(tenantId);
      cache.set(tenantId, { at: Date.now(), cfg });
      return cfg;
    },
    resolveMove: (tenantId, _slug, moveId) => client.storeConfig(tenantId, { move: moveId }),
    forget: (tenantId) => { cache.delete(tenantId); }
  };
}
