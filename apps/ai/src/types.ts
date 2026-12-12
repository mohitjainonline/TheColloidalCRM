export type AiProviderId = 'openai' | 'anthropic' | 'gemini' | 'azure_openai' | 'openrouter';

export interface AiMessage { role: 'user' | 'assistant'; content: string }
export interface AiRequest {
  system?: string;
  messages: AiMessage[];
  maxOutputTokens: number;
  temperature?: number;
}
export interface AiUsage { inputTokens: number | null; outputTokens: number | null }
export interface AiResponse { text: string; usage: AiUsage; model: string }

/** What the gateway needs to call one tenant connection. `secrets` come from the vault, `config` is non-secret. */
export interface AiConnectionRef {
  id: string;
  provider: AiProviderId;
  secrets: { apiKey: string };
  config: { model: string; endpoint?: string; deployment?: string; apiVersion?: string; role?: 'primary' | 'fallback' | 'standby' };
}

export type AiErrorCode =
  | 'not_configured'    // tenant has no connected AI provider
  | 'auth'              // provider rejected the key
  | 'rate_limited'      // provider 429
  | 'timeout'
  | 'provider_error'    // 5xx / overloaded / empty answer
  | 'bad_request'       // provider rejected the request (e.g. unknown model)
  | 'content_blocked'   // provider safety filter
  | 'quota_exceeded';   // OUR per-tenant limits (rate / daily requests / daily tokens)

/**
 * Normalized error. `message` is always safe to show/log: it never contains provider response bodies, request content or keys.
 */
export class AiError extends Error {
  constructor(public readonly code: AiErrorCode, message: string, public readonly retryable = false) { super(message); }
}

export type FetchLike = typeof fetch;
