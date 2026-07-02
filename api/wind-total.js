// Vercel serverless function: proxies Taipower's real-time unit generation feed
// (經濟部台灣電力公司「各機組發電量即時資訊」, data.gov.tw dataset 8931) so the
// browser can read it without hitting Taipower's CORS restriction. Shared parsing logic
// lives in ./_taipower.js; ./_history.js opportunistically samples this same fetch into a
// rolling history for the live comparison / per-farm trend charts.
const {
  SOURCE,
  DISCLAIMER,
  WIND_GROUP_TEXT,
  SOLAR_GROUP_TEXT,
  fetchUnitsFromTaipower,
  sumGroupOutput,
  perFarmOutput,
} = require('./_taipower');
const { maybeSampleHistory } = require('./_history');

const CACHE_TTL_MS = 10 * 60 * 1000; // 台電 genary 資料每 10 分鐘更新一次

let cache = null; // { payload, fetchedAt }

async function fetchFromTaipower() {
  const { units, datetime, rawRowCount } = await fetchUnitsFromTaipower();
  const windTotalMw = sumGroupOutput(units, WIND_GROUP_TEXT);
  if (windTotalMw === null) {
    const groupsFound = [...new Set(units.map((u) => u.group))].join(' | ');
    throw new Error(
      'no "' + WIND_GROUP_TEXT + '" group in genary feed (' + rawRowCount + ' raw rows, ' + units.length +
      ' unit rows parsed). groups found: [' + groupsFound + ']'
    );
  }
  const solarTotalMw = sumGroupOutput(units, SOLAR_GROUP_TEXT);
  const farms = perFarmOutput(units);

  // Best-effort: piggyback this already-fresh fetch onto the rolling history store. Awaited
  // (rather than fire-and-forget) because Vercel's Node runtime can freeze the execution
  // context as soon as the response is sent, which would silently drop an un-awaited write.
  // maybeSampleHistory swallows its own errors, so this can never fail the main response.
  await maybeSampleHistory({
    wind_total_mw: Math.round(windTotalMw * 10) / 10,
    solar_total_mw: solarTotalMw === null ? null : Math.round(solarTotalMw * 10) / 10,
    farms,
  });

  return {
    wind_total_mw: Math.round(windTotalMw * 10) / 10,
    solar_total_mw: solarTotalMw === null ? null : Math.round(solarTotalMw * 10) / 10,
    datetime,
    farms: Object.fromEntries(Object.entries(farms).map(([id, mw]) => [id, { mw, datetime }])),
    source: SOURCE,
    disclaimer: DISCLAIMER,
    updated_at: new Date().toISOString(),
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  // Temporary diagnostic mode (?debug=wind): lists every unit row currently tagged under the
  // "風力" group, straight from a live fetch. Remove once FARM_UNIT_NAMES is fully confirmed.
  if (req.query && req.query.debug === 'wind') {
    try {
      const { units, datetime, rawRowCount } = await fetchUnitsFromTaipower();
      const windUnits = units.filter((u) => u.group.includes(WIND_GROUP_TEXT));
      const groupsFound = [...new Set(units.map((u) => u.group))];
      res.status(200).json({ datetime, rawRowCount, unitRowsParsed: units.length, groupsFound, windUnits });
    } catch (err) {
      res.status(503).json({ error: String((err && err.message) || err) });
    }
    return;
  }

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
