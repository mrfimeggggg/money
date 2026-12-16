# Supabase setup for AGRO FRUIT FARM

## 1. Create tables + storage bucket

1. Open your project: https://qzsaqmzxyprrfiqawjjb.supabase.co
2. Go to **SQL Editor** → New query
3. Paste the entire contents of `schema.sql` and run it
4. Confirm tables appear under **Table Editor**
5. Confirm bucket `micran-kyc` exists under **Storage** (private)

## 2. Environment variables

Copy `.env.example` → `.env` and set:

```bash
SUPABASE_URL=https://qzsaqmzxyprrfiqawjjb.supabase.co
SUPABASE_PUBLISHABLE_KEY=your_publishable_key
SUPABASE_SECRET_KEY=your_secret_key
```

Optional (when moving off SQLite):

```bash
DATABASE_URL=postgresql://postgres:[YOUR-DATABASE-PASSWORD]@db.qzsaqmzxyprrfiqawjjb.supabase.co:5432/postgres
```

Get the real password from **Project Settings → Database**.  
Prefer the **Transaction pooler** URI on Render (port 6543).

## 3. Install dependencies

```bash
npm install
```

## 4. Verify

```bash
npm start
curl http://localhost:10000/health
```

You should see:

```json
"supabase": { "configured": true, "hasSecretKey": true, ... }
```

## 5. Security notes

- `SUPABASE_SECRET_KEY` must only live on the server (Render env / `.env`). Never put it in frontend JS or commit it.
- If this key was pasted into chat, **rotate it** in the Supabase dashboard (API settings → generate new service role / secret).
- Row Level Security (RLS) is optional while the Express server uses the secret key. Enable RLS before any browser/client talks directly to Supabase tables.

## Current status of this codebase

| Piece | Status |
|-------|--------|
| Schema SQL | Ready (`supabase/schema.sql`) |
| Supabase JS client | Ready (`supabase.js`) |
| Storage helpers | Ready |
| Health check | Reports Supabase config |
| Full query migration SQLite → Postgres | Not yet (SQLite still default) |
| KYC uploads → Storage bucket | Helper ready; wire in upload routes next |

After schema is applied and env vars are set, the next code change is switching `db.js` / server queries to Postgres (or gradually moving tables). Ask for that step when ready.
