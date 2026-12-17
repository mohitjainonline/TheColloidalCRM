'use client';
import type { ReactNode } from 'react';
import { AdminFrame } from './shell';

/** N13 One Admin: its own layout (gate: login → listed admin → 2-step); see shell.tsx. */
export default function AdminLayout({ children }: { children: ReactNode }) { return <AdminFrame>{children}</AdminFrame>; }
