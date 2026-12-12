import Link from 'next/link';
import { APPS } from '../../site';
import { GUIDES, guide } from '../guides';
import { JsonLd, breadcrumbs, page } from '../../seo';

export const dynamicParams = false;
export function generateStaticParams() { return GUIDES.map((g) => ({ slug: g.slug })); }
const info = (slug: string) => GUIDES.find((g) => g.slug === slug)!;
export function generateMetadata({ params }: { params: { slug: string } }) {
  const g = guide(params.slug);
  return page(`${g.title}: setup guide`, `${info(params.slug).short}. Step-by-step setup guide for One by The Colloidal.`, `/guides/${params.slug}`);
}

export default function Guide({ params }: { params: { slug: string } }) {
  const g = guide(params.slug);
  const app = APPS.find((a) => a.guide === params.slug);
  return (<section className="band"><div className="wrap guide">
    <JsonLd data={breadcrumbs([['Home', '/'], ['Setup guides', '/guides'], [g.title, `/guides/${params.slug}`]])} />
    <nav className="crumbs" aria-label="Breadcrumb"><Link href="/">Home</Link> › <Link href="/guides">Setup guides</Link> › {g.title}</nav>
    <h1>{g.title}</h1>
    {/* our own markdown, from the repository, rendered at build time */}
    <div dangerouslySetInnerHTML={{ __html: g.html }} />
    <p className="note">{app && <>About the app: <Link href={`/apps/${app.slug}`}>{app.name}</Link> · </>}Something not clear? <Link href="/contact">Write to us</Link>.</p>
  </div></section>);
}
