// Shared parser for Taipower's real-time unit generation feed (genary.json), used by both
// api/wind-total.js (live read) and api/_history.js (periodic sampling for trend charts).
//
// The feed's `aaData` is a flat array of position-indexed rows. A row can carry a fuel-group
// label AND its own unit data at the same time (confirmed from a live sample: a single row
// ["<A NAME='lng'></A><b>燃氣(LNG)</b>","","大潭CC#1","742.7","571.7","76.976%"," ",""] is one
// row for 大潭CC#1, not a separate header-only row followed by a detail row). Column [2] is
// the unit name, [3] capacity (MW), [4] current output (MW). Group subtotal rows (e.g.
// "小計(註5)") repeat the sum of every row above them and must be excluded, not summed again.
//
// Fallback feed (added 2026-12-03): starting 2026-11-27 (between ~10:30 and ~19:00 Taiwan time)
// www.taipower.com.tw began answering our Vercel function with HTTP 403 on every request, while
// the exact same URL kept working from a Taiwan residential IP with an unchanged format — i.e.
// Taipower started blocking overseas / cloud-datacenter IPs, not a code or format change. Our
// code hadn't changed since 2026-09-13. Two mitigations: vercel.json pins the functions to an
// Asian region, and we also try Taipower's official open-data download for the same dataset
// (data.gov.tw dataset 8931 → service.taipower.com.tw/.../d006001/001.json). That file carries
// the same units, same 10-minute timestamp, as an array of objects keyed by the dataset's
// documented field names (機組類型 / 機組名稱 / 裝置容量(MW) / 淨發電量(MW)) and includes the
// same "小計" rows. Both are fetched in parallel; genary wins when it answers, otherwise the
// open-data file is used. If both fail, callers still get an error → the site shows 「未取得」.
const GENARY_URL = 'https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/genary.json';
const OPENDATA_URL = 'https://service.taipower.com.tw/data/opendata/apply/file/d006001/001.json';
const FETCH_TIMEOUT_MS = 8000;

const SOURCE = '台灣電力公司';
const DISCLAIMER = '數值由台電調度即時系統取得，可能因系統維護、傳輸等因素與實際值有些許誤差，以台電正式公佈為準。';
const WIND_GROUP_TEXT = '風力';
const SOLAR_GROUP_TEXT = '太陽能';
const SUBTOTAL_MARKERS = ['小計', '合計', '總計'];

// Maps our farm ids to the exact generating-unit name substrings Taipower's genary feed uses
// (column [2] of a detail row) for that project. Confirmed 2026-07-02, and re-confirmed
// 2026-07 from a fresh live genary sample covering every onshore + offshore row, which groups
// units under four labelled sub-sections — 陸域風力台電自有 (onshore, Taipower-owned) /
// 陸域風力購電 (onshore, purchased) / 離岸風力台電自有 (offshore, Taipower-owned) /
// 離岸風力購電 (offshore, purchased).
//
// 觀威觀音 and 桃威新屋 are two separate static projects that Taipower reports as a single
// combined row ("觀威觀音&桃威新屋") — both ids' fragments match that same row, so both farm
// cards end up showing the same live output number (see the onshore FARMS entries in
// index.html for the user-facing note explaining that).
//
// Deliberately NOT mapped to a farm id: the "其它台電自有" / "其它購電風力" catch-all rows
// (small/unnamed onshore units Taipower itself doesn't break out individually) — their output
// still counts toward the national wind_total_mw total via WIND_GROUP_TEXT, just not toward
// any single farm card, since they don't correspond to one real location.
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
  // 陸域風力台電自有 (onshore, Taipower-owned)
  'on-guanyuan': ['觀園'],
  'on-taichungport': ['台中港'],
  'on-wanggong': ['王功'],
  'on-zhanggong': ['彰工'],
  'on-yunmai': ['雲麥'],
  'on-sihu': ['四湖'],
  // 陸域風力購電 (onshore, purchased)
  'on-miaoli-dapeng': ['苗栗大鵬'],
  'on-luwei-changbin': ['鹿威彰濱'],
  'on-guanyin': ['觀威觀音'],
  'on-taowei-xinwu': ['桃威新屋'],
  'on-zhongwei-daan': ['中威大安'],
  'on-chuangwei': ['創維風'],
  'on-xinyuan-lunbei': ['新源崙背'],
  'on-zhangpin': ['彰品風'],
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

// Same idea for the open-data file, whose rows are objects keyed by the dataset's documented
// field names instead of positions (confirmed from a live sample 2026-12-03:
// {"機組類型":"風力","機組名稱":"觀園","裝置容量(MW)":"30.0","淨發電量(MW)":"17.6",...}).
// Every row carries its own group, and subtotal rows look like
// {"機組類型":"風力","機組名稱":"小計(註5)","淨發電量(MW)":"3290.3(11.715%)"}.
function parseOpenDataUnits(rows) {
  const units = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const name = String(row['機組名稱'] ?? '').trim();
    if (!name) continue;
    if (SUBTOTAL_MARKERS.some((marker) => name.includes(marker))) continue;
    const outputMw = parseFloat(row['淨發電量(MW)']);
    if (Number.isNaN(outputMw)) continue;
    units.push({
      group: stripTags(row['機組類型']),
      name,
      outputMw,
      capacityMw: parseFloat(row['裝置容量(MW)']),
    });
  }
  return units;
}

async function fetchJson(url, label) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      headers: {
        // Some Taiwan gov/utility sites reject requests with no browser-like UA/Accept.
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.taipower.com.tw/',
      },
    });
    if (!r.ok) throw new Error(label + ' http ' + r.status);
    const rawText = (await r.text()).replace(/^﻿/, '');
    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(label + ' response was not JSON (first 200 chars: ' + rawText.slice(0, 200) + ')');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(label + ' timed out after ' + FETCH_TIMEOUT_MS + 'ms');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// A feed that answers 200 but no longer contains any wind rows (e.g. a silent format change)
// is treated as a failure, so the other feed gets a chance instead of the site showing zero.
function requireWindRows(units, label, rawRowCount) {
  if (!units.some((u) => u.group.includes(WIND_GROUP_TEXT))) {
    const groupsFound = [...new Set(units.map((u) => u.group))].join(' | ');
    throw new Error(
      label + ': no "' + WIND_GROUP_TEXT + '" rows (' + rawRowCount + ' raw rows, ' + units.length +
      ' unit rows parsed). groups found: [' + groupsFound + ']'
    );
  }
}

async function fetchGenary() {
  const data = await fetchJson(GENARY_URL, 'genary');
  const aaData = Array.isArray(data) ? data : (data.aaData || data.records || []);
  const units = parseUnits(aaData);
  requireWindRows(units, 'genary', aaData.length);
  // Taipower's top-level datetime field is keyed by an empty string in this feed
  // (confirmed from a live sample: Object.keys(data) => ["", "aaData", "SubUnitSet"]).
  const datetime = typeof data[''] === 'string' && data[''] ? data[''] : null;
  return { units, datetime, rawRowCount: aaData.length, feed: 'genary' };
}

async function fetchOpenData() {
  const data = await fetchJson(OPENDATA_URL, 'opendata');
  const rows = Array.isArray(data) ? data : (data.aaData || []);
  const units = parseOpenDataUnits(rows);
  requireWindRows(units, 'opendata', rows.length);
  // "2026-12-03T22:40:00" → "2026-12-03 22:40", the same shape genary's timestamp has, since
  // the frontend prints this string as-is next to every live number.
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(data.DateTime ?? ''));
  const datetime = m ? m[1] + ' ' + m[2] : null;
  return { units, datetime, rawRowCount: rows.length, feed: 'opendata' };
}

async function fetchUnitsFromTaipower() {
  // Start both at once so the fallback adds no latency on top of a slow/failed primary.
  const genary = fetchGenary();
  const openData = fetchOpenData();
  openData.catch(() => {}); // avoid an unhandled rejection when genary succeeds
  try {
    return await genary;
  } catch (genaryErr) {
    try {
      return await openData;
    } catch (openDataErr) {
      throw new Error(
        'all Taipower feeds failed — ' + String(genaryErr.message || genaryErr) +
        ' | ' + String(openDataErr.message || openDataErr)
      );
    }
  }
}

module.exports = {
  SOURCE,
  DISCLAIMER,
  WIND_GROUP_TEXT,
  SOLAR_GROUP_TEXT,
  FARM_UNIT_NAMES,
  fetchUnitsFromTaipower,
  sumGroupOutput,
  perFarmOutput,
};
