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

async function fetchFromTaipower() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TAIPOWER_URL, { signal: controller.signal });
    if (!r.ok) throw new Error('taipower http ' + r.status);
    const data = await r.json();
    const rows = Array.isArray(data) ? data : (data.records || data.aaData || []);
    const windTotalMw = sumWindOutput(rows);
    if (windTotalMw === null) throw new Error('no wind rows in genary feed');

    const withDatetime = rows.find((row) => row.DATETIME || row.datetime);
    return {
      wind_total_mw: Math.round(windTotalMw * 10) / 10,
      datetime: (withDatetime && (withDatetime.DATETIME || withDatetime.datetime)) || null,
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
    if (cache) {
      res.status(200).json({ ...cache.payload, stale: true });
      return;
    }
    res.status(503).json({
      error: 'unavailable',
      message: '暫時無法取得，稍後更新',
      source: SOURCE,
      disclaimer: DISCLAIMER,
    });
  }
};
