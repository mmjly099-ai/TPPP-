import type { Express } from 'express';

let cachedApp: Express | null = null;

async function getApp(): Promise<Express> {
  process.env.TOPSTORE_SKIP_AUTOSTART = '1';
  if (!cachedApp) {
    let mod: any;
    try {
      mod = await import('../server');
    } catch (firstErr: any) {
      const code = String(firstErr?.code || '');
      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
        mod = await import('../server.ts');
      } else {
        throw firstErr;
      }
    }
    cachedApp = mod.createTopStoreApiApp();
  }
  return cachedApp!;
}

export function normalizeVercelApiUrl(req: any): void {
  const rawUrl = typeof req?.url === 'string' ? req.url : '/';
  const urlObj = new URL(rawUrl, 'http://localhost');

  const tsPath = urlObj.searchParams.get('__ts_path');
  if (tsPath !== null) {
    urlObj.searchParams.delete('__ts_path');
    const cleanSub = tsPath.replace(/^\/+/, '');
    const qs = urlObj.searchParams.toString();
    req.url = `/api/${cleanSub}${qs ? `?${qs}` : ''}`;
    return;
  }

  const pathname = urlObj.pathname;
  if (pathname === '/api/[...path]' || !pathname.startsWith('/api/')) {
    const queryPath = req?.query?.path;
    const segmentsFromQueryObj = Array.isArray(queryPath)
      ? queryPath
      : typeof queryPath === 'string' && queryPath.trim()
      ? queryPath.split('/').filter(Boolean)
      : [];
    const segmentsFromSearch = urlObj.searchParams.getAll('path').flatMap((v) => v.split('/').filter(Boolean));
    const segments = segmentsFromQueryObj.length > 0 ? segmentsFromQueryObj : segmentsFromSearch;

    urlObj.searchParams.delete('path');
    if (segments.length > 0) {
      const qs = urlObj.searchParams.toString();
      req.url = `/api/${segments.join('/')}${qs ? `?${qs}` : ''}`;
    }
  }
}

export default async function handler(req: any, res: any) {
  try {
    normalizeVercelApiUrl(req);
    const app = await getApp();
    return app(req, res);
  } catch (err: any) {
    const safeCode = String(err?.code || err?.name || 'INTERNAL').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 48);
    console.error('[Vercel API Handler Error]', safeCode, err?.message || err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          success: false,
          errorCode: 'VERCEL_HANDLER_ERROR',
          diagnosticCode: safeCode || 'INTERNAL',
          message: `تعذر تشغيل واجهة التحقق على الخادم (${safeCode || 'INTERNAL'}). يرجى التحقق من متغيرات البيئة وإعدادات النشر.`
        })
      );
    }
  }
}
