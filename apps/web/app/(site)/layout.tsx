import type { ReactNode } from 'react';
import Link from 'next/link';
import { SITE } from './site';
import './site.css';

/** Public website pages (home, apps, legal, contact): one header and footer for all of them. */
export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="site">
      <header className="top">
        <div className="wrap">
          <Link href="/" className="brand"><span className="logo">U</span>{SITE.product}</Link>
          <nav className="links">
            <Link href="/apps">Apps &amp; pricing</Link>
            <Link href="/contact">Contact</Link>
            <a href={`${SITE.appUrl}/login`}>Log in</a>
            <a className="btn primary" href={`${SITE.appUrl}/login`}>Start free</a>
          </nav>
        </div>
      </header>
      <main>{children}</main>
      <footer className="bottom">
        <div className="wrap">
          <div>© 2026 {SITE.company}. {SITE.product}.</div>
          <nav>
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/terms">Terms of Service</Link>
            <Link href="/refunds">Refunds &amp; Cancellation</Link>
            <Link href="/contact">Contact</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
