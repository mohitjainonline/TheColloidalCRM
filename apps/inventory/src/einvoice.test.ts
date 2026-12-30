import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ackTime, hsnProblem, parseIrnResults, uqcFor } from './einvoice.js';

test('units map to UQC: own choice first, then common words', () => {
  assert.equal(uqcFor('Kg', {}), 'KGS');
  assert.equal(uqcFor('pcs', {}), 'PCS');
  assert.equal(uqcFor('NOS', {}), 'NOS');
  assert.equal(uqcFor('peti', {}), null);
  assert.equal(uqcFor('peti', { peti: 'BOX' }), 'BOX');
});
test('HSN: 4/6/8 digits, at least what the turnover band needs', () => {
  assert.equal(hsnProblem('1006', 4), '');
  assert.match(hsnProblem('1006', 6), /at least 6/);
  assert.match(hsnProblem('10061', 4), /4, 6 or 8/);
  assert.match(hsnProblem(null, 4), /missing/);
});
test('IRN results found in any shape; ack time is Indian time', () => {
  const r = parseIrnResults([{ irn: 'f'.repeat(64), DocDtls: { No: 'INV-1' }, AckNo: 1, AckDt: '2026-12-30 10:00:00' }]);
  assert.deepEqual([r.length, r[0]!.docNo, r[0]!.ackNo], [1, 'INV-1', '1']);
  assert.equal(new Date(ackTime('2026-12-30 10:00:00', null)).toISOString(), '2026-12-30T04:30:00.000Z');
});
