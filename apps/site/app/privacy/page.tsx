import Link from 'next/link';
import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Privacy Policy', 'How One by The Colloidal collects, uses and protects personal data, where it is stored, who it is shared with, and your rights under India\'s DPDP Act, 2023.', '/privacy');

/** Prepared for a lawyer's review (DPDP Act 2023 and Rules). Company details come from site.ts. Not legal advice. */
export default function Privacy() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Privacy Policy</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>{S.company}, a sole proprietorship of {S.proprietor} (&quot;we&quot;, &quot;us&quot;), runs {S.product} (the &quot;Service&quot;) at one.thecolloidal.com: a CRM in which businesses manage their customers, products, orders, invoices, payments, leads, messages and support tickets. This policy explains what personal data we handle, why, where it is kept, who receives it, and your rights under the Digital Personal Data Protection Act, 2023 (&quot;DPDP Act&quot;) and its Rules.</p>

      <h2>1. Our two roles</h2>
      <p><b>Account data (we decide):</b> the people who sign up and use the Service: business owners and their staff (name, email or employee code, phone if given, password stored only as a secure hash, PIN stored only as a hash, role, login history, and the feedback you send us). For this data we are the <b>Data Fiduciary</b>.</p>
      <p><b>Business data (our customer decides):</b> what a business puts into its workspace: its own customers, contacts, leads, orders, invoices, payments, WhatsApp chats, emails, tickets and notes. The business is the Data Fiduciary for this data and we process it only on its instructions, to provide the Service (we are its <b>Data Processor</b>), as set out in our <Link href="/dpa">Data Processing Agreement</Link>. If you are a customer of a business that uses One, please contact that business first about your data; we will help it answer you.</p>

      <h2>2. What we collect</h2>
      <ul>
        <li>Sign-up and profile details (name, email, business name, GSTIN, address), and staff details a business owner adds (name, role, email or an employee code).</li>
        <li>Business data entered, imported or received through services the business connects (for example messages on its WhatsApp Business number, mails in its connected mailbox, enquiries from lead sources such as IndiaMART or a website form).</li>
        <li>Keys and tokens for services a business connects (WhatsApp, Google, Razorpay, Exotel, its AI provider, its own database or mailbox). These are stored encrypted, used only for that business, and never shown again.</li>
        <li>Billing records for our subscriptions and coupons. Card and UPI details are handled by Razorpay; we never see or store them.</li>
        <li>Technical records: IP address, browser, the page or address of a request, its result and time, to keep the Service secure and working. Request contents, passwords and tokens are not written to these records.</li>
      </ul>

      <h2>3. Why we use it</h2>
      <ul>
        <li>To provide the Service and the apps a business adds, and to support it.</li>
        <li>To bill subscriptions and issue GST invoices, as tax law requires.</li>
        <li>To keep the Service secure, prevent misuse, investigate errors and keep backups.</li>
        <li>To tell account owners about important changes, payments and security matters.</li>
      </ul>
      <p>We do not sell personal data, do not use business data for advertising, and do not use business data to train any AI model.</p>

      <h2>4. Where data is stored</h2>
      <ul>
        <li>The Service runs on servers of {S.hosting}. Each business has its own separate database there, unless it chooses to keep an app&apos;s data in its own PostgreSQL, MySQL, SQL Server or MongoDB database or in a Google Sheet in its own Google Drive.</li>
        <li>Product photos are kept in the business&apos;s own Google Drive. Email stays on the business&apos;s own mail server; One keeps only a list for searching it.</li>
        <li>Encrypted backups are kept on our servers and an encrypted copy in our own Google Drive. Data may therefore be processed outside India, with the safeguards in this policy, unless the Government of India restricts transfer to a country.</li>
      </ul>

      <h2>5. Who receives it</h2>
      <p>Only the service providers listed on our <Link href="/subprocessors">Sub-processors</Link> page, each for its own purpose; services a business connects itself (for example Meta for WhatsApp, Google, its AI provider or call provider), only when it uses those features and under their own terms; and authorities when the law requires.</p>
      <p><b>AI:</b> AI features run on the business&apos;s own AI account and key. Only the text needed for the task is sent. Some free AI plans let the provider keep or use what is sent; the Service shows this before a business chooses such a plan.</p>

      <h2>6. How long we keep it</h2>
      <ul>
        <li>Account and business data: while the workspace exists. When an app is turned off its data is kept so the business can return; the business can ask us to delete it.</li>
        <li>After a workspace is closed and deletion is asked for: deleted within 30 days, and from backups within 60 days.</li>
        <li>Billing records: as long as tax law requires (currently 8 years).</li>
        <li>Technical records: detailed for 7 days, summaries for up to 90 days; daily error records for 60 days. Messages briefly held while a connected database was unreachable: at most 72 hours.</li>
      </ul>

      <h2>7. Security</h2>
      <p>HTTPS on every connection; passwords and PINs hashed; keys encrypted; each business in its own database; access by people limited to their role and the customers they may see; two-step verification for our own administrators, whose actions are logged and who see only counts and metadata of a business, never its customers&apos; details, unless the business gives permission for support; nightly encrypted backups.</p>

      <h2>8. If something goes wrong</h2>
      <p>If personal data is exposed in a breach, we will inform the affected businesses and people and the Data Protection Board of India as the DPDP Rules require, with what happened, what data was involved, what we have done and what you can do.</p>

      <h2>9. Your rights</h2>
      <p>Under the DPDP Act you can ask for a summary of your personal data and how it is used, ask to correct, complete, update or erase it, withdraw consent, have your grievance addressed, and nominate a person to act for you if you die or cannot act. Write to {S.email}. We answer within 30 days. If you are not satisfied, contact our Grievance Officer (below) and, after that, the Data Protection Board of India.</p>

      <h2 id="delete">10. How to delete your data</h2>
      <p>Account owners: email {S.email} from the address you signed up with (or use the option in your workspace when available). We confirm within 48 hours and delete as in section 6. Staff: ask your business owner, who can make you inactive or remove you. Customers of a business: contact that business; we help it carry out your request.</p>

      <h2>11. Cookies and storage</h2>
      <p>We use your browser&apos;s storage only to keep you logged in. We do not use advertising or tracking cookies.</p>

      <h2>12. Children</h2>
      <p>The Service is for businesses and their staff, and is not meant for anyone under 18.</p>

      <h2>13. Changes</h2>
      <p>We will post changes here and email account owners before important changes take effect.</p>

      <h2>14. Contact and Grievance Officer</h2>
      <p>{S.company} (proprietor: {S.proprietor}), {S.address}. Email {S.email}. Grievance Officer: {S.grievanceOfficer}, {S.grievanceEmail}; we acknowledge complaints within 48 hours and resolve them within 30 days. See also <Link href="/contact">Contact</Link>.</p>
    </div>
  );
}
