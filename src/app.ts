import './lib/bigint-json';
import express from 'express';
import cors from 'cors';
import { articlesRouter } from './routes/articles';
import { categoriesRouter } from './routes/categories';
import { tagsRouter } from './routes/tags';
import { authorsRouter } from './routes/authors';
import { redirectsRouter } from './routes/redirects';
import { authRouter } from './routes/auth';
import { homeRouter } from './routes/home';
import { mediaRouter } from './routes/media';
import { analyticsRouter } from './routes/analytics';
import { settingsRouter } from './routes/settings';
import { financeRouter } from './routes/finance';
import { financeFeedRouter } from './routes/financeFeed';
import { newsletterRouter } from './routes/newsletter';
import { adsRouter } from './routes/ads';
import { mediaPartnersRouter } from './routes/mediaPartners';
import { submissionsRouter } from './routes/submissions';
import { bundlesRouter } from './routes/bundles';
import { handleStripeWebhook } from './routes/stripeWebhook';
import { errorHandler } from './middleware/error-handler';
import { ALLOWED_ORIGINS } from './lib/siteOrigins';

export const app = express();

app.use(cors({ origin: ALLOWED_ORIGINS }));

// Stripe webhook needs the exact raw request body for signature
// verification, so it must be registered before the global JSON parser.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

app.use('/api/articles', articlesRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/tags', tagsRouter);
app.use('/api/authors', authorsRouter);
app.use('/api/redirects', redirectsRouter);
app.use('/api/auth', authRouter);
app.use('/api/home', homeRouter);
app.use('/api/media', mediaRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/settings', settingsRouter);
// Read-only finance feed for the PluggPress hub (shared token, private network
// only; see routes/financeFeed.ts). Must come before the admin finance router.
app.use('/api/finance/feed', financeFeedRouter);
app.use('/api/finance', financeRouter);
app.use('/api/newsletter', newsletterRouter);
app.use('/api/ads', adsRouter);
app.use('/api/media-partners', mediaPartnersRouter);
app.use('/api/submissions', submissionsRouter);
app.use('/api/bundles', bundlesRouter);

app.use(errorHandler);
