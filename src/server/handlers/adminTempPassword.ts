import { handleAdminResetTempPassword } from '../securityLogic.ts';
import { applyCorsHeaders, parseRequestBody, sendJsonResponse } from './httpHelpers.ts';

export default async function handler(req: any, res: any) {
  try {
    applyCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      return sendJsonResponse(res, 200, { ok: true });
    }
    if (req.method !== 'POST') {
      return sendJsonResponse(res, 405, { ok: false, error: 'Method Not Allowed' });
    }

    const body = parseRequestBody(req);
    const authHeader = req.headers?.authorization || req.headers?.Authorization;
    const result = await handleAdminResetTempPassword(body, authHeader);
    return sendJsonResponse(res, result.status, result.body);
  } catch (err: any) {
    console.error('[api/admin/temp-password] unhandled error:', err);
    return sendJsonResponse(res, 500, {
      ok: false,
      error: err?.message || 'Error interno en el servidor.',
    });
  }
}
