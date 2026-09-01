// Vercel serverless function: proxies questions to the RAG (Retrieval-Augmented Generation)
// backend that answers questions about wind/solar energy using real documents, so the browser
// never sees the backend's real address or API key (both stay server-side only, injected via
// Vercel project environment variables RAG_API_URL / RAG_API_KEY).
const RAG_API_URL = process.env.RAG_API_URL;
const RAG_API_KEY = process.env.RAG_API_KEY;
const DEFAULT_DOMAIN = 'general';

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed', message: '請用 POST' });
    return;
  }

  if (!RAG_API_URL || !RAG_API_KEY) {
    res.status(503).json({
      error: 'unavailable',
      message: '問答功能尚未設定完成',
    });
    return;
  }

  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question) {
    res.status(400).json({ error: 'bad_request', message: '請輸入問題' });
    return;
  }
  const domain = typeof req.body?.domain === 'string' && req.body.domain ? req.body.domain : DEFAULT_DOMAIN;

  let upstream;
  try {
    upstream = await fetch(RAG_API_URL.replace(/\/+$/, '') + '/v1/query', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': RAG_API_KEY,
        // 沒帶這個 header,ngrok 免費版會回一個警告頁面而不是實際的 API 回應
        'ngrok-skip-browser-warning': 'true',
      },
      body: JSON.stringify({ question, domain, stream: false }),
    });
  } catch (err) {
    console.error('rag-query proxy failed to reach upstream:', err);
    res.status(502).json({ error: 'proxy_failed', message: '問答系統暫時無法連線，請稍後再試' });
    return;
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    console.error('rag-query upstream error:', upstream.status, text);
    res.status(502).json({ error: 'upstream_error', message: '問答系統暫時無法回應，請稍後再試' });
    return;
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    console.error('rag-query upstream returned non-JSON:', text.slice(0, 300));
    res.status(502).json({ error: 'bad_upstream_response', message: '問答系統回應格式異常' });
    return;
  }

  res.status(200).json({
    answer: data.answer,
    citations: Array.isArray(data.citations) ? data.citations : [],
    route: data.route || null,
  });
};
