// Dedicated endpoint for scheduled sampling (see .github/workflows/sample-history.yml), so the
// rolling history for the trend charts fills in on a real schedule instead of only when a
// visitor happens to load the page. Deliberately does NOT go through wind-total.js's in-memory
// cache or the Vercel edge Cache-Control layer (that endpoint is optimized for "show the
// current number fast", which can mean a scheduled ping lands on a cached response and never
// reaches maybeSampleHistory). This one always fetches fresh from Taipower; maybeSampleHistory
// itself still enforces the ~9-minute minimum gap, so calling this more often than scheduled
// (e.g. a manual workflow_dispatch) can't spam Redis or produce duplicate samples.
const {
  WIND_GROUP_TEXT,
  SOLAR_GROUP_TEXT,
  fetchUnitsFromTaipower,
  sumGroupOutput,
  perFarmOutput,
} = require('./_taipower');
const { maybeSampleHistory } = require('./_history');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { units, datetime, feed } = await fetchUnitsFromTaipower();
    const windTotalMw = sumGroupOutput(units, WIND_GROUP_TEXT);
    const solarTotalMw = sumGroupOutput(units, SOLAR_GROUP_TEXT);
    const farms = perFarmOutput(units);
    const status = await maybeSampleHistory({
      wind_total_mw: windTotalMw === null ? null : Math.round(windTotalMw * 10) / 10,
      solar_total_mw: solarTotalMw === null ? null : Math.round(solarTotalMw * 10) / 10,
      farms,
    });
    res.status(200).json({ ok: true, datetime, feed, status });
  } catch (err) {
    // Non-200 so the GitHub Actions run is visibly marked failed and worth a look, unlike
    // wind-total.js where a Taipower hiccup must never break the visitor-facing number.
    res.status(502).json({ ok: false, error: String((err && err.message) || err) });
  }
};
