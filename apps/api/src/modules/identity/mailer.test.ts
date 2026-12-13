// Unit tests (no network): the platform email (Gmail SMTP) composes the code and invite mails and sends to email only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SmtpMailer, composeMail } from './mailer.js';

test('MAILER: verification code and team invite mails; from = MAIL_FROM or the Gmail address; no email = nothing sent; html escaped', async () => {
  const sent: any[] = [];
  const t = { async sendMail(m: any) { sent.push(m); } };
  const m = new SmtpMailer({ host: 'smtp.gmail.com', port: 465, user: 'one.mailer@gmail.com', pass: 'app-pass-xyz' }, t);
  await m.send({ email: 'a@x.example' }, '123456', 'verify_email');
  assert.equal(sent[0].from, 'One by The Colloidal <one.mailer@gmail.com>');
  assert.equal(sent[0].to, 'a@x.example');
  assert.match(sent[0].subject, /^123456 is your One code$/);
  assert.match(sent[0].text, /123456/);
  await m.send({ email: 'b@x.example' }, 'https://one.example.com/join/tok', 'team_invite', { business: 'Sharma <Traders>' });
  assert.equal(sent[1].subject, 'Join Sharma <Traders> on One');
  assert.match(sent[1].text, /https:\/\/one\.example\.com\/join\/tok/);
  assert.match(sent[1].html, /Sharma &lt;Traders&gt;/);
  assert.ok(!sent[1].html.includes('<Traders>'));
  await m.send({ mobile: '+919999999999' }, '111111', 'verify_email');
  assert.equal(sent.length, 2);
  const f = new SmtpMailer({ host: 'h', port: 587, user: 'u@gmail.com', pass: 'p', from: 'One <u@gmail.com>' }, t);
  await f.send({ email: 'c@x.example' }, '222222', 'verify_email');
  assert.equal(sent[2].from, 'One <u@gmail.com>');
  assert.equal(composeMail('https://l', 'team_invite').subject, 'You are invited to a team on One');
});
