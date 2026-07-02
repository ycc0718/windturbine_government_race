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
const WRITE_LOCK_KEY = 'energy_history_write_lock_v1';
const WRITE_LOCK_TTL_MS = 30 * 1000; // just long enough for one LPUSH+LTRIM+SET round trip
const MAX_ENTRIES = 6; // fixed-size ring buffer: newest sample pushes the oldest out
const MIN_SAMPLE_INTERVAL_MS = 9 * 60 * 1000; // just under 10 min so a slot isn't missed to jitter
// Sanity cap only — not the primary windowing mechanism. Retention is now count-based
// (MAX_ENTRIES via LTRIM), so the chart reliably shows up to 6 points once traffic has
// produced that many, even if visits are spaced out and the 6 span more than an hour. This
// cutoff just hides genuinely stale data (e.g. after a long traffic gap) rather than
// implying a precise "past hour" that irregular, traffic-driven sampling can't promise.
const STALE_CUTOFF_MS = 24 * 60 * 60 * 1000;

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
// Returns a short status string (surfaced as a temporary debug field in /api/wind-total) so a
// single live check can show whether this exact call wrote a sample, was debounced, or failed —
// instead of having to poll twice, 9+ minutes apart, to infer what happened.
//
// Earlier version used a single SET ... NX PX <9 min> as both the debounce decision AND the
// concurrency lock. In production that lock was observed staying "acquired" for over two
// hours straight — every request reported 'debounced' long after the 9-minute PX should have
// expired it, freezing the chart with no further diagnosis possible (whatever caused the TTL
// to not take effect, it silently defeated both the original design and the later fix that
// only released the lock on a *thrown* write error). To make this debuggable and self-healing
// regardless of that mystery, the debounce decision is now a plain read-and-compare against a
// timestamp value we fully control (no reliance on Redis-side expiry for the business logic),
// and Redis TTL is only used for a short-lived (30s) write lock that merely stops two
// concurrent requests from double-writing — if *that* somehow ever got stuck too, it can only
// block sampling for 30 seconds, not hours.
async function maybeSampleHistory(snapshot) {
  const redis = getClient();
  if (!redis) return 'no-client';
  const now = Date.now();
  let lastSampleRaw;
  try {
    lastSampleRaw = await redis.get(LAST_SAMPLE_KEY);
  } catch (err) {
    console.error('history sample: reading last-sample timestamp failed (non-fatal):', err);
    return 'error:read:' + String((err && err.message) || err);
  }
  const lastSampleTs = typeof lastSampleRaw === 'number' ? lastSampleRaw : parseInt(lastSampleRaw, 10);
  if (Number.isFinite(lastSampleTs) && now - lastSampleTs < MIN_SAMPLE_INTERVAL_MS) {
    return 'debounced';
  }
  let acquired;
  try {
    acquired = await redis.set(WRITE_LOCK_KEY, String(now), { nx: true, px: WRITE_LOCK_TTL_MS });
  } catch (err) {
    console.error('history sample: write-lock failed (non-fatal):', err);
    return 'error:lock:' + String((err && err.message) || err);
  }
  if (!acquired) return 'debounced'; // another request is writing this exact sample right now
  try {
    await redis.lpush(HISTORY_KEY, JSON.stringify({ ts: now, ...snapshot }));
    await redis.ltrim(HISTORY_KEY, 0, MAX_ENTRIES - 1);
    await redis.set(LAST_SAMPLE_KEY, String(now));
    return 'written';
  } catch (err) {
    console.error('history sample write failed (non-fatal):', err);
    return 'error:write:' + String((err && err.message) || err);
  } finally {
    try { await redis.del(WRITE_LOCK_KEY); } catch (delErr) { console.error('history sample: write-lock release failed:', delErr); }
  }
}

// Reads the rolling history, oldest first — up to the last MAX_ENTRIES samples regardless of
// how much real time they span (see STALE_CUTOFF_MS above for the one exception).
async function readHistory() {
  const redis = getClient();
  if (!redis) return { configured: false, points: [] };
  try {
    const raw = await redis.lrange(HISTORY_KEY, 0, MAX_ENTRIES - 1);
    const cutoff = Date.now() - STALE_CUTOFF_MS;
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
