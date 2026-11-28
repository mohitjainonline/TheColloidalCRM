const pillars = [
  {
    title: 'Bring Your Own AI',
    body: 'Connect your own OpenAI, Gemini, Claude or Azure key. You pay the AI provider directly, with no markup from us. Keys stay encrypted on the server and never reach the browser.'
  },
  {
    title: 'Pluggable with your tools',
    body: 'WhatsApp, payment gateway, SMS, email, logistics, accounting and ERP. Keep the accounts you already own and let the CRM be the hub that connects them.'
  },
  {
    title: 'Customer-specific pricing',
    body: 'Every customer and group gets its own negotiated price, applied on the server, never shared with another customer.'
  }
];

export default function Home() {
  return (
    <main>
      <section className="hero">
        <h1>One CRM. Your AI. Your tools.</h1>
        <p>
          Run customers, pricing, WhatsApp orders, invoices and collections from one workspace, and connect the services
          you already pay for.
        </p>
        <a className="btn" href="#pillars">See how it works</a>{" "}<a className="btn" href="/login">Sign in</a>
      </section>
      <section id="pillars" className="grid">
        {pillars.map((p) => (
          <article key={p.title}>
            <h2>{p.title}</h2>
            <p>{p.body}</p>
          </article>
        ))}
      </section>
      <footer>CRM subscription is billed by us. Third-party services are billed directly by their providers.</footer>
    </main>
  );
}
