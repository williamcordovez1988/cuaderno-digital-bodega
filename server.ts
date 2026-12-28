import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '25mb' }));

// API Endpoint for Gemini NLP parsing
app.post('/api/gemini/parse-sale', async (req, res) => {
  try {
    const result = await processSaleWithGemini(req.body);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: String(error), fallback: true });
  }
});

// API Endpoint for OpenAI / Gemini Invoice photo/text parsing
app.post(['/api/gemini/parse-invoice', '/api/openai/parse-invoice'], async (req, res) => {
  try {
    const result = await processInvoiceWithGemini(req.body);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: String(error), fallback: true });
  }
});

// Security: Admin Provisional Password
app.post('/api/admin/temp-password', async (req, res) => {
  try {
    const result = await handleAdminResetTempPassword(req.body || {}, req.headers.authorization);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Security: Self-Service Provisional Password Request
app.post('/api/auth/request-temp-password', async (req, res) => {
  try {
    const result = await handleRequestTempPassword(req.body || {});
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Security: 2FA Setup / Verify / Disable
app.post('/api/auth/2fa', async (req, res) => {
  try {
    const result = await handleTwoFactorAction(req.body || {}, req.headers.authorization);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Webhook: WhatsApp + Make.com automated sale registration
app.post('/api/webhooks/whatsapp-sale', async (req, res) => {
  try {
    const secret = req.header('x-webhook-secret');
    const result = await handleWhatsAppSaleWebhook(req.body || {}, secret);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Staff Management: Create / Update Role / Delete Collaborators
app.post('/api/org/staff', async (req, res) => {
  try {
    const result = await handleManageStaffUser(req.body || {}, req.headers.authorization);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Webhook: Direct Telegram Bot API
app.post('/api/webhook/telegram', async (req, res) => {
  try {
    const secret = req.header('x-telegram-bot-api-secret-token');
    const routing = {
      botId: typeof req.query?.botId === 'string' ? req.query.botId : undefined,
      orgId: typeof req.query?.orgId === 'string' ? req.query.orgId : undefined,
    };
    const result = await handleTelegramWebhook(req.body || {}, secret, routing);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Webhook: Bank Pago Movil SMS / Email reconciliation
app.post('/api/pago-movil-webhook', async (req, res) => {
  try {
    const secret = req.header('x-webhook-secret');
    const result = await handlePagoMovilWebhook(req.body || {}, secret);
    res.status(result.status).json(result.body);
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
  }
});

// Serve Vite build in production
const distPath = path.resolve(__dirname, 'dist');
app.use(express.static(distPath));

app.get('*', (req, res) => {
  res.sendFile(path.resolve(distPath, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
