// N15 "?" Help: the bundled guides are up to date with docs/guides, carry no team-only text, and every page / app
// points at a guide (and section) that exists.   cd apps/web && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { build, publicMarkdown } from './gen-guides.mjs';

// the web app's TypeScript modules, turned into JavaScript for this test (this Node has no TypeScript support)
const dir = mkdtempSync(path.join(tmpdir(), 'help-test-'));
const load = async (rel) => {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
  const out = path.join(dir, path.basename(rel).replace(/\.ts$/, '.mjs'));
  writeFileSync(out, ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  return import(out);
};
const { helpFor, APP_GUIDE } = await load('../lib/help.ts');
const { GUIDES } = await load('../lib/guides.generated.ts');

test('HELP: the bundled guides match docs/guides (run gen-guides.mjs after changing a guide)', () => {
  assert.equal(readFileSync(new URL('../lib/guides.generated.ts', import.meta.url), 'utf8'), build());
});

test('HELP: team-only parts never get into the app; a leak or a half marker stops the build', () => {
  const all = JSON.stringify(GUIDES);
  for (const bad of ['/data/', 'crm.env', 'backup-secrets', 'For the One team', '<!-- team']) assert.ok(!all.includes(bad), bad);
  assert.equal(publicMarkdown('a\n<!-- team -->\nsecret /data/crm.env\n<!-- /team -->\nb'), 'a\nb');
  assert.throws(() => publicMarkdown('see /data/crm.env'), /meant for the team/);
  assert.throws(() => publicMarkdown('<!-- team -->\nhalf'), /unbalanced/);
});

test('HELP: every page and every app points at a guide and section that exist', () => {
  const has = (t) => { const g = GUIDES.find((x) => x.slug === t.slug); return !!g && (!t.section || g.sections.some((s) => s.id === t.section)); };
  for (const [slug, t] of Object.entries(APP_GUIDE)) assert.ok(has(t), `app ${slug} → ${t.slug}#${t.section ?? ''}`);
  for (const p of ['/app', '/app/customers', '/app/products', '/app/apps', '/app/settings', '/app/assistant', '/app/tools', '/app/billing', '/app/x/leads/sources', '/app/x/inventory/orders', '/app/x/unknown'])
    assert.ok(has(helpFor(p)), p);
  for (const hash of ['#team', '#roles', '#data']) assert.ok(has(helpFor('/app/settings', hash)), hash);
  assert.equal(helpFor('/app/settings', '#team').slug, 'team');
  assert.equal(helpFor('/app/x/leads').slug, 'leads');
  assert.deepEqual(helpFor('/app/x/inventory/orders'), { slug: 'getting-started', section: '4-orders-and-invoices' });
});
