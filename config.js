/* =====================================================================
 * config.js - the ONLY file you edit to connect to Supabase.
 *
 * Find both values in: Supabase Dashboard > Project Settings > API
 *   - Project URL            -> SUPABASE_URL
 *   - anon / publishable key -> SUPABASE_ANON_KEY
 *
 * SECURITY
 *   - Use ONLY the anon / publishable key here. NEVER put the
 *     service_role key in any client file.
 *   - The anon key is safe to ship ONLY because Row Level Security (RLS)
 *     is enabled on public.items and on the item-photos Storage bucket
 *     (see supabase/setup.sql). Without RLS anyone could read your data.
 * ===================================================================== */
window.APP_CONFIG = {
  SUPABASE_URL: "https://xaodhbtnpofzsvwshqpw.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_miwwdCsqWmEdSb9xH_D7RQ_6_1pCrsA",

  // Display currency. "IDR" shows "Rp 15.000". Any ISO 4217 code works
  // (e.g. "USD", "JPY", "EUR"). Set to "" for plain numbers (no symbol).
  CURRENCY: "IDR",

  // Storage bucket name (must match supabase/setup.sql).
  PHOTO_BUCKET: "item-photos",

  // Client-side image compression.
  IMAGE_MAX_WIDTH: 800,
  IMAGE_QUALITY: 0.75
};
