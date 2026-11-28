import { APPS, SITE } from '../site';

export const metadata = { title: `Apps and pricing · ${SITE.product}` };

const FAQ = [
  ['What is free?', 'Your workspace, logins for your team and the App Store are free. You pay only for the apps you add.'],
  ['How does the free trial work?', 'Each app starts with a free trial. No card is needed to start. Before the trial ends you can add a payment method from the Billing page; without it the app becomes read-only, so you can still see your data.'],
  ['How am I billed?', 'Monthly, per app, through Razorpay (UPI, cards, net banking). Every payment comes with a GST tax invoice. The price of each app is shown in the App Store before you pay.'],
  ['Can I cancel?', 'Yes, at any time from the App Store. A paid app keeps working until the end of the month you paid for. Your data is never deleted when you cancel.'],
  ['Why do some apps come together?', 'Some apps need others to work: Orders needs Customers and Products, Invoices needs Orders. The App Store adds them together.'],
  ['What about WhatsApp, Razorpay and AI costs?', 'You connect your own accounts. Meta, Razorpay and your AI provider bill you directly for their services; we add no markup.']
];

export default function Apps() {
  return (<>
    <section className="hero">
      <div className="wrap">
        <h1>Apps and pricing</h1>
        <p className="lead">Start with an empty, free workspace and add only what you need. Every app is billed monthly and starts with a free trial.</p>
        <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
      </div>
    </section>
    <section className="band soft">
      <div className="wrap">
        <div className="cards">{APPS.map((a) => <div key={a.name} className="card"><div className="ico">{a.icon}</div><h3>{a.name}</h3><p>{a.text}</p></div>)}</div>
        <p className="note">Prices are monthly per app, plus 18% GST, and are shown in the App Store before you pay.</p>
      </div>
    </section>
    <section className="band">
      <div className="wrap">
        <h2>Questions</h2>
        {FAQ.map(([q, a]) => <div key={q} style={{ marginBottom: 18 }}><h3 style={{ margin: '0 0 4px', fontSize: '1.05rem' }}>{q}</h3><p style={{ margin: 0, color: 'var(--muted)' }}>{a}</p></div>)}
      </div>
    </section>
  </>);
}
