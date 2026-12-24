/**
 * Outgoing email. Railway's smaller plans block SMTP, so the hosted servers send through Resend's HTTPS API
 * (RESEND_API_KEY + MAIL_FROM, an address on a domain verified there). SMTP_* works where SMTP is open.
 */
import nodemailer from 'nodemailer';

interface Mail { to: string; subject: string; text: string; html: string }

const smtpReady = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const resendReady = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
export const mailReady = () => resendReady() || smtpReady();

export async function sendMail(mail: Mail): Promise<void> {
  if (resendReady()) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...mail, from: process.env.MAIL_FROM }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return;
  }
  const port = Number(process.env.SMTP_PORT) || 587;
  await nodemailer
    .createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } })
    .sendMail({ ...mail, from: process.env.MAIL_FROM || `Ovenisto <${process.env.SMTP_USER}>` });
}

/** The 6-digit password reset code. `where` is the screen it is typed on. */
export async function sendResetCode(to: string, code: string, where: 'on the website' | 'in the staff app'): Promise<void> {
  if (!mailReady()) {
    // Local development only (a hosted server answers 503 before this): lets the flow be tried without email.
    console.log(`[password-reset] code for ${to}: ${code}`);
    return;
  }
  await sendMail({
    to,
    subject: `${code} is your Ovenisto password reset code`,
    text: `Your Ovenisto password reset code is ${code}.\n\nEnter it ${where} within 10 minutes to choose a new password.\nIf you didn't ask for this, you can ignore this email; your password stays the same.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;color:#141413">
<p style="font-size:16px;margin:0 0 12px">Your Ovenisto password reset code:</p>
<p style="font-size:32px;font-weight:bold;letter-spacing:8px;margin:0 0 16px;color:#c96442">${code}</p>
<p style="font-size:14px;color:#6e6d68;margin:0">Enter it ${where} within 10 minutes to choose a new password. If you didn't ask for this, ignore this email; your password stays the same.</p>
</div>`,
  });
}
