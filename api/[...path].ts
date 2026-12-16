process.env.TOPSTORE_SKIP_AUTOSTART = '1';

import { createTopStoreApiApp } from '../server';

let cachedApp: ReturnType<typeof createTopStoreApiApp> | null = null;

function normalizeVercelApiUrl(req: any): void {
  const rawUrl = typeof req?.url === 'string' ? req.url : '';
  if (rawUrl.startsWith('/api/[...path]') || !rawUrl.startsWith('/api/')) {
    const queryPath = req?.query?.path;
    const segments = Array.isArray(queryPath)
      ? queryPath
      : typeof queryPath === 'string' && queryPath.trim()
      ? [queryPath.trim()]
      : [];
    if (segments.length > 0) {
      const urlObj = new URL(rawUrl || '/', 'http://localhost');
      urlObj.searchParams.delete('path');
      const qs = urlObj.searchParams.toString();
      req.url = `/api/${segments.join('/')}${qs ? `?${qs}` : ''}`;
    }
  }
}

export default function handler(req: any, res: any) {
  normalizeVercelApiUrl(req);
  if (!cachedApp) {
    cachedApp = createTopStoreApiApp();
  }
  return cachedApp(req, res);
}
