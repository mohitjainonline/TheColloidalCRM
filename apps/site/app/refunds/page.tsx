import { SITE } from '../site';
import { page } from '../seo';

export const metadata = page('Refunds and Cancellation', 'How to cancel a One app, what happens to your data, and when refunds are given.', '/refunds');

/** Draft for review before launch; Razorpay asks for this page during account activation. */
export default function Refunds() {
  const S = SITE;
  return (
    <div className="wrap doc">
      <h1>Refunds and Cancellation</h1>
      <p className="updated">Last updated: {S.updated}</p>

      <h2>Cancelling an app</h2>
      <p>You can cancel any app at any time from the App Store in your workspace. A paid app keeps working until the end of the month you have paid for, and is not charged again. A trial app stops at once. Cancelling never deletes your data; you can add the app again later.</p>

      <h2>Free trials</h2>
      <p>Trials are free and need no card, so there is nothing to refund.</p>

      <h2>Refunds</h2>
      <ul>
        <li>Monthly subscriptions are not refunded for the remaining days of a month you cancel in.</li>
        <li>If you were charged twice, or charged after cancelling, write to {S.email} within 30 days and we will refund the extra amount in full.</li>
        <li>If the Service was unavailable for a long time because of a fault on our side, write to us and we will consider a refund or credit for that period.</li>
      </ul>

      <h2>How refunds are paid</h2>
      <p>Approved refunds go back to the original payment method through Razorpay, usually within 5 to 7 working days.</p>

      <h2>Contact</h2>
      <p>{S.company}, {S.address}. Email {S.email}, phone {S.phone}.</p>
    </div>
  );
}
