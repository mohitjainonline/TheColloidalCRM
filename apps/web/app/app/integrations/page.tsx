'use client';
import { useEffect } from 'react';

// Integrations became "Apps" (add or remove what you need) and "Settings > Where my data is kept".
export default function Integrations() {
  useEffect(() => { window.location.replace('/app/apps'); }, []);
  return <p className="muted">Moved to Apps…</p>;
}
