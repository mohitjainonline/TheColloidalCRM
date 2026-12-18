/**
 * Portable "is this the same ask?" (N11): no database extension (pg_trgm) needed, so it works the same everywhere.
 * Two measures, the higher one wins: shared words (Jaccard, without filler words) and shared letter-triples (Dice), which
 * forgives spelling ("whatsap" / "whatsapp") and Hinglish word order. An AI grouping can replace `groupSimilar` later
 * (owner's decision 2026-12-18: the platform has no AI key of its own; similarity first, AI as a hook).
 */
const STOP = new Set(('a an the is are was be to of in on for and or with from at by it this that we i you me my our your can should please ' +
  'hai hain ho ka ki ke ko me mein se par aur ya bhi to na nahi kya kaise hona chahiye karna kar krna kro karo ek jo wo ye isme ismein').split(' '));

export function words(s: string): string[] {
  return s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));
}
function trigrams(s: string): Set<string> {
  const t = ` ${words(s).join(' ')} `; const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}
/** 0 (nothing alike) … 1 (the same). */
export function similarity(a: string, b: string): number {
  const wa = new Set(words(a)), wb = new Set(words(b));
  if (!wa.size || !wb.size) return 0;
  let common = 0; for (const w of wa) if (wb.has(w)) common++;
  const jaccard = common / (wa.size + wb.size - common);
  const ta = trigrams(a), tb = trigrams(b);
  let shared = 0; for (const g of ta) if (tb.has(g)) shared++;
  const dice = ta.size + tb.size ? (2 * shared) / (ta.size + tb.size) : 0;
  return Math.max(jaccard, dice * 0.85);
}

/** `text`: what to compare (e.g. the title); `alt`: more words (title + details) — the better of the two counts. */
export interface Item { id: string; text: string; alt?: string }
const alike = (a: Item, b: Item) => Math.max(similarity(a.text, b.text), a.alt && b.alt ? similarity(a.alt, b.alt) : 0);
/** The items most like `text`, best first, above `min`. */
export function mostLike<T extends Item>(text: string, items: T[], min = 0.3, limit = 5): (T & { score: number })[] {
  return items.map((i) => ({ ...i, score: similarity(text, i.text) })).filter((i) => i.score >= min).sort((x, y) => y.score - x.score).slice(0, limit);
}

/** Groups of alike open tickets (each group at least 2), for the team to merge. Simple single-link clustering. */
export type GroupSimilar = (items: Item[]) => Promise<string[][]>;
export const groupBySimilarity = (min = 0.45): GroupSimilar => async (items) => {
  const parent = new Map(items.map((i) => [i.id, i.id]));
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(x, r); return r; };
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++)
    if (alike(items[i]!, items[j]!) >= min) parent.set(find(items[i]!.id), find(items[j]!.id));
  const groups = new Map<string, string[]>();
  for (const i of items) { const r = find(i.id); groups.set(r, [...(groups.get(r) ?? []), i.id]); }
  return [...groups.values()].filter((g) => g.length > 1);
};
