-- AGRO FRUIT FARM — Supabase (Postgres) schema
-- Run this in the Supabase SQL Editor (Project → SQL → New query)
-- Compatible with the existing SQLite tables in db.js

-- Enable useful extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ========== USERS ==========
CREATE TABLE IF NOT EXISTS users (
  id              BIGSERIAL PRIMARY KEY,
  full_name       TEXT NOT NULL,
  email           TEXT NOT NULL,
  phone           TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  referral_code   TEXT NOT NULL,
  referred_by     TEXT,
  balance_ugx     BIGINT NOT NULL DEFAULT 0 CHECK (balance_ugx >= 0),
  role            TEXT NOT NULL DEFAULT 'user',
  is_banned       INTEGER NOT NULL DEFAULT 0,
  permissions     TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_idx ON users (referral_code);

-- ========== PACKAGES ==========
CREATE TABLE IF NOT EXISTS packages (
  id                BIGSERIAL PRIMARY KEY,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  price_ugx         BIGINT NOT NULL CHECK (price_ugx >= 0),
  daily_earning_ugx BIGINT NOT NULL DEFAULT 0,
  duration_days     INTEGER NOT NULL DEFAULT 45,
  active            INTEGER NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ========== INVESTMENTS ==========
CREATE TABLE IF NOT EXISTS investments (
  id                BIGSERIAL PRIMARY KEY,
  user_id           BIGINT NOT NULL REFERENCES users(id),
  package_id        BIGINT NOT NULL REFERENCES packages(id),
  title             TEXT NOT NULL,
  amount_ugx        BIGINT NOT NULL,
  daily_earning_ugx BIGINT NOT NULL,
  duration_days     INTEGER NOT NULL,
  days_credited     INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at           TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS investments_user_id_idx ON investments (user_id);
CREATE INDEX IF NOT EXISTS investments_status_idx ON investments (status);

-- ========== TRANSACTIONS ==========
CREATE TABLE IF NOT EXISTS transactions (
  id              BIGSERIAL PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users(id),
  type            TEXT NOT NULL,
  amount_ugx      BIGINT NOT NULL CHECK (amount_ugx > 0),
  fee_ugx         BIGINT NOT NULL DEFAULT 0,
  net_ugx         BIGINT,
  method          TEXT,
  account_number  TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  reference       TEXT,
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS transactions_user_id_idx ON transactions (user_id);
CREATE INDEX IF NOT EXISTS transactions_type_status_idx ON transactions (type, status);

-- ========== MICRAN ==========
CREATE TABLE IF NOT EXISTS micran_members (
  id                BIGSERIAL PRIMARY KEY,
  user_id           BIGINT NOT NULL UNIQUE REFERENCES users(id),
  bank_name         TEXT NOT NULL DEFAULT '',
  bank_account      TEXT NOT NULL DEFAULT '',
  full_legal_name   TEXT NOT NULL DEFAULT '',
  national_id       TEXT NOT NULL DEFAULT '',
  date_of_birth     TEXT NOT NULL DEFAULT '',
  place_of_residence TEXT NOT NULL DEFAULT '',
  phone             TEXT NOT NULL DEFAULT '',
  selfie_path       TEXT NOT NULL DEFAULT '',
  id_front_path     TEXT NOT NULL DEFAULT '',
  id_back_path      TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected')),
  status_note       TEXT NOT NULL DEFAULT '',
  coins             BIGINT NOT NULL DEFAULT 0 CHECK (coins >= 0),
  reward_claimed    INTEGER NOT NULL DEFAULT 0,
  auto_verify_at    TIMESTAMPTZ,
  verified_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS micran_loans (
  id                BIGSERIAL PRIMARY KEY,
  user_id           BIGINT NOT NULL REFERENCES users(id),
  amount_ugx        BIGINT NOT NULL CHECK (amount_ugx > 0),
  national_id       TEXT NOT NULL DEFAULT '',
  date_of_birth     TEXT NOT NULL DEFAULT '',
  place_of_residence TEXT NOT NULL DEFAULT '',
  phone             TEXT NOT NULL DEFAULT '',
  id_photo_path     TEXT NOT NULL DEFAULT '',
  face_photo_path   TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','repaid')),
  status_note       TEXT NOT NULL DEFAULT '',
  auto_approve_at   TIMESTAMPTZ,
  decided_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ========== SHARES ==========
CREATE TABLE IF NOT EXISTS share_holders (
  id            BIGSERIAL PRIMARY KEY,
  user_id       BIGINT NOT NULL UNIQUE REFERENCES users(id),
  full_name     TEXT NOT NULL DEFAULT '',
  phone         TEXT NOT NULL DEFAULT '',
  national_id   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS share_projects (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS share_purchases (
  id              BIGSERIAL PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users(id),
  shares          INTEGER NOT NULL CHECK (shares > 0),
  price_per_share BIGINT NOT NULL,
  amount_ugx      BIGINT NOT NULL CHECK (amount_ugx > 0),
  status          TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending','completed','failed','cancelled')),
  note            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS share_months (
  id                BIGSERIAL PRIMARY KEY,
  project_id        BIGINT REFERENCES share_projects(id),
  year_month        TEXT NOT NULL,
  label             TEXT NOT NULL DEFAULT '',
  sales_ugx         BIGINT NOT NULL DEFAULT 0 CHECK (sales_ugx >= 0),
  costs_ugx         BIGINT NOT NULL DEFAULT 0 CHECK (costs_ugx >= 0),
  profit_ugx        BIGINT NOT NULL DEFAULT 0,
  total_shares      INTEGER NOT NULL DEFAULT 0,
  profit_per_share  BIGINT NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  notes             TEXT NOT NULL DEFAULT '',
  published_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (year_month)
);

CREATE TABLE IF NOT EXISTS share_payouts (
  id            BIGSERIAL PRIMARY KEY,
  month_id      BIGINT NOT NULL REFERENCES share_months(id),
  user_id       BIGINT NOT NULL REFERENCES users(id),
  shares        INTEGER NOT NULL DEFAULT 0,
  amount_ugx    BIGINT NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'credited' CHECK (status IN ('credited','pending')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (month_id, user_id)
);

CREATE TABLE IF NOT EXISTS share_withdrawals (
  id              BIGSERIAL PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES users(id),
  amount_ugx      BIGINT NOT NULL CHECK (amount_ugx > 0),
  method          TEXT NOT NULL DEFAULT 'Mobile Money',
  account_number  TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  status_note     TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS share_updates (
  id            BIGSERIAL PRIMARY KEY,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL DEFAULT '',
  media_url     TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS share_wallets (
  user_id       BIGINT PRIMARY KEY REFERENCES users(id),
  earnings_ugx  BIGINT NOT NULL DEFAULT 0 CHECK (earnings_ugx >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ========== STORAGE BUCKET (for MICRAN KYC photos) ==========
-- Run in SQL Editor or create via Dashboard → Storage
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'micran-kyc',
  'micran-kyc',
  false,
  5242880, -- 5 MB
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/jpg']
)
ON CONFLICT (id) DO NOTHING;

-- Basic RLS policies for the bucket (service role bypasses RLS)
-- Authenticated users can upload only to their own folder (path starts with user_id)
-- Adjust as needed once you wire auth.

-- Optional: enable RLS on tables later for tighter security when using the anon key from clients.
-- For the current Express + service-role approach, the server uses the secret key and RLS is less critical.

COMMENT ON TABLE users IS 'AGRO FRUIT FARM users — balances in UGX integers';
COMMENT ON TABLE transactions IS 'All money movements (deposit, withdrawal, earning, commission, micran_loan, etc.)';
