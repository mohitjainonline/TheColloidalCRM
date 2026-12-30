import type { ReactNode } from 'react';
import Link from 'next/link';
import type { Metadata, Viewport } from 'next';
import { APPS, DEFAULT_DESCRIPTION, SITE } from './site';
import { OG_IMAGE } from './seo';
import './site.css';

export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: `${SITE.product}: CRM, billing and WhatsApp orders for distributors`,
  description: DEFAULT_DESCRIPTION,
  applicationName: SITE.product,
  icons: { icon: '/one-app-icon-1024.png', apple: '/one-app-icon-1024.png' },
  openGraph: { siteName: `${SITE.product} ${SITE.byline}`, type: 'website', locale: 'en_IN', images: [OG_IMAGE] },
  twitter: { card: 'summary_large_image', images: [OG_IMAGE.url] },
  robots: { index: true, follow: true }
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#2f6fed' };

/** The public website (thecolloidal.com): its own project and container, separate from the CRM app. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN">
      <body>
        <div className="site">
          <header className="top">
            <div className="wrap">
              <Link href="/" className="brand"><span className="logo">1</span>{SITE.product}<span className="by">{SITE.byline}</span></Link>
              <nav className="links">
                <Link href="/apps">Apps &amp; pricing</Link>
                <Link href="/guides">Guides</Link>
                <Link href="/contact">Contact</Link>
                <a href={`${SITE.appUrl}/login`}>Log in</a>
                <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
              </nav>
            </div>
          </header>
          <main>{children}</main>
          <footer className="bottom">
            <div className="wrap">
              <div>© 2026 {SITE.company}. {SITE.product} is a product of {SITE.company}.</div>
              <nav aria-label="Apps">
                {APPS.map((a) => <Link key={a.slug} href={`/apps/${a.slug}`}>{a.name}</Link>)}
              </nav>
              <nav aria-label="Company">
                <Link href="/privacy">Privacy Policy</Link>
                <Link href="/terms">Terms of Service</Link>
                <Link href="/dpa">Data Processing Agreement</Link>
                <Link href="/acceptable-use">Acceptable Use</Link>
                <Link href="/subprocessors">Sub-processors</Link>
                <Link href="/refunds">Refunds &amp; Cancellation</Link>
                <Link href="/guides">Guides</Link>
                <Link href="/developers">Developers (API)</Link>
                <Link href="/contact">Contact</Link>
              </nav>
            </div>
          </footer>
        </div>
      </body>
    </html>
  );
}
