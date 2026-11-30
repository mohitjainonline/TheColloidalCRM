'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/** Moved: the Chats inbox is part of the WhatsApp app now (its own container, shown in a frame). Old links keep working. */
export default function Moved() {
  const router = useRouter();
  useEffect(() => { router.replace('/app/x/whatsapp'); }, [router]);
  return <p className="muted">Opening…</p>;
}
