import type Stripe from 'stripe';
import { BUNDLE_ISSUER, PARTNER_ID, bundleByKind, checkBundlePayment, feeShareCents, isHttpUrl, refMatchesKind } from './bundle';

// ServerHeat shares one Stripe account with Server808 (Cry808 / PluggPress /
// LowKeyGrid / 2KOveralls). Stripe delivers every subscribed event in the
// account to EVERY webhook endpoint, and both backends number their
// submissions 1, 2, 3... in separate databases -- so an event is only allowed
// to touch a submission when it provably belongs to it:
//   1. metadata.source, when present, must be ours (sessions created before
//      the tag existed have none and fall through to rule 2);
//   2. the event's Checkout Session ID must equal the stripe_session_id we
//      stored when we created that session.
// Anything else is acknowledged with 200 (so Stripe stops retrying) and
// changes nothing.
//
// Bundle sessions (metadata.bundle = double_feature | complete_press, see
// lib/bundle.ts) are the
// one exception to rule 1: Server808 creates them, and they carry our
// submission's id as artistheat_submission_id (never submission_id, which is
// Server808's). They may only touch a 'bundle' row with the same bundle_ref,
// and a completed one must be exactly the bundle price (pre-tax subtotal for
// the taxed Complete Press). The row records its $5 share, and no email is
// sent here. A Complete Press row also gets ArtistHeat's finance entry, with
// its share of the ONE Stripe fee, in the same database transaction.
export const STRIPE_SOURCE = 'serverheat';

export type WebhookOutcome =
  | 'completed'
  | 'duplicate'
  | 'abandoned'
  | 'not_pending'
  | 'ignored_event_type'
  | 'ignored_other_source'
  | 'ignored_no_submission_id'
  | 'ignored_unknown_submission'
  | 'ignored_session_mismatch'
  | 'ignored_unpaid'
  | 'ignored_bundle_mismatch'
  | 'ignored_wrong_currency'
  | 'ignored_wrong_amount';

export interface StoredSubmission {
  id: bigint;
  stripeSessionId: string | null;
  paymentStatus: string;
  submissionType?: string | null;
  bundleRef?: string | null;
}

export interface CompletedData {
  amountTotal: number;
  paymentIntentId: string | null;
  /** Bundle only: the artwork Server808 uploaded once, and its submission id. */
  imageUrl?: string | null;
  bundlePartnerId?: bigint | null;
  /** Complete Press only: ArtistHeat's finance entry, written with the row update. */
  finance?: { grossCents: number; feeCents: number; bundleName: string; totalCents: number; taxCents: number } | null;
}

export interface SessionMatch {
  id: bigint;
  sessionId: string;
  // True only for OUR tagged sessions whose stripe_session_id write failed
  // right after creation: the conditional update may then also match NULL.
  allowMissingStoredSession: boolean;
}

export interface WebhookStore<Row> {
  find(id: bigint): Promise<StoredSubmission | null>;
  /** Conditionally mark completed; returns the updated row, or null if nothing changed. */
  markCompleted(match: SessionMatch, data: CompletedData): Promise<Row | null>;
  /** Conditionally mark a still-pending submission abandoned; returns whether a row changed. */
  markAbandoned(match: SessionMatch): Promise<boolean>;
}

export interface WebhookDeps<Row> {
  store: WebhookStore<Row>;
  notifyCompleted(row: Row): Promise<void>;
  /** Complete Press only: the session's Stripe fee in cents (throws if not available yet). */
  feeCents?(session: Stripe.Checkout.Session): Promise<number>;
}

const PAID_STATUSES = new Set(['paid', 'no_payment_required']);

export async function processStripeEvent<Row>(event: Stripe.Event, deps: WebhookDeps<Row>): Promise<WebhookOutcome> {
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.expired') {
    return 'ignored_event_type';
  }
  const session = event.data.object as Stripe.Checkout.Session;
  const source = session.metadata?.source;
  if (session.metadata?.bundle) return processBundleEvent(event, session, deps);
  if (source && source !== STRIPE_SOURCE) return 'ignored_other_source';

  const rawId = session.metadata?.submission_id;
  if (!rawId || !/^\d{1,18}$/.test(rawId)) return 'ignored_no_submission_id';
  const id = BigInt(rawId);

  const stored = await deps.store.find(id);
  if (!stored) return 'ignored_unknown_submission';
  // A bundle row is only ever completed by its own (Server808) bundle session.
  if (stored.submissionType === 'bundle') return 'ignored_bundle_mismatch';

  const allowMissingStoredSession = stored.stripeSessionId === null && source === STRIPE_SOURCE;
  if (stored.stripeSessionId !== session.id && !allowMissingStoredSession) return 'ignored_session_mismatch';
  const match: SessionMatch = { id, sessionId: session.id, allowMissingStoredSession };

  if (event.type === 'checkout.session.expired') {
    return (await deps.store.markAbandoned(match)) ? 'abandoned' : 'not_pending';
  }

  // checkout.session.completed
  if (!PAID_STATUSES.has(session.payment_status)) return 'ignored_unpaid';
  if (stored.paymentStatus === 'completed') return 'duplicate';
  const row = await deps.store.markCompleted(match, {
    amountTotal: session.amount_total ?? 0,
    paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
  });
  // null = another delivery of the same event got there first (concurrent retry).
  if (!row) return 'duplicate';
  await deps.notifyCompleted(row);
  return 'completed';
}

async function processBundleEvent<Row>(event: Stripe.Event, session: Stripe.Checkout.Session, deps: WebhookDeps<Row>): Promise<WebhookOutcome> {
  const md = session.metadata ?? {};
  const bundle = bundleByKind(md.bundle);
  if (!bundle || md.source !== BUNDLE_ISSUER) return 'ignored_other_source';
  const rawId = md.artistheat_submission_id;
  if (!rawId || !PARTNER_ID.test(rawId)) return 'ignored_no_submission_id';
  const id = BigInt(rawId);

  const stored = await deps.store.find(id);
  if (!stored) return 'ignored_unknown_submission';
  if (stored.submissionType !== 'bundle' || !refMatchesKind(md.bundle_ref, bundle) || stored.bundleRef !== md.bundle_ref) {
    return 'ignored_bundle_mismatch';
  }
  // The session ID is first stored here (Server808 created the session), so a
  // NULL stored ID is expected; once stored, it must match.
  if (stored.stripeSessionId !== null && stored.stripeSessionId !== session.id) return 'ignored_session_mismatch';
  const match: SessionMatch = { id, sessionId: session.id, allowMissingStoredSession: true };

  if (event.type === 'checkout.session.expired') {
    return (await deps.store.markAbandoned(match)) ? 'abandoned' : 'not_pending';
  }

  const problem = checkBundlePayment(session, bundle);
  if (problem) return problem;
  if (stored.paymentStatus === 'completed') return 'duplicate';
  let finance: CompletedData['finance'] = null;
  if (bundle.financeEntry) {
    if (!deps.feeCents) throw new Error('fee lookup not configured');
    // A failure throws before anything is written -> HTTP 500 -> Stripe retries.
    const fee = feeShareCents(await deps.feeCents(session), 'artistheat');
    finance = { grossCents: bundle.shareCents, feeCents: fee, bundleName: bundle.name, totalCents: bundle.priceCents, taxCents: Number(session.total_details?.amount_tax ?? 0) };
  }
  const partner = md.submission_id && PARTNER_ID.test(md.submission_id) ? BigInt(md.submission_id) : null;
  const row = await deps.store.markCompleted(match, {
    amountTotal: bundle.shareCents,
    paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
    imageUrl: isHttpUrl(md.image_url) ? md.image_url : null,
    bundlePartnerId: partner,
    ...(finance ? { finance } : {}),
  });
  // No notifyCompleted: Server808 sends the bundle's single set of emails.
  return row ? 'completed' : 'duplicate';
}
