// Vercel serverless proxy for the "問問風機" chat widget → team's own Z72 RAG system.
// Keeps the RAG endpoint URL and API key server-side (never shipped to the browser bundle).
// Both must be set as Vercel project environment variables:
//   Z72_RAG_ENDPOINT  — base URL of the Z72 RAG server, e.g. "https://my-rag.fly.dev"
//   Z72_RAG_API_KEY   — bearer token issued for this site
// If either is missing, responds 501 so the widget can show its "尚未設定 RAG API" state
// instead of a generic offline error — this is the documented fallback, not a bug.
const CHAT_PATH = '/api/chat';
const UPSTREAM_TIMEOUT_MS = 8000;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const endpoint = process.env.Z72_RAG_ENDPOINT;
  const apiKey = process.env.Z72_RAG_API_KEY;
  if (!endpoint || !apiKey) {
    res.status(501).json({ error: 'not_configured', message: '尚未設定 RAG API' });
    return;
  }

  const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!message) {
    res.status(400).json({ error: 'bad_request', message: 'message is required' });
    return;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(endpoint.replace(/\/$/, '') + CHAT_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify({ message }),
      signal: ctrl.signal,
    });
    if (!upstream.ok) throw new Error('upstream status ' + upstream.status);
    const data = await upstream.json();
    res.status(200).json({
      response: data.response ?? data.answer ?? data.message ?? '',
      references: data.references || [],
      timestamp: data.timestamp || new Date().toISOString(),
    });
  } catch (err) {
    console.error('chat proxy failed:', err);
    res.status(502).json({ error: 'upstream_unavailable', message: 'AI 助手目前離線，請稍後再試' });
  } finally {
    clearTimeout(timer);
  }
};
