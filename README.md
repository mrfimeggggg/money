# OWin Fruit Farm — Node.js conversion

This is a cleaned Node.js/Express conversion foundation for the supplied Laravel website. It keeps the OWin Fruit Farm identity and selected visual assets, uses UGX throughout the new interface, and removes the PHP/Laravel runtime, Composer vendor tree, APKs, payment-proof uploads, cache files, and unrelated development assets.

## Stack
- Node.js 22.x or newer (required by the current Supabase JavaScript client)
- Express + EJS
- SQLite via `better-sqlite3`
- Password hashing with `bcryptjs`
- Signed, HTTP-only authentication cookies
- Helmet security headers and rate-limited login/registration endpoints

## Run locally
1. Install Node.js 22.x or newer.
2. Copy `.env.example` to `.env`.
3. Set `SESSION_SECRET` to a long random value (at least 32 characters in production).
4. Run `npm install`.
5. Run `npm start`.
6. Open `http://localhost:10000`.

## Render
This project includes `render.yaml`. Create a new Render Web Service from the ZIP (or connect a repo) and deploy as a **Web Service**.

Important for Render:
- The blueprint pins **Node 20**, sets a strong `SESSION_SECRET`, and attaches a **persistent disk** at `/var/data` so the SQLite file survives redeploys.
- Do **not** commit `node_modules` (native binaries are platform-specific). Render runs `npm install` during build so `better-sqlite3` compiles for Linux.
- Health check path: `/health`
- After first deploy, add plans with a one-off shell or the `add:plan` script once the disk is mounted.

For other hosts, set `DATABASE_PATH` to a persistent writable directory and configure `PORT` and `SESSION_SECRET`.

## CRITICAL: Do not lose user data on updates

User accounts, balances, MICRAN KYC, shares, transactions, and uploaded ID photos all live on the **data volume**.

On cloud hosts (Render, Railway, Fly, etc.) the app code directory is **ephemeral**:
every redeploy replaces it. If SQLite or uploads sit inside the app folder, users appear to have "lost" their accounts after you push an update.

**Required production setup (Render)**
1. Service → **Disks** → Add Disk
   - Name: anything (e.g. `ai-farming-data`)
   - **Mount path: `/var/data`**
   - Size: 1 GB or more
2. Environment → set
   - `DATABASE_PATH=/var/data/farming.sqlite`
   - Keep `SESSION_SECRET` stable (do not regenerate it on every deploy)
3. Deploy / Manual Deploy.
4. Open `https://YOUR-SERVICE.onrender.com/health` and confirm:
   - `"persistentHint": true` (or `"persistent": true`)
   - `"users"` count stays the same after the next update

`render.yaml` in this project already defines the disk and env vars. Prefer Blueprint deploy or ensure the live service has the same disk + env.

**What this build does automatically**
- SQLite file + automatic backups every 6 hours under `<data-dir>/backups/`
- Restores the newest backup if the main DB file is missing on startup
- KYC / MICRAN photos stored under `<data-dir>/uploads/micran/` (not under `public/`)
- One-time migration of any old files still left in `public/uploads`
- Strong startup warning + `/health` warning when storage is ephemeral
- WAL mode, busy timeout, long-lived login cookies (180 days)

**Do not**
- Create a brand-new Render service for each update (that creates a new empty disk). Update the existing service instead.
- Change `DATABASE_PATH` to a path outside `/var/data`.
- Delete the disk or the service without exporting a backup first.




## Supabase (user data security & durability)

This build is prepared for Supabase:

1. **Schema** — run `supabase/schema.sql` in the Supabase SQL Editor (creates all tables + a private `micran-kyc` storage bucket).
2. **Env vars** — set in `.env` / Render:
   - `SUPABASE_URL`
   - `SUPABASE_PUBLISHABLE_KEY`
   - `SUPABASE_SECRET_KEY` (server only — never expose to the browser)
   - Optional: `DATABASE_URL` (Postgres connection string) when you switch the app fully to Postgres
3. **Client** — `supabase.js` exposes admin/anon clients and Storage helpers for KYC photos.
4. **Health** — `GET /health` reports `supabase.configured` and `database.databaseUrlConfigured`.

### Recommended production path
- Keep the current Express + bcrypt cookie auth for now (no login flow change).
- Run the schema in Supabase.
- Point `DATABASE_URL` at the Supabase Postgres URI (use the **Transaction pooler** connection string on Render).
- Move KYC image uploads to the `micran-kyc` Storage bucket via `supabase.uploadFile`.
- Later: optionally migrate login to Supabase Auth using the JWKS URL.

**Never commit real keys.** Use environment variables only. Rotate the secret key if it was shared in chat or committed by mistake.

SQLite remains the default when `DATABASE_URL` is empty so local development and the existing Render disk setup keep working.

## Currency
All amounts in the converted UI and database are integer UGX values. The formatter uses `en-UG` and `UGX`; no GHS, INR, BDT, or other legacy currency symbols are used in the new application.

## Important migration limits
The source ZIP contains a Laravel/PHP application, not a portable database export. It does not include a clean SQL dump of the live users, package catalogue, balances, or transactions. Therefore this conversion does **not** pretend to import existing customer accounts or balances. The SQLite database is created on first start. Existing package values must be reviewed and entered into the new database by the site owner before publishing plans.

The supplied archive has roughly 200 Laravel routes and many PHP controllers/Blade templates. This Node.js build implements a safe starter set: registration, login/logout, dashboard, profile, referral link, plan listing, health check, and a deposit-request placeholder. It does not yet port every Laravel feature (admin panel, OTP/email flows, spins, rewards, team commissions, automated income, or payment gateway callbacks).

Real-money withdrawals are deliberately disabled. Deposits are only recorded as pending and do not credit balances. Connect and verify a legitimate payment provider and add an auditable admin approval workflow before enabling money movement. Do not advertise guaranteed investment returns.

## Database
Tables are created automatically in `db.js`. `users.balance_ugx` starts at zero. `packages` starts empty because the original archive did not contain a portable production database. Add only verified plan details and prices in UGX. Example: `npm run add:plan -- "Seedling Starter" 50000 "Verified package description"`.

## Before production
- Set a strong unique `SESSION_SECRET`.
- Use HTTPS.
- Back up the persistent SQLite database.
- Add CSRF protection and an admin role/management UI before enabling state-changing financial operations.
- Configure email verification/password recovery and monitoring.
- Review local legal/compliance requirements for any financial product.
