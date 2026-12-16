/**
 * Optional email helper. Configure SMTP via env:
 * SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM
 * If not configured or nodemailer missing, logs and skips.
 */
let transporter = null;
let nodemailer = null;
try {
  nodemailer = require('nodemailer');
} catch (e) {
  console.warn('[mail] nodemailer not installed — email notifications disabled until npm install nodemailer');
}

function getTransporter() {
  if (transporter) return transporter;
  if (!nodemailer) return null;
  const host = process.env.SMTP_HOST;
  if (!host) {
    console.warn('[mail] SMTP_HOST not set — email notifications disabled');
    return null;
  }
  transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' }
      : undefined
  });
  return transporter;
}

async function sendMail({ to, subject, text, html }) {
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@agrofruitfarm.local';
  const t = getTransporter();
  if (!t) {
    console.log('[mail:skip]', { to, subject, text: (text || '').slice(0, 120) });
    return false;
  }
  try {
    await t.sendMail({ from, to, subject, text, html: html || text });
    console.log('[mail:sent]', to, subject);
    return true;
  } catch (err) {
    console.error('[mail:error]', err.message);
    return false;
  }
}

function notifyUserTransaction(user, kind, amountUgx, extra) {
  if (!user || !user.email) return;
  const money = (n) => 'UGX ' + Number(n || 0).toLocaleString('en-UG');
  const subject =
    kind === 'deposit'
      ? 'Deposit confirmed — AGRO FRUIT FARM'
      : kind === 'withdrawal'
        ? 'Withdrawal update — AGRO FRUIT FARM'
        : 'Account update — AGRO FRUIT FARM';
  const text =
    'Hello ' +
    (user.full_name || 'member') +
    ',\n\n' +
    (kind === 'deposit'
      ? 'Your deposit of ' + money(amountUgx) + ' has been credited to your balance.'
      : kind === 'withdrawal'
        ? 'Your withdrawal of ' + money(amountUgx) + ' has been updated' + (extra ? ' (' + extra + ')' : '') + '.'
        : String(extra || 'Account update')) +
    '\n\nIf you did not request this, contact support immediately.\n\n— AGRO FRUIT FARM';
  // fire-and-forget
  sendMail({ to: user.email, subject, text }).catch(() => {});
}

module.exports = { sendMail, notifyUserTransaction };
