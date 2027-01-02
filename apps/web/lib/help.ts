/**
 * N15 "?" Help: which guide (and which section of it) belongs to the page the person is on. The guides themselves are in
 * guides.generated.ts (from docs/guides, team parts removed), loaded only when the panel opens.
 * An app shown in a frame (/app/x/<slug>/...) has its own guide; core pages point at "Getting started" sections.
 */
export interface HelpTarget { slug: string; section?: string }

/** An app's guide (slug → guide file). Apps without their own guide use a "Getting started" section. */
export const APP_GUIDE: Record<string, HelpTarget> = {
  whatsapp: { slug: 'whatsapp' }, payments: { slug: 'online-payments' }, ai: { slug: 'ai-assistant' }, webhooks: { slug: 'connect-other-tools' },
  leads: { slug: 'leads' }, marketing: { slug: 'marketing' }, email: { slug: 'email' }, helpdesk: { slug: 'helpdesk' }, fieldsales: { slug: 'fieldsales' }, accounts: { slug: 'accounts' },
  inventory: { slug: 'getting-started', section: '4-orders-and-invoices' },
  customers: { slug: 'getting-started', section: '3-customers-and-products' }, products: { slug: 'getting-started', section: '3-customers-and-products' }
};

export function helpFor(pathname: string, hash = ''): HelpTarget {
  const x = /^\/app\/x\/([a-z0-9-]+)/.exec(pathname);
  if (x) return APP_GUIDE[x[1]!] ?? { slug: 'getting-started' };
  const h = hash.replace(/^#/, '');
  if (pathname.startsWith('/app/settings')) {
    if (h === 'data') return { slug: 'your-database' };
    if (h === 'team' || h === 'teams' || h === 'roles') return { slug: 'team' };
    if (h === 'phone') return { slug: 'mobile-app', section: '1-turn-call-tracking-on-admin-once' };
    return { slug: 'getting-started', section: '1-business-details' };
  }
  if (pathname.startsWith('/app/customers') || pathname.startsWith('/app/products')) return { slug: 'getting-started', section: '3-customers-and-products' };
  if (pathname.startsWith('/app/apps')) return { slug: 'getting-started', section: '2-choose-your-apps' };
  if (pathname.startsWith('/app/assistant')) return { slug: 'ai-assistant' };
  if (pathname.startsWith('/app/calls')) return { slug: 'mobile-app', section: '4-using-it' };
  if (pathname.startsWith('/app/phone')) return { slug: 'mobile-app', section: '3-your-permission-consent-screen' };
  if (pathname.startsWith('/app/tools')) return { slug: 'connect-other-tools' };
  if (pathname.startsWith('/app/chats')) return { slug: 'whatsapp' };
  if (pathname.startsWith('/app/billing')) return { slug: 'getting-started', section: '2-choose-your-apps' };
  if (pathname.startsWith('/app/feedback')) return { slug: 'feedback' };
  return { slug: 'getting-started' };
}
