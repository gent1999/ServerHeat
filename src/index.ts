import 'dotenv/config';
import Stripe from 'stripe';
import { app } from './app';
import { reconcileIntervalMinutes, startBundleReconciler, webhookHeld } from './lib/bundleReconciler';
import { reconcileBundles } from './scripts/reconcileBundles';

const port = Number(process.env.PORT || 4000);

app.listen(port, () => {
  console.log(`ArtistHeat API listening on http://localhost:${port}`);
});

// Double Feature Bundle: optional automatic reconciliation (lib/bundleReconciler.ts).
const bundleReconcileMinutes = reconcileIntervalMinutes();
if (bundleReconcileMinutes) {
  startBundleReconciler({
    minutes: bundleReconcileMinutes,
    isHeld: () => webhookHeld(),
    run: () => reconcileBundles({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY as string), apply: true, days: 3, log: () => {} }),
  });
}
