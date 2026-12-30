import crypto from 'crypto';
import type Stripe from 'stripe';

// Bundles: ONE Stripe Checkout, created by Server808, that pays for several
// services sold through PluggPress. Mirrors Server808's utils/bundle.js -- see
// there for the full flow. ArtistHeat's part, for every bundle kind:
//   - POST /api/bundles/<kind> creates the PENDING ArtistHeat submission
//     (type 'bundle', $5 share) and the random bundle reference;
//   - the existing webhook marks it paid when Server808's bundle session
//     completes (amount, currency, status and bundle identity checked);
//   - no emails here: Server808 (Double Feature) or ServerPress (Complete Press)
//     sends the one customer confirmation and the one internal notification.
//
//   double_feature  $10  Cry808 + ArtistHeat                      (df_...)
//   complete_press  $15  Cry808 + ArtistHeat + Genius lyrics page (cp_...),
//                        BEFORE tax: Stripe Tax adds tax on top. Each business
//                        also gets its finance entry, with its share of the ONE
//                        Stripe fee (feeShareCents).
//   triple_press    $13  Cry808 + ArtistHeat + 2K Overalls (tp_...), the 3 in 1
//                        Press Bundle; ArtistHeat's share is $4.33.
//   double_feature_v2 $9 Double Feature, any TWO of Cry808 / ArtistHeat / 2K Overalls
//                        (d2_...); $4.50 each. When ArtistHeat is a pick, this backend
//                        is called first and issues the d2_ reference. The $10
//                        double_feature kind stays for historical/legacy orders.

export interface BundleDef {
  kind: 'double_feature' | 'complete_press' | 'triple_press' | 'double_feature_v2';
  name: string;
  prefix: 'df' | 'cp' | 'tp' | 'd2';
  priceCents: number;
  shareCents: number;
  automaticTax: boolean;
  financeEntry: boolean;
}

export const BUNDLES: Record<BundleDef['kind'], BundleDef> = {
  double_feature: { kind: 'double_feature', name: 'Double Feature Bundle', prefix: 'df', priceCents: 1000, shareCents: 500, automaticTax: false, financeEntry: false },
  complete_press: { kind: 'complete_press', name: 'Complete Press Bundle', prefix: 'cp', priceCents: 1500, shareCents: 500, automaticTax: true, financeEntry: true },
  triple_press: { kind: 'triple_press', name: '3 in 1 Press Bundle', prefix: 'tp', priceCents: 1300, shareCents: 433, automaticTax: false, financeEntry: false },
  double_feature_v2: { kind: 'double_feature_v2', name: 'Double Feature Bundle', prefix: 'd2', priceCents: 900, shareCents: 450, automaticTax: false, financeEntry: false },
};

/** The backend that creates (and owns) bundle Checkout Sessions. */
export const BUNDLE_ISSUER = 'server808';
export const BUNDLE_CURRENCY = 'usd';
export const ANY_BUNDLE_REF = /^(df|cp|tp|d2)_[0-9a-f]{32}$/;
export const PARTNER_ID = /^\d{1,18}$/;

// Double Feature names kept for existing callers.
export const BUNDLE_KIND = BUNDLES.double_feature.kind;
export const BUNDLE_TOTAL_CENTS = BUNDLES.double_feature.priceCents;
export const BUNDLE_SHARE_CENTS = BUNDLES.double_feature.shareCents;
export const BUNDLE_REF = /^df_[0-9a-f]{32}$/;

export function bundleByKind(kind: unknown): BundleDef | null {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(BUNDLES, kind) ? BUNDLES[kind as BundleDef['kind']] : null;
}
export function bundleByRef(ref: unknown): BundleDef | null {
  const m = ANY_BUNDLE_REF.exec(String(ref ?? ''));
  return m ? Object.values(BUNDLES).find((b) => b.prefix === m[1]) ?? null : null;
}
export const refMatchesKind = (ref: unknown, bundle: BundleDef | null) => !!bundle && bundleByRef(ref) === bundle;

export function newBundleRef(bundle: BundleDef = BUNDLES.double_feature): string {
  return `${bundle.prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

export function isHttpUrl(v: unknown, max = 500): v is string {
  if (typeof v !== 'string' || v.length > max) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export type BundlePaymentProblem = 'ignored_unpaid' | 'ignored_wrong_currency' | 'ignored_wrong_amount';

/** Taxed bundles compare the pre-tax subtotal; the total may be higher by exactly the tax. */
export function checkBundlePayment(session: Stripe.Checkout.Session, bundle: BundleDef = BUNDLES.double_feature): BundlePaymentProblem | null {
  if (session.payment_status !== 'paid') return 'ignored_unpaid';
  if (String(session.currency || '').toLowerCase() !== BUNDLE_CURRENCY) return 'ignored_wrong_currency';
  if (bundle.automaticTax) {
    const tax = Number(session.total_details?.amount_tax ?? 0);
    if (session.amount_subtotal !== bundle.priceCents || session.amount_total !== bundle.priceCents + tax) return 'ignored_wrong_amount';
  } else if (session.amount_total !== bundle.priceCents) {
    return 'ignored_wrong_amount';
  }
  return null;
}

/** One Stripe fee split exactly once: Cry808 + ArtistHeat a third each (to the cent), PluggPress the rest. */
export function feeShareCents(feeCents: number, business: 'cry808' | 'artistheat' | 'pluggpress'): number {
  const fee = Math.max(0, Math.round(Number(feeCents) || 0));
  const third = Math.round(fee / 3);
  return business === 'pluggpress' ? fee - 2 * third : third;
}

/** The Stripe processing fee (cents) of a paid Checkout Session, from its balance transaction. */
export async function stripeFeeCents(stripe: Pick<Stripe, 'paymentIntents'>, session: Stripe.Checkout.Session): Promise<number> {
  const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  if (!piId) throw new Error('no payment intent on the session');
  const pi = await stripe.paymentIntents.retrieve(piId, { expand: ['latest_charge.balance_transaction'] });
  const charge = pi.latest_charge as Stripe.Charge | string | null;
  const bt = charge && typeof charge === 'object' ? charge.balance_transaction : null;
  if (!bt || typeof bt !== 'object' || !Number.isFinite(bt.fee)) throw new Error('balance transaction not available yet');
  return bt.fee;
}
