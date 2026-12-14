import { handleTelegramWebhook } from '../telegramLogic.ts';
import { applyCorsHeaders, parseRequestBody, sendJsonResponse } from './httpHelpers.ts';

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
    const result = await handleTelegramWebhook(body, secretHeader);
    return sendJsonResponse(res, result.status, result.body);
  } catch (err: any) {
    console.error('[api/webhook/telegram] unhandled error:', err);
    return sendJsonResponse(res, 500, {
      ok: false,
      error: err?.message || 'Error interno en webhook de Telegram.',
    });
  }
}
