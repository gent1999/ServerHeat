// Double Feature $9 pick-two (ArtistHeat side): Server808's $9 session completes the ArtistHeat row
// with its $4.50 share, with Cry808 or with 2K Overalls as the other pick. No network, no email. Fictional data.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
process.env.DATABASE_URL ||= 'postgresql://unit:unit@127.0.0.1:1/unit';

import { processStripeEvent, type CompletedData, type SessionMatch } from '../src/lib/stripeWebhookCore';
import { BUNDLES, bundleByRef, newBundleRef } from '../src/lib/bundle';

const REF = 'd2_' + 'f'.repeat(32);
type Row = { id: bigint; stripeSessionId: string | null; paymentStatus: string; paymentAmount: number; submissionType: string; bundleRef: string | null; imageUrl: string | null; partner?: bigint | null };
function store(r: Row) {
  return {
    async find() { return { id: r.id, stripeSessionId: r.stripeSessionId, paymentStatus: r.paymentStatus, submissionType: r.submissionType, bundleRef: r.bundleRef }; },
    async markCompleted(m: SessionMatch, d: CompletedData) {
      if (r.paymentStatus === 'completed') return null;
      Object.assign(r, { paymentStatus: 'completed', paymentAmount: d.amountTotal, stripeSessionId: m.sessionId, imageUrl: d.imageUrl ?? r.imageUrl, partner: d.bundlePartnerId ?? null });
      return { ...r };
    },
    async markAbandoned() { if (r.paymentStatus !== 'pending') return false; r.paymentStatus = 'abandoned'; return true; },
  };
}
const row = (over: Partial<Row> = {}): Row => ({ id: 5n, stripeSessionId: null, paymentStatus: 'pending', paymentAmount: 450, submissionType: 'bundle', bundleRef: REF, imageUrl: null, ...over });
const ev = (md: Record<string, string | undefined>, s: Record<string, unknown> = {}, type = 'checkout.session.completed') => ({ id: 'evt_d2', type, data: { object: {
  id: 'cs_d2', payment_status: 'paid', amount_total: 900, currency: 'usd', payment_intent: 'pi_d2',
  metadata: Object.fromEntries(Object.entries({ source: 'server808', bundle: 'double_feature_v2', bundle_ref: REF, artistheat_submission_id: '5', image_url: 'https://media.cry808.test/d2.png', ...md }).filter(([, v]) => v !== undefined)), ...s } } }) as unknown as Stripe.Event;
const noEmail = async () => { assert.fail('ArtistHeat must never email for a bundle'); };
const withCry808 = { publications: 'cry808,artistheat', submission_id: '61' };
const with2K = { publications: 'artistheat,2koveralls', twokoveralls_submission_id: '9' };

describe('Double Feature $9 (ArtistHeat)', () => {
  test('definition: $9, d2_, $4.50 share; the $10 kind is unchanged', () => {
    const b = BUNDLES.double_feature_v2;
    assert.deepEqual([b.priceCents, b.shareCents, b.prefix, b.automaticTax], [900, 450, 'd2', false]);
    assert.match(newBundleRef(b), /^d2_[0-9a-f]{32}$/);
    assert.equal(bundleByRef(REF), b);
    assert.deepEqual([BUNDLES.double_feature.priceCents, BUNDLES.double_feature.shareCents], [1000, 500]);
  });
  test('with Cry808: $9 paid -> completed at $4.50 with the artwork and the Cry808 partner id, once; no email', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev(withCry808), { store: store(r), notifyCompleted: noEmail }), 'completed');
    assert.deepEqual([r.paymentAmount, r.imageUrl, r.stripeSessionId, r.partner], [450, 'https://media.cry808.test/d2.png', 'cs_d2', 61n]);
    assert.equal(await processStripeEvent(ev(withCry808), { store: store(r), notifyCompleted: noEmail }), 'duplicate');
  });
  test('with 2K Overalls (no Cry808 row): completed at $4.50, no partner id', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev(with2K), { store: store(r), notifyCompleted: noEmail }), 'completed');
    assert.deepEqual([r.paymentAmount, r.partner], [450, null]);
  });
  test('$10 amount, a legacy df_ row, or expiry', async () => {
    const r = row();
    assert.equal(await processStripeEvent(ev(withCry808, { amount_total: 1000 }), { store: store(r), notifyCompleted: noEmail }), 'ignored_wrong_amount');
    const legacy = row({ bundleRef: 'df_' + 'f'.repeat(32) });
    assert.equal(await processStripeEvent(ev(withCry808), { store: store(legacy), notifyCompleted: noEmail }), 'ignored_bundle_mismatch');
    assert.equal(await processStripeEvent(ev(with2K, { payment_status: 'unpaid' }, 'checkout.session.expired'), { store: store(r), notifyCompleted: noEmail }), 'abandoned');
    assert.equal(legacy.paymentStatus, 'pending');
  });
});
