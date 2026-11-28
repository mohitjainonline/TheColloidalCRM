import { redirect } from 'next/navigation';

/** one.thecolloidal.com is the app; the public website runs separately (apps/site, www.thecolloidal.com). */
export default function Root() {
  redirect('/app');
}
