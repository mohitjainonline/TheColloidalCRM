import type { ReactNode } from 'react';
import './globals.css';

export const metadata = {
  title: 'Unified Business CRM',
  description: 'Bring your own AI. Plug in WhatsApp, payments and your existing tools. One CRM for B2B orders, pricing and collections.'
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
