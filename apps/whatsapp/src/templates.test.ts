// WhatsApp templates (P40), pure parts: Meta's rules in plain words, the components Meta wants, the way back for editing and
// sending, the starter library (English + Hindi) passing the rules, Meta's API calls and errors, and the template message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetaGraphSender, PermanentSendError } from './meta.js';
import { MetaTemplateApi, STARTERS, checkTemplate, fromComponents, metaError, render, sendComponents, slots, starterDraft, toComponents, type Draft } from './templates.js';

const base = (o: Partial<Draft> = {}): Draft => ({ name: 'order_update', language: 'en', category: 'UTILITY', header: null, body: { text: 'Hello {{1}}, your order {{2}} is ready for pickup today.', examples: ['Sharma Stores', 'ORD-00012'] }, footer: null, buttons: [], ...o });
const msgs = (d: Draft) => checkTemplate(d).map((p) => p.message);

test('rules: a good template passes; each Meta rule is explained in plain words', () => {
  assert.deepEqual(checkTemplate(base()), []);
  assert.match(msgs(base({ name: 'Order Update' })).join(), /small letters/);
  assert.match(msgs(base({ body: { text: '{{1}}, your order is ready for pickup today.', examples: ['A'] } })).join(), /cannot start with a variable/);
  assert.match(msgs(base({ body: { text: 'Hello friend, your order number is {{1}}', examples: ['A'] } })).join(), /cannot end with a variable/);
  assert.match(msgs(base({ body: { text: 'Hello {{1}}, your order {{3}} is ready for pickup today.', examples: ['A', 'B', 'C'] } })).join(), /numbered in order/);
  assert.match(msgs(base({ body: { text: 'Hello {{1}} {{2}} is ready for pickup today.', examples: ['A', 'B'] } })).join(), /text between two variables/);
  assert.match(msgs(base({ body: { text: 'Hi {{1}}, {{2}}, {{3}} ok.', examples: ['A', 'B', 'C'] } })).join(), /Too many variables/);
  assert.match(msgs(base({ body: { text: 'Hello {{1}}, your order {{2}} is ready for pickup today.', examples: ['Sharma'] } })).join(), /example for \{\{2\}\}/);
  assert.match(msgs(base({ body: { text: 'x'.repeat(1025), examples: [] } })).join(), /at most 1024/);
  assert.match(msgs(base({ header: { text: 'Order {{1}} and {{2}}' } })).join(), /at most one variable/);
  assert.match(msgs(base({ header: { text: 'Order {{1}}' } })).join(), /example for \{\{1\}\}/);
  assert.match(msgs(base({ footer: 'Thanks {{1}}' })).join(), /Footer: no variables/);
  assert.match(msgs(base({ buttons: [{ type: 'QUICK_REPLY', text: 'x'.repeat(26) }] })).join(), /1 to 25 characters/);
  assert.match(msgs(base({ buttons: [{ type: 'URL', text: 'Pay', url: 'https://shop.example/{{1}}/pay' }] })).join(), /very end/);
  assert.match(msgs(base({ buttons: [{ type: 'URL', text: 'Pay', url: 'https://shop.example/pay/{{1}}' }] })).join(), /example for the end/);
  assert.match(msgs(base({ buttons: [{ type: 'PHONE_NUMBER', text: 'Call', phone: 'abc' }] })).join(), /country code/);
  assert.match(msgs(base({ buttons: [1, 2, 3].map(() => ({ type: 'URL' as const, text: 'Go', url: 'https://a.example' })) })).join(), /At most 2 website/);
  // one-time codes: Meta writes the text
  assert.deepEqual(checkTemplate(base({ category: 'AUTHENTICATION', body: { text: '', examples: [] }, auth: { securityNote: true, expiryMinutes: 10 } })), []);
});

test('components: what Meta wants, quick replies first, and back again for editing and sending', () => {
  const d = base({ header: { text: 'Order {{1}}', example: 'ORD-1' }, footer: 'Reply STOP to unsubscribe',
    buttons: [{ type: 'URL', text: 'Track', url: 'https://shop.example/t/{{1}}', example: 'abc' }, { type: 'QUICK_REPLY', text: 'Thanks' }, { type: 'PHONE_NUMBER', text: 'Call', phone: '+919810012345' }] });
  const c = toComponents(d);
  assert.deepEqual(c[0], { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}', example: { header_text: ['ORD-1'] } });
  assert.deepEqual(c[1], { type: 'BODY', text: d.body.text, example: { body_text: [['Sharma Stores', 'ORD-00012']] } });
  assert.deepEqual(c[2], { type: 'FOOTER', text: 'Reply STOP to unsubscribe' });
  assert.deepEqual((c[3] as { buttons: { type: string }[] }).buttons.map((b) => b.type), ['QUICK_REPLY', 'URL', 'PHONE_NUMBER']);
  assert.deepEqual((c[3] as { buttons: unknown[] }).buttons[1], { type: 'URL', text: 'Track', url: 'https://shop.example/t/{{1}}', example: ['abc'] });
  const back = fromComponents({ name: d.name, language: 'en', category: 'UTILITY', components: c });
  assert.equal(back.body.text, d.body.text); assert.deepEqual(back.body.examples, ['Sharma Stores', 'ORD-00012']); assert.equal(back.header?.text, 'Order {{1}}');
  assert.deepEqual(slots(back).map((s) => s.key), ['header.1', 'body.1', 'body.2', 'button.1']);
  const v = { 'header.1': 'ORD-9', 'body.1': 'Gupta\nTraders', 'body.2': 'ORD-9', 'button.1': 'xyz' };
  assert.deepEqual(sendComponents(back, v), [
    { type: 'header', parameters: [{ type: 'text', text: 'ORD-9' }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Gupta Traders' }, { type: 'text', text: 'ORD-9' }] },   // no new lines in values (Meta refuses them)
    { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'xyz' }] }]);
  assert.equal(render(back, v), 'Order ORD-9\nHello Gupta\nTraders, your order ORD-9 is ready for pickup today.\nReply STOP to unsubscribe\n[Thanks] [Track: https://shop.example/t/xyz] [Call]');
  assert.deepEqual(toComponents(base({ category: 'AUTHENTICATION', auth: { securityNote: true, expiryMinutes: 5 } })), [
    { type: 'BODY', add_security_recommendation: true }, { type: 'FOOTER', code_expiration_minutes: 5 }, { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] }]);
});

test('starter library: every starter, in English and Hindi, passes Meta\'s rules; UTILITY for updates, MARKETING for offers', () => {
  const keys = STARTERS.map((s) => s.key);
  for (const k of ['order_confirmed', 'order_dispatched', 'invoice_payment_link', 'payment_reminder', 'payment_received', 'back_in_stock', 'new_product']) assert.ok(keys.includes(k), k);
  for (const s of STARTERS) {
    assert.deepEqual(s.drafts.map((d) => d.language).sort(), ['en', 'hi'], s.key);
    assert.equal(s.category, ['back_in_stock', 'new_product'].includes(s.key) ? 'MARKETING' : 'UTILITY', s.key);
    for (const dr of s.drafts) {
      const d = starterDraft(s, dr, { business: 'Sharma Traders', payLink: 'https://one.example/pay/abc' });
      assert.deepEqual(checkTemplate(d), [], `${s.key} ${dr.language}`);
      assert.equal(dr.fields.length, new Set([...dr.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])).size, `${s.key} ${dr.language}: one field per variable`);
    }
  }
  assert.match(STARTERS.find((s) => s.key === 'payment_reminder')!.drafts[1]!.body, /भुगतान/);
});

test('Meta API: list follows Meta\'s pages; create, edit and delete call the documented addresses; errors become our codes', async () => {
  const calls: { url: string; method: string; body?: any; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined, auth: (init.headers as Record<string, string>).authorization ?? '' });
    if (url.includes('/message_templates?fields=')) return new Response(JSON.stringify({ data: [{ id: '1', name: 'a', language: 'en', category: 'UTILITY', status: 'APPROVED' }], paging: { next: 'https://graph.facebook.com/v21.0/77/message_templates?after=X' } }));
    if (url.includes('after=X')) return new Response(JSON.stringify({ data: [{ id: '2', name: 'b', language: 'hi', category: 'MARKETING', status: 'PENDING' }], paging: { next: 'https://evil.example/next' } }));
    if (init.method === 'POST' && url.endsWith('/message_templates')) return new Response(JSON.stringify({ id: '555', status: 'PENDING', category: 'UTILITY' }));
    return new Response(JSON.stringify({ success: true }));
  }) as unknown as typeof fetch;
  const api = new MetaTemplateApi('v21.0', f);
  const list = await api.list({ accessToken: 'EAAB-tok', wabaId: '77' });
  assert.deepEqual(list.map((t) => t.id), ['1', '2']);   // a "next" page outside Meta is not followed
  assert.equal(calls.length, 2); assert.equal(calls[0]!.auth, 'Bearer EAAB-tok');
  assert.match(calls[0]!.url, /^https:\/\/graph\.facebook\.com\/v21\.0\/77\/message_templates\?fields=id,name,language,category,status,components,rejected_reason,quality_score,last_updated_time&limit=100$/);
  assert.deepEqual(await api.create({ accessToken: 't', wabaId: '77', name: 'a', language: 'en', category: 'UTILITY', components: [{ type: 'BODY', text: 'x' }] }), { id: '555', status: 'PENDING', category: 'UTILITY' });
  assert.deepEqual(calls.at(-1)!.body, { name: 'a', language: 'en', category: 'UTILITY', components: [{ type: 'BODY', text: 'x' }] });
  await api.edit({ accessToken: 't', templateId: '555', components: [] });
  assert.equal(calls.at(-1)!.url, 'https://graph.facebook.com/v21.0/555');
  await api.remove({ accessToken: 't', wabaId: '77', name: 'a b', templateId: '555' });
  assert.deepEqual([calls.at(-1)!.method, calls.at(-1)!.url], ['DELETE', 'https://graph.facebook.com/v21.0/77/message_templates?name=a%20b&hsm_id=555']);
  assert.equal(metaError(401, { code: 190 }).code, 'meta_token_invalid');
  assert.equal(metaError(403, { code: 200 }).code, 'meta_no_permission');
  assert.equal(metaError(400, { code: 100, error_subcode: 2388024 }).code, 'template_exists');
  const e = metaError(400, { code: 100, error_user_title: 'Invalid parameter', error_user_msg: 'Body has too many variables EAABsecret' });
  assert.equal(e.code, 'meta_template_refused'); assert.doesNotMatch(e.message, /EAABsecret/);
});

test('template message: Meta\'s shape (name, language code, parameters); template errors get our codes', async () => {
  const seen: any[] = [];
  const f = (async (_u: string, init: RequestInit) => { seen.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ messages: [{ id: 'wamid.T' }] })); }) as unknown as typeof fetch;
  const s = new MetaGraphSender('v21.0', f);
  assert.deepEqual(await s.sendTemplate({ accessToken: 't', phoneNumberId: '1', to: '919810000001', template: { name: 'order_confirmed', language: 'hi', components: [{ type: 'body', parameters: [{ type: 'text', text: 'Sharma' }] }] } }), { messageId: 'wamid.T' });
  assert.deepEqual(seen[0], { messaging_product: 'whatsapp', recipient_type: 'individual', to: '919810000001', type: 'template',
    template: { name: 'order_confirmed', language: { code: 'hi' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Sharma' }] }] } });
  const bad = new MetaGraphSender('v21.0', (async () => new Response(JSON.stringify({ error: { code: 132001 } }), { status: 400 })) as unknown as typeof fetch);
  await assert.rejects(bad.sendTemplate({ accessToken: 't', phoneNumberId: '1', to: '91', template: { name: 'x', language: 'en', components: [] } }), (e: Error) => e instanceof PermanentSendError && e.message === 'template_not_found');
});
