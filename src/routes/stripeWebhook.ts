import { Request, Response } from 'express';
import Stripe from 'stripe';
import { prisma } from '../lib/prisma';
import { sendOwnerNotification, sendCustomerConfirmation } from '../lib/submissionEmail';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string);

// Mounted in app.ts with express.raw() BEFORE the global express.json()
// parser -- Stripe's signature check needs the exact raw request body.
// This is the ONLY place a submission is ever marked "completed"; the
// client's return redirect from Checkout is purely cosmetic.
export async function handleStripeWebhook(req: Request, res: Response) {
  const sig = req.headers['stripe-signature'] as string | undefined;
  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig as string, process.env.STRIPE_WEBHOOK_SECRET as string);
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', (err as Error).message);
    res.status(400).send(`Webhook Error: ${(err as Error).message}`);
    return;
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const submissionId = session.metadata?.submission_id;

      if (submissionId) {
        const submission = await prisma.musicSubmission.update({
          where: { id: BigInt(submissionId) },
          data: {
            paymentStatus: 'completed',
            paymentAmount: session.amount_total ?? 0,
            paymentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
            stripeSessionId: session.id,
          },
        });

        // Must be awaited, not fire-and-forget -- on Vercel's serverless
        // runtime the function execution can freeze the instant the
        // response is sent, killing an in-flight Resend call before it
        // ever reaches the network.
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
    } else if (event.type === 'checkout.session.expired') {
      const session = event.data.object as Stripe.Checkout.Session;
      const submissionId = session.metadata?.submission_id;

      if (submissionId) {
        // Only touch it if still pending -- never clobber a completed payment.
        await prisma.musicSubmission.updateMany({
          where: { id: BigInt(submissionId), paymentStatus: 'pending' },
          data: { paymentStatus: 'abandoned' },
        });
      }
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Error handling Stripe webhook:', err);
    res.status(500).json({ error: 'Webhook handler error' });
  }
}
