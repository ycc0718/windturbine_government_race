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
  ONSHORE_TAIPOWER_GROUP_TEXT,
  ONSHORE_PRIVATE_GROUP_TEXT,
  fetchUnitsFromTaipower,
  sumGroupOutput,
  sumGroupCapacity,
  perFarmOutput,
  onshoreGroupOutput,
} = require('./_taipower');
const { maybeSampleHistory } = require('./_history');

const CACHE_TTL_MS = 10 * 60 * 1000; // 台電 genary 資料每 10 分鐘更新一次

// Rough reference capacities for the two onshore farm cards, only used for the sanity check
// below — keep in sync with the "on-tp"/"on-pri" `cap` values in index.html's FARMS array
// (themselves already labelled as rough, multi-site estimates there, not an official split).
const ONSHORE_REFERENCE_CAPACITY_MW = { 'on-tp': 298, 'on-pri': 360 };

let cache = null; // { payload, fetchedAt }

// If the genary group text we match against ever stops corresponding to "all of onshore wind"
// (e.g. Taipower relabels/restructures the group), the summed group capacity would drift far
// from the rough estimate in index.html — log it so a silent group-name mismatch doesn't go
// unnoticed the way the old per-unit onshore name matching did.
function sanityCheckOnshoreCapacity(units) {
  for (const [id, groupText] of [['on-tp', ONSHORE_TAIPOWER_GROUP_TEXT], ['on-pri', ONSHORE_PRIVATE_GROUP_TEXT]]) {
    const capMw = sumGroupCapacity(units, groupText);
    const ref = ONSHORE_REFERENCE_CAPACITY_MW[id];
    if (capMw === null || !ref) continue;
    if (Math.abs(capMw - ref) / ref > 0.4) {
      console.warn(
        'onshore capacity sanity check: "' + groupText + '" (' + id + ') genary capacity ' + capMw +
        'MW differs from the ~' + ref + 'MW estimate by >40% — possible group-name mismatch, re-verify FARM_UNIT_NAMES/group text'
      );
    }
  }
}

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
  sanityCheckOnshoreCapacity(units);
  const farms = perFarmOutput(units);
  const onshore = onshoreGroupOutput(units);
  if (onshore['on-tp'] !== null) farms['on-tp'] = onshore['on-tp'];
  if (onshore['on-pri'] !== null) farms['on-pri'] = onshore['on-pri'];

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
      source: SOURCE,
      disclaimer: DISCLAIMER,
    });
  }
};
