import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Sub-processors', 'The service providers One by The Colloidal uses to run the Service, and what each one does.', '/subprocessors');

const ROWS: [string, string, string][] = [
  ['Hetzner Online GmbH', 'Servers and databases that run the Service', 'Finland (EU)'],
  ['Google LLC', 'Encrypted backups (our own Google Drive); sending our system emails (Gmail); Google sign-in', 'Global'],
  ['Meta Platforms', 'Only for businesses that connect WhatsApp or Facebook: sending and receiving their messages, catalog, lead ads', 'Global'],
  ['Razorpay Software Pvt Ltd', 'Taking subscription payments', 'India'],
];

export default function Subprocessors() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Sub-processors</h1>
      <p className="updated">Last updated: {S.updated}</p>
      <p>{S.company} uses these service providers to run {S.product}. Each handles personal data only for the purpose shown, under its own security and privacy commitments.</p>
      <table><thead><tr><th>Provider</th><th>What for</th><th>Where</th></tr></thead>
        <tbody>{ROWS.map(([a, b, c]) => <tr key={a}><td>{a}</td><td>{b}</td><td>{c}</td></tr>)}</tbody></table>
      <p><b>Services a business connects itself</b> (its own AI provider such as Google Gemini, OpenRouter, OpenAI or Anthropic; its mailbox; call providers such as Exotel; lead sources such as IndiaMART or Google Ads; its own database or Google Sheet) work under that business&apos;s own account and terms, and receive data only when the business uses them.</p>
      <p>We will update this page before adding a new sub-processor. Questions: {S.email}.</p>
    </div>
  );
}
