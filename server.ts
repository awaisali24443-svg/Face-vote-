import express from 'express';
import path from 'path';
import fs from 'fs';
import 'dotenv/config';
import apiRouter from './server/api.ts';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error(`Invalid PORT: ${process.env.PORT}`);
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req,res,next)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https://cdn.jsdelivr.net; worker-src 'self' blob:; frame-ancestors 'none'");next();});

  app.use(express.json({ limit: '15mb' }));

  // API routes FIRST
  app.use('/api', apiRouter);

  // Malformed JSON (or any other body-parser failure) must come back as
  // JSON, not Express's default HTML error page.
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large') { res.status(413).json({error:'Request body too large'}); return; }
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      res.status(400).json({ error: 'Malformed JSON in request body' });
      return;
    }
    next(err);
  });

  // Unknown /api/* routes are a JSON 404 — never the SPA's HTML fallback,
  // which used to answer them with a 200 and an HTML page.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API endpoint' });
  });

  // Serve compiled production assets if dist directory exists
  const distPath = path.resolve(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));

  if (hasDist) {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else if (process.env.NODE_ENV === 'development') {
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (viteErr) {
      console.warn('Vite dev server not available, and dist/index.html not found:', viteErr);
      app.get('*', (_req, res) => {
        res.status(500).send('Application build missing. Please run `npm run build`.');
      });
    }
  } else {
    app.get('*', (_req,res)=>res.status(500).send('Application build missing. Please run `npm run build`.'));
  }

  const HOST = process.env.HOST || '0.0.0.0';
  const server = app.listen(PORT, HOST, () => {
    console.log(`FaceVote server running at http://${HOST}:${PORT}`);
  });
  const shutdown=()=>server.close(()=>process.exit(0));
  process.on('SIGTERM',shutdown); process.on('SIGINT',shutdown);
}

startServer().catch((err) => {
  console.error('Fatal error starting FaceVote server:', err);
  process.exit(1);
});


