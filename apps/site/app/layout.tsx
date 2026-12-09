import type { ReactNode } from 'react';
import Link from 'next/link';
import { SITE } from './site';
import './site.css';

export const metadata = {
  title: `${SITE.product} ${SITE.byline}: CRM for wholesale and B2B businesses`,
  description: 'Customers, prices, orders, GST invoices and payments in one place, with WhatsApp ordering and your own AI. Start free, add apps as you grow.'
};

/** The public website (thecolloidal.com): its own project and container, separate from the CRM app. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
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
              <nav>
                <Link href="/privacy">Privacy Policy</Link>
                <Link href="/terms">Terms of Service</Link>
                <Link href="/refunds">Refunds &amp; Cancellation</Link>
                <Link href="/guides">Guides</Link>
                <Link href="/contact">Contact</Link>
              </nav>
            </div>
          </footer>
        </div>
      </body>
    </html>
  );
}
