import { Router } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/error-handler';
import { isCloud808Configured, presignImageUpload, UploadTypeError } from '../lib/cloud808';

export const mediaRouter = Router();

const CLOUDINARY_FOLDER = 'artistheat';
const ADMIN_MAX_BYTES = 25 * 1024 * 1024;

// POST /api/media/upload-signature -- admin only. Signs a short-lived upload
// authorization; the browser then uploads the file bytes straight to storage,
// so they never pass through the API.
//   body { contentType }  -> Cloud808 (media.artistheat.com): { provider, url, fields, publicUrl, maxBytes }
//   no contentType        -> legacy Cloudinary signature, for a frontend that
//                            predates Cloud808 (kept so deploys/rollbacks can
//                            happen in either order).
mediaRouter.post(
  '/upload-signature',
  requireAuth,
  asyncHandler(async (req, res) => {
    const contentType = typeof req.body?.contentType === 'string' ? req.body.contentType : '';
    if (contentType && isCloud808Configured()) {
      try {
        res.json(presignImageUpload('uploads', contentType, ADMIN_MAX_BYTES));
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
    const paramsToSign = { folder: CLOUDINARY_FOLDER, timestamp };
    const toSign = Object.keys(paramsToSign)
      .sort()
      .map((key) => `${key}=${paramsToSign[key as keyof typeof paramsToSign]}`)
      .join('&');
    const signature = crypto.createHash('sha1').update(toSign + apiSecret).digest('hex');

    res.json({ cloudName, apiKey, timestamp, signature, folder: CLOUDINARY_FOLDER });
  })
);

const mediaWriteSchema = z.object({
  sourceUrl: z.string().url(),
  altText: z.string().nullable().optional(),
  mimeType: z.string().nullable().optional(),
});

// POST /api/media -- admin only. There's no file upload/storage wired up
// yet, so this just records a reference to an already-hosted image URL
// (matches how migrated articles' featured images work today).
mediaRouter.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = mediaWriteSchema.parse(req.body);
    const media = await prisma.media.create({
      data: { sourceUrl: data.sourceUrl, altText: data.altText ?? null, mimeType: data.mimeType ?? null },
    });
    res.status(201).json({ media });
  })
);

const mediaUpdateSchema = z.object({
  sourceUrl: z.string().url().optional(),
  altText: z.string().nullable().optional(),
  mimeType: z.string().nullable().optional(),
});

// PATCH /api/media/:id -- admin only. Repoints an existing media record at a
// new sourceUrl (used to re-host migrated images without touching the
// articles that reference them).
mediaRouter.patch(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const data = mediaUpdateSchema.parse(req.body);
    const media = await prisma.media.update({ where: { id }, data });
    res.json({ media });
  })
);
