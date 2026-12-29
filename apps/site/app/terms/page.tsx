import Link from 'next/link';
import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Terms of Service', 'The terms for using One by The Colloidal: accounts, apps and billing, your data, acceptable use and liability.', '/terms');

/** Draft for review by a lawyer before launch. Company details come from site.ts. */
export default function Terms() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Terms of Service</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>These terms are an agreement between {S.company}, a sole proprietorship of {S.proprietor} (&quot;we&quot;), and the business that creates a workspace on {S.product} (&quot;you&quot;). By creating an account you accept them, our <Link href="/privacy">Privacy Policy</Link>, our <Link href="/acceptable-use">Acceptable Use Policy</Link> and our <Link href="/dpa">Data Processing Agreement</Link>.</p>

      <h2>1. The Service</h2>
      <p>A free workspace, plus apps you can add (for example Customers, Orders, Invoices, WhatsApp). Each app is a separate monthly subscription. We may improve or change features; we will tell you before removing a paid feature you use.</p>

      <h2>2. Your account</h2>
      <p>You must give correct details and keep your login secure. You are responsible for what the people you add to your team do in your workspace, and for the roles and access you give them. You must be a business (or a person acting for one) and at least 18 years old.</p>

      <h2>3. Subscriptions, trials and payment</h2>
      <ul>
        <li>Apps are billed monthly in advance, in Indian rupees, plus GST. Prices are shown in the App Store before you pay.</li>
        <li>A free trial needs no card. If no payment method is added when it ends, the app becomes read-only.</li>
        <li>Subscriptions renew automatically through Razorpay until you cancel.</li>
        <li>If a renewal fails we retry, and the app keeps working for 7 days. After that it becomes read-only; after 30 more days unpaid it is switched off. Your data is not deleted.</li>
        <li>We will give at least 30 days&apos; notice of a price change.</li>
        <li>Coupons and discounts apply as stated when given (percentage, apps, months). A 100% coupon makes the covered apps free for that time; after it ends the normal price applies.</li>
      </ul>
      <p>See also <Link href="/refunds">Refunds and Cancellation</Link>.</p>

      <h2>4. Your data</h2>
      <p>Business data you put into the Service belongs to you. You give us permission to process it only to provide the Service. You can export it at any time. You are responsible for having the right to store and use the personal data of your own customers, including their consent where required. Our <Link href="/privacy">Privacy Policy</Link> explains how we handle personal data.</p>

      <h2>5. Services you connect</h2>
      <p>WhatsApp (Meta), Google, Razorpay, call providers (such as Exotel), lead sources (such as IndiaMART), AI providers, your mailbox and your own database are third-party services under their own terms and prices, billed to you by them. You must follow their rules; for example WhatsApp&apos;s Business and Commerce policies and opt-in rules when you message customers. Messages, campaigns, workflows and AI replies are sent on your instructions and in your name; you are responsible for their content and for having your customers&apos; consent. We are not responsible for those services&apos; outages, charges, approvals, limits or decisions (for example a number being restricted by Meta).</p>
      <h2>5a. AI</h2>
      <p>AI features use your own AI account and key. AI can be wrong: check drafts, summaries and suggested orders before you act on them. Nothing is sent or confirmed by AI unless you or a workflow you set up does so.</p>

      <h2>6. Acceptable use</h2>
      <p>Follow our <Link href="/acceptable-use">Acceptable Use Policy</Link>. In short: nothing unlawful, no spam or unsolicited bulk messages, no attempts to break into the Service or other workspaces, no reselling without our written agreement.</p>

      <h2>7. Availability and support</h2>
      <p>We work to keep the Service available and back it up every night, but we do not promise it will never be interrupted. Support is through the Feedback button in the Service and by email at {S.email}. Our administrators do not open your business data; with your permission they may look into your workspace to help you, for a limited time, and every such step is logged.</p>

      <h2>8. Liability</h2>
      <p>The Service is provided as is. To the extent the law allows, we are not liable for indirect or consequential losses, such as lost profits, and our total liability is limited to the fees you paid us in the 3 months before the claim.</p>

      <h2>9. Ending the agreement</h2>
      <p>You can cancel apps or close your workspace at any time. We may suspend a workspace that breaks these terms or does not pay, after notice where possible. After closing, you can ask us to delete your data, as described in the Privacy Policy.</p>

      <h2>10. Law and disputes</h2>
      <p>These terms are governed by the laws of India. Courts in {S.jurisdictionCity} have jurisdiction.</p>

      <h2>11. Contact</h2>
      <p>{S.company} (proprietor: {S.proprietor}), {S.address}. Email {S.email}, phone {S.phone}.</p>
    </div>
  );
}
