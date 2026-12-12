import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Contact', 'Contact The Colloidal, the company behind One: email, phone and address in New Delhi. Help with setup, billing, WhatsApp and payments.', '/contact');

export default function Contact() {
  return (
    <div className="wrap doc">
      <h1>Contact us</h1>
      <p className="updated">We reply within one working day.</p>
      <table className="plain"><tbody>
        <tr><th>Business</th><td>{SITE.company}</td></tr>
        <tr><th>Address</th><td>{SITE.address}</td></tr>
        <tr><th>Email</th><td>{SITE.email}</td></tr>
        <tr><th>Phone</th><td>{SITE.phone}</td></tr>
      </tbody></table>
      <h2>Grievance Officer</h2>
      <p>For complaints about how we handle personal data (Digital Personal Data Protection Act, 2023):</p>
      <table className="plain"><tbody>
        <tr><th>Name</th><td>{SITE.grievanceOfficer}</td></tr>
        <tr><th>Email</th><td>{SITE.grievanceEmail}</td></tr>
      </tbody></table>
      <p>We acknowledge a grievance within 48 hours and resolve it within 30 days.</p>
    </div>
  );
}
