import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitTax, stateCodeFromGstin } from './gst.js';

test('state code comes from the first two GSTIN digits', () => {
  assert.equal(stateCodeFromGstin('27ABCDE1234F1Z5'), '27');
  assert.equal(stateCodeFromGstin(' 29abcde1234f1z5'.trim()), '29');
  assert.equal(stateCodeFromGstin('bad'), null);
  assert.equal(stateCodeFromGstin(null), null);
});

test('intra-state splits into CGST+SGST that always add up (odd paise go to SGST)', () => {
  assert.deepEqual(splitTax(3600n, true), { cgst: 1800n, sgst: 1800n, igst: 0n });
  const odd = splitTax(1525n, true);
  assert.deepEqual(odd, { cgst: 762n, sgst: 763n, igst: 0n });
  assert.equal(odd.cgst + odd.sgst, 1525n);
});

test('inter-state is all IGST', () => {
  assert.deepEqual(splitTax(3600n, false), { cgst: 0n, sgst: 0n, igst: 3600n });
});
