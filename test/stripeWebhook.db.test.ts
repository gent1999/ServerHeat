// Runs the REAL Prisma webhook store (conditional UPDATEs) against a
// THROWAWAY PostgreSQL database. Skipped unless TEST_DATABASE_URL is set.
// Never point TEST_DATABASE_URL at a real database: the test inserts and
// deletes rows in music_submissions.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';

const url = process.env.TEST_DATABASE_URL;
process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
if (url) process.env.DATABASE_URL = url;

let seq = 0;
const ev = (type: string, id: string, metadata: Record<string, string>, payment_status = 'paid') =>
  ({ id: `evt_db_${++seq}`, type, data: { object: { id, metadata, payment_status, amount_total: 500, payment_intent: `pi_${id}` } } }) as unknown as Stripe.Event;

describe('Prisma webhook store against a throwaway database', { skip: !url && 'TEST_DATABASE_URL not set' }, () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any, store: any, processStripeEvent: any;
  const ids: Record<string, bigint> = {};
  const notified: unknown[] = [];

  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|ah-webhook-testdb)[:/]/.test(url!)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    ({ prisma } = await import('../src/lib/prisma'));
    ({ prismaWebhookStore: store } = await import('../src/routes/stripeWebhook'));
    ({ processStripeEvent } = await import('../src/lib/stripeWebhookCore'));
    const mk = async (key: string, stripeSessionId: string | null, paymentStatus = 'pending') => {
      const r = await prisma.musicSubmission.create({
        data: { artistName: 'Test', email: 'test@example.invalid', title: key, content: 'x'.repeat(60), submissionType: 'priority', paymentAmount: 500, paymentStatus, stripeSessionId },
      });
      ids[key] = r.id;
    };
    await mk('ok', 'cs_db_ok');
    await mk('conc', 'cs_db_conc');
    await mk('other', 'cs_db_ours');
    await mk('nullstored', null);
    await mk('paid', 'cs_db_paid', 'completed');
    await mk('exp', 'cs_db_exp');
  });
  after(async () => { await prisma?.musicSubmission.deleteMany({ where: { email: 'test@example.invalid' } }); await prisma?.$disconnect(); });

  const deps = () => ({ store, notifyCompleted: async (r: unknown) => { notified.push(r); } });
  const status = async (k: string) => (await prisma.musicSubmission.findUnique({ where: { id: ids[k] } })).paymentStatus;

  test('legitimate completion updates the row once', async () => {
    const e = ev('checkout.session.completed', 'cs_db_ok', { submission_id: String(ids.ok), source: 'serverheat' });
    assert.equal(await processStripeEvent(e, deps()), 'completed');
    assert.equal(await processStripeEvent(e, deps()), 'duplicate');
    assert.equal(await status('ok'), 'completed');
  });

  test('concurrent deliveries: the conditional UPDATE lets exactly one through', async () => {
    const e = ev('checkout.session.completed', 'cs_db_conc', { submission_id: String(ids.conc) });
    const before = notified.length;
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => processStripeEvent(e, deps())));
    assert.equal(outcomes.filter((o: string) => o === 'completed').length, 1);
    assert.equal(notified.length - before, 1);
  });

  test('direct store call with a wrong session ID changes nothing (SQL WHERE enforces it)', async () => {
    const row = await store.markCompleted({ id: ids.other, sessionId: 'cs_someone_else', allowMissingStoredSession: false }, { amountTotal: 500, paymentIntentId: 'pi_x' });
    assert.equal(row, null);
    assert.equal(await status('other'), 'pending');
    assert.equal(await store.markAbandoned({ id: ids.other, sessionId: 'cs_someone_else', allowMissingStoredSession: false }), false);
  });

  test('cross-backend events are ignored', async () => {
    assert.equal(await processStripeEvent(ev('checkout.session.completed', 'cs_x', { submission_id: String(ids.other), source: 'server808' }), deps()), 'ignored_other_source');
    assert.equal(await processStripeEvent(ev('checkout.session.completed', 'cs_x', { submission_id: String(ids.other) }), deps()), 'ignored_session_mismatch');
    assert.equal(await status('other'), 'pending');
  });

  test('NULL stored session: only our own tagged session may complete it', async () => {
    assert.equal(await processStripeEvent(ev('checkout.session.completed', 'cs_db_new', { submission_id: String(ids.nullstored) }), deps()), 'ignored_session_mismatch');
    assert.equal(await processStripeEvent(ev('checkout.session.completed', 'cs_db_new', { submission_id: String(ids.nullstored), source: 'serverheat' }), deps()), 'completed');
    const r = await prisma.musicSubmission.findUnique({ where: { id: ids.nullstored } });
    assert.equal(r.stripeSessionId, 'cs_db_new');
  });

  test('expiry: pending -> abandoned; completed is never clobbered', async () => {
    assert.equal(await processStripeEvent(ev('checkout.session.expired', 'cs_db_exp', { submission_id: String(ids.exp) }, 'unpaid'), deps()), 'abandoned');
    assert.equal(await status('exp'), 'abandoned');
    assert.equal(await processStripeEvent(ev('checkout.session.expired', 'cs_db_paid', { submission_id: String(ids.paid) }, 'unpaid'), deps()), 'not_pending');
    assert.equal(await status('paid'), 'completed');
  });
});
