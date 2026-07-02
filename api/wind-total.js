// Vercel serverless function: proxies Taipower's real-time unit generation feed
// (經濟部台灣電力公司「各機組發電量即時資訊」, data.gov.tw dataset 8931) so the
// browser can read it without hitting Taipower's CORS restriction.
//
// The feed's `aaData` is a flat array of position-indexed rows in TWO shapes:
//  - group header row:  [0] = "<A NAME='xxx'></A><b>燃料類別</b>", rest blank
//                        e.g. ["<A NAME='lng'></A><b>燃氣(LNG)</b>","","","","","","",""]
//  - unit detail row:    [0] blank, [2] = unit name, [3] = capacity (MW),
//                        [4] = current output (MW), [5] = utilization %
//                        e.g. ["","","大潭CC#1","742.7","571.7","76.976%"," ",""]
// A detail row belongs to whichever group header row most recently preceded it in the
// array — confirmed from a live sample response (2026-07) rather than guessed.
const TAIPOWER_URL = 'https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json';
const SOURCE = '台灣電力公司';
const DISCLAIMER = '數值由台電調度即時系統取得，可能因系統維護、傳輸等因素與實際值有些許誤差，以台電正式公佈為準。';
const CACHE_TTL_MS = 10 * 60 * 1000; // 台電 genary 資料每 10 分鐘更新一次
const FETCH_TIMEOUT_MS = 8000;
const WIND_GROUP_TEXT = '風力';

let cache = null; // { payload, fetchedAt }

// Maps our farm ids to the exact generating-unit name substrings Taipower's genary feed
// uses (column [2] of a detail row) for that project. Confirmed 2026-07-02 from Taipower's
// own genary table, which groups units under four labelled sub-sections — 陸域風力台電自有
// (onshore, Taipower-owned) / 陸域風力購電 (onshore, purchased) / 離岸風力台電自有
// (offshore, Taipower-owned) / 離岸風力購電 (offshore, purchased) — which is what resolved
// the on-tp/on-pri ambiguity below. Capacity cross-checks: f1/f2/yl/gc1 match our announced
// capacityMw exactly; tp1/cfxd/zn are within a few MW (Taipower's own listed capacity vs.
// the officially announced figure); on-tp/on-pri sum noticeably higher than our estimated
// capacityMw (332.9 vs 298, and 474.2 vs 360) because our figures were always rough,
// multi-farm estimates — the farm-level "裝置容量" fact shown on those two cards is left as
// the officially-sourced estimate; only the live output number comes from this mapping.
const FARM_UNIT_NAMES = {
  // 離岸風力購電 (offshore, purchased)
  f1: ['海洋竹南'], // capacityMw 128 — exact match to Formosa 1's 128 MW
  f2: ['海能風'], // capacityMw 376 — exact match to Formosa 2's 376 MW
  yl: ['允湖', '允西'], // 320 + 320 = 640 — exact match to Yunlin's 640 MW
  gc1: ['沃一風', '沃二風'], // 605.2 + 294.8 = 900 — exact match to 大彰化一階段's 900 MW
  cfxd: ['芳一風', '芳二風'], // 96 + 499.2 = 595.2 vs announced 600 MW (彰芳一/二期, CFXD)
  zn: ['中能風'], // capacityMw 294.5 vs announced 300 MW
  gc24: ['沃四風', '沃南風'], // Ørsted's remaining 大彰化 phases (西南二階/西北); still ramping up
  hl: ['龍A風', '龍B風'], // 海龍 Hai Long, still ramping up (capacityMw not yet listed)
  // 離岸風力台電自有 (offshore, Taipower-owned)
  tp1: ['離岸一期'], // capacityMw 109.2 vs announced 110 MW
  tp2: ['離岸二期'], // capacityMw not yet listed; still under construction
  // 陸域風力台電自有 (onshore, Taipower-owned)
  'on-tp': ['觀園', '台中港', '王功', '彰工', '雲麥', '四湖', '其它台電自有'],
  // 陸域風力購電 (onshore, purchased — 英華威 etc.)
  'on-pri': ['苗栗大鵬', '鹿威彰濱', '觀威觀音&桃威新屋', '中威大安', '創維風', '新源崙背', '彰品風', '其它購電風力'],
};

// Rows whose name is a subtotal/summary line for the group (e.g. "小計(註5)"), not an actual
// generating unit. Confirmed live: this row's outputMw/capacityMw exactly equal the sum of
// every real unit row above it in the same group — including it would silently double the
// group's total.
const SUBTOTAL_MARKERS = ['小計', '合計', '總計'];

function stripTags(html) {
  return String(html ?? '').replace(/<[^>]*>/g, '').trim();
}

// Walks aaData once, tagging every unit detail row with the fuel group it falls under.
function parseUnits(aaData) {
  const units = [];
  let currentGroup = '';
  for (const row of aaData) {
    if (!Array.isArray(row)) continue;
    // A row can carry the group label AND its own unit data at the same time (confirmed from
    // a live sample: ["<A NAME='lng'></A><b>燃氣(LNG)</b>","","大潭CC#1","742.7","571.7",...]
    // is one single row for 大潭CC#1, not a separate header-only row). So update the group
    // label if present, but always still try to read this same row's own unit fields below —
    // don't skip to the next row just because a header label was present.
    const headerText = stripTags(row[0]);
    if (headerText) currentGroup = headerText;
    const name = String(row[2] ?? '').trim();
    if (!name) continue;
    if (SUBTOTAL_MARKERS.some((marker) => name.includes(marker))) continue;
    const outputMw = parseFloat(row[4]);
    if (Number.isNaN(outputMw)) continue;
    units.push({ group: currentGroup, name, outputMw, capacityMw: parseFloat(row[3]) });
  }
  return units;
}

function sumWindOutput(units) {
  const windUnits = units.filter((u) => u.group.includes(WIND_GROUP_TEXT));
  if (!windUnits.length) return null;
  return windUnits.reduce((sum, u) => sum + u.outputMw, 0);
}

function perFarmOutput(units, datetime) {
  const farms = {};
  for (const [farmId, nameFragments] of Object.entries(FARM_UNIT_NAMES)) {
    if (!nameFragments || nameFragments.length === 0) continue;
    const matches = units.filter((u) => nameFragments.some((frag) => u.name.includes(frag)));
    if (matches.length) {
      const mw = matches.reduce((sum, u) => sum + u.outputMw, 0);
      farms[farmId] = { mw: Math.round(mw * 10) / 10, datetime };
    }
  }
  return farms;
}

async function fetchUnitsFromTaipower() {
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

    const aaData = Array.isArray(data) ? data : (data.aaData || data.records || []);
    const units = parseUnits(aaData);
    // Taipower's top-level datetime field is keyed by an empty string in this feed
    // (confirmed from a live sample: Object.keys(data) => ["", "aaData", "SubUnitSet"]).
    const datetime = typeof data[''] === 'string' && data[''] ? data[''] : null;
    return { units, datetime, rawRowCount: aaData.length };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromTaipower() {
  const { units, datetime, rawRowCount } = await fetchUnitsFromTaipower();
  const windTotalMw = sumWindOutput(units);
  if (windTotalMw === null) {
    const groupsFound = [...new Set(units.map((u) => u.group))].join(' | ');
    throw new Error(
      'no "' + WIND_GROUP_TEXT + '" group in genary feed (' + rawRowCount + ' raw rows, ' + units.length +
      ' unit rows parsed). groups found: [' + groupsFound + ']'
    );
  }
  return {
    wind_total_mw: Math.round(windTotalMw * 10) / 10,
    datetime,
    farms: perFarmOutput(units, datetime),
    source: SOURCE,
    disclaimer: DISCLAIMER,
    updated_at: new Date().toISOString(),
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  // Temporary diagnostic mode (?debug=wind): lists every unit row currently tagged under the
  // "風力" group, straight from a live fetch, so the FARM_UNIT_NAMES mapping above can be
  // filled in with real names instead of guessed ones. Remove this branch once that's done.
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
