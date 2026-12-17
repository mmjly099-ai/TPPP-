import type { IncomingMessage, ServerResponse } from 'http';
import { createTopStoreApiApp } from '../server';

let cachedAppPromise: Promise<any> | null = null;

function getApiApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = createTopStoreApiApp({ skipFrontend: true });
  }
  return cachedAppPromise;
}

export default async function handler(req: IncomingMessage & { url?: string; query?: Record<string, any> }, res: ServerResponse) {
  const rawUrl = req.url || '/';
  const parsed = new URL(rawUrl, 'http://localhost');
  const tsPath = parsed.searchParams.get('__ts_path');
  if (tsPath !== null) {
    parsed.searchParams.delete('__ts_path');
    const cleanSubPath = tsPath.replace(/^\/+/, '');
    const remainingSearch = parsed.searchParams.toString();
    req.url = `/api/${cleanSubPath}${remainingSearch ? `?${remainingSearch}` : ''}`;
  } else if (!parsed.pathname.startsWith('/api/')) {
    req.url = `/api${parsed.pathname.startsWith('/') ? '' : '/'}${parsed.pathname}${parsed.search}`;
  }

  const app = await getApiApp();
  return app(req, res);
}
