// Unit tests (no database): safe HTML, the mail-server address check, templates with variables, who sees a thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packVisible } from '@crm/app-sdk';
import { safeHtml, textToHtml } from './sanitize.js';
import { checkMailHost, isPublicIp } from './safety.js';
import { fill, missingIn, unknownVariables, variablesIn } from './templates.js';
import { seesAll, seesThread } from './visibility.js';
import { PRESETS } from './presets.js';
import { mailRuleHit, serverReason } from './app.js';
import { compose, parseHead, serverSavesSent, snippetOf } from './mail.js';

test('SAFE HTML: scripts, styles, forms, frames and event handlers go; links open safely; remote images wait for "Show images"', () => {
  const evil = `<div onclick="steal()">Hi <b>there</b><script>alert(1)</script><style>body{display:none}</style>
    <img src="https://tracker.example.com/open.gif?id=9" onerror="x()"><img src="data:image/png;base64,iVBORw0KGgo=">
    <a href="javascript:alert(1)">bad</a><a href="https://shop.example.com/pay">pay</a><form action="https://x"><input name=p></form>
    <iframe src="https://evil"></iframe><img src="cid:logo1"></div>`;
  const r = safeHtml(evil, { cid: (c) => (c === 'logo1' ? 'data:image/png;base64,AAAA' : null) });
  assert.ok(!/script|onclick|onerror|<style|<form|<input|<iframe|javascript:/i.test(r.html), r.html);
  assert.match(r.html, /<b>there<\/b>/);
  assert.match(r.html, /<a href="https:\/\/shop\.example\.com\/pay" target="_blank" rel="noopener noreferrer nofollow">pay<\/a>/);
  assert.ok(!r.html.includes('tracker.example.com'), 'a remote image was loaded before "Show images"');
  assert.equal(r.blockedImages, 1);
  assert.match(r.html, /<img alt="\[image\]" data-blocked="1" \/>/);
  assert.match(r.html, /data:image\/png;base64,iVBORw0KGgo=/);              // inline images stay
  assert.match(r.html, /src="data:image\/png;base64,AAAA"/);                // cid: images come from the mail itself
  const shown = safeHtml(evil, { showImages: true });
  assert.match(shown.html, /tracker\.example\.com/);
  assert.match(shown.html, /referrerpolicy="no-referrer"/);
  assert.equal(textToHtml('a <b> & https://x.example.com/p?q=1\nline'), 'a &lt;b&gt; &amp; <a href="https://x.example.com/p?q=1" target="_blank" rel="noopener noreferrer nofollow">https://x.example.com/p?q=1</a><br>line');
});

test('MAIL SERVER CHECK (SSRF): public names only, mail ports only, private / loopback / metadata addresses refused', async () => {
  const lookup = async (h: string) => (h === 'mail.example.com' ? ['93.184.216.34'] : h === 'inside.example.com' ? ['10.1.2.3'] : h === 'meta.example.com' ? ['169.254.169.254'] : h === 'v6.example.com' ? ['::ffff:127.0.0.1'] : []);
  assert.deepEqual(await checkMailHost('MAIL.example.com.', 993, 'imap', lookup), { host: 'mail.example.com', address: '93.184.216.34', port: 993 });
  assert.equal((await checkMailHost('mail.example.com', 587, 'smtp', lookup)).port, 587);
  for (const [h, port, kind, msg] of [['inside.example.com', 993, 'imap', /not publicly reachable/], ['meta.example.com', 465, 'smtp', /not publicly reachable/], ['v6.example.com', 993, 'imap', /not publicly reachable/],
    ['127.0.0.1', 993, 'imap', /as a name/], ['localhost', 993, 'imap', /as a name|not publicly/], ['mail.local', 993, 'imap', /not publicly/], ['mail.example.com', 143, 'imap', /993/], ['mail.example.com', 25, 'smtp', /465|587/],
    ['nowhere.example.com', 993, 'imap', /not publicly reachable|does not resolve/]] as const)
    await assert.rejects(checkMailHost(h, port, kind, lookup), msg, `${h}:${port}`);
  assert.deepEqual([isPublicIp('8.8.8.8'), isPublicIp('192.168.1.1'), isPublicIp('::1'), isPublicIp('fd00::1')], [true, false, false, false]);
  // presets: every preset uses the allowed ports (the "Other" one is filled in by the subscriber)
  for (const p of PRESETS.filter((x) => x.key !== 'other')) { assert.equal(p.imap.port, 993, p.key); assert.ok([465, 587].includes(p.smtp.port), p.key); assert.ok(p.help.length > 20); }
});

test('TEMPLATES: variables found once each, typos refused, missing values stay visible', () => {
  const subject = 'Invoice {{invoice.number}} from {{business.name}}';
  const body = 'Namaste {{customer.name}},\nPlease pay {{ invoice.due }} here: {{pay_link}}\n{{customer.name}} ji, thank you. {{custmer.name}}';
  assert.deepEqual(variablesIn(subject, body), ['invoice.number', 'business.name', 'customer.name', 'invoice.due', 'pay_link', 'custmer.name']);
  assert.deepEqual(unknownVariables(subject, body), ['custmer.name']);
  const v = { 'invoice.number': 'INV-7', 'business.name': 'Colloidal', 'customer.name': 'Sharma', 'invoice.due': '₹1,180.00' };
  assert.equal(fill(subject, v), 'Invoice INV-7 from Colloidal');
  assert.match(fill(body, v), /Please pay ₹1,180\.00 here: \[pay_link\]/);
  assert.deepEqual(missingIn(v, subject, body), ['pay_link', 'custmer.name']);
});

test('WHO SEES A THREAD: owner all; salesperson their customers\' mail and mail given to them; unknown senders and private mail by switch', () => {
  const owner = { userId: 'u-owner', perms: ['*'] };
  const sp1 = randomUUID(), sp2 = randomUUID(), tl = randomUUID();
  const own = (uid: string, people: string[], vsw: string[] = []) => ({ userId: uid, perms: ['email.read'], vis: { email: packVisible(people) }, vsw });
  const agent1 = own(sp1, [sp1]); const lead = own(tl, [tl, sp1, sp2]);
  const admin = { userId: randomUUID(), perms: ['email.read', 'customer.all', 'email.manage'], vis: { email: '*' }, vsw: ['email_unknown'] };
  const owners = new Map<string, string | null>([['c1', sp1], ['c2', sp2], ['c3', null]]);
  const t = (x: object) => ({ private: false, assigned_user_id: null, customer_ids: [], ...x });
  const mine = t({ customer_ids: ['c1'] }), theirs = t({ customer_ids: ['c2'] }), unknown = t({}), given = t({ assigned_user_id: sp1 }), priv = t({ customer_ids: ['c1'], private: true }), nobody = t({ customer_ids: ['c3'] });
  const sees = (ctx: object, x: object) => seesThread(ctx as never, x, owners);
  assert.deepEqual([mine, theirs, unknown, given, priv, nobody].map((x) => sees(owner, x)), [true, true, true, true, true, true]);
  assert.deepEqual([mine, theirs, unknown, given, priv, nobody].map((x) => sees(agent1, x)), [true, false, false, true, false, false]);
  assert.deepEqual([mine, theirs, unknown, given, priv, nobody].map((x) => sees(lead, x)), [true, true, false, true, false, false]);
  assert.deepEqual([mine, theirs, unknown, given, priv, nobody].map((x) => sees(admin, x)), [true, true, true, true, false, true]);
  assert.equal(sees(own(sp1, [sp1], ['email_unknown', 'email_private']), unknown), true);
  assert.equal(sees(own(sp1, [sp1], ['email_private']), priv), true);
  assert.equal(sees({ perms: [] }, priv), true);   // the app itself (sync, notifications)
  assert.deepEqual([seesAll(owner as never), seesAll(admin as never), seesAll(agent1 as never)], [true, true, false]);
});

test('MAIL BITS: a composed reply carries In-Reply-To / References; Gmail keeps Sent itself; server errors in plain words', async () => {
  const { raw, messageId } = await compose({ from: { address: 'sales@shop.example.com', name: 'Shop' }, to: [{ address: 'a@x.example.com', name: '' }], cc: [], bcc: [{ address: 'hidden@x.example.com', name: '' }],
    subject: 'Re: Order', text: 'ok', inReplyTo: '<m1@x>', references: ['<m0@x>', '<m1@x>'] }, 'shop.example.com');
  const h = await parseHead(raw);
  assert.equal(h.messageId, messageId);
  assert.deepEqual([h.inReplyTo, h.references], ['<m1@x>', ['<m0@x>', '<m1@x>']]);
  assert.ok(!raw.toString().includes('hidden@x.example.com'), 'Bcc leaked into the message');
  assert.deepEqual([serverSavesSent('smtp.gmail.com'), serverSavesSent('smtp.office365.com'), serverSavesSent('smtp.zoho.in')], [true, true, false]);
  assert.equal(serverReason(Object.assign(new Error('x'), { authenticationFailed: true })), 'the email or password was not accepted');
  assert.equal(serverReason(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })), 'the server name was not found');
  assert.equal(serverReason(new Error('self signed certificate')), 'the server\'s security certificate is not valid');
  assert.equal(serverReason(new Error('pass=hunter2 something odd')), 'connection problem');   // never the server's own text
});

test('SNIPPET: image links (trackers) from an HTML mail\'s text form stay out of the list', async () => {
  const { raw } = await compose({ from: { address: 'g@x.example.com', name: '' }, to: [{ address: 's@x.example.com', name: '' }], cc: [], bcc: [], subject: 'Rates', text: '',
    html: '<p>Hello, please share your <b>December rate list</b>.</p><img src="https://track.example.com/p.gif">' }, 'x.example.com');
  const s = snippetOf((await parseHead(raw)).text);
  assert.equal(s, 'Hello, please share your December rate list.');
  assert.equal(snippetOf('See [cid:logo123] and [https://a.example.com/x] ok'), 'See and ok');
});

test('LEAD EMAILS: which new mails go to the Leads app (a portal by its sending domain, sender / subject words; an empty rule never)', () => {
  assert.equal(mailRuleHit([{ provider: 'indiamart' }], 'buyleads@indiamart.com', 'Enquiry'), true);
  assert.equal(mailRuleHit([{ provider: 'indiamart' }], 'x@indiamart.com.evil.example', 'Enquiry'), false);
  assert.equal(mailRuleHit([{ provider: '99acres' }], 'alerts@mail.99acres.com', 'x'), true);
  assert.equal(mailRuleHit([{ subject: 'site visit' }], 'a@b.example', 'Site Visit request'), true);
  assert.equal(mailRuleHit([{ from: 'dealer' }, { provider: 'justdial' }], 'friend@b.example', 'hello'), false);
  assert.equal(mailRuleHit([{}], 'a@b.example', 'anything'), false);
});
