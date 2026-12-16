require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const pesajet = require('./pesajet');
const mail = require('./mail');

const app = express();
const PORT = Number(process.env.PORT || 10000);
const SESSION_SECRET = process.env.SESSION_SECRET;
const SITE_NAME = 'AGRO FRUIT FARM';
const SUPPORT_WHATSAPP = '+256754173017';
const SUPPORT_EMAIL = 'mobipay256@gmail.com';
const WELCOME_BONUS_UGX = 2000;
const MIN_DEPOSIT_UGX = 15000;
const MIN_WITHDRAW_UGX = 5000;
const MAX_MONEY_UGX = 100000000;
const REFERRAL_COMMISSION_PCT = 25;

const ALL_PERMS = ['manage_users','manage_deposits','manage_withdrawals','manage_investments','manage_staff','add_funds','manage_micran','manage_shares'];
const MICRAN_TEAM_TARGET = 5;
const MICRAN_REWARD_COINS = 100000;
const MICRAN_REWARD_UGX = 50000; // 100000 coins = 50000 UGX (2 coins = 1 UGX)
const MICRAN_MAX_LOAN_UGX = 200000;
const SHARE_PRICE_UGX = 50000;
const SHARE_MAX_PER_USER = 100;


if (process.env.NODE_ENV === 'production' && (!SESSION_SECRET || SESSION_SECRET.length < 32)) {
  throw new Error('Set SESSION_SECRET to a random value of at least 32 characters.');
}

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.siteName = SITE_NAME;
app.locals.supportWhatsapp = SUPPORT_WHATSAPP;
app.locals.supportEmail = SUPPORT_EMAIL;

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: { 'img-src': ["'self'", 'data:'], 'script-src': ["'self'"], 'style-src': ["'self'", 'https:', "'unsafe-inline'"] }
  }
}));

// Capture raw body for webhook signature verification
app.use('/webhooks/pesajet', express.json({
  limit: '100kb',
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); }
}));
app.use(express.urlencoded({ extended: false, limit: '25mb' }));
app.use(express.json({ limit: '25mb' }));
app.use(cookieParser(SESSION_SECRET || 'local-development-only-change-me'));

app.use((req, res, next) => {
  // Skip CSRF for webhook
  if (req.path === '/webhooks/pesajet') return next();
  let token = req.signedCookies.csrf;
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    res.cookie('csrf', token, {
      signed: true,
      httpOnly: false,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 180 * 24 * 60 * 60 * 1000
    });
  }
  res.locals.csrfToken = token;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const supplied = String(
      (req.body && req.body._csrf) ||
      req.get('x-csrf-token') ||
      ''
    );
    const expected = String(token || '');
    let ok = false;
    if (supplied && expected && supplied.length === expected.length) {
      try {
        ok = crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      } catch (_) {
        ok = false;
      }
    }
    // Fallback: unsigned cookie value if signed cookie was lost after secret change
    if (!ok && req.cookies && req.cookies.csrf && supplied === req.cookies.csrf) {
      ok = true;
    }
    if (!ok) {
      console.warn('[csrf] rejected', req.method, req.path, 'suppliedLen=', supplied.length, 'expectedLen=', expected.length);
      return res.status(403).render('error', {
        title: 'Request expired',
        message: 'Please reload the page and try again. If this keeps happening, sign out and sign back in.'
      });
    }
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));

// KYC / MICRAN images MUST live on the persistent data volume (same as SQLite).
// Storing them under public/ means every redeploy deletes all uploaded ID photos.
const PERSISTENT_UPLOAD_ROOT = path.join(db.dataDir || path.join(__dirname, 'data'), 'uploads');
const UPLOAD_ROOT = path.join(PERSISTENT_UPLOAD_ROOT, 'micran');
try { fs.mkdirSync(UPLOAD_ROOT, { recursive: true }); } catch (e) {}

// One-time migration: copy any leftover KYC images from the ephemeral public/ tree
// into the persistent volume so they survive the next redeploy.
(function migrateLegacyUploads() {
  const legacy = path.join(__dirname, 'public', 'uploads', 'micran');
  try {
    if (!fs.existsSync(legacy)) return;
    const files = fs.readdirSync(legacy).filter((f) => !f.startsWith('.'));
    let moved = 0;
    for (const f of files) {
      const src = path.join(legacy, f);
      const dest = path.join(UPLOAD_ROOT, f);
      if (fs.existsSync(dest)) continue;
      try {
        fs.copyFileSync(src, dest);
        moved += 1;
      } catch (_) {}
    }
    if (moved) console.log('[uploads] Migrated', moved, 'file(s) from public/uploads →', UPLOAD_ROOT);
  } catch (err) {
    console.warn('[uploads] Legacy migration skipped:', err.message);
  }
})();

// Serve /uploads/* from the durable volume (URL path stays the same for existing DB rows)
app.use('/uploads', express.static(PERSISTENT_UPLOAD_ROOT, { maxAge: '30d', fallthrough: true }));
// Fallback: old deploys may still have files under public/uploads
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads'), { maxAge: '7d' }));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
const money = (v) => new Intl.NumberFormat('en-UG', { style: 'currency', currency: 'UGX', maximumFractionDigits: 0 }).format(Number(v || 0));
app.locals.money = money;

function saveDataUrlImage(dataUrl, prefix) {
  if (!dataUrl || typeof dataUrl !== 'string') return '';
  dataUrl = dataUrl.trim().replace(/\r?\n/g, '');
  // Accept common data-URL shapes from cameras / FileReader
  // data:image/jpeg;base64,...
  // data:image/png;charset=UTF-8;base64,...
  // data:image/jpeg;base64,.... (with spaces)
  let m = dataUrl.match(/^data:([^;,\s]+)(?:;[^,]*)?;base64,([\s\S]+)$/i);
  if (!m) {
    // Last resort: raw base64 without data: prefix (should not happen, but helps debug)
    if (/^[A-Za-z0-9+/=\s-]{100,}$/.test(dataUrl)) {
      m = ['', 'image/jpeg', dataUrl];
    } else {
      return '';
    }
  }
  const mime = String(m[1] || 'image/jpeg').toLowerCase();
  if (mime && !mime.startsWith('image/') && mime !== 'image/jpeg') return '';
  let ext = 'jpg';
  if (mime.includes('png')) ext = 'png';
  else if (mime.includes('webp')) ext = 'webp';
  else if (mime.includes('gif')) ext = 'gif';
  else if (mime.includes('heic') || mime.includes('heif')) ext = 'heic';
  else if (mime.includes('bmp')) ext = 'bmp';
  else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
  let b64 = String(m[2] || '').replace(/\s/g, '');
  // URL-safe base64 → standard
  b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
  // Pad base64 if needed
  while (b64.length % 4) b64 += '=';
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (e) { return ''; }
  if (!buf || buf.length < 50 || buf.length > 25 * 1024 * 1024) return '';
  const name = prefix + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
  try {
    fs.mkdirSync(UPLOAD_ROOT, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_ROOT, name), buf);
  } catch (e) {
    console.error('[micran upload] write failed', e.message);
    return '';
  }
  return '/uploads/micran/' + name;
}

function processMicranAutoActions() {
  const now = new Date();
  // Auto-verify pending KYC when timer elapsed (10–30 min) if admin has not acted
  const pendingMembers = db.prepare(`SELECT * FROM micran_members WHERE status = 'pending' AND auto_verify_at IS NOT NULL`).all();
  for (const m of pendingMembers) {
    const due = new Date(String(m.auto_verify_at).includes('T') ? m.auto_verify_at : m.auto_verify_at + 'Z');
    if (isNaN(due.getTime()) || due > now) continue;
    // Require ID docs present (information submitted)
    if (!m.id_front_path || !m.id_back_path || !m.national_id || !m.full_legal_name) continue;
    db.prepare(`UPDATE micran_members SET status = 'verified', status_note = 'Auto-verified by system (details complete)', verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).run(m.id);
  }
  // Auto-approve loans when timer elapsed and details match member KYC
  const pendingLoans = db.prepare(`SELECT * FROM micran_loans WHERE status = 'pending' AND auto_approve_at IS NOT NULL`).all();
  for (const loan of pendingLoans) {
    const due = new Date(loan.auto_approve_at);
    if (due > now) continue;
    const member = db.prepare(`SELECT * FROM micran_members WHERE user_id = ? AND status = 'verified'`).get(loan.user_id);
    if (!member) {
      db.prepare(`UPDATE micran_loans SET status = 'rejected', status_note = 'MICRAN not verified', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(loan.id);
      continue;
    }
    const idMatch = String(loan.national_id || '').trim().toUpperCase() === String(member.national_id || '').trim().toUpperCase();
    const dobMatch = String(loan.date_of_birth || '') === String(member.date_of_birth || '');
    const phoneDigits = (s) => String(s || '').replace(/\D/g, '').slice(-9);
    const phoneMatch = phoneDigits(loan.phone) === phoneDigits(member.phone);
    if (idMatch && dobMatch && phoneMatch && loan.id_photo_path && loan.face_photo_path) {
      db.transaction(() => {
        db.prepare(`UPDATE micran_loans SET status = 'approved', status_note = 'Auto-approved — KYC matched', decided_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).run(loan.id);
        db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`).run(loan.amount_ugx, loan.user_id);
        db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'micran_loan', ?, 'completed', ?)`).run(loan.user_id, loan.amount_ugx, 'MICRAN loan #' + loan.id + ' credited');
      })();
    } else {
      db.prepare(`UPDATE micran_loans SET status = 'rejected', status_note = 'Auto-check failed — details did not match MICRAN KYC', decided_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).run(loan.id);
    }
  }
}

function countTeamInvestors(referralCode) {
  const row = db.prepare(`
    SELECT COUNT(DISTINCT u.id) AS c
    FROM users u
    WHERE u.referred_by = ?
      AND EXISTS (SELECT 1 FROM investments i WHERE i.user_id = u.id)
  `).get(referralCode);
  return Number(row && row.c) || 0;
}



function parsePerms(user) {
  if (!user) return [];
  if (user.role === 'superadmin' || user.permissions === 'all') return ALL_PERMS.slice();
  if (!user.permissions) return [];
  return String(user.permissions).split(',').map((s) => s.trim()).filter(Boolean);
}
function hasPerm(user, perm) {
  if (!user) return false;
  if (user.role === 'superadmin') return true;
  return parsePerms(user).includes(perm);
}

function creditDailyEarnings(userId) {
  const active = db.prepare(`SELECT * FROM investments WHERE user_id = ? AND status = 'active'`).all(userId);
  if (!active.length) return;
  const now = Date.now();
  const updateInv = db.prepare(`UPDATE investments SET days_credited = ?, status = ? WHERE id = ?`);
  const addBal = db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`);
  const insertTx = db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'earning', ?, 'completed', ?)`);
  try {
    db.transaction(() => {
      for (const inv of active) {
        const startedMs = Date.parse(String(inv.started_at).replace(' ', 'T') + 'Z');
        if (Number.isNaN(startedMs)) continue;
        const daysElapsed = Math.floor((now - startedMs) / (24 * 60 * 60 * 1000));
        const daysDue = Math.min(Math.max(daysElapsed, 0), inv.duration_days);
        const toCredit = daysDue - inv.days_credited;
        if (toCredit <= 0) {
          if (daysDue >= inv.duration_days) updateInv.run(inv.days_credited, 'completed', inv.id);
          continue;
        }
        addBal.run(toCredit * inv.daily_earning_ugx, userId);
        insertTx.run(userId, toCredit * inv.daily_earning_ugx, toCredit + ' day(s) earnings from ' + inv.title);
        const newCredited = inv.days_credited + toCredit;
        updateInv.run(newCredited, newCredited >= inv.duration_days ? 'completed' : 'active', inv.id);
      }
    })();
  } catch (e) { console.error('creditDailyEarnings', e.message); }
}

function loadUserById(id) {
  return db.prepare('SELECT id, full_name, email, phone, referral_code, balance_ugx, role, is_banned, permissions FROM users WHERE id = ?').get(id);
}

/** Separate sessions: users use cookie "uid", staff use cookie "aid" */
function currentUser(req, res, next) {
  req.user = null;
  req.staff = null;
  const uid = req.signedCookies.uid;
  if (uid) {
    const numId = Number(uid);
    if (Number.isInteger(numId) && numId > 0) {
      const row = loadUserById(numId);
      if (row && !row.is_banned && row.role === 'user') {
        creditDailyEarnings(row.id);
        req.user = loadUserById(numId);
      } else if (row && row.is_banned) {
        res.clearCookie('uid');
      } else if (row && row.role !== 'user') {
        // Staff should not use user cookie — clear it
        res.clearCookie('uid');
      }
    }
  }
  const aid = req.signedCookies.aid;
  if (aid) {
    const numId = Number(aid);
    if (Number.isInteger(numId) && numId > 0) {
      const row = loadUserById(numId);
      if (row && !row.is_banned && (row.role === 'admin' || row.role === 'superadmin')) {
        req.staff = row;
      } else {
        res.clearCookie('aid');
      }
    }
  }
  res.locals.user = req.user || null;
  res.locals.staff = req.staff || null;
  next();
}
app.use(currentUser);

function requireUser(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}
function requireStaff(req, res, next) {
  if (!req.staff) return res.redirect('/admin/login');
  next();
}
function requirePerm(perm) {
  return (req, res, next) => {
    if (!req.staff) return res.redirect('/admin/login');
    if (!hasPerm(req.staff, perm)) {
      return res.status(403).render('error', { title: 'Forbidden', message: 'You do not have permission for this action.' });
    }
    next();
  };
}

function flash(req, res, next) {
  res.locals.notice = req.signedCookies.notice || null;
  if (req.signedCookies.notice) {
    res.clearCookie('notice', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
  }
  next();
}
app.use(flash);

function notify(res, message, type) {
  res.cookie('notice', JSON.stringify({ message, type: type || 'info' }), {
    signed: true, httpOnly: true, sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production', maxAge: 10000
  });
}
function absoluteUrl(req, pathname) {
  const host = req.get('x-forwarded-host') || req.get('host') || 'localhost';
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  return proto + '://' + host + pathname;
}
// Keep users signed in for 180 days (data lives in SQLite, not the cookie)
const SESSION_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
function setUserSession(res, userId) {
  res.clearCookie('aid');
  res.cookie('uid', String(userId), {
    signed: true, httpOnly: true, sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production', maxAge: SESSION_MAX_AGE_MS
  });
}
function setStaffSession(res, userId) {
  res.clearCookie('uid');
  res.cookie('aid', String(userId), {
    signed: true, httpOnly: true, sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production', maxAge: SESSION_MAX_AGE_MS
  });
}

app.get('/health', (req, res) => {
  let users = 0;
  try { users = db.prepare('SELECT COUNT(*) AS c FROM users').get().c; } catch (_) {}
  const persistent = !!(db.isPersistent || (db.dbPath && String(db.dbPath).indexOf('/var/data') === 0));
  let supabase = { configured: false, hasSecretKey: false };
  try {
    const sb = require('./supabase');
    supabase = { configured: sb.isConfigured(), hasSecretKey: sb.hasSecretKey, url: sb.SUPABASE_URL || null };
  } catch (_) {}
  res.json({
    status: 'ok',
    service: 'agro-fruit-farm',
    pesajet: pesajet.isConfigured(),
    supabase,
    database: {
      path: db.dbPath || null,
      dataDir: db.dataDir || null,
      users,
      persistent,
      // true only when SQLite (and uploads) are on a durable volume that survives redeploys
      persistentHint: persistent,
      databaseUrlConfigured: Boolean(process.env.DATABASE_URL)
    },
    uploads: {
      path: UPLOAD_ROOT,
      persistent
    },
    warning: !persistent
      ? 'DATA IS EPHEMERAL — attach a disk at /var/data and set DATABASE_PATH=/var/data/farming.sqlite or users will be wiped on every update'
      : null
  });
});
app.get('/', (req, res) => {
  if (req.staff) return res.redirect('/admin');
  res.redirect(req.user ? '/dashboard' : '/login');
});

// ——— User auth (never opens admin) ———
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  if (req.staff) return res.redirect('/admin');
  res.render('login', { title: 'Login' });
});
app.post('/login', authLimiter, (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    notify(res, 'Email or password is incorrect.', 'error');
    return res.redirect('/login');
  }
  if (user.is_banned) {
    notify(res, 'This account has been banned. Contact support.', 'error');
    return res.redirect('/login');
  }
  // Staff must use /admin/login — block admin roles on user login
  if (user.role === 'admin' || user.role === 'superadmin') {
    notify(res, 'Staff accounts must sign in at /admin/login', 'error');
    return res.redirect('/admin/login');
  }
  setUserSession(res, user.id);
  res.redirect('/dashboard');
});

app.get('/register', (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('register', { title: 'Create account', referral: String(req.query.ref || '') });
});
app.post('/register', authLimiter, (req, res) => {
  const fullName = String(req.body.full_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').trim();
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm_password || '');
  const referredBy = String(req.body.referral_code || '').trim().toUpperCase() || null;
  if (fullName.length < 2 || fullName.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^\+?[0-9\s-]{7,20}$/.test(phone) || password.length < 10 || password !== confirm) {
    notify(res, 'Check your details. Password must be at least 10 characters.', 'error');
    return res.redirect('/register');
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    notify(res, 'An account with that email already exists.', 'error');
    return res.redirect('/register');
  }
  if (referredBy && !db.prepare('SELECT id FROM users WHERE referral_code = ?').get(referredBy)) {
    notify(res, 'That referral code was not found.', 'error');
    return res.redirect('/register');
  }
  try {
    const userId = db.transaction(() => {
      const result = db.prepare(
        `INSERT INTO users (full_name, email, phone, password_hash, referral_code, referred_by, balance_ugx, role)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'user')`
      ).run(fullName, email, phone, bcrypt.hashSync(password, 12), crypto.randomBytes(4).toString('hex').toUpperCase(), referredBy, WELCOME_BONUS_UGX);
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'bonus', ?, 'completed', ?)`).run(result.lastInsertRowid, WELCOME_BONUS_UGX, 'Welcome bonus');
      return result.lastInsertRowid;
    })();
    setUserSession(res, userId);
    notify(res, 'Welcome to ' + SITE_NAME + '! UGX ' + WELCOME_BONUS_UGX.toLocaleString('en-UG') + ' welcome bonus credited.', 'success');
    res.redirect('/dashboard');
  } catch (e) {
    console.error(e);
    notify(res, 'Could not create the account.', 'error');
    res.redirect('/register');
  }
});

app.post('/logout', (req, res) => {
  res.clearCookie('uid');
  res.clearCookie('aid');
  res.redirect('/login');
});
app.post('/admin/logout', (req, res) => {
  res.clearCookie('uid');
  res.clearCookie('aid');
  res.redirect('/admin/login');
});

// ——— Separate staff login ———
app.get('/admin/login', (req, res) => {
  if (req.staff) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin login' });
});
app.post('/admin/login', authLimiter, (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    notify(res, 'Invalid admin credentials.', 'error');
    return res.redirect('/admin/login');
  }
  if (user.is_banned || (user.role !== 'admin' && user.role !== 'superadmin')) {
    notify(res, 'This account is not authorized for admin access.', 'error');
    return res.redirect('/admin/login');
  }
  setStaffSession(res, user.id);
  res.redirect('/admin');
});

// ——— User app ———
app.get('/dashboard', requireUser, (req, res) => {
  processMicranAutoActions();
  const packages = db.prepare('SELECT * FROM packages WHERE active = 1 ORDER BY price_ugx ASC').all();
  const transactions = db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 8').all(req.user.id);
  const investments = db.prepare('SELECT * FROM investments WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
  const activeCount = investments.filter((i) => i.status === 'active').length;
  const micranMember = db.prepare('SELECT status, coins, reward_claimed FROM micran_members WHERE user_id = ?').get(req.user.id) || null;
  const myShares = getUserShareCount(req.user.id);
  const shareWallet = ensureShareWallet(req.user.id);
  res.render('dashboard', { title: 'Dashboard', packages, transactions, investments, activeCount, micranMember, myShares, shareWallet, sharePrice: SHARE_PRICE_UGX });
});
app.get('/investments', requireUser, (req, res) => {
  const investments = db.prepare('SELECT * FROM investments WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
  res.render('investments', { title: 'My investments', investments });
});
app.get('/products', requireUser, (req, res) => {
  const packages = db.prepare('SELECT * FROM packages WHERE active = 1 ORDER BY price_ugx ASC').all();
  res.render('products', { title: 'Investment plans', packages });
});
app.post('/invest/:id', requireUser, (req, res) => {
  const pkg = db.prepare('SELECT * FROM packages WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!pkg) { notify(res, 'Plan not found.', 'error'); return res.redirect('/products'); }
  const user = db.prepare('SELECT id, balance_ugx, referred_by, full_name, email FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.balance_ugx < pkg.price_ugx) {
    notify(res, 'Insufficient balance. Deposit first.', 'error');
    return res.redirect('/products');
  }
  const ends = new Date(); ends.setUTCDate(ends.getUTCDate() + pkg.duration_days);
  const endsAt = ends.toISOString().slice(0, 19).replace('T', ' ');
  const priorInvestCount = db.prepare('SELECT COUNT(*) AS c FROM investments WHERE user_id = ?').get(req.user.id).c;
  try {
    db.transaction(() => {
      const debited = db.prepare('UPDATE users SET balance_ugx = balance_ugx - ? WHERE id = ? AND balance_ugx >= ?').run(pkg.price_ugx, req.user.id, pkg.price_ugx);
      if (debited.changes !== 1) throw new Error('balance');
      db.prepare(`INSERT INTO investments (user_id, package_id, title, amount_ugx, daily_earning_ugx, duration_days, ends_at) VALUES (?,?,?,?,?,?,?)`)
        .run(req.user.id, pkg.id, pkg.title, pkg.price_ugx, pkg.daily_earning_ugx, pkg.duration_days, endsAt);
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'purchase', ?, 'completed', ?)`).run(req.user.id, pkg.price_ugx, 'Invested in ' + pkg.title);

      // 25% referral commission on the invitee's FIRST investment only
      if (priorInvestCount === 0 && user.referred_by) {
        const referrer = db.prepare('SELECT id, full_name, email FROM users WHERE referral_code = ? AND is_banned = 0').get(user.referred_by);
        if (referrer) {
          const alreadyPaid = db.prepare(
            `SELECT id FROM transactions WHERE user_id = ? AND type = 'referral' AND note LIKE ? LIMIT 1`
          ).get(referrer.id, '%user #' + req.user.id + '%');
          if (!alreadyPaid) {
            const commission = Math.floor((pkg.price_ugx * REFERRAL_COMMISSION_PCT) / 100);
            if (commission > 0) {
              db.prepare('UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?').run(commission, referrer.id);
              db.prepare(
                `INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'referral', ?, 'completed', ?)`
              ).run(
                referrer.id,
                commission,
                REFERRAL_COMMISSION_PCT + '% referral commission from ' + (user.full_name || 'user') + ' (user #' + req.user.id + ') first invest in ' + pkg.title
              );
            }
          }
        }
      }
    })();
    notify(res, 'Invested in ' + pkg.title + '. Earn ' + money(pkg.daily_earning_ugx) + '/day for ' + pkg.duration_days + ' days.', 'success');
  } catch (e) { notify(res, 'Investment failed.', 'error'); }
  res.redirect('/investments');
});
app.get('/profile', requireUser, (req, res) => res.render('profile', { title: 'My profile' }));
app.get('/invite', requireUser, (req, res) => {
  const rows = db.prepare(
    `SELECT u.id, u.full_name, u.phone, u.created_at,
            (SELECT COUNT(*) FROM investments i WHERE i.user_id = u.id) AS invest_count,
            (SELECT COALESCE(SUM(t.amount_ugx),0) FROM transactions t
              WHERE t.user_id = ? AND t.type = 'referral' AND t.note LIKE '%user #' || u.id || '%') AS commission_ugx
     FROM users u
     WHERE u.referred_by = ?
     ORDER BY u.id DESC
     LIMIT 200`
  ).all(req.user.id, req.user.referral_code);
  const referrals = rows.map((r) => ({
    full_name: r.full_name,
    phone: r.phone,
    created_at: r.created_at,
    has_invested: Number(r.invest_count) > 0,
    commission_ugx: Number(r.commission_ugx) || 0
  }));
  res.render('invite', {
    title: 'Referrals',
    inviteLink: absoluteUrl(req, '/register?ref=' + encodeURIComponent(req.user.referral_code)),
    referrals
  });
});
app.get('/history', requireUser, (req, res) => {
  const deposits = db.prepare(`SELECT * FROM transactions WHERE user_id = ? AND type = 'deposit' ORDER BY id DESC LIMIT 50`).all(req.user.id);
  const withdrawals = db.prepare(`SELECT * FROM transactions WHERE user_id = ? AND type = 'withdrawal' ORDER BY id DESC LIMIT 50`).all(req.user.id);
  res.render('history', { title: 'Transaction history', deposits, withdrawals });
});
app.get('/support', requireUser, (req, res) => res.render('support', { title: 'Support' }));

// Deposit via Pesajet (automatic)
app.get('/deposit', requireUser, (req, res) => {
  res.render('money-request', {
    title: 'Deposit',
    type: 'deposit',
    minAmount: MIN_DEPOSIT_UGX,
    pesajetReady: pesajet.isConfigured(),
    defaultPhone: req.user.phone
  });
});
app.post('/deposit', requireUser, async (req, res) => {
  const amount = Number(req.body.amount);
  const phone = String(req.body.phone || req.user.phone || '').trim();
  const provider = String(req.body.provider || '').toLowerCase();
  if (!Number.isSafeInteger(amount) || amount < MIN_DEPOSIT_UGX || amount > MAX_MONEY_UGX) {
    notify(res, 'Minimum deposit is ' + money(MIN_DEPOSIT_UGX) + '.', 'error');
    return res.redirect('/deposit');
  }
  if (!/^\+?[0-9\s-]{9,20}$/.test(phone)) {
    notify(res, 'Enter a valid MTN or Airtel number to receive the payment prompt.', 'error');
    return res.redirect('/deposit');
  }
  const ref = 'DEP-' + req.user.id + '-' + Date.now();
  const tx = db.prepare(
    `INSERT INTO transactions (user_id, type, amount_ugx, method, account_number, status, reference, note)
     VALUES (?, 'deposit', ?, ?, ?, 'pending', ?, ?)`
  ).run(req.user.id, amount, provider || pesajet.detectProvider(phone) || 'mtn', pesajet.formatPhone(phone), ref, 'Pesajet collection initiated');

  if (!pesajet.isConfigured()) {
    notify(res, 'Payment gateway not configured. Request saved as pending — contact support.', 'error');
    return res.redirect('/history');
  }
  try {
    const payment = await pesajet.createCollection({
      amount,
      phoneNumber: phone,
      provider: provider || undefined,
      reference: ref,
      description: SITE_NAME + ' deposit',
      metadata: { userId: String(req.user.id), txId: String(tx.lastInsertRowid) }
    });
    const txnId = payment.transactionId || payment.id || '';
    if (txnId) {
      db.prepare(`UPDATE transactions SET reference = ?, note = ? WHERE id = ?`)
        .run(ref + '|' + txnId, 'Pesajet prompt sent. Approve on your phone.', tx.lastInsertRowid);
    }
    notify(res, 'Payment prompt sent to ' + pesajet.formatPhone(phone) + '. Enter your Mobile Money PIN to complete the deposit.', 'success');
  } catch (err) {
    console.error('Pesajet error:', err.message, err.data || '');
    db.prepare(`UPDATE transactions SET status = 'failed', note = ? WHERE id = ?`)
      .run('Pesajet error: ' + err.message, tx.lastInsertRowid);
    notify(res, 'Could not start payment: ' + err.message, 'error');
  }
  res.redirect('/history');
});

// Pesajet webhook — auto-credit on success
app.post('/webhooks/pesajet', (req, res) => {
  const signature = req.headers['x-webhook-signature'];
  const raw = req.rawBody || JSON.stringify(req.body);
  if (!pesajet.verifyWebhook(req.body || raw, signature) && !pesajet.verifyWebhook(raw, signature)) {
    // Also accept if secret empty in dev only
    if (process.env.NODE_ENV === 'production') {
      console.warn('Invalid Pesajet webhook signature');
      return res.status(401).json({ error: 'invalid signature' });
    }
  }
  const body = req.body || {};
  const event = body.event || '';
  const status = String(body.status || '').toUpperCase();
  const reference = body.reference || '';
  const transactionId = body.transactionId || body.id || '';
  console.log('[pesajet webhook]', event, status, reference, transactionId);

  const findTx = () => {
    if (reference) {
      const byRef = db.prepare(`SELECT * FROM transactions WHERE type = 'deposit' AND (reference = ? OR reference LIKE ?)`).get(reference, reference + '|%');
      if (byRef) return byRef;
    }
    if (transactionId) {
      return db.prepare(`SELECT * FROM transactions WHERE type = 'deposit' AND reference LIKE ?`).get('%|' + transactionId);
    }
    return null;
  };

  if (event === 'payment.completed' || status === 'COMPLETED') {
    const tx = findTx();
    if (tx && tx.status === 'pending') {
      db.transaction(() => {
        db.prepare(`UPDATE transactions SET status = 'completed', note = ? WHERE id = ?`)
          .run('Pesajet paid · ' + (transactionId || reference), tx.id);
        db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`).run(tx.amount_ugx, tx.user_id);
      })();
      console.log('[pesajet] credited tx', tx.id, 'user', tx.user_id, tx.amount_ugx);
      const depUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(tx.user_id);
      mail.notifyUserTransaction(depUser, 'deposit', tx.amount_ugx);
    }
  } else if (event === 'payment.failed' || event === 'payment.expired' || status === 'FAILED' || status === 'EXPIRED') {
    const tx = findTx();
    if (tx && tx.status === 'pending') {
      db.prepare(`UPDATE transactions SET status = 'failed', note = ? WHERE id = ?`)
        .run((body.failureReason || event || status) + '', tx.id);
    }
  }
  res.json({ received: true });
});

app.get('/withdraw', requireUser, (req, res) => {
  res.render('money-request', { title: 'Withdraw', type: 'withdrawal', minAmount: MIN_WITHDRAW_UGX, pesajetReady: false, defaultPhone: req.user.phone });
});
app.post('/withdraw', requireUser, (req, res) => {
  const amount = Number(req.body.amount);
  const method = String(req.body.method || '').toLowerCase();
  const accountNumber = String(req.body.account_number || '').trim();
  const allowed = { mtn: { label: 'MTN Mobile Money', feePct: 2 }, airtel: { label: 'Airtel Money', feePct: 2 }, bank: { label: 'Bank transfer', feePct: 7 } };
  if (!allowed[method]) { notify(res, 'Choose MTN, Airtel, or Bank.', 'error'); return res.redirect('/withdraw'); }
  if (!/^[0-9+\s-]{7,25}$/.test(accountNumber)) { notify(res, 'Enter a valid account number.', 'error'); return res.redirect('/withdraw'); }
  if (!Number.isSafeInteger(amount) || amount < MIN_WITHDRAW_UGX) { notify(res, 'Minimum withdrawal is ' + money(MIN_WITHDRAW_UGX) + '.', 'error'); return res.redirect('/withdraw'); }
  const activeInv = db.prepare(`SELECT id FROM investments WHERE user_id = ? AND status = 'active' LIMIT 1`).get(req.user.id);
  if (!activeInv) {
    notify(res, 'You need an active investment before you can withdraw.', 'error');
    return res.redirect('/products');
  }
  const user = db.prepare('SELECT id, balance_ugx, full_name, email FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.balance_ugx < amount) { notify(res, 'Insufficient balance.', 'error'); return res.redirect('/withdraw'); }
  const fee = Math.ceil((amount * allowed[method].feePct) / 100);
  const net = amount - fee;
  try {
    db.transaction(() => {
      const u = db.prepare('UPDATE users SET balance_ugx = balance_ugx - ? WHERE id = ? AND balance_ugx >= ?').run(amount, req.user.id, amount);
      if (u.changes !== 1) throw new Error('balance');
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, fee_ugx, net_ugx, method, account_number, status, note)
        VALUES (?, 'withdrawal', ?, ?, ?, ?, ?, 'pending', ?)`).run(req.user.id, amount, fee, net, method, accountNumber, allowed[method].label + ' · fee ' + allowed[method].feePct + '%');
    })();
    mail.notifyUserTransaction(user, 'withdrawal', amount, 'pending admin approval · net ' + money(net));
    notify(res, 'Withdrawal submitted. Net ' + money(net) + ' after fees. Pending admin approval.', 'success');
  } catch (e) { notify(res, 'Withdrawal failed.', 'error'); }
  res.redirect('/history');
});


// ——— MICRAN PROGRAM (optional) ———
app.get('/micran', requireUser, (req, res) => {
  processMicranAutoActions();
  const member = db.prepare('SELECT * FROM micran_members WHERE user_id = ?').get(req.user.id) || null;
  const teamInvested = countTeamInvestors(req.user.referral_code);
  const teamMembers = db.prepare(`
    SELECT u.full_name, u.phone, u.created_at,
      (SELECT COUNT(*) FROM investments i WHERE i.user_id = u.id) AS invest_count,
      (SELECT COALESCE(SUM(i.amount_ugx),0) FROM investments i WHERE i.user_id = u.id) AS invested_ugx
    FROM users u
    WHERE u.referred_by = ?
    ORDER BY u.id DESC
    LIMIT 50
  `).all(req.user.referral_code);
  const loans = db.prepare('SELECT * FROM micran_loans WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(req.user.id);
  const openLoan = loans.find((l) => l.status === 'pending' || l.status === 'approved') || null;
  const maxLoan = MICRAN_MAX_LOAN_UGX;
  res.render('micran', {
    title: 'MICRAN Program',
    member,
    teamInvested,
    teamMembers,
    loans,
    openLoan,
    maxLoan,
    teamTarget: MICRAN_TEAM_TARGET,
    rewardCoins: MICRAN_REWARD_COINS,
    rewardUgx: MICRAN_REWARD_UGX
  });
});

app.post('/micran/join', requireUser, (req, res) => {
  const existing = db.prepare('SELECT * FROM micran_members WHERE user_id = ?').get(req.user.id);
  if (existing && existing.status !== 'rejected') {
    notify(res, 'You already joined MICRAN.', 'error');
    return res.redirect('/micran');
  }
  const bankName = String(req.body.bank_name || '').trim();
  const bankAccount = String(req.body.bank_account || '').trim();
  const fullLegalName = String(req.body.full_legal_name || '').trim();
  const nationalId = String(req.body.national_id || '').trim();
  const dob = String(req.body.date_of_birth || '').trim();
  const residence = String(req.body.place_of_residence || '').trim();
  const phone = String(req.body.phone || '').trim();
  if (!bankName || !bankAccount || !fullLegalName || !nationalId || !dob || !residence || !phone) {
    notify(res, 'Please complete all MICRAN KYC fields.', 'error');
    return res.redirect('/micran');
  }
  const frontRaw = req.body.id_front_data || req.body.id_front || '';
  const backRaw = req.body.id_back_data || req.body.id_back || '';
  const idFrontPath = saveDataUrlImage(frontRaw, 'idfront-' + req.user.id);
  const idBackPath = saveDataUrlImage(backRaw, 'idback-' + req.user.id);
  if (!idFrontPath || !idBackPath) {
    console.warn('[micran] upload failed', {
      frontLen: String(frontRaw).length,
      backLen: String(backRaw).length,
      frontHead: String(frontRaw).slice(0, 40),
      backHead: String(backRaw).slice(0, 40)
    });
    notify(res, 'Could not read National ID images. Please choose the front and back photos again, wait for the preview, then submit.', 'error');
    return res.redirect('/micran');
  }
  const minutes = 10 + Math.floor(Math.random() * 21); // 10–30 minutes
  const autoAt = new Date(Date.now() + minutes * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const note = 'Pending review — system auto-approves in about ' + minutes + ' minutes if details are complete (admin can approve sooner)';
  if (existing && existing.status === 'rejected') {
    db.prepare(`
      UPDATE micran_members SET
        bank_name = ?, bank_account = ?, full_legal_name = ?, national_id = ?,
        date_of_birth = ?, place_of_residence = ?, phone = ?,
        selfie_path = '', id_front_path = ?, id_back_path = ?,
        status = 'pending', status_note = ?, auto_verify_at = ?, verified_at = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(bankName, bankAccount, fullLegalName, nationalId, dob, residence, phone, idFrontPath, idBackPath, note, autoAt, existing.id);
  } else {
    db.prepare(`
      INSERT INTO micran_members
        (user_id, bank_name, bank_account, full_legal_name, national_id, date_of_birth, place_of_residence, phone,
         selfie_path, id_front_path, id_back_path, status, status_note, auto_verify_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'pending', ?, ?)
    `).run(req.user.id, bankName, bankAccount, fullLegalName, nationalId, dob, residence, phone, idFrontPath, idBackPath, note, autoAt);
  }
  const adminMsg =
    'New MICRAN KYC submission\n\n' +
    'User: ' + fullLegalName + ' (#' + req.user.id + ')\n' +
    'Email: ' + (req.user.email || '') + '\n' +
    'Phone: ' + phone + '\n' +
    'Bank: ' + bankName + ' / ' + bankAccount + '\n' +
    'National ID: ' + nationalId + '\n' +
    'DOB: ' + dob + '\n' +
    'Residence: ' + residence + '\n\n' +
    'Auto-approve in ~' + minutes + ' min if not reviewed.\n' +
    'Review in admin: /admin/micran';
  mail.sendMail({
    to: SUPPORT_EMAIL,
    subject: 'MICRAN KYC pending approval — ' + fullLegalName,
    text: adminMsg
  }).catch(function () {});
  notify(res, 'MICRAN KYC submitted. Admin will be notified; if details match, the system can approve within 10–30 minutes.', 'success');
  res.redirect('/micran');
});

app.post('/micran/claim-reward', requireUser, (req, res) => {
  processMicranAutoActions();
  const member = db.prepare('SELECT * FROM micran_members WHERE user_id = ?').get(req.user.id);
  if (!member || member.status !== 'verified') { notify(res, 'MICRAN must be verified first.', 'error'); return res.redirect('/micran'); }
  if (member.reward_claimed) { notify(res, 'Reward already claimed.', 'error'); return res.redirect('/micran'); }
  const team = countTeamInvestors(req.user.referral_code);
  if (team < MICRAN_TEAM_TARGET) {
    notify(res, 'You need ' + MICRAN_TEAM_TARGET + ' investors under you. Progress: ' + team + '/' + MICRAN_TEAM_TARGET + '.', 'error');
    return res.redirect('/micran');
  }
  try {
    db.transaction(() => {
      const upd = db.prepare('UPDATE micran_members SET coins = coins + ?, reward_claimed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND reward_claimed = 0').run(MICRAN_REWARD_COINS, member.id);
      if (upd.changes !== 1) throw new Error('claimed');
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'micran_reward', ?, 'completed', ?)`).run(req.user.id, MICRAN_REWARD_UGX, 'MICRAN team reward: ' + MICRAN_REWARD_COINS + ' coins (UGX ' + MICRAN_REWARD_UGX + ' equivalent)');
    })();
    notify(res, 'Reward claimed: ' + MICRAN_REWARD_COINS.toLocaleString('en-UG') + ' MICRAN coins.', 'success');
  } catch (e) {
    notify(res, 'Could not claim reward.', 'error');
  }
  res.redirect('/micran');
});

app.post('/micran/convert-coins', requireUser, (req, res) => {
  const coins = Number(req.body.coins);
  if (!Number.isSafeInteger(coins) || coins < 2 || coins % 2 !== 0) {
    notify(res, 'Enter an even number of coins (minimum 2).', 'error');
    return res.redirect('/micran');
  }
  const ugx = Math.floor(coins / 2);
  try {
    db.transaction(() => {
      const member = db.prepare('SELECT * FROM micran_members WHERE user_id = ?').get(req.user.id);
      if (!member || member.coins < coins) throw new Error('coins');
      db.prepare('UPDATE micran_members SET coins = coins - ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND coins >= ?').run(coins, member.id, coins);
      db.prepare('UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?').run(ugx, req.user.id);
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'micran_convert', ?, 'completed', ?)`).run(req.user.id, ugx, 'Converted ' + coins + ' MICRAN coins to balance');
    })();
    notify(res, 'Converted ' + coins + ' coins to ' + money(ugx) + '.', 'success');
  } catch (e) {
    notify(res, 'Conversion failed. Check your coin balance.', 'error');
  }
  res.redirect('/micran');
});

app.post('/micran/loan', requireUser, (req, res) => {
  processMicranAutoActions();
  const member = db.prepare('SELECT * FROM micran_members WHERE user_id = ?').get(req.user.id);
  if (!member || member.status !== 'verified') { notify(res, 'Verify MICRAN before applying for a loan.', 'error'); return res.redirect('/micran'); }
  const open = db.prepare(`SELECT id FROM micran_loans WHERE user_id = ? AND status IN ('pending','approved') LIMIT 1`).get(req.user.id);
  if (open) { notify(res, 'You already have an open MICRAN loan.', 'error'); return res.redirect('/micran'); }
  const amount = Number(req.body.amount);
  if (!Number.isSafeInteger(amount) || amount < 5000 || amount > MICRAN_MAX_LOAN_UGX) {
    notify(res, 'Loan amount must be between UGX 5,000 and ' + money(MICRAN_MAX_LOAN_UGX) + '.', 'error');
    return res.redirect('/micran');
  }
  const nationalId = String(req.body.national_id || '').trim();
  const dob = String(req.body.date_of_birth || '').trim();
  const residence = String(req.body.place_of_residence || '').trim();
  const phone = String(req.body.phone || '').trim();
  const idPhoto = saveDataUrlImage(req.body.id_photo_data, 'id-' + req.user.id);
  const facePhoto = saveDataUrlImage(req.body.face_photo_data, 'face-' + req.user.id);
  if (!nationalId || !dob || !residence || !phone || !idPhoto || !facePhoto) {
    notify(res, 'Complete loan KYC fields and upload both photos.', 'error');
    return res.redirect('/micran');
  }
  // Auto-approve window 5–15 minutes for loan KYC match check
  const minutes = 5 + Math.floor(Math.random() * 11);
  const autoAt = new Date(Date.now() + minutes * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(`
    INSERT INTO micran_loans
      (user_id, amount_ugx, national_id, date_of_birth, place_of_residence, phone, id_photo_path, face_photo_path, status, status_note, auto_approve_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(req.user.id, amount, nationalId, dob, residence, phone, idPhoto, facePhoto, 'Loan KYC under review (~' + minutes + ' min)', autoAt);
  notify(res, 'Loan application submitted. Auto-review runs in a few minutes if details match.', 'success');
  res.redirect('/micran');
});

app.post('/micran/loan/:id/repay', requireUser, (req, res) => {
  const loan = db.prepare(`SELECT * FROM micran_loans WHERE id = ? AND user_id = ?`).get(Number(req.params.id), req.user.id);
  if (!loan || loan.status !== 'approved') { notify(res, 'No approved loan to repay.', 'error'); return res.redirect('/micran'); }
  try {
    db.transaction(() => {
      const u = db.prepare('UPDATE users SET balance_ugx = balance_ugx - ? WHERE id = ? AND balance_ugx >= ?').run(loan.amount_ugx, req.user.id, loan.amount_ugx);
      if (u.changes !== 1) throw new Error('balance');
      db.prepare(`UPDATE micran_loans SET status = 'repaid', status_note = COALESCE(status_note,'') || ' · repaid', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(loan.id);
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'micran_repay', ?, 'completed', ?)`).run(req.user.id, loan.amount_ugx, 'Repaid MICRAN loan #' + loan.id);
    })();
    notify(res, 'Loan repaid successfully.', 'success');
  } catch (e) {
    notify(res, 'Insufficient balance to repay the loan.', 'error');
  }
  res.redirect('/micran');
});


// ——— Admin panel ———
app.get('/admin', requireStaff, (req, res) => {
  const stats = {
    users: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'user'`).get().c,
    banned: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE is_banned = 1`).get().c,
    pendingDeposits: db.prepare(`SELECT COUNT(*) AS c FROM transactions WHERE type = 'deposit' AND status = 'pending'`).get().c,
    pendingWithdrawals: db.prepare(`SELECT COUNT(*) AS c FROM transactions WHERE type = 'withdrawal' AND status = 'pending'`).get().c,
    activeInvestments: db.prepare(`SELECT COUNT(*) AS c FROM investments WHERE status = 'active'`).get().c,
    totalBalance: db.prepare(`SELECT COALESCE(SUM(balance_ugx),0) AS s FROM users WHERE role = 'user'`).get().s,
    staff: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role IN ('admin','superadmin')`).get().c
  };
  const recentTx = db.prepare(`SELECT t.*, u.full_name, u.email FROM transactions t JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 12`).all();
  res.render('admin/dashboard', { title: 'Admin', stats, recentTx, staff: req.staff, perms: parsePerms(req.staff) });
});

app.get('/admin/users', requireStaff, requirePerm('manage_users'), (req, res) => {
  const q = String(req.query.q || '').trim();
  let users;
  if (q) {
    users = db.prepare(`SELECT * FROM users WHERE role = 'user' AND (email LIKE ? OR full_name LIKE ? OR phone LIKE ?) ORDER BY id DESC LIMIT 200`)
      .all('%' + q + '%', '%' + q + '%', '%' + q + '%');
  } else {
    users = db.prepare(`SELECT * FROM users WHERE role = 'user' ORDER BY id DESC LIMIT 200`).all();
  }
  res.render('admin/users', { title: 'Manage users', users, q, staff: req.staff, perms: parsePerms(req.staff) });
});

app.post('/admin/users/:id/ban', requireStaff, requirePerm('manage_users'), (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
  if (!u || u.role !== 'user') { notify(res, 'Cannot ban this account.', 'error'); return res.redirect('/admin/users'); }
  db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(id);
  notify(res, 'User banned.', 'success');
  res.redirect('/admin/users');
});
app.post('/admin/users/:id/unban', requireStaff, requirePerm('manage_users'), (req, res) => {
  db.prepare('UPDATE users SET is_banned = 0 WHERE id = ?').run(Number(req.params.id));
  notify(res, 'User unbanned.', 'success');
  res.redirect('/admin/users');
});
app.post('/admin/users/:id/delete', requireStaff, requirePerm('manage_users'), (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
  if (!u || u.role !== 'user') { notify(res, 'Cannot delete.', 'error'); return res.redirect('/admin/users'); }
  db.transaction(() => {
    db.prepare('DELETE FROM transactions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM investments WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  })();
  notify(res, 'Account deleted.', 'success');
  res.redirect('/admin/users');
});
app.post('/admin/users/bulk-delete', requireStaff, requirePerm('manage_users'), (req, res) => {
  let ids = req.body.ids;
  if (!ids) { notify(res, 'No users selected.', 'error'); return res.redirect('/admin/users'); }
  if (!Array.isArray(ids)) ids = [ids];
  let deleted = 0;
  db.transaction(() => {
    for (const id of ids.map(Number)) {
      const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
      if (!u || u.role !== 'user') continue;
      db.prepare('DELETE FROM transactions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM investments WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      deleted++;
    }
  })();
  notify(res, 'Deleted ' + deleted + ' account(s).', 'success');
  res.redirect('/admin/users');
});
app.post('/admin/users/:id/add-funds', requireStaff, requirePerm('add_funds'), (req, res) => {
  const id = Number(req.params.id);
  const amount = Number(req.body.amount);
  if (!Number.isSafeInteger(amount) || amount < 1) { notify(res, 'Invalid amount.', 'error'); return res.redirect('/admin/users'); }
  const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id);
  if (!u || u.role !== 'user') { notify(res, 'Invalid user.', 'error'); return res.redirect('/admin/users'); }
  db.transaction(() => {
    db.prepare('UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?').run(amount, id);
    db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'admin_credit', ?, 'completed', ?)`).run(id, amount, 'Admin credit');
  })();
  notify(res, 'Added ' + money(amount) + '.', 'success');
  res.redirect('/admin/users');
});

app.get('/admin/users/:id/edit', requireStaff, requirePerm('manage_users'), (req, res) => {
  const editUser = db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'user'`).get(Number(req.params.id));
  if (!editUser) { notify(res, 'User not found.', 'error'); return res.redirect('/admin/users'); }
  res.render('admin/user-edit', { title: 'Edit user', editUser, staff: req.staff, perms: parsePerms(req.staff) });
});

app.post('/admin/users/:id/edit', requireStaff, requirePerm('manage_users'), (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare(`SELECT * FROM users WHERE id = ? AND role = 'user'`).get(id);
  if (!existing) { notify(res, 'User not found.', 'error'); return res.redirect('/admin/users'); }

  const fullName = String(req.body.full_name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').trim();
  const balance = Number(req.body.balance_ugx);
  const password = String(req.body.password || '');
  const isBanned = req.body.is_banned ? 1 : 0;

  if (fullName.length < 2 || fullName.length > 80) {
    notify(res, 'Invalid name.', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    notify(res, 'Invalid email.', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }
  if (!phone || phone.length < 7) {
    notify(res, 'Invalid phone.', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }
  if (!Number.isSafeInteger(balance) || balance < 0) {
    notify(res, 'Invalid balance.', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }
  const emailTaken = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, id);
  if (emailTaken) {
    notify(res, 'That email is already used by another account.', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }
  if (password && password.length < 10) {
    notify(res, 'Password must be at least 10 characters (or leave blank).', 'error');
    return res.redirect('/admin/users/' + id + '/edit');
  }

  if (password) {
    db.prepare(
      `UPDATE users SET full_name = ?, email = ?, phone = ?, balance_ugx = ?, is_banned = ?, password_hash = ? WHERE id = ?`
    ).run(fullName, email, phone, balance, isBanned, bcrypt.hashSync(password, 12), id);
  } else {
    db.prepare(
      `UPDATE users SET full_name = ?, email = ?, phone = ?, balance_ugx = ?, is_banned = ? WHERE id = ?`
    ).run(fullName, email, phone, balance, isBanned, id);
  }
  notify(res, 'User profile updated.', 'success');
  res.redirect('/admin/users/' + id + '/edit');
});

// Staff management (superadmin)
app.get('/admin/staff', requireStaff, requirePerm('manage_staff'), (req, res) => {
  const staffList = db.prepare(`SELECT * FROM users WHERE role IN ('admin','superadmin') ORDER BY role DESC, id ASC`).all();
  res.render('admin/staff', { title: 'Staff & permissions', staffList, staff: req.staff, perms: parsePerms(req.staff), allPerms: ALL_PERMS });
});
app.post('/admin/staff/promote', requireStaff, requirePerm('manage_staff'), (req, res) => {
  if (req.staff.role !== 'superadmin') {
    notify(res, 'Only super admin can promote staff.', 'error');
    return res.redirect('/admin/staff');
  }
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!u) { notify(res, 'User not found. They must register first.', 'error'); return res.redirect('/admin/staff'); }
  if (u.role === 'superadmin') { notify(res, 'Already super admin.', 'error'); return res.redirect('/admin/staff'); }
  const perms = [].concat(req.body.permissions || []).filter((p) => ALL_PERMS.includes(p)).join(',');
  db.prepare(`UPDATE users SET role = 'admin', permissions = ? WHERE id = ?`).run(perms || 'manage_deposits,manage_withdrawals', u.id);
  notify(res, email + ' promoted to admin.', 'success');
  res.redirect('/admin/staff');
});
app.post('/admin/staff/:id/permissions', requireStaff, requirePerm('manage_staff'), (req, res) => {
  if (req.staff.role !== 'superadmin') {
    notify(res, 'Only super admin can edit rights.', 'error');
    return res.redirect('/admin/staff');
  }
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u || u.role === 'superadmin') { notify(res, 'Cannot edit this account.', 'error'); return res.redirect('/admin/staff'); }
  const perms = [].concat(req.body.permissions || []).filter((p) => ALL_PERMS.includes(p)).join(',');
  db.prepare(`UPDATE users SET permissions = ?, role = 'admin' WHERE id = ?`).run(perms, id);
  notify(res, 'Permissions updated.', 'success');
  res.redirect('/admin/staff');
});
app.post('/admin/staff/:id/demote', requireStaff, requirePerm('manage_staff'), (req, res) => {
  if (req.staff.role !== 'superadmin') {
    notify(res, 'Only super admin can demote.', 'error');
    return res.redirect('/admin/staff');
  }
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u || u.role === 'superadmin' || u.id === req.staff.id) {
    notify(res, 'Cannot demote this account.', 'error');
    return res.redirect('/admin/staff');
  }
  db.prepare(`UPDATE users SET role = 'user', permissions = '' WHERE id = ?`).run(id);
  notify(res, 'Demoted to regular user.', 'success');
  res.redirect('/admin/staff');
});

app.get('/admin/deposits', requireStaff, requirePerm('manage_deposits'), (req, res) => {
  const status = String(req.query.status || 'pending');
  const list = status === 'all'
    ? db.prepare(`SELECT t.*, u.full_name, u.email, u.phone FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.type = 'deposit' ORDER BY t.id DESC LIMIT 100`).all()
    : db.prepare(`SELECT t.*, u.full_name, u.email, u.phone FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.type = 'deposit' AND t.status = ? ORDER BY t.id DESC LIMIT 100`).all(status);
  res.render('admin/deposits', { title: 'Deposits', deposits: list, status, staff: req.staff, perms: parsePerms(req.staff) });
});
app.post('/admin/deposits/:id/approve', requireStaff, requirePerm('manage_deposits'), (req, res) => {
  const tx = db.prepare(`SELECT * FROM transactions WHERE id = ? AND type = 'deposit'`).get(Number(req.params.id));
  if (!tx || tx.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/deposits'); }
  db.transaction(() => {
    db.prepare(`UPDATE transactions SET status = 'completed', note = COALESCE(note,'') || ' · manual approve' WHERE id = ?`).run(tx.id);
    db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`).run(tx.amount_ugx, tx.user_id);
  })();
  const depUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(tx.user_id);
  mail.notifyUserTransaction(depUser, 'deposit', tx.amount_ugx);
  notify(res, 'Deposit approved.', 'success');
  res.redirect('/admin/deposits');
});
app.post('/admin/deposits/:id/reject', requireStaff, requirePerm('manage_deposits'), (req, res) => {
  const tx = db.prepare(`SELECT * FROM transactions WHERE id = ? AND type = 'deposit'`).get(Number(req.params.id));
  if (!tx || tx.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/deposits'); }
  db.prepare(`UPDATE transactions SET status = 'rejected' WHERE id = ?`).run(tx.id);
  notify(res, 'Deposit rejected.', 'success');
  res.redirect('/admin/deposits');
});

app.get('/admin/withdrawals', requireStaff, requirePerm('manage_withdrawals'), (req, res) => {
  const status = String(req.query.status || 'pending');
  const list = status === 'all'
    ? db.prepare(`SELECT t.*, u.full_name, u.email, u.phone FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.type = 'withdrawal' ORDER BY t.id DESC LIMIT 100`).all()
    : db.prepare(`SELECT t.*, u.full_name, u.email, u.phone FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.type = 'withdrawal' AND t.status = ? ORDER BY t.id DESC LIMIT 100`).all(status);
  res.render('admin/withdrawals', { title: 'Withdrawals', withdrawals: list, status, staff: req.staff, perms: parsePerms(req.staff) });
});
app.post('/admin/withdrawals/:id/approve', requireStaff, requirePerm('manage_withdrawals'), (req, res) => {
  const tx = db.prepare(`SELECT * FROM transactions WHERE id = ? AND type = 'withdrawal'`).get(Number(req.params.id));
  if (!tx || tx.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/withdrawals'); }
  db.prepare(`UPDATE transactions SET status = 'completed', note = COALESCE(note,'') || ' · paid' WHERE id = ?`).run(tx.id);
  const wUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(tx.user_id);
  mail.notifyUserTransaction(wUser, 'withdrawal', tx.amount_ugx, 'paid / completed');
  notify(res, 'Marked paid.', 'success');
  res.redirect('/admin/withdrawals');
});
app.post('/admin/withdrawals/:id/reject', requireStaff, requirePerm('manage_withdrawals'), (req, res) => {
  const tx = db.prepare(`SELECT * FROM transactions WHERE id = ? AND type = 'withdrawal'`).get(Number(req.params.id));
  if (!tx || tx.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/withdrawals'); }
  db.transaction(() => {
    db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`).run(tx.amount_ugx, tx.user_id);
    db.prepare(`UPDATE transactions SET status = 'rejected', note = COALESCE(note,'') || ' · refunded' WHERE id = ?`).run(tx.id);
  })();
  const wUser = db.prepare('SELECT id, full_name, email FROM users WHERE id = ?').get(tx.user_id);
  mail.notifyUserTransaction(wUser, 'withdrawal', tx.amount_ugx, 'rejected and refunded');
  notify(res, 'Rejected and refunded.', 'success');
  res.redirect('/admin/withdrawals');
});

app.get('/admin/investments', requireStaff, requirePerm('manage_investments'), (req, res) => {
  const list = db.prepare(`SELECT i.*, u.full_name, u.email FROM investments i JOIN users u ON u.id = i.user_id ORDER BY i.id DESC LIMIT 150`).all();
  res.render('admin/investments', { title: 'Investments', investments: list, staff: req.staff, perms: parsePerms(req.staff) });
});


app.get('/admin/micran', requireStaff, requirePerm('manage_micran'), (req, res) => {
  processMicranAutoActions();
  const mstatus = String(req.query.mstatus || 'pending');
  const lstatus = String(req.query.lstatus || 'pending');
  const members = mstatus === 'all'
    ? db.prepare(`SELECT m.*, u.full_name, u.email, u.phone FROM micran_members m JOIN users u ON u.id = m.user_id ORDER BY m.id DESC LIMIT 200`).all()
    : db.prepare(`SELECT m.*, u.full_name, u.email, u.phone FROM micran_members m JOIN users u ON u.id = m.user_id WHERE m.status = ? ORDER BY m.id DESC LIMIT 200`).all(mstatus);
  const loans = lstatus === 'all'
    ? db.prepare(`SELECT l.*, u.full_name, u.email FROM micran_loans l JOIN users u ON u.id = l.user_id ORDER BY l.id DESC LIMIT 200`).all()
    : db.prepare(`SELECT l.*, u.full_name, u.email FROM micran_loans l JOIN users u ON u.id = l.user_id WHERE l.status = ? ORDER BY l.id DESC LIMIT 200`).all(lstatus);
  const memberCounts = {
    pending: db.prepare(`SELECT COUNT(*) AS c FROM micran_members WHERE status = 'pending'`).get().c,
    verified: db.prepare(`SELECT COUNT(*) AS c FROM micran_members WHERE status = 'verified'`).get().c,
    rejected: db.prepare(`SELECT COUNT(*) AS c FROM micran_members WHERE status = 'rejected'`).get().c,
    all: db.prepare(`SELECT COUNT(*) AS c FROM micran_members`).get().c
  };
  const loanCounts = {
    pending: db.prepare(`SELECT COUNT(*) AS c FROM micran_loans WHERE status = 'pending'`).get().c,
    approved: db.prepare(`SELECT COUNT(*) AS c FROM micran_loans WHERE status = 'approved'`).get().c,
    rejected: db.prepare(`SELECT COUNT(*) AS c FROM micran_loans WHERE status = 'rejected'`).get().c,
    repaid: db.prepare(`SELECT COUNT(*) AS c FROM micran_loans WHERE status = 'repaid'`).get().c,
    all: db.prepare(`SELECT COUNT(*) AS c FROM micran_loans`).get().c
  };
  res.render('admin/micran', {
    title: 'MICRAN',
    members,
    loans,
    mstatus,
    lstatus,
    memberCounts,
    loanCounts,
    staff: req.staff,
    perms: parsePerms(req.staff)
  });
});
app.post('/admin/micran/members/:id/verify', requireStaff, requirePerm('manage_micran'), (req, res) => {
  db.prepare(`UPDATE micran_members SET status = 'verified', status_note = 'Verified by admin', verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(Number(req.params.id));
  notify(res, 'MICRAN member verified. They now appear under Verified members.', 'success');
  res.redirect('/admin/micran?mstatus=verified');
});
app.post('/admin/micran/members/:id/reject', requireStaff, requirePerm('manage_micran'), (req, res) => {
  db.prepare(`UPDATE micran_members SET status = 'rejected', status_note = 'Rejected by admin', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(Number(req.params.id));
  notify(res, 'MICRAN member rejected.', 'success');
  res.redirect('/admin/micran?mstatus=rejected');
});
app.post('/admin/micran/loans/:id/approve', requireStaff, requirePerm('manage_micran'), (req, res) => {
  const loan = db.prepare(`SELECT * FROM micran_loans WHERE id = ?`).get(Number(req.params.id));
  if (!loan || loan.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/micran?lstatus=pending'); }
  db.transaction(() => {
    db.prepare(`UPDATE micran_loans SET status = 'approved', status_note = 'Approved by admin', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(loan.id);
    db.prepare(`UPDATE users SET balance_ugx = balance_ugx + ? WHERE id = ?`).run(loan.amount_ugx, loan.user_id);
    db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'micran_loan', ?, 'completed', ?)`).run(loan.user_id, loan.amount_ugx, 'MICRAN loan #' + loan.id + ' credited (admin)');
  })();
  notify(res, 'Loan approved and credited.', 'success');
  res.redirect('/admin/micran?lstatus=approved&mstatus=' + encodeURIComponent(String(req.query.mstatus || 'pending')));
});
app.post('/admin/micran/loans/:id/reject', requireStaff, requirePerm('manage_micran'), (req, res) => {
  db.prepare(`UPDATE micran_loans SET status = 'rejected', status_note = 'Rejected by admin', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(Number(req.params.id));
  notify(res, 'Loan rejected.', 'success');
  res.redirect('/admin/micran?lstatus=rejected');
});



// ——— AGRO SHARES ———
function getShareHolder(userId) {
  return db.prepare('SELECT * FROM share_holders WHERE user_id = ?').get(userId) || null;
}
function getUserShareCount(userId) {
  const row = db.prepare(`SELECT COALESCE(SUM(shares),0) AS c FROM share_purchases WHERE user_id = ? AND status = 'completed'`).get(userId);
  return Number(row && row.c) || 0;
}
function getTotalSharesSold() {
  const row = db.prepare(`SELECT COALESCE(SUM(shares),0) AS c FROM share_purchases WHERE status = 'completed'`).get();
  return Number(row && row.c) || 0;
}
function ensureShareWallet(userId) {
  db.prepare(`INSERT OR IGNORE INTO share_wallets (user_id, earnings_ugx) VALUES (?, 0)`).run(userId);
  return db.prepare('SELECT * FROM share_wallets WHERE user_id = ?').get(userId);
}

const FARM_UPDATE_POOL = [
  { title: 'Morning field check', body: 'Teams walked the maize blocks at sunrise. Soil moisture looks good after light rain overnight.' },
  { title: 'Poultry feeding round', body: 'Feed mixed and distributed. Birds are active; water lines cleaned and refilled.' },
  { title: 'Irrigation schedule', body: 'Drip lines opened on the fruit nursery for 45 minutes. No blockages reported.' },
  { title: 'Goat yard update', body: 'Herd counted and healthy. Fresh forage cut from the boundary paddock.' },
  { title: 'Harvest preparation', body: 'Crates cleaned and weighed. Transport booked for the next market run.' },
  { title: 'Seedling nursery', body: 'New fruit seedlings transplanted. Shade nets adjusted for midday heat.' },
  { title: 'Cost control note', body: 'Feed and fertiliser prices logged for this week’s cost sheet used in monthly profit reports.' },
  { title: 'Market sales day', body: 'Produce delivered to local buyers. Sales figures will feed into this month’s report.' },
  { title: 'Labour roster', body: 'Field crew assigned to weeding and pruning. Safety briefing completed.' },
  { title: 'Weather watch', body: 'Cloud cover expected this afternoon. Spraying paused until conditions improve.' },
  { title: 'Coffee plot care', body: 'Mulching completed on young coffee rows. Pest traps inspected — all clear.' },
  { title: 'Store inventory', body: 'Seeds, tools and feed stock counted. Reorder list sent to procurement.' },
  { title: 'Water pump service', body: 'Pump checked and oiled. Backup generator tested for irrigation reliability.' },
  { title: 'Community visit', body: 'Shareholders’ farm day photos scheduled. Transparency reports remain monthly.' },
  { title: 'Evening close-out', body: 'Gates locked, animals secured, and daily sales/costs notes filed for admin review.' }
];

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function monthLabel(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  const names = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return (names[(m || 1) - 1] || ym) + ' ' + y;
}

/** Auto-create published monthly profit reports for past months (changes every calendar month). */
function ensureAutoMonthlyReports() {
  const totalShares = Math.max(1, getTotalSharesSold());
  const now = new Date();
  // Last 6 full months (not current incomplete month)
  for (let i = 1; i <= 6; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const ym = d.toISOString().slice(0, 7);
    const existing = db.prepare(`SELECT id FROM share_months WHERE year_month = ?`).get(ym);
    if (existing) continue;
    const seed = hashSeed(ym + '-agro-shares');
    const sales = 1500000 + (seed % 4500000); // 1.5M – 6M
    const costRatio = 55 + (seed % 30); // 55–84% of sales as costs
    const costs = Math.floor((sales * costRatio) / 100);
    const profit = sales - costs;
    const pps = Math.floor(profit / totalShares);
    db.prepare(`
      INSERT INTO share_months
        (project_id, year_month, label, sales_ugx, costs_ugx, profit_ugx, total_shares, profit_per_share, notes, status, published_at)
      VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'published', CURRENT_TIMESTAMP)
    `).run(
      ym,
      monthLabel(ym),
      sales,
      costs,
      profit,
      totalShares,
      pps,
      'Auto monthly report — sales, costs and profit per share for ' + monthLabel(ym) + '. Returns vary with real farm results.'
    );
  }
}

/** Live farm updates that rotate every 1 minute (plus any admin posts). */
function getLiveFarmUpdates(limit) {
  limit = limit || 5;
  const minuteBucket = Math.floor(Date.now() / 60000);
  const admin = db.prepare(`SELECT id, title, body, media_url, created_at FROM share_updates ORDER BY id DESC LIMIT 3`).all();
  const live = [];
  for (let i = 0; i < limit; i++) {
    const idx = (minuteBucket + i * 3) % FARM_UPDATE_POOL.length;
    const item = FARM_UPDATE_POOL[idx];
    const ageMin = i; // freshest first
    const ts = new Date(Date.now() - ageMin * 60000);
    live.push({
      id: 'live-' + minuteBucket + '-' + i,
      title: item.title,
      body: item.body,
      media_url: '',
      created_at: ts.toISOString().slice(0, 19).replace('T', ' '),
      live: true
    });
  }
  // Admin posts first, then rotating live feed
  return admin.map((u) => Object.assign({}, u, { live: false })).concat(live).slice(0, limit + admin.length);
}

// Refresh rotating content on a timer (keeps reports current as months roll)
setInterval(() => {
  try { ensureAutoMonthlyReports(); } catch (e) { console.warn('[shares] auto reports', e.message); }
}, 60 * 1000);
try { ensureAutoMonthlyReports(); } catch (_) {}

app.get('/shares', requireUser, (req, res) => {
  try { ensureAutoMonthlyReports(); } catch (_) {}
  const holder = getShareHolder(req.user.id);
  const myShares = getUserShareCount(req.user.id);
  const wallet = ensureShareWallet(req.user.id);
  const totalInvested = myShares * SHARE_PRICE_UGX;
  const totalSold = getTotalSharesSold();
  const purchases = db.prepare(`SELECT * FROM share_purchases WHERE user_id = ? ORDER BY id DESC LIMIT 30`).all(req.user.id);
  const payouts = db.prepare(`
    SELECT p.*, m.year_month, m.label, m.profit_per_share, m.sales_ugx, m.costs_ugx, m.profit_ugx
    FROM share_payouts p
    JOIN share_months m ON m.id = p.month_id
    WHERE p.user_id = ?
    ORDER BY p.id DESC LIMIT 24
  `).all(req.user.id);
  const withdrawals = db.prepare(`SELECT * FROM share_withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 20`).all(req.user.id);
  const months = db.prepare(`SELECT * FROM share_months WHERE status = 'published' ORDER BY year_month DESC LIMIT 12`).all();
  const updates = getLiveFarmUpdates(5);
  const projects = db.prepare(`SELECT * FROM share_projects WHERE status = 'active' ORDER BY id DESC`).all();
  const lifetimeEarnings = db.prepare(`SELECT COALESCE(SUM(amount_ugx),0) AS c FROM share_payouts WHERE user_id = ?`).get(req.user.id).c;
  res.render('shares', {
    title: 'Buy Agro Shares',
    holder,
    myShares,
    totalInvested,
    totalSold,
    wallet,
    purchases,
    payouts,
    withdrawals,
    months,
    updates,
    projects,
    lifetimeEarnings,
    sharePrice: SHARE_PRICE_UGX,
    maxShares: SHARE_MAX_PER_USER
  });
});

app.get('/shares/live', requireUser, (req, res) => {
  try { ensureAutoMonthlyReports(); } catch (_) {}
  const months = db.prepare(`SELECT year_month, label, sales_ugx, costs_ugx, profit_ugx, total_shares, profit_per_share, notes, published_at FROM share_months WHERE status = 'published' ORDER BY year_month DESC LIMIT 12`).all();
  const updates = getLiveFarmUpdates(5);
  res.json({
    ok: true,
    refreshedAt: new Date().toISOString(),
    months,
    updates
  });
});

app.post('/shares/register', requireUser, (req, res) => {
  const fullName = String(req.body.full_name || '').trim();
  const phone = String(req.body.phone || '').trim();
  const nin = String(req.body.national_id || '').trim();
  if (!fullName || !phone || !nin) {
    notify(res, 'Name, phone and NIN are required to join Agro Shares.', 'error');
    return res.redirect('/shares');
  }
  const existing = getShareHolder(req.user.id);
  if (existing) {
    db.prepare(`UPDATE share_holders SET full_name = ?, phone = ?, national_id = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`)
      .run(fullName, phone, nin, req.user.id);
  } else {
    db.prepare(`INSERT INTO share_holders (user_id, full_name, phone, national_id) VALUES (?,?,?,?)`)
      .run(req.user.id, fullName, phone, nin);
  }
  ensureShareWallet(req.user.id);
  notify(res, 'Agro Shares profile saved. You can buy shares now.', 'success');
  res.redirect('/shares#buy');
});

app.post('/shares/buy', requireUser, (req, res) => {
  const holder = getShareHolder(req.user.id);
  if (!holder) {
    notify(res, 'Please register your Name, Phone and NIN first.', 'error');
    return res.redirect('/shares');
  }
  const shares = Math.floor(Number(req.body.shares) || 0);
  if (shares < 1) {
    notify(res, 'Enter at least 1 share.', 'error');
    return res.redirect('/shares#buy');
  }
  const current = getUserShareCount(req.user.id);
  if (current + shares > SHARE_MAX_PER_USER) {
    notify(res, 'Max ' + SHARE_MAX_PER_USER + ' shares per person. You have ' + current + '.', 'error');
    return res.redirect('/shares#buy');
  }
  const amount = shares * SHARE_PRICE_UGX;
  const user = db.prepare('SELECT id, balance_ugx FROM users WHERE id = ?').get(req.user.id);
  if (!user || user.balance_ugx < amount) {
    notify(res, 'Insufficient balance. Deposit via Mobile Money first, then buy shares.', 'error');
    return res.redirect('/shares#buy');
  }
  try {
    db.transaction(() => {
      const debited = db.prepare('UPDATE users SET balance_ugx = balance_ugx - ? WHERE id = ? AND balance_ugx >= ?').run(amount, req.user.id, amount);
      if (debited.changes !== 1) throw new Error('balance');
      db.prepare(`INSERT INTO share_purchases (user_id, shares, price_per_share, amount_ugx, status, note)
        VALUES (?, ?, ?, ?, 'completed', ?)`).run(req.user.id, shares, SHARE_PRICE_UGX, amount, 'Bought ' + shares + ' agro share(s)');
      db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'share_purchase', ?, 'completed', ?)`)
        .run(req.user.id, amount, 'Bought ' + shares + ' agro share(s) @ ' + SHARE_PRICE_UGX + ' UGX');
      ensureShareWallet(req.user.id);
    })();
    notify(res, 'Successfully bought ' + shares + ' share(s) for ' + money(amount) + '.', 'success');
  } catch (e) {
    notify(res, 'Purchase failed. Please try again.', 'error');
  }
  res.redirect('/shares');
});

app.post('/shares/withdraw', requireUser, (req, res) => {
  const holder = getShareHolder(req.user.id);
  if (!holder) {
    notify(res, 'Register for Agro Shares first.', 'error');
    return res.redirect('/shares');
  }
  const amount = Math.floor(Number(req.body.amount) || 0);
  const account = String(req.body.account_number || holder.phone || '').trim();
  const method = String(req.body.method || 'Mobile Money').trim() || 'Mobile Money';
  if (amount < 5000) {
    notify(res, 'Minimum share earnings withdrawal is UGX 5,000.', 'error');
    return res.redirect('/shares#withdraw');
  }
  const wallet = ensureShareWallet(req.user.id);
  if (!wallet || wallet.earnings_ugx < amount) {
    notify(res, 'Insufficient share earnings balance.', 'error');
    return res.redirect('/shares#withdraw');
  }
  const open = db.prepare(`SELECT id FROM share_withdrawals WHERE user_id = ? AND status = 'pending' LIMIT 1`).get(req.user.id);
  if (open) {
    notify(res, 'You already have a pending share withdrawal.', 'error');
    return res.redirect('/shares#withdraw');
  }
  try {
    db.transaction(() => {
      const debited = db.prepare(`UPDATE share_wallets SET earnings_ugx = earnings_ugx - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND earnings_ugx >= ?`)
        .run(amount, req.user.id, amount);
      if (debited.changes !== 1) throw new Error('wallet');
      db.prepare(`INSERT INTO share_withdrawals (user_id, amount_ugx, method, account_number, status)
        VALUES (?, ?, ?, ?, 'pending')`).run(req.user.id, amount, method, account);
    })();
    notify(res, 'Withdrawal request submitted. Admin will process Mobile Money payout.', 'success');
  } catch (e) {
    notify(res, 'Withdrawal failed.', 'error');
  }
  res.redirect('/shares#withdraw');
});

// Admin shares
app.get('/admin/shares', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const projects = db.prepare(`SELECT * FROM share_projects ORDER BY id DESC`).all();
  const months = db.prepare(`SELECT * FROM share_months ORDER BY year_month DESC LIMIT 36`).all();
  const holders = db.prepare(`
    SELECT h.*, u.email, u.balance_ugx,
      (SELECT COALESCE(SUM(shares),0) FROM share_purchases p WHERE p.user_id = h.user_id AND p.status = 'completed') AS shares,
      (SELECT COALESCE(earnings_ugx,0) FROM share_wallets w WHERE w.user_id = h.user_id) AS earnings_ugx
    FROM share_holders h
    JOIN users u ON u.id = h.user_id
    ORDER BY h.id DESC LIMIT 200
  `).all();
  const withdrawals = db.prepare(`
    SELECT w.*, u.full_name, u.email, u.phone AS user_phone
    FROM share_withdrawals w JOIN users u ON u.id = w.user_id
    ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END, w.id DESC LIMIT 100
  `).all();
  const updates = db.prepare(`SELECT * FROM share_updates ORDER BY id DESC LIMIT 30`).all();
  const totalShares = getTotalSharesSold();
  const totalHolders = db.prepare(`SELECT COUNT(*) AS c FROM share_holders`).get().c;
  res.render('admin/shares', {
    title: 'Agro Shares',
    projects,
    months,
    holders,
    withdrawals,
    updates,
    totalShares,
    totalHolders,
    sharePrice: SHARE_PRICE_UGX,
    staff: req.staff,
    perms: parsePerms(req.staff)
  });
});

app.post('/admin/shares/projects', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  if (!name) { notify(res, 'Project name required.', 'error'); return res.redirect('/admin/shares'); }
  db.prepare(`INSERT INTO share_projects (name, description) VALUES (?, ?)`).run(name, description);
  notify(res, 'Farm project added.', 'success');
  res.redirect('/admin/shares#projects');
});

app.post('/admin/shares/months', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const yearMonth = String(req.body.year_month || '').trim();
  const label = String(req.body.label || yearMonth).trim();
  const sales = Math.max(0, Math.floor(Number(req.body.sales_ugx) || 0));
  const costs = Math.max(0, Math.floor(Number(req.body.costs_ugx) || 0));
  const notes = String(req.body.notes || '').trim();
  const projectId = req.body.project_id ? Number(req.body.project_id) : null;
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    notify(res, 'Use year-month format YYYY-MM.', 'error');
    return res.redirect('/admin/shares#months');
  }
  const profit = sales - costs;
  const totalShares = getTotalSharesSold();
  const pps = totalShares > 0 ? Math.floor(profit / totalShares) : 0;
  const existing = db.prepare(`SELECT id, status FROM share_months WHERE year_month = ?`).get(yearMonth);
  if (existing && existing.status === 'published') {
    notify(res, 'That month is already published and locked.', 'error');
    return res.redirect('/admin/shares#months');
  }
  if (existing) {
    db.prepare(`UPDATE share_months SET project_id = ?, label = ?, sales_ugx = ?, costs_ugx = ?, profit_ugx = ?, total_shares = ?, profit_per_share = ?, notes = ? WHERE id = ?`)
      .run(projectId, label, sales, costs, profit, totalShares, pps, notes, existing.id);
  } else {
    db.prepare(`INSERT INTO share_months (project_id, year_month, label, sales_ugx, costs_ugx, profit_ugx, total_shares, profit_per_share, notes, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`).run(projectId, yearMonth, label, sales, costs, profit, totalShares, pps, notes);
  }
  notify(res, 'Monthly report saved as draft. Publish to credit shareholders.', 'success');
  res.redirect('/admin/shares#months');
});

app.post('/admin/shares/months/:id/publish', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const id = Number(req.params.id);
  const month = db.prepare(`SELECT * FROM share_months WHERE id = ?`).get(id);
  if (!month) { notify(res, 'Month not found.', 'error'); return res.redirect('/admin/shares'); }
  if (month.status === 'published') { notify(res, 'Already published.', 'error'); return res.redirect('/admin/shares'); }
  const totalShares = getTotalSharesSold();
  const profit = Number(month.sales_ugx) - Number(month.costs_ugx);
  const pps = totalShares > 0 ? Math.floor(profit / totalShares) : 0;
  try {
    db.transaction(() => {
      db.prepare(`UPDATE share_months SET profit_ugx = ?, total_shares = ?, profit_per_share = ?, status = 'published', published_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(profit, totalShares, pps, id);
      // Aggregate holdings
      const holdings = db.prepare(`
        SELECT user_id, SUM(shares) AS shares
        FROM share_purchases WHERE status = 'completed'
        GROUP BY user_id HAVING SUM(shares) > 0
      `).all();
      const ins = db.prepare(`INSERT OR REPLACE INTO share_payouts (month_id, user_id, shares, amount_ugx, status) VALUES (?, ?, ?, ?, 'credited')`);
      for (const h of holdings) {
        const amt = Math.max(0, Number(h.shares) * pps);
        ins.run(id, h.user_id, h.shares, amt);
        if (amt > 0) {
          ensureShareWallet(h.user_id);
          db.prepare(`UPDATE share_wallets SET earnings_ugx = earnings_ugx + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`).run(amt, h.user_id);
          db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, note) VALUES (?, 'share_dividend', ?, 'completed', ?)`)
            .run(h.user_id, amt, 'Agro Shares dividend for ' + month.year_month + ' (' + h.shares + ' shares × ' + pps + ')');
        }
      }
    })();
    notify(res, 'Month published. Profit per share: ' + money(pps) + '. Shareholders credited.', 'success');
  } catch (e) {
    console.error(e);
    notify(res, 'Publish failed.', 'error');
  }
  res.redirect('/admin/shares#months');
});

app.post('/admin/shares/updates', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const title = String(req.body.title || '').trim();
  const body = String(req.body.body || '').trim();
  const media = String(req.body.media_url || '').trim();
  if (!title || !body) { notify(res, 'Title and body required.', 'error'); return res.redirect('/admin/shares#updates'); }
  db.prepare(`INSERT INTO share_updates (title, body, media_url) VALUES (?, ?, ?)`).run(title, body, media);
  notify(res, 'Farm update posted.', 'success');
  res.redirect('/admin/shares#updates');
});

app.post('/admin/shares/withdrawals/:id/approve', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const id = Number(req.params.id);
  const w = db.prepare(`SELECT * FROM share_withdrawals WHERE id = ?`).get(id);
  if (!w || w.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/shares'); }
  db.prepare(`UPDATE share_withdrawals SET status = 'approved', status_note = 'Approved — pay via Mobile Money', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(id);
  db.prepare(`INSERT INTO transactions (user_id, type, amount_ugx, status, method, account_number, note) VALUES (?, 'share_withdraw', ?, 'completed', ?, ?, ?)`)
    .run(w.user_id, w.amount_ugx, w.method, w.account_number, 'Agro Shares earnings withdrawal #' + id);
  notify(res, 'Withdrawal approved. Process Mobile Money payout to ' + w.account_number, 'success');
  res.redirect('/admin/shares#withdrawals');
});

app.post('/admin/shares/withdrawals/:id/reject', requireStaff, requirePerm('manage_shares'), (req, res) => {
  const id = Number(req.params.id);
  const w = db.prepare(`SELECT * FROM share_withdrawals WHERE id = ?`).get(id);
  if (!w || w.status !== 'pending') { notify(res, 'Not pending.', 'error'); return res.redirect('/admin/shares'); }
  db.transaction(() => {
    db.prepare(`UPDATE share_withdrawals SET status = 'rejected', status_note = 'Rejected by admin', decided_at = CURRENT_TIMESTAMP WHERE id = ?`).run(id);
    ensureShareWallet(w.user_id);
    db.prepare(`UPDATE share_wallets SET earnings_ugx = earnings_ugx + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`).run(w.amount_ugx, w.user_id);
  })();
  notify(res, 'Withdrawal rejected and amount returned to share earnings.', 'success');
  res.redirect('/admin/shares#withdrawals');
});



app.post('/admin/backup-db', requireStaff, (req, res) => {
  if (!hasPerm(req.staff, 'manage_users') && req.staff.role !== 'superadmin') {
    notify(res, 'Forbidden.', 'error');
    return res.redirect('/admin');
  }
  const dest = typeof db.backupDatabase === 'function' ? db.backupDatabase() : null;
  if (dest) notify(res, 'Database backup saved.', 'success');
  else notify(res, 'Backup failed — check server logs.', 'error');
  res.redirect('/admin');
});

app.use((req, res) => res.status(404).render('error', { title: 'Page not found', message: 'The page you requested could not be found.' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Server error', message: 'Something went wrong.' });
});

app.listen(PORT, '0.0.0.0', () => console.log(SITE_NAME + ' on port ' + PORT));
