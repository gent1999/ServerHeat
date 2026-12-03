// Known frontend origins allowed to call this API, and the path each one
// should land back on after a Stripe Checkout redirect. Single source of
// truth for both the CORS allowlist (app.ts) and the Checkout
// success/cancel URLs (routes/submissions.ts) -- keeping them in one place
// means a new frontend only has to be added here once. Mirrors
// Server808's config/siteOrigins.js.
export const SITE_RETURN_PATHS: Record<string, string> = {
  'https://artistheat.com': '/submit-music',
  'https://www.artistheat.com': '/submit-music',
  'https://pluggpress.com': '/submit-artistheat',
  'https://www.pluggpress.com': '/submit-artistheat',
  // Local dev
  'http://localhost:3000': '/submit-music',
  'http://localhost:5173': '/submit-artistheat',
  'http://localhost:5174': '/submit-artistheat',
};

export const ALLOWED_ORIGINS = Object.keys(SITE_RETURN_PATHS);

// Origins allowed to start a Double Feature Bundle (PluggPress only; the
// Checkout itself, and its return URL, belong to Server808).
export const BUNDLE_ORIGINS: string[] = [
  'https://pluggpress.com',
  'https://www.pluggpress.com',
  // Local dev
  'http://localhost:5173',
  'http://localhost:5174',
];
