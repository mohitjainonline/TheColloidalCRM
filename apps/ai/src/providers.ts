import { AiError, type AiConnectionRef, type AiProviderId, type AiRequest, type AiResponse, type FetchLike } from './types.js';

/**
 * Provider adapters: the ONLY place that knows each vendor's wire format.
 * Written against the vendors' documentation; response/error shapes are parsed defensively and error text from the
 * provider is NEVER copied into our errors (it can echo prompts or key fragments), only the HTTP status is used.
 * Re-verify endpoints / versions / parameter names against the current docs before relying on a new model family.
 */
export interface ProviderAdapter {
  call(conn: AiConnectionRef, req: AiRequest, fetchImpl: FetchLike, timeoutMs: number): Promise<AiResponse>;
}

// Azure resource hostnames only: the endpoint is tenant-supplied, so anything else would be an SSRF vector.
const AZURE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com)$/;
export function isAllowedAzureEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && AZURE_HOST.test(u.hostname) && (u.pathname === '/' || u.pathname === '');
  } catch { return false; }
}

async function post(fetchImpl: FetchLike, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<any> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (e) {
    const timedOut = (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError';
    throw new AiError(timedOut ? 'timeout' : 'provider_error', timedOut ? 'The AI provider timed out' : 'Could not reach the AI provider', true);
  }
  if (!res.ok) {
    // Google answers a wrong API key with 400 (not 401): read only its machine reason code, never its text
    if (res.status === 400) {
      const j = await res.json().catch(() => null) as { error?: { details?: { reason?: string }[]; status?: string } } | null;
      if (j?.error?.details?.some((d) => d?.reason === 'API_KEY_INVALID' || d?.reason === 'API_KEY_SERVICE_BLOCKED')) throw statusToError(401);
    }
    throw statusToError(res.status);
  }
  try { return await res.json(); } catch { throw new AiError('provider_error', 'The AI provider returned an unreadable response', true); }
}

export function statusToError(status: number): AiError {
  if (status === 401 || status === 403) return new AiError('auth', 'The AI provider rejected the API key (check the key and its permissions)');
  if (status === 402) return new AiError('rate_limited', 'Your AI account has no credit left (add credit with your AI provider, e.g. openrouter.ai → Credits)');
  if (status === 429) return new AiError('rate_limited', 'The AI provider rate limit or quota was reached', true);
  if (status === 408) return new AiError('timeout', 'The AI provider timed out', true);
  if (status >= 500 || status === 529) return new AiError('provider_error', `The AI provider is unavailable (status ${status})`, true);
  return new AiError('bad_request', `The AI provider rejected the request (status ${status}); check the model name`);
}

const empty = () => new AiError('provider_error', 'The AI provider returned an empty answer', true);
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------- OpenAI + Azure OpenAI (Chat Completions)
function openAiBody(model: string | null, req: AiRequest) {
  return {
    ...(model ? { model } : {}),
    messages: [...(req.system ? [{ role: 'system', content: req.system }] : []), ...req.messages],
    max_completion_tokens: req.maxOutputTokens, // max_tokens is deprecated by OpenAI
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {})
  };
}
function parseOpenAi(json: any, model: string): AiResponse {
  const choice = json?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') throw new AiError('content_blocked', 'The AI provider blocked this request (content filter)');
  const text = choice?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw empty();
  return { text, model: typeof json.model === 'string' ? json.model : model, usage: { inputTokens: int(json.usage?.prompt_tokens), outputTokens: int(json.usage?.completion_tokens) } };
}

export const openai: ProviderAdapter = {
  async call(conn, req, f, t) {
    const json = await post(f, 'https://api.openai.com/v1/chat/completions', { authorization: `Bearer ${conn.secrets.apiKey}` }, openAiBody(conn.config.model, req), t);
    return parseOpenAi(json, conn.config.model);
  }
};

export const azureOpenai: ProviderAdapter = {
  async call(conn, req, f, t) {
    const { endpoint, deployment, apiVersion } = conn.config;
    if (!endpoint || !deployment || !apiVersion || !isAllowedAzureEndpoint(endpoint)) throw new AiError('bad_request', 'Azure OpenAI connection is not configured correctly');
    const url = `${new URL(endpoint).origin}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`;
    const json = await post(f, url, { 'api-key': conn.secrets.apiKey }, openAiBody(null, req), t); // the deployment selects the model
    return parseOpenAi(json, conn.config.model);
  }
};

// ---------------------------------------------------------------- OpenRouter (OpenAI-compatible Chat Completions)
// The key comes from OpenRouter's own "Connect" window (OAuth PKCE, done by core): the subscriber types nothing.
// Billed to the subscriber's OpenRouter account. Model ids look like "openai/gpt-4o-mini"; "openrouter/auto" lets OpenRouter pick.
/**
 * Model "free": OpenRouter's no-cost models (ids ending in ":free"; checked 2026-12-14), tried in this order, so a free
 * model that is busy or withdrawn falls through to the next (OpenRouter's `models` routing). OpenRouter's limits for free
 * models: 20 a minute, 50 a day (1000 a day once the account has bought 10 credits). The companies behind free models may
 * keep and use the questions; the screen says so.
 */
export const OPENROUTER_FREE_MODELS = ['google/gemma-4-31b-it:free', 'z-ai/glm-5.3:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'];
export const OPENROUTER_FREE = 'free';
export const openrouter: ProviderAdapter = {
  async call(conn, req, f, t) {
    const free = conn.config.model === OPENROUTER_FREE;
    const body = free ? { ...openAiBody(null, req), models: OPENROUTER_FREE_MODELS } : openAiBody(conn.config.model, req);
    let json: any;
    try { json = await post(f, 'https://openrouter.ai/api/v1/chat/completions', { authorization: `Bearer ${conn.secrets.apiKey}`, 'X-OpenRouter-Title': 'One' }, body, t); }
    catch (e) {
      if (free && e instanceof AiError && e.code === 'rate_limited' && e.retryable)
        throw new AiError('rate_limited', 'Today\'s free AI limit is used up (OpenRouter allows 50 free questions a day). It resets tomorrow; or add 10 dollars of credit once at openrouter.ai for 1000 a day, or choose a paid model.');
      throw e;
    }
    return parseOpenAi(json, free ? 'free' : conn.config.model);
  }
};

// ---------------------------------------------------------------- Anthropic (Messages)
export const anthropic: ProviderAdapter = {
  async call(conn, req, f, t) {
    const json = await post(f, 'https://api.anthropic.com/v1/messages',
      { 'x-api-key': conn.secrets.apiKey, 'anthropic-version': '2023-06-01' },
      { model: conn.config.model, max_tokens: req.maxOutputTokens, ...(req.system ? { system: req.system } : {}), messages: req.messages, ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) }, t);
    if (json?.stop_reason === 'refusal') throw new AiError('content_blocked', 'The AI provider declined this request');
    const text = (Array.isArray(json?.content) ? json.content : []).filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('');
    if (!text.trim()) throw empty();
    return { text, model: typeof json.model === 'string' ? json.model : conn.config.model, usage: { inputTokens: int(json.usage?.input_tokens), outputTokens: int(json.usage?.output_tokens) } };
  }
};

// ---------------------------------------------------------------- Google Gemini (generateContent)
export const gemini: ProviderAdapter = {
  async call(conn, req, f, t) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(conn.config.model)}:generateContent`;
    const json = await post(f, url, { 'x-goog-api-key': conn.secrets.apiKey }, {
      contents: req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
      generationConfig: { maxOutputTokens: req.maxOutputTokens, ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) }
    }, t);
    if (json?.promptFeedback?.blockReason) throw new AiError('content_blocked', 'The AI provider blocked this request (safety filter)');
    const cand = json?.candidates?.[0];
    if (cand?.finishReason === 'SAFETY') throw new AiError('content_blocked', 'The AI provider blocked this answer (safety filter)');
    const text = (Array.isArray(cand?.content?.parts) ? cand.content.parts : []).map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
    if (!text.trim()) throw empty();
    return { text, model: conn.config.model, usage: { inputTokens: int(json.usageMetadata?.promptTokenCount), outputTokens: int(json.usageMetadata?.candidatesTokenCount) } };
  }
};

export const PROVIDERS: Record<AiProviderId, ProviderAdapter> = { openai, anthropic, gemini, azure_openai: azureOpenai, openrouter };
