// Pure unit tests (no database): provider wire formats, response parsing, error normalization, SSRF allow-list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, isAllowedAzureEndpoint, statusToError } from './providers.js';
import { AiError, type AiConnectionRef, type AiRequest } from './types.js';

const req: AiRequest = { system: 'be brief', messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'sum it' }], maxOutputTokens: 200, temperature: 0.2 };
const KEY = 'sk-unit-test-key-1234567890';
const conn = (provider: AiConnectionRef['provider'], config: Partial<AiConnectionRef['config']> = {}): AiConnectionRef =>
  ({ id: 'c1', provider, secrets: { apiKey: KEY }, config: { model: 'm-1', ...config } });

type Seen = { url: string; headers: Record<string, string>; body: any; init: RequestInit };
function fakeFetch(respond: () => Response): { f: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)), init });
    return respond();
  }) as unknown as typeof fetch;
  return { f, seen };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const call = (p: AiConnectionRef, f: typeof fetch) => PROVIDERS[p.provider].call(p, req, f, 5000);

test('openai: endpoint, bearer auth, system message, max_completion_tokens; parses text and usage', async () => {
  const { f, seen } = fakeFetch(() => json({ model: 'gpt-x', choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  const r = await call(conn('openai'), f);
  assert.equal(seen[0]!.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(seen[0]!.body.messages[0], { role: 'system', content: 'be brief' });
  assert.equal(seen[0]!.body.messages.length, 4);
  assert.deepEqual([seen[0]!.body.model, seen[0]!.body.max_completion_tokens, seen[0]!.body.temperature], ['m-1', 200, 0.2]);
  assert.equal('max_tokens' in seen[0]!.body, false);
  assert.equal(seen[0]!.init.redirect, 'error'); // a provider (or MITM) can't bounce the request to another host
  assert.deepEqual(r, { text: 'Hello!', model: 'gpt-x', usage: { inputTokens: 12, outputTokens: 3 } });
});

test('openrouter: OpenAI-compatible endpoint, bearer auth, app title, the chosen model; parses text and usage', async () => {
  const { f, seen } = fakeFetch(() => json({ model: 'openai/gpt-4o-mini', choices: [{ message: { content: 'Namaste' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } }));
  const r = await call(conn('openrouter', { model: 'openrouter/auto' }), f);
  assert.equal(seen[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(seen[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.equal(seen[0]!.headers['X-OpenRouter-Title'], 'One');
  assert.deepEqual([seen[0]!.body.model, seen[0]!.body.messages[0].role], ['openrouter/auto', 'system']);
  assert.equal(seen[0]!.init.redirect, 'error');
  assert.deepEqual(r, { text: 'Namaste', model: 'openai/gpt-4o-mini', usage: { inputTokens: 9, outputTokens: 2 } });
  await assert.rejects(call(conn('openrouter'), fakeFetch(() => json({ error: { message: 'no credits' } }, 402)).f), (e: AiError) => e.code === 'rate_limited' && !e.retryable && /no credit/.test(e.message));
});

test('openrouter free: no model, the free models as fallbacks in order; the daily free limit gets its own message', async () => {
  const { f, seen } = fakeFetch(() => json({ model: 'google/gemma-4-31b-it:free', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  const r = await call(conn('openrouter', { model: 'free' }), f);
  assert.equal('model' in seen[0]!.body, false);
  assert.ok(Array.isArray(seen[0]!.body.models) && seen[0]!.body.models.length >= 2 && seen[0]!.body.models.every((m: string) => m.endsWith(':free')));
  assert.equal(r.model, 'google/gemma-4-31b-it:free');
  await assert.rejects(call(conn('openrouter', { model: 'free' }), fakeFetch(() => json({}, 429)).f), (e: AiError) => e.code === 'rate_limited' && /50 free questions a day/.test(e.message));
  // a paid model keeps the general message
  await assert.rejects(call(conn('openrouter', { model: 'openai/gpt-x' }), fakeFetch(() => json({}, 429)).f), (e: AiError) => e.code === 'rate_limited' && !/free/.test(e.message));
});

test('gemini: a wrong API key (Google answers 400 API_KEY_INVALID) is a key problem, not a model problem', async () => {
  const bad = { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } };
  await assert.rejects(call(conn('gemini'), fakeFetch(() => json(bad, 400)).f), (e: AiError) => e.code === 'auth' && /API key/.test(e.message) && !/not valid\. Please/.test(e.message));
  await assert.rejects(call(conn('gemini'), fakeFetch(() => json({ error: { status: 'INVALID_ARGUMENT' } }, 400)).f), (e: AiError) => e.code === 'bad_request');
});

test('openai: content_filter, empty and malformed answers are normalized', async () => {
  await assert.rejects(call(conn('openai'), fakeFetch(() => json({ choices: [{ message: { content: null }, finish_reason: 'content_filter' }] })).f), (e: AiError) => e.code === 'content_blocked' && !e.retryable);
  await assert.rejects(call(conn('openai'), fakeFetch(() => json({ choices: [{ message: { content: '  ' }, finish_reason: 'stop' }] })).f), (e: AiError) => e.code === 'provider_error' && e.retryable);
  await assert.rejects(call(conn('openai'), fakeFetch(() => json({})).f), (e: AiError) => e.code === 'provider_error');
  await assert.rejects(call(conn('openai'), fakeFetch(() => new Response('<html>oops</html>', { status: 200 })).f), (e: AiError) => e.code === 'provider_error');
});

test('anthropic: x-api-key + version header, top-level system, joins text blocks, reads usage', async () => {
  const { f, seen } = fakeFetch(() => json({ model: 'claude-x', content: [{ type: 'text', text: 'A' }, { type: 'tool_use', id: 'x' }, { type: 'text', text: 'B' }], usage: { input_tokens: 20, output_tokens: 7 }, stop_reason: 'end_turn' }));
  const r = await call(conn('anthropic'), f);
  assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/messages');
  assert.deepEqual([seen[0]!.headers['x-api-key'], seen[0]!.headers['anthropic-version']], [KEY, '2023-06-01']);
  assert.equal(seen[0]!.headers.authorization, undefined);
  assert.deepEqual([seen[0]!.body.system, seen[0]!.body.max_tokens, seen[0]!.body.messages.length], ['be brief', 200, 3]);
  assert.deepEqual(r, { text: 'AB', model: 'claude-x', usage: { inputTokens: 20, outputTokens: 7 } });
  await assert.rejects(call(conn('anthropic'), fakeFetch(() => json({ content: [{ type: 'text', text: 'no' }], stop_reason: 'refusal' })).f), (e: AiError) => e.code === 'content_blocked');
});

test('gemini: model in path, x-goog-api-key header, model/user roles, systemInstruction, safety blocks', async () => {
  const { f, seen } = fakeFetch(() => json({ candidates: [{ content: { parts: [{ text: 'X' }, { text: 'Y' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2 } }));
  const r = await call(conn('gemini', { model: 'gemini-test' }), f);
  assert.equal(seen[0]!.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
  assert.equal(seen[0]!.headers['x-goog-api-key'], KEY);
  assert.deepEqual(seen[0]!.body.contents.map((c: { role: string }) => c.role), ['user', 'model', 'user']);
  assert.deepEqual(seen[0]!.body.systemInstruction, { parts: [{ text: 'be brief' }] });
  assert.deepEqual(seen[0]!.body.generationConfig, { maxOutputTokens: 200, temperature: 0.2 });
  assert.deepEqual(r, { text: 'XY', model: 'gemini-test', usage: { inputTokens: 9, outputTokens: 2 } });
  await assert.rejects(call(conn('gemini'), fakeFetch(() => json({ promptFeedback: { blockReason: 'SAFETY' } })).f), (e: AiError) => e.code === 'content_blocked');
  await assert.rejects(call(conn('gemini'), fakeFetch(() => json({ candidates: [{ finishReason: 'SAFETY' }] })).f), (e: AiError) => e.code === 'content_blocked');
  // a model name can't escape the URL path
  const evil = fakeFetch(() => json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }));
  await call(conn('gemini', { model: 'x/../../evil?y=1' }), evil.f);
  assert.ok(!evil.seen[0]!.url.includes('?y=1') && !evil.seen[0]!.url.includes('/../'));
});

test('azure openai: resource URL with deployment + api-version, api-key header, no model in body', async () => {
  const cfg = { endpoint: 'https://my-res.openai.azure.com', deployment: 'gpt-prod', apiVersion: '2024-10-21' };
  const { f, seen } = fakeFetch(() => json({ choices: [{ message: { content: 'Az' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  const r = await call(conn('azure_openai', cfg), f);
  assert.equal(seen[0]!.url, 'https://my-res.openai.azure.com/openai/deployments/gpt-prod/chat/completions?api-version=2024-10-21');
  assert.equal(seen[0]!.headers['api-key'], KEY);
  assert.equal(seen[0]!.headers.authorization, undefined);
  assert.equal('model' in seen[0]!.body, false);
  assert.equal(r.text, 'Az');
  // misconfigured / hostile endpoints never reach fetch
  const never = fakeFetch(() => { throw new Error('should not be called'); });
  for (const endpoint of ['http://x.openai.azure.com', 'https://169.254.169.254', 'https://evil.com', 'https://x.openai.azure.com.evil.com', 'https://x.openai.azure.com:8443']) {
    await assert.rejects(call(conn('azure_openai', { ...cfg, endpoint }), never.f), (e: AiError) => e.code === 'bad_request');
  }
  assert.equal(never.seen.length, 0);
});

test('azure endpoint allow-list (SSRF guard)', () => {
  for (const ok of ['https://my-res.openai.azure.com', 'https://my-res.cognitiveservices.azure.com', 'https://a.openai.azure.com/']) assert.equal(isAllowedAzureEndpoint(ok), true, ok);
  for (const bad of ['http://my-res.openai.azure.com', 'https://openai.azure.com', 'https://my-res.openai.azure.com.evil.com', 'https://evil.com/.openai.azure.com',
    'https://user:pw@my-res.openai.azure.com', 'https://my-res.openai.azure.com:444', 'https://my-res.openai.azure.com/some/path', 'https://127.0.0.1', 'https://localhost',
    'https://[::1]', 'https://my_res.openai.azure.com', 'ftp://my-res.openai.azure.com', 'not a url', '']) assert.equal(isAllowedAzureEndpoint(bad), false, bad);
});

test('HTTP status -> normalized error; provider error bodies are never copied', async () => {
  const code = (s: number) => statusToError(s).code;
  assert.deepEqual([401, 403, 429, 408, 500, 503, 529, 400, 404, 422].map(code), ['auth', 'auth', 'rate_limited', 'timeout', 'provider_error', 'provider_error', 'provider_error', 'bad_request', 'bad_request', 'bad_request']);
  assert.deepEqual([429, 500, 529, 408].map((s) => statusToError(s).retryable), [true, true, true, true]);
  assert.deepEqual([401, 400, 404].map((s) => statusToError(s).retryable), [false, false, false]);

  const leaky = fakeFetch(() => json({ error: { message: `Incorrect API key provided: ${KEY}. Prompt was: hello` } }, 401));
  await assert.rejects(call(conn('openai'), leaky.f), (e: AiError) => {
    assert.equal(e.code, 'auth');
    assert.ok(!e.message.includes(KEY) && !e.message.includes('hello') && !e.message.includes('Incorrect'));
    return true;
  });
});

test('network failures and timeouts are normalized and retryable', async () => {
  const timeout = (async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }) as unknown as typeof fetch;
  const down = (async () => { throw new TypeError(`fetch failed: connect ECONNREFUSED while sending ${KEY}`); }) as unknown as typeof fetch;
  await assert.rejects(call(conn('openai'), timeout), (e: AiError) => e.code === 'timeout' && e.retryable);
  await assert.rejects(call(conn('openai'), down), (e: AiError) => {
    assert.ok(e.code === 'provider_error' && e.retryable && !e.message.includes(KEY));
    return true;
  });
});
