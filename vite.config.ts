import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import netlify from '@netlify/vite-plugin';

function createApiMiddleware() {
  let handlerPromise: Promise<(req: Request) => Promise<Response>> | null = null;
  const getHandler = () => {
    if (!handlerPromise) {
      handlerPromise = import('./netlify/lib/router').then((m) => m.handleApiRequest);
    }
    return handlerPromise;
  };

  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const urlPath = req.url ?? '/';
    if (!urlPath.startsWith('/api/')) {
      next();
      return;
    }

    try {
      const handleApiRequest = await getHandler();
      const host = req.headers.host ?? '127.0.0.1';
      const fullUrl = `http://${host}${urlPath}`;
      const method = req.method ?? 'GET';
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (typeof v === 'string') headers.set(k, v);
      }

      let body: Uint8Array | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        if (chunks.length > 0) body = Buffer.concat(chunks);
      }

      const webReq = new Request(fullUrl, {
        method,
        headers,
        body: body ? Buffer.from(body) : undefined,
      });
      const webRes = await handleApiRequest(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => res.setHeader(key, value));
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Local API middleware error',
        })
      );
    }
  };
}

function localApiPlugin(): Plugin {
  const middleware = createApiMiddleware();
  return {
    name: 'stealthmirror-local-api',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    localApiPlugin(),
    ...(process.env.NETLIFY === 'true' ? [netlify()] : []),
  ],
});
