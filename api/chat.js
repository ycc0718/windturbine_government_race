// Vercel serverless proxy for the "問問風機" chat widget → team's own 破風 RAG 系統
// (RAG_base,見 https://github.com/ycc0718/rag_base)。Keeps the RAG endpoint URL and API
// key server-side (never shipped to the browser bundle). Both must be set as Vercel
// project environment variables:
//   RAG_API_URL  — RAG_base 系統的對外網址,例如 "https://xxx.ngrok-free.dev"
//   RAG_API_KEY  — 為這個網站核發的專用 API key(經 /v1/api-keys 核發,不要用管理 key)
// If either is missing, responds 501 so the widget can show its "尚未設定 RAG API" state
// instead of a generic offline error — this is the documented fallback, not a bug.
//
// RAG_base 的實際查詢回應常見 5~16 秒(見其 README 實測基準),所以這裡跟前端的逾時
// 都設得比較寬(30 秒),避免正常運作中的回答被誤判成離線。
const QUERY_PATH = '/v1/query';
const QUERY_DOMAIN = 'general';
const UPSTREAM_TIMEOUT_MS = 30000;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const endpoint = process.env.RAG_API_URL;
  const apiKey = process.env.RAG_API_KEY;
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
    const upstream = await fetch(endpoint.replace(/\/+$/, '') + QUERY_PATH, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
        // 沒帶這個 header,ngrok 免費版會回一個警告頁面而不是實際的 API 回應
        'ngrok-skip-browser-warning': 'true',
      },
      body: JSON.stringify({ question: message, domain: QUERY_DOMAIN, stream: false }),
      signal: ctrl.signal,
    });
    if (!upstream.ok) throw new Error('upstream status ' + upstream.status);
    const data = await upstream.json();
    const citations = Array.isArray(data.citations) ? data.citations : [];
    res.status(200).json({
      response: data.answer || '',
      // 把 RAG_base 的 citation 物件(filename/page)轉成小工具原本認得的 {title} 格式,
      // 前端渲染邏輯完全不用動
      references: citations.map((c) => ({
        title: c.filename + (c.page ? ` 第 ${c.page} 頁` : ''),
      })),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('chat proxy failed:', err);
    res.status(502).json({ error: 'upstream_unavailable', message: 'AI 助手目前離線，請稍後再試' });
  } finally {
    clearTimeout(timer);
  }
};
