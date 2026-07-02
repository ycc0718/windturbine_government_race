// Rolling history store for the live comparison / per-farm trend charts, backed by Upstash
// Redis (Vercel Marketplace "Upstash for Redis" integration — this is what "Vercel KV" was
// renamed to/replaced by in Dec 2024; the integration still injects KV_REST_API_URL /
// KV_REST_API_TOKEN env vars for backwards compatibility).
//
// Vercel's Hobby (free) plan restricts Cron Jobs to once per day, so a real "sample every 10
// minutes" cron isn't available without upgrading to Pro. Instead, sampling piggybacks on
// ordinary traffic: every time /api/wind-total does a *fresh* (non-cached) fetch from
// Taipower — which already only happens at most once per 10 minutes — it also offers that
// snapshot to maybeSampleHistory(), which only actually stores it if enough time has passed
// since the last stored sample. If the site gets zero traffic for a while, history simply has
// gaps; it never fabricates a point for a period nobody visited.
const { Redis } = require('@upstash/redis');

const HISTORY_KEY = 'energy_history_v1';
const LAST_SAMPLE_KEY = 'energy_history_last_ts_v1';
const MAX_ENTRIES = 12; // buffer beyond the ~6 entries (1 hour @ 10 min) the UI actually shows
const MIN_SAMPLE_INTERVAL_MS = 9 * 60 * 1000; // just under 10 min so a slot isn't missed to jitter
const WINDOW_MS = 65 * 60 * 1000; // serve up to ~65 minutes of history (a little slack over 1h)

let client = null;
let clientChecked = false;

// Vercel's Upstash-for-Redis marketplace integration sometimes prefixes its injected env vars
// with the store's own generated name instead of using the bare KV_REST_API_URL /
// KV_REST_API_TOKEN (e.g. "KV_REST_API_URL_KV_REST_API_URL"), so look for an exact match
// first and fall back to any env var name that ends with the expected suffix.
function findEnv(varName) {
  if (process.env[varName]) return process.env[varName];
  const suffix = '_' + varName;
  const key = Object.keys(process.env).find((k) => k.endsWith(suffix));
  return key ? process.env[key] : undefined;
}

function getClient() {
  if (clientChecked) return client;
  clientChecked = true;
  const url = findEnv('KV_REST_API_URL');
  const token = findEnv('KV_REST_API_TOKEN');
  client = url && token ? new Redis({ url, token }) : null;
  return client;
}

// Never throws: history is a nice-to-have. A Redis hiccup must not break the main endpoint.
//
// The "should I sample" check must be a single atomic operation, not a separate GET-then-SET —
// two concurrent requests (e.g. a page firing two near-simultaneous polls) can otherwise both
// read the same stale LAST_SAMPLE_KEY, both decide "yes, sample", and both push near-duplicate
// entries a few milliseconds apart. SET ... NX PX is atomic on Redis's side: only the first of
// any concurrent callers within the debounce window actually acquires it.
async function maybeSampleHistory(snapshot) {
  const redis = getClient();
  if (!redis) return;
  try {
    const now = Date.now();
    const acquired = await redis.set(LAST_SAMPLE_KEY, String(now), { nx: true, px: MIN_SAMPLE_INTERVAL_MS });
    if (!acquired) return; // another concurrent request already claimed this window
    await redis.lpush(HISTORY_KEY, JSON.stringify({ ts: now, ...snapshot }));
    await redis.ltrim(HISTORY_KEY, 0, MAX_ENTRIES - 1);
  } catch (err) {
    console.error('history sample failed (non-fatal):', err);
  }
}

// Reads the rolling history, oldest first, trimmed to the last ~65 minutes.
async function readHistory() {
  const redis = getClient();
  if (!redis) return { configured: false, points: [] };
  try {
    const raw = await redis.lrange(HISTORY_KEY, 0, MAX_ENTRIES - 1);
    const cutoff = Date.now() - WINDOW_MS;
    const points = raw
      .map((entry) => (typeof entry === 'string' ? JSON.parse(entry) : entry))
      .filter((p) => p && typeof p.ts === 'number' && p.ts >= cutoff)
      .sort((a, b) => a.ts - b.ts);
    return { configured: true, points };
  } catch (err) {
    console.error('history read failed:', err);
    return { configured: true, points: [], error: String((err && err.message) || err) };
  }
}

module.exports = { maybeSampleHistory, readHistory };
