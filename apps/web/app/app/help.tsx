'use client';
import { useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { api, can } from '../../lib/api';
import { helpFor } from '../../lib/help';
import type { Guide } from '../../lib/guides.generated';

/**
 * N15 "?" Help: a side panel with the part of the guide for this page (the guides are the website's, team parts removed,
 * bundled at build time and loaded only when the panel opens), search across all guides, the full guide on the website,
 * and "Setup checklist" to bring back the Home checklist after "Later".
 */
export function Help() {
  const [open, setOpen] = useState(false);
  return (<>
    <button className="ghost small help-btn" onClick={() => setOpen(true)} aria-label="Help" title="Help">?</button>
    {open && <HelpPanel onClose={() => setOpen(false)} />}
  </>);
}

function HelpPanel({ onClose }: { onClose: () => void }) {
  const path = usePathname();
  const router = useRouter();
  const [guides, setGuides] = useState<Guide[] | null>(null);
  const [q, setQ] = useState('');
  const [pick, setPick] = useState<{ slug: string; section?: string } | null>(null);
  useEffect(() => { void import('../../lib/guides.generated').then((m) => setGuides(m.GUIDES)); }, []);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  const target = pick ?? helpFor(path, typeof window === 'undefined' ? '' : window.location.hash);
  const g = guides?.find((x) => x.slug === target.slug) ?? guides?.find((x) => x.slug === 'getting-started');
  const hits = useMemo(() => {
    const w = q.trim().toLowerCase(); if (!guides || w.length < 2) return [];
    const out: { slug: string; title: string; id: string; heading: string; snip: string }[] = [];
    for (const x of guides) for (const s of x.sections) {
      const i = `${s.heading} ${s.text}`.toLowerCase().indexOf(w);
      if (i >= 0) out.push({ slug: x.slug, title: x.title, id: s.id, heading: s.heading, snip: s.text.slice(Math.max(0, i - 40), i + 80) });
    }
    return out.slice(0, 20);
  }, [q, guides]);
  // the section for this page first, the rest of the guide below it
  const sections = g ? (target.section ? [...g.sections.filter((s) => s.id === target.section), ...g.sections.filter((s) => s.id !== target.section)] : g.sections) : [];
  const checklist = async () => { await api('/v1/onboarding', { body: { dismissed: false } }).catch(() => {}); onClose(); router.push('/app'); };

  return (
    <div className="overlay help-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="help-panel" role="dialog" aria-modal="true" aria-label="Help">
        <header><b>Help</b><span className="muted" style={{ fontSize: '.85rem' }}> · madad</span><button className="x" onClick={onClose} aria-label="Close">×</button></header>
        <input className="search" placeholder="Search the guides (e.g. UPI, template, team)" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <div className="row" style={{ margin: '8px 0', flexWrap: 'wrap' }}>
          <button className="ghost small" onClick={checklist}>✅ Setup checklist</button>
          {can('team.manage') && <a className="ghost small" href="/app/setup" style={{ textDecoration: 'none' }}>🧭 Setup Assistant</a>}
          {g && <a className="ghost small" href={g.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>Full guide on the website ↗</a>}
        </div>
        {!guides ? <p className="muted">Loading…</p> : q.trim().length >= 2 ? (
          hits.length ? <ul className="help-hits">{hits.map((h) => <li key={`${h.slug}#${h.id}`}><button className="linklike" onClick={() => { setPick({ slug: h.slug, section: h.id }); setQ(''); }}><b>{h.heading}</b> <span className="muted">· {h.title}</span></button><div className="muted" style={{ fontSize: '.85rem' }}>…{h.snip}…</div></li>)}</ul>
            : <p className="muted">Nothing found for “{q}”. Try another word.</p>
        ) : g && <article className="help-body">
          <h2 style={{ marginTop: 4 }}>{g.title}</h2>
          {sections.map((s, i) => <section key={s.id} className={i === 0 && target.section ? 'help-here' : ''}>
            {s.id !== 'intro' && <h3>{s.heading}</h3>}
            <div dangerouslySetInnerHTML={{ __html: s.html }} />
          </section>)}
        </article>}
      </aside>
    </div>
  );
}
