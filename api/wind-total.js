// Vercel serverless function: proxies Taipower's real-time unit generation feed
// (經濟部台灣電力公司「各機組發電量即時資訊」, data.gov.tw dataset 8931) so the
// browser can read it without hitting Taipower's CORS restriction. Only wind rows
// are summed here — genary reports one merged national wind total (onshore +
// offshore, Taipower-owned + purchased); it is not broken out per wind farm.
const TAIPOWER_URL = 'https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json';
const SOURCE = '台灣電力公司';
const DISCLAIMER = '數值由台電調度即時系統取得，可能因系統維護、傳輸等因素與實際值有些許誤差，以台電正式公佈為準。';
const CACHE_TTL_MS = 10 * 60 * 1000; // 台電 genary 資料每 10 分鐘更新一次
const FETCH_TIMEOUT_MS = 8000;

let cache = null; // { payload, fetchedAt }

// Maps our farm ids to the exact UNIT_NAME (or unit_name) strings Taipower's genary feed
// uses for that project's generating unit(s). Only fill in an entry once you've confirmed
// the real field value from a live genary.json response — do NOT guess a name here, a
// mismatched entry would attribute the wrong farm's output to another farm's card, which
// is worse than showing "no data yet".
// Example once confirmed: f1: ['海洋風電'] — matched by substring, case-sensitive.
const FARM_UNIT_NAMES = {
  // f1: [],
  // tp1: [],
  // f2: [],
  // yl: [],
  // gc1: [],
  // cfxd: [],
  // zn: [],
  // 'on-tp': [],
};

function sumWindOutput(rows) {
  let total = 0;
  let matched = false;
  for (const row of rows) {
    const fuel = String(row.FUEL_TYPE ?? row.fuel_type ?? '');
    const unit = String(row.UNIT_NAME ?? row.unit_name ?? '');
    if (fuel.includes('風力') || unit.includes('風力')) {
      const p = parseFloat(row.P ?? row.p);
      if (!Number.isNaN(p)) {
        total += p;
        matched = true;
      }
    }
  }
  return matched ? total : null;
}

function perFarmOutput(rows) {
  const farms = {};
  for (const [farmId, nameFragments] of Object.entries(FARM_UNIT_NAMES)) {
    if (!nameFragments || nameFragments.length === 0) continue;
    let mw = 0;
    let matched = false;
    for (const row of rows) {
      const unit = String(row.UNIT_NAME ?? row.unit_name ?? '');
      if (nameFragments.some((frag) => unit.includes(frag))) {
        const p = parseFloat(row.P ?? row.p);
        if (!Number.isNaN(p)) {
          mw += p;
          matched = true;
        }
      }
    }
    if (matched) {
      const row = rows.find((r) => nameFragments.some((frag) => String(r.UNIT_NAME ?? r.unit_name ?? '').includes(frag)));
      farms[farmId] = { mw: Math.round(mw * 10) / 10, datetime: (row && (row.DATETIME || row.datetime)) || null };
    }
  }
  return farms;
}

async function fetchFromTaipower() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TAIPOWER_URL, {
      signal: controller.signal,
      headers: {
        // Some Taiwan gov/utility sites reject requests with no browser-like UA/Accept.
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.taipower.com.tw/',
      },
    });
    if (!r.ok) throw new Error('taipower http ' + r.status);
    const rawText = await r.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error('taipower response was not JSON (first 200 chars: ' + rawText.slice(0, 200) + ')');
    }
    const rows = Array.isArray(data) ? data : (data.records || data.aaData || []);
    const windTotalMw = sumWindOutput(rows);
    if (windTotalMw === null) {
      // Field-name assumptions (FUEL_TYPE/UNIT_NAME) didn't match anything — surface the
      // actual shape of one row so the mapping can be fixed for real instead of guessed again.
      const sampleRow = rows[0] ? JSON.stringify(rows[0]) : '(no rows at all)';
      const topLevelKeys = data && !Array.isArray(data) ? Object.keys(data).join(', ') : '(top-level was an array)';
      throw new Error(
        'no wind rows matched (' + rows.length + ' rows total). top-level keys: [' + topLevelKeys + ']. sample row: ' + sampleRow
      );
    }

    const withDatetime = rows.find((row) => row.DATETIME || row.datetime);
    return {
      wind_total_mw: Math.round(windTotalMw * 10) / 10,
      datetime: (withDatetime && (withDatetime.DATETIME || withDatetime.datetime)) || null,
      farms: perFarmOutput(rows),
      source: SOURCE,
      disclaimer: DISCLAIMER,
      updated_at: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=600, stale-while-revalidate=60');

  const now = Date.now();
  if (cache && now - cache.fetchedAt < CACHE_TTL_MS) {
    res.status(200).json(cache.payload);
    return;
  }

  try {
    const payload = await fetchFromTaipower();
    cache = { payload, fetchedAt: now };
    res.status(200).json(payload);
  } catch (err) {
    console.error('wind-total fetch failed:', err);
    if (cache) {
      res.status(200).json({ ...cache.payload, stale: true });
      return;
    }
    res.status(503).json({
      error: 'unavailable',
      message: '暫時無法取得，稍後更新',
      debug: String((err && err.message) || err), // TODO: remove once the 503 root cause is confirmed fixed
      source: SOURCE,
      disclaimer: DISCLAIMER,
    });
  }
};
