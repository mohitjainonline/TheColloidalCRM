'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/** Moved: this page is part of the Inventory app now (its own container, shown in a frame). Old links keep working. */
export default function Moved() {
  const router = useRouter();
  useEffect(() => { router.replace('/app/x/inventory/invoices'); }, [router]);
  return <p className="muted">Opening…</p>;
}
