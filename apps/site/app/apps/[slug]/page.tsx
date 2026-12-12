import Link from 'next/link';
import { APPS, GST_NOTE, SITE } from '../../site';
import { GUIDES, guide } from '../../guides/guides';
import { JsonLd, appSoftware, breadcrumbs, page } from '../../seo';

export const dynamicParams = false;
export function generateStaticParams() { return APPS.map((a) => ({ slug: a.slug })); }
const app = (slug: string) => APPS.find((a) => a.slug === slug)!;
export function generateMetadata({ params }: { params: { slug: string } }) {
  const a = app(params.slug);
  return page(a.seoTitle, a.seoDescription, `/apps/${a.slug}`);
}

/** One page per app (P41): what it does today, price, what it needs, and its setup guide. */
export default function AppPage({ params }: { params: { slug: string } }) {
  const a = app(params.slug);
  const g = a.guide && GUIDES.some((x) => x.slug === a.guide) ? { slug: a.guide, title: guide(a.guide).title } : null;
  const others = APPS.filter((x) => x.slug !== a.slug);
  return (<>
    <JsonLd data={appSoftware(a)} />
    <JsonLd data={breadcrumbs([['Home', '/'], ['Apps and pricing', '/apps'], [a.name, `/apps/${a.slug}`]])} />
    <section className="hero">
      <div className="wrap">
        <nav className="crumbs" aria-label="Breadcrumb"><Link href="/">Home</Link> › <Link href="/apps">Apps and pricing</Link> › {a.name}</nav>
        <h1><span aria-hidden="true">{a.icon}</span> {a.name}</h1>
        <p className="lead"><b>{a.seoTitle}.</b> {a.text}</p>
        <div className="cta">
          <a className="btn primary" href={`${SITE.appUrl}/login`}>Start the {a.trialDays}-day free trial</a>
          {g && <Link className="btn" href={`/guides/${g.slug}`}>Setup guide</Link>}
        </div>
        <p className="note">₹{a.price}/month + GST{a.needs ? ` · needs ${a.needs.join(' and ')} (added together)` : ''}. No card needed to start.</p>
      </div>
    </section>
    <section className="band soft">
      <div className="wrap">
        <h2>What you get</h2>
        <ul className="ticks">{a.features.map((f) => <li key={f}>{f}</li>)}</ul>
        {a.rollingOut && <><h3>Rolling out</h3><ul className="soonlist">{a.rollingOut.map((f) => <li key={f}>{f}</li>)}</ul></>}
        <p className="note">{GST_NOTE}</p>
      </div>
    </section>
    <section className="band">
      <div className="wrap">
        <h2>More apps</h2>
        <div className="cards">{others.map((o) => <Link key={o.slug} href={`/apps/${o.slug}`} className="card"><div className="ico" aria-hidden="true">{o.icon}</div><h3>{o.name}</h3><p>{o.tagline}</p></Link>)}</div>
        <p style={{ marginTop: 20 }}>{g ? <>Step by step: <Link href={`/guides/${g.slug}`}>{g.title} setup guide</Link> · </> : null}<Link href="/guides">All setup guides</Link></p>
      </div>
    </section>
  </>);
}
