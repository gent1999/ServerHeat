// Isolated tests for the Stripe webhook hardening. No network, no database,
// no real Stripe keys: events are built locally, signed with a throwaway test
// secret via Stripe's own generateTestHeaderString, and applied to an
// in-memory store. Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import Stripe from 'stripe';

// The route module constructs a Stripe client at import time; give it an inert
// value (never used for API calls here).
process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';

type Row = { id: bigint; stripeSessionId: string | null; paymentStatus: string; paymentAmount: number; paymentId: string | null };

function memoryStore(rows: Row[], opts: { failFind?: boolean } = {}) {
  const db = new Map(rows.map((r) => [r.id, { ...r }]));
  const sessionOk = (r: Row, m: { sessionId: string; allowMissingStoredSession: boolean }) =>
    r.stripeSessionId === m.sessionId || (m.allowMissingStoredSession && r.stripeSessionId === null);
  return {
    db,
    store: {
      async find(id: bigint) {
        if (opts.failFind) throw new Error('database unavailable');
        const r = db.get(id);
        return r ? { id: r.id, stripeSessionId: r.stripeSessionId, paymentStatus: r.paymentStatus } : null;
      },
      // Same conditions as the Prisma WHERE clauses; synchronous check-and-set
      // so concurrent calls behave like a single-row conditional UPDATE.
      async markCompleted(m: { id: bigint; sessionId: string; allowMissingStoredSession: boolean }, d: { amountTotal: number; paymentIntentId: string | null }) {
        const r = db.get(m.id);
        if (!r || r.paymentStatus === 'completed' || !sessionOk(r, m)) return null;
        Object.assign(r, { paymentStatus: 'completed', paymentAmount: d.amountTotal, paymentId: d.paymentIntentId, stripeSessionId: m.sessionId });
        return { ...r };
      },
      async markAbandoned(m: { id: bigint; sessionId: string; allowMissingStoredSession: boolean }) {
        const r = db.get(m.id);
        if (!r || r.paymentStatus !== 'pending' || !sessionOk(r, m)) return false;
        r.paymentStatus = 'abandoned';
        return true;
      },
    },
  };
}

let seq = 0;
function checkoutEvent(type: string, s: { id: string; metadata?: Record<string, string>; payment_status?: string; amount_total?: number; payment_intent?: string | null }) {
  return {
    id: `evt_test_${++seq}`,
    object: 'event',
    type,
    data: {
      object: {
        id: s.id,
        object: 'checkout.session',
        metadata: s.metadata ?? {},
        payment_status: s.payment_status ?? (type === 'checkout.session.completed' ? 'paid' : 'unpaid'),
        amount_total: s.amount_total ?? 500,
        payment_intent: s.payment_intent === undefined ? 'pi_test_1' : s.payment_intent,
      },
    },
  } as unknown as Stripe.Event;
}

const pending = (id: number, session: string | null): Row => ({ id: BigInt(id), stripeSessionId: session, paymentStatus: 'pending', paymentAmount: 500, paymentId: null });

describe('processStripeEvent (ServerHeat)', async () => {
  const { processStripeEvent, STRIPE_SOURCE } = await import('../src/lib/stripeWebhookCore');
  const run = async (rows: Row[], events: Stripe.Event[]) => {
    const m = memoryStore(rows);
    const notified: Row[] = [];
    const deps = { store: m.store, notifyCompleted: async (r: Row) => { notified.push(r); } };
    const outcomes = [];
    for (const e of events) outcomes.push(await processStripeEvent(e, deps));
    return { outcomes, db: m.db, notified, deps };
  };

  test('source tag is serverheat', () => assert.equal(STRIPE_SOURCE, 'serverheat'));

  test('legitimate completed payment (tagged) marks the submission completed and notifies once', async () => {
    const r = await run([pending(7, 'cs_live_a')], [checkoutEvent('checkout.session.completed', { id: 'cs_live_a', metadata: { submission_id: '7', source: 'serverheat' }, payment_intent: 'pi_a' })]);
    assert.deepEqual(r.outcomes, ['completed']);
    assert.equal(r.db.get(7n)!.paymentStatus, 'completed');
    assert.equal(r.db.get(7n)!.paymentId, 'pi_a');
    assert.equal(r.notified.length, 1);
  });

  test('legacy session without source metadata still completes when the stored session ID matches', async () => {
    const r = await run([pending(3, 'cs_legacy')], [checkoutEvent('checkout.session.completed', { id: 'cs_legacy', metadata: { submission_id: '3' } })]);
    assert.deepEqual(r.outcomes, ['completed']);
    assert.equal(r.notified.length, 1);
  });

  test('duplicate webhook delivery is acknowledged without a second update or email', async () => {
    const e = checkoutEvent('checkout.session.completed', { id: 'cs_dup', metadata: { submission_id: '5', source: 'serverheat' } });
    const r = await run([pending(5, 'cs_dup')], [e, e, e]);
    assert.deepEqual(r.outcomes, ['completed', 'duplicate', 'duplicate']);
    assert.equal(r.notified.length, 1);
  });

  test('concurrent duplicate deliveries complete exactly once', async () => {
    const m = memoryStore([pending(6, 'cs_conc')]);
    const notified: Row[] = [];
    const deps = { store: m.store, notifyCompleted: async (x: Row) => { notified.push(x); } };
    const e = checkoutEvent('checkout.session.completed', { id: 'cs_conc', metadata: { submission_id: '6' } });
    const outcomes = await Promise.all([processStripeEvent(e, deps), processStripeEvent(e, deps), processStripeEvent(e, deps)]);
    assert.equal(outcomes.filter((o) => o === 'completed').length, 1);
    assert.equal(notified.length, 1);
  });

  test('cross-backend event (source server808) with a colliding submission ID changes nothing', async () => {
    const r = await run([pending(2, 'cs_ours')], [checkoutEvent('checkout.session.completed', { id: 'cs_theirs', metadata: { submission_id: '2', source: 'server808', submission_type: 'priority' } })]);
    assert.deepEqual(r.outcomes, ['ignored_other_source']);
    assert.equal(r.db.get(2n)!.paymentStatus, 'pending');
    assert.equal(r.notified.length, 0);
  });

  test('cross-backend LEGACY event (no source) with a colliding ID is rejected by the session-ID check', async () => {
    const r = await run([pending(2, 'cs_ours')], [checkoutEvent('checkout.session.completed', { id: 'cs_theirs', metadata: { submission_id: '2', submission_type: 'priority' } })]);
    assert.deepEqual(r.outcomes, ['ignored_session_mismatch']);
    assert.equal(r.db.get(2n)!.paymentStatus, 'pending');
    assert.equal(r.notified.length, 0);
  });

  test('incorrect session ID (even with our own source tag) changes nothing', async () => {
    const r = await run([pending(4, 'cs_real')], [checkoutEvent('checkout.session.completed', { id: 'cs_forged', metadata: { submission_id: '4', source: 'serverheat' } })]);
    assert.deepEqual(r.outcomes, ['ignored_session_mismatch']);
    assert.equal(r.db.get(4n)!.paymentStatus, 'pending');
  });

  test('legacy event for a submission with no stored session ID is rejected', async () => {
    const r = await run([pending(8, null)], [checkoutEvent('checkout.session.completed', { id: 'cs_x', metadata: { submission_id: '8' } })]);
    assert.deepEqual(r.outcomes, ['ignored_session_mismatch']);
    assert.equal(r.db.get(8n)!.paymentStatus, 'pending');
  });

  test('our tagged session whose stored-ID write failed (NULL) still completes', async () => {
    const r = await run([pending(9, null)], [checkoutEvent('checkout.session.completed', { id: 'cs_new', metadata: { submission_id: '9', source: 'serverheat' } })]);
    assert.deepEqual(r.outcomes, ['completed']);
    assert.equal(r.db.get(9n)!.stripeSessionId, 'cs_new');
  });

  test('unknown or missing submission IDs are acknowledged without changes', async () => {
    const r = await run([pending(1, 'cs_1')], [
      checkoutEvent('checkout.session.completed', { id: 'cs_1', metadata: { submission_id: '999' } }),
      checkoutEvent('checkout.session.completed', { id: 'cs_1', metadata: {} }),
      checkoutEvent('checkout.session.completed', { id: 'cs_1', metadata: { submission_id: '1; DROP TABLE x' } }),
    ]);
    assert.deepEqual(r.outcomes, ['ignored_unknown_submission', 'ignored_no_submission_id', 'ignored_no_submission_id']);
    assert.equal(r.db.get(1n)!.paymentStatus, 'pending');
  });

  test('completed event whose payment is not paid yet leaves the submission pending', async () => {
    const r = await run([pending(10, 'cs_async')], [checkoutEvent('checkout.session.completed', { id: 'cs_async', metadata: { submission_id: '10' }, payment_status: 'unpaid' })]);
    assert.deepEqual(r.outcomes, ['ignored_unpaid']);
    assert.equal(r.db.get(10n)!.paymentStatus, 'pending');
    assert.equal(r.notified.length, 0);
  });

  test('expired session marks a matching pending submission abandoned', async () => {
    const r = await run([pending(11, 'cs_exp')], [checkoutEvent('checkout.session.expired', { id: 'cs_exp', metadata: { submission_id: '11', source: 'serverheat' } })]);
    assert.deepEqual(r.outcomes, ['abandoned']);
    assert.equal(r.db.get(11n)!.paymentStatus, 'abandoned');
  });

  test('expired event never clobbers a completed payment, and repeats are harmless', async () => {
    const done: Row = { ...pending(12, 'cs_paid'), paymentStatus: 'completed' };
    const e = checkoutEvent('checkout.session.expired', { id: 'cs_paid', metadata: { submission_id: '12' } });
    const r = await run([done], [e, e]);
    assert.deepEqual(r.outcomes, ['not_pending', 'not_pending']);
    assert.equal(r.db.get(12n)!.paymentStatus, 'completed');
  });

  test('expired events from the other backend or with a wrong session ID change nothing', async () => {
    const r = await run([pending(13, 'cs_ours13')], [
      checkoutEvent('checkout.session.expired', { id: 'cs_theirs', metadata: { submission_id: '13', source: 'server808' } }),
      checkoutEvent('checkout.session.expired', { id: 'cs_theirs', metadata: { submission_id: '13' } }),
    ]);
    assert.deepEqual(r.outcomes, ['ignored_other_source', 'ignored_session_mismatch']);
    assert.equal(r.db.get(13n)!.paymentStatus, 'pending');
  });

  test('unrelated event types are ignored', async () => {
    const r = await run([pending(14, 'cs_14')], [checkoutEvent('payment_intent.succeeded', { id: 'pi_x', metadata: { submission_id: '14' } })]);
    assert.deepEqual(r.outcomes, ['ignored_event_type']);
    assert.equal(r.db.get(14n)!.paymentStatus, 'pending');
  });
});

describe('HTTP webhook endpoint with real Stripe signature verification (ServerHeat)', () => {
  const secret = 'whsec_unit_test_' + 'x'.repeat(24);
  const stripe = new Stripe('sk_test_unit_tests_only');
  let server: Server;
  let base = '';
  let mem: ReturnType<typeof memoryStore>;
  let failing: ReturnType<typeof memoryStore>;
  const notified: Row[] = [];

  before(async () => {
    const { createStripeWebhookHandler } = await import('../src/routes/stripeWebhook');
    mem = memoryStore([pending(21, 'cs_http_ok'), pending(22, 'cs_http_ours')]);
    failing = memoryStore([], { failFind: true });
    const constructEvent = (body: Buffer, sig: string | undefined) => stripe.webhooks.constructEvent(body, sig as string, secret);
    const app = express();
    app.post('/hook', express.raw({ type: 'application/json' }),
      createStripeWebhookHandler({ constructEvent, store: mem.store, notifyCompleted: async (r: Row) => { notified.push(r); } }));
    app.post('/hook-dberror', express.raw({ type: 'application/json' }),
      createStripeWebhookHandler({ constructEvent, store: failing.store, notifyCompleted: async () => {} }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  const post = (path: string, payload: string, signature?: string) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signature ? { 'Stripe-Signature': signature } : {}) }, body: payload });
  const signed = (payload: string) => stripe.webhooks.generateTestHeaderString({ payload, secret });

  test('valid signature + legitimate event -> 200 and completed', async () => {
    const payload = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_http_ok', metadata: { submission_id: '21', source: 'serverheat' } }));
    const r = await post('/hook', payload, signed(payload));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { received: true });
    assert.equal(mem.db.get(21n)!.paymentStatus, 'completed');
    assert.equal(notified.length, 1);
  });

  test('valid signature + other backend\'s event -> 200 acknowledged, nothing changed', async () => {
    const payload = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_other', metadata: { submission_id: '22', source: 'server808' } }));
    const r = await post('/hook', payload, signed(payload));
    assert.equal(r.status, 200);
    assert.equal(mem.db.get(22n)!.paymentStatus, 'pending');
  });

  test('tampered payload (signature for different body) -> 400, nothing changed', async () => {
    const good = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_http_ours', metadata: { submission_id: '22' } }));
    const r = await post('/hook', good.replace('cs_http_ours', 'cs_http_ours '), signed(good));
    assert.equal(r.status, 400);
    assert.equal(mem.db.get(22n)!.paymentStatus, 'pending');
  });

  test('missing signature -> 400', async () => {
    const payload = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_http_ours', metadata: { submission_id: '22' } }));
    assert.equal((await post('/hook', payload)).status, 400);
    assert.equal(mem.db.get(22n)!.paymentStatus, 'pending');
  });

  test('signature made with a different secret -> 400', async () => {
    const payload = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_http_ours', metadata: { submission_id: '22' } }));
    const wrong = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_some_other_endpoint_secret_000' });
    assert.equal((await post('/hook', payload, wrong)).status, 400);
  });

  test('database error -> 500 so Stripe retries later', async () => {
    const payload = JSON.stringify(checkoutEvent('checkout.session.completed', { id: 'cs_z', metadata: { submission_id: '1' } }));
    assert.equal((await post('/hook-dberror', payload, signed(payload))).status, 500);
  });
});
