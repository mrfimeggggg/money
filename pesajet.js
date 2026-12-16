const crypto = require('crypto');

const BASE_URL = (process.env.PESAJET_BASE_URL || 'https://payments.pesajet.com/api/v1').replace(/\/$/, '');
// Prefer public key (pk_...) as documented for X-API-Key; fall back to secret if only that is set
const API_KEY =
  process.env.PESAJET_API_KEY ||
  process.env.PESAJET_PUBLIC_KEY ||
  process.env.PESAJET_SECRET_KEY ||
  '';
const API_SECRET = process.env.PESAJET_SECRET_KEY || process.env.PESAJET_API_SECRET || '';
const WEBHOOK_SECRET = process.env.PESAJET_WEBHOOK_SECRET || '';

function formatPhone(phone) {
  let cleaned = String(phone || '').replace(/[\s\-]/g, '');
  if (cleaned.startsWith('0')) cleaned = '+256' + cleaned.slice(1);
  else if (cleaned.startsWith('256')) cleaned = '+' + cleaned;
  else if (!cleaned.startsWith('+')) cleaned = '+' + cleaned;
  return cleaned;
}

function detectProvider(phone) {
  const cleaned = String(phone || '').replace(/[\s\-\+]/g, '');
  if (/^(256|0)?(77|78|76|79|39)\d{7}$/.test(cleaned)) return 'mtn';
  if (/^(256|0)?(70|75|74)\d{7}$/.test(cleaned)) return 'airtel';
  return null;
}

async function createCollection({ amount, phoneNumber, provider, reference, description, metadata }) {
  if (!API_KEY) {
    const err = new Error('PESAJET_API_KEY is not configured on the server');
    err.code = 'NO_KEY';
    throw err;
  }

  const body = {
    type: 'COLLECTION',
    amount: Number(amount),
    currency: 'UGX',
    phoneNumber: formatPhone(phoneNumber),
    provider: (provider || detectProvider(phoneNumber) || 'mtn').toLowerCase(),
    reference: reference,
    description: description || 'AGRO FRUIT FARM deposit',
    metadata: metadata || {}
  };

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-API-Key': API_KEY,
    'Idempotency-Key': reference
  };
  // Some gateways accept secret as Bearer in addition to public key
  if (API_SECRET && API_SECRET !== API_KEY) {
    headers.Authorization = 'Bearer ' + API_SECRET;
  }

  const res = await fetch(BASE_URL + '/payments', {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    const msg =
      data.message ||
      data.error ||
      data.errorCode ||
      (typeof data === 'string' ? data : null) ||
      ('HTTP ' + res.status);
    const err = new Error(String(msg));
    err.status = res.status;
    err.data = data;
    console.error('[pesajet] create failed', res.status, text.slice(0, 500));
    throw err;
  }
  return data;
}

function verifyWebhook(payload, signatureHeader) {
  if (!WEBHOOK_SECRET) {
    console.warn('[pesajet] WEBHOOK_SECRET not set — skipping signature check');
    return true;
  }
  if (!signatureHeader) return false;

  let payloadString;
  if (typeof payload === 'string') {
    try {
      const parsed = JSON.parse(payload);
      const { signature, ...rest } = parsed;
      payloadString = JSON.stringify(rest);
    } catch {
      payloadString = payload;
    }
  } else {
    const { signature, ...rest } = payload || {};
    payloadString = JSON.stringify(rest);
  }

  const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(payloadString).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signatureHeader), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  createCollection,
  verifyWebhook,
  formatPhone,
  detectProvider,
  isConfigured: () => Boolean(API_KEY),
  getKeyHint: () => (API_KEY ? API_KEY.slice(0, 6) + '…' : '(missing)')
};
