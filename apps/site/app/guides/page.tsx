import Link from 'next/link';
import { GUIDES, guide } from './guides';
import { JsonLd, breadcrumbs, page } from '../seo';

export const metadata = page('Setup guides',
  'Step-by-step guides for One: your own database or Google Sheet, WhatsApp Business, free UPI and Razorpay payments, the AI assistant and webhooks to Zapier, Make or n8n.', '/guides');

export default function Guides() {
  return (<>
    <JsonLd data={breadcrumbs([['Home', '/'], ['Setup guides', '/guides']])} />
    <section className="hero"><div className="wrap">
      <h1>Setup guides</h1>
      <p className="lead">Step by step: connect your database, WhatsApp, UPI or Razorpay, your AI provider and other tools.</p>
    </div></section>
    <section className="band soft"><div className="wrap">
      <h2>All guides</h2>
      <div className="cards">{GUIDES.map((g) => <Link key={g.slug} href={`/guides/${g.slug}`} className="card"><div className="ico" aria-hidden="true">{g.icon}</div><h3>{guide(g.slug).title}</h3><p>{g.short}</p></Link>)}</div>
      <p style={{ marginTop: 20 }}><Link href="/apps">See all apps and pricing →</Link></p>
    </div></section>
  </>);
}
