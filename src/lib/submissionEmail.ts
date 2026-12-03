import type { Transporter } from 'nodemailer';
import { submissionsSmtp, createMailTransport } from './mailer';

// contact@pluggpress.com is hosted on Namecheap Private Email
// (mx1/mx2.privateemail.com). Uses the shared business mailbox (SMTP_* -- see
// lib/mailer.ts) when configured, otherwise SUBMISSIONS_EMAIL_USER/_PASSWORD on
// mail.privateemail.com:587 exactly as before. Returns null (emails skipped)
// when neither is set.
let _mail: { transporter: Transporter; from: string } | null = null;
function getMailer(): { transporter: Transporter; from: string } | null {
  if (!_mail) {
    const settings = submissionsSmtp();
    if (!settings) return null;
    _mail = { transporter: createMailTransport(settings), from: settings.from };
  }
  return _mail;
}

const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3000';

interface SubmissionEmailData {
  artistName: string;
  email: string;
  title: string;
  submissionType: 'free' | 'priority' | 'bundle';
  paymentAmount: number;
  content: string;
  youtubeUrl?: string | null;
  spotifyUrl?: string | null;
  soundcloudUrl?: string | null;
  appleMusicUrl?: string | null;
  instagramUrl?: string | null;
  genre?: string | null;
  imageUrl?: string | null;
}

function typeLabel(type: string) {
  if (type === 'bundle') return '🎬 Double Feature (Cry808 + ArtistHeat)';
  return type === 'priority' ? '⚡ Priority (Skip the Line)' : '📬 Free Submission';
}

function wrap(bodyHtml: string) {
  return `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1.0" /></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;">
    <tr><td align="center" style="padding:24px 16px;">
      <table cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;">
        <tr><td style="padding:24px 32px;border-bottom:2px solid #171717;">
          <img src="${FRONTEND_URL}/logo.png" alt="ArtistHeat" height="36" style="display:block;border:0;height:36px;width:auto;" />
          <span style="display:block;color:#737373;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;margin-top:6px;">Music, Art, and Culture</span>
        </td></tr>
        ${bodyHtml}
        <tr><td style="border-top:1px solid #e5e5e5;"></td></tr>
        <tr><td style="padding:20px 32px;text-align:center;">
          <p style="margin:0;color:#737373;font-size:11px;line-height:1.6;">ArtistHeat &middot; ${FRONTEND_URL}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function row(label: string, value?: string | null) {
  if (!value) return '';
  return `
    <tr><td style="padding:8px 32px 0;">
      <p style="margin:0;color:#a3a3a3;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;">${label}</p>
      <p style="margin:2px 0 0;color:#171717;font-size:14px;">${value}</p>
    </td></tr>`;
}

export async function sendOwnerNotification(data: SubmissionEmailData) {
  const mail = getMailer();
  if (!mail) return;
  try {
    const amount = data.paymentAmount > 0 ? `$${(data.paymentAmount / 100).toFixed(2)}` : 'Free';
    const html = wrap(`
      <tr><td style="padding:28px 32px 0;">
        <p style="margin:0;display:inline-block;background:#dc2626;color:#fff;font-size:11px;font-weight:bold;text-transform:uppercase;letter-spacing:0.08em;padding:4px 10px;">${typeLabel(data.submissionType)} &middot; ${amount}</p>
        <h1 style="margin:14px 0 0;font-size:20px;color:#171717;">New Music Submission</h1>
      </td></tr>
      ${row('Artist', data.artistName)}
      ${row('Email', data.email)}
      ${row('Title', data.title)}
      ${row('Genre', data.genre)}
      ${row('Instagram', data.instagramUrl)}
      ${row('Spotify', data.spotifyUrl)}
      ${row('YouTube', data.youtubeUrl)}
      ${row('SoundCloud', data.soundcloudUrl)}
      ${row('Apple Music', data.appleMusicUrl)}
      ${data.imageUrl ? `<tr><td style="padding:16px 32px 0;"><img src="${data.imageUrl}" alt="" style="max-width:100%;display:block;" /></td></tr>` : ''}
      <tr><td style="padding:16px 32px 28px;">
        <p style="margin:0;color:#a3a3a3;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;">About the sound</p>
        <p style="margin:4px 0 0;color:#404040;font-size:14px;line-height:1.6;white-space:pre-wrap;">${data.content}</p>
      </td></tr>
    `);
    await mail.transporter.sendMail({
      from: mail.from,
      to: process.env.OWNER_EMAIL || mail.from,
      replyTo: data.email,
      subject: `🎵 New Submission — ${typeLabel(data.submissionType)} — ${data.artistName}`,
      html,
    });
  } catch (err) {
    console.error('Owner notification email error:', err);
  }
}

export async function sendCustomerConfirmation(data: Pick<SubmissionEmailData, 'artistName' | 'email' | 'submissionType' | 'paymentAmount'>) {
  const mail = getMailer();
  if (!mail) return;
  try {
    const amount = data.paymentAmount > 0 ? `$${(data.paymentAmount / 100).toFixed(2)}` : 'Free';
    const nextSteps =
      data.submissionType === 'priority'
        ? "You've been moved to the top of the review queue. Expect to hear from us within 1–2 business days."
        : "Our editorial team will review your submission. Expect to hear from us within 5–7 business days.";
    const html = wrap(`
      <tr><td style="padding:28px 32px 0;">
        <h1 style="margin:0;font-size:20px;color:#171717;">Thank you, ${data.artistName}!</h1>
        <p style="margin:12px 0 0;color:#404040;font-size:15px;line-height:1.7;">
          ${data.paymentAmount > 0
            ? `Your submission has been received and your payment of <strong>${amount}</strong> was processed.`
            : 'Your free music submission has been received.'}
        </p>
        <p style="margin:12px 0 0;color:#404040;font-size:15px;line-height:1.7;">${nextSteps}</p>
      </td></tr>
      <tr><td align="center" style="padding:28px 32px 32px;">
        <a href="${FRONTEND_URL}" style="display:inline-block;padding:14px 36px;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:bold;font-size:13px;letter-spacing:0.1em;text-transform:uppercase;">Visit ArtistHeat &rarr;</a>
      </td></tr>
    `);
    await mail.transporter.sendMail({
      from: mail.from,
      to: data.email,
      replyTo: process.env.OWNER_EMAIL || mail.from,
      subject: `Submission received — ${data.artistName}`,
      html,
    });
  } catch (err) {
    console.error('Customer confirmation email error:', err);
  }
}
