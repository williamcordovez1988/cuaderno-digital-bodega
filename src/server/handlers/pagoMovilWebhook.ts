import { handlePagoMovilWebhook } from '../pagoMovilWebhookLogic.ts';
import { applyCorsHeaders, parseRequestBody, sendJsonResponse } from './httpHelpers.ts';

export default async function handler(req: any, res: any) {
  try {
    applyCorsHeaders(res, 'x-webhook-secret');

    if (req.method === 'OPTIONS') {
      return sendJsonResponse(res, 200, { ok: true });
    }
    if (req.method !== 'POST') {
      return sendJsonResponse(res, 405, { ok: false, error: 'Method Not Allowed' });
    }

    const body = parseRequestBody(req);
    const secretHeader =
      req.headers?.['x-webhook-secret'] || req.headers?.['X-Webhook-Secret'];
    const result = await handlePagoMovilWebhook(body, secretHeader);
    return sendJsonResponse(res, result.status, result.body);
  } catch (err: any) {
    console.error('[api/pago-movil-webhook] unhandled error:', err);
    return sendJsonResponse(res, 500, {
      ok: false,
      error: err?.message || 'Error interno en webhook de Pago Móvil.',
    });
  }
}
