import type { Metadata } from 'next';
import { APPS, DEFAULT_DESCRIPTION, SITE, type SiteApp } from './site';

/**
 * Search and link-preview helpers (P41). Every page sets its own title, description and canonical address through
 * page(); structured data (schema.org JSON-LD) is made from site.ts, so it always says what the page says.
 */
export const OG_IMAGE = { url: '/og.png', width: 1200, height: 630, alt: `${SITE.product} ${SITE.byline}: CRM, billing and WhatsApp orders for Indian B2B businesses` };

export function page(title: string, description: string, path: string): Metadata {
  const full = path === '/' ? title : `${title} · ${SITE.product}`;
  return {
    title: full, description,
    alternates: { canonical: path },
    openGraph: { title: full, description, url: path, siteName: `${SITE.product} ${SITE.byline}`, type: 'website', locale: 'en_IN', images: [OG_IMAGE] },
    twitter: { card: 'summary_large_image', title: full, description, images: [OG_IMAGE.url] }
  };
}

/** `<script type="application/ld+json">`; `<` is escaped so text can never close the script tag. */
export function JsonLd({ data }: { data: unknown }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }} />;
}

const abs = (p: string) => `${SITE.url}${p === '/' ? '' : p}`;

export const organization = {
  '@context': 'https://schema.org', '@type': 'Organization', '@id': `${SITE.url}/#org`,
  name: SITE.company, url: SITE.url, logo: `${SITE.url}/one-app-icon-1024.png`, email: SITE.email, telephone: SITE.phone,
  address: { '@type': 'PostalAddress', streetAddress: 'C-5 and 6, Vikas Enclave, Vikas Nagar, Uttam Nagar', addressLocality: 'New Delhi', addressRegion: 'Delhi', postalCode: '110059', addressCountry: 'IN' },
  contactPoint: { '@type': 'ContactPoint', contactType: 'customer support', email: SITE.email, telephone: SITE.phone, areaServed: 'IN', availableLanguage: ['English', 'Hindi'] }
};

const offer = (a: SiteApp) => ({ '@type': 'Offer', name: a.name, price: String(a.price), priceCurrency: 'INR', url: abs(`/apps/${a.slug}`),
  priceSpecification: { '@type': 'UnitPriceSpecification', price: String(a.price), priceCurrency: 'INR', unitText: 'MONTH', valueAddedTaxIncluded: false } });

/** The product as a whole: a free workspace plus the monthly apps. */
export const software = {
  '@context': 'https://schema.org', '@type': 'SoftwareApplication', '@id': `${SITE.url}/#one`,
  name: SITE.product, alternateName: `${SITE.product} ${SITE.byline}`, url: SITE.url, applicationCategory: 'BusinessApplication', operatingSystem: 'Web browser',
  description: DEFAULT_DESCRIPTION, publisher: { '@id': `${SITE.url}/#org` }, inLanguage: 'en-IN',
  offers: [{ '@type': 'Offer', name: 'Workspace', price: '0', priceCurrency: 'INR', url: abs('/apps') }, ...APPS.map(offer)]
};

export const appSoftware = (a: SiteApp) => ({
  '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: `${SITE.product} ${a.name}`, url: abs(`/apps/${a.slug}`),
  applicationCategory: 'BusinessApplication', operatingSystem: 'Web browser', description: a.seoDescription,
  isPartOf: { '@id': `${SITE.url}/#one` }, publisher: { '@id': `${SITE.url}/#org` }, offers: offer(a)
});

export const faqPage = (items: [string, string][]) => ({
  '@context': 'https://schema.org', '@type': 'FAQPage',
  mainEntity: items.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } }))
});

export const breadcrumbs = (items: [string, string][]) => ({
  '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: abs(path) }))
});
