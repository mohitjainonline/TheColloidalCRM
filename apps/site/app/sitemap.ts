import type { MetadataRoute } from 'next';
import { APPS, SITE } from './site';
import { GUIDES } from './guides/guides';

export const dynamic = 'force-static';

/** /sitemap.xml, made at build time from the same lists as the pages (a new app or guide appears here by itself). */
export default function sitemap(): MetadataRoute.Sitemap {
  const at = (p: string, priority: number, changeFrequency: 'weekly' | 'monthly' | 'yearly') => ({ url: `${SITE.url}${p}`, priority, changeFrequency });
  return [
    at('', 1, 'weekly'), at('/apps', 0.9, 'weekly'),
    ...APPS.map((a) => at(`/apps/${a.slug}`, 0.8, 'monthly')),
    at('/guides', 0.7, 'weekly'), at('/developers', 0.5, 'monthly'),
    ...GUIDES.map((g) => at(`/guides/${g.slug}`, 0.6, 'monthly')),
    at('/contact', 0.4, 'yearly'), at('/privacy', 0.2, 'yearly'), at('/terms', 0.2, 'yearly'), at('/refunds', 0.2, 'yearly'), at('/dpa', 0.2, 'yearly'), at('/acceptable-use', 0.2, 'yearly'), at('/subprocessors', 0.2, 'yearly')
  ];
}
