// Shared parser for Taipower's real-time unit generation feed (genary.json), used by both
// api/wind-total.js (live read) and api/_history.js (periodic sampling for trend charts).
//
// The feed's `aaData` is a flat array of position-indexed rows. A row can carry a fuel-group
// label AND its own unit data at the same time (confirmed from a live sample: a single row
// ["<A NAME='lng'></A><b>燃氣(LNG)</b>","","大潭CC#1","742.7","571.7","76.976%"," ",""] is one
// row for 大潭CC#1, not a separate header-only row followed by a detail row). Column [2] is
// the unit name, [3] capacity (MW), [4] current output (MW). Group subtotal rows (e.g.
// "小計(註5)") repeat the sum of every row above them and must be excluded, not summed again.
const TAIPOWER_URL = 'https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json';
const FETCH_TIMEOUT_MS = 8000;

const SOURCE = '台灣電力公司';
const DISCLAIMER = '數值由台電調度即時系統取得，可能因系統維護、傳輸等因素與實際值有些許誤差，以台電正式公佈為準。';
const WIND_GROUP_TEXT = '風力';
const SOLAR_GROUP_TEXT = '太陽能';
const ONSHORE_TAIPOWER_GROUP_TEXT = '陸域風力台電自有';
const ONSHORE_PRIVATE_GROUP_TEXT = '陸域風力購電';
const SUBTOTAL_MARKERS = ['小計', '合計', '總計'];

// Maps our OFFSHORE farm ids to the exact generating-unit name substrings Taipower's genary
// feed uses (column [2] of a detail row) for that project. Confirmed 2026-07-02 from Taipower's
// own genary table, which groups units under four labelled sub-sections — 陸域風力台電自有
// (onshore, Taipower-owned) / 陸域風力購電 (onshore, purchased) / 離岸風力台電自有
// (offshore, Taipower-owned) / 離岸風力購電 (offshore, purchased). Capacity cross-checks:
// f1/f2/yl/gc1 match our announced capacityMw exactly; tp1/cfxd/zn are within a few MW
// (Taipower's own listed capacity vs. the officially announced figure).
//
// Onshore ("on-tp"/"on-pri") used to be matched the same way, by individual unit-name
// fragments (觀園/台中港/... etc.) — but those fragments no longer match what Taipower's live
// feed actually lists per unit, so both cards permanently showed "未取得". Individual onshore
// turbine names change/get renamed far more often than the group headers do, so onshore is now
// aggregated by whole fuel-group instead (see onshoreGroupOutput below) — coarser (no
// per-project onshore breakdown) but far more robust to Taipower renaming individual units.
const FARM_UNIT_NAMES = {
  // 離岸風力購電 (offshore, purchased)
  f1: ['海洋竹南'],
  f2: ['海能風'],
  yl: ['允湖', '允西'],
  gc1: ['沃一風', '沃二風'],
  cfxd: ['芳一風', '芳二風'],
  zn: ['中能風'],
  gc24: ['沃四風', '沃南風'],
  hl: ['龍A風', '龍B風'],
  // 離岸風力台電自有 (offshore, Taipower-owned)
  tp1: ['離岸一期'],
  tp2: ['離岸二期'],
};

function stripTags(html) {
  return String(html ?? '').replace(/<[^>]*>/g, '').trim();
}

// Walks aaData once, tagging every unit detail row with the fuel group it falls under.
function parseUnits(aaData) {
  const units = [];
  let currentGroup = '';
  for (const row of aaData) {
    if (!Array.isArray(row)) continue;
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

function sumGroupOutput(units, groupText) {
  const matched = units.filter((u) => u.group.includes(groupText));
  if (!matched.length) return null;
  return matched.reduce((sum, u) => sum + u.outputMw, 0);
}

// Same grouping as sumGroupOutput, but totals each matched unit's capacityMw instead of its
// current output — used only for a sanity check (see wind-total.js) that the group we matched
// is plausibly "all of onshore wind" and not some unrelated/partial group.
function sumGroupCapacity(units, groupText) {
  const matched = units.filter((u) => u.group.includes(groupText));
  if (!matched.length) return null;
  return matched.reduce((sum, u) => sum + (Number.isFinite(u.capacityMw) ? u.capacityMw : 0), 0);
}

function perFarmOutput(units) {
  const farms = {};
  for (const [farmId, nameFragments] of Object.entries(FARM_UNIT_NAMES)) {
    if (!nameFragments || nameFragments.length === 0) continue;
    const matches = units.filter((u) => nameFragments.some((frag) => u.name.includes(frag)));
    if (matches.length) {
      farms[farmId] = Math.round(matches.reduce((sum, u) => sum + u.outputMw, 0) * 10) / 10;
    }
  }
  return farms;
}

// Onshore farm cards ("on-tp": Taipower-owned, "on-pri": purchased) are whole-fuel-group totals
// rather than per-project unit matches (see the FARM_UNIT_NAMES comment above for why). Returns
// null for a group the feed didn't include this cycle — never 0 — so callers can tell "this
// group's real output is zero right now" apart from "couldn't find this group at all".
function onshoreGroupOutput(units) {
  const onTp = sumGroupOutput(units, ONSHORE_TAIPOWER_GROUP_TEXT);
  const onPri = sumGroupOutput(units, ONSHORE_PRIVATE_GROUP_TEXT);
  return {
    'on-tp': onTp === null ? null : Math.round(onTp * 10) / 10,
    'on-pri': onPri === null ? null : Math.round(onPri * 10) / 10,
  };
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

module.exports = {
  SOURCE,
  DISCLAIMER,
  WIND_GROUP_TEXT,
  SOLAR_GROUP_TEXT,
  ONSHORE_TAIPOWER_GROUP_TEXT,
  ONSHORE_PRIVATE_GROUP_TEXT,
  FARM_UNIT_NAMES,
  fetchUnitsFromTaipower,
  sumGroupOutput,
  sumGroupCapacity,
  perFarmOutput,
  onshoreGroupOutput,
};
