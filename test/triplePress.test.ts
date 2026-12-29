// 3 in 1 Press Bundle (ArtistHeat side): Server808's $13 session completes the ArtistHeat row
// with its $4.33 share. No network, no email. Fictional data.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
process.env.DATABASE_URL ||= 'postgresql://unit:unit@127.0.0.1:1/unit';

import { processStripeEvent, type CompletedData, type SessionMatch } from '../src/lib/stripeWebhookCore';
import { BUNDLES, bundleByRef, newBundleRef } from '../src/lib/bundle';

const REF = 'tp_' + 'd'.repeat(32);
type Row = { id: bigint; stripeSessionId: string | null; paymentStatus: string; paymentAmount: number; submissionType: string; bundleRef: string | null; imageUrl: string | null };
function store(r: Row) {
  return {
    async find() { return { id: r.id, stripeSessionId: r.stripeSessionId, paymentStatus: r.paymentStatus, submissionType: r.submissionType, bundleRef: r.bundleRef }; },
    async markCompleted(m: SessionMatch, d: CompletedData) {
      if (r.paymentStatus === 'completed') return null;
      Object.assign(r, { paymentStatus: 'completed', paymentAmount: d.amountTotal, stripeSessionId: m.sessionId, imageUrl: d.imageUrl ?? r.imageUrl });
      return { ...r };
    },
    async markAbandoned() { if (r.paymentStatus !== 'pending') return false; r.paymentStatus = 'abandoned'; return true; },
  };
}
const row = (over: Partial<Row> = {}): Row => ({ id: 5n, stripeSessionId: null, paymentStatus: 'pending', paymentAmount: 433, submissionType: 'bundle', bundleRef: REF, imageUrl: null, ...over });
const ev = (s: Record<string, unknown> = {}, type = 'checkout.session.completed') => ({ id: 'evt_tp', type, data: { object: {
  id: 'cs_tp', payment_status: 'paid', amount_total: 1300, currency: 'usd', payment_intent: 'pi_tp',
  metadata: { source: 'server808', bundle: 'triple_press', bundle_ref: REF, submission_id: '61', artistheat_submission_id: '5', twokoveralls_submission_id: '9', image_url: 'https://media.cry808.test/t.png' }, ...s } } }) as unknown as Stripe.Event;
const noEmail = async () => { assert.fail('ArtistHeat must never email for a bundle'); };

describe('3 in 1 Press Bundle (ArtistHeat)', () => {
  test('definition: $13, tp_, $4.33 share; references are tp_ + 32 hex', () => {
    const b = BUNDLES.triple_press;
    assert.deepEqual([b.priceCents, b.shareCents, b.prefix, b.automaticTax], [1300, 433, 'tp', false]);
    assert.match(newBundleRef(b), /^tp_[0-9a-f]{32}$/);
    assert.equal(bundleByRef(REF), b);
  });
  test('$13 paid -> completed with $4.33 and the shared artwork, once; no email', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev(), { store: store(r), notifyCompleted: noEmail }), 'completed');
    assert.equal(r.paymentAmount, 433); assert.equal(r.imageUrl, 'https://media.cry808.test/t.png'); assert.equal(r.stripeSessionId, 'cs_tp');
    assert.equal(await processStripeEvent(ev(), { store: store(r), notifyCompleted: noEmail }), 'duplicate');
  });
  test('wrong amount or a Double Feature ref changes nothing', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev({ amount_total: 1000 }), { store: store(r), notifyCompleted: noEmail }), 'ignored_wrong_amount');
    const r2 = row({ bundleRef: 'df_' + 'd'.repeat(32) });
    assert.equal(await processStripeEvent(ev(), { store: store(r2), notifyCompleted: noEmail }), 'ignored_bundle_mismatch');
    assert.equal(r.paymentStatus, 'pending'); assert.equal(r2.paymentStatus, 'pending');
  });
  test('expired -> abandoned', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev({ payment_status: 'unpaid' }, 'checkout.session.expired'), { store: store(r), notifyCompleted: noEmail }), 'abandoned');
  });
});
