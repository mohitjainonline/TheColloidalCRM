import Link from 'next/link';
import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Privacy Policy', 'How One by The Colloidal collects, uses and protects personal data, where it is stored, and your rights under India\'s DPDP Act.', '/privacy');

/** Draft for review by a lawyer before launch (DPDP Act 2023). Company details come from site.ts. */
export default function Privacy() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Privacy Policy</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>{S.company} (&quot;we&quot;) runs {S.product} (the &quot;Service&quot;), a CRM used by businesses to manage their customers, products, orders, invoices and payments. This policy explains what personal data we handle, why, and your rights.</p>

      <h2>1. Two kinds of data</h2>
      <p><b>Account data</b>: the people who sign up and use the Service (name, email, phone, password stored only as a secure hash, login history). For this data we decide why and how it is used.</p>
      <p><b>Business data</b>: what our customers put into their workspace, such as their own customers, contacts, orders, invoices and WhatsApp conversations. Our customer decides what goes in and why; we process it only to provide the Service to them. If you are one of our customers&apos; customers, please contact that business first.</p>

      <h2>2. What we collect</h2>
      <ul>
        <li>Account details you give us when you sign up, and business profile details (business name, GSTIN, address).</li>
        <li>Business data you enter or connect (for example messages received on your WhatsApp Business number).</li>
        <li>Keys for services you connect (WhatsApp, Razorpay, AI providers, your own database). These are stored encrypted and never shown again.</li>
        <li>Billing records for our subscriptions. Card and UPI details are handled by Razorpay; we never see or store them.</li>
        <li>Technical logs (IP address, browser, time of requests) to keep the Service secure and working.</li>
      </ul>

      <h2>3. Why we use it</h2>
      <ul>
        <li>To provide the Service, including the apps you add, and to support you.</li>
        <li>To bill subscriptions and issue GST invoices, as required by law.</li>
        <li>To keep the Service secure, prevent abuse and fix problems.</li>
        <li>To tell you about important changes to the Service. We do not sell personal data and do not use business data for advertising.</li>
      </ul>

      <h2>4. Where data is stored</h2>
      <p>The Service runs on servers of {S.hosting}. Business data is stored either there or, if you choose, in your own database. Data may therefore be processed outside India, with the safeguards described here.</p>

      <h2>5. Who we share it with</h2>
      <ul>
        <li>Our hosting provider ({S.hosting}).</li>
        <li>Razorpay, to take subscription payments.</li>
        <li>Services you connect yourself (for example Meta for WhatsApp, Razorpay for payment links, or your AI provider). Data goes to them only when you use those features, under their own terms.</li>
        <li>Authorities, when the law requires it.</li>
      </ul>

      <h2>6. How long we keep it</h2>
      <p>Account data is kept while your account exists. Business data is kept while your workspace exists; when you cancel an app, its data is kept so you can return, and you can ask us to delete it. Billing records are kept as long as tax law requires (currently 8 years). Messages held briefly because a connected database was unreachable are deleted within 72 hours.</p>

      <h2>7. Security</h2>
      <p>Connections are encrypted (HTTPS). Passwords are hashed. Keys for connected services are encrypted. Each workspace is kept separate from every other one. We take backups every night.</p>

      <h2>8. Your rights</h2>
      <p>Under the Digital Personal Data Protection Act, 2023, you can ask to see, correct or delete your personal data, withdraw consent, and nominate someone to act for you. Write to {S.email}. You can also complain to our Grievance Officer (below) and, after that, to the Data Protection Board of India.</p>

      <h2 id="delete">9. How to delete your data</h2>
      <p>To delete your account and workspace, email {S.email} from the address you signed up with, or use the request option in your workspace settings when available. We confirm within 48 hours and delete within 30 days, except records we must keep by law (such as tax invoices). To delete data about you that a business keeps in its own workspace (for example your WhatsApp messages with that business), contact that business; we will help them do it.</p>

      <h2>10. Cookies and storage</h2>
      <p>We use your browser&apos;s storage only to keep you logged in. We do not use advertising or tracking cookies.</p>

      <h2>11. Children</h2>
      <p>The Service is for businesses and is not meant for anyone under 18.</p>

      <h2>12. Changes</h2>
      <p>We will post changes here and tell account owners by email before important changes take effect.</p>

      <h2>13. Contact and Grievance Officer</h2>
      <p>{S.company}, {S.address}. Email {S.email}. Grievance Officer: {S.grievanceOfficer}, {S.grievanceEmail}. See also <Link href="/contact">Contact</Link>.</p>
    </div>
  );
}
