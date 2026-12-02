import { HttpError } from '../errors.js';

/**
 * The few Google Sheets API v4 calls the Sheets adapter needs, with Google's rules applied (R2):
 * - 429 (quota) and 5xx are retried with exponential backoff and jitter (honouring Retry-After), up to `retries` times;
 * - a request body is refused before sending if it is over ~2 MB (Google's guidance for payloads);
 * - Google's error text is never passed on (it can contain sheet content); the app gets a plain, stable error.
 * Only `spreadsheets.batchUpdate` writes (Google applies one batchUpdate atomically), never `values.batchUpdate`.
 */
const API = 'https://sheets.googleapis.com/v4/spreadsheets';
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface SheetsAccessProvider { (): Promise<{ spreadsheetId: string; accessToken: string }> }
export interface SheetsClientOptions { fetch?: typeof fetch; retries?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> }

export class SheetsClient {
  private readonly f: typeof fetch;
  private readonly retries: number;
  private readonly base: number;
  private readonly sleep: (ms: number) => Promise<void>;
  calls = 0;   // for health / quota visibility

  constructor(private readonly access: SheetsAccessProvider, o: SheetsClientOptions = {}) {
    this.f = o.fetch ?? fetch; this.retries = o.retries ?? 5; this.base = o.baseDelayMs ?? 500;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async call<T>(method: 'GET' | 'POST', path: (id: string) => string, body?: unknown): Promise<T> {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    if (raw && Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new HttpError(413, 'sheets_write_too_large', 'This change is too big for one Google Sheets update. Make smaller changes, or move this app to a database.');
    for (let attempt = 0; ; attempt++) {
      const { spreadsheetId, accessToken } = await this.access();
      let res: Response;
      try {
        this.calls++;
        res = await this.f(`${API}/${encodeURIComponent(spreadsheetId)}${path(spreadsheetId)}`, {
          method, headers: { authorization: `Bearer ${accessToken}`, ...(raw ? { 'content-type': 'application/json' } : {}) }, body: raw, signal: AbortSignal.timeout(20_000)
        });
      } catch {
        if (attempt < this.retries) { await this.sleep(this.delay(attempt)); continue; }
        throw new HttpError(503, 'datastore_unavailable', 'Google Sheets is not reachable right now. Try again in a minute.');
      }
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < this.retries) {
        const after = Number(res.headers.get('retry-after'));
        await this.sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : this.delay(attempt));
        continue;
      }
      if (res.status === 429) throw new HttpError(503, 'sheets_busy', 'Google Sheets is busy (too many changes this minute). Try again shortly.');
      if (res.status === 401 || res.status === 403) throw new HttpError(503, 'datastore_unavailable', 'One no longer has access to this Google Sheet. Connect it again (Settings, Your database).');
      if (res.status === 404) throw new HttpError(503, 'datastore_unavailable', 'This app\'s Google Sheet was not found (deleted or moved to the bin?). Connect a Google Sheet again.');
      throw new HttpError(502, 'sheets_error', 'Google Sheets did not accept the change. Try again.');
    }
  }

  private delay(attempt: number) { return Math.min(this.base * 2 ** attempt, 30_000) * (0.5 + Math.random() / 2); }

  /** Tab ids and titles. */
  async tabs(): Promise<{ sheetId: number; title: string }[]> {
    const r = await this.call<{ sheets?: { properties: { sheetId: number; title: string } }[] }>('GET', () => '?fields=sheets.properties(sheetId%2Ctitle)');
    return (r.sheets ?? []).map((s) => s.properties);
  }

  /** Every cell of these tabs, as strings (we write strings only; numbers stay exact). */
  async read(titles: string[]): Promise<Map<string, string[][]>> {
    const out = new Map<string, string[][]>();
    if (!titles.length) return out;
    const q = titles.map((t) => `ranges=${encodeURIComponent(`'${t}'`)}`).join('&');
    const r = await this.call<{ valueRanges?: { values?: unknown[][] }[] }>('GET', () => `/values:batchGet?${q}&majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE`);
    (r.valueRanges ?? []).forEach((vr, i) => out.set(titles[i]!, (vr.values ?? []).map((row) => row.map((c) => (c === null || c === undefined ? '' : String(c))))));
    return out;
  }

  /** ONE atomic batchUpdate. */
  async batchUpdate(requests: unknown[]): Promise<void> {
    if (!requests.length) return;
    await this.call('POST', () => ':batchUpdate', { requests });
  }
}
