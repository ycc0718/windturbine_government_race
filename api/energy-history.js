// Reads the rolling ~1-hour history sampled by api/wind-total.js (see ./_history.js for how
// sampling works without a true cron on Vercel's free tier). Powers the live solar-vs-wind
// comparison chart and each farm's "近 1 小時" trend line in its detail modal.
const { readHistory } = require('./_history');
const { SOURCE, DISCLAIMER } = require('./_taipower');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=30');

  const { configured, points, error } = await readHistory();
  res.status(200).json({
    configured,
    points, // [{ ts, wind_total_mw, solar_total_mw, farms: { id: mw } }, ...] oldest first
    error: error || null,
    source: SOURCE,
    disclaimer: DISCLAIMER,
  });
};
