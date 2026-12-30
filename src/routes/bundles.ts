import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { asyncHandler, HttpError } from '../middleware/error-handler';
import { BUNDLE_ORIGINS } from '../lib/siteOrigins';
import { BUNDLES, BundleDef, newBundleRef } from '../lib/bundle';

// -- @route POST /api/bundles/double-feature ------------------------------------
// Step 1 of the Double Feature Bundle (see lib/bundle.ts): saves the PENDING
// ArtistHeat submission and returns its id + a fresh random bundle reference.
// The browser then hands both to Server808, which creates the one $10 Checkout
// Session. Only the Stripe webhook ever marks this row paid. Same field rules
// as the single $5 checkout (routes/submissions.ts). The artwork is uploaded
// once, by Server808, and attached here by the webhook.
//
// -- @route POST /api/bundles/complete-press ------------------------------------
// Same step for the Complete Press Bundle ($15 before tax; cp_ reference).

export const bundlesRouter = Router();

const url = z.string().trim().max(500).url().optional().nullable().or(z.literal(''));
const bundleSchema = z
  .object({
    artistName: z.string().trim().min(1, 'Artist name is required').max(255),
    email: z.string().trim().email('Valid email is required').max(255),
    title: z.string().trim().min(1, 'Title is required').max(500),
    content: z.string().trim().min(50, 'Tell us a bit more (min 50 characters)').max(10000),
    genre: z.string().trim().max(100).optional().nullable(),
    instagramUrl: z.string().trim().max(200).optional().nullable(),
    youtubeUrl: url,
    spotifyUrl: url,
    soundcloudUrl: url,
    appleMusicUrl: url,
  })
  .superRefine((d, ctx) => {
    if (!d.youtubeUrl && !d.spotifyUrl && !d.soundcloudUrl && !d.appleMusicUrl) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'At least one streaming link is required', path: ['spotifyUrl'] });
    }
  });

const clean = (v?: string | null) => (v && v.trim() ? v.trim() : null);

function createBundleSubmission(bundle: BundleDef) {
  return asyncHandler(async (req, res) => {
    if (!BUNDLE_ORIGINS.includes(req.headers.origin as string)) {
      throw new HttpError(403, `The ${bundle.name} is not available from this site.`);
    }
    const data = bundleSchema.parse(req.body);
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
        submissionType: 'bundle',
        paymentAmount: bundle.shareCents,
        paymentStatus: 'pending',
        bundleRef: newBundleRef(bundle),
      },
      select: { id: true, bundleRef: true },
    });
    res.status(201).json({ submissionId: submission.id.toString(), bundleRef: submission.bundleRef });
  });
}

bundlesRouter.post('/double-feature', createBundleSubmission(BUNDLES.double_feature));
bundlesRouter.post('/complete-press', createBundleSubmission(BUNDLES.complete_press));
// 3 in 1 Press Bundle ($13, tp_ reference): Cry808 + ArtistHeat + 2K Overalls.
bundlesRouter.post('/triple-press', createBundleSubmission(BUNDLES.triple_press));
// Double Feature $9 (d2_ reference): ArtistHeat + Cry808 or ArtistHeat + 2K Overalls.
bundlesRouter.post('/double-feature-v2', createBundleSubmission(BUNDLES.double_feature_v2));
