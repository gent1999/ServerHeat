import crypto from 'crypto';
import type Stripe from 'stripe';

// Double Feature Bundle: one $10 Stripe Checkout, created by Server808, that
// pays for one Cry808 article and one ArtistHeat article. Mirrors Server808's
// utils/bundle.js -- see there for the full flow. ArtistHeat's part:
//   - POST /api/bundles/double-feature creates the PENDING ArtistHeat
//     submission (type 'bundle', $5 share) and the random bundle reference;
//   - the existing webhook marks it paid when Server808's bundle session
//     completes (amount, currency, status and bundle identity checked);
//   - no emails here: Server808 sends the one customer confirmation and the
//     one internal notification for the whole bundle.

export const BUNDLE_KIND = 'double_feature';
/** The backend that creates (and owns) bundle Checkout Sessions. */
export const BUNDLE_ISSUER = 'server808';
export const BUNDLE_TOTAL_CENTS = 1000;
export const BUNDLE_SHARE_CENTS = 500;
export const BUNDLE_CURRENCY = 'usd';
export const BUNDLE_REF = /^df_[0-9a-f]{32}$/;
export const PARTNER_ID = /^\d{1,18}$/;

export function newBundleRef(): string {
  return `df_${crypto.randomBytes(16).toString('hex')}`;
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

export function checkBundlePayment(session: Stripe.Checkout.Session): BundlePaymentProblem | null {
  if (session.payment_status !== 'paid') return 'ignored_unpaid';
  if (String(session.currency || '').toLowerCase() !== BUNDLE_CURRENCY) return 'ignored_wrong_currency';
  if (session.amount_total !== BUNDLE_TOTAL_CENTS) return 'ignored_wrong_amount';
  return null;
}
