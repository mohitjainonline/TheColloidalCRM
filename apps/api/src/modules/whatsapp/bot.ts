import type { PoolClient } from 'pg';
import { AppError } from '@crm/shared';
import { quoteLine } from '../pricing/service.js';
import type { PriceQuote } from '../pricing/engine.js';
import { formatScaled, parseScaled } from '../pricing/money.js';
import { createOrder } from '../orders/service.js';

/**
 * Deterministic WhatsApp ordering bot (commands, no AI yet). It ONLY ever talks to the customer identified by the
 * verified sender number, and ALL prices come from quoteLine() for THAT customer: nothing typed by the customer is trusted
 * and no other customer's price can be reached from here. An AI layer can later translate free text into these same commands.
 */
export interface CartItem { productId: string; sku: string; qty: string }
export interface BotState { cart: CartItem[] }
export const emptyState = (): BotState => ({ cart: [] });

export interface BotInput {
  c: PoolClient;
  tenantId: string;
  customer: { id: string; business_name: string };
  state: BotState;
  text: string;
  messageId: string;            // inbound wamid, used for idempotent order creation
}
export interface BotOutput { replies: string[]; state: BotState; orderId?: string }

const money = (cur: string, v: string) => `${cur === 'INR' ? '₹' : cur + ' '}${v}`;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => '\\' + m);

const MENU = (name: string) =>
  `Hello ${name}! What would you like to do?\n` +
  '• price <name or sku> – see your prices\n• add <sku> <qty> – add to cart\n• cart – view cart\n• confirm – place the order\n' +
  '• remove <sku> / clear – edit cart\n• status – recent orders\nReply STOP to stop messages.';

async function currencyOf(c: PoolClient, tenantId: string): Promise<string> {
  return (await c.query<{ currency: string }>('SELECT currency FROM tenants WHERE id=$1', [tenantId])).rows[0]!.currency;
}

async function findProduct(c: PoolClient, sku: string) {
  return (await c.query<{ id: string; sku: string; name: string; uom: string; min_order_qty: string }>(
    `SELECT id, sku, name, uom, min_order_qty::text FROM products WHERE lower(sku)=lower($1) AND deleted_at IS NULL AND is_active`, [sku])).rows[0];
}

const validQty = (s: string | undefined) => (s && /^\d{1,6}(\.\d{1,3})?$/.test(s) && Number(s) > 0 ? s : null);

export async function runBot(i: BotInput): Promise<BotOutput> {
  const { c, tenantId, customer } = i;
  const text = i.text.trim().slice(0, 300);
  const [cmdRaw = '', ...args] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const state: BotState = { cart: [...i.state.cart] };
  const cur = await currencyOf(c, tenantId);
  const reply = (...r: string[]): BotOutput => ({ replies: r, state });

  if (['hi', 'hello', 'hey', 'menu', 'help', 'namaste', 'start'].includes(cmd)) return reply(MENU(customer.business_name));

  // ---- price / catalogue search
  if (cmd === 'price' || cmd === 'catalog' || cmd === 'catalogue') {
    const q = args.join(' ').trim();
    if (q.length < 2) return reply('Tell me what to look for, e.g. "price rice".');
    const found = (await c.query<{ id: string; sku: string; name: string; uom: string; min_order_qty: string }>(
      `SELECT id, sku, name, uom, min_order_qty::text FROM products
        WHERE deleted_at IS NULL AND is_active AND (name ILIKE '%' || $1 || '%' ESCAPE '\\' OR sku ILIKE $1 || '%' ESCAPE '\\')
        ORDER BY name LIMIT 5`, [escapeLike(q)])).rows;
    const lines: string[] = [];
    for (const p of found) {
      const quote = await quoteLine(c, customer.id, p.id, p.min_order_qty);
      if (!quote.ok) continue; // excluded / unavailable for this customer: not shown
      lines.push(`${p.sku} – ${p.name}: ${money(cur, quote.unitPrice)}/${p.uom} (+${Number(quote.taxRate)}% GST${quote.priceIncludesTax ? ' incl.' : ''}), min ${Number(p.min_order_qty)}`);
    }
    return reply(lines.length ? `Your prices:\n${lines.join('\n')}\n\nTo order: add <sku> <qty>` : `No products found for "${q}".`);
  }

  // ---- cart editing
  if (cmd === 'add') {
    const [sku, q] = args;
    const qty = validQty(q);
    if (!sku || !qty) return reply('Usage: add <sku> <qty>, e.g. "add RICE-1 10".');
    const p = await findProduct(c, sku);
    if (!p) return reply(`I couldn't find "${sku}".`);
    const existing = state.cart.find((x) => x.productId === p.id);
    const newQty = formatScaled(parseScaled(existing?.qty ?? '0', 3) + parseScaled(qty, 3), 3);
    const quote = await quoteLine(c, customer.id, p.id, newQty);
    if (!quote.ok) return reply(`${p.sku}: ${quote.message}.`);
    if (existing) existing.qty = newQty; else state.cart.push({ productId: p.id, sku: p.sku, qty: newQty });
    return reply(`Added ${Number(qty)} × ${p.name}. Send "cart" to review or "confirm" to order.`);
  }
  if (cmd === 'remove') {
    const sku = args[0]?.toLowerCase();
    state.cart = state.cart.filter((x) => x.sku.toLowerCase() !== sku);
    return reply('Removed. Send "cart" to review.');
  }
  if (cmd === 'clear') { state.cart = []; return reply('Cart cleared.'); }

  const priceCart = async () => {
    const quotes: PriceQuote[] = [];
    const problems: string[] = [];
    for (const it of state.cart) {
      const q = await quoteLine(c, customer.id, it.productId, it.qty);
      if (q.ok) quotes.push(q); else problems.push(`${it.sku}: ${q.message}`);
    }
    return { quotes, problems };
  };

  if (cmd === 'cart') {
    if (!state.cart.length) return reply('Your cart is empty. Try "price <item>" then "add <sku> <qty>".');
    const { quotes, problems } = await priceCart();
    const total = quotes.reduce((t, q) => t + parseScaled(q.lineTotal, 2), 0n);
    const rows = quotes.map((q) => `${q.sku} ${Number(q.qty)} × ${money(cur, q.unitPrice)} = ${money(cur, q.lineTotal)}`);
    return reply(`Your cart:\n${[...rows, ...problems].join('\n')}\nTotal (incl. GST): ${money(cur, formatScaled(total, 2))}\nSend "confirm" to place the order.`);
  }

  // ---- place the order (same createOrder as the CRM: server pricing, stock, credit, idempotency)
  if (cmd === 'confirm' || cmd === 'order') {
    if (!state.cart.length) return reply('Your cart is empty. Try "price <item>" first.');
    await c.query('SAVEPOINT wa_order'); // a refused order must not roll back the conversation log itself
    try {
      const { order } = await createOrder(
        c, { tenantId, userId: null, perms: ['customer.all'] },
        { customerId: customer.id, lines: state.cart.map((x) => ({ productId: x.productId, qty: x.qty })), source: 'whatsapp', externalRef: i.messageId },
        `wa:${i.messageId}`);
      await c.query('RELEASE SAVEPOINT wa_order');
      state.cart = [];
      const waiting = order.status === 'pending_approval' ? '\nIt is waiting for approval from our team.' : '';
      return { replies: [`Order ${order.order_no} received ✅\nTotal: ${money(cur, order.total)}${waiting}\nSend "status" to track it.`], state, orderId: order.id };
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT wa_order');
      if (e instanceof AppError) {
        if (e.code === 'insufficient_stock' || e.status === 400) return reply(`We couldn't place the order: ${e.message}. Please adjust your cart.`);
        return reply("We couldn't place this order right now. Our team will contact you shortly.");
      }
      throw e;
    }
  }

  if (cmd === 'status' || cmd === 'orders') {
    const rows = (await c.query<{ order_no: string; status: string; total: string }>(
      `SELECT order_no, status, total::text FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 3`, [customer.id])).rows;
    return reply(rows.length ? `Recent orders:\n${rows.map((r) => `${r.order_no}: ${r.status.replace('_', ' ')} – ${money(cur, r.total)}`).join('\n')}` : 'You have no orders yet.');
  }

  return reply("Sorry, I didn't understand that.\n" + MENU(customer.business_name));
}
