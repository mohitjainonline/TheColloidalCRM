// N8 integration: the One MCP server's OAuth 2.1 flow (metadata, dynamic registration, consent, code + PKCE, token,
// refresh rotation + reuse, revoke in Settings), MCP initialize / tools/list / tools/call as the person (scopes,
// confirm-in-One, forbidden tools, audit tagged ai), and the chat panel with a stand-in model (pending card → confirm),
// AI off, and "no AI key" through the real AI app. Migration 039.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { coreWithInventory, inventoryTestsEnabled, type CoreWithInventory } from '../../test-support/core-with-inventory.js';
import { aiPlanner } from './routes.js';
import type { Plan, Planner } from './engine.js';

const skip = inventoryTestsEnabled ? false : 'no database configured';
const run = Date.now().toString(36);
let h: CoreWithInventory;
const plans: Plan[] = [];
before(async () => {
  if (skip) return;
  let real: Planner | undefined;
  h = await coreWithInventory({ operatorPlanner: async (a, input) => {
    if (input.text.startsWith('real:')) { real ??= aiPlanner(h.opDeps); return real(a, input); }
    return plans.shift() ?? { reply: 'ok', calls: [] };
  } });
});
after(async () => { if (h) await h.close(); });

const call = (tok: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => h.core.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${tok}` } });
const form = (url: string, o: Record<string, string>) => h.core.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(o).toString() });
let rpcId = 0;
const mcp = (tok: string | null, method: string, params: unknown = {}, headers: Record<string, string> = {}) => h.core.inject({ method: 'POST', url: '/mcp',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers },
  payload: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const RESOURCE = 'https://one.thecolloidal.com/api/mcp';

async function connect(tok: string, clientId: string, redirect: string, scopes: string[]) {
  const p = pkce();
  const a = await call(tok, 'POST', '/v1/oauth/authorize', { clientId, redirectUri: redirect, codeChallenge: p.challenge, codeChallengeMethod: 'S256', scopes, state: 'st-1', resource: RESOURCE, decision: 'allow' });
  assert.equal(a.statusCode, 200, a.body);
  const u = new URL(a.json().redirect);
  assert.equal(u.searchParams.get('state'), 'st-1');
  return { code: u.searchParams.get('code')!, verifier: p.verifier };
}

test('MCP: OAuth (metadata, registration, consent, PKCE, refresh rotation), tools as the person, confirm in One, forbidden, revoke', { skip }, async () => {
  const s = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `mcp-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Mohan', businessName: `MCP Co ${run}` } });
  assert.equal(s.statusCode, 201, s.body);
  const tok = s.json().accessToken as string; const tid = s.json().tenantId as string;

  // discovery: 401 points at the protected resource metadata, which points at the authorization server
  const no = await mcp(null, 'initialize');
  assert.equal(no.statusCode, 401);
  assert.match(String(no.headers['www-authenticate']), /^Bearer resource_metadata="https:\/\/one\.thecolloidal\.com\/api\/\.well-known\/oauth-protected-resource"/);
  const prm = (await h.core.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/api/mcp' })).json();
  assert.equal(prm.resource, RESOURCE); assert.deepEqual(prm.authorization_servers, ['https://one.thecolloidal.com/api']);
  const asm = (await h.core.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server/api' })).json();
  assert.equal(asm.authorization_endpoint, 'https://one.thecolloidal.com/oauth/authorize');
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);

  // dynamic client registration
  assert.equal((await h.core.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Evil', redirect_uris: ['http://evil.example/cb'] } })).statusCode, 400);
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await h.core.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude <b>', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } });
  assert.equal(reg.statusCode, 201, reg.body);
  const clientId = reg.json().client_id as string;
  assert.equal(reg.json().client_name, 'Claude b');

  // consent screen data; the page needs a signed-in person
  const info = await call(tok, 'GET', `/v1/oauth/authorize-info?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirect)}&scope=one.read%20one.write`);
  assert.equal(info.statusCode, 200, info.body);
  assert.deepEqual([info.json().client.name, info.json().user, info.json().requested], ['Claude b', 'Mohan', ['one.read', 'one.write']]);
  assert.match(info.json().business, /MCP Co/);
  assert.equal((await h.core.inject({ method: 'GET', url: `/v1/oauth/authorize-info?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirect)}` })).statusCode, 401);
  assert.equal((await call(tok, 'GET', `/v1/oauth/authorize-info?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://other.example/cb')}`)).statusCode, 400);
  const deny = await call(tok, 'POST', '/v1/oauth/authorize', { clientId, redirectUri: redirect, codeChallenge: pkce().challenge, codeChallengeMethod: 'S256', scopes: ['one.read'], decision: 'deny' });
  assert.equal(new URL(deny.json().redirect).searchParams.get('error'), 'access_denied');

  // a wrong PKCE verifier fails (and ends that grant)
  const bad = await connect(tok, clientId, redirect, ['one.read']);
  assert.equal((await form('/oauth/token', { grant_type: 'authorization_code', code: bad.code, code_verifier: pkce().verifier, redirect_uri: redirect, client_id: clientId })).json().error, 'invalid_grant');

  const c = await connect(tok, clientId, redirect, ['one.read', 'one.write']);
  const t = await form('/oauth/token', { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, redirect_uri: redirect, client_id: clientId, resource: RESOURCE });
  assert.equal(t.statusCode, 200, t.body);
  let at = t.json().access_token as string; const rt = t.json().refresh_token as string;
  assert.equal(t.json().scope, 'one.read one.write');
  assert.equal((await form('/oauth/token', { grant_type: 'authorization_code', code: c.code, code_verifier: c.verifier, redirect_uri: redirect, client_id: clientId })).statusCode, 400, 'a code works once');

  // MCP
  const init = await mcp(at, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.statusCode, 200, init.body);
  assert.equal(init.json().result.protocolVersion, '2025-06-18');
  assert.equal((await h.core.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${at}`, 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).statusCode, 202);
  assert.equal((await mcp(at, 'ping', {}, { origin: 'https://evil.example' })).statusCode, 403);
  const tools = (await mcp(at, 'tools/list')).json().result.tools.map((x: { name: string }) => x.name) as string[];
  assert.ok(tools.includes('find_customers') && tools.includes('create_customer') && tools.includes('check_action'));
  assert.ok(!tools.includes('send_email') && !tools.includes('send_whatsapp_template'), 'messages were not allowed');

  const made = (await mcp(at, 'tools/call', { name: 'create_customer', arguments: { businessName: `Sharma Traders ${run}` } })).json().result;
  assert.equal(made.structuredContent.status, 'pending', JSON.stringify(made));
  assert.match(made.content[0].text, /WAITING FOR APPROVAL/);
  const actionId = made.structuredContent.actionId as string;
  assert.equal((await mcp(at, 'tools/call', { name: 'check_action', arguments: { actionId } })).json().result.structuredContent.status, 'pending');
  const pend = await call(tok, 'GET', '/v1/operator/actions?status=pending');
  assert.ok(pend.json().data.some((x: { id: string; client_name: string }) => x.id === actionId && x.client_name === 'Claude b'));
  const ok = await call(tok, 'POST', `/v1/operator/actions/${actionId}/confirm`);
  assert.equal(ok.statusCode, 200, ok.body); assert.equal(ok.json().status, 'done', ok.body);
  assert.equal((await mcp(at, 'tools/call', { name: 'check_action', arguments: { actionId } })).json().result.structuredContent.status, 'done');
  const found = (await mcp(at, 'tools/call', { name: 'find_customers', arguments: { q: `Sharma Traders ${run}` } })).json().result;
  assert.equal(found.structuredContent.status, 'done');
  assert.match(JSON.stringify(found.structuredContent.data), new RegExp(`Sharma Traders ${run}`));
  const role = (await mcp(at, 'tools/call', { name: 'change_user_role', arguments: { role: 'owner' } })).json().result;
  assert.equal(role.isError, true); assert.match(role.content[0].text, /NOT ALLOWED/);
  const audit = (await h.admin.query<{ action: string }>(`SELECT action FROM audit_log WHERE tenant_id=$1 AND actor_type='ai' ORDER BY id`, [tid])).rows.map((r) => r.action);
  for (const x of ['ai.proposed', 'ai.action', 'ai.refused']) assert.ok(audit.includes(x), `${x} in ${audit}`);

  // refresh rotation; reusing an old refresh token ends the connection
  const r2 = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId });
  assert.equal(r2.statusCode, 200, r2.body);
  at = r2.json().access_token;
  assert.equal((await mcp(at, 'ping')).statusCode, 200);
  assert.equal((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId })).json().error, 'invalid_grant');
  assert.equal((await mcp(at, 'ping')).statusCode, 401, 'reuse revoked the whole grant');

  // Settings → Connected AI apps → revoke
  const c2 = await connect(tok, clientId, redirect, ['one.read']);
  const at2 = (await form('/oauth/token', { grant_type: 'authorization_code', code: c2.code, code_verifier: c2.verifier, redirect_uri: redirect, client_id: clientId })).json().access_token;
  assert.equal((await mcp(at2, 'ping')).statusCode, 200);
  const conns = (await call(tok, 'GET', '/v1/oauth/connections')).json().data as { id: string; client_name: string }[];
  assert.equal(conns.length, 1); assert.equal(conns[0]!.client_name, 'Claude b');
  assert.equal((await call(tok, 'POST', `/v1/oauth/connections/${conns[0]!.id}/revoke`)).statusCode, 204);
  const gone = await mcp(at2, 'tools/list');
  assert.equal(gone.statusCode, 401); assert.match(String(gone.headers['www-authenticate']), /invalid_token/);
});

test('CHAT: pending card → confirm creates the product; AI off; no AI key = clear message (real AI app)', { skip }, async () => {
  const s = await h.core.inject({ method: 'POST', url: '/v1/auth/signup', payload: { email: `op-${run}@t.example`, password: 'correct-horse-battery', fullName: 'Op', businessName: `Op Co ${run}` } });
  const tok = s.json().accessToken as string;
  plans.push({ reply: 'Masala Tea add kar raha hoon', calls: [{ tool: 'create_product', args: { name: `Masala Tea ${run}`, sku: `MT-${run}`, basePrice: 250, taxRate: 18 } }] });
  const r = await call(tok, 'POST', '/v1/operator/chat', { text: 'naya product Masala Tea ₹250 18%' });
  assert.equal(r.statusCode, 200, r.body);
  const step = r.json().steps[0];
  assert.equal(step.status, 'pending'); assert.match(step.summary, /₹250 \+ 18% GST/);
  assert.equal((await call(tok, 'GET', `/v1/products?q=MT-${run}`)).json().data.length, 0, 'nothing before the confirm');
  const ok = await call(tok, 'POST', `/v1/operator/actions/${step.actionId}/confirm`);
  assert.equal(ok.json().status, 'done', ok.body);
  assert.equal((await call(tok, 'GET', `/v1/products?q=MT-${run}`)).json().data.length, 1);

  const set = (await call(tok, 'GET', '/v1/operator/settings')).json();
  assert.equal(set.settings.enabled, true); assert.equal(set.mcpUrl, RESOURCE);
  const noKey = await call(tok, 'POST', '/v1/operator/chat', { text: 'real: Sharma ka balance?' });
  assert.equal(noKey.statusCode, 422, noKey.body); assert.match(noKey.json().error.message, /No AI key yet/);
  assert.equal((await call(tok, 'PUT', '/v1/operator/settings', { ...set.settings, enabled: false })).statusCode, 200);
  const off = await call(tok, 'POST', '/v1/operator/chat', { text: 'hi' });
  assert.equal(off.statusCode, 403); assert.equal(off.json().error.code, 'ai_off');
});
