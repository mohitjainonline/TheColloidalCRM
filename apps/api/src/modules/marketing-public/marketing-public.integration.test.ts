// Integration tests (N5): core's unsubscribe door for the Marketing app — the page and the one-click POST reach the
// Marketing app of that business only, as plain HTML with a locked-down CSP; a bad token / business never asks the app.
// The Marketing app is a stand-in (the app itself has its own tests).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPool, type Pool } from '@crm/db';
import { loadConfig } from '@crm/shared';
import { generateKeyPair } from '@crm/app-sdk';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../app.js';

const enabled = !!process.env.DATABASE_URL && !!process.env.DATABASE_ADMIN_URL;
const skip = enabled ? false : 'no database configured';
const run = Date.now().toString(36);
const coreKeys = generateKeyPair(), mktKeys = generateKeyPair();

const appCalls: { host: string; op: string; body: Record<string, unknown> }[] = [];
let appAnswer: (op: string) => { status: number; json: unknown } = () => ({ status: 200, json: { html: '<p>ok</p>' } });
const appFetch = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString() : String(init?.body ?? '{}');
  const op = u.pathname.replace('/_api/', '');
  appCalls.push({ host: u.hostname, op, body: JSON.parse(raw || '{}') });
  const a = appAnswer(op);
  return new Response(JSON.stringify(a.json), { status: a.status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

let app: FastifyInstance; let admin: Pool;
before(async () => {
  if (!enabled) return;
  const base = loadConfig();
  admin = createPool(base.DATABASE_ADMIN_URL!, 3);
  const config = { ...base, CORE_SIGNING_KEY: coreKeys.privateKey, APP_PUBLIC_KEYS: `marketing=${Buffer.from(mktKeys.publicKey).toString('base64')}`, PUBLIC_APP_URL: 'https://one.example.com' };
  app = await buildApp({ config, pool: createPool(config.DATABASE_URL, 3), adminPool: admin, otpSender: { async send() {} }, appFetch });
});
after(async () => { if (app) await app.close(); if (admin) await admin.end(); });

test('MARKETING DOOR: the unsubscribe page and the one-click POST reach the Marketing app of that business only', { skip }, async () => {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `mkdoor-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Mk Owner', businessName: `Mk Door Co ${run}` } });
  assert.equal(r.statusCode, 201, r.body);
  const tid = r.json().tenantId as string;
  const TOKEN = 'Abc_def-ghi_jklmnopqrstuvwx';
  appCalls.length = 0;
  appAnswer = (op) => ({ status: 200, json: { html: op === 'unsub_page' ? '<!doctype html><form method="post"><button>Unsubscribe</button></form>' : '<p>You are unsubscribed</p>' } });
  const page = await app.inject({ method: 'GET', url: `/public/marketing/${tid}/u/${TOKEN}` });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-type']), /text\/html/);
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
  assert.match(page.body, /Unsubscribe/);
  assert.deepEqual([appCalls[0]!.host, appCalls[0]!.op, appCalls[0]!.body.token], ['app-marketing', 'unsub_page', TOKEN]);
  // a mail app's one-click unsubscribe (RFC 8058) and the page's button
  const one = await app.inject({ method: 'POST', url: `/public/marketing/${tid}/u/${TOKEN}`, payload: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(one.statusCode, 200);
  assert.match(one.body, /unsubscribed/);
  assert.equal(appCalls.at(-1)!.op, 'unsubscribe');
  // the app's "not found" stays a 404 page
  appAnswer = () => ({ status: 200, json: { html: '<p>Link not found</p>', code: 404 } });
  assert.equal((await app.inject({ method: 'GET', url: `/public/marketing/${tid}/u/${TOKEN}` })).statusCode, 404);
  // a bad token / unknown business: 404, the app is not asked
  const n = appCalls.length;
  assert.equal((await app.inject({ method: 'GET', url: `/public/marketing/${tid}/u/short` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/public/marketing/0190d6a0-0000-7000-8000-00000000dead/u/${TOKEN}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/public/marketing/nope/u/${TOKEN}` })).statusCode, 404);
  assert.equal(appCalls.length, n);
  // the app is down: a plain "try again" page, never an error trace
  appAnswer = () => ({ status: 503, json: { error: { code: 'down', message: 'x' } } });
  const down = await app.inject({ method: 'GET', url: `/public/marketing/${tid}/u/${TOKEN}` });
  assert.equal(down.statusCode, 503);
  assert.match(down.body, /try again/i);
});
