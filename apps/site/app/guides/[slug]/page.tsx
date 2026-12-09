import Link from 'next/link';
import { SITE } from '../../site';
import { GUIDES, guide } from '../guides';

export const dynamicParams = false;
export function generateStaticParams() { return GUIDES.map((g) => ({ slug: g.slug })); }
export function generateMetadata({ params }: { params: { slug: string } }) { return { title: `${guide(params.slug).title} · ${SITE.product}` }; }

export default function Guide({ params }: { params: { slug: string } }) {
  const g = guide(params.slug);
  return (<section className="band"><div className="wrap guide">
    <p><Link href="/guides">← All guides</Link></p>
    <h1>{g.title}</h1>
    {/* our own markdown, from the repository, rendered at build time */}
    <div dangerouslySetInnerHTML={{ __html: g.html }} />
    <p className="note">Something not clear? <Link href="/contact">Write to us</Link>.</p>
  </div></section>);
}
