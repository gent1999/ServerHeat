import { Router } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import Stripe from 'stripe';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { asyncHandler, HttpError } from '../middleware/error-handler';
import { sendOwnerNotification, sendCustomerConfirmation } from '../lib/submissionEmail';
import { SITE_RETURN_PATHS } from '../lib/siteOrigins';
import { STRIPE_SOURCE } from '../lib/stripeWebhookCore';
import { isCloud808Configured, presignImageUpload, UploadTypeError } from '../lib/cloud808';

export const submissionsRouter = Router();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string);
const SUBMISSIONS_FOLDER = 'artistheat/submissions';
const PRIORITY_AMOUNT_CENTS = 500; // $5, matches the Stripe price below
const SUBMISSION_MAX_BYTES = 10 * 1024 * 1024;

// Public uploads now land on our own disk (Cloud808), so cap how many upload
// authorizations one visitor can request: 30 per hour per IP. The edge always
// sets X-Real-IP (artistheat.com is DNS-only, nginx in front of the API).
const SIGN_LIMIT = 30;
const SIGN_WINDOW_MS = 60 * 60 * 1000;
const signHits = new Map<string, { n: number; reset: number }>();
function overSignLimit(ip: string): boolean {
  const now = Date.now();
  if (signHits.size > 5000) for (const [k, v] of signHits) if (v.reset < now) signHits.delete(k);
  const hit = signHits.get(ip);
  if (!hit || hit.reset < now) { signHits.set(ip, { n: 1, reset: now + SIGN_WINDOW_MS }); return false; }
  hit.n += 1;
  return hit.n > SIGN_LIMIT;
}

// -- Signed image upload (public, scoped to its own folder) -----------------
// Mirrors routes/media.ts's admin upload-signature, but unauthenticated --
// submitters aren't logged in. Scoped to submissions/ (Cloud808) or its own
// Cloudinary folder (legacy clients that send no contentType), so it can never
// write into admin-managed article media.

submissionsRouter.post(
  '/upload-signature',
  asyncHandler(async (req, res) => {
    const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType : '';
    if (contentType && isCloud808Configured()) {
      if (overSignLimit(req.get('x-real-ip') || req.ip || 'unknown')) {
        res.status(429).json({ error: 'Too many uploads. Please try again later.' });
        return;
      }
      try {
        res.json(presignImageUpload('submissions', contentType, SUBMISSION_MAX_BYTES));
      } catch (err) {
        if (err instanceof UploadTypeError) { res.status(400).json({ error: err.message }); return; }
        throw err;
      }
      return;
    }
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) {
      res.status(503).json({ error: 'Image upload is not configured.' });
      return;
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const paramsToSign = { folder: SUBMISSIONS_FOLDER, timestamp };
    const toSign = Object.keys(paramsToSign)
      .sort()
      .map((key) => `${key}=${paramsToSign[key as keyof typeof paramsToSign]}`)
      .join('&');
    const signature = crypto.createHash('sha1').update(toSign + apiSecret).digest('hex');

    res.json({ cloudName, apiKey, timestamp, signature, folder: SUBMISSIONS_FOLDER });
  })
);

// -- Shared field validation -------------------------------------------------

const baseFields = {
  artistName: z.string().trim().min(1, 'Artist name is required'),
  email: z.string().trim().email('Valid email is required'),
  title: z.string().trim().min(1, 'Title is required'),
  content: z.string().trim().min(50, 'Tell us a bit more (min 50 characters)'),
  genre: z.string().trim().max(100).optional().nullable(),
  instagramUrl: z.string().trim().max(200).optional().nullable(),
  youtubeUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
  spotifyUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
  soundcloudUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
  appleMusicUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
  imageUrl: z.string().trim().url().optional().nullable().or(z.literal('')),
};

function requireAtLeastOneLink<T extends { youtubeUrl?: string | null; spotifyUrl?: string | null; soundcloudUrl?: string | null; appleMusicUrl?: string | null }>(
  data: T,
  ctx: z.RefinementCtx
) {
  if (!data.youtubeUrl && !data.spotifyUrl && !data.soundcloudUrl && !data.appleMusicUrl) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'At least one streaming link is required', path: ['spotifyUrl'] });
  }
}

const freeSchema = z.object(baseFields).superRefine(requireAtLeastOneLink);
const checkoutSchema = z.object(baseFields).superRefine(requireAtLeastOneLink);

function clean(v?: string | null) {
  return v && v.trim() ? v.trim() : null;
}

// -- @route POST /api/submissions/free --------------------------------------

submissionsRouter.post(
  '/free',
  asyncHandler(async (req, res) => {
    const data = freeSchema.parse(req.body);

    const submission = await prisma.musicSubmission.create({
      data: {
        artistName: data.artistName,
        email: data.email,
        title: data.title,
        content: data.content,
        genre: clean(data.genre),
        instagramUrl: clean(data.instagramUrl),
        youtubeUrl: clean(data.youtubeUrl),
        spotifyUrl: clean(data.spotifyUrl),
        soundcloudUrl: clean(data.soundcloudUrl),
        appleMusicUrl: clean(data.appleMusicUrl),
        imageUrl: clean(data.imageUrl),
        submissionType: 'free',
        paymentAmount: 0,
        paymentStatus: 'free',
      },
    });

    sendOwnerNotification({ ...data, submissionType: 'free', paymentAmount: 0 }).catch((e) => console.error(e));
    sendCustomerConfirmation({ artistName: data.artistName, email: data.email, submissionType: 'free', paymentAmount: 0 }).catch((e) => console.error(e));

    res.status(201).json({ message: "We'll review your music and get back to you.", submission });
  })
);

// -- @route POST /api/submissions/create-checkout-session -------------------
// Stripe Checkout (hosted page). The submission is saved as "pending"
// before the browser ever leaves the site, so nothing is lost even if
// checkout is abandoned. Only the webhook (routes/stripeWebhook.ts) is
// allowed to mark it "completed".

submissionsRouter.post(
  '/create-checkout-session',
  asyncHandler(async (req, res) => {
    const data = checkoutSchema.parse(req.body);

    if (!process.env.STRIPE_PRICE_ID_PRIORITY) {
      throw new HttpError(503, 'Checkout is not configured.');
    }

    // The Checkout return URL is built from the caller's own Origin header,
    // validated against a known allowlist -- never from client-submitted
    // data, which would otherwise be an open-redirect vector.
    const returnPath = SITE_RETURN_PATHS[req.headers.origin as string];
    if (!returnPath) {
      throw new HttpError(403, 'Checkout is not available from this site.');
    }

    const submission = await prisma.musicSubmission.create({
      data: {
        artistName: data.artistName,
        email: data.email,
        title: data.title,
        content: data.content,
        genre: clean(data.genre),
        instagramUrl: clean(data.instagramUrl),
        youtubeUrl: clean(data.youtubeUrl),
        spotifyUrl: clean(data.spotifyUrl),
        soundcloudUrl: clean(data.soundcloudUrl),
        appleMusicUrl: clean(data.appleMusicUrl),
        imageUrl: clean(data.imageUrl),
        submissionType: 'priority',
        paymentAmount: PRIORITY_AMOUNT_CENTS,
        paymentStatus: 'pending',
      },
    });

    const origin = req.headers.origin;

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: process.env.STRIPE_PRICE_ID_PRIORITY, quantity: 1 }],
      customer_email: data.email,
      success_url: `${origin}${returnPath}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}${returnPath}?checkout=canceled`,
      // `source` lets the shared Stripe account's other backend (Server808)
      // recognise -- and ignore -- this session's webhook events.
      metadata: { submission_id: submission.id.toString(), source: STRIPE_SOURCE },
    });

    await prisma.musicSubmission.update({ where: { id: submission.id }, data: { stripeSessionId: session.id } });

    res.json({ url: session.url });
  })
);

// -- @route GET /api/submissions ---------------------------------------------

submissionsRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (_req, res) => {
    const submissions = await prisma.musicSubmission.findMany({ orderBy: { createdAt: 'desc' } });
    res.json({ submissions, count: submissions.length });
  })
);

// -- @route PUT /api/submissions/:id/status ----------------------------------

const statusSchema = z.object({ status: z.enum(['pending', 'approved', 'rejected']) });

submissionsRouter.put(
  '/:id/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = BigInt(req.params.id);
    const { status } = statusSchema.parse(req.body);
    const submission = await prisma.musicSubmission.update({ where: { id }, data: { submissionStatus: status } });
    res.json({ submission });
  })
);
