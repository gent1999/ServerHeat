import crypto from 'crypto';

// Cloud808 (the self-hosted MinIO behind media.artistheat.com) replaces
// Cloudinary for ArtistHeat images. Same shape as the old flow: the API signs a
// short-lived, single-object upload authorization and the browser POSTs the
// file straight to storage, so image bytes never pass through the API.
//
// The authorization is an S3 POST policy (AWS Signature V4). It pins the exact
// object key, the content type, Cache-Control and a size range, and expires in
// 10 minutes, so it can't be reused to write anything else. The secret key
// never leaves the server. Public URLs are https://media.artistheat.com/artistheat/<key>.

const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

export const UPLOAD_CACHE_CONTROL = 'public, max-age=31536000, immutable';

type Config = { publicUrl: string; bucket: string; accessKey: string; secretKey: string; region: string };

function config(): Config | null {
  const publicUrl = (process.env.CLOUD808_PUBLIC_URL || '').replace(/\/+$/, '');
  const bucket = process.env.CLOUD808_BUCKET || '';
  const accessKey = process.env.CLOUD808_ACCESS_KEY || '';
  const secretKey = process.env.CLOUD808_SECRET_KEY || '';
  if (!publicUrl || !bucket || !accessKey || !secretKey) return null;
  return { publicUrl, bucket, accessKey, secretKey, region: process.env.CLOUD808_REGION || 'us-east-1' };
}

export const isCloud808Configured = () => config() !== null;

export class UploadTypeError extends Error {}

const hmac = (key: Buffer | string, data: string) => crypto.createHmac('sha256', key).update(data).digest();

export type PresignedUpload = {
  provider: 'cloud808';
  url: string; // POST target (the bucket URL)
  fields: Record<string, string>; // send these first, then the file as "file"
  publicUrl: string; // where the image is served once uploaded
  maxBytes: number;
};

/**
 * Signs a browser upload of ONE image to <folder>/<YYYY>/<MM>/<uuid><ext>.
 * Throws UploadTypeError for a non-image content type.
 */
export function presignImageUpload(folder: string, contentType: string, maxBytes: number): PresignedUpload {
  const cfg = config();
  if (!cfg) throw new Error('Cloud808 storage is not configured');
  const ext = ALLOWED_TYPES[contentType];
  if (!ext) throw new UploadTypeError('Only JPEG, PNG, WebP, GIF or AVIF images can be uploaded.');

  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${folder}/${yyyy}/${mm}/${crypto.randomUUID()}${ext}`;

  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261227T120000Z
  const day = amzDate.slice(0, 8);
  const credential = `${cfg.accessKey}/${day}/${cfg.region}/s3/aws4_request`;
  const expiration = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

  const policy = Buffer.from(JSON.stringify({
    expiration,
    conditions: [
      { bucket: cfg.bucket },
      { key },
      { 'Content-Type': contentType },
      { 'Cache-Control': UPLOAD_CACHE_CONTROL },
      ['content-length-range', 1, maxBytes],
      { 'x-amz-algorithm': 'AWS4-HMAC-SHA256' },
      { 'x-amz-credential': credential },
      { 'x-amz-date': amzDate },
    ],
  })).toString('base64');

  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretKey}`, day), cfg.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(policy).digest('hex');

  return {
    provider: 'cloud808',
    url: `${cfg.publicUrl}/${cfg.bucket}`,
    fields: {
      key,
      'Content-Type': contentType,
      'Cache-Control': UPLOAD_CACHE_CONTROL,
      policy,
      'x-amz-algorithm': 'AWS4-HMAC-SHA256',
      'x-amz-credential': credential,
      'x-amz-date': amzDate,
      'x-amz-signature': signature,
    },
    publicUrl: `${cfg.publicUrl}/${cfg.bucket}/${key}`,
    maxBytes,
  };
}
