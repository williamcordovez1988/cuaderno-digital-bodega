import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';
import dotenv from 'dotenv';
import { processSaleWithGemini } from './src/server/parseSaleLogic.ts';
import { processInvoiceWithGemini } from './src/server/parseInvoiceLogic.ts';
import {
  handleAdminResetTempPassword,
  handleRequestTempPassword,
  handleTwoFactorAction,
} from './src/server/securityLogic.ts';
import { handleWhatsAppSaleWebhook } from './src/server/whatsappWebhookLogic.ts';
import { handleManageStaffUser } from './src/server/staffLogic.ts';
import { handleTelegramWebhook } from './src/server/telegramLogic.ts';
import { handlePagoMovilWebhook } from './src/server/pagoMovilWebhookLogic.ts';

dotenv.config();

function readJsonBody(req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: any) => {
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: any, statusCode: number, data: unknown) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'gemini-api-endpoints',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/api/gemini/parse-sale' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const result = await processSaleWithGemini(payload);
                sendJson(res, 200, result);
              } catch (err) {
                sendJson(res, 500, { error: String(err), fallback: true });
              }
              return;
            }

            if (
              (req.url === '/api/gemini/parse-invoice' ||
                req.url === '/api/openai/parse-invoice' ||
                req.url === '/api/parse-invoice') &&
              req.method === 'POST'
            ) {
              try {
                const payload = await readJsonBody(req);
                const result = await processInvoiceWithGemini(payload);
                sendJson(res, 200, result);
              } catch (err) {
                sendJson(res, 500, { error: String(err), fallback: true });
              }
              return;
            }

            if (req.url === '/api/admin/temp-password' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const authHeader = (req.headers['authorization'] || req.headers['Authorization']) as string | undefined;
                const result = await handleAdminResetTempPassword(payload, authHeader);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url === '/api/auth/request-temp-password' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const result = await handleRequestTempPassword(payload);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url === '/api/auth/2fa' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const authHeader = (req.headers['authorization'] || req.headers['Authorization']) as string | undefined;
                const result = await handleTwoFactorAction(payload, authHeader);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url === '/api/webhooks/whatsapp-sale' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const secret = (req.headers['x-webhook-secret'] || req.headers['X-Webhook-Secret']) as string | undefined;
                const result = await handleWhatsAppSaleWebhook(payload, secret);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url === '/api/org/staff' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const authHeader = (req.headers['authorization'] || req.headers['Authorization']) as string | undefined;
                const result = await handleManageStaffUser(payload, authHeader);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url?.split('?')[0] === '/api/webhook/telegram' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const secret = (req.headers['x-telegram-bot-api-secret-token'] || req.headers['X-Telegram-Bot-Api-Secret-Token']) as string | undefined;
                const parsedUrl = new URL(req.url, 'http://localhost');
                const routing = {
                  botId: parsedUrl.searchParams.get('botId') || parsedUrl.searchParams.get('bot_id') || undefined,
                  orgId: parsedUrl.searchParams.get('orgId') || parsedUrl.searchParams.get('org_id') || undefined,
                };
                const result = await handleTelegramWebhook(payload, secret, routing);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            if (req.url === '/api/pago-movil-webhook' && req.method === 'POST') {
              try {
                const payload = await readJsonBody(req);
                const secret = (req.headers['x-webhook-secret'] || req.headers['X-Webhook-Secret']) as string | undefined;
                const result = await handlePagoMovilWebhook(payload, secret);
                sendJson(res, result.status, result.body);
              } catch (err) {
                sendJson(res, 500, { ok: false, error: String(err) });
              }
              return;
            }

            next();
          });
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve('.'),
      },
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
