import Link from 'next/link';
import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Data Processing Agreement', 'How One by The Colloidal processes the personal data that businesses keep in One, as their Data Processor under India\'s DPDP Act.', '/dpa');

/** Prepared for a lawyer's review. Part of the Terms; applies to every workspace. Not legal advice. */
export default function Dpa() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Data Processing Agreement</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>This agreement is part of the <Link href="/terms">Terms of Service</Link> between {S.company}, a sole proprietorship of {S.proprietor} (&quot;we&quot;, the Data Processor), and the business that uses {S.product} (&quot;you&quot;, the Data Fiduciary), for the personal data you keep in the Service (&quot;Business Data&quot;), under the Digital Personal Data Protection Act, 2023 and its Rules.</p>
      <h2>1. What we process and why</h2>
      <p>Personal data of your customers, leads, contacts, suppliers and staff (names, phone numbers, emails, addresses, GSTIN, orders, invoices, payments, messages, mails, calls, tickets and notes), only to provide the Service you use, on your instructions given through the Service and these terms. You decide what data goes in and why, and you are responsible for having a lawful basis (such as consent) for it.</p>
      <h2>2. Our duties</h2>
      <ul>
        <li>Process Business Data only to provide the Service; never sell it, use it for advertising or to train AI models.</li>
        <li>Keep it confidential; only people who need to (for support you allow, or to fix a fault) can reach it, and their access is logged.</li>
        <li>Keep reasonable security safeguards: encryption in transit, encrypted keys, a separate database per business, role-based access, backups.</li>
        <li>Use only the sub-processors on our <Link href="/subprocessors">Sub-processors</Link> page, under similar duties, and tell you before adding one.</li>
        <li>Help you answer requests from people about their data (access, correction, erasure, grievance).</li>
        <li>Tell you without undue delay, and within 72 hours of learning of it, of a personal data breach affecting your Business Data, so you can meet your own duties.</li>
        <li>When you close your workspace and ask, delete Business Data (within 30 days, and from backups within 60 days), except what law requires us to keep; you can export it first.</li>
      </ul>
      <h2>3. Your duties</h2>
      <ul>
        <li>Collect personal data lawfully, give the notices and get the consents the law requires (for example before sending WhatsApp marketing messages).</li>
        <li>Give your staff only the access they need; deactivate people who leave.</li>
        <li>Keep your own connected accounts (WhatsApp, Google, mailbox, AI, database) secure.</li>
      </ul>
      <h2>4. Data you keep elsewhere</h2>
      <p>If you keep an app&apos;s data in your own database, Google Sheet, Google Drive or mail server, that data is stored there under your control; we reach it only through the connection you give us, to provide the Service.</p>
      <h2>5. Contact</h2>
      <p>{S.grievanceOfficer}, Grievance Officer, {S.grievanceEmail}. {S.company}, {S.address}.</p>
    </div>
  );
}
