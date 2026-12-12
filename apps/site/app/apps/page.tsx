import Link from 'next/link';
import { APPS, COMING_SOON, GST_NOTE, SITE } from '../site';
import { JsonLd, breadcrumbs, faqPage, page } from '../seo';

export const metadata = page('Apps and pricing',
  'Prices of every One app: customers, products, billing and inventory with GST invoices, UPI payment collection, WhatsApp orders, AI assistant and webhooks. Free workspace, 14-day trials.', '/apps');

const FAQ: [string, string][] = [
  ['What is free?', 'Your workspace and the App Store are free. You pay only for the apps you add.'],
  ['How does the free trial work?', 'Each app starts with a 14-day free trial. No card is needed to start. Before the trial ends you can add a payment method from the Billing page; without it the app becomes read-only, so you can still see your data.'],
  ['How am I billed?', 'Monthly, per app, through Razorpay (UPI, cards, net banking). Every payment comes with a GST tax invoice. The price of each app is shown in the App Store before you pay.'],
  ['Can I cancel?', 'Yes, at any time from the App Store. A paid app keeps working until the end of the month you paid for. Your data is never deleted when you cancel.'],
  ['Why do some apps come together?', 'Some apps need others to work: Inventory needs Customers and Products; Online payments and WhatsApp Business need Inventory. The App Store adds them together.'],
  ['What about WhatsApp, Razorpay and AI costs?', 'You connect your own accounts. Meta, Razorpay and your AI provider bill you directly for their services; we add no markup. Free UPI collection has no fee at all.']
];

export default function Apps() {
  return (<>
    <JsonLd data={breadcrumbs([['Home', '/'], ['Apps and pricing', '/apps']])} />
    <JsonLd data={faqPage(FAQ)} />
    <section className="hero">
      <div className="wrap">
        <h1>Apps and pricing</h1>
        <p className="lead">Start with an empty, free workspace and add only what you need. Every app is billed monthly and starts with a 14-day free trial.</p>
        <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
      </div>
    </section>
    <section className="band soft">
      <div className="wrap">
        <h2>All apps</h2>
        <div className="cards">{APPS.map((a) => <Link key={a.slug} href={`/apps/${a.slug}`} className="card">
          <div className="ico" aria-hidden="true">{a.icon}</div><h3>{a.name}</h3><p>{a.text}</p>
          <p className="price">₹{a.price}/month + GST · {a.trialDays}-day free trial</p>
          {a.needs && <p className="needs">Needs {a.needs.join(' and ')}</p>}</Link>)}</div>
        <p className="note">{GST_NOTE}</p>
      </div>
    </section>
    <section className="band">
      <div className="wrap">
        <h2>Coming soon</h2>
        <div className="cards">{COMING_SOON.map((c) => <div key={c.name} className="card soon"><div className="ico" aria-hidden="true">{c.icon}</div><h3>{c.name} <span className="tag">Coming soon</span></h3><p>{c.text}</p></div>)}</div>
      </div>
    </section>
    <section className="band soft">
      <div className="wrap">
        <h2>Questions</h2>
        <div className="faq">{FAQ.map(([q, a]) => <div key={q}><h3>{q}</h3><p>{a}</p></div>)}</div>
      </div>
    </section>
  </>);
}
