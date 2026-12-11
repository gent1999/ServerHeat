// Complete Press Bundle (ArtistHeat side): bundle kind, webhook rules, the
// ArtistHeat finance entry (its share of the ONE Stripe fee), the route, and --
// with TEST_DATABASE_URL pointing at a THROWAWAY database -- the real Prisma
// transaction. No network, no real Stripe, no email.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type Stripe from 'stripe';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

import { processStripeEvent, type CompletedData, type SessionMatch } from '../src/lib/stripeWebhookCore';
import { BUNDLES, checkBundlePayment, feeShareCents, newBundleRef, bundleByRef } from '../src/lib/bundle';

const CP = 'cp_' + 'a'.repeat(32);
const DF = 'df_' + 'a'.repeat(32);
let seq = 0;
const md = (over: Record<string, string> = {}) => ({ source: 'server808', bundle: 'complete_press', bundle_ref: CP, submission_id: '41', artistheat_submission_id: '3', pluggpress_order_id: '11', image_url: 'https://media.cry808.test/x.png', ...over });
const session = (over: Record<string, unknown> = {}) => ({
  id: 'cs_cp_1', status: 'complete', payment_status: 'paid', currency: 'usd', payment_intent: 'pi_cp_1',
  amount_subtotal: 1500, amount_total: 1620, total_details: { amount_tax: 120 }, metadata: md(), ...over,
});
const ev = (type: string, s: Record<string, unknown>) => ({ id: `evt_cp_${++seq}`, type, data: { object: s } }) as unknown as Stripe.Event;

type Row = { id: bigint; stripeSessionId: string | null; paymentStatus: string; paymentAmount: number; submissionType: string; bundleRef: string | null };
function memoryStore(rows: Row[]) {
  const db = new Map(rows.map((r) => [r.id, { ...r }]));
  const finance: unknown[] = [];
  const ok = (r: Row, m: SessionMatch) => r.stripeSessionId === m.sessionId || (m.allowMissingStoredSession && r.stripeSessionId === null);
  return {
    db, finance,
    store: {
      async find(id: bigint) { const r = db.get(id); return r ? { ...r } : null; },
      async markCompleted(m: SessionMatch, d: CompletedData) {
        const r = db.get(m.id);
        if (!r || r.paymentStatus === 'completed' || !ok(r, m)) return null;
        Object.assign(r, { paymentStatus: 'completed', paymentAmount: d.amountTotal, stripeSessionId: m.sessionId });
        if (d.finance) finance.push(d.finance);
        return { ...r };
      },
      async markAbandoned(m: SessionMatch) { const r = db.get(m.id); if (!r || r.paymentStatus !== 'pending' || !ok(r, m)) return false; r.paymentStatus = 'abandoned'; return true; },
    },
  };
}
const row = (over: Partial<Row> = {}): Row => ({ id: 3n, stripeSessionId: null, paymentStatus: 'pending', paymentAmount: 500, submissionType: 'bundle', bundleRef: CP, ...over });
const noEmail = async () => {};

describe('Complete Press bundle (ArtistHeat)', () => {
  test('kind, references and payment checks match Server808', () => {
    assert.match(newBundleRef(BUNDLES.complete_press), /^cp_[0-9a-f]{32}$/);
    assert.match(newBundleRef(), /^df_[0-9a-f]{32}$/);
    assert.equal(bundleByRef(CP), BUNDLES.complete_press);
    const s = session() as unknown as Stripe.Checkout.Session;
    assert.equal(checkBundlePayment(s, BUNDLES.complete_press), null);
    assert.equal(checkBundlePayment({ ...s, amount_subtotal: 1000 } as Stripe.Checkout.Session, BUNDLES.complete_press), 'ignored_wrong_amount');
    assert.equal(checkBundlePayment({ ...s, amount_total: 1500 } as Stripe.Checkout.Session, BUNDLES.complete_press), 'ignored_wrong_amount');
    for (const fee of [0, 1, 79, 100, 12345]) assert.equal(feeShareCents(fee, 'cry808') + feeShareCents(fee, 'artistheat') + feeShareCents(fee, 'pluggpress'), fee);
  });

  test('paid: row completed once at $5; ONE finance entry with the ArtistHeat fee share; tax kept apart', async () => {
    const m = memoryStore([row()]);
    const deps = { store: m.store, notifyCompleted: noEmail, feeCents: async () => 79 };
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(ev('checkout.session.completed', session()), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    assert.equal(m.db.get(3n)!.paymentAmount, 500);
    assert.deepEqual(m.finance, [{ grossCents: 500, feeCents: 26, bundleName: 'Complete Press Bundle', totalCents: 1500, taxCents: 120 }]);
  });
  test('fee lookup failure throws before anything is written', async () => {
    const m = memoryStore([row()]);
    await assert.rejects(processStripeEvent(ev('checkout.session.completed', session()), { store: m.store, notifyCompleted: noEmail, feeCents: async () => { throw new Error('later'); } }));
    assert.equal(m.db.get(3n)!.paymentStatus, 'pending'); assert.equal(m.finance.length, 0);
  });
  for (const [name, over, out] of [
    ['df reference', { metadata: md({ bundle_ref: DF }) }, 'ignored_bundle_mismatch'],
    ['wrong kind', { metadata: md({ bundle: 'double_feature' }) }, 'ignored_bundle_mismatch'],
    ['unknown kind', { metadata: md({ bundle: 'other' }) }, 'ignored_other_source'],
    ['wrong subtotal', { amount_subtotal: 1000, amount_total: 1000, total_details: { amount_tax: 0 } }, 'ignored_wrong_amount'],
    ['unpaid', { payment_status: 'unpaid' }, 'ignored_unpaid'],
  ] as const) {
    test(`${name} -> ${out}; nothing written`, async () => {
      const m = memoryStore([row()]);
      assert.equal(await processStripeEvent(ev('checkout.session.completed', session(over as Record<string, unknown>)), { store: m.store, notifyCompleted: noEmail, feeCents: async () => 79 }), out);
      assert.equal(m.db.get(3n)!.paymentStatus, 'pending'); assert.equal(m.finance.length, 0);
    });
  }
  test('expired -> abandoned', async () => {
    const m = memoryStore([row()]);
    assert.equal(await processStripeEvent(ev('checkout.session.expired', session({ status: 'expired', payment_status: 'unpaid' })), { store: m.store, notifyCompleted: noEmail }), 'abandoned');
  });
});

describe('Complete Press route + Prisma transaction against a throwaway database', { skip: !url && 'TEST_DATABASE_URL not set' }, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any, store: any, server: any, base: string;
  const EMAIL = 'cp-test@example.invalid';
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|ah-webhook-testdb)[:/]/.test(url!)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    ({ prisma } = await import('../src/lib/prisma'));
    ({ prismaWebhookStore: store } = await import('../src/routes/stripeWebhook'));
    const { app } = await import('../src/app');
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server?.close();
    await prisma?.revenueEntry.deleteMany({ where: { notes: { contains: 'cs_cp_db' } } });
    await prisma?.musicSubmission.deleteMany({ where: { email: EMAIL } });
    await prisma?.$disconnect();
  });
  const body = (over: Record<string, unknown> = {}) => JSON.stringify({ artistName: 'CP Artist', email: EMAIL, title: 'CP Song', content: 'x'.repeat(60), spotifyUrl: 'https://open.spotify.com/track/a', ...over });
  const post = (b: string, origin = 'https://pluggpress.com') => fetch(`${base}/api/bundles/complete-press`, { method: 'POST', body: b, headers: { 'Content-Type': 'application/json', Origin: origin } });

  test('creates a pending cp_ bundle row; refuses other origins and bad input', async () => {
    const r = await post(body());
    assert.equal(r.status, 201);
    const d = await r.json();
    assert.match(d.bundleRef, /^cp_[0-9a-f]{32}$/);
    const db = await prisma.musicSubmission.findUnique({ where: { id: BigInt(d.submissionId) } });
    assert.deepEqual([db.submissionType, db.paymentAmount, db.paymentStatus], ['bundle', 500, 'pending']);
    assert.equal((await post(body(), 'https://artistheat.com')).status, 403);
    assert.equal((await post(body({ content: 'short' }))).status, 400);
  });

  test('real transaction: concurrent deliveries -> row once + ONE ArtistHeat finance entry ($5, fee share, net)', async () => {
    const d = await (await post(body())).json();
    const e = ev('checkout.session.completed', session({ id: 'cs_cp_db', metadata: md({ bundle_ref: d.bundleRef, artistheat_submission_id: d.submissionId }) }));
    const out = await Promise.all([1, 2, 3, 4].map(() => processStripeEvent(e, { store, notifyCompleted: noEmail, feeCents: async () => 79 })));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    const entries = await prisma.revenueEntry.findMany({ where: { notes: { contains: 'cs_cp_db' } }, include: { source: true } });
    assert.equal(entries.length, 1);
    const x = entries[0];
    assert.deepEqual([x.grossAmount.toString(), x.feeAmount.toString(), x.netAmount.toString(), x.paymentStatus, x.articleTitle, x.clientName], ['5', '0.26', '4.74', 'paid', 'CP Song', 'CP Artist']);
    assert.match(x.notes, /sales tax \$1\.20 collected separately/);
    const r = await prisma.musicSubmission.findUnique({ where: { id: BigInt(d.submissionId) } });
    assert.deepEqual([r.paymentStatus, r.paymentAmount, r.bundlePartnerId], ['completed', 500, 41n]);
  });
});
