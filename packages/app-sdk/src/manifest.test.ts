import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineManifest } from './manifest.js';
import { uuidv7 } from './ids.js';

const base = { slug: 'orders', name: 'Orders', version: '1.0.0', priceMonthlyInr: 299, tablePrefix: 'ord_', engines: ['postgres' as const] };

test('manifest: a valid manifest gets defaults and is frozen', () => {
  const m = defineManifest({ ...base, dependsOn: ['customers', 'products'], events: { emits: ['order.created'] } });
  assert.deepEqual(m.dependsOn, ['customers', 'products']);
  assert.deepEqual(m.events.consumes, []);
  assert.equal(m.trialDays, 0);
  assert.ok(Object.isFrozen(m));
});

test('manifest: bad slug, prefix, event name, self-dependency and foreign scope are refused', () => {
  assert.throws(() => defineManifest({ ...base, slug: 'Orders!' }), /slug/);
  assert.throws(() => defineManifest({ ...base, tablePrefix: 'orders' }), /tablePrefix/);
  assert.throws(() => defineManifest({ ...base, events: { emits: ['OrderCreated'] } }), /events/);
  assert.throws(() => defineManifest({ ...base, dependsOn: ['orders'] }), /depend on itself/);
  assert.throws(() => defineManifest({ ...base, provides: [{ name: 'reserve', scope: 'inventory:reserve' }] }), /must start with "orders:"/);
  assert.throws(() => defineManifest({ ...base, engines: [] }), /engines/);
});

test('ids: uuidv7 is a valid v7 uuid and sorts by time', () => {
  const a = uuidv7(1_700_000_000_000), b = uuidv7(1_700_000_000_001);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(a < b);
  assert.notEqual(uuidv7(), uuidv7());
});
