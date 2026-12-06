// Read-only finance feed for the PluggPress hub (src/routes/financeFeed.ts).
// No network beyond 127.0.0.1, no database: a fake Prisma slice.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { createFinanceFeedRouter, tokenMatches, type FeedDb } from '../src/routes/financeFeed';

const TOKEN = 'feed-test-' + 'd'.repeat(40);
const dec = (s: string) => ({ toString: () => s });
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

const calls: object[] = [];
const fake: FeedDb = {
  revenueSource: { findMany: async (a) => (calls.push(a), [{ id: 1n, name: 'Fiverr', type: 'article_sale', defaultGross: dec('5'), feeType: 'percentage', feeValue: dec('20'), payoutThreshold: dec('0'), status: 'active', notes: null }]) },
  revenueEntry: { findMany: async (a) => (calls.push(a), [{ id: 2n, date: day('2026-11-20'), sourceId: 1n, articleTitle: 'AH article', articleUrl: 'https://artistheat.com/x', clientName: null, grossAmount: dec('5'), feeAmount: dec('1'), netAmount: dec('4'), paymentStatus: 'paid', payoutStatus: 'not_ready', notes: null }]) },
  payout: { findMany: async (a) => (calls.push(a), []) },
  expense: { findMany: async (a) => (calls.push(a), [{ id: 3n, name: 'Hosting', category: 'hosting', amount: dec('12.5'), billingCycle: 'monthly', vendor: null, createdAt: new Date('2026-11-30T23:30:00Z'), renewalDate: null, paymentStatus: 'paid', notes: null }]) },
};

async function serve(env: Record<string, string>) {
  const app = express();
  app.use('/api/finance/feed', createFinanceFeedRouter({ db: fake, env }));
  const server: Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/finance/feed` };
}

describe('ArtistHeat finance feed', () => {
  let on: Awaited<ReturnType<typeof serve>>, off: Awaited<ReturnType<typeof serve>>;
  before(async () => { on = await serve({ FINANCE_FEED_TOKEN: TOKEN }); off = await serve({}); });
  after(() => { on.server.close(); off.server.close(); });
  const get = (base: string, headers: Record<string, string> = {}) => fetch(base, { headers });
  const auth = { Authorization: `Bearer ${TOKEN}` };

  test('returns the hub in the shared feed shape (numbers, YYYY-MM-DD dates)', async () => {
    const r = await get(on.base, auth);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const b = await r.json();
    assert.equal(b.site, 'artistheat');
    assert.deepEqual(b.sources[0], { id: 1, name: 'Fiverr', type: 'article_sale', default_gross: '5.00', fee_type: 'percentage', fee_value: '20.00', payout_threshold: '0.00', status: 'active', notes: null });
    assert.deepEqual([b.entries[0].id, b.entries[0].date, b.entries[0].source_id, b.entries[0].title, b.entries[0].net_amount], [2, '2026-11-20', 1, 'AH article', '4.00']);
    assert.deepEqual([b.expenses[0].date, b.expenses[0].amount, b.expenses[0].billing_cycle], ['2026-11-30', '12.50', 'monthly']);
    assert.deepEqual(b.payouts, []);
    assert.ok(calls.length >= 4);
  });

  test('wrong or missing token -> 401', async () => {
    assert.equal((await get(on.base)).status, 401);
    assert.equal((await get(on.base, { Authorization: `Bearer ${TOKEN}x` })).status, 401);
  });

  test('anything that came through the public edge or Cloudflare -> 404, even with the token', async () => {
    for (const h of ['X-Real-IP', 'X-Forwarded-For', 'CF-Connecting-IP', 'CF-Ray']) {
      assert.equal((await get(on.base, { ...auth, [h]: '1.2.3.4' })).status, 404, h);
    }
  });

  test('no token configured -> the route does not exist', async () => {
    assert.equal((await get(off.base, auth)).status, 404);
    assert.equal(tokenMatches(TOKEN, 'short'), false);
    assert.equal(tokenMatches(TOKEN, TOKEN), true);
  });
});
