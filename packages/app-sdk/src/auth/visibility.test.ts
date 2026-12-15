// Unit tests: who a person sees (N1b) as apps read it from core's token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packId, packVisible, seesUser, switchOn, unpackId, unpackVisible, visibleUsers } from './visibility.js';

test('VISIBILITY: packed ids round-trip in 22 characters; 500 people stay small', () => {
  const ids = Array.from({ length: 500 }, () => randomUUID());
  for (const id of ids.slice(0, 5)) { assert.equal(packId(id).length, 22); assert.equal(unpackId(packId(id)), id); }
  const packed = packVisible(ids);
  assert.equal(packed.length, 500 * 22);
  assert.deepEqual([...(unpackVisible(packed) as Set<string>)].sort(), [...ids].sort());
  assert.equal(packVisible('*'), '*');
  assert.equal(unpackVisible('*'), '*');
  assert.throws(() => packId('not-a-uuid'));
});

test('VISIBILITY: the token decides; without it the old rule (customer.all / *); no person = no limit', () => {
  const me = randomUUID(), tl = randomUUID(), other = randomUUID();
  // own scope packed by core (always includes the person)
  const own = { userId: me, perms: ['customer.read'], vis: { customers: packVisible([me]) } };
  assert.deepEqual([...visibleUsers(own)!], [me]);
  assert.equal(seesUser(own, me), true);
  assert.equal(seesUser(own, other), false);
  assert.equal(seesUser(own, null), false);
  // a team: the person + their teammates
  const team = { userId: tl, perms: ['customer.read'], vis: { customers: packVisible([me]) } };
  assert.equal(seesUser(team, me), true);
  assert.equal(seesUser(team, tl), true);          // always themselves
  assert.equal(seesUser(team, other), false);
  // everyone
  const all = { userId: me, perms: ['customer.read'], vis: { customers: '*' } };
  assert.equal(visibleUsers(all), null);
  assert.equal(seesUser(all, null), true);
  // a scope set to "own" wins over customer.all (core also drops customer.all from such a person's permissions)
  assert.equal(seesUser({ userId: me, perms: ['customer.all'], vis: { customers: packVisible([me]) } }, other), false);
  // no vis: pre-N1b rule
  assert.equal(visibleUsers({ userId: me, perms: ['customer.all'] }), null);
  assert.equal(visibleUsers({ userId: me, perms: ['*'] }), null);
  assert.deepEqual([...visibleUsers({ userId: me, perms: ['customer.read'] })!], [me]);
  // another module without vis: only '*' sees all
  assert.deepEqual([...visibleUsers({ userId: me, perms: ['customer.all'] }, 'leads')!], [me]);
  // no person
  assert.equal(visibleUsers({ perms: [] }), null);
  // switches
  assert.equal(switchOn({ userId: me, perms: [], vsw: ['export'] }, 'export'), true);
  assert.equal(switchOn({ userId: me, perms: [] }, 'export'), false);
  assert.equal(switchOn({ userId: me, perms: ['*'] }, 'export'), true);
  assert.equal(switchOn({ perms: [] }, 'export'), true);
});
