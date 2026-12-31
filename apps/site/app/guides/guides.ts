import { readFileSync } from 'node:fs';
import path from 'node:path';
import { marked } from 'marked';

/**
 * The setup guides (P32): the same markdown files the team keeps in docs/guides, turned into pages at build time.
 * Parts only for the One team are wrapped in <!-- team --> … <!-- /team --> and never published.
 */
export const GUIDES = [
  { slug: 'getting-started', icon: '🚀', short: 'The first steps: business details, apps, customers and products, UPI, WhatsApp, team, AI' },
  { slug: 'your-database', icon: '🗄️', short: 'Where your data is kept: our database, your own PostgreSQL, MySQL, SQL Server or MongoDB, moving everything' },
  { slug: 'google-sheets', icon: '📊', short: 'Keep an app\'s data in a Google Sheet in your own Drive' },
  { slug: 'whatsapp', icon: '💬', short: 'Connect your WhatsApp Business number; customers order by chat' },
  { slug: 'online-payments', icon: '💳', short: 'Free UPI to your own UPI ID (QR, pay page, UTR check) or Razorpay payment links' },
  { slug: 'ai-assistant', icon: '✨', short: 'Bring your own AI key: questions, order drafts' },
  { slug: 'connect-other-tools', icon: '🔌', short: 'Zapier, Make, n8n or your own server: signed webhooks' },
  { slug: 'leads', icon: '🎯', short: 'Enquiries from every source: webhook, website form, CSV, WhatsApp, email, IndiaMART; rules and follow-ups' },
  { slug: 'marketing', icon: '📣', short: 'Segments of customers or leads, WhatsApp and email campaigns, results and AI text' },
  { slug: 'email', icon: '✉️', short: 'Connect your business mailbox; replies, templates and AI drafts next to your customers' },
  { slug: 'helpdesk', icon: '🎫', short: 'Customer tickets from WhatsApp, email and your website, with SLAs and ratings.' },
  { slug: 'workflow', icon: '⚙️', short: 'When this happens, do that: reminders, rating requests, lead follow-ups and auto replies.' },
  { slug: 'feedback', icon: '💬', short: 'Tell us about a problem or an idea from inside One, and vote on ideas.' },
  { slug: 'fieldsales', icon: '🛵', short: 'Beats, shop check-ins, orders and collections from the salesman\'s phone.' },
  { slug: 'accounts', icon: '📒', short: 'Automatic books, expenses, P&L, balance sheet, GSTR-1 and GSTR-3B.' },
  { slug: 'einvoice', icon: '🧾', short: 'GST e-invoice through the free government portal: JSON export, IRN and QR import.' },
  { slug: 'tally', icon: '📤', short: 'Export invoices, credit notes and payments to Tally Prime.' },
  { slug: 'ai-operator', icon: '🤖', short: 'Tell One what to do in plain words; you confirm money and bulk actions.' },
  { slug: 'mcp', icon: '🔗', short: 'Use One from Claude or ChatGPT with the One connector.' },
  { slug: 'team', icon: '👥', short: 'Add your staff: email or employee code + PIN, roles, inactive when they leave' }
] as const;

const DIR = path.resolve(process.cwd(), '../../docs/guides');

export function publicMarkdown(md: string): string {
  const out = md.replace(/<!--\s*team\s*-->[\s\S]*?<!--\s*\/team\s*-->\n?/g, '');
  if (/<!--\s*\/?team/.test(out)) throw new Error('unbalanced team marker in a guide');   // never publish half a team section
  // the build stops if something that belongs to the team slipped outside the markers
  const leak = /\/data\/|crm\.env|backup-secrets|For the One team|_SECRET\b|_CLIENT_ID\b|VERIFY_TOKEN/.exec(out);
  if (leak) throw new Error(`guide text meant for the team would be published: "${leak[0]}" (wrap it in <!-- team --> … <!-- /team -->)`);
  return out;
}

export function guide(slug: string): { title: string; html: string } {
  const md = publicMarkdown(readFileSync(path.join(DIR, `${slug}.md`), 'utf8'));
  const h1 = /^# (.+)$/m.exec(md);
  const title = (h1?.[1] ?? slug).replace(/: setup guide.*$/i, '').trim();
  const body = md.replace(/^# .+\n/m, '')
    .replace(/\]\(([a-z0-9-]+)\.md(#[^)]*)?\)/g, (_m, s: string, h = '') => `](/guides/${s}${h})`);   // links between guides
  return { title, html: marked.parse(body, { async: false, gfm: true }) };
}
