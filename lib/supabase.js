const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_PUBLISHABLE_KEY = (
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();
const SUPABASE_SECRET_KEY = (
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  ''
).trim();

function createBackendClient(key) {
  if (!SUPABASE_URL || !key) return null;
  return createClient(SUPABASE_URL, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

const supabaseAuth = createBackendClient(SUPABASE_PUBLISHABLE_KEY);
const supabaseAdmin = createBackendClient(SUPABASE_SECRET_KEY);

function getAuthConfigStatus() {
  return {
    configured: Boolean(supabaseAuth),
    adminConfigured: Boolean(supabaseAdmin),
    missingKeys: [
      !SUPABASE_URL ? 'SUPABASE_URL' : null,
      !SUPABASE_PUBLISHABLE_KEY ? 'SUPABASE_PUBLISHABLE_KEY' : null,
    ].filter(Boolean),
    missingAdminKeys: [
      !SUPABASE_URL ? 'SUPABASE_URL' : null,
      !SUPABASE_SECRET_KEY ? 'SUPABASE_SECRET_KEY' : null,
    ].filter(Boolean),
  };
}

module.exports = {
  supabaseAuth,
  supabaseAdmin,
  getAuthConfigStatus,
  SUPABASE_URL,
};
