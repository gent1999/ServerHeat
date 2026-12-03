// Automatic Double Feature reconciliation (opt-in). Mirrors Server808's
// utils/bundleReconciler.js. When BUNDLE_RECONCILE_MINUTES is set (1-1440) the
// API re-runs scripts/reconcileBundles --apply every N minutes: recent bundle
// Checkout Sessions are re-read from Stripe and anything a webhook missed is
// applied. Idempotent, and never sends email (ArtistHeat never emails bundles).
//
// The ArtistHeat webhook HOLD switch lives in the edge nginx, which this
// process cannot see: unset BUNDLE_RECONCILE_MINUTES whenever the edge is put
// on hold (or set STRIPE_WEBHOOK_MODE=hold here, which this also honours).

export function reconcileIntervalMinutes(raw = process.env.BUNDLE_RECONCILE_MINUTES): number {
  const n = Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 0;
}

export function webhookHeld(raw = process.env.STRIPE_WEBHOOK_MODE): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return v !== '' && v !== 'live'; // unknown values fail closed, like Server808
}

const CHANGED = new Set(['completed', 'abandoned', 'abandoned_no_checkout']);

export function startBundleReconciler(opts: {
  minutes: number;
  run: () => Promise<Array<Record<string, string | undefined>>>;
  isHeld: () => boolean;
  log?: (s: string) => void;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
}) {
  const log = opts.log ?? console.log;
  const setTimer = opts.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  let running = false;
  async function tick(): Promise<string> {
    if (opts.isHeld()) return 'held';
    if (running) return 'busy';
    running = true;
    try {
      const results = await opts.run();
      const changed = results.filter((r) => CHANGED.has(r.outcome ?? ''));
      const problems = results.filter((r) => /^ignored_|MISSING/.test(r.outcome ?? ''));
      for (const r of [...changed, ...problems]) log(`[bundle-reconcile] ${JSON.stringify(r)}`);
      return changed.length ? 'changed' : 'ok';
    } catch (err) {
      log(`[bundle-reconcile] pass failed: ${(err as Error).message}`);
      return 'error';
    } finally {
      running = false;
    }
  }
  const timer = setTimer(() => { void tick(); }, opts.minutes * 60 * 1000);
  timer.unref?.();
  log(`[bundle-reconcile] automatic reconciliation every ${opts.minutes} min`);
  return { tick, timer };
}
