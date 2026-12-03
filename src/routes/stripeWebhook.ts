import { Request, Response } from 'express';
import Stripe from 'stripe';
import type { MusicSubmission } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { sendOwnerNotification, sendCustomerConfirmation } from '../lib/submissionEmail';
import { processStripeEvent, SessionMatch, WebhookDeps, WebhookStore } from '../lib/stripeWebhookCore';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string);

// Conditional updates: the WHERE clause re-checks the session match and the
// current status inside the database, so concurrent or repeated deliveries of
// the same event can change the row (and send the emails) at most once.
function sessionWhere(match: SessionMatch) {
  return match.allowMissingStoredSession
    ? { OR: [{ stripeSessionId: match.sessionId }, { stripeSessionId: null }] }
    : { stripeSessionId: match.sessionId };
}

export const prismaWebhookStore: WebhookStore<MusicSubmission> = {
  find: (id) =>
    prisma.musicSubmission.findUnique({ where: { id }, select: { id: true, stripeSessionId: true, paymentStatus: true, submissionType: true, bundleRef: true } }),

  async markCompleted(match, data) {
    const { count } = await prisma.musicSubmission.updateMany({
      where: { id: match.id, paymentStatus: { not: 'completed' }, ...sessionWhere(match) },
      data: {
        paymentStatus: 'completed',
        paymentAmount: data.amountTotal,
        paymentId: data.paymentIntentId,
        stripeSessionId: match.sessionId,
        // Bundle only (see lib/bundle.ts); absent for single submissions.
        ...(data.imageUrl ? { imageUrl: data.imageUrl } : {}),
        ...(data.bundlePartnerId != null ? { bundlePartnerId: data.bundlePartnerId } : {}),
      },
    });
    return count === 1 ? prisma.musicSubmission.findUnique({ where: { id: match.id } }) : null;
  },

  async markAbandoned(match) {
    // Only touch it if still pending -- never clobber a completed payment.
    const { count } = await prisma.musicSubmission.updateMany({
      where: { id: match.id, paymentStatus: 'pending', ...sessionWhere(match) },
      // stripeSessionId: already equal for single submissions; recorded here for
      // bundle rows, whose session was created by Server808.
      data: { paymentStatus: 'abandoned', stripeSessionId: match.sessionId },
    });
    return count === 1;
  },
};

async function notifyCompleted(submission: MusicSubmission) {
  // Bundles never email from here: Server808 sends the bundle's one customer
  // confirmation and one internal notification (see lib/bundle.ts).
  if (submission.submissionType === 'bundle') return;
  // Must be awaited, not fire-and-forget -- on Vercel's serverless runtime the
  // function execution can freeze the instant the response is sent.
  await Promise.all([
    sendOwnerNotification({
      artistName: submission.artistName,
      email: submission.email,
      title: submission.title,
      submissionType: submission.submissionType,
      paymentAmount: submission.paymentAmount,
      content: submission.content,
      youtubeUrl: submission.youtubeUrl,
      spotifyUrl: submission.spotifyUrl,
      soundcloudUrl: submission.soundcloudUrl,
      appleMusicUrl: submission.appleMusicUrl,
      instagramUrl: submission.instagramUrl,
      genre: submission.genre,
      imageUrl: submission.imageUrl,
    }).catch((e) => console.error(e)),
    sendCustomerConfirmation({
      artistName: submission.artistName,
      email: submission.email,
      submissionType: submission.submissionType,
      paymentAmount: submission.paymentAmount,
    }).catch((e) => console.error(e)),
  ]);
}

export interface StripeWebhookHandlerOptions<Row> extends WebhookDeps<Row> {
  constructEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event;
}

// Mounted in app.ts with express.raw() BEFORE the global express.json()
// parser -- Stripe's signature check needs the exact raw request body.
// This is the ONLY place a submission is ever marked "completed"; the
// client's return redirect from Checkout is purely cosmetic.
export function createStripeWebhookHandler<Row>(opts: StripeWebhookHandlerOptions<Row>) {
  return async function stripeWebhookHandler(req: Request, res: Response) {
    let event: Stripe.Event;
    try {
      event = opts.constructEvent(req.body, req.headers['stripe-signature'] as string | undefined);
    } catch (err) {
      console.error('Stripe webhook signature verification failed:', (err as Error).message);
      res.status(400).send(`Webhook Error: ${(err as Error).message}`);
      return;
    }

    try {
      const outcome = await processStripeEvent(event, opts);
      if (outcome.startsWith('ignored_') && outcome !== 'ignored_event_type') {
        // IDs only -- no customer data in logs.
        console.warn(`Stripe webhook ${event.id} (${event.type}) acknowledged without changes: ${outcome}`);
      }
      res.json({ received: true });
    } catch (err) {
      // Database errors: 500 so Stripe retries later (the conditional updates
      // make the retry safe).
      console.error('Error handling Stripe webhook:', err);
      res.status(500).json({ error: 'Webhook handler error' });
    }
  };
}

export const handleStripeWebhook = createStripeWebhookHandler<MusicSubmission>({
  constructEvent: (rawBody, signature) =>
    stripe.webhooks.constructEvent(rawBody, signature as string, process.env.STRIPE_WEBHOOK_SECRET as string),
  store: prismaWebhookStore,
  notifyCompleted,
});
