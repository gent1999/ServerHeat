import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type Request } from 'express';
import { prisma } from '../lib/prisma';

// GET /api/finance/feed -- read-only snapshot of the ArtistHeat finance hub
// (sources, income, payouts, expenses) for the PluggPress finance hub, which
// mirrors it into its own database (ServerPress utils/financeSync.js).
// PluggPress is the parent business, so every ArtistHeat entry also shows up
// there, tagged "ArtistHeat". Same JSON shape as Server808's Cry808 feed.
//
// Machine-to-machine only:
//   - needs FINANCE_FEED_TOKEN (shared secret, >= 32 chars) as a Bearer token;
//     without it configured the route does not exist (404)
//   - refused when the request came through the public edge (artistheat-edge
//     always sets X-Real-IP) or Cloudflare: PluggPress reaches it over the
//     private Docker network
// Mounted BEFORE the admin finance router in app.ts.

const digest = (s: string) => createHash('sha256').update(s).digest();
export const tokenMatches = (given: unknown, expected: unknown): boolean =>
  typeof given === 'string' && typeof expected === 'string' && expected.length >= 32 &&
  timingSafeEqual(digest(given), digest(expected));

const viaPublicProxy = (req: Request) =>
  Boolean(req.get('x-real-ip') || req.get('x-forwarded-for') || req.get('cf-connecting-ip') || req.get('cf-ray'));

type Dec = { toString(): string } | null | undefined;
const money = (v: Dec) => (v == null ? '0.00' : Number(v.toString()).toFixed(2));
const id = (v: bigint | number | null | undefined) => (v == null ? null : Number(v));
const ymd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

// Minimal slice of the Prisma client this route needs (lets tests pass a fake).
export interface FeedDb {
  revenueSource: { findMany(args: object): Promise<any[]> };
  revenueEntry: { findMany(args: object): Promise<any[]> };
  payout: { findMany(args: object): Promise<any[]> };
  expense: { findMany(args: object): Promise<any[]> };
}

export async function readFinanceFeed(db: FeedDb) {
  const byId = { orderBy: { id: 'asc' } };
  const [sources, entries, payouts, expenses] = await Promise.all([
    db.revenueSource.findMany(byId),
    db.revenueEntry.findMany(byId),
    db.payout.findMany(byId),
    db.expense.findMany(byId),
  ]);
  return {
    site: 'artistheat',
    generatedAt: new Date().toISOString(),
    sources: sources.map((s) => ({
      id: id(s.id), name: s.name, type: s.type, default_gross: money(s.defaultGross), fee_type: s.feeType,
      fee_value: money(s.feeValue), payout_threshold: money(s.payoutThreshold), status: s.status, notes: s.notes ?? null,
    })),
    entries: entries.map((e) => ({
      id: id(e.id), date: ymd(e.date), source_id: id(e.sourceId), title: e.articleTitle ?? null, url: e.articleUrl ?? null,
      client_name: e.clientName ?? null, gross_amount: money(e.grossAmount), fee_amount: money(e.feeAmount),
      net_amount: money(e.netAmount), payment_status: e.paymentStatus, payout_status: e.payoutStatus, notes: e.notes ?? null,
    })),
    payouts: payouts.map((p) => ({
      id: id(p.id), source_id: id(p.sourceId), amount: money(p.amount), date: ymd(p.date), notes: p.notes ?? null,
    })),
    // ArtistHeat expenses have no separate "date": its own hub charts them by
    // the day they were created (UTC), so the feed does the same.
    expenses: expenses.map((x) => ({
      id: id(x.id), name: x.name, category: x.category, amount: money(x.amount), billing_cycle: x.billingCycle,
      vendor: x.vendor ?? null, date: ymd(x.createdAt), renewal_date: ymd(x.renewalDate),
      payment_status: x.paymentStatus, notes: x.notes ?? null,
    })),
  };
}

export function createFinanceFeedRouter({ db = prisma as unknown as FeedDb, env = process.env } = {}) {
  const router = Router();
  router.get('/', async (req, res) => {
    const expected = env.FINANCE_FEED_TOKEN;
    if (!expected || expected.length < 32 || viaPublicProxy(req)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!tokenMatches(given, expected)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      res.set('Cache-Control', 'no-store');
      res.json(await readFinanceFeed(db));
    } catch (err) {
      console.error('[finance-feed] read failed:', (err as Error).message);
      res.status(500).json({ error: 'Server error' });
    }
  });
  return router;
}

export const financeFeedRouter = createFinanceFeedRouter();
