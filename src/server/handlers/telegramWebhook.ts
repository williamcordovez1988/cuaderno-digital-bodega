import { handleTelegramWebhook, TelegramWebhookRouting } from '../telegramLogic.ts';
import { applyCorsHeaders, parseRequestBody, sendJsonResponse } from './httpHelpers.ts';

function extractRoutingFromReq(req: any): TelegramWebhookRouting {
  const query = req?.query || {};
  let botId = String(query.botId || query.bot_id || '').trim();
  let orgId = String(query.orgId || query.org_id || '').trim();

  if ((!botId || !orgId) && typeof req?.url === 'string' && req.url.includes('?')) {
    try {
      const parsedUrl = new URL(req.url, 'http://localhost');
      if (!botId) {
        botId = (parsedUrl.searchParams.get('botId') || parsedUrl.searchParams.get('bot_id') || '').trim();
      }
      if (!orgId) {
        orgId = (parsedUrl.searchParams.get('orgId') || parsedUrl.searchParams.get('org_id') || '').trim();
      }
    } catch {
      // ignore malformed URL
    }
  }

  return {
    ...(botId ? { botId } : {}),
    ...(orgId ? { orgId } : {}),
  };
}

export default async function handler(req: any, res: any) {
  try {
    applyCorsHeaders(res, 'x-telegram-bot-api-secret-token');

    if (req.method === 'OPTIONS') {
      return sendJsonResponse(res, 200, { ok: true });
    }
    if (req.method !== 'POST') {
      return sendJsonResponse(res, 405, { ok: false, error: 'Method Not Allowed' });
    }

    const body = parseRequestBody(req);
    const secretHeader =
      req.headers?.['x-telegram-bot-api-secret-token'] ||
      req.headers?.['X-Telegram-Bot-Api-Secret-Token'];
    const routing = extractRoutingFromReq(req);
    const result = await handleTelegramWebhook(body, secretHeader, routing);
    return sendJsonResponse(res, result.status, result.body);
  } catch (err: any) {
    console.error('[api/webhook/telegram] unhandled error:', err);
    return sendJsonResponse(res, 500, {
      ok: false,
      error: err?.message || 'Error interno en webhook de Telegram.',
    });
  }
}
