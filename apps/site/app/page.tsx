import Link from 'next/link';
import { APPS, SITE } from './site';

const WHY = [
  { icon: '🧩', title: 'Pay only for what you use', text: 'Your workspace starts empty and free. Add the apps your business needs, one by one, and turn any of them off when you like. Your data stays.' },
  { icon: '✨', title: 'Bring your own AI', text: 'Use your own OpenAI, Claude, Gemini or Azure key. The AI provider bills you directly, and we add no markup. Keys are stored encrypted.' },
  { icon: '💬', title: 'Orders on WhatsApp', text: 'Customers order from your own WhatsApp Business number. Prices, stock and credit limits are checked the same way as orders taken in the office.' },
  { icon: '🗄️', title: 'Your data, your database', text: 'Keep your business data in your own PostgreSQL database if you want, or let us host it for you. Export everything at any time.' },
  { icon: '🧾', title: 'Built for Indian B2B', text: 'GST invoices with CGST, SGST or IGST worked out for you, customer-specific prices, credit limits and outstanding balances.' },
  { icon: '🔌', title: 'Works with your tools', text: 'Connect Razorpay, Cashfree or PayU, WhatsApp and your AI provider with your own accounts, and send events to Zapier, Make or n8n.' }
];

export default function Home() {
  return (<>
    <section className="hero">
      <div className="wrap">
        <h1>The CRM for wholesale and B2B businesses that grows with you.</h1>
        <p className="lead">Customers, prices, orders, GST invoices and payments in one place, plus WhatsApp ordering and an AI assistant when you need them. Start free and add apps as your business grows.</p>
        <div className="cta">
          <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
          <Link className="btn" href="/apps">See the apps</Link>
        </div>
        <p className="note">Free workspace. Every app comes with a free trial; no card needed to start.</p>
      </div>
    </section>

    <section className="band soft">
      <div className="wrap">
        <h2>Why businesses choose it</h2>
        <p className="sub">Simple to start, built around how Indian distributors, wholesalers and manufacturers actually sell.</p>
        <div className="cards">{WHY.map((w) => <div key={w.title} className="card"><div className="ico">{w.icon}</div><h3>{w.title}</h3><p>{w.text}</p></div>)}</div>
      </div>
    </section>

    <section className="band">
      <div className="wrap">
        <h2>Apps you can add</h2>
        <p className="sub">Each app is a monthly subscription with a free trial. Apps that depend on each other are added together.</p>
        <div className="cards">{APPS.map((a) => <div key={a.name} className="card"><div className="ico">{a.icon}</div><h3>{a.name}</h3><p>{a.text}</p></div>)}</div>
        <p style={{ marginTop: 20 }}><Link href="/apps">Apps and pricing →</Link></p>
      </div>
    </section>

    <section className="band soft">
      <div className="wrap">
        <h2>Get started in three steps</h2>
        <ol className="steps">
          <li><b>Create your free workspace</b> with your email.</li>
          <li><b>Add Customers and Products</b> from the App Store; each starts with a free trial.</li>
          <li><b>Take your first order</b> and send a GST invoice. Add WhatsApp, payments or AI when you are ready.</li>
        </ol>
        <p style={{ marginTop: 20 }}><a className="btn primary" href={`${SITE.appUrl}/login`}>Create your workspace</a></p>
      </div>
    </section>
  </>);
}
