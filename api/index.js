import { createApiApp } from '../lib/api-app.js';

let appPromise = null;

export default async function handler(req, res) {
  try {
    // Normalize rewritten URL if Vercel passes /api/index?__path=...
    if (req.url && req.url.startsWith('/api/index')) {
      const parsed = new URL(req.url, 'http://localhost');
      const pathParam = parsed.searchParams.get('__path');
      if (pathParam !== null) {
        parsed.searchParams.delete('__path');
        const remainingQs = parsed.searchParams.toString();
        const cleanPath = pathParam.replace(/^\/+/, '');
        req.url = `/api/${cleanPath}${remainingQs ? `?${remainingQs}` : ''}`;
      }
    }

    if (!appPromise) {
      appPromise = createApiApp().catch((err) => {
        appPromise = null;
        throw err;
      });
    }
    const app = await appPromise;
    return app(req, res);
  } catch (err) {
    console.error('[Vercel API Handler Error]:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Server failed to initialize API handler.' }));
    }
  }
}
