/**
 * An in-memory Google Sheets (API v4 subset) for tests: spreadsheets.get (tab properties), values.batchGet, and
 * spreadsheets.batchUpdate with addSheet, updateCells, appendCells, deleteDimension (rows), appendDimension and
 * addProtectedRange. Like Google: a batchUpdate is applied atomically (any invalid request = nothing changes), reads trim
 * trailing empty cells and rows, appendCells writes after the last row that has data. Faults can be injected.
 */
type Grid = string[][];
interface Tab { sheetId: number; title: string; grid: Grid; protectedRanges: number }

export class FakeGoogleSheets {
  private books = new Map<string, Map<string, Tab>>();
  batchUpdates = 0;
  reads = 0;
  private faults: { status: number; times: number; on: 'read' | 'write' | 'any' }[] = [];

  /** A spreadsheet as core creates it: one `_meta` tab with its header row. */
  create(id: string): string {
    this.books.set(id, new Map([['_meta', { sheetId: 1, title: '_meta', grid: [['app_prefix', 'version', 'name', 'applied_at']], protectedRanges: 0 }]]));
    return id;
  }
  clearFaults() { this.faults = []; }
  /** The next `times` calls (reads, writes or any) answer with `status`. */
  fail(status: number, times = 1, on: 'read' | 'write' | 'any' = 'any') { this.faults.push({ status, times, on }); }
  /** A person editing a cell by hand (row/col 0-based, row 0 = header). */
  edit(id: string, title: string, row: number, col: number, value: string) {
    const t = this.books.get(id)!.get(title)!;
    while (t.grid.length <= row) t.grid.push([]);
    const r = t.grid[row]!; while (r.length <= col) r.push('');
    r[col] = value;
  }
  grid(id: string, title: string): Grid { return trim(this.books.get(id)?.get(title)?.grid ?? []); }
  titles(id: string): string[] { return [...(this.books.get(id)?.keys() ?? [])]; }

  private fault(kind: 'read' | 'write'): number | undefined {
    const f = this.faults.find((x) => x.on === 'any' || x.on === kind);
    if (!f) return undefined;
    if (--f.times <= 0) this.faults.splice(this.faults.indexOf(f), 1);
    return f.status;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    const m = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(u.pathname);
    if (!m || u.host !== 'sheets.googleapis.com') return json(404, { error: { message: 'unknown' } });
    const book = this.books.get(decodeURIComponent(m[1]!));
    const write = init?.method === 'POST';
    const f = this.fault(write ? 'write' : 'read');
    if (f) return json(f, { error: { code: f, message: 'injected' } });
    if (!book) return json(404, { error: { message: 'not found' } });
    if (!write && m[2] === '') return json(200, { sheets: [...book.values()].map((t) => ({ properties: { sheetId: t.sheetId, title: t.title } })) });
    if (!write && m[2] === '/values:batchGet') {
      this.reads++;
      const titles = u.searchParams.getAll('ranges').map((r) => r.replace(/^'(.*)'$/, '$1'));
      return json(200, { valueRanges: titles.map((t) => ({ range: t, values: trim(book.get(t)?.grid ?? []) })) });
    }
    if (write && m[2] === ':batchUpdate') {
      const { requests } = JSON.parse(String(init!.body)) as { requests: Record<string, any>[] };
      const next = new Map([...book].map(([k, t]) => [k, { ...t, grid: t.grid.map((r) => [...r]) }]));
      const byId = (id: number) => [...next.values()].find((t) => t.sheetId === id);
      try {
        for (const q of requests) {
          if (q.addSheet) {
            const p = q.addSheet.properties;
            if (next.has(p.title) || byId(p.sheetId)) throw new Error('duplicate sheet');
            next.set(p.title, { sheetId: p.sheetId, title: p.title, grid: [], protectedRanges: 0 });
          } else if (q.updateCells) {
            const t = byId(q.updateCells.start.sheetId); if (!t) throw new Error('no sheet');
            q.updateCells.rows.forEach((row: { values: { userEnteredValue?: { stringValue?: string; numberValue?: number } }[] }, i: number) => {
              const ri = q.updateCells.start.rowIndex + i;
              while (t.grid.length <= ri) t.grid.push([]);
              row.values.forEach((cell, j) => {
                const ci = (q.updateCells.start.columnIndex ?? 0) + j; const r = t.grid[ri]!;
                while (r.length <= ci) r.push('');
                const v = cell.userEnteredValue;
                r[ci] = v?.stringValue ?? (v?.numberValue !== undefined ? String(v.numberValue) : '');
              });
            });
          } else if (q.appendCells) {
            const t = byId(q.appendCells.sheetId); if (!t) throw new Error('no sheet');
            let last = t.grid.length - 1; while (last >= 0 && !t.grid[last]!.some((c) => c !== '')) last--;
            t.grid.length = last + 1;
            for (const row of q.appendCells.rows as { values: { userEnteredValue?: { stringValue?: string; numberValue?: number } }[] }[]) {
              t.grid.push(row.values.map((c) => c.userEnteredValue?.stringValue ?? (c.userEnteredValue?.numberValue !== undefined ? String(c.userEnteredValue.numberValue) : '')));
            }
          } else if (q.deleteDimension) {
            const r = q.deleteDimension.range; const t = byId(r.sheetId); if (!t || r.dimension !== 'ROWS') throw new Error('bad delete');
            if (r.startIndex >= t.grid.length) throw new Error('delete past the end');
            t.grid.splice(r.startIndex, r.endIndex - r.startIndex);
          } else if (q.appendDimension || q.addProtectedRange) {
            const id = q.appendDimension?.sheetId ?? q.addProtectedRange.protectedRange.range.sheetId; const t = byId(id); if (!t) throw new Error('no sheet');
            if (q.addProtectedRange) t.protectedRanges++;
          } else throw new Error(`unsupported request ${Object.keys(q)[0]}`);
        }
      } catch (e) { return json(400, { error: { code: 400, message: (e as Error).message } }); }   // atomic: nothing applied
      this.batchUpdates++;
      this.books.set(decodeURIComponent(m[1]!), next);
      return json(200, { replies: [] });
    }
    return json(404, { error: { message: 'unknown call' } });
  }) as typeof fetch;
}

/** As Google returns values: no trailing empty cells in a row, no trailing empty rows. */
function trim(g: Grid): Grid {
  const rows = g.map((r) => { const x = [...r]; while (x.length && x[x.length - 1] === '') x.pop(); return x; });
  while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
  return rows;
}
