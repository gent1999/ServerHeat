// Bundle reconciliation (ArtistHeat side; Double Feature + Complete Press). Mirrors Server808's
// scripts/reconcile-bundles.js.
//
// Re-reads recent bundle Checkout Sessions FROM STRIPE (authentic data) and
// runs each through the exact webhook logic. Idempotent: an already-applied
// session reports "duplicate". Use it when this backend missed or failed a
// webhook that Server808 processed (or the other way round).
//
//   node dist/scripts/reconcileBundles.js            # report only (default)
//   node dist/scripts/reconcileBundles.js --apply    # apply missing updates (no emails: Server808 sends those)
//   node dist/scripts/reconcileBundles.js --days 30  # look back further (default 14)
//
// Also reports bundle rows stuck in 'pending' that never reached Stripe;
// --apply marks those older than 24 h abandoned. Prints IDs/statuses only.
import Stripe from 'stripe';
import { prisma } from '../lib/prisma';
import { prismaWebhookStore } from '../routes/stripeWebhook';
import { processStripeEvent, WebhookStore } from '../lib/stripeWebhookCore';
import { BUNDLE_ISSUER, PARTNER_ID, bundleByKind, stripeFeeCents } from '../lib/bundle';
import { webhookHeld } from '../lib/bundleReconciler';

type Result = Record<string, string | undefined>;

export async function reconcileBundles<Row>(opts: {
  stripe: Pick<Stripe, 'checkout'> & Partial<Pick<Stripe, 'paymentIntents'>>;
  feeCents?: (session: Stripe.Checkout.Session) => Promise<number>;
  store?: WebhookStore<Row>;
  apply?: boolean;
  days?: number;
  log?: (line: string) => void;
}): Promise<Result[]> {
  if (opts.apply && webhookHeld()) throw new Error('STRIPE_WEBHOOK_MODE is hold: not applying anything (report mode still works)');
  const store = (opts.store ?? prismaWebhookStore) as WebhookStore<Row>;
  const log = opts.log ?? console.log;
  const since = Math.floor(Date.now() / 1000) - (opts.days ?? 14) * 86400;
  const results: Result[] = [];

  for await (const session of opts.stripe.checkout.sessions.list({ created: { gte: since }, limit: 100 })) {
    const md = session.metadata ?? {};
    if (!bundleByKind(md.bundle) || md.source !== BUNDLE_ISSUER) continue;
    if (!md.artistheat_submission_id) continue; // Double Feature without ArtistHeat (Cry808 + 2K): nothing to reconcile here
    if (session.status === 'open') { results.push({ session: session.id, outcome: 'still_open' }); continue; }
    const type = session.status === 'complete' ? 'checkout.session.completed' : 'checkout.session.expired';
    const id = md.artistheat_submission_id;
    const row = id && PARTNER_ID.test(id) ? await store.find(BigInt(id)).catch(() => null) : null;
    let outcome: string;
    if (opts.apply) {
      outcome = await processStripeEvent({ id: `reconcile_${session.id}`, type, data: { object: session } } as unknown as Stripe.Event, {
        store,
        notifyCompleted: async () => {}, // bundles never email from ArtistHeat
        feeCents: opts.feeCents ?? ((s) => stripeFeeCents(opts.stripe as Pick<Stripe, 'paymentIntents'>, s)),
      });
    } else {
      const want = type === 'checkout.session.completed' ? 'completed' : 'abandoned';
      outcome = !row ? 'MISSING_ROW'
        : row.paymentStatus === want || (want === 'abandoned' && row.paymentStatus === 'completed') ? 'in_sync'
        : `WOULD_UPDATE ${row.paymentStatus} -> ${want}`;
    }
    results.push({ session: session.id, bundle: md.bundle_ref, cry808: md.submission_id, artistheat: id, stripe: session.status ?? undefined, outcome });
  }

  const stale = await prisma.musicSubmission.findMany({
    where: { submissionType: 'bundle', paymentStatus: 'pending', stripeSessionId: null, createdAt: { lt: new Date(Date.now() - 24 * 3600 * 1000) } },
    select: { id: true },
  });
  for (const r of stale) {
    if (opts.apply) {
      await prisma.musicSubmission.updateMany({ where: { id: r.id, paymentStatus: 'pending', stripeSessionId: null }, data: { paymentStatus: 'abandoned' } });
    }
    results.push({ artistheat: r.id.toString(), outcome: opts.apply ? 'abandoned_no_checkout' : 'WOULD_ABANDON (no checkout, >24h)' });
  }

  for (const r of results) log(JSON.stringify(r));
  log(`${results.length} bundle item(s) checked (${opts.apply ? 'APPLIED' : 'report only; use --apply to fix'})`);
  return results;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--days');
  const days = i >= 0 ? Number(args[i + 1]) : 14;
  reconcileBundles({
    stripe: new Stripe(process.env.STRIPE_SECRET_KEY as string),
    apply: args.includes('--apply'),
    days: Number.isFinite(days) && days > 0 ? days : 14,
  })
    .then(() => prisma.$disconnect())
    .catch(async (err) => { console.error('reconcile failed:', (err as Error).message); await prisma.$disconnect(); process.exit(1); });
}
