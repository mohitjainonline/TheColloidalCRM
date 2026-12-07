// Unit tests (no database): Meta's send errors become short safe codes; Meta's text (which can repeat the token) is never kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetaGraphSender, PermanentSendError, TransientSendError, sendErrorCode } from './meta.js';

const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
const send = (f: typeof fetch) => new MetaGraphSender('v21.0', f).sendText({ accessToken: 'EAABsecret123', phoneNumberId: '1', to: '91', body: 'hi' });

test('send errors: codes, never Meta text or the token', async () => {
  await assert.rejects(send(reply(401, { error: { code: 190, message: 'Malformed access token EAABsecret123' } })), (e: Error) => e instanceof PermanentSendError && e.message === 'access_token_invalid');
  await assert.rejects(send(reply(400, { error: { code: 131030, message: 'Recipient phone number not in allowed list' } })), (e: Error) => e.message === 'recipient_not_allowed');
  await assert.rejects(send(reply(400, { error: { code: 999999, message: 'something EAABsecret123' } })), (e: Error) => e.message === 'meta_error_999999' && !e.message.includes('EAAB'));
  await assert.rejects(send(reply(400, {})), (e: Error) => e.message === 'provider_status_400');
  await assert.rejects(send(reply(503, {})), (e: Error) => e instanceof TransientSendError);
  assert.equal(sendErrorCode(131047, 400), 'outside_24h_window_template_required');
  assert.deepEqual(await send(reply(200, { messages: [{ id: 'wamid.ok' }] })), { messageId: 'wamid.ok' });
});
