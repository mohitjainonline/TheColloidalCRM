import Link from 'next/link';
import { SITE } from '../site';
import { GUIDES, guide } from './guides';

export const metadata = { title: `Setup guides · ${SITE.product}` };

export default function Guides() {
  return (<>
    <section className="hero"><div className="wrap">
      <h1>Setup guides</h1>
      <p className="lead">Step by step: connect your database, WhatsApp, Razorpay, your AI provider and other tools.</p>
    </div></section>
    <section className="band soft"><div className="wrap">
      <div className="cards">{GUIDES.map((g) => <Link key={g.slug} href={`/guides/${g.slug}`} className="card"><div className="ico">{g.icon}</div><h3>{guide(g.slug).title}</h3><p>{g.short}</p></Link>)}</div>
    </div></section>
  </>);
}
