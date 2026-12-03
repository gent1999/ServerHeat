// Double Feature Bundle (ArtistHeat side): webhook rules + the route.
// No network, no real Stripe, no email. The DB suite (route + real Prisma
// store) runs only when TEST_DATABASE_URL points at a THROWAWAY database
// that already has prisma/sql/add-double-feature-bundle.sql applied.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type Stripe from 'stripe';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

import { processStripeEvent, type CompletedData, type SessionMatch } from '../src/lib/stripeWebhookCore';
import { BUNDLE_SHARE_CENTS, newBundleRef, BUNDLE_REF } from '../src/lib/bundle';

const REF = 'df_' + 'a'.repeat(32);
type Row = { id: bigint; stripeSessionId: string | null; paymentStatus: string; paymentAmount: number; paymentId: string | null; submissionType: string; bundleRef: string | null; imageUrl: string | null; bundlePartnerId: bigint | null };

function memoryStore(rows: Row[]) {
  const db = new Map(rows.map((r) => [r.id, { ...r }]));
  const ok = (r: Row, m: SessionMatch) => r.stripeSessionId === m.sessionId || (m.allowMissingStoredSession && r.stripeSessionId === null);
  return {
    db,
    store: {
      async find(id: bigint) {
        const r = db.get(id);
        return r ? { id: r.id, stripeSessionId: r.stripeSessionId, paymentStatus: r.paymentStatus, submissionType: r.submissionType, bundleRef: r.bundleRef } : null;
      },
      async markCompleted(m: SessionMatch, d: CompletedData) {
        const r = db.get(m.id);
        if (!r || r.paymentStatus === 'completed' || !ok(r, m)) return null;
        Object.assign(r, { paymentStatus: 'completed', paymentAmount: d.amountTotal, paymentId: d.paymentIntentId, stripeSessionId: m.sessionId });
        if (d.imageUrl) r.imageUrl = d.imageUrl;
        if (d.bundlePartnerId != null) r.bundlePartnerId = d.bundlePartnerId;
        return { ...r };
      },
      async markAbandoned(m: SessionMatch) {
        const r = db.get(m.id);
        if (!r || r.paymentStatus !== 'pending' || !ok(r, m)) return false;
        r.paymentStatus = 'abandoned';
        r.stripeSessionId = m.sessionId;
        return true;
      },
    },
  };
}

const row = (over: Partial<Row> = {}): Row => ({ id: 3n, stripeSessionId: null, paymentStatus: 'pending', paymentAmount: 500, paymentId: null, submissionType: 'bundle', bundleRef: REF, imageUrl: null, bundlePartnerId: null, ...over });
const md = (over: Record<string, string> = {}) => ({ source: 'server808', bundle: 'double_feature', bundle_ref: REF, submission_id: '41', artistheat_submission_id: '3', image_url: 'https://media.cry808.test/x.png', ...over });
let seq = 0;
const ev = (type: string, s: Record<string, unknown>) =>
  ({ id: `evt_${++seq}`, type, data: { object: { id: 'cs_bundle_1', payment_status: 'paid', amount_total: 1000, currency: 'usd', payment_intent: 'pi_b', metadata: md(), ...s } } }) as unknown as Stripe.Event;
const noEmail = async () => { assert.fail('ArtistHeat must never email for a bundle'); };

describe('bundle webhook rules (ArtistHeat)', () => {
  test("Server808's paid bundle session completes the ArtistHeat row: $5 share, session, artwork, partner id; no email", async () => {
    const { db, store } = memoryStore([row()]);
    const e = ev('checkout.session.completed', {});
    assert.equal(await processStripeEvent(e, { store, notifyCompleted: noEmail }), 'completed');
    const r = db.get(3n)!;
    assert.equal(r.paymentStatus, 'completed');
    assert.equal(r.paymentAmount, BUNDLE_SHARE_CENTS);
    assert.equal(r.paymentId, 'pi_b');
    assert.equal(r.stripeSessionId, 'cs_bundle_1');
    assert.equal(r.imageUrl, 'https://media.cry808.test/x.png');
    assert.equal(r.bundlePartnerId, 41n);
    assert.equal(await processStripeEvent(e, { store, notifyCompleted: noEmail }), 'duplicate');
  });

  test('concurrent deliveries complete exactly once', async () => {
    const { store } = memoryStore([row()]);
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(ev('checkout.session.completed', {}), { store, notifyCompleted: noEmail })));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
  });

  for (const [name, over, expected] of [
    ['wrong amount', { amount_total: 500 }, 'ignored_wrong_amount'],
    ['wrong currency', { currency: 'gbp' }, 'ignored_wrong_currency'],
    ['unpaid', { payment_status: 'unpaid' }, 'ignored_unpaid'],
    ['no_payment_required', { payment_status: 'no_payment_required' }, 'ignored_unpaid'],
    ['wrong bundle_ref', { metadata: md({ bundle_ref: 'df_' + 'b'.repeat(32) }) }, 'ignored_bundle_mismatch'],
    ['malformed bundle_ref', { metadata: md({ bundle_ref: 'x' }) }, 'ignored_bundle_mismatch'],
    ['unknown bundle kind', { metadata: md({ bundle: 'triple' }) }, 'ignored_other_source'],
    ['bundle claimed by a non-Server808 source', { metadata: md({ source: 'serverheat' }) }, 'ignored_other_source'],
    ['missing ArtistHeat id', { metadata: md({ artistheat_submission_id: '' }) }, 'ignored_no_submission_id'],
    ['unknown ArtistHeat id', { metadata: md({ artistheat_submission_id: '999' }) }, 'ignored_unknown_submission'],
  ] as const) {
    test(`${name} -> ${expected}, row untouched`, async () => {
      const { db, store } = memoryStore([row()]);
      assert.equal(await processStripeEvent(ev('checkout.session.completed', over as Record<string, unknown>), { store, notifyCompleted: noEmail }), expected);
      assert.equal(db.get(3n)!.paymentStatus, 'pending');
    });
  }

  test('a bundle session cannot complete an ordinary $5 row, and vice versa', async () => {
    const a = memoryStore([row({ submissionType: 'priority', bundleRef: null })]);
    assert.equal(await processStripeEvent(ev('checkout.session.completed', {}), { store: a.store, notifyCompleted: noEmail }), 'ignored_bundle_mismatch');
    // our own (serverheat) single-checkout session aimed at a bundle row
    const b = memoryStore([row()]);
    const single = ev('checkout.session.completed', { metadata: { source: 'serverheat', submission_id: '3' }, amount_total: 500 });
    assert.equal(await processStripeEvent(single, { store: b.store, notifyCompleted: noEmail }), 'ignored_bundle_mismatch');
    assert.equal(b.db.get(3n)!.paymentStatus, 'pending');
  });

  test('once a session is recorded, a different session is rejected', async () => {
    const { store } = memoryStore([row({ stripeSessionId: 'cs_first' })]);
    assert.equal(await processStripeEvent(ev('checkout.session.completed', {}), { store, notifyCompleted: noEmail }), 'ignored_session_mismatch');
  });

  test('a non-https image_url in metadata is ignored', async () => {
    const { db, store } = memoryStore([row()]);
    await processStripeEvent(ev('checkout.session.completed', { metadata: md({ image_url: 'javascript:alert(1)' }) }), { store, notifyCompleted: noEmail });
    assert.equal(db.get(3n)!.imageUrl, null);
  });

  test('expired -> abandoned and the session is recorded; completed rows never clobbered', async () => {
    const { db, store } = memoryStore([row(), row({ id: 4n, paymentStatus: 'completed', stripeSessionId: 'cs_bundle_1' })]);
    assert.equal(await processStripeEvent(ev('checkout.session.expired', { payment_status: 'unpaid' }), { store, notifyCompleted: noEmail }), 'abandoned');
    assert.equal(db.get(3n)!.paymentStatus, 'abandoned');
    assert.equal(db.get(3n)!.stripeSessionId, 'cs_bundle_1');
    assert.equal(await processStripeEvent(ev('checkout.session.expired', { metadata: md({ artistheat_submission_id: '4' }) }), { store, notifyCompleted: noEmail }), 'not_pending');
  });

  test("Server808's ordinary $5 sessions are still ignored here", async () => {
    const { store } = memoryStore([row({ submissionType: 'priority', bundleRef: null, stripeSessionId: 'cs_x' })]);
    const e = ev('checkout.session.completed', { id: 'cs_x', amount_total: 500, metadata: { source: 'server808', submission_id: '3' } });
    assert.equal(await processStripeEvent(e, { store, notifyCompleted: noEmail }), 'ignored_other_source');
  });

  test('bundle references are random and well-formed', () => {
    const a = newBundleRef(); const b = newBundleRef();
    assert.match(a, BUNDLE_REF);
    assert.notEqual(a, b);
  });
});

describe('route + Prisma store against a throwaway database', { skip: !url && 'TEST_DATABASE_URL not set' }, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any, store: any, server: any, base: string;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|ah-webhook-testdb)[:/]/.test(url!)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    ({ prisma } = await import('../src/lib/prisma'));
    ({ prismaWebhookStore: store } = await import('../src/routes/stripeWebhook'));
    const { app } = await import('../src/app');
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { server?.close(); await prisma?.musicSubmission.deleteMany({ where: { email: 'bundle-test@example.invalid' } }); await prisma?.$disconnect(); });

  const body = (over: Record<string, unknown> = {}) => JSON.stringify({ artistName: 'T', email: 'bundle-test@example.invalid', title: 'S', content: 'x'.repeat(60), spotifyUrl: 'https://open.spotify.com/track/a', ...over });
  const post = (b: string, origin = 'https://pluggpress.com') => fetch(`${base}/api/bundles/double-feature`, { method: 'POST', body: b, headers: { 'Content-Type': 'application/json', Origin: origin } });

  test('creates one pending bundle row ($5 share) and returns id + bundleRef', async () => {
    const r = await post(body());
    assert.equal(r.status, 201);
    const d = await r.json();
    assert.match(d.bundleRef, BUNDLE_REF);
    const rowDb = await prisma.musicSubmission.findUnique({ where: { id: BigInt(d.submissionId) } });
    assert.equal(rowDb.submissionType, 'bundle');
    assert.equal(rowDb.paymentAmount, 500);
    assert.equal(rowDb.paymentStatus, 'pending');
    assert.equal(rowDb.bundleRef, d.bundleRef);
    assert.equal(rowDb.stripeSessionId, null);
  });

  test('refuses other origins and invalid input', async () => {
    assert.equal((await post(body(), 'https://artistheat.com')).status, 403);
    assert.equal((await post(body(), 'https://evil.example')).status, 403);
    assert.equal((await post(body({ content: 'short' }))).status, 400);
    assert.equal((await post(body({ spotifyUrl: '' }))).status, 400);
    assert.equal((await post(body({ email: 'x' }))).status, 400);
  });

  test('the real Prisma store completes the row once with image + partner; duplicate is a no-op', async () => {
    const d = await (await post(body())).json();
    const e = ev('checkout.session.completed', { id: 'cs_db_bundle', metadata: md({ bundle_ref: d.bundleRef, artistheat_submission_id: d.submissionId }) });
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(e, { store, notifyCompleted: noEmail })));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    const r = await prisma.musicSubmission.findUnique({ where: { id: BigInt(d.submissionId) } });
    assert.equal(r.paymentStatus, 'completed');
    assert.equal(r.paymentAmount, 500);
    assert.equal(r.stripeSessionId, 'cs_db_bundle');
    assert.equal(r.imageUrl, 'https://media.cry808.test/x.png');
    assert.equal(r.bundlePartnerId, 41n);
  });

  test('GET /api/submissions still serialises rows (BigInt partner id) for the admin', async () => {
    const rows = await prisma.musicSubmission.findMany({ where: { email: 'bundle-test@example.invalid' } });
    assert.doesNotThrow(() => JSON.stringify(rows));
  });
});
