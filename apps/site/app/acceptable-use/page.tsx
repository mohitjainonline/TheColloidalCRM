import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Acceptable Use Policy', 'What you may and may not do with One by The Colloidal: messaging, spam, security and fair use.', '/acceptable-use');

export default function AcceptableUse() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Acceptable Use Policy</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>To keep {S.product} safe and fair for everyone, you must not use it to:</p>
      <ul>
        <li>break any law, including tax, consumer, data protection and IT laws;</li>
        <li>send spam: bulk or repeated messages, mails or campaigns to people who have not agreed to hear from you, or who have said STOP; buy or use contact lists without consent;</li>
        <li>break the rules of the services you connect (for example WhatsApp Business and Commerce policies);</li>
        <li>send content that is fraudulent, misleading, hateful, obscene, threatening or that infringes others&apos; rights;</li>
        <li>try to reach other businesses&apos; data, break or test the Service&apos;s security, or overload it (for example with automated requests beyond the limits);</li>
        <li>use workflows or AI to send messages you would not be allowed to send yourself;</li>
        <li>resell or share access to the Service without our written agreement.</li>
      </ul>
      <p>The Service has limits (for example on messages per hour and per customer) to protect you and your customers. We may pause features, suspend a workspace or report to authorities when this policy is broken, after notice where possible. Report misuse to {S.email}.</p>
    </div>
  );
}
