const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

/**
 * Persistent data directory priority:
 * 1) DATABASE_PATH (file) or its directory
 * 2) /var/data (Render persistent disk)
 * 3) ./data (local / last resort — may be ephemeral on cloud)
 */
function resolveDataDir() {
  const configured = process.env.DATABASE_PATH;
  const candidates = [];
  if (configured) {
    const cfg = path.resolve(configured);
    candidates.push(cfg.endsWith('.sqlite') || cfg.endsWith('.db') ? path.dirname(cfg) : cfg);
  }
  candidates.push('/var/data');
  candidates.push(path.join(__dirname, 'data'));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      // Prove we can write (some mounts exist but are read-only)
      const probe = path.join(dir, '.write-test-' + process.pid);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return dir;
    } catch (err) {
      console.warn('[db] data dir not usable:', dir, '(' + (err.code || err.message) + ')');
    }
  }
  // Last resort — may fail later
  const fallback = path.join(__dirname, 'data');
  try { fs.mkdirSync(fallback, { recursive: true }); } catch (_) {}
  return fallback;
}

function resolveDbPath() {
  const dataDir = resolveDataDir();
  const configured = process.env.DATABASE_PATH;
  if (configured && (configured.endsWith('.sqlite') || configured.endsWith('.db'))) {
    const abs = path.resolve(configured);
    // Only use configured file path if its directory is writable
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.accessSync(path.dirname(abs), fs.constants.W_OK);
      return abs;
    } catch (_) {
      return path.join(dataDir, 'farming.sqlite');
    }
  }
  return path.join(dataDir, 'farming.sqlite');
}

const dataDir = resolveDataDir();
const dbPath = resolveDbPath();
const backupDir = path.join(path.dirname(dbPath), 'backups');
try { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); } catch (err) {
  console.error('[db] Cannot create database directory:', err.message);
  throw err;
}
try { fs.mkdirSync(backupDir, { recursive: true }); } catch (_) {}

// If main DB is missing but a backup exists, restore the newest backup first
function tryRestoreFromBackup() {
  if (fs.existsSync(dbPath)) return false;
  let files = [];
  try {
    files = fs.readdirSync(backupDir)
      .filter((f) => f.startsWith('farming-') && f.endsWith('.sqlite'))
      .map((f) => ({ f, t: fs.statSync(path.join(backupDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch (_) { return false; }
  if (!files.length) return false;
  const src = path.join(backupDir, files[0].f);
  try {
    fs.copyFileSync(src, dbPath);
    console.warn('[db] Restored database from backup:', src);
    return true;
  } catch (err) {
    console.error('[db] Backup restore failed:', err.message);
    return false;
  }
}
tryRestoreFromBackup();

const db = new Database(dbPath);
// Durability + concurrency settings for production traffic
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');
db.pragma('temp_store = MEMORY');
// Keep WAL from growing forever
try { db.pragma('wal_autocheckpoint = 1000'); } catch (_) {}

const isEphemeralGuess =
  dbPath.includes(path.join('AI-Farming-Job-NodeJS', 'data')) ||
  dbPath.startsWith(path.join(__dirname, 'data')) ||
  // App-relative paths under the deploy directory are wiped on every redeploy
  (dbPath.startsWith(__dirname) && !dbPath.startsWith('/var/data'));
const isPersistent =
  dbPath.startsWith('/var/data') ||
  (process.env.DATABASE_PATH &&
    path.resolve(process.env.DATABASE_PATH).startsWith('/var/data')) ||
  (!isEphemeralGuess && dataDir !== path.join(__dirname, 'data'));

if (process.env.NODE_ENV === 'production' && !isPersistent) {
  console.error('=================================================================');
  console.error('[db] CRITICAL: SQLite is on an ephemeral path:');
  console.error('     ' + dbPath);
  console.error('     On Render / Railway / Fly every redeploy WIPES this file.');
  console.error('     Users, balances, shares and KYC will appear "lost".');
  console.error('');
  console.error('     FIX (Render):');
  console.error('       1. Dashboard → your service → Disks → Add Disk');
  console.error('          Mount path: /var/data   Size: 1 GB+');
  console.error('       2. Environment → DATABASE_PATH = /var/data/farming.sqlite');
  console.error('       3. Redeploy. Check GET /health → database.persistentHint: true');
  console.error('=================================================================');
} else {
  console.log('[db] SQLite open at', dbPath);
  console.log('[db] Data directory', dataDir);
  console.log('[db] Backups directory', backupDir);
  console.log('[db] Persistent storage:', isPersistent ? 'yes' : 'no (local/dev)');
}

function backupDatabase() {
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    // Checkpoint WAL so the .sqlite file is complete
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, 'farming-' + stamp + '.sqlite');
    // better-sqlite3 backup API if available
    if (typeof db.backup === 'function') {
      db.backup(dest);
    } else {
      fs.copyFileSync(dbPath, dest);
    }
    // Keep last 14 backups only
    const files = fs.readdirSync(backupDir)
      .filter((f) => f.startsWith('farming-') && f.endsWith('.sqlite'))
      .map((f) => ({ f, t: fs.statSync(path.join(backupDir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    files.slice(14).forEach((x) => {
      try { fs.unlinkSync(path.join(backupDir, x.f)); } catch (_) {}
    });
    console.log('[db] Backup written', dest);
    return dest;
  } catch (err) {
    console.error('[db] Backup failed:', err.message);
    return null;
  }
}

// Backup shortly after boot, then every 6 hours
setTimeout(() => { try { backupDatabase(); } catch (_) {} }, 15 * 1000);
setInterval(() => { try { backupDatabase(); } catch (_) {} }, 6 * 60 * 60 * 1000);

db.backupDatabase = backupDatabase;
db.dbPath = dbPath;
db.backupDir = backupDir;

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  referral_code TEXT NOT NULL UNIQUE,
  referred_by TEXT,
  balance_ugx INTEGER NOT NULL DEFAULT 0 CHECK(balance_ugx >= 0),
  role TEXT NOT NULL DEFAULT 'user',
  is_banned INTEGER NOT NULL DEFAULT 0,
  permissions TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS packages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_ugx INTEGER NOT NULL CHECK(price_ugx >= 0),
  daily_earning_ugx INTEGER NOT NULL DEFAULT 0,
  duration_days INTEGER NOT NULL DEFAULT 45,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS investments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  package_id INTEGER NOT NULL REFERENCES packages(id),
  title TEXT NOT NULL,
  amount_ugx INTEGER NOT NULL,
  daily_earning_ugx INTEGER NOT NULL,
  duration_days INTEGER NOT NULL,
  days_credited INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed')),
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ends_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  amount_ugx INTEGER NOT NULL CHECK(amount_ugx > 0),
  fee_ugx INTEGER NOT NULL DEFAULT 0,
  net_ugx INTEGER,
  method TEXT,
  account_number TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reference TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS micran_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  bank_name TEXT NOT NULL DEFAULT '',
  bank_account TEXT NOT NULL DEFAULT '',
  full_legal_name TEXT NOT NULL DEFAULT '',
  national_id TEXT NOT NULL DEFAULT '',
  date_of_birth TEXT NOT NULL DEFAULT '',
  place_of_residence TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  selfie_path TEXT NOT NULL DEFAULT '',
  id_front_path TEXT NOT NULL DEFAULT '',
  id_back_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','rejected')),
  status_note TEXT NOT NULL DEFAULT '',
  coins INTEGER NOT NULL DEFAULT 0 CHECK(coins >= 0),
  reward_claimed INTEGER NOT NULL DEFAULT 0,
  auto_verify_at TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS micran_loans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_ugx INTEGER NOT NULL CHECK(amount_ugx > 0),
  national_id TEXT NOT NULL DEFAULT '',
  date_of_birth TEXT NOT NULL DEFAULT '',
  place_of_residence TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  id_photo_path TEXT NOT NULL DEFAULT '',
  face_photo_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','repaid')),
  status_note TEXT NOT NULL DEFAULT '',
  auto_approve_at TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);



db.exec(`
CREATE TABLE IF NOT EXISTS share_holders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  full_name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  national_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS share_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS share_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  shares INTEGER NOT NULL CHECK(shares > 0),
  price_per_share INTEGER NOT NULL,
  amount_ugx INTEGER NOT NULL CHECK(amount_ugx > 0),
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('pending','completed','failed','cancelled')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS share_months (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES share_projects(id),
  year_month TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  sales_ugx INTEGER NOT NULL DEFAULT 0 CHECK(sales_ugx >= 0),
  costs_ugx INTEGER NOT NULL DEFAULT 0 CHECK(costs_ugx >= 0),
  profit_ugx INTEGER NOT NULL DEFAULT 0,
  total_shares INTEGER NOT NULL DEFAULT 0,
  profit_per_share INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published')),
  notes TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(year_month)
);

CREATE TABLE IF NOT EXISTS share_payouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  month_id INTEGER NOT NULL REFERENCES share_months(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  shares INTEGER NOT NULL DEFAULT 0,
  amount_ugx INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'credited' CHECK(status IN ('credited','pending')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(month_id, user_id)
);

CREATE TABLE IF NOT EXISTS share_withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_ugx INTEGER NOT NULL CHECK(amount_ugx > 0),
  method TEXT NOT NULL DEFAULT 'Mobile Money',
  account_number TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  status_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS share_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  media_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS share_wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  earnings_ugx INTEGER NOT NULL DEFAULT 0 CHECK(earnings_ugx >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const micranCols = db.prepare('PRAGMA table_info(micran_members)').all().map((c) => c.name);
if (!micranCols.includes('id_front_path')) db.exec(`ALTER TABLE micran_members ADD COLUMN id_front_path TEXT NOT NULL DEFAULT ''`);
if (!micranCols.includes('id_back_path')) db.exec(`ALTER TABLE micran_members ADD COLUMN id_back_path TEXT NOT NULL DEFAULT ''`);

const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('role')) db.exec(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`);
if (!userCols.includes('is_banned')) db.exec(`ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0`);
if (!userCols.includes('permissions')) db.exec(`ALTER TABLE users ADD COLUMN permissions TEXT NOT NULL DEFAULT ''`);

const seedPackages = [
  { title: 'Seedling Starter', description: 'Entry fruit farming package. Earn UGX 1,500 daily for 45 days.', price_ugx: 15000, daily_earning_ugx: 1500, duration_days: 45 },
  { title: 'Green Sprout', description: 'Grow your orchard. Earn UGX 2,500 daily for 45 days.', price_ugx: 20000, daily_earning_ugx: 2500, duration_days: 45 },
  { title: 'Orchard Basic', description: 'Solid fruit investment. Earn UGX 3,000 daily for 45 days.', price_ugx: 30000, daily_earning_ugx: 3000, duration_days: 45 },
  { title: 'Harvest Plus', description: 'Higher yield package. Earn UGX 5,000 daily for 45 days.', price_ugx: 50000, daily_earning_ugx: 5000, duration_days: 45 },
  { title: 'Golden Grove', description: 'Premium grove investment. Earn UGX 10,000 daily for 45 days.', price_ugx: 100000, daily_earning_ugx: 10000, duration_days: 45 },
  { title: 'Premium Orchard', description: 'Advanced farming plan. Earn UGX 15,000 daily for 45 days.', price_ugx: 150000, daily_earning_ugx: 15000, duration_days: 45 },
  { title: 'Estate Farm', description: 'Large-scale estate package. Earn UGX 20,000 daily for 45 days.', price_ugx: 200000, daily_earning_ugx: 20000, duration_days: 45 },
  { title: 'Mega Plantation', description: 'Top-tier plantation investment. Earn UGX 50,000 daily for 45 days.', price_ugx: 500000, daily_earning_ugx: 50000, duration_days: 45 }
];
const insertPkg = db.prepare(`INSERT INTO packages (title, description, price_ugx, daily_earning_ugx, duration_days, active)
  SELECT ?, ?, ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM packages WHERE title = ?)`);
db.transaction(() => {
  for (const p of seedPackages) insertPkg.run(p.title, p.description, p.price_ugx, p.daily_earning_ugx, p.duration_days, p.title);
})();
// Keep Seedling Starter at UGX 1,500/day even on existing databases
db.prepare(`UPDATE packages SET daily_earning_ugx = 1500, description = 'Entry fruit farming package. Earn UGX 1,500 daily for 45 days.' WHERE title = 'Seedling Starter'`).run();

const ADMIN_EMAIL = 'agentisaac256@gmail.com';
const ADMIN_PASSWORD = 'Ug2530050.011253';
const existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(ADMIN_EMAIL);
if (!existing) {
  db.prepare(
    `INSERT INTO users (full_name, email, phone, password_hash, referral_code, balance_ugx, role, is_banned, permissions)
     VALUES (?, ?, ?, ?, ?, 0, 'superadmin', 0, ?)`
  ).run(
    'Super Admin',
    ADMIN_EMAIL,
    '+256000000000',
    bcrypt.hashSync(ADMIN_PASSWORD, 12),
    'SUPER' + Math.random().toString(36).slice(2, 8).toUpperCase(),
    'all'
  );
  console.log('[db] Super admin seeded:', ADMIN_EMAIL);
} else {
  db.prepare(`UPDATE users SET role = 'superadmin', is_banned = 0, permissions = 'all' WHERE email = ?`).run(ADMIN_EMAIL);
}

// Expose paths so the rest of the app (uploads, health) uses the SAME durable volume
db.dataDir = dataDir;
db.dbPath = dbPath;
db.backupDir = backupDir;
db.isPersistent = isPersistent;
db.isEphemeralGuess = isEphemeralGuess;

module.exports = db;
