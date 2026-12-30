import Link from 'next/link';
import { APPS, COMING_SOON, DATA_CHOICES, DEFAULT_DESCRIPTION, FAQ, SITE } from './site';
import { JsonLd, faqPage, organization, page, software } from './seo';

export const metadata = page(`${SITE.product}: CRM, billing and WhatsApp orders for distributors`, DEFAULT_DESCRIPTION, '/');

const WHY = [
  { icon: '💬', title: 'Orders on WhatsApp', text: 'Customers order from your own WhatsApp Business number. Prices, stock and credit limits are checked the same way as orders taken in the office.' },
  { icon: '💳', title: 'Free UPI collection', text: 'Send a UPI request with every invoice: a pay page with QR, straight into your own UPI ID. No gateway fee. Check the UTR and the invoice is paid.' },
  { icon: '🧾', title: 'Built for Indian B2B', text: 'GST invoices with CGST, SGST or IGST worked out for you, customer-wise prices, credit limits and outstanding balances.' },
  { icon: '🧩', title: 'Pay only for what you use', text: 'Your workspace starts empty and free. Add the apps your business needs, one by one, and turn any of them off when you like. Your data stays.' },
  { icon: '🗄️', title: 'Your data, your choice', text: 'Keep each app\'s data with us, in your own PostgreSQL, MySQL, SQL Server or MongoDB database, or in a Google Sheet in your Drive. One choice for the whole business; move everything any time.' },
  { icon: '👨‍👩‍👧', title: 'Your team, your rules', text: 'Add staff with their own role and rights, a reporting line (agent, team lead, manager) and teams. You decide who sees what: only their own customers, their team\'s, everyone below them, or all. Staff without email log in with an employee code and PIN.' },
  { icon: '✨', title: 'Your own AI', text: 'Connect your own AI with one button (OpenRouter) or your own key. Ask "Sharma ka balance?" or turn a message into an order draft. No markup on AI.' }
];

export default function Home() {
  return (<>
    <JsonLd data={organization} />
    <JsonLd data={software} />
    <JsonLd data={faqPage(FAQ)} />
    <section className="hero">
      <div className="wrap">
        <h1>CRM, billing and WhatsApp orders for distributors and wholesalers.</h1>
        <p className="lead">Customers and their prices, orders, GST invoices, free UPI payment collection and WhatsApp ordering on your own number, in one place. Start free and add apps as your business grows.</p>
        <div className="cta">
          <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
          <Link className="btn" href="/apps">See apps and pricing</Link>
        </div>
        <p className="note">Free workspace. Every app comes with a 14-day free trial; no card needed to start.</p>
      </div>
    </section>

    <section className="band soft">
      <div className="wrap">
        <h2>Why businesses choose One</h2>
        <p className="sub">Simple to start, built around how Indian distributors, wholesalers and manufacturers actually sell.</p>
        <div className="cards">{WHY.map((w) => <div key={w.title} className="card"><div className="ico" aria-hidden="true">{w.icon}</div><h3>{w.title}</h3><p>{w.text}</p></div>)}</div>
      </div>
    </section>

    <section className="band">
      <div className="wrap">
        <h2>Apps you can add</h2>
        <p className="sub">Each app is a monthly subscription with a free trial. Apps that depend on each other are added together.</p>
        <div className="cards">{APPS.map((a) => <Link key={a.slug} href={`/apps/${a.slug}`} className="card"><div className="ico" aria-hidden="true">{a.icon}</div><h3>{a.name}</h3><p>{a.text}</p><p className="price">₹{a.price}/month + GST</p></Link>)}</div>
        <p style={{ marginTop: 20 }}><Link href="/apps">Compare apps and pricing →</Link></p>
      </div>
    </section>

    <section className="band soft">
      <div className="wrap">
        <h2>Where your data is kept</h2>
        <p className="sub">You choose, for every app. <Link href="/guides/your-database">Read the database guide</Link>.</p>
        <div className="cards">{DATA_CHOICES.map((d) => <div key={d.name} className="card"><div className="ico" aria-hidden="true">{d.icon}</div><h3>{d.name}</h3><p>{d.text}</p></div>)}</div>
      </div>
    </section>

    <section className="band">
      <div className="wrap">
        <h2>Get started in three steps</h2>
        <ol className="steps">
          <li><b>Create your free workspace</b> with your email or Google account.</li>
          <li><b>Add Customers and Products</b> from the App Store; each starts with a free trial.</li>
          <li><b>Take your first order</b> and send a GST invoice with a UPI request. Add WhatsApp or AI when you are ready.</li>
        </ol>
        <p style={{ marginTop: 20 }}><a className="btn primary" href={`${SITE.appUrl}/login`}>Create your workspace</a> <Link className="btn" href="/guides">Setup guides</Link></p>
      </div>
    </section>

    <section className="band soft">
      <div className="wrap">
        <h2>Coming soon</h2>
        <p className="sub">Being built now. Not available yet.</p>
        <div className="cards">{COMING_SOON.map((c) => <div key={c.name} className="card soon"><div className="ico" aria-hidden="true">{c.icon}</div><h3>{c.name} <span className="tag">Coming soon</span></h3><p>{c.text}</p></div>)}</div>
      </div>
    </section>

    <section className="band">
      <div className="wrap">
        <h2>Questions</h2>
        <div className="faq">{FAQ.map(([q, a]) => <div key={q}><h3>{q}</h3><p>{a}</p></div>)}</div>
      </div>
    </section>
  </>);
}
