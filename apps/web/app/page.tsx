import { redirect } from 'next/navigation';

/** crm.thecolloidal.com is the app; the public website runs separately (apps/site, thecolloidal.com). */
export default function Root() {
  redirect('/app');
}
