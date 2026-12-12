import type { MetadataRoute } from 'next';
import { SITE } from './site';

export const dynamic = 'force-static';

/** /robots.txt: the whole public site may be crawled; the app (one.thecolloidal.com) is a different host. */
export default function robots(): MetadataRoute.Robots {
  return { rules: [{ userAgent: '*', allow: '/' }], sitemap: `${SITE.url}/sitemap.xml` };
}
