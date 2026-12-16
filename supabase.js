/**
 * Supabase client for AGRO FRUIT FARM
 *
 * Uses the service role key on the server only (never expose to the browser).
 * Prefer DATABASE_URL (Postgres) for heavy transactional SQL; use this client
 * for Auth helpers, Storage (KYC photos), and simple table access.
 */
'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '';

let supabaseAdmin = null;
let supabaseAnon = null;

function isConfigured() {
  return Boolean(SUPABASE_URL && (SUPABASE_SECRET_KEY || SUPABASE_PUBLISHABLE_KEY));
}

function getAdmin() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    throw new Error('Supabase admin client requires SUPABASE_URL and SUPABASE_SECRET_KEY');
  }
  if (!supabaseAdmin) {
    supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return supabaseAdmin;
}

function getAnon() {
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
    throw new Error('Supabase anon client requires SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY');
  }
  if (!supabaseAnon) {
    supabaseAnon = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return supabaseAnon;
}

/**
 * Upload a buffer/file to Supabase Storage.
 * @param {string} bucket
 * @param {string} path
 * @param {Buffer|Blob|File} body
 * @param {string} [contentType]
 */
async function uploadFile(bucket, path, body, contentType) {
  const client = getAdmin();
  const { data, error } = await client.storage.from(bucket).upload(path, body, {
    contentType: contentType || 'application/octet-stream',
    upsert: true
  });
  if (error) throw error;
  return data;
}

/**
 * Get a public or signed URL for a storage object.
 */
async function getPublicUrl(bucket, path) {
  const client = getAdmin();
  const { data } = client.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

async function createSignedUrl(bucket, path, expiresInSeconds = 3600) {
  const client = getAdmin();
  const { data, error } = await client.storage.from(bucket).createSignedUrl(path, expiresInSeconds);
  if (error) throw error;
  return data.signedUrl;
}

module.exports = {
  isConfigured,
  getAdmin,
  getAnon,
  uploadFile,
  getPublicUrl,
  createSignedUrl,
  SUPABASE_URL,
  // Expose whether secret is present (for health checks) without leaking the key
  hasSecretKey: Boolean(SUPABASE_SECRET_KEY)
};
