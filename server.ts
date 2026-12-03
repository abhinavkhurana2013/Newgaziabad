import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { createApiApp, runAutoShiftISTIfNeeded } from './lib/api-app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = await createApiApp();

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'mpa'
    });

    app.use((req, _res, next) => {
      const rawUrl = req.url || '';
      const pathOnly = rawUrl.split('?')[0];
      if (
        pathOnly &&
        pathOnly !== '/' &&
        pathOnly !== '/index.html' &&
        !pathOnly.startsWith('/api') &&
        !pathOnly.startsWith('/src') &&
        !pathOnly.startsWith('/@') &&
        !pathOnly.startsWith('/node_modules') &&
        !pathOnly.startsWith('/assets') &&
        !pathOnly.startsWith('/public') &&
        !pathOnly.includes('.')
      ) {
        const query = rawUrl.includes('?') ? rawUrl.substring(rawUrl.indexOf('?')) : '';
        const slugFile = pathOnly.replace(/^\/+/, '').replace(/\/+$/, '') + '.html';
        const targetHtmlFile = path.resolve(__dirname, slugFile);
        if (fs.existsSync(targetHtmlFile)) {
          req.url = `/${slugFile}${query}`;
        } else {
          req.url = `/chart.html${query}`;
        }
      }
      next();
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/') || req.path === '/api') {
        res.status(404).json({ error: 'API endpoint not found.' });
        return;
      }
      const pathOnly = req.path.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!pathOnly) {
        res.sendFile(path.join(distDir, 'index.html'));
        return;
      }
      const exactFile = path.join(distDir, pathOnly);
      if (fs.existsSync(exactFile) && fs.statSync(exactFile).isFile()) {
        res.sendFile(exactFile);
        return;
      }
      const htmlFile = path.join(distDir, `${pathOnly}.html`);
      if (fs.existsSync(htmlFile)) {
        res.sendFile(htmlFile);
        return;
      }
      res.sendFile(path.join(distDir, 'chart.html'));
    });
  }

  setInterval(() => {
    runAutoShiftISTIfNeeded().catch((e) => console.error('[IST AutoShift Error]:', e));
  }, 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`NEW GAZIABAD RESULTS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
