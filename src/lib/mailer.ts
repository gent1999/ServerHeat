import nodemailer, { Transporter } from 'nodemailer';

// Outgoing-mail configuration shared by the newsletter (routes/newsletter.ts)
// and the submission notifications (lib/submissionEmail.ts).
//
// Shared business mailbox (preferred): set SMTP_USER + SMTP_PASSWORD and both
// systems send through ONE authenticated mailbox, e.g. contact@pluggpress.com
// on Namecheap Private Email:
//   SMTP_HOST     default mail.privateemail.com
//   SMTP_PORT     default 587 (STARTTLS, required); 465 = implicit TLS
//   SMTP_USER     mailbox login
//   SMTP_PASSWORD mailbox password
//   SMTP_FROM     optional sending address (defaults to SMTP_USER; Private
//                 Email only accepts addresses/aliases of the logged-in mailbox)
//
// Legacy (unchanged, used only when SMTP_USER/SMTP_PASSWORD are NOT set -- this
// is how the Vercel deployment is configured today):
//   newsletter   Gmail ("service: gmail") with EMAIL_USER / EMAIL_PASSWORD
//   submissions  mail.privateemail.com:587 with SUBMISSIONS_EMAIL_USER / _PASSWORD

export interface SmtpSettings {
  kind: 'shared' | 'legacy-gmail' | 'legacy-privateemail';
  transport: {
    service?: string;
    host?: string;
    port?: number;
    secure?: boolean;
    requireTLS?: boolean;
    auth: { user: string; pass: string };
  };
  /** Bare sending address (no display name). */
  from: string;
}

type Env = Record<string, string | undefined>;

export function sharedSmtp(env: Env = process.env): SmtpSettings | null {
  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASSWORD;
  if (!user || !pass) return null;
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('SMTP_PORT must be a valid port number');
  const secure = port === 465;
  return {
    kind: 'shared',
    transport: {
      host: env.SMTP_HOST?.trim() || 'mail.privateemail.com',
      port,
      secure,
      // On 587 refuse to send unless the server upgrades to TLS (STARTTLS).
      requireTLS: !secure,
      auth: { user, pass },
    },
    from: env.SMTP_FROM?.trim() || user,
  };
}

/** Newsletter mail settings, or null if nothing is configured. */
export function newsletterSmtp(env: Env = process.env): SmtpSettings | null {
  const shared = sharedSmtp(env);
  if (shared) return shared;
  if (!env.EMAIL_USER || !env.EMAIL_PASSWORD) return null;
  return {
    kind: 'legacy-gmail',
    transport: { service: 'gmail', auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD } },
    from: env.EMAIL_USER,
  };
}

/** Submission-notification mail settings, or null if nothing is configured. */
export function submissionsSmtp(env: Env = process.env): SmtpSettings | null {
  const shared = sharedSmtp(env);
  if (shared) return shared;
  if (!env.SUBMISSIONS_EMAIL_USER || !env.SUBMISSIONS_EMAIL_PASSWORD) return null;
  return {
    kind: 'legacy-privateemail',
    transport: {
      host: 'mail.privateemail.com',
      port: 587,
      secure: false, // STARTTLS
      auth: { user: env.SUBMISSIONS_EMAIL_USER, pass: env.SUBMISSIONS_EMAIL_PASSWORD },
    },
    from: env.SUBMISSIONS_EMAIL_USER,
  };
}

export function createMailTransport(settings: SmtpSettings): Transporter {
  return nodemailer.createTransport(settings.transport);
}
