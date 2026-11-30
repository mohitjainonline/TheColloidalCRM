import { HttpError, type CoreClient, type QuoteLine } from '@crm/app-sdk';
import { formatScaled, parseScaled } from './money.js';

/**
 * Deterministic WhatsApp ordering bot (commands, no AI yet). It ONLY ever talks for the customer identified by the verified
 * sender number, and ALL prices come from core's pricing engine for THAT customer: nothing typed by the customer is trusted
 * and no other customer's price can be reached from here. Orders are placed in the Inventory app, one per WhatsApp message id.
 */
export interface CartItem { productId: string; sku: string; qty: string }
export interface BotState { cart: CartItem[] }
export const emptyState = (): BotState => ({ cart: [] });

export interface BotInput {
  core: CoreClient;
  tenantId: string;
  currency: string;
  customer: { id: string; business_name: string };
  state: BotState;
  text: string;
  messageId: string;            // inbound wamid, used for idempotent order creation
}
export interface BotOutput { replies: string[]; state: BotState; orderId?: string }

const money = (cur: string, v: string) => `${cur === 'INR' ? '₹' : cur + ' '}${v}`;
type OkQuote = Extract<QuoteLine, { ok: true }>;

const MENU = (name: string) =>
  `Hello ${name}! What would you like to do?\n` +
  '• price <name or sku> – see your prices\n• add <sku> <qty> – add to cart\n• cart – view cart\n• confirm – place the order\n' +
  '• remove <sku> / clear – edit cart\n• status – recent orders\nReply STOP to stop messages.';

const validQty = (s: string | undefined) => (s && /^\d{1,6}(\.\d{1,3})?$/.test(s) && Number(s) > 0 ? s : null);

export async function runBot(i: BotInput): Promise<BotOutput> {
  const { core, tenantId, customer, currency: cur } = i;
  const text = i.text.trim().slice(0, 300);
  const [cmdRaw = '', ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const state: BotState = { cart: [...i.state.cart] };
  const reply = (...r: string[]): BotOutput => ({ replies: r, state });
  const quote = async (productId: string, qty: string) => (await core.pricing.quote(tenantId, customer.id, [{ productId, qty: Number(qty) }]))[0]!;
  const findProduct = async (sku: string) => (await core.products.list(tenantId, { skus: [sku], active: true, limit: 1 }))[0];

  if (['hi', 'hello', 'hey', 'menu', 'help', 'namaste', 'start'].includes(cmd)) return reply(MENU(customer.business_name));

  // ---- price / catalogue search
  if (cmd === 'price' || cmd === 'catalog' || cmd === 'catalogue') {
    const q = args.join(' ').trim();
    if (q.length < 2) return reply('Tell me what to look for, e.g. "price rice".');
    const found = await core.products.list(tenantId, { q, active: true, limit: 5 });
    const lines: string[] = [];
    for (const p of found) {
      const qt = await quote(p.id, p.min_order_qty);
      if (!qt.ok) continue; // excluded / unavailable for this customer: not shown
      lines.push(`${p.sku} – ${p.name}: ${money(cur, qt.unitPrice)}/${p.uom} (+${Number(qt.taxRate)}% GST${qt.priceIncludesTax ? ' incl.' : ''}), min ${Number(p.min_order_qty)}`);
    }
    return reply(lines.length ? `Your prices:\n${lines.join('\n')}\n\nTo order: add <sku> <qty>` : `No products found for "${q}".`);
  }

  // ---- cart editing
  if (cmd === 'add') {
    const [sku, q] = args;
    const qty = validQty(q);
    if (!sku || !qty) return reply('Usage: add <sku> <qty>, e.g. "add RICE-1 10".');
    const p = await findProduct(sku);
    if (!p) return reply(`I couldn't find "${sku}".`);
    const existing = state.cart.find((x) => x.productId === p.id);
    const newQty = formatScaled(parseScaled(existing?.qty ?? '0', 3) + parseScaled(qty, 3), 3);
    const qt = await quote(p.id, newQty);
    if (!qt.ok) return reply(`${p.sku}: ${qt.message}.`);
    if (existing) existing.qty = newQty; else state.cart.push({ productId: p.id, sku: p.sku, qty: newQty });
    return reply(`Added ${Number(qty)} × ${p.name}. Send "cart" to review or "confirm" to order.`);
  }
  if (cmd === 'remove') {
    const sku = args[0]?.toLowerCase();
    state.cart = state.cart.filter((x) => x.sku.toLowerCase() !== sku);
    return reply('Removed. Send "cart" to review.');
  }
  if (cmd === 'clear') { state.cart = []; return reply('Cart cleared.'); }

  if (cmd === 'cart') {
    if (!state.cart.length) return reply('Your cart is empty. Try "price <item>" then "add <sku> <qty>".');
    const quotes = await core.pricing.quote(tenantId, customer.id, state.cart.map((x) => ({ productId: x.productId, qty: Number(x.qty) })));
    const rows: string[] = []; const problems: string[] = []; let total = 0n;
    state.cart.forEach((it, n) => {
      const q = quotes[n]!;
      if (!q.ok) { problems.push(`${it.sku}: ${q.message}`); return; }
      const ok = q as OkQuote;
      total += parseScaled(ok.lineTotal, 2);
      rows.push(`${it.sku} ${Number(it.qty)} × ${money(cur, ok.unitPrice)} = ${money(cur, ok.lineTotal)}`);
    });
    return reply(`Your cart:\n${[...rows, ...problems].join('\n')}\nTotal (incl. GST): ${money(cur, formatScaled(total, 2))}\nSend "confirm" to place the order.`);
  }

  // ---- place the order in the Inventory app (server pricing, stock, credit; one order per WhatsApp message id)
  if (cmd === 'confirm' || cmd === 'order') {
    if (!state.cart.length) return reply('Your cart is empty. Try "price <item>" first.');
    try {
      const { order } = await core.call<{ order: { id: string; order_no: string; status: string; total: string } }>('inventory', '/create_order', { tenantId, method: 'POST', body: {
        customerId: customer.id, lines: state.cart.map((x) => ({ productId: x.productId, qty: Number(x.qty) })), source: 'whatsapp', externalRef: i.messageId } });
      state.cart = [];
      const waiting = order.status === 'pending_approval' ? '\nIt is waiting for approval from our team.' : '';
      return { replies: [`Order ${order.order_no} received ✅\nTotal: ${money(cur, order.total)}${waiting}\nSend "status" to track it.`], state, orderId: order.id };
    } catch (e) {
      if (e instanceof HttpError) {
        // stock and validation problems are explained; anything else (e.g. credit) stays generic: no internal numbers leak
        if (e.code === 'insufficient_stock' || e.status === 400) return reply(`We couldn't place the order: ${e.message}. Please adjust your cart.`);
        return reply("We couldn't place this order right now. Our team will contact you shortly.");
      }
      throw e;
    }
  }

  if (cmd === 'status' || cmd === 'orders') {
    let rows: { order_no: string; status: string; total: string }[];
    try { rows = (await core.call<{ data: { order_no: string; status: string; total: string }[] }>('inventory', '/recent_orders', { tenantId, method: 'POST', body: { customerId: customer.id, limit: 3 } })).data; }
    catch (e) { if (e instanceof HttpError) return reply("We couldn't look up your orders right now. Please try again later."); throw e; }
    return reply(rows.length ? `Recent orders:\n${rows.map((r) => `${r.order_no}: ${r.status.replace('_', ' ')} – ${money(cur, r.total)}`).join('\n')}` : 'You have no orders yet.');
  }

  return reply("Sorry, I didn't understand that.\n" + MENU(customer.business_name));
}
