/**
 * India's festival and season calendar for campaign ideas (N6 marketing agent). Checked on the web on 2026-12-17:
 * - the 2027 Central Government gazetted list (DoPT O.M. F. No. 12/2/2023-JCA dated 16.07.2026; reproduced by
 *   staffnews.in "List of Holidays for the Year 2027 (Gazetted)") — e.g. Diwali Friday 29 October 2027, Id-ul-Fitr
 *   Wednesday 10 March 2027 (moon sighting), Id-ul-Zuha (Bakrid) Monday 17 May 2027 (moon sighting);
 * - Hindu festival dates from panchang listings (drikpanchang.com, astrosage.com, hindu-blog.com, kundligpt.com) where
 *   most agree; `approx: true` where sources differ by a day or only one source was found.
 * Lunar festivals can move by a day with the region and the local panchang; Eid dates depend on the moon. The screen
 * says so. Fixed-date days (Republic Day, New Year, Christmas…) and seasons need no source.
 */
export interface CalendarEvent { date: string; name: string; kind: 'festival' | 'national' | 'season' | 'business'; approx?: boolean; ideas: string; source?: string }

const GAZ = 'DoPT gazetted holidays 2027 (O.M. 16.07.2026)';
const PANCHANG = 'panchang listings (drikpanchang / astrosage), checked 2026-12-17';

export const EVENTS: CalendarEvent[] = [
  { date: '2026-12-25', name: 'Christmas', kind: 'festival', ideas: 'Season greetings, year-end stock clearance.' },
  { date: '2027-01-01', name: 'New Year', kind: 'festival', ideas: 'New-year wishes with the new rate list or a first-order offer.' },
  { date: '2027-01-14', name: 'Makar Sankranti / Pongal / Lohri (13 Jan)', kind: 'festival', approx: true, ideas: 'Harvest-season greetings; offers for farmers / rural dealers.', source: PANCHANG },
  { date: '2027-01-26', name: 'Republic Day', kind: 'national', ideas: 'Greetings; "Made in India" product push.' },
  { date: '2027-03-10', name: 'Id-ul-Fitr', kind: 'festival', approx: true, ideas: 'Eid greetings; festive-season stock for customers who celebrate.', source: GAZ },
  { date: '2027-03-22', name: 'Holi', kind: 'festival', approx: true, ideas: 'Holi greetings; colours / summer range; pre-Holi order reminder.', source: PANCHANG },
  { date: '2027-03-31', name: 'Financial year end', kind: 'business', ideas: 'Clear dues before 31 March (payment reminder), year-end schemes, new price list from 1 April.' },
  { date: '2027-04-07', name: 'Chaitra Navratri begins', kind: 'festival', approx: true, ideas: 'New-season wishes; Gudi Padwa / Ugadi offers in Maharashtra / South.', source: PANCHANG },
  { date: '2027-04-14', name: 'Baisakhi / Ambedkar Jayanti / Tamil New Year', kind: 'festival', ideas: 'Harvest / new-year greetings (North and South).' },
  { date: '2027-04-15', name: 'Summer season', kind: 'season', ideas: 'Summer products (coolers, cold drinks, summer paints); stock up before May.' },
  { date: '2027-05-17', name: 'Id-ul-Zuha (Bakrid)', kind: 'festival', approx: true, ideas: 'Eid greetings.', source: GAZ },
  { date: '2027-06-20', name: 'Monsoon season', kind: 'season', ideas: 'Monsoon range (waterproofing, umbrellas, pumps); delivery-delay notice.' },
  { date: '2027-08-15', name: 'Independence Day', kind: 'national', ideas: 'Greetings; freedom-sale offer.' },
  { date: '2027-08-17', name: 'Raksha Bandhan', kind: 'festival', approx: true, ideas: 'Gift packs; greetings.', source: PANCHANG },
  { date: '2027-09-04', name: 'Ganesh Chaturthi', kind: 'festival', approx: true, ideas: 'Festive-season start in Maharashtra / South; pre-festival stock-up.', source: PANCHANG },
  { date: '2027-09-30', name: 'Sharad Navratri begins', kind: 'festival', approx: true, ideas: 'Festive-season stock-up for Navratri, Dussehra and Diwali; book orders early.', source: PANCHANG },
  { date: '2027-10-09', name: 'Dussehra', kind: 'festival', approx: true, ideas: 'Shubh muhurat purchases; Dussehra greetings with a Diwali booking offer.', source: PANCHANG },
  { date: '2027-10-29', name: 'Diwali', kind: 'festival', ideas: 'The biggest buying season: early-booking scheme 3–4 weeks before, dealer gifts, Dhanteras offers, greetings.', source: GAZ },
  { date: '2027-10-31', name: 'Bhai Dooj', kind: 'festival', approx: true, ideas: 'Gift packs; thank-you message after the Diwali rush.', source: PANCHANG },
  { date: '2027-11-15', name: 'Wedding season (Nov–Feb)', kind: 'season', ideas: 'Wedding-season range and bulk orders; caterers / decorators / jewellers.' },
  { date: '2027-12-25', name: 'Christmas', kind: 'festival', ideas: 'Season greetings, year-end stock clearance.' },
  { date: '2028-01-01', name: 'New Year', kind: 'festival', ideas: 'New-year wishes with the new rate list.' }
];

/** The events from `from` (YYYY-MM-DD) for `days` days, soonest first. */
export function upcoming(from: string, days = 365): CalendarEvent[] {
  const start = Date.parse(`${from}T00:00:00Z`), end = start + days * 86400_000;
  return EVENTS.filter((e) => { const t = Date.parse(`${e.date}T00:00:00Z`); return t >= start && t < end; }).sort((a, b) => a.date.localeCompare(b.date));
}
