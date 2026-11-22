// Mail configuration selection (lib/mailer.ts). No mail is sent and no
// connection is made: nodemailer transports only connect on send/verify.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sharedSmtp, newsletterSmtp, submissionsSmtp, createMailTransport } from '../src/lib/mailer';

const legacyEnv = {
  EMAIL_USER: 'news@gmail.example', EMAIL_PASSWORD: 'gmail-app-password',
  SUBMISSIONS_EMAIL_USER: 'contact@pluggpress.example', SUBMISSIONS_EMAIL_PASSWORD: 'mailbox-password',
};
const sharedEnv = { SMTP_USER: 'contact@pluggpress.example', SMTP_PASSWORD: 'mailbox-password' };

describe('mailer configuration', () => {
  test('nothing configured -> both systems disabled', () => {
    assert.equal(newsletterSmtp({}), null);
    assert.equal(submissionsSmtp({}), null);
  });

  test("legacy (today's Vercel) config is unchanged: Gmail for newsletter, Private Email for submissions", () => {
    const n = newsletterSmtp(legacyEnv)!;
    assert.equal(n.kind, 'legacy-gmail');
    assert.deepEqual(n.transport, { service: 'gmail', auth: { user: 'news@gmail.example', pass: 'gmail-app-password' } });
    assert.equal(n.from, 'news@gmail.example');
    const s = submissionsSmtp(legacyEnv)!;
    assert.equal(s.kind, 'legacy-privateemail');
    assert.deepEqual(s.transport, { host: 'mail.privateemail.com', port: 587, secure: false, auth: { user: 'contact@pluggpress.example', pass: 'mailbox-password' } });
    assert.equal(s.from, 'contact@pluggpress.example');
  });

  test('shared mailbox: both systems use one Private Email login on 587 with STARTTLS required', () => {
    for (const cfg of [newsletterSmtp(sharedEnv)!, submissionsSmtp(sharedEnv)!]) {
      assert.equal(cfg.kind, 'shared');
      assert.deepEqual(cfg.transport, { host: 'mail.privateemail.com', port: 587, secure: false, requireTLS: true, auth: { user: 'contact@pluggpress.example', pass: 'mailbox-password' } });
      assert.equal(cfg.from, 'contact@pluggpress.example');
    }
  });

  test('shared mailbox takes precedence over legacy settings when both exist', () => {
    const env = { ...legacyEnv, ...sharedEnv };
    assert.equal(newsletterSmtp(env)!.kind, 'shared');
    assert.equal(submissionsSmtp(env)!.kind, 'shared');
    assert.equal(newsletterSmtp(env)!.transport.service, undefined);
  });

  test('half-configured shared mailbox falls back to legacy (never a passwordless login)', () => {
    assert.equal(sharedSmtp({ SMTP_USER: 'a@b.example' }), null);
    assert.equal(newsletterSmtp({ ...legacyEnv, SMTP_USER: 'a@b.example' })!.kind, 'legacy-gmail');
  });

  test('host / port 465 / SMTP_FROM overrides', () => {
    const c = sharedSmtp({ ...sharedEnv, SMTP_HOST: 'smtp.example', SMTP_PORT: '465', SMTP_FROM: 'news@pluggpress.example' })!;
    assert.deepEqual([c.transport.host, c.transport.port, c.transport.secure, c.transport.requireTLS], ['smtp.example', 465, true, false]);
    assert.equal(c.from, 'news@pluggpress.example');
    assert.throws(() => sharedSmtp({ ...sharedEnv, SMTP_PORT: 'abc' }));
  });

  test('transport is created with the shared settings without connecting', () => {
    const t = createMailTransport(sharedSmtp(sharedEnv)!) as unknown as { options: Record<string, unknown> };
    assert.equal(t.options.host, 'mail.privateemail.com');
    assert.equal(t.options.port, 587);
    assert.equal(t.options.requireTLS, true);
  });
});
