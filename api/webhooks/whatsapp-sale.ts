import { handleWhatsAppSaleWebhook } from '../../src/server/whatsappWebhookLogic.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-webhook-secret');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  try {
    const secret = req.headers?.['x-webhook-secret'] || req.headers?.['X-Webhook-Secret'];
    const result = await handleWhatsAppSaleWebhook(req.body || {}, secret);
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    return res.status(500).json({ ok: false, error: err?.message || 'Error interno' });
  }
}
