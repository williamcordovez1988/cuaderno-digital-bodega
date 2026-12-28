import { FieldValue, Firestore } from 'firebase-admin/firestore';
import { GoogleGenAI, Type } from '@google/genai';
import { getAdminDb, isAdminSdkConfigured } from './firebaseAdmin.ts';
import { processSaleWithGemini, ParseSaleResponse } from './parseSaleLogic.ts';
import { parseSaleTextLocally } from '../services/nlpService.ts';

export const DEFAULT_LIDA_ORG_ID = 'org-1797210805914-2776';

const processedUpdateIds = new Set<string>();

function markInMemoryProcessed(updateKey: string): void {
  processedUpdateIds.add(updateKey);
  if (processedUpdateIds.size > 1000) {
    const first = processedUpdateIds.values().next().value;
    if (first !== undefined) {
      processedUpdateIds.delete(first);
    }
  }
}

export function escapeHtml(text: string): string {
  return (text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripHtmlTags(text: string): string {
  return (text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function normalizeStr(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function singularizeToken(word: string): string {
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

export type DetectedBarcodeFormat = 'EAN_13' | 'UPC_A' | 'CODE_128' | 'OTHER';

export interface BarcodeValidationResult {
  code: string;
  format: DetectedBarcodeFormat;
  checksumValid: boolean | null;
  confidence: 'high' | 'medium' | 'low';
  needsManualReview: boolean;
  reason?: string;
}

export function normalizeBarcodeString(raw?: string | null): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  const compact = cleaned.replace(/[\s-]+/g, '');
  if (/^\d+$/.test(compact)) return compact;
  return cleaned.replace(/\s+/g, '').toUpperCase();
}

export function detectAndValidateBarcode(
  rawBarcode: string,
  rawFormat?: string | null,
  rawConfidence?: string | number | null
): BarcodeValidationResult {
  const code = normalizeBarcodeString(rawBarcode);
  const fmtUpper = String(rawFormat || '').trim().toUpperCase().replace(/-/g, '_');
  let format: DetectedBarcodeFormat =
    fmtUpper === 'EAN_13' || fmtUpper === 'EAN13'
      ? 'EAN_13'
      : fmtUpper === 'UPC_A' || fmtUpper === 'UPCA'
      ? 'UPC_A'
      : fmtUpper === 'CODE_128' || fmtUpper === 'CODE128'
      ? 'CODE_128'
      : /^\d{13}$/.test(code)
      ? 'EAN_13'
      : /^\d{12}$/.test(code)
      ? 'UPC_A'
      : /^[A-Z0-9\-_.\/]{4,}$/.test(code)
      ? 'CODE_128'
      : 'OTHER';

  let checksumValid: boolean | null = null;
  let reason: string | undefined;

  if (!code) {
    return {
      code: '',
      format: 'OTHER',
      checksumValid: false,
      confidence: 'low',
      needsManualReview: true,
      reason: 'No se detectó ningún código legible',
    };
  }

  if (format === 'EAN_13') {
    if (!/^\d{13}$/.test(code)) {
      checksumValid = false;
      reason = `Longitud EAN-13 inválida (${code.length} dígitos)`;
      if (/^\d{12}$/.test(code)) {
        format = 'UPC_A';
      }
    } else {
      const digits = code.split('').map(Number);
      const sum = digits.slice(0, 12).reduce((acc, d, idx) => acc + d * (idx % 2 === 0 ? 1 : 3), 0);
      const expectedCheck = (10 - (sum % 10)) % 10;
      checksumValid = expectedCheck === digits[12];
      if (!checksumValid) {
        reason = `Dígito verificador EAN-13 inválido (esperado ${expectedCheck}, leído ${digits[12]})`;
      }
    }
  }

  if (format === 'UPC_A') {
    if (!/^\d{12}$/.test(code)) {
      checksumValid = false;
      reason = `Longitud UPC-A inválida (${code.length} dígitos)`;
    } else {
      const digits = code.split('').map(Number);
      const sum = digits.slice(0, 11).reduce((acc, d, idx) => acc + d * (idx % 2 === 0 ? 3 : 1), 0);
      const expectedCheck = (10 - (sum % 10)) % 10;
      checksumValid = expectedCheck === digits[11];
      if (!checksumValid) {
        reason = `Dígito verificador UPC-A inválido (esperado ${expectedCheck}, leído ${digits[11]})`;
      }
    }
  }

  let confidence: 'high' | 'medium' | 'low' = 'high';
  if (typeof rawConfidence === 'number') {
    confidence = rawConfidence < 0.7 ? 'low' : rawConfidence < 0.9 ? 'medium' : 'high';
  } else if (typeof rawConfidence === 'string') {
    const cNorm = normalizeStr(rawConfidence);
    if (cNorm === 'low' || cNorm === 'baja' || cNorm === 'dudosa') confidence = 'low';
    else if (cNorm === 'medium' || cNorm === 'media') confidence = 'medium';
    else if (cNorm === 'high' || cNorm === 'alta') confidence = 'high';
  }

  const needsManualReview = checksumValid === false || confidence === 'low';
  if (!reason && confidence === 'low') {
    reason = 'Lectura con baja confianza en la foto';
  }

  return {
    code,
    format,
    checksumValid,
    confidence,
    needsManualReview,
    ...(reason ? { reason } : {}),
  };
}

export function findProductByBarcode(products: any[], rawBarcode: string): any | undefined {
  const cleanCode = normalizeBarcodeString(rawBarcode);
  if (!cleanCode || !Array.isArray(products)) return undefined;

  const exact = products.find((p) => normalizeBarcodeString(p.barcode) === cleanCode);
  if (exact) return exact;

  // Allow UPC-A (12 digits) <-> EAN-13 with leading 0 equivalence
  if (/^\d{12}$/.test(cleanCode)) {
    const eanEquiv = `0${cleanCode}`;
    const matchUpc = products.find((p) => normalizeBarcodeString(p.barcode) === eanEquiv);
    if (matchUpc) return matchUpc;
  } else if (/^0\d{12}$/.test(cleanCode)) {
    const upcEquiv = cleanCode.slice(1);
    const matchEan = products.find((p) => normalizeBarcodeString(p.barcode) === upcEquiv);
    if (matchEan) return matchEan;
  }

  return products.find((p) => normalizeBarcodeString(p.code) === cleanCode);
}

function findMatchingProduct(products: any[], rawName: string, productId?: string): any | undefined {
  if (productId) {
    const byId = products.find((p) => p.id === productId);
    if (byId) return byId;
  }

  const byBarcode = findProductByBarcode(products, rawName);
  if (byBarcode) return byBarcode;

  const normQuery = normalizeStr(rawName);
  if (!normQuery) return undefined;

  const exact = products.find((p) => normalizeStr(p.name) === normQuery || normalizeStr(p.code) === normQuery);
  if (exact) return exact;

  const qTokens = normQuery
    .split(/\s+/)
    .map(singularizeToken)
    .filter((t) => t.length >= 2);

  let bestMatch: any | undefined;
  let bestScore = 0;

  for (const prod of products) {
    const pNorm = normalizeStr(prod.name);
    if (pNorm.includes(normQuery) || normQuery.includes(pNorm)) {
      const score = Math.min(pNorm.length, normQuery.length) + 10;
      if (score > bestScore) {
        bestScore = score;
        bestMatch = prod;
      }
      continue;
    }

    const pTokens = pNorm.split(/\s+/).map(singularizeToken);
    let matches = 0;
    for (const qt of qTokens) {
      if (pTokens.some((pt) => pt === qt || pt.includes(qt) || qt.includes(pt))) {
        matches++;
      }
    }
    if (matches > 0 && matches >= Math.ceil(qTokens.length * 0.6)) {
      const score = matches * 5;
      if (score > bestScore) {
        bestScore = score;
        bestMatch = prod;
      }
    }
  }

  return bestMatch;
}

export async function sendTelegramMessage(
  chatId: number | string,
  htmlText: string,
  replyMarkup?: Record<string, unknown>,
  botTokenOverride?: string
): Promise<void> {
  const token = (botTokenOverride || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) {
    console.warn('[Telegram] TELEGRAM_BOT_TOKEN no está configurado.');
    return;
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      console.warn('[Telegram] HTML sendMessage failed, retrying plain text:', resp.status, errBody);
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: stripHtmlTags(htmlText),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
      }).catch(() => {});
    }
  } catch (err) {
    console.error('[Telegram] Error enviando mensaje:', err);
  }
}

async function answerTelegramCallbackQuery(
  callbackQueryId: string,
  text?: string,
  botTokenOverride?: string
): Promise<void> {
  const token = (botTokenOverride || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !callbackQueryId) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    }),
  }).catch(() => {});
}

async function downloadTelegramFileAsBase64(
  fileId: string,
  botTokenOverride?: string
): Promise<{ base64: string; mimeType: string } | null> {
  const token = (botTokenOverride || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !fileId) return null;

  const metaResp = await fetch(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  if (!metaResp.ok) return null;
  const metaJson = (await metaResp.json()) as { ok?: boolean; result?: { file_path?: string } };
  const filePath = metaJson?.result?.file_path;
  if (!metaJson?.ok || !filePath) return null;

  const fileResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (!fileResp.ok) return null;

  const arrBuf = await fileResp.arrayBuffer();
  const base64 = Buffer.from(arrBuf).toString('base64');
  const lower = filePath.toLowerCase();
  const mimeType = lower.endsWith('.png')
    ? 'image/png'
    : lower.endsWith('.webp')
    ? 'image/webp'
    : 'image/jpeg';

  return { base64, mimeType };
}

// ---------------------------------------------------------------------------
// INTENT CLASSIFICATION & PARSERS (STOCK QUERY / INVENTORY ADD / SALE)
// ---------------------------------------------------------------------------

export type MessageIntent =
  | 'help'
  | 'open_order'
  | 'barcode_lookup'
  | 'set_pago_movil'
  | 'resend_ticket'
  | 'delete_ticket'
  | 'cash_close'
  | 'debt_payment'
  | 'debt_summary'
  | 'debt_query'
  | 'set_customer_tier'
  | 'set_wholesale_price'
  | 'inventory_summary'
  | 'stock_query'
  | 'inventory_add'
  | 'sale';

export interface OpenOrderCommand {
  customerName: string;
  isFiado: boolean;
  isWholesale: boolean;
}

export function parseOpenOrderCommand(rawText: string): OpenOrderCommand | null {
  const trimmed = (rawText || '').trim();
  const origClean = trimmed.replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();
  const normClean = normalizeStr(origClean);
  if (!normClean) return null;

  const match = origClean.match(
    /^(?:abrir|abre|iniciar|inicia|empezar|empieza|crear|nueva)\s+(?:una?\s+)?(?:orden|cuenta|carrito|pedido)(?:\s+(?:al\s+mayor|mayorista|revendedor|detal|de\s+contado|contado|fiado))?(?:\s+(?:para|a|de)\s+(.+)|\s+(.+))?$/i
  );
  if (!match) return null;

  const rawCustomer = String(match[1] || match[2] || '').trim();
  const isWholesale = /\b(al\s+mayor|mayorista|revendedor(?:es)?)\b/i.test(normClean);
  const cleanedCustomer = rawCustomer
    .replace(/\b(al\s+mayor|mayorista|revendedor(?:es)?|contado|de\s+contado|en\s+efectivo|fiado)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const isExplicitCash = /\b(contado|efectivo|consumidor\s+final)\b/i.test(normClean);
  const customerName =
    cleanedCustomer && !/^(?:contado|efectivo|consumidor\s+final)$/i.test(normalizeStr(cleanedCustomer))
      ? cleanedCustomer
          .split(' ')
          .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
          .join(' ')
      : 'Consumidor Final';

  const isFiado = customerName !== 'Consumidor Final' && !isExplicitCash;

  return {
    customerName,
    isFiado,
    isWholesale,
  };
}

export function extractStandaloneBarcode(rawText: string): string | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;
  const norm = normalizeStr(trimmed);
  const prefixMatch = norm.match(
    /^(?:escanear|escanea|codigo(?:\s+de\s+barras)?|barra|barcode|sku)\s*[:#]?\s*([a-z0-9\-_.\/]{4,32})$/i
  );
  if (prefixMatch?.[1]) {
    return normalizeBarcodeString(prefixMatch[1]);
  }
  const compact = trimmed.replace(/[\s-]+/g, '');
  if (/^\d{8,14}$/.test(compact)) {
    return compact;
  }
  return null;
}

export function isHelpCommand(rawText: string): boolean {
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normClean) return false;
  return /^(?:\/?help|ayuda|menu(?:\s+de\s+ayuda)?|comandos?|que\s+puedes\s+hacer|en\s+que\s+me\s+puedes\s+ayudar|que\s+haces|como\s+funciona(?:\s+el\s+bot)?|instrucciones|guia)$/i.test(
    normClean
  );
}

export function parseResendTicketCommand(rawText: string): number | null {
  if (extractTicketNumber(rawText) !== null) return null;
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normClean) return null;

  const match = normClean.match(
    /^(?:(?:reenviar|reenvia|enviar|sacar|ver|mostrar|muestrame|dame|consultar?|imprimir)\s+(?:el\s+|la\s+)?)?(?:nota\s+de\s+pedido(?:\s+(?:del?\s+)?ticket)?|nota(?:\s+del?\s+ticket)?|comprobante(?:\s+del?\s+ticket)?|factura(?:cion)?(?:\s+del?\s+ticket)?|ticket)\s*(?:numero|nro|num|no\.?|n°)?\s*#?\s*(\d+)$/i
  );
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export interface PagoMovilCommand {
  action: 'view' | 'set';
  bank?: string;
  phone?: string;
  ci?: string;
  holder?: string;
}

export function parseSetPagoMovilCommand(rawText: string): PagoMovilCommand | null {
  const trimmed = (rawText || '').trim();
  const norm = normalizeStr(trimmed);
  if (!norm) return null;

  const normClean = norm.replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^(?:ver|mostrar|consultar?|cual\s+es|datos\s+de|mi)?\s*pago\s+movil$/i.test(normClean)) {
    return { action: 'view' };
  }

  const configPrefix = trimmed.match(
    /^(?:(?:configurar|guardar|actualizar|establecer|registrar|cambiar|poner)\s+(?:(?:los\s+)?datos\s+(?:de|del)\s+)?)?pago\s*m[oó]vil\s*[:\-]\s*(.+)$/is
  ) ||
    trimmed.match(
      /^(?:configurar|guardar|actualizar|establecer|registrar|cambiar|poner)\s+(?:(?:los\s+)?datos\s+(?:de|del)\s+)?pago\s*m[oó]vil\s+(.+)$/is
    );

  if (!configPrefix?.[1]) return null;

  const payload = configPrefix[1].trim();
  // Try delimiter split first (comma, pipe, semicolon, newline)
  const parts = payload
    .split(/[,\|\n;]+/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length >= 3) {
    return {
      action: 'set',
      bank: parts[0],
      phone: parts[1],
      ci: parts[2],
      ...(parts[3] ? { holder: parts.slice(3).join(' ') } : {}),
    };
  }

  // Fallback token extraction for space-separated input
  const phoneMatch = payload.match(/(?:\+?58[-\s]?)?0?4\d{2}[-\s]?\d{7}\b/);
  const ciMatch = payload.match(/\b[VvEeJjGg]-?\d{6,10}(?:-\d)?\b/);

  let remaining = payload;
  const phone = phoneMatch?.[0]?.trim() || '';
  const ci = ciMatch?.[0]?.trim().toUpperCase() || '';
  if (phone) remaining = remaining.replace(phoneMatch![0], ' ');
  if (ciMatch) remaining = remaining.replace(ciMatch[0], ' ');
  remaining = remaining.replace(/\s+/g, ' ').trim();

  if (!phone && !ci && !remaining) return null;
  return {
    action: 'set',
    bank: remaining || 'Banco',
    phone,
    ci,
  };
}

export type CashClosePeriod = 'daily' | 'weekly' | 'monthly';

export interface CashCloseCommand {
  period: CashClosePeriod;
  offset: number;
}

export function parseCashCloseCommand(rawText: string): CashCloseCommand | null {
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normClean) return null;

  if (
    /\b(vendi|vende|venta|compro|compre|inventario|productos|deudas|deudores|fiados|elimina|borra|anula)\b/.test(
      normClean
    )
  ) {
    return null;
  }

  const hasCashCloseTrigger =
    /\b(cierre|cuadre)\b/.test(normClean) ||
    (/\bresumen\b/.test(normClean) && /\b(caja|hoy|ayer|diario|semana|semanal|mes|mensual)\b/.test(normClean));

  if (!hasCashCloseTrigger) return null;

  const isPrevious = /\b(ayer|pasada|pasado|anterior)\b/.test(normClean);
  const offset = isPrevious ? -1 : 0;

  if (/\b(mes|mensual)\b/.test(normClean)) {
    return { period: 'monthly', offset };
  }
  if (/\b(semana|semanal)\b/.test(normClean)) {
    return { period: 'weekly', offset };
  }
  return { period: 'daily', offset };
}

export function parseLocalizedNumber(rawNum: string): number {
  const s = (rawNum || '').replace(/\s+/g, '');
  if (!s) return NaN;

  const hasComma = s.includes(',');
  const hasDot = s.includes('.');

  if (hasComma && hasDot) {
    // Whichever separator appears last is the decimal separator (e.g. "26.864,55" vs "26,864.55")
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      return Number(s.replace(/\./g, '').replace(',', '.'));
    }
    return Number(s.replace(/,/g, ''));
  }

  if (hasComma) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(s)) {
      return Number(s.replace(/,/g, ''));
    }
    return Number(s.replace(',', '.'));
  }

  if (hasDot) {
    // Multiple dots like "1.200.000" -> thousands separators
    if ((s.match(/\./g) || []).length > 1) {
      return Number(s.replace(/\./g, ''));
    }
    return Number(s);
  }

  return Number(s);
}

export interface ParsedDebtPayment {
  customerName: string;
  amountUSD?: number;
  amountBs?: number;
  isFullSettlement: boolean;
  paymentMethod: string;
  reference?: string;
}

export function parseDebtPaymentCommand(
  rawText: string,
  exchangeRate: number
): ParsedDebtPayment | null {
  const norm = normalizeStr(rawText);
  if (!norm) return null;

  const normClean = norm.replace(/[¿?!¡:]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Never catch ticket deletion, stock addition, or product sales
  if (extractTicketNumber(rawText) !== null) return null;
  if (/^(?:agregar|cargar|subir|sumar|anadir|meter|ingresar|reponer|llegaron|llego|recibi|entrada)\b/.test(normClean)) {
    return null;
  }
  if (/\b(vendi|vende|venta|compro|compre|fiao|fiado\s+a)\b/.test(normClean)) {
    return null;
  }
  if (/^(?:cuanto|cuantos|cuanta|cuantas|que|cual|cuales|consulta|consultar|ver|dime|muestrame|revisar)\b/.test(normClean)) {
    return null;
  }

  // Distinguish "pago móvil" (payment method) from the verb "pagó" / "pago"
  const normVerbScan = normClean.replace(/\bpago\s+movil\b/g, 'pagomovil');

  const hasPrefixPaymentNoun =
    /^(?:(?:registrar|anotar)\s+(?:un\s+)?)?(?:abono|pago)\s+(?:(?:de|a|para)\s+|(?:de\s+(?:la|su)\s+)?(?:deuda|saldo|fiado|cuenta)\s+)/i.test(
      normVerbScan
    );
  const hasPaymentVerb =
    /\b(?:pago|pagado|abono|abona|abonado|cancelo|cancela|cancelado|liquido|liquida|salda)\b/.test(
      normVerbScan
    ) || /\bsaldo\s+(?:su|la|el|toda|todo)\s+(?:deuda|saldo|fiado|cuenta)\b/.test(normVerbScan);

  if (!hasPrefixPaymentNoun && !hasPaymentVerb) {
    return null;
  }

  // 1. Extract reference first so ref numbers aren't parsed as amounts
  let reference: string | undefined;
  let textWithoutRef = normVerbScan;
  const refMatch = textWithoutRef.match(
    /\b(?:referencia|ref\.?|nro\.?|numero|comprobante)\s*(?:#|:|n°|no\.?)?\s*([a-z0-9-]{2,24})\b/i
  );
  if (refMatch?.[1]) {
    reference = refMatch[1].toUpperCase();
    textWithoutRef =
      textWithoutRef.slice(0, refMatch.index) +
      ' ' +
      textWithoutRef.slice((refMatch.index || 0) + refMatch[0].length);
    textWithoutRef = textWithoutRef.replace(/\s+/g, ' ').trim();
  }

  // 2. Extract amount (USD or Bs)
  let amountUSD: number | undefined;
  let amountBs: number | undefined;

  const usdMatch = textWithoutRef.match(
    /(?:\$\s*(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)|(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*(?:\$|usd|dolares|dolar)\b)/i
  );
  const bsMatch = textWithoutRef.match(
    /(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*(?:bs\.?|bolivares|bolivar)\b/i
  );

  if (bsMatch?.[1]) {
    const valBs = parseLocalizedNumber(bsMatch[1]);
    if (valBs > 0) {
      amountBs = Number(valBs.toFixed(2));
      amountUSD = Number((valBs / exchangeRate).toFixed(2));
    }
  } else if (usdMatch) {
    const rawUsd = usdMatch[1] || usdMatch[2] || '';
    const valUsd = parseLocalizedNumber(rawUsd);
    if (valUsd > 0) {
      amountUSD = Number(valUsd.toFixed(2));
      amountBs = Number((valUsd * exchangeRate).toFixed(2));
    }
  } else {
    // Fallback: plain number after payment/customer e.g. "abono de pedro 10 en efectivo"
    const plainNumMatch = textWithoutRef.match(
      /(?:^|\s)(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?=\s*(?:$|en\b|por\b|de\s+(?:su|la)\b))/i
    );
    if (plainNumMatch?.[1]) {
      const val = parseLocalizedNumber(plainNumMatch[1]);
      if (val > 0) {
        amountUSD = Number(val.toFixed(2));
        amountBs = Number((val * exchangeRate).toFixed(2));
      }
    }
  }

  // 3. Detect payment method
  let paymentMethod = 'Efectivo';
  if (/\b(?:pagomovil|pago\s*movil)\b/i.test(normVerbScan)) {
    paymentMethod = 'Pago Móvil';
  } else if (/\b(?:transferencia|transf)\b/i.test(normVerbScan)) {
    paymentMethod = 'Transferencia';
  } else if (/\bzelle\b/i.test(normVerbScan)) {
    paymentMethod = 'Zelle';
  } else if (/\b(?:binance|usdt)\b/i.test(normVerbScan)) {
    paymentMethod = 'Binance / USDT';
  } else if (/\b(?:biopago)\b/i.test(normVerbScan)) {
    paymentMethod = 'Biopago';
  } else if (/\b(?:punto|tarjeta|debito)\b/i.test(normVerbScan)) {
    paymentMethod = 'Punto de Venta';
  } else if (/\befectivo\b/i.test(normVerbScan)) {
    paymentMethod = amountBs !== undefined && !usdMatch ? 'Efectivo Bs' : 'Efectivo $';
  }

  const isFullSettlement =
    amountUSD === undefined &&
    /\b(?:su\s+deuda|la\s+deuda|toda\s+la\s+deuda|toda\s+su\s+deuda|su\s+saldo|el\s+saldo|todo\s+el\s+saldo|su\s+cuenta|la\s+cuenta|su\s+fiado|todo|completo|total)\b/i.test(
      normVerbScan
    );

  // If neither an amount nor a full-settlement phrase was provided, require a clear debt noun
  if (
    amountUSD === undefined &&
    !isFullSettlement &&
    !/\b(?:deuda|saldo|fiado|cuenta|abono)\b/i.test(normVerbScan)
  ) {
    return null;
  }

  // 4. Extract customer name cleanly
  let customerName = '';
  const verbMatch = textWithoutRef.match(
    /\b(?:pago|pagado|abono|abona|abonado|cancelo|cancela|cancelado|liquido|liquida|salda|saldo(?=\s+(?:su|la|el|toda|todo)\s+(?:deuda|saldo|fiado|cuenta)))\b/i
  );

  if (hasPrefixPaymentNoun) {
    let afterPrefix = textWithoutRef
      .replace(
        /^(?:(?:registrar|anotar)\s+(?:un\s+)?)?(?:abono|pago)\s+(?:(?:de|a|para)\s+(?:su\s+|la\s+)?(?:deuda|saldo|fiado|cuenta)\s+)?(?:de|del|a|para)\s+/i,
        ''
      )
      .trim();
    afterPrefix = afterPrefix
      .replace(
        /\s+(?:por|en)\s+(?:pagomovil|transferencia|efectivo|zelle|binance|usdt|biopago|punto|tarjeta|debito).*$/i,
        ''
      )
      .replace(/\s+(?:de|a|para)\s+(?:su|la|el|toda|todo)\s+(?:deuda|saldo|fiado|cuenta).*$/i, '')
      .replace(/\s+(?:\$?\s*\d+(?:[.,]\d+)?).*$/i, '')
      .replace(/\s+(?:de|a|para)\s*$/i, '')
      .trim();
    customerName = afterPrefix;
  } else if (verbMatch && verbMatch.index !== undefined) {
    customerName = textWithoutRef
      .slice(0, verbMatch.index)
      .replace(/^(?:el\s+cliente|la\s+cliente|cliente)\s+/i, '')
      .trim();
  }

  if (!customerName) return null;

  return {
    customerName,
    ...(amountUSD !== undefined ? { amountUSD } : {}),
    ...(amountBs !== undefined ? { amountBs } : {}),
    isFullSettlement: isFullSettlement || amountUSD === undefined,
    paymentMethod,
    ...(reference ? { reference } : {}),
  };
}

export function hasWholesaleMessageHint(rawText: string): boolean {
  const normClean = normalizeStr(rawText).replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /\b(pedido\s+(?:al\s+|de\s+)?(?:mayor|revendedor(?:es)?|mayoristas?)|venta\s+(?:al\s+|de\s+)?mayor|compra\s+(?:al\s+|de\s+)?mayor|precio\s+(?:al\s+|de\s+)?mayor(?:ista)?|al\s+mayor|tarifa\s+(?:de\s+)?(?:revendedor(?:es)?|mayorista)|como\s+revendedor|para\s+revendedor(?:es)?|revendedor(?:es)?)\b/i.test(
    normClean
  );
}

function parsePriceTokenToUSD(token: string, exchangeRate: number): number | undefined {
  const cleaned = normalizeStr(token);
  const numMatch = cleaned.match(/(\d+(?:[.,]\d+)?)/);
  if (!numMatch) return undefined;
  const rawAmount = Number(numMatch[1].replace(',', '.'));
  if (!(rawAmount > 0)) return undefined;
  const isBs = /\b(bs|bolivar|bolivares)\b/i.test(cleaned);
  return isBs ? Number((rawAmount / exchangeRate).toFixed(2)) : Number(rawAmount.toFixed(2));
}

export function extractManualPriceUSD(rawText: string, exchangeRate: number): number | undefined {
  const norm = normalizeStr(rawText);
  // Look for explicit currency indicator ("$1.00", "1.00$", "1.00 usd", "350 bs", "a 350 bolívares")
  const match = norm.match(
    /(?:\$\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|bs|bolivar|bolivares))\b|\$\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*\$/i
  );
  if (!match) return undefined;
  return parsePriceTokenToUSD(match[0], exchangeRate);
}

export function parseCustomerTierCommand(
  rawText: string
): { customerName: string; tier: 'wholesale' | 'retail' } | null {
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normClean) return null;
  if (/\b(vendi|vende|venta|compro|compre|fiado|fiao|anota|anotale)\b/.test(normClean)) {
    return null;
  }

  // Mark as wholesale / revendedor
  const mWholesale1 = normClean.match(
    /^(?:marcar|poner|establecer|configurar|asignar)\s+(?:a\s+|al\s+cliente\s+)?(.+?)\s+(?:como|en(?:\s+tarifa)?)\s+(?:revendedor(?:a)?|mayorista|precio\s+(?:al\s+)?mayor)$/i
  );
  if (mWholesale1?.[1]) {
    return { customerName: mWholesale1[1].trim(), tier: 'wholesale' };
  }

  const mWholesale2 = normClean.match(
    /^(?:hacer|volver|convertir(?:\s+en)?)\s+(?:revendedor(?:a)?|mayorista)\s+(?:a\s+)?(.+)$/i
  );
  if (mWholesale2?.[1]) {
    return { customerName: mWholesale2[1].trim(), tier: 'wholesale' };
  }

  const mWholesale3 = normClean.match(
    /^(?:activar|dar)\s+(?:tarifa|precio)\s+(?:de\s+)?(?:revendedor(?:a)?|mayorista|al\s+mayor)\s+(?:a|para)\s+(.+)$/i
  );
  if (mWholesale3?.[1]) {
    return { customerName: mWholesale3[1].trim(), tier: 'wholesale' };
  }

  // Unmark / switch back to retail
  const mRetail1 = normClean.match(
    /^(?:quitar|remover|eliminar|sacar|desactivar)\s+(?:el\s+|la\s+)?(?:tarifa\s+(?:de\s+)?|precio\s+(?:de\s+)?)?(?:revendedor(?:a)?|mayorista|al\s+mayor)\s+(?:a|de|para)\s+(.+)$/i
  );
  if (mRetail1?.[1]) {
    return { customerName: mRetail1[1].trim(), tier: 'retail' };
  }

  const mRetail2 = normClean.match(
    /^(?:desmarcar|quitar)\s+(?:a\s+)?(.+?)\s+(?:como|de)\s+(?:revendedor(?:a)?|mayorista)$/i
  );
  if (mRetail2?.[1]) {
    return { customerName: mRetail2[1].trim(), tier: 'retail' };
  }

  const mRetail3 = normClean.match(
    /^(?:pasar|cambiar|marcar|poner)\s+(?:a\s+)?(.+?)\s+(?:a|como)\s+(?:cliente\s+)?(?:detal|minorista|normal|estandar)$/i
  );
  if (mRetail3?.[1]) {
    return { customerName: mRetail3[1].trim(), tier: 'retail' };
  }

  return null;
}

export function parseSetWholesalePriceCommand(
  rawText: string,
  exchangeRate: number
): { productName: string; wholesalePriceUSD: number } | null {
  const norm = normalizeStr(rawText).replace(/[¿?!¡:]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return null;

  if (
    /^(?:agregar|cargar|subir|sumar|anadir|meter|ingresar|reponer|llegaron|llego|recibi|entrada|vendi|vende|venta|fiado|fiao)\b/.test(
      norm
    )
  ) {
    return null;
  }

  const m1 = norm.match(
    /^(?:(?:poner|fijar|asignar|actualizar|cambiar|establecer|configurar)\s+)?(?:el\s+)?precio\s+(?:al\s+|de\s+)?(?:mayor|mayorista|revendedor)\s+(?:de|del|de\s+la|de\s+los|a|para)\s+(.+?)\s+(?:(?:a|en|es|=)\s+)?(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|bs|bolivares)?)$/i
  );
  const m2 = norm.match(
    /^(?:mayor|mayorista)\s+(?:de|del|de\s+la|de\s+los)\s+(.+?)\s+(?:(?:a|en|es|=)\s+)?(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|bs|bolivares)?)$/i
  );
  // Also support "precio mayor mani salado $1.10" without preposition
  const m3 = norm.match(
    /^(?:(?:poner|fijar|asignar|actualizar|cambiar)\s+)?(?:el\s+)?precio\s+(?:al\s+)?(?:mayor|mayorista|revendedor)\s+(.+?)\s+(\$\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|bs|bolivares))$/i
  );

  const matched = m1 || m2 || m3;
  if (!matched) return null;

  const productName = matched[1].replace(/^(?:el|la|los|las)\s+/i, '').trim();
  const wholesalePriceUSD = parsePriceTokenToUSD(matched[2], exchangeRate);
  if (!productName || !(wholesalePriceUSD && wholesalePriceUSD > 0)) return null;

  return { productName, wholesalePriceUSD };
}

export function extractTicketNumber(rawText: string): number | null {
  const norm = normalizeStr(rawText);
  const match = norm.match(
    /\b(?:elimina|eliminar|borra|borrar|anula|anular|cancela|cancelar|quita|quitar|reversa|reversar|revierte|deshaz|deshacer)\b(?:\s+(?:el|la))?\s+(?:(?:ticket|venta|recibo|factura|fiado|nota)\s*(?:numero|nro|num|no\.?|n°)?\s*#?\s*|#)(\d+)\b/i
  );
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function cleanCustomerQuery(raw: string): string {
  return raw
    .replace(/\b(?:por\s+favor|porfa|hoy|ahora|actual|pendiente|pendientes)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractDebtQueryCustomer(rawText: string): string | null {
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normClean) return null;

  // Avoid catching explicit sale/inventory actions or ticket deletion
  if (
    /\b(vendi|vende|venta|compro|compre|fiao|fiado\s+a|anota|anotale|anotarle|llevo|agregar|cargar|subir|sumar|ingresar|reponer|llegaron|elimina|eliminar|borra|borrar|anula|anular|cancela|cancelar)\b/.test(
      normClean
    )
  ) {
    return null;
  }

  // "consulta de x quintero cuanto debe"
  const mConsulta = normClean.match(
    /^(?:consulta|consultar|ver|dime|revisar)\s+(?:de\s+)?(.+?)\s+cuanto\s+(?:me\s+|nos\s+|le\s+)?debe$/i
  );
  if (mConsulta?.[1]) {
    return cleanCustomerQuery(mConsulta[1]);
  }

  // "cuanto debe x quintero" / "que debe mama de mariana"
  const mDebe = normClean.match(
    /^(?:(?:dime|consultar?|ver)\s+)?(?:cuanto|que)\s+(?:me\s+|nos\s+|le\s+)?debe(?:\s+(?:el|la))?\s+(.+)$/i
  );
  if (mDebe?.[1]) {
    return cleanCustomerQuery(mDebe[1]);
  }

  // "deuda de x quintero" / "saldo de pedro" / "facturas pendientes de x quintero"
  const mDeudaDe = normClean.match(
    /^(?:(?:cual\s+es|ver|consultar?|dime|revisar?|mostrar?|muestrame|dame|hazme\s+una\s+consulta\s+(?:de|sobre))\s+)?(?:(?:la|el|los|las)\s+)?(?:deuda|saldo|facturas?\s+pendientes?|facturas?|facturacion(?:es)?|cuentas?\s+pendientes?|fiados?|estado\s+de\s+cuenta)\s+(?:de|del|de\s+la|de\s+los|a)\s+(.+)$/i
  );
  if (mDeudaDe?.[1]) {
    return cleanCustomerQuery(mDeudaDe[1]);
  }

  // "cuanta deuda tiene x" / "que saldo tiene x"
  const mTiene = normClean.match(
    /^(?:cuanta|cuanto|que)\s+(?:deuda|saldo|facturas?\s+pendientes?)\s+tiene(?:\s+(?:el|la))?\s+(.+)$/i
  );
  if (mTiene?.[1]) {
    return cleanCustomerQuery(mTiene[1]);
  }

  // "x quintero cuanto debe"
  const mSuffix = normClean.match(/^(.+?)\s+cuanto\s+(?:me\s+|nos\s+|le\s+)?debe$/i);
  if (mSuffix?.[1]) {
    return cleanCustomerQuery(mSuffix[1]);
  }

  return null;
}

export function isDebtSummaryQuery(rawText: string): boolean {
  const normClean = normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normClean) return false;

  // Exclude actions (sales, payments, inventory updates, ticket deletion)
  if (
    /\b(vendi|vende|venta|compro|compre|fiao|fiado\s+a|anota|anotale|anotarle|llevo|pago|pagado|abono|abona|cancelo|cancela|liquido|agregar|cargar|subir|sumar|ingresar|reponer|llegaron|elimina|eliminar|borra|borrar|anula|anular)\b/.test(
      normClean
    )
  ) {
    return false;
  }

  // Exact standalone general debt queries
  if (
    /^(?:las\s+|todas\s+las\s+)?(?:deudas|deudores|fiados|cuentas\s+por\s+cobrar)(?:\s+(?:activas?|activos?|pendientes?|generales?|actuales?|totales?))?$/.test(
      normClean
    )
  ) {
    return true;
  }

  // Direct phrases asking for all debts / debtors / fiados
  if (
    /^(?:ver|mostrar|muestrame|dame|dime|consultar?|hazme\s+(?:una\s+)?consulta\s+(?:de\s+|a\s+|sobre\s+)?|revisar?|cuales?\s+son|que\s+es\s+lo\s+que)\s+(?:(?:todas?\s+)?(?:las|los|mis)\s+)?(?:deudas|deudores|fiados|cuentas\s+por\s+cobrar|cuentas\s+pendientes)(?:\s+(?:activas?|activos?|pendientes?|totales?))?$/.test(
      normClean
    )
  ) {
    return true;
  }

  if (
    /^(?:listado|lista|resumen|reporte|total|consulta)\s+(?:de\s+)?(?:(?:las|los|mis)\s+)?(?:deudas|deudores|fiados|cuentas\s+por\s+cobrar|cuentas\s+pendientes)(?:\s+(?:activas?|activos?|pendientes?))?$/.test(
      normClean
    )
  ) {
    return true;
  }

  if (
    /^(?:quienes?\s+(?:me\s+|nos\s+)?deben|quien\s+(?:me\s+|nos\s+)?debe|quienes?\s+tienen\s+deudas?|que\s+(?:me|nos)\s+deben|que\s+(?:he|hemos|se\s+ha)\s+fiado|que\s+fiados\s+(?:tengo|hay|tenemos)|cuanto\s+(?:me\s+|nos\s+)?deben(?:\s+en\s+total)?|que\s+clientes\s+deben)$/.test(
      normClean
    )
  ) {
    return true;
  }

  return false;
}

export function detectMessageIntent(rawText: string): MessageIntent {
  if (isHelpCommand(rawText)) {
    return 'help';
  }

  if (parseOpenOrderCommand(rawText) !== null) {
    return 'open_order';
  }

  if (extractStandaloneBarcode(rawText) !== null) {
    return 'barcode_lookup';
  }

  if (extractTicketNumber(rawText) !== null) {
    return 'delete_ticket';
  }

  if (parseResendTicketCommand(rawText) !== null) {
    return 'resend_ticket';
  }

  if (parseSetPagoMovilCommand(rawText) !== null) {
    return 'set_pago_movil';
  }

  const norm = normalizeStr(rawText);
  const normClean = norm.replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Explicit inventory add prefix takes priority
  const hasExplicitInventoryPrefix =
    /^(agregar|cargar|subir|sumar|anadir|meter|ingresar|reponer)\s+(al\s+)?inventario\b/i.test(normClean) ||
    /^(llegaron|llego|recibi|entrada\s+de)\b/i.test(normClean);

  if (hasExplicitInventoryPrefix) {
    return 'inventory_add';
  }

  if (parseCustomerTierCommand(rawText) !== null) {
    return 'set_customer_tier';
  }

  if (parseSetWholesalePriceCommand(rawText, 877.9) !== null) {
    return 'set_wholesale_price';
  }

  if (parseDebtPaymentCommand(rawText, 877.9) !== null) {
    return 'debt_payment';
  }

  if (parseCashCloseCommand(rawText) !== null) {
    return 'cash_close';
  }

  if (isDebtSummaryQuery(rawText)) {
    return 'debt_summary';
  }

  if (extractDebtQueryCustomer(rawText) !== null) {
    return 'debt_query';
  }

  const hasSaleVerb =
    /\b(vendi|vende|venta|compro|compre|fiado|fiao|anota|anotale|anotarle|debe|llevo)\b/.test(normClean);
  const hasInventoryAddVerb =
    /\b(agregar|cargar|subir|sumar|anadir|meter|ingresar|reponer|llegaron|llego|recibi)\b/.test(normClean);

  // Stock query patterns for a specific product
  const isSpecificStockQuery =
    /^(cuanto|cuantos|cuanta|cuantas)\s+(queda|quedan|hay|tengo|tenemos)\s+(de|del|de\s+la|de\s+los|de\s+las)\b/.test(
      normClean
    ) ||
    /^(?:(?:ver|dime|consultar?|revisar?)\s+)?(stock|inventario|existencia|existencias|precio)\s+(de|del|de\s+la|de\s+los|de\s+las)\s+(?!(?:el\s+|la\s+|mi\s+)?(?:inventario|bodega|almacen|productos)\b)/.test(
      normClean
    ) ||
    /^(que\s+precio\s+tiene|cuanto\s+cuesta|cuanto\s+vale|hay\s+stock\s+de)\b/.test(normClean) ||
    (/^(cuanto|cuantos|cuanta|cuantas)\s+(queda|quedan|hay|tengo|tenemos)\b/.test(normClean) &&
      !/\b(en\s+(el\s+|mi\s+)?inventario|en\s+(la\s+|mi\s+)?bodega|productos)\b/.test(normClean));

  if (isSpecificStockQuery) {
    return 'stock_query';
  }

  // General inventory summary patterns ("ver inventario", "hazme una consulta al inventario", etc.)
  if (!hasSaleVerb && !hasInventoryAddVerb) {
    const isDirectSummary =
      /^(el\s+|mi\s+)?inventario(\s+(actual|general|completo|total))?$/.test(normClean) ||
      /^(inventario|existencias|stock)\s+(de|en)\s+(la\s+|mi\s+)?(bodega|almacen|tienda|inventario)$/.test(
        normClean
      ) ||
      /^(mis\s+|los\s+|todos\s+los\s+)?productos(\s+(disponibles|en\s+inventario|de\s+la\s+bodega))?$/.test(
        normClean
      ) ||
      /^(stock|existencias)(\s+(general|completo|total|actual))?$/.test(normClean);

    const hasGeneralTarget = /\b(inventario|productos|existencias|almacen|bodega)\b/.test(normClean);
    const hasGeneralSummaryPhrase =
      /\b(ver|consulta|consultar|hazme|dame|muestrame|muestra|mostrar|ensen[ae]me|revisar|chequear|chequea|mirar|lista|listado|resumen|reporte|estado|como\s+esta|como\s+va|que\s+(?:me\s+)?queda|que\s+hay|que\s+tengo|que\s+tenemos|que\s+(?:productos|existencias|articulos)\s+(?:tengo|tenemos|hay|quedan|disponibles)|cuales\s+(?:son\s+)?(?:mis\s+|los\s+)?(?:productos|existencias)|cuantos\s+productos)\b/.test(
        normClean
      );

    if (isDirectSummary || (hasGeneralTarget && hasGeneralSummaryPhrase)) {
      return 'inventory_summary';
    }
  }

  // Inventory add patterns (e.g. "cargar 10 aceites a 350 bs", "agregar 20 harinas pan a $1.20")
  if ((hasInventoryAddVerb || /\b(inventario|mercancia)\b/.test(normClean)) && !hasSaleVerb) {
    return 'inventory_add';
  }

  return 'sale';
}

function normalizeCustomerName(str: string): string {
  return normalizeStr(str)
    .replace(/[¿?!¡.,:;()[\]"'/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CUSTOMER_STOP_WORDS = new Set(['el', 'la', 'los', 'las', 'de', 'del', 'sr', 'sra', 'don', 'dona']);

function scoreCustomerMatch(query: string, name: string, alias = ''): number {
  const qFull = normalizeCustomerName(query);
  if (!qFull) return 0;

  const targets = [normalizeCustomerName(name), normalizeCustomerName(alias)].filter(Boolean);
  let best = 0;

  const qTokensAll = qFull.split(' ').filter(Boolean);
  const qTokensMeaningful = qTokensAll.filter((t) => !CUSTOMER_STOP_WORDS.has(t));
  const qTokens = qTokensMeaningful.length > 0 ? qTokensMeaningful : qTokensAll;

  for (const target of targets) {
    if (target === qFull) {
      best = Math.max(best, 100);
      continue;
    }
    const targetNoStop = target
      .split(' ')
      .filter((t) => !CUSTOMER_STOP_WORDS.has(t))
      .join(' ');
    const qNoStop = qTokens.join(' ');
    if (qNoStop && targetNoStop === qNoStop) {
      best = Math.max(best, 95);
      continue;
    }
    if (target.includes(qFull) || qFull.includes(target)) {
      best = Math.max(best, 80);
      continue;
    }
    if (qNoStop && targetNoStop && (targetNoStop.includes(qNoStop) || qNoStop.includes(targetNoStop))) {
      best = Math.max(best, 75);
      continue;
    }

    const tTokens = target.split(' ').filter((t) => !CUSTOMER_STOP_WORDS.has(t));
    if (tTokens.length === 0 || qTokens.length === 0) continue;

    let matchedTokens = 0;
    let strongMatches = 0;
    for (const qt of qTokens) {
      if (tTokens.some((tt) => tt === qt)) {
        matchedTokens += 1;
        if (qt.length >= 2) strongMatches += 1;
      } else if (qt.length >= 2 && tTokens.some((tt) => tt.includes(qt) || qt.includes(tt))) {
        matchedTokens += 0.85;
        strongMatches += 1;
      } else if (qt.length === 1 && tTokens.some((tt) => tt.startsWith(qt))) {
        matchedTokens += 0.6;
      }
    }

    const coverage = matchedTokens / qTokens.length;
    if (matchedTokens > 0 && (coverage >= 0.99 || (strongMatches >= 1 && coverage >= 0.5))) {
      const score = Math.round(coverage * 50 + strongMatches * 15);
      best = Math.max(best, score);
    }
  }

  return best;
}

export interface CustomerMatchCandidate {
  id?: string;
  name: string;
  alias?: string;
  currentDebtUSD: number;
  hasCustomerDoc: boolean;
  score: number;
}

export function findMatchingCustomers(
  query: string,
  customers: any[],
  sales: any[],
  ledgerEntries: any[]
): CustomerMatchCandidate[] {
  const candidates: CustomerMatchCandidate[] = [];
  const seenNames = new Set<string>();

  for (const c of customers) {
    const cname = String(c.name || '').trim();
    if (!cname) continue;
    const norm = normalizeCustomerName(cname);
    seenNames.add(norm);
    const score = scoreCustomerMatch(query, cname, String(c.alias || ''));
    if (score > 0) {
      candidates.push({
        id: c.id,
        name: cname,
        alias: c.alias || undefined,
        currentDebtUSD: Math.max(0, Number(c.currentDebtUSD || 0)),
        hasCustomerDoc: true,
        score,
      });
    }
  }

  // Also include customer names referenced only in fiado sales or ledger_entries
  const orphanMap = new Map<string, { name: string; fiadoUSD: number; abonoUSD: number; ledgerCount: number; salesUSD: number }>();

  for (const s of sales) {
    if (s.paymentMethod !== 'fiado' && s.status !== 'fiado') continue;
    const sName = String(s.customerName || '').trim();
    if (!sName) continue;
    const norm = normalizeCustomerName(sName);
    if (seenNames.has(norm)) continue;
    if (s.customerId && customers.some((c) => c.id === s.customerId)) continue;

    const entry = orphanMap.get(norm) || { name: sName, fiadoUSD: 0, abonoUSD: 0, ledgerCount: 0, salesUSD: 0 };
    entry.salesUSD += Number(s.totalUSD || 0);
    orphanMap.set(norm, entry);
  }

  for (const l of ledgerEntries) {
    const lName = String(l.customerName || '').trim();
    if (!lName) continue;
    const norm = normalizeCustomerName(lName);
    if (seenNames.has(norm)) continue;
    if (l.customerId && customers.some((c) => c.id === l.customerId)) continue;

    const entry = orphanMap.get(norm) || { name: lName, fiadoUSD: 0, abonoUSD: 0, ledgerCount: 0, salesUSD: 0 };
    entry.ledgerCount += 1;
    if (l.type === 'abono') {
      entry.abonoUSD += Number(l.amountUSD || 0);
    } else {
      entry.fiadoUSD += Number(l.amountUSD || 0);
    }
    orphanMap.set(norm, entry);
  }

  for (const orphan of orphanMap.values()) {
    const score = scoreCustomerMatch(query, orphan.name);
    if (score > 0) {
      const debt =
        orphan.ledgerCount > 0
          ? Math.max(0, Number((orphan.fiadoUSD - orphan.abonoUSD).toFixed(2)))
          : Math.max(0, Number(orphan.salesUSD.toFixed(2)));
      candidates.push({
        name: orphan.name,
        currentDebtUSD: debt,
        hasCustomerDoc: false,
        score,
      });
    }
  }

  return candidates.sort((a, b) => b.score - a.score || b.currentDebtUSD - a.currentDebtUSD);
}

export function formatCustomerDebtMessage(
  orgName: string,
  candidate: CustomerMatchCandidate,
  sales: any[],
  ledgerEntries: any[],
  exchangeRate: number
): string {
  const targetNames = [normalizeCustomerName(candidate.name), normalizeCustomerName(candidate.alias || '')].filter(
    Boolean
  );

  const belongsToCustomer = (doc: any): boolean => {
    if (candidate.id && doc.customerId && doc.customerId === candidate.id) return true;
    const docName = normalizeCustomerName(String(doc.customerName || ''));
    return Boolean(docName && targetNames.includes(docName));
  };

  const fiadoSales = sales
    .filter((s) => belongsToCustomer(s) && (s.paymentMethod === 'fiado' || s.status === 'fiado'))
    .sort((a, b) => Number(b.ticketNumber || 0) - Number(a.ticketNumber || 0));

  const custLedger = ledgerEntries.filter((l) => belongsToCustomer(l));
  const totalDebtUSD = Number(candidate.currentDebtUSD.toFixed(2));
  const totalDebtBs = Number((totalDebtUSD * exchangeRate).toFixed(2));
  const totalDebtBsStr = totalDebtBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  if (totalDebtUSD <= 0) {
    return (
      `✅ <b>${escapeHtml(candidate.name)}</b> no tiene deuda pendiente en <b>${escapeHtml(orgName)}</b>.\n` +
      `💰 Saldo actual: <b>$0.00</b> (Al día)`
    );
  }

  const lines: string[] = [];
  const coveredTickets = new Set<number>();

  for (const s of fiadoSales) {
    const tNum = Number(s.ticketNumber || 0);
    if (tNum > 0) coveredTickets.add(tNum);

    const itemsSummary = Array.isArray(s.items) && s.items.length > 0
      ? s.items
          .map((i: any) => `${i.quantity} ${i.unit || 'und.'} ${i.productName}`)
          .join(', ')
      : String(s.notes || 'Consumo fiado');
    const trimmedItems =
      itemsSummary.length > 70 ? `${itemsSummary.slice(0, 67)}...` : itemsSummary;
    const datePart = [s.date, s.time].filter(Boolean).join(' ');
    const title = tNum > 0 ? `Ticket #${tNum}` : 'Venta fiada';
    const amt = Number(s.totalUSD || 0);
    lines.push(
      `• <b>${escapeHtml(title)}</b>${datePart ? ` (${escapeHtml(datePart)})` : ''}: ${escapeHtml(trimmedItems)} — <b>$${amt.toFixed(2)}</b>`
    );
  }

  for (const l of custLedger) {
    if (l.type === 'abono') continue;
    const tNum = Number(l.ticketNumber || 0);
    if (tNum > 0 && coveredTickets.has(tNum)) continue;
    const datePart = [l.date, l.time].filter(Boolean).join(' ');
    const title = tNum > 0 ? `Ticket #${tNum}` : 'Cargo registrado';
    const amt = Number(l.amountUSD || 0);
    lines.push(
      `• <b>${escapeHtml(title)}</b>${datePart ? ` (${escapeHtml(datePart)})` : ''}: ${escapeHtml(String(l.details || 'Fiado'))} — <b>$${amt.toFixed(2)}</b>`
    );
  }

  const totalAbonos = custLedger
    .filter((l) => l.type === 'abono')
    .reduce((sum, l) => sum + Number(l.amountUSD || 0), 0);

  let msg =
    `💳 <b>Deuda de ${escapeHtml(candidate.name)}</b>\n` +
    `🏪 Bodega: ${escapeHtml(orgName)}\n` +
    `💰 Total adeudado: <b>$${totalDebtUSD.toFixed(2)}</b> (Bs. ${totalDebtBsStr})`;

  if (lines.length > 0) {
    const maxShow = 12;
    const shownLines = lines.slice(0, maxShow);
    msg += `\n\n🧾 <b>Facturas / Movimientos asociados:</b>\n${shownLines.join('\n')}`;
    if (lines.length > maxShow) {
      msg += `\n<i>...y ${lines.length - maxShow} movimientos más.</i>`;
    }
  } else {
    msg += `\n\nℹ️ Saldo registrado directamente en cuenta del cliente (sin tickets detallados).`;
  }

  if (totalAbonos > 0) {
    msg += `\n💵 Abonos previos aplicados: <b>-$${totalAbonos.toFixed(2)}</b>`;
  }

  return msg;
}

interface ActiveDebtLine {
  ticketNumber: number;
  customerName: string;
  amountUSD: number;
  sortChrono: string;
}

export function formatAllDebtsMessage(
  orgName: string,
  customers: any[],
  sales: any[],
  exchangeRate: number
): string {
  const customerById = new Map<string, any>();
  const customerByNormName = new Map<string, any>();

  for (const c of customers) {
    if (c.id) customerById.set(c.id, c);
    const nName = normalizeCustomerName(String(c.name || ''));
    if (nName) customerByNormName.set(nName, c);
    const nAlias = normalizeCustomerName(String(c.alias || ''));
    if (nAlias) customerByNormName.set(nAlias, c);
  }

  const findCustomerForSale = (s: any): any | undefined => {
    if (s.customerId && customerById.has(s.customerId)) {
      return customerById.get(s.customerId);
    }
    const nName = normalizeCustomerName(String(s.customerName || ''));
    return nName ? customerByNormName.get(nName) : undefined;
  };

  // Group fiado sales by customer ID (or normalized name when orphan)
  const fiadoSalesByCustomerKey = new Map<string, any[]>();
  const orphanFiadoSales: any[] = [];

  for (const s of sales) {
    if (s.paymentMethod !== 'fiado' && s.status !== 'fiado') continue;
    if (s.status === 'saldada') continue;

    const owner = findCustomerForSale(s);
    if (owner) {
      const ownerDebt = Number(owner.currentDebtUSD || 0);
      // Exclude customers already al_dia / $0.00
      if (ownerDebt <= 0.005) continue;
      const list = fiadoSalesByCustomerKey.get(owner.id) || [];
      list.push(s);
      fiadoSalesByCustomerKey.set(owner.id, list);
    } else {
      const saleUSD = Number(s.totalUSD || 0);
      if (saleUSD > 0.005) {
        orphanFiadoSales.push(s);
      }
    }
  }

  const entries: ActiveDebtLine[] = [];

  for (const c of customers) {
    const debt = Number(c.currentDebtUSD || 0);
    if (debt <= 0.005) continue;

    const custSales = (fiadoSalesByCustomerKey.get(c.id) || []).sort(
      (a, b) => Number(b.ticketNumber || 0) - Number(a.ticketNumber || 0)
    );

    let remaining = Number(debt.toFixed(2));
    for (const s of custSales) {
      if (remaining <= 0.005) break;
      const tAmount = Number(s.totalUSD || 0);
      const pending = tAmount > 0 ? Math.min(tAmount, remaining) : remaining;
      if (pending > 0.005) {
        entries.push({
          ticketNumber: Number(s.ticketNumber || 0),
          customerName: String(c.name || s.customerName || 'Cliente'),
          amountUSD: Number(pending.toFixed(2)),
          sortChrono: String(s.createdAt || s.date || ''),
        });
        remaining = Number((remaining - pending).toFixed(2));
      }
    }

    // Include remaining direct balance if customer has initial/manual debt without tickets
    if (remaining > 0.005) {
      entries.push({
        ticketNumber: 0,
        customerName: String(c.name || 'Cliente'),
        amountUSD: Number(remaining.toFixed(2)),
        sortChrono: String(c.updatedAt || c.lastPurchaseDate || ''),
      });
    }
  }

  for (const s of orphanFiadoSales) {
    entries.push({
      ticketNumber: Number(s.ticketNumber || 0),
      customerName: String(s.customerName || 'Cliente Fiado'),
      amountUSD: Number(Number(s.totalUSD || 0).toFixed(2)),
      sortChrono: String(s.createdAt || s.date || ''),
    });
  }

  const totalUSD = Number(entries.reduce((sum, e) => sum + e.amountUSD, 0).toFixed(2));
  if (entries.length === 0 || totalUSD <= 0.005) {
    return `✅ <b>No hay deudas pendientes</b> en <b>${escapeHtml(orgName)}</b>. ¡Todos los clientes están al día!`;
  }

  // Order by ascending ticketNumber; entries without ticketNumber go chronologically after numbered tickets
  entries.sort((a, b) => {
    const aHas = a.ticketNumber > 0;
    const bHas = b.ticketNumber > 0;
    if (aHas && bHas) return a.ticketNumber - b.ticketNumber;
    if (aHas !== bHas) return aHas ? -1 : 1;
    const chronoCmp = a.sortChrono.localeCompare(b.sortChrono);
    if (chronoCmp !== 0) return chronoCmp;
    return a.customerName.localeCompare(b.customerName, 'es', { sensitivity: 'base' });
  });

  const displayLimit = 45;
  const shown = entries.slice(0, displayLimit);
  const lines = shown.map((e) => {
    const amtBsStr = Number((e.amountUSD * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const label = e.ticketNumber > 0 ? `Ticket #${e.ticketNumber}` : 'Saldo en cuenta';
    return `• <b>${label}</b> — <b>${escapeHtml(e.customerName)}</b>: $${e.amountUSD.toFixed(2)} (Bs. ${amtBsStr})`;
  });

  const totalBsStr = Number((totalUSD * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const activeDebtorCount = new Set(entries.map((e) => normalizeCustomerName(e.customerName))).size;
  const activeTicketCount = entries.filter((e) => e.ticketNumber > 0).length;

  let msg = `📒 <b>Deudas pendientes — ${escapeHtml(orgName)}</b>\n${lines.join('\n')}`;
  if (entries.length > displayLimit) {
    msg += `\n<i>...y ${entries.length - displayLimit} registros más.</i>`;
  }

  msg +=
    `\n\n📊 <b>Total general por cobrar:</b> <b>$${totalUSD.toFixed(2)}</b> (Bs. ${totalBsStr})\n` +
    `🧾 ${activeTicketCount} ticket(s) activo(s) • ${activeDebtorCount} deudor(es)`;

  return msg;
}

// ---------------------------------------------------------------------------
// CIERRES DE CAJA (DIARIO / SEMANAL / MENSUAL) EN AMERICA/CARACAS
// ---------------------------------------------------------------------------

const CARACAS_OFFSET_MS = 4 * 60 * 60 * 1000;
const MONTH_NAMES_ES = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];

function formatDDMMYYYY(utcWallDate: Date): string {
  const dd = String(utcWallDate.getUTCDate()).padStart(2, '0');
  const mm = String(utcWallDate.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = utcWallDate.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export interface CaracasPeriodWindow {
  period: CashClosePeriod;
  offset: number;
  startMs: number;
  endMs: number;
  title: string;
  rangeText: string;
}

export function getCaracasPeriodWindow(
  period: CashClosePeriod,
  offset = 0,
  referenceDate = new Date()
): CaracasPeriodWindow {
  // America/Caracas is fixed UTC-4 all year round
  const wallNow = new Date(referenceDate.getTime() - CARACAS_OFFSET_MS);
  const y = wallNow.getUTCFullYear();
  const m = wallNow.getUTCMonth();
  const d = wallNow.getUTCDate();
  const dayOfWeek = wallNow.getUTCDay(); // 0=Sun..6=Sat

  if (period === 'weekly') {
    const daysFromMonday = (dayOfWeek + 6) % 7;
    const startWall = new Date(Date.UTC(y, m, d - daysFromMonday + offset * 7, 0, 0, 0, 0));
    const endWall = new Date(
      Date.UTC(
        startWall.getUTCFullYear(),
        startWall.getUTCMonth(),
        startWall.getUTCDate() + 6,
        23,
        59,
        59,
        999
      )
    );
    const title = offset === -1 ? 'Cierre Semanal (Semana pasada)' : 'Cierre Semanal';
    return {
      period,
      offset,
      startMs: startWall.getTime() + CARACAS_OFFSET_MS,
      endMs: endWall.getTime() + CARACAS_OFFSET_MS,
      title,
      rangeText: `${formatDDMMYYYY(startWall)} al ${formatDDMMYYYY(endWall)}`,
    };
  }

  if (period === 'monthly') {
    const startWall = new Date(Date.UTC(y, m + offset, 1, 0, 0, 0, 0));
    const ty = startWall.getUTCFullYear();
    const tm = startWall.getUTCMonth();
    const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    const endWall = new Date(Date.UTC(ty, tm, lastDay, 23, 59, 59, 999));
    const monthTitle = `${MONTH_NAMES_ES[tm]} ${ty}`;
    const title = offset === -1 ? `Cierre Mensual (${monthTitle})` : `Cierre Mensual (${monthTitle})`;
    return {
      period,
      offset,
      startMs: startWall.getTime() + CARACAS_OFFSET_MS,
      endMs: endWall.getTime() + CARACAS_OFFSET_MS,
      title,
      rangeText: `${formatDDMMYYYY(startWall)} al ${formatDDMMYYYY(endWall)}`,
    };
  }

  // Daily
  const startWall = new Date(Date.UTC(y, m, d + offset, 0, 0, 0, 0));
  const endWall = new Date(
    Date.UTC(startWall.getUTCFullYear(), startWall.getUTCMonth(), startWall.getUTCDate(), 23, 59, 59, 999)
  );
  const title = offset === -1 ? 'Cierre de Caja (Ayer)' : 'Cierre de Caja Diario';
  return {
    period: 'daily',
    offset,
    startMs: startWall.getTime() + CARACAS_OFFSET_MS,
    endMs: endWall.getTime() + CARACAS_OFFSET_MS,
    title,
    rangeText: formatDDMMYYYY(startWall),
  };
}

export function resolveRecordTimestampMs(doc: any, referenceDate = new Date()): number | null {
  if (!doc || typeof doc !== 'object') return null;

  const tryParseTimestampField = (val: any): number | null => {
    if (!val) return null;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val?.toMillis === 'function') return val.toMillis();
    if (typeof val?._seconds === 'number') return val._seconds * 1000;
    if (typeof val === 'string') {
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  };

  const fromCreatedAt = tryParseTimestampField(doc.createdAt) ?? tryParseTimestampField(doc.timestamp);
  if (fromCreatedAt !== null) return fromCreatedAt;

  // Embedded epoch in ID (e.g. "sale-176...", "led-176...", "ledger-176...")
  if (typeof doc.id === 'string') {
    const idEpoch = doc.id.match(/(?:sale|led|ledger)-(\d{12,15})/);
    if (idEpoch?.[1]) {
      const ms = Number(idEpoch[1]);
      if (Number.isFinite(ms) && ms > 1_000_000_000_000) return ms;
    }
  }

  // Explicit date string (YYYY-MM-DD or DD/MM/YYYY)
  if (typeof doc.date === 'string') {
    const isoDate = doc.date.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoDate) {
      return (
        Date.UTC(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 12, 0, 0) +
        CARACAS_OFFSET_MS
      );
    }
    const latamDate = doc.date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (latamDate) {
      return (
        Date.UTC(Number(latamDate[3]), Number(latamDate[2]) - 1, Number(latamDate[1]), 12, 0, 0) +
        CARACAS_OFFSET_MS
      );
    }
  }

  const fromUpdatedAt = tryParseTimestampField(doc.updatedAt);
  if (fromUpdatedAt !== null) return fromUpdatedAt;

  if (typeof doc.date === 'string' && normalizeStr(doc.date).includes('hoy')) {
    return referenceDate.getTime();
  }

  return null;
}

function normalizePaymentMethodLabel(rawMethod?: string): string {
  const norm = normalizeStr(String(rawMethod || ''));
  if (!norm) return 'Efectivo';
  if (norm.includes('pago movil') || norm.includes('pago_movil') || norm.includes('pagomovil')) {
    return 'Pago Móvil';
  }
  if (norm.includes('transfer')) return 'Transferencia';
  if (norm.includes('zelle')) return 'Zelle';
  if (norm.includes('binance') || norm.includes('usdt')) return 'Binance / USDT';
  if (norm.includes('biopago')) return 'Biopago';
  if (norm.includes('punto') || norm.includes('tarjeta') || norm.includes('debito')) {
    return 'Punto de Venta';
  }
  if (norm.includes('efectivo_bs') || norm.includes('efectivo bs')) return 'Efectivo Bs';
  if (norm.includes('efectivo_usd') || norm.includes('efectivo $') || norm.includes('divisa')) {
    return 'Efectivo $';
  }
  if (norm.includes('efectivo')) return 'Efectivo';
  return String(rawMethod).trim();
}

export function formatCashCloseMessage(
  orgName: string,
  sales: any[],
  ledgerEntries: any[],
  exchangeRate: number,
  cmd: CashCloseCommand,
  referenceDate = new Date()
): string {
  const window = getCaracasPeriodWindow(cmd.period, cmd.offset, referenceDate);

  const periodSales = sales.filter((s) => {
    if (!s || s.deleted === true) return false;
    const st = normalizeStr(String(s.status || ''));
    if (st === 'anulada' || st === 'eliminada' || st === 'cancelada') return false;
    const ts = resolveRecordTimestampMs(s, referenceDate);
    return ts !== null && ts >= window.startMs && ts <= window.endMs;
  });

  const periodAbonos = ledgerEntries.filter((l) => {
    if (!l || l.deleted === true || l.type !== 'abono') return false;
    const ts = resolveRecordTimestampMs(l, referenceDate);
    return ts !== null && ts >= window.startMs && ts <= window.endMs;
  });

  if (periodSales.length === 0 && periodAbonos.length === 0) {
    return (
      `📊 <b>${escapeHtml(window.title)} — ${escapeHtml(orgName)}</b>\n` +
      `📅 Período: ${escapeHtml(window.rangeText)}\n\n` +
      `ℹ️ No hay ventas ni abonos registrados en este período.`
    );
  }

  let cashSalesCount = 0;
  let cashSalesUSD = 0;
  let cashSalesBs = 0;

  let fiadoSalesCount = 0;
  let fiadoSalesUSD = 0;
  let fiadoSalesBs = 0;

  let wholesaleCount = 0;
  let wholesaleUSD = 0;
  let wholesaleBs = 0;

  let retailCount = 0;
  let retailUSD = 0;
  let retailBs = 0;

  for (const s of periodSales) {
    const usd = Number(s.totalUSD || 0);
    const bs =
      Number(s.totalBs || 0) > 0
        ? Number(s.totalBs)
        : Number((usd * exchangeRate).toFixed(2));
    const isFiado = s.paymentMethod === 'fiado' || s.status === 'fiado';

    if (isFiado) {
      fiadoSalesCount += 1;
      fiadoSalesUSD += usd;
      fiadoSalesBs += bs;
    } else {
      cashSalesCount += 1;
      cashSalesUSD += usd;
      cashSalesBs += bs;
    }

    if (s.orderType === 'wholesale') {
      wholesaleCount += 1;
      wholesaleUSD += usd;
      wholesaleBs += bs;
    } else {
      retailCount += 1;
      retailUSD += usd;
      retailBs += bs;
    }
  }

  let totalAbonosUSD = 0;
  let totalAbonosBs = 0;
  const abonosByMethod = new Map<string, { count: number; usd: number; bs: number }>();

  for (const a of periodAbonos) {
    const usd = Number(a.amountUSD || 0);
    const bs =
      Number(a.amountBs || 0) > 0
        ? Number(a.amountBs)
        : Number((usd * exchangeRate).toFixed(2));
    totalAbonosUSD += usd;
    totalAbonosBs += bs;

    const methodName = normalizePaymentMethodLabel(a.paymentMethod);
    const bucket = abonosByMethod.get(methodName) || { count: 0, usd: 0, bs: 0 };
    bucket.count += 1;
    bucket.usd += usd;
    bucket.bs += bs;
    abonosByMethod.set(methodName, bucket);
  }

  const fmtBs = (v: number) =>
    Number(v.toFixed(2)).toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const totalCollectedUSD = Number((cashSalesUSD + totalAbonosUSD).toFixed(2));
  const totalCollectedBs = Number((cashSalesBs + totalAbonosBs).toFixed(2));
  const totalBilledUSD = Number((cashSalesUSD + fiadoSalesUSD).toFixed(2));
  const totalBilledBs = Number((cashSalesBs + fiadoSalesBs).toFixed(2));

  const abonosLines =
    abonosByMethod.size > 0
      ? Array.from(abonosByMethod.entries())
          .sort((a, b) => b[1].usd - a[1].usd)
          .map(
            ([method, val]) =>
              `• ${escapeHtml(method)} (${val.count}): <b>$${val.usd.toFixed(2)}</b> (Bs. ${fmtBs(val.bs)})`
          )
          .join('\n')
      : '• <i>Sin abonos registrados en este período</i>';

  return (
    `📊 <b>${escapeHtml(window.title)} — ${escapeHtml(orgName)}</b>\n` +
    `📅 Período: <b>${escapeHtml(window.rangeText)}</b> (Hora Venezuela)\n` +
    `🧾 Tickets emitidos: <b>${periodSales.length}</b>\n\n` +
    `💵 <b>Ventas de Contado (${cashSalesCount}):</b> $${cashSalesUSD.toFixed(2)} (Bs. ${fmtBs(cashSalesBs)})\n` +
    `📒 <b>Fiados / Crédito (${fiadoSalesCount}):</b> $${fiadoSalesUSD.toFixed(2)} (Bs. ${fmtBs(fiadoSalesBs)})\n\n` +
    `🏷️ <b>Desglose Mayor vs. Detal:</b>\n` +
    `• Mayor / Revendedores (${wholesaleCount}): $${wholesaleUSD.toFixed(2)} (Bs. ${fmtBs(wholesaleBs)})\n` +
    `• Detal (${retailCount}): $${retailUSD.toFixed(2)} (Bs. ${fmtBs(retailBs)})\n\n` +
    `💳 <b>Abonos recibidos (${periodAbonos.length} — $${totalAbonosUSD.toFixed(2)}):</b>\n` +
    `${abonosLines}\n\n` +
    `📈 Total facturado: $${totalBilledUSD.toFixed(2)} (Bs. ${fmtBs(totalBilledBs)})\n` +
    `💰 <b>Total estimado en caja / cobranza:</b> <b>$${totalCollectedUSD.toFixed(2)}</b> (Bs. ${fmtBs(totalCollectedBs)})`
  );
}

// ---------------------------------------------------------------------------
// NOTA REENVIABLE PARA REVENDEDORES + DATOS DE PAGO MÓVIL + MENÚ DE AYUDA
// ---------------------------------------------------------------------------

export interface PagoMovilInfo {
  bank: string;
  phone: string;
  ci: string;
  holder: string;
}

export function resolvePagoMovilData(settings: any, orgId?: string): PagoMovilInfo {
  const allowEnvFallback = !orgId || orgId === DEFAULT_LIDA_ORG_ID;
  return {
    bank: String(
      settings?.pagoMovil?.bank ||
        settings?.pagoMovilBank ||
        (allowEnvFallback ? process.env.PAGO_MOVIL_BANK : '') ||
        ''
    ).trim(),
    phone: String(
      settings?.pagoMovil?.phone ||
        settings?.pagoMovilPhone ||
        (allowEnvFallback ? process.env.PAGO_MOVIL_PHONE : '') ||
        ''
    ).trim(),
    ci: String(
      settings?.pagoMovil?.ci ||
        settings?.pagoMovilCI ||
        (allowEnvFallback ? process.env.PAGO_MOVIL_CI : '') ||
        ''
    ).trim(),
    holder: String(
      settings?.pagoMovil?.holder ||
        settings?.pagoMovilHolder ||
        (allowEnvFallback ? process.env.PAGO_MOVIL_HOLDER : '') ||
        ''
    ).trim(),
  };
}

export function formatForwardableOrderNote(params: {
  orgId?: string;
  orgName: string;
  sale: any;
  settings: any;
  exchangeRate: number;
}): string {
  const { orgId, orgName, sale, settings, exchangeRate } = params;
  const isLidaOrg = orgId === DEFAULT_LIDA_ORG_ID || (!orgId && (!orgName || normalizeStr(orgName).includes('lida')));
  const settingsName = String(settings?.bodegaName || '').trim();
  const brandName = isLidaOrg
    ? (!orgName || orgName === 'Mi Bodega' ? 'LidaSnacks' : orgName)
    : settingsName || (orgName && orgName !== 'Mi Bodega' ? orgName : 'Mi Bodega');

  const rate = Number(sale?.exchangeRate) > 0 ? Number(sale.exchangeRate) : exchangeRate;
  const tsMs = resolveRecordTimestampMs(sale) ?? Date.now();
  const caracasWall = new Date(tsMs - CARACAS_OFFSET_MS);
  const dateFormatted = formatDDMMYYYY(caracasWall);

  const items = Array.isArray(sale?.items) ? sale.items : [];
  let totalUnits = 0;
  const itemRows = items.map((it: any) => {
    const qty = Number(it.quantity || 0);
    totalUnits += qty;
    const unit = String(it.unit || 'und.');
    const name = String(it.productName || 'Producto');
    const unitPrice = Number(it.priceUSD || 0);
    const subUSD = Number(it.subtotalUSD ?? unitPrice * qty);
    return `• ${qty} ${escapeHtml(unit)} <b>${escapeHtml(name)}</b> — $${unitPrice.toFixed(2)} c/u = <b>$${subUSD.toFixed(2)}</b>`;
  });

  const totalUnitsFormatted = Number.isInteger(totalUnits)
    ? totalUnits
    : Number(totalUnits.toFixed(2));
  const totalUSD = Number(sale?.totalUSD || 0);
  const totalBs =
    Number(sale?.totalBs || 0) > 0
      ? Number(sale.totalBs)
      : Number((totalUSD * rate).toFixed(2));
  const totalBsStr = totalBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const pm = resolvePagoMovilData(settings, orgId);
  const pmLines: string[] = [];
  if (pm.bank) pmLines.push(`• Banco: <b>${escapeHtml(pm.bank)}</b>`);
  if (pm.phone) pmLines.push(`• Teléfono: <code>${escapeHtml(pm.phone)}</code>`);
  if (pm.ci) pmLines.push(`• Cédula / RIF: <code>${escapeHtml(pm.ci)}</code>`);
  if (pm.holder) pmLines.push(`• Titular: <b>${escapeHtml(pm.holder)}</b>`);

  const pagoMovilSection =
    pmLines.length > 0
      ? `\n\n📲 <b>Datos de Pago Móvil</b>\n${pmLines.join('\n')}`
      : `\n\n📲 <i>Datos de Pago Móvil: Consultar por este medio</i>`;

  return (
    `📦 <b>${escapeHtml(brandName)} — Nota de Pedido</b>\n` +
    `🧾 Ticket <b>#${Number(sale?.ticketNumber || 0)}</b>\n` +
    `👤 Cliente: <b>${escapeHtml(String(sale?.customerName || 'Cliente'))}</b>\n` +
    `📅 Fecha: <b>${escapeHtml(dateFormatted)}</b> • Tasa: <b>${rate.toFixed(2)} Bs/$</b>\n\n` +
    `${itemRows.length > 0 ? itemRows.join('\n') : '• Pedido registrado'}\n\n` +
    `📦 Total unidades: <b>${totalUnitsFormatted}</b>\n` +
    `💰 <b>Total USD: $${totalUSD.toFixed(2)}</b>\n` +
    `💵 <b>Total Bs: Bs. ${totalBsStr}</b>` +
    pagoMovilSection
  );
}

export function formatHelpMenuMessage(orgName?: string, isLidaSnacks?: boolean): string {
  const header = orgName
    ? `🤖 <b>Guía de comandos — ${escapeHtml(orgName)}</b>\n\n`
    : isLidaSnacks
    ? `🤖 <b>Guía de comandos de @lidasnacks_bot</b>\n\n`
    : `🤖 <b>Guía de comandos de tu bodega</b>\n\n`;

  return (
    header +
    `📦 <b>Inventario y Códigos de Barras:</b>\n` +
    `• Cargar por texto: <i>"Agregar inventario: 30 maní salado a $1.30, mayor $1.10"</i>\n` +
    `• Escaneo por <b>foto de código de barras</b>: envía la foto sin texto para consultar precio, sumar stock, cargar a orden o crear el producto.\n` +
    `• Cargar por <b>foto de factura</b>: envía la foto de tu factura/compra para convertir kg/g a bolsitas y confirmar.\n` +
    `• Consultar general o puntual: <i>"Ver inventario"</i> / <i>"¿Cuánto queda de maní?"</i>\n\n` +
    `🛒 <b>Ventas, Fiados, Órdenes Abiertas y Mayoristas:</b>\n` +
    `• Venta o fiado directo: <i>"Vendí 2 harinas pan"</i> / <i>"Fiado a Pedro 3 refrescos"</i>\n` +
    `• Orden acumulable (varios ítems en 1 ticket): <i>"Abrir orden para Pedro"</i> / <i>"Nueva cuenta María"</i>\n` +
    `• Pedido revendedor (descuenta del mismo stock y genera nota reenviable): <i>"Pedido al mayor para Mamá de Mariana: 10 maní salado"</i>\n\n` +
    `🧾 <b>Tickets:</b>\n` +
    `• Reenviar nota lista para cliente: <i>"Reenviar ticket #6"</i> / <i>"Nota de pedido #6"</i>\n` +
    `• Anular y revertir stock/saldo: <i>"Anula el ticket #4"</i>\n\n` +
    `💳 <b>Deudas y Abonos:</b>\n` +
    `• Saldo por cliente: <i>"¿Cuánto debe Pedro?"</i> / <i>"Deuda de X Quintero"</i>\n` +
    `• Listado general: <i>"Listado de deudas"</i> / <i>"¿Quiénes me deben?"</i>\n` +
    `• Registrar abono/pago: <i>"Belkis pagó su deuda por pago móvil ref 2205"</i> / <i>"Abono de Pedro $10"</i>\n\n` +
    `🏷️ <b>Revendedores y Pago Móvil:</b>\n` +
    `• Marcar/quitar revendedor: <i>"Marcar a Mamá de Mariana como revendedor"</i> / <i>"Quitar revendedor a..."</i>\n` +
    `• Fijar precio mayor: <i>"Precio mayor de maní salado $1.10"</i>\n` +
    `• Configurar Pago Móvil: <i>"Configurar pago móvil: Banesco, 0412-1234567, V-12345678, Titular"</i>\n\n` +
    `📊 <b>Cierres de Caja:</b>\n` +
    `• <i>"Cierre de caja"</i>, <i>"Cierre de ayer"</i>, <i>"Cierre semanal"</i>, <i>"Cierre de la semana pasada"</i>, <i>"Cierre mensual"</i>, <i>"Cierre del mes pasado"</i>\n\n` +
    `🎙️ <b>Notas de Voz:</b>\n` +
    `• También puedes dictar tus operaciones por nota de voz.`
  );
}

export function formatStartOnboardingMessage(params: {
  orgId: string;
  settings?: any;
  orgData?: any;
  productsCount: number;
  alreadyLinked?: boolean;
}): string {
  const { orgId, settings, orgData, productsCount, alreadyLinked } = params;
  const isLida = orgId === DEFAULT_LIDA_ORG_ID;

  const settingsName = String(settings?.bodegaName || '').trim();
  const orgNameRaw = String(orgData?.nombre_negocio || '').trim();
  const safeOrgName =
    orgNameRaw && (isLida || !normalizeStr(orgNameRaw).includes('lidasnacks'))
      ? orgNameRaw
      : '';
  const storeName = settingsName || safeOrgName || (isLida ? 'LidaSnacks' : 'tu nueva bodega');

  const exchangeRate = Number(settings?.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
  const pm = resolvePagoMovilData(settings, orgId);
  const hasPagoMovil = Boolean(pm.bank && pm.phone && pm.ci);
  const hasProducts = productsCount > 0;
  const needsOnboarding = !hasProducts || !hasPagoMovil;

  const greetingLine = alreadyLinked
    ? `✅ Tu Telegram ya está vinculado a <b>${escapeHtml(storeName)}</b>.`
    : `✅ <b>¡Conectado!</b> Tu Telegram ya está vinculado a <b>${escapeHtml(storeName)}</b>.`;

  if (!needsOnboarding) {
    return `${greetingLine}\n\n${formatHelpMenuMessage(storeName, isLida)}`;
  }

  const step1Status = settingsName ? '✅' : '1️⃣';
  const step2Status = hasPagoMovil ? '✅' : '2️⃣';
  const step3Status = hasProducts ? '✅' : '3️⃣';

  const onboardingBriefing =
    `\n\n🚀 <b>Primeros pasos para arrancar ${escapeHtml(storeName)}:</b>\n` +
    `${step1Status} <b>1. Bodega y tasa BCV:</b> <b>${escapeHtml(storeName)}</b> • Tasa actual: <b>${exchangeRate.toFixed(2)} Bs/$</b> (puedes ajustarla en Configuración web).\n` +
    `${step2Status} <b>2. Datos de Pago Móvil</b> (para notas reenviables): ${
      hasPagoMovil
        ? 'Configurado.'
        : `envía aquí <i>"Configurar pago móvil: Banco, 0412-1234567, V-12345678, Titular"</i>.`
    }\n` +
    `${step3Status} <b>3. Carga tu primer inventario:</b> escribe <i>"Agregar inventario: 20 harinas pan a $1.20"</i> o envía una <b>foto de factura</b> para convertir kg/g a bolsitas.`;

  return `${greetingLine}${onboardingBriefing}\n\n${formatHelpMenuMessage(storeName, isLida)}`;
}

export async function handleStartCommand(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  targetOrgIdArg?: string;
  routedOrgId?: string;
  routedBotToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { adminDb, chatId, chatIdStr, targetOrgIdArg, routedOrgId, routedBotToken } = params;

  let orgId = (targetOrgIdArg || routedOrgId || '').trim();
  let orgSnap: FirebaseFirestore.DocumentSnapshot | null = null;

  if (!orgId) {
    const linkedSnap = await adminDb
      .collection('organizations')
      .where('telegramChatIds', 'array-contains', chatIdStr)
      .limit(1)
      .get();

    if (linkedSnap.empty) {
      await sendTelegramMessage(
        chatId,
        '👋 ¡Hola! Para vincular tu bodega, entra en <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> y presiona el botón para abrir este bot.',
        undefined,
        routedBotToken
      );
      return { status: 200, body: { ok: true, command: 'start', unlinked: true } };
    }
    orgSnap = linkedSnap.docs[0];
    orgId = orgSnap.id;
  } else {
    orgSnap = await adminDb.collection('organizations').doc(orgId).get();
  }

  if (!orgSnap || !orgSnap.exists) {
    await sendTelegramMessage(
      chatId,
      '❌ No encontramos esa bodega. Entra a <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> e inténtalo de nuevo.',
      undefined,
      routedBotToken
    );
    return { status: 200, body: { ok: false, error: 'Organization not found' } };
  }

  const orgData = (orgSnap.data() || {}) as Record<string, any>;
  const existingChatIds = Array.isArray(orgData.telegramChatIds) ? orgData.telegramChatIds : [];
  const wasAlreadyLinked = !targetOrgIdArg && existingChatIds.includes(chatIdStr);

  if (!existingChatIds.includes(chatIdStr)) {
    await adminDb
      .collection('organizations')
      .doc(orgId)
      .set(
        {
          telegramChatIds: FieldValue.arrayUnion(chatIdStr),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
  }

  let botTokenToUse = routedBotToken || (typeof orgData.telegramBotToken === 'string' ? orgData.telegramBotToken.trim() : '');
  if (!botTokenToUse && orgId !== DEFAULT_LIDA_ORG_ID) {
    const botQuery = await adminDb
      .collection('telegram_bots')
      .where('organizationId', '==', orgId)
      .where('active', '==', true)
      .limit(1)
      .get();
    if (!botQuery.empty) {
      botTokenToUse = String(botQuery.docs[0].data()?.botToken || '').trim();
    }
  }

  const [settingsSnap, productsSnap] = await Promise.all([
    adminDb.collection('settings').doc(orgId).get(),
    adminDb.collection('products').where('organization_id', '==', orgId).limit(5).get(),
  ]);

  const settings = settingsSnap.exists ? settingsSnap.data() : {};
  const msgHtml = formatStartOnboardingMessage({
    orgId,
    settings,
    orgData,
    productsCount: productsSnap.size,
    alreadyLinked: wasAlreadyLinked,
  });

  await sendTelegramMessage(chatId, msgHtml, undefined, botTokenToUse || undefined);
  return {
    status: 200,
    body: { ok: true, command: 'start', linkedOrgId: orgId },
  };
}

export function formatInventorySummaryMessage(
  orgName: string,
  products: any[],
  exchangeRate: number
): string {
  if (!products || products.length === 0) {
    return `📦 El inventario de <b>${escapeHtml(orgName)}</b> está vacío todavía.\n\nPuedes cargar productos escribiendo:\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>`;
  }

  const sorted = [...products].sort((a, b) => {
    const stockA = Number(a.currentStock ?? a.stock ?? 0);
    const stockB = Number(b.currentStock ?? b.stock ?? 0);
    const hasStockA = stockA > 0 ? 1 : 0;
    const hasStockB = stockB > 0 ? 1 : 0;
    if (hasStockA !== hasStockB) {
      return hasStockB - hasStockA;
    }
    return String(a.name || '').localeCompare(String(b.name || ''), 'es', { sensitivity: 'base' });
  });

  const displayLimit = 40;
  const shown = sorted.slice(0, displayLimit);
  const totalRefs = sorted.length;
  const totalUnitsRaw = sorted.reduce(
    (sum, p) => sum + Math.max(0, Number(p.currentStock ?? p.stock ?? 0)),
    0
  );
  const totalUnits = Number.isInteger(totalUnitsRaw)
    ? totalUnitsRaw
    : Number(totalUnitsRaw.toFixed(2));

  const lines = shown.map((p) => {
    const stockVal = Number(p.currentStock ?? p.stock ?? 0);
    const priceUSD = Number(p.priceUSD ?? p.price ?? 0);
    const priceBs =
      p.pricingType === 'fixed_bs' && Number(p.fixedPriceBs) > 0
        ? Number(p.fixedPriceBs)
        : Number((priceUSD * exchangeRate).toFixed(2));
    const priceBsStr = priceBs.toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const statusBadge =
      stockVal <= 0 ? ' ❌ <i>Agotado</i>' : stockVal <= 3 ? ' ⚠️ <i>Bajo</i>' : '';
    const wholesaleTag =
      typeof p.wholesalePrice === 'number' && p.wholesalePrice > 0
        ? ` | Mayor: $${Number(p.wholesalePrice).toFixed(2)}`
        : '';
    return `• <b>${escapeHtml(String(p.name || 'Producto'))}</b>: ${stockVal} uds — $${priceUSD.toFixed(2)} (Bs. ${priceBsStr})${wholesaleTag}${statusBadge}`;
  });

  let message = `📦 <b>Inventario actual — ${escapeHtml(orgName)}</b>\n${lines.join('\n')}`;
  if (totalRefs > displayLimit) {
    message += `\n<i>...y ${totalRefs - displayLimit} productos más.</i>`;
  }
  message += `\n\n📊 <b>Total:</b> ${totalRefs} referencias • ${totalUnits} unidades en almacén`;
  return message;
}

function extractStockQueryTerm(rawText: string): string {
  return normalizeStr(rawText)
    .replace(/[¿?!¡.,:]+/g, ' ')
    .replace(
      /^(cuanto|cuantos|cuanta|cuantas)\s+(queda|quedan|hay|tengo|tenemos)\s+(de|del|de\s+la|de\s+los|de\s+las)?\s*/i,
      ''
    )
    .replace(/^(stock|inventario|existencia|existencias|precio)\s+(de|del|de\s+la|de\s+los|de\s+las)?\s*/i, '')
    .replace(/^(que\s+precio\s+tiene|cuanto\s+cuesta|cuanto\s+vale|hay\s+stock\s+de)\s*/i, '')
    .replace(/^(el|la|los|las|un|una|unos|unas)\s+/i, '')
    .trim();
}

export interface ParsedInventoryItem {
  productId?: string;
  productName: string;
  quantity: number;
  priceUSD?: number;
  wholesalePrice?: number;
  unit?: string;
}

export function parseInventoryAddLocally(
  rawText: string,
  exchangeRate: number
): ParsedInventoryItem[] {
  const cleaned = rawText
    .replace(
      /^(agregar|cargar|subir|sumar|añadir|anadir|meter|ingresar|reponer)(\s+al)?(\s+inventario)?[:\s-]*/i,
      ''
    )
    .replace(/^(llegaron|llegó|llego|recibí|recibi|entrada\s+de)[:\s-]*/i, '')
    .trim();

  const segments = cleaned
    .split(/\s*(?:,|\n|\sy\s)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const items: ParsedInventoryItem[] = [];

  for (const seg of segments) {
    // Handle standalone wholesale price segment attached to previous item (e.g. "..., mayor $1.10")
    const onlyWholesale = seg.match(
      /^(?:(?:precio|pvp)\s+(?:al\s+)?)?(?:al\s+)?mayor(?:ista)?\s*(?:a|en|por|:|=)?\s*(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|dólares|bs|bolivares|bolívares)?)$/i
    );
    if (onlyWholesale && items.length > 0) {
      const wp = parsePriceTokenToUSD(onlyWholesale[1], exchangeRate);
      if (wp && wp > 0) {
        items[items.length - 1].wholesalePrice = wp;
      }
      continue;
    }

    // Extract optional trailing inline wholesale price (e.g. "30 mani salado a $1.30 mayor $1.10")
    let mainSeg = seg;
    let wholesalePrice: number | undefined;
    const inlineWholesale = seg.match(
      /\s+(?:(?:precio|pvp)\s+(?:al\s+)?)?(?:al\s+)?mayor(?:ista)?\s*(?:a|en|por|:|=)?\s*(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|dólares|bs|bolivares|bolívares)?)$/i
    );
    if (inlineWholesale) {
      wholesalePrice = parsePriceTokenToUSD(inlineWholesale[1], exchangeRate);
      mainSeg = seg.slice(0, inlineWholesale.index).trim();
    }

    // Match patterns like: "20 harinas pan a $1.20", "15 refrescos a 2.5$", "10 aceites a 350 bs", "12 arroz"
    const match = mainSeg.match(
      /^(\d+(?:[.,]\d+)?)\s+(?:de\s+)?(.+?)(?:\s+(?:a|en|por|precio)\s+(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|dólares|bs|bolivares|bolívares)?))?$/i
    );
    if (!match) continue;

    const qty = Number(match[1].replace(',', '.'));
    if (!(qty > 0)) continue;

    let name = match[2].trim();
    const pricePart = match[3]?.trim();
    const priceUSD = pricePart ? parsePriceTokenToUSD(pricePart, exchangeRate) : undefined;

    // Capitalize first letter cleanly
    name = name.charAt(0).toUpperCase() + name.slice(1);
    items.push({
      productName: name,
      quantity: qty,
      ...(priceUSD !== undefined ? { priceUSD } : {}),
      ...(wholesalePrice !== undefined ? { wholesalePrice } : {}),
    });
  }

  return items;
}

async function parseInventoryAddWithGemini(
  rawText: string,
  catalog: any[],
  exchangeRate: number
): Promise<ParsedInventoryItem[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return parseInventoryAddLocally(rawText, exchangeRate);
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });

    const catalogSummary = catalog
      .slice(0, 80)
      .map(
        (c) =>
          `- ID: ${c.id} | Nombre: ${c.name} | Precio USD: $${Number(c.priceUSD ?? c.price ?? 0)} | Stock: ${Number(c.currentStock ?? c.stock ?? 0)} | Unidad: ${c.unit || 'und.'}`
      )
      .join('\n');

    const prompt = `
Eres el asistente de inventario para una bodega venezolana ("Cuaderno Digital").
El usuario envió este mensaje para agregar o cargar mercancía al inventario:
"${rawText}"

Tasa de cambio BCV actual: ${exchangeRate} Bs / USD.

Extrae cada producto con:
- productId: ID del catálogo si coincide claramente con un producto existente (o vacío si es producto nuevo).
- productName: Nombre limpio y en singular/comercial del producto (ej. "Harina PAN", "Refresco", "Aceite").
- quantity: Cantidad numérica positiva a sumar al stock.
- priceUSD: Precio de venta detal unitario en USD ($). Si el usuario lo dio en Bolívares (Bs), divídelo entre ${exchangeRate} y redondéalo a 2 decimales. Si no indicó precio, devuelve 0.
- wholesalePrice: Precio al mayor / revendedor unitario en USD ($) si el usuario lo indicó (ej. "mayor $1.10"); de lo contrario devuelve 0.
- unit: Unidad (ej. "und.", "paq.", "bot.", "Kg").

Catálogo existente:
${catalogSummary || '(Catálogo vacío)'}
`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        systemInstruction:
          'Extrae productos, cantidades y precios en USD desde mensajes de carga de inventario. Responde únicamente JSON válido.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  productId: { type: Type.STRING },
                  productName: { type: Type.STRING },
                  quantity: { type: Type.NUMBER },
                  priceUSD: { type: Type.NUMBER },
                  wholesalePrice: { type: Type.NUMBER },
                  unit: { type: Type.STRING },
                },
                required: ['productName', 'quantity'],
              },
            },
          },
          required: ['items'],
        },
      },
    });

    if (response.text) {
      const parsed = JSON.parse(response.text.trim()) as { items?: ParsedInventoryItem[] };
      if (Array.isArray(parsed.items) && parsed.items.length > 0) {
        return parsed.items.map((it) => ({
          productId: it.productId || undefined,
          productName: String(it.productName || '').trim(),
          quantity: Math.max(0.01, Number(it.quantity || 1)),
          ...(typeof it.priceUSD === 'number' && it.priceUSD > 0
            ? { priceUSD: Number(it.priceUSD.toFixed(2)) }
            : {}),
          ...(typeof it.wholesalePrice === 'number' && it.wholesalePrice > 0
            ? { wholesalePrice: Number(it.wholesalePrice.toFixed(2)) }
            : {}),
          unit: it.unit || undefined,
        }));
      }
    }
  } catch (err) {
    console.warn('[Telegram] Gemini inventory parse fallback to local regex:', err);
  }

  return parseInventoryAddLocally(rawText, exchangeRate);
}

// ---------------------------------------------------------------------------
// CONVERSIÓN GRAMOS / KILOS -> BOLSITAS Y VISIÓN DE FACTURAS (OPENAI)
// ---------------------------------------------------------------------------

export interface SnackPackagingSpec {
  portionGrams?: number;
  unitsPerKg?: number;
  sourceLabel?: string;
}

export function resolveProductPackaging(
  productName: string,
  productDoc?: any,
  overrideGrams?: number,
  overrideUnitsPerKg?: number
): SnackPackagingSpec {
  if (typeof overrideGrams === 'number' && overrideGrams > 0) {
    return {
      portionGrams: Number(overrideGrams.toFixed(2)),
      unitsPerKg:
        typeof overrideUnitsPerKg === 'number' && overrideUnitsPerKg > 0
          ? Number(overrideUnitsPerKg.toFixed(2))
          : Number((1000 / overrideGrams).toFixed(2)),
      sourceLabel: 'indicado por usuario',
    };
  }
  if (typeof overrideUnitsPerKg === 'number' && overrideUnitsPerKg > 0) {
    return {
      portionGrams: Number((1000 / overrideUnitsPerKg).toFixed(2)),
      unitsPerKg: Number(overrideUnitsPerKg.toFixed(2)),
      sourceLabel: 'indicado por usuario',
    };
  }

  const docGrams = Number(productDoc?.portionGrams || 0);
  const docUnitsKg = Number(productDoc?.unitsPerKg || 0);
  if (docGrams > 0 || docUnitsKg > 0) {
    return {
      portionGrams: docGrams > 0 ? docGrams : Number((1000 / docUnitsKg).toFixed(2)),
      unitsPerKg: docUnitsKg > 0 ? docUnitsKg : Number((1000 / docGrams).toFixed(2)),
      sourceLabel: 'catálogo',
    };
  }

  const normName = normalizeStr(productName);
  if (/\bmani\s+japones\b/.test(normName)) {
    return {
      portionGrams: 75,
      unitsPerKg: 13.33,
      sourceLabel: 'default LidaSnacks (75g)',
    };
  }
  if (/\bgomit[as]*\b.*\bindumak\b|\bindumak\b/.test(normName)) {
    return {
      portionGrams: 70.5,
      unitsPerKg: 14,
      sourceLabel: 'default LidaSnacks (70.5g)',
    };
  }
  if (/\bmani\b/.test(normName)) {
    return {
      portionGrams: 100,
      unitsPerKg: 10,
      sourceLabel: 'default LidaSnacks (100g)',
    };
  }

  return {};
}

export interface VisionInvoiceRawItem {
  productId?: string;
  productName: string;
  weightKg?: number;
  weightGrams?: number;
  unitQty?: number;
  lineTotalAmount?: number;
  currency?: 'USD' | 'BS' | string;
  customPortionGrams?: number;
  customUnitsPerKg?: number;
}

export interface PendingImportItem {
  productId?: string;
  productName: string;
  isNewProduct: boolean;
  weightKg: number;
  weightGrams: number;
  portionGrams?: number;
  unitsPerKg?: number;
  unitsToAdd: number;
  conversionNote: string;
  lineTotalUSD: number;
  estimatedUnitCostUSD: number;
  prevStock: number;
  projectedStock: number;
}

export interface PendingPhotoImportDraft {
  orgId: string;
  chatId: string;
  supplier: string;
  exchangeRate: number;
  caption?: string;
  senderLabel: string;
  items: PendingImportItem[];
  createdAt: string;
  updatedAt: string;
}

export function buildPendingImportItem(
  raw: VisionInvoiceRawItem,
  catalogProducts: any[],
  exchangeRate: number
): PendingImportItem {
  const matched = findMatchingProduct(catalogProducts, raw.productName, raw.productId);
  const displayName = matched?.name || raw.productName.trim() || 'Producto';

  const pkg = resolveProductPackaging(
    displayName,
    matched,
    raw.customPortionGrams,
    raw.customUnitsPerKg
  );

  const weightKg = Math.max(0, Number(raw.weightKg || 0));
  const weightGramsRaw = Math.max(0, Number(raw.weightGrams || 0));
  const totalGrams = weightGramsRaw > 0 ? weightGramsRaw : weightKg > 0 ? weightKg * 1000 : 0;

  let unitsToAdd = 1;
  let conversionNote = '';

  if (totalGrams > 0) {
    const weightLabel =
      totalGrams >= 1000
        ? `${Number((totalGrams / 1000).toFixed(2))} kg`
        : `${Number(totalGrams.toFixed(0))} g`;

    if (pkg.portionGrams && pkg.portionGrams > 0) {
      unitsToAdd = Math.max(1, Math.round(totalGrams / pkg.portionGrams));
      conversionNote = `${weightLabel} ÷ ${pkg.portionGrams}g = +${unitsToAdd} bolsitas`;
    } else if (pkg.unitsPerKg && pkg.unitsPerKg > 0) {
      unitsToAdd = Math.max(1, Math.round((totalGrams / 1000) * pkg.unitsPerKg));
      conversionNote = `${weightLabel} × ${pkg.unitsPerKg}/kg = +${unitsToAdd} bolsitas`;
    } else {
      unitsToAdd = Math.max(1, Math.round(Number(raw.unitQty || 0) > 0 ? Number(raw.unitQty) : weightKg > 0 ? weightKg : 1));
      conversionNote = `${weightLabel} (sin gramaje definido → edita con "${unitsToAdd}" o "Xg")`;
    }
  } else {
    unitsToAdd = Math.max(1, Math.round(Number(raw.unitQty || 1)));
    conversionNote = `+${unitsToAdd} ${matched?.unit || 'und.'} directas`;
  }

  const rawLineAmt = Math.max(0, Number(raw.lineTotalAmount || 0));
  const isBs = String(raw.currency || '').toUpperCase().includes('BS');
  const lineTotalUSD =
    rawLineAmt > 0
      ? isBs
        ? Number((rawLineAmt / exchangeRate).toFixed(2))
        : Number(rawLineAmt.toFixed(2))
      : 0;
  const estimatedUnitCostUSD =
    lineTotalUSD > 0 ? Number((lineTotalUSD / unitsToAdd).toFixed(2)) : 0;

  const prevStock = matched ? Number(matched.currentStock ?? matched.stock ?? 0) : 0;
  const projectedStock = Number((prevStock + unitsToAdd).toFixed(2));

  return {
    ...(matched?.id ? { productId: matched.id } : {}),
    productName: displayName,
    isNewProduct: !matched,
    weightKg: weightKg > 0 ? Number(weightKg.toFixed(3)) : totalGrams > 0 ? Number((totalGrams / 1000).toFixed(3)) : 0,
    weightGrams: totalGrams > 0 ? Number(totalGrams.toFixed(1)) : 0,
    ...(pkg.portionGrams ? { portionGrams: pkg.portionGrams } : {}),
    ...(pkg.unitsPerKg ? { unitsPerKg: pkg.unitsPerKg } : {}),
    unitsToAdd,
    conversionNote,
    lineTotalUSD,
    estimatedUnitCostUSD,
    prevStock,
    projectedStock,
  };
}

export interface VisionPhotoAnalysisResult {
  photoType: 'barcode_product' | 'invoice' | 'unknown';
  supplier: string;
  items: VisionInvoiceRawItem[];
  barcode?: string;
  barcodeFormat?: DetectedBarcodeFormat;
  barcodeConfidence?: 'high' | 'medium' | 'low';
  suggestedProductName?: string;
  suggestedPriceUSD?: number;
  error?: string;
}

export function hasClearInvoiceOrActionCaption(caption?: string | null): boolean {
  const trimmed = (caption || '').trim();
  if (!trimmed) return false;
  if (extractStandaloneBarcode(trimmed) !== null) return false;
  const norm = normalizeStr(trimmed);
  return /\b(factura|nota|compra|kg|kilo|kilos|gr|gramos?|bolsa|bolsita|bs|bolivares?|agregar|cargar|subir|sumar|inventario|reponer|precio|venta|vendi|fiado|orden)\b/i.test(
    norm
  ) || /\$/.test(trimmed);
}

export async function analyzeTelegramPhotoWithOpenAI(
  base64: string,
  mimeType: string,
  caption: string,
  catalog: any[],
  exchangeRate: number
): Promise<VisionPhotoAnalysisResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return {
      photoType: 'unknown',
      supplier: 'Compra por foto',
      items: [],
      error: 'OPENAI_API_KEY no está configurado en el servidor.',
    };
  }

  const catalogSummary = catalog
    .slice(0, 80)
    .map(
      (c) =>
        `- ID: ${c.id} | Nombre: ${c.name} | Barcode: ${c.barcode || 'N/A'} | Gramaje: ${c.portionGrams || 'N/A'}g | Und/Kg: ${c.unitsPerKg || 'N/A'} | Stock: ${Number(c.currentStock ?? c.stock ?? 0)}`
    )
    .join('\n');

  const systemPrompt =
    'Eres un lector experto para bodegas y tiendas en Venezuela: puedes leer tanto códigos de barras / empaques individuales de productos como facturas y notas de compra. Devuelve únicamente JSON válido sin texto adicional.';

  const userPrompt = `
Analiza esta imagen enviada a una bodega (tasa BCV actual: ${exchangeRate} Bs/USD).
${caption ? `Texto / aclaración del usuario en la foto: "${caption}"` : 'El usuario NO envió texto adicional.'}

Catálogo actual de esta bodega:
${catalogSummary || '(Catálogo vacío)'}

Devuelve un JSON con esta estructura exacta:
{
  "photoType": "barcode_product" | "invoice",
  "barcode": "dígitos o texto exacto del código de barras si se ve (o vacío)",
  "barcodeFormat": "EAN_13" | "UPC_A" | "CODE_128" | "OTHER",
  "barcodeConfidence": "high" | "medium" | "low",
  "suggestedProductName": "nombre comercial del producto visible si es empaque/código",
  "suggestedPriceUSD": 0,
  "supplier": "nombre del proveedor o 'Compra por foto'",
  "items": [
    {
      "productId": "ID del catálogo si coincide, o string vacío",
      "productName": "Nombre comercial del producto",
      "weightKg": 0,
      "weightGrams": 0,
      "unitQty": 0,
      "lineTotalAmount": 0,
      "currency": "USD" o "BS",
      "customPortionGrams": 0,
      "customUnitsPerKg": 0
    }
  ]
}
Reglas:
1. Si la imagen muestra principalmente un código de barras, etiqueta de precio o empaque individual de un producto, usa "photoType": "barcode_product" y extrae los dígitos exactos en "barcode", "barcodeFormat", "barcodeConfidence" y "suggestedProductName".
2. Si la imagen muestra una factura, nota de entrega, lista de compra o varios renglones con pesos/precios para cargar inventario, usa "photoType": "invoice" y llena "items":
   - Peso en kilos -> weightKg (y weightGrams: 0). Peso en gramos -> weightGrams.
   - Unidades/bolsas/bultos sin peso -> unitQty.
   - Costo total de la línea -> lineTotalAmount y currency ("USD" o "BS").
   - Gramaje especial en caption -> customPortionGrams.
3. No inventes dígitos del código de barras si no están claramente visibles (marca barcodeConfidence: "low" si hay dígitos borrosos).
`;

  const model = process.env.OPENAI_VISION_MODEL || 'gpt-4o';
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            {
              type: 'image_url',
              image_url: {
                url: `data:${mimeType};base64,${base64}`,
                detail: 'high',
              },
            },
          ],
        },
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`OpenAI Vision HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    return { photoType: 'unknown', supplier: 'Compra por foto', items: [] };
  }

  const parsed = JSON.parse(content) as Partial<VisionPhotoAnalysisResult>;
  const rawBarcode = String(parsed.barcode || '').trim();
  const parsedItems = Array.isArray(parsed.items)
    ? parsed.items.filter((i) => i && String(i.productName || '').trim())
    : [];

  let photoType: 'barcode_product' | 'invoice' | 'unknown' =
    parsed.photoType === 'barcode_product' || parsed.photoType === 'invoice'
      ? parsed.photoType
      : rawBarcode
      ? 'barcode_product'
      : parsedItems.length > 0
      ? 'invoice'
      : 'unknown';

  if (rawBarcode && parsedItems.length <= 1 && !hasClearInvoiceOrActionCaption(caption)) {
    const firstItem = parsedItems[0];
    if (!firstItem || (!firstItem.weightKg && !firstItem.weightGrams)) {
      photoType = 'barcode_product';
    }
  }

  return {
    photoType,
    supplier: String(parsed.supplier || 'Compra por foto').trim(),
    items: parsedItems,
    ...(rawBarcode ? { barcode: rawBarcode } : {}),
    ...(parsed.barcodeFormat ? { barcodeFormat: parsed.barcodeFormat } : {}),
    ...(parsed.barcodeConfidence ? { barcodeConfidence: parsed.barcodeConfidence } : {}),
    ...(parsed.suggestedProductName ? { suggestedProductName: String(parsed.suggestedProductName).trim() } : {}),
    ...(typeof parsed.suggestedPriceUSD === 'number' && parsed.suggestedPriceUSD > 0
      ? { suggestedPriceUSD: parsed.suggestedPriceUSD }
      : {}),
  };
}

export async function parseInvoicePhotoWithOpenAI(
  base64: string,
  mimeType: string,
  caption: string,
  catalog: any[],
  exchangeRate: number
): Promise<{ supplier: string; items: VisionInvoiceRawItem[]; error?: string }> {
  const res = await analyzeTelegramPhotoWithOpenAI(base64, mimeType, caption, catalog, exchangeRate);
  return {
    supplier: res.supplier,
    items: res.items,
    ...(res.error ? { error: res.error } : {}),
  };
}

export function formatPendingPhotoImportPreview(
  orgName: string,
  draft: PendingPhotoImportDraft
): { html: string; replyMarkup: Record<string, unknown> } {
  const lines = draft.items.map((item, idx) => {
    const num = idx + 1;
    const newBadge = item.isNewProduct ? ' <i>(Nuevo)</i>' : '';
    const weightText =
      item.weightGrams > 0
        ? item.weightGrams >= 1000
          ? `${Number((item.weightGrams / 1000).toFixed(2))} kg (${item.weightGrams} g)`
          : `${item.weightGrams} g`
        : `${item.unitsToAdd} und.`;
    const lineCostText = item.lineTotalUSD > 0 ? ` • Monto: $${item.lineTotalUSD.toFixed(2)}` : '';
    const unitCostText =
      item.estimatedUnitCostUSD > 0
        ? `\n   💵 Costo est.: <b>$${item.estimatedUnitCostUSD.toFixed(2)}/bolsita</b>`
        : '';

    return (
      `${num}. <b>${escapeHtml(item.productName)}</b>${newBadge}\n` +
      `   ⚖️ Leído: <b>${escapeHtml(weightText)}</b>${escapeHtml(lineCostText)}\n` +
      `   🔄 Conversión: ${escapeHtml(item.conversionNote)}${unitCostText}\n` +
      `   📦 Stock: ${item.prevStock} → <b>${item.projectedStock} bolsitas</b>`
    );
  });

  const html =
    `🧾 <b>Resumen de factura por confirmar — ${escapeHtml(orgName)}</b>\n` +
    `🏭 Proveedor: ${escapeHtml(draft.supplier)}\n\n` +
    `${lines.join('\n\n')}\n\n` +
    `✏️ <i>Puedes editar antes de aplicar:</i>\n` +
    `• <code>1: 45</code> (cambiar bolsitas del ítem 1)\n` +
    `• <code>1: 6kg</code> o <code>1: 80g</code> (ajustar peso o gramaje)\n` +
    `• <code>1: costo $0.35</code> (ajustar costo unitario)\n` +
    `• Presiona <b>Confirmar</b> o escribe <code>confirmar</code> / <code>cancelar</code>.`;

  const replyMarkup = {
    inline_keyboard: [
      [
        { text: '✅ Confirmar carga', callback_data: 'inv_confirm' },
        { text: '❌ Cancelar', callback_data: 'inv_cancel' },
      ],
    ],
  };

  return { html, replyMarkup };
}

export function looksLikePendingImportCommand(rawText: string): boolean {
  const norm = normalizeStr(rawText).replace(/[¿?!¡]+/g, '').trim();
  if (/^(?:confirmar|aplicar|guardar|listo|si|ok|dale|cancelar|descartar|no)$/.test(norm)) {
    return true;
  }
  return /^(?:item\s+)?\d+\s*[:=]\s*.+$/i.test(norm);
}

export function applyPendingPhotoImportEdit(
  rawText: string,
  draft: PendingPhotoImportDraft,
  catalogProducts: any[]
): { action: 'confirm' | 'cancel' | 'edited'; draft: PendingPhotoImportDraft } | null {
  const norm = normalizeStr(rawText).replace(/[¿?!¡]+/g, '').trim();

  if (/^(?:confirmar|aplicar|guardar|listo|si|ok|dale)$/.test(norm)) {
    return { action: 'confirm', draft };
  }
  if (/^(?:cancelar|descartar|no)$/.test(norm)) {
    return { action: 'cancel', draft };
  }

  const editMatch = norm.match(/^(?:item\s+)?(\d+)\s*[:=]\s*(.+)$/i);
  if (!editMatch) return null;

  const idx = Number(editMatch[1]) - 1;
  const valStr = editMatch[2].trim();
  if (idx < 0 || idx >= draft.items.length || !valStr) return null;

  const updatedItems = [...draft.items];
  const current = { ...updatedItems[idx] };
  const matchedProd = findMatchingProduct(catalogProducts, current.productName, current.productId);
  const prevStock = matchedProd ? Number(matchedProd.currentStock ?? matchedProd.stock ?? 0) : current.prevStock;

  // Check cost adjustment: "costo $0.35"
  const costMatch = valStr.match(/^costo\s+\$?\s*(\d+(?:[.,]\d+)?)/i);
  if (costMatch) {
    const newCost = parseLocalizedNumber(costMatch[1]);
    if (newCost > 0) {
      current.estimatedUnitCostUSD = Number(newCost.toFixed(2));
      current.lineTotalUSD = Number((current.estimatedUnitCostUSD * current.unitsToAdd).toFixed(2));
    }
  } else if (/^\d+(?:[.,]\d+)?\s*kg$/i.test(valStr)) {
    const newKg = parseLocalizedNumber(valStr.replace(/kg/i, ''));
    if (newKg > 0) {
      const rebuilt = buildPendingImportItem(
        {
          productId: current.productId,
          productName: current.productName,
          weightKg: newKg,
          lineTotalAmount: current.lineTotalUSD,
          currency: 'USD',
          customPortionGrams: current.portionGrams,
          customUnitsPerKg: current.unitsPerKg,
        },
        catalogProducts,
        draft.exchangeRate
      );
      updatedItems[idx] = rebuilt;
      return {
        action: 'edited',
        draft: { ...draft, items: updatedItems, updatedAt: new Date().toISOString() },
      };
    }
  } else if (/^\d+(?:[.,]\d+)?\s*g(?:r|ramos)?$/i.test(valStr)) {
    const newPortionGrams = parseLocalizedNumber(valStr.replace(/g(?:r|ramos)?/i, ''));
    if (newPortionGrams > 0) {
      const rebuilt = buildPendingImportItem(
        {
          productId: current.productId,
          productName: current.productName,
          weightKg: current.weightKg,
          weightGrams: current.weightKg > 0 ? 0 : current.weightGrams,
          unitQty: current.unitsToAdd,
          lineTotalAmount: current.lineTotalUSD,
          currency: 'USD',
          customPortionGrams: newPortionGrams,
        },
        catalogProducts,
        draft.exchangeRate
      );
      updatedItems[idx] = rebuilt;
      return {
        action: 'edited',
        draft: { ...draft, items: updatedItems, updatedAt: new Date().toISOString() },
      };
    }
  } else {
    // Plain number -> direct bolsitas count ("1: 45" or "1: 45 bolsitas")
    const qtyMatch = valStr.match(/^(\d+(?:[.,]\d+)?)(?:\s*(?:bolsitas|bolsas|uds|unidades|und))?$/i);
    if (qtyMatch) {
      const newUnits = Math.max(1, Math.round(parseLocalizedNumber(qtyMatch[1])));
      current.unitsToAdd = newUnits;
      current.conversionNote = `Ajustado manualmente = +${newUnits} bolsitas`;
      current.prevStock = prevStock;
      current.projectedStock = Number((prevStock + newUnits).toFixed(2));
      if (current.lineTotalUSD > 0) {
        current.estimatedUnitCostUSD = Number((current.lineTotalUSD / newUnits).toFixed(2));
      }
    }
  }

  updatedItems[idx] = current;
  return {
    action: 'edited',
    draft: {
      ...draft,
      items: updatedItems,
      updatedAt: new Date().toISOString(),
    },
  };
}

async function commitPendingPhotoImport(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  draft: PendingPhotoImportDraft;
  products: any[];
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { adminDb, chatId, chatIdStr, orgId, orgName, draft, products, senderLabel, botToken } = params;
  const batch = adminDb.batch();
  const nowIso = new Date().toISOString();
  const appliedLines: string[] = [];

  for (const item of draft.items) {
    const matched = findMatchingProduct(products, item.productName, item.productId);
    const qty = Math.max(1, Number(item.unitsToAdd || 1));

    if (matched) {
      const prevStock = Number(matched.currentStock ?? matched.stock ?? 0);
      const nextStock = Number((prevStock + qty).toFixed(2));
      const newCostUSD =
        item.estimatedUnitCostUSD > 0
          ? Number(item.estimatedUnitCostUSD.toFixed(2))
          : Number(matched.costUSD || 0);

      batch.update(adminDb.collection('products').doc(matched.id), {
        currentStock: nextStock,
        stock: nextStock,
        ...(item.estimatedUnitCostUSD > 0 ? { costUSD: newCostUSD } : {}),
        ...(item.portionGrams && !matched.portionGrams ? { portionGrams: item.portionGrams } : {}),
        ...(item.unitsPerKg && !matched.unitsPerKg ? { unitsPerKg: item.unitsPerKg } : {}),
        updatedAt: nowIso,
      });

      const costTag = item.estimatedUnitCostUSD > 0 ? ` • Costo: $${newCostUSD.toFixed(2)}` : '';
      appliedLines.push(
        `• <b>${escapeHtml(matched.name)}</b>: +${qty} bolsitas (Stock: ${prevStock} → <b>${nextStock}</b>)${costTag}`
      );
    } else {
      const newId = `prod-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
      const cleanName = item.productName.trim();
      const costUSD = item.estimatedUnitCostUSD > 0 ? Number(item.estimatedUnitCostUSD.toFixed(2)) : 0;
      const suggestedPriceUSD = costUSD > 0 ? Number((costUSD * 1.35).toFixed(2)) : 0;
      const prefix = normalizeStr(cleanName).replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'PRD';
      const code = `${prefix}-${String(Date.now()).slice(-3)}`;

      batch.set(adminDb.collection('products').doc(newId), {
        id: newId,
        organization_id: orgId,
        name: cleanName,
        code,
        category: 'Golosinas & Snacks',
        unit: 'bolsa',
        costUSD,
        priceUSD: suggestedPriceUSD,
        price: suggestedPriceUSD,
        ...(item.portionGrams ? { portionGrams: item.portionGrams } : {}),
        ...(item.unitsPerKg ? { unitsPerKg: item.unitsPerKg } : {}),
        marginPercent: 35,
        currentStock: qty,
        stock: qty,
        minStock: 5,
        supplier: draft.supplier || `Foto Telegram (${senderLabel})`,
        barcode: '',
        pricingType: 'usd_anchored',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const costTag = costUSD > 0 ? ` • Costo: $${costUSD.toFixed(2)}` : '';
      appliedLines.push(
        `• <b>${escapeHtml(cleanName)}</b> <i>(Nuevo)</i>: +${qty} bolsitas (Stock: <b>${qty}</b>)${costTag}`
      );
    }
  }

  batch.delete(adminDb.collection('telegram_pending_imports').doc(`${orgId}_${chatIdStr}`));
  await batch.commit();

  await sendTelegramMessage(
    chatId,
    `📦 <b>Inventario actualizado desde factura — ${escapeHtml(orgName)}</b>\n` +
      `${appliedLines.join('\n')}\n` +
      `👤 Confirmado por: ${escapeHtml(senderLabel)}`,
    undefined,
    botToken
  );

  return {
    status: 200,
    body: { ok: true, intent: 'photo_invoice_confirmed', orgId, itemsCount: appliedLines.length },
  };
}

// ---------------------------------------------------------------------------
// CÓDIGO DE BARRAS POR FOTO + MENÚ CONTEXTUAL + ÓRDENES ABIERTAS ACUMULABLES
// ---------------------------------------------------------------------------

export interface PendingBarcodeScanContext {
  orgId: string;
  chatId: string;
  barcode: string;
  barcodeFormat: DetectedBarcodeFormat;
  checksumValid: boolean | null;
  confidence: 'high' | 'medium' | 'low';
  needsManualReview: boolean;
  reason?: string;
  matchedProductId?: string;
  matchedProductName?: string;
  suggestedProductName?: string;
  suggestedPriceUSD?: number;
  pendingAction?: 'awaiting_stock_qty' | 'awaiting_create_details' | 'awaiting_order_customer' | null;
  createdAt: string;
  updatedAt: string;
}

export interface OpenOrderItem {
  productId: string;
  productName: string;
  productCode?: string;
  barcode?: string;
  quantity: number;
  unit: string;
  priceUSD: number;
  subtotalUSD: number;
  subtotalBs: number;
  pricingType?: 'usd_anchored' | 'fixed_bs';
  fixedPriceBs?: number;
}

export interface TelegramOpenOrder {
  id: string;
  orgId: string;
  chatId: string;
  customerId?: string;
  customerName: string;
  isFiado: boolean;
  isWholesale: boolean;
  status: 'open';
  items: OpenOrderItem[];
  exchangeRate: number;
  senderLabel: string;
  createdAt: string;
  updatedAt: string;
}

function formatChecksumNoticeHtml(validation: BarcodeValidationResult): string {
  if (!validation.needsManualReview) return '';
  const detail = validation.reason ? ` (${escapeHtml(validation.reason)})` : '';
  return `\n⚠️ <b>Revisión manual sugerida</b>${detail}. Verifica los dígitos antes de guardar.`;
}

export function buildBarcodeProductFoundReply(params: {
  orgName: string;
  product: any;
  validation: BarcodeValidationResult;
  exchangeRate: number;
  includeButtons?: boolean;
}): { html: string; replyMarkup?: Record<string, unknown> } {
  const { orgName, product, validation, exchangeRate, includeButtons = true } = params;
  const retailUSD = Number(product.priceUSD ?? product.price ?? 0);
  const pricingType = product.pricingType || 'usd_anchored';
  const fixedBs = Number(product.fixedPriceBs || 0);
  const retailBs =
    pricingType === 'fixed_bs' && fixedBs > 0
      ? fixedBs
      : Number((retailUSD * exchangeRate).toFixed(2));
  const retailBsStr = retailBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const wholesaleUSD =
    typeof product.wholesalePrice === 'number' && product.wholesalePrice > 0
      ? Number(product.wholesalePrice)
      : null;
  const wholesaleBsStr = wholesaleUSD
    ? Number((wholesaleUSD * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    : '';

  const stockVal = Number(product.currentStock ?? product.stock ?? 0);
  const unit = String(product.unit || 'und.');
  const displayCode = validation.code || String(product.barcode || product.code || '');

  const html =
    `🏷️ <b>${escapeHtml(String(product.name))}</b> — ${escapeHtml(orgName)}\n` +
    (displayCode ? `🔢 Código (${escapeHtml(validation.format)}): <code>${escapeHtml(displayCode)}</code>\n` : '') +
    `💲 Precio detal: <b>$${retailUSD.toFixed(2)}</b> (Bs. ${retailBsStr})\n` +
    (wholesaleUSD ? `📦 Precio mayor: <b>$${wholesaleUSD.toFixed(2)}</b> (Bs. ${wholesaleBsStr})\n` : '') +
    `📊 Stock actual: <b>${stockVal} ${escapeHtml(unit)}</b>` +
    formatChecksumNoticeHtml(validation);

  if (!includeButtons) {
    return { html };
  }

  return {
    html,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: '💲 Solo ver precio', callback_data: 'bc_price' },
          { text: '➕ Sumar stock', callback_data: 'bc_stock' },
        ],
        [{ text: '🧾 Cargar a orden / cliente', callback_data: 'bc_order' }],
      ],
    },
  };
}

export function buildBarcodeProductNotFoundReply(params: {
  orgName: string;
  validation: BarcodeValidationResult;
  suggestedProductName?: string;
}): { html: string; replyMarkup: Record<string, unknown> } {
  const { orgName, validation, suggestedProductName } = params;
  const html =
    `🔍 <b>Código no registrado en ${escapeHtml(orgName)}</b>\n` +
    (validation.code
      ? `🔢 Código detectado (${escapeHtml(validation.format)}): <code>${escapeHtml(validation.code)}</code>\n`
      : '🔢 <i>No se pudieron leer dígitos claros del código</i>\n') +
    (suggestedProductName
      ? `💡 Producto sugerido: <b>${escapeHtml(suggestedProductName)}</b>\n`
      : '') +
    formatChecksumNoticeHtml(validation) +
    `\n¿Deseas dar de alta este producto en tu catálogo?`;

  return {
    html,
    replyMarkup: {
      inline_keyboard: [[{ text: '🆕 Crear producto', callback_data: 'bc_create' }]],
    },
  };
}

export function accumulateProductIntoOpenOrder(params: {
  order: TelegramOpenOrder;
  product: any;
  quantity: number;
  exchangeRate: number;
  forcePriceUSD?: number;
}): TelegramOpenOrder {
  const { order, product, quantity, exchangeRate, forcePriceUSD } = params;
  const qty = Math.max(0.01, Number(quantity || 1));
  const rate = Number(order.exchangeRate) > 0 ? Number(order.exchangeRate) : exchangeRate;

  let pricingType: 'usd_anchored' | 'fixed_bs' = product.pricingType === 'fixed_bs' ? 'fixed_bs' : 'usd_anchored';
  let fixedPriceBs = Number(product.fixedPriceBs || 0);
  let unitPriceUSD = 0;

  if (typeof forcePriceUSD === 'number' && forcePriceUSD > 0) {
    pricingType = 'usd_anchored';
    fixedPriceBs = 0;
    unitPriceUSD = Number(forcePriceUSD.toFixed(2));
  } else if (
    order.isWholesale &&
    typeof product.wholesalePrice === 'number' &&
    product.wholesalePrice > 0
  ) {
    pricingType = 'usd_anchored';
    fixedPriceBs = 0;
    unitPriceUSD = Number(product.wholesalePrice);
  } else {
    unitPriceUSD = Number(product.priceUSD ?? product.price ?? 0);
  }

  const nextItems = order.items.map((it) => ({ ...it }));
  const existingIdx = nextItems.findIndex((it) => it.productId === product.id);

  if (existingIdx >= 0) {
    const updatedQty = Number((nextItems[existingIdx].quantity + qty).toFixed(2));
    const subBs =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((fixedPriceBs * updatedQty).toFixed(2))
        : Number((unitPriceUSD * updatedQty * rate).toFixed(2));
    const subUSD =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((subBs / rate).toFixed(2))
        : Number((unitPriceUSD * updatedQty).toFixed(2));
    nextItems[existingIdx] = {
      ...nextItems[existingIdx],
      quantity: updatedQty,
      priceUSD: unitPriceUSD,
      subtotalUSD: subUSD,
      subtotalBs: subBs,
      pricingType,
      ...(fixedPriceBs > 0 ? { fixedPriceBs } : {}),
    };
  } else {
    const subBs =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((fixedPriceBs * qty).toFixed(2))
        : Number((unitPriceUSD * qty * rate).toFixed(2));
    const subUSD =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((subBs / rate).toFixed(2))
        : Number((unitPriceUSD * qty).toFixed(2));
    nextItems.push({
      productId: product.id,
      productName: String(product.name || 'Producto'),
      productCode: String(product.code || ''),
      ...(product.barcode ? { barcode: String(product.barcode) } : {}),
      quantity: qty,
      unit: String(product.unit || 'und.'),
      priceUSD: unitPriceUSD,
      subtotalUSD: subUSD,
      subtotalBs: subBs,
      pricingType,
      ...(fixedPriceBs > 0 ? { fixedPriceBs } : {}),
    });
  }

  return {
    ...order,
    items: nextItems,
    updatedAt: new Date().toISOString(),
  };
}

export function formatOpenOrderSummaryReply(
  orgName: string,
  order: TelegramOpenOrder,
  lastAddedLabel?: string,
  extraNoticeHtml = ''
): { html: string; replyMarkup: Record<string, unknown> } {
  const totalUSD = Number(order.items.reduce((acc, it) => acc + Number(it.subtotalUSD || 0), 0).toFixed(2));
  const totalBs = Number(order.items.reduce((acc, it) => acc + Number(it.subtotalBs || 0), 0).toFixed(2));
  const totalBsStr = totalBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const itemLines =
    order.items.length > 0
      ? order.items
          .map(
            (it, i) =>
              `${i + 1}. ${it.quantity} ${escapeHtml(it.unit)} <b>${escapeHtml(it.productName)}</b> — $${it.subtotalUSD.toFixed(2)}`
          )
          .join('\n')
      : '• <i>Sin productos agregados todavía</i>';

  const modeTag = order.isFiado ? 'Fiado' : 'Contado';
  const html =
    `🧾 <b>Orden abierta (${modeTag}) — ${escapeHtml(orgName)}</b>\n` +
    `👤 Cliente: <b>${escapeHtml(order.customerName)}</b>` +
    (order.isWholesale ? ' 🏷️ <i>Mayorista</i>' : '') +
    `\n` +
    (lastAddedLabel ? `✅ Agregado: <b>${escapeHtml(lastAddedLabel)}</b>\n` : '') +
    extraNoticeHtml +
    `\n📋 <b>Acumulado actual:</b>\n${itemLines}\n\n` +
    `💰 Subtotal: <b>$${totalUSD.toFixed(2)}</b> (Bs. ${totalBsStr})\n\n` +
    `<b>¿Eso es todo?</b>`;

  return {
    html,
    replyMarkup: {
      inline_keyboard: [
        [{ text: '✅ Cerrar y crear ticket', callback_data: 'ord_close' }],
        [
          { text: '➕ Seguir agregando', callback_data: 'ord_continue' },
          { text: '❌ Cancelar orden', callback_data: 'ord_cancel' },
        ],
      ],
    },
  };
}

export function parseQuickCreateProductReply(
  rawText: string,
  exchangeRate: number
): { name: string; priceUSD: number; stock: number } | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed || trimmed.length < 2) return null;

  let priceUSD = 0;
  let working = trimmed;

  const usdMatch =
    working.match(/\$\s*(\d+(?:[.,]\d+)?)/) ||
    working.match(/(\d+(?:[.,]\d+)?)\s*(?:\$|usd|dolares?|dolar)\b/i);
  if (usdMatch?.[1]) {
    priceUSD = parseLocalizedNumber(usdMatch[1]);
    working = working.replace(usdMatch[0], ' ');
  } else {
    const bsMatch = working.match(/(\d+(?:[.,]\d+)?)\s*(?:bs\.?|bolivares?)\b/i);
    if (bsMatch?.[1] && exchangeRate > 0) {
      priceUSD = Number((parseLocalizedNumber(bsMatch[1]) / exchangeRate).toFixed(2));
      working = working.replace(bsMatch[0], ' ');
    }
  }

  let stock = 1;
  const stockMatch = working.match(
    /(?:,\s*|\s+)(\d+(?:[.,]\d+)?)\s*(?:uds?|unidades?|und\.?|bolsitas?|bolsas?|paq\.?|stock)\b/i
  );
  if (stockMatch?.[1]) {
    stock = Math.max(0, Math.round(parseLocalizedNumber(stockMatch[1])));
    working = working.replace(stockMatch[0], ' ');
  } else {
    const trailingNum = working.match(/[,\s]+(\d+)\s*$/);
    if (trailingNum?.[1] && priceUSD > 0) {
      stock = Math.max(0, Number(trailingNum[1]));
      working = working.slice(0, trailingNum.index).trim();
    }
  }

  const name = working
    .replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!name) return null;
  return {
    name,
    priceUSD: Number(priceUSD.toFixed(2)),
    stock,
  };
}

export async function commitOpenOrderToSingleTicket(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  order: TelegramOpenOrder;
  products: any[];
  customers: any[];
  sales: any[];
  settings: any;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    adminDb,
    chatId,
    chatIdStr,
    orgId,
    orgName,
    order,
    products,
    customers,
    sales,
    settings,
    senderLabel,
    botToken,
  } = params;

  const orderDocRef = adminDb.collection('telegram_open_orders').doc(`${orgId}_${chatIdStr}`);
  if (!order.items || order.items.length === 0) {
    await sendTelegramMessage(
      chatId,
      `ℹ️ La orden de <b>${escapeHtml(order.customerName)}</b> aún no tiene productos.\nEnvía una foto de código de barras o escribe un producto para agregarlo.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: false, intent: 'open_order_empty', orgId } };
  }

  const exchangeRate = Number(settings?.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : order.exchangeRate || 877.9;
  const batch = adminDb.batch();
  const nowIso = new Date().toISOString();

  let totalUSD = 0;
  let totalBs = 0;
  const finalItems: OpenOrderItem[] = [];

  for (const item of order.items) {
    const matched = products.find((p) => p.id === item.productId);
    const qty = Math.max(0.01, Number(item.quantity || 1));
    const unitPriceUSD = Number(item.priceUSD || 0);
    const pricingType = item.pricingType || matched?.pricingType || 'usd_anchored';
    const fixedPriceBs = Number(item.fixedPriceBs ?? matched?.fixedPriceBs ?? 0);
    const subBs =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((fixedPriceBs * qty).toFixed(2))
        : Number((unitPriceUSD * qty * exchangeRate).toFixed(2));
    const subUSD =
      pricingType === 'fixed_bs' && fixedPriceBs > 0
        ? Number((subBs / exchangeRate).toFixed(2))
        : Number((unitPriceUSD * qty).toFixed(2));

    totalUSD += subUSD;
    totalBs += subBs;
    finalItems.push({
      ...item,
      quantity: qty,
      subtotalUSD: subUSD,
      subtotalBs: subBs,
    });

    if (matched) {
      const prevStock = Number(matched.currentStock ?? matched.stock ?? 0);
      const nextStock = Math.max(0, Number((prevStock - qty).toFixed(2)));
      batch.update(adminDb.collection('products').doc(matched.id), {
        currentStock: nextStock,
        stock: nextStock,
        updatedAt: nowIso,
      });
    }
  }

  totalUSD = Number(totalUSD.toFixed(2));
  totalBs = Number(totalBs.toFixed(2));

  let maxTicket = 0;
  sales.forEach((s) => {
    const t = Number(s?.ticketNumber || 0);
    if (t > maxTicket) maxTicket = t;
  });
  const nextTicketNumber = maxTicket + 1;
  const saleId = `sale-${Date.now()}`;
  const timeStr = new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

  const matchedCustomer =
    (order.customerId ? customers.find((c) => c.id === order.customerId) : undefined) ||
    (order.customerName !== 'Consumidor Final'
      ? customers.find(
          (c) => normalizeCustomerName(String(c.name || '')) === normalizeCustomerName(order.customerName)
        )
      : undefined);

  let customerId = matchedCustomer?.id || order.customerId;
  const customerName = matchedCustomer?.name || order.customerName || 'Consumidor Final';
  let newDebtUSD = 0;

  if (order.isFiado) {
    if (!matchedCustomer) {
      customerId = `cust-${Date.now()}`;
      newDebtUSD = totalUSD;
      batch.set(adminDb.collection('customers').doc(customerId), {
        id: customerId,
        organization_id: orgId,
        name: customerName,
        phone: '',
        address: 'Registrado vía Telegram',
        creditLimitUSD: 100,
        currentDebtUSD: newDebtUSD,
        lastPurchaseDate: 'Hoy',
        status: 'al_dia',
        priceTier: order.isWholesale ? 'wholesale' : 'retail',
        updatedAt: nowIso,
      });
    } else {
      customerId = matchedCustomer.id;
      const prevDebt = Number(matchedCustomer.currentDebtUSD || 0);
      newDebtUSD = Number((prevDebt + totalUSD).toFixed(2));
      batch.update(adminDb.collection('customers').doc(customerId), {
        currentDebtUSD: newDebtUSD,
        lastPurchaseDate: 'Hoy',
        updatedAt: nowIso,
      });
    }

    const ledgerId = `ledger-${Date.now()}`;
    batch.set(adminDb.collection('ledger_entries').doc(ledgerId), {
      id: ledgerId,
      organization_id: orgId,
      customerId,
      customerName,
      date: 'Hoy',
      time: timeStr,
      type: 'fiado',
      amountUSD: totalUSD,
      amountBs: totalBs,
      exchangeRate,
      paymentMethod: 'fiado',
      details: finalItems.map((i) => `${i.quantity}x ${i.productName}`).join(', '),
      ticketNumber: nextTicketNumber,
      previousDebtUSD: Number((newDebtUSD - totalUSD).toFixed(2)),
      newDebtUSD,
    });
  }

  const orderType: 'wholesale' | 'retail' =
    order.isWholesale || matchedCustomer?.priceTier === 'wholesale' ? 'wholesale' : 'retail';

  const savedSaleObj = {
    id: saleId,
    organization_id: orgId,
    ticketNumber: nextTicketNumber,
    date: 'Hoy',
    time: timeStr,
    customerName,
    ...(customerId ? { customerId } : {}),
    items: finalItems,
    totalUSD,
    totalBs,
    exchangeRate,
    paymentMethod: order.isFiado ? 'fiado' : 'efectivo_usd',
    status: order.isFiado ? 'fiado' : 'saldada',
    orderType,
    notes: `Orden cerrada vía Telegram (${senderLabel})`,
    cashier: `Telegram: ${senderLabel}`,
    createdAt: nowIso,
    source: 'telegram_open_order',
    telegramChatId: chatIdStr,
  };

  batch.set(adminDb.collection('sales').doc(saleId), savedSaleObj);
  batch.delete(orderDocRef);
  await batch.commit();

  const itemsLines = finalItems
    .map(
      (i) =>
        `• ${i.quantity} ${escapeHtml(i.unit)} <b>${escapeHtml(i.productName)}</b> ($${i.subtotalUSD.toFixed(2)})`
    )
    .join('\n');
  const totalBsStr = totalBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  let receipt =
    `✅ <b>${order.isFiado ? 'Orden cerrada como Fiado' : 'Ticket generado'} en ${escapeHtml(orgName)}</b>\n` +
    (orderType === 'wholesale' ? `🏷️ <b>Pedido al Mayor / Revendedor</b>\n` : '') +
    `${itemsLines}\n` +
    `💰 Total: <b>$${totalUSD.toFixed(2)}</b> (Bs. ${totalBsStr})`;

  if (order.isFiado) {
    receipt += `\n👤 Cliente: <b>${escapeHtml(customerName)}</b> (Saldo: $${newDebtUSD.toFixed(2)})`;
  } else if (customerName !== 'Consumidor Final') {
    receipt += `\n👤 Cliente: <b>${escapeHtml(customerName)}</b>`;
  }
  receipt += `\n🧾 Ticket #${nextTicketNumber} • Por: ${escapeHtml(senderLabel)}`;

  await sendTelegramMessage(chatId, receipt, undefined, botToken);

  if (orderType === 'wholesale') {
    const forwardableNote = formatForwardableOrderNote({
      orgId,
      orgName,
      sale: savedSaleObj,
      settings,
      exchangeRate,
    });
    await sendTelegramMessage(chatId, forwardableNote, undefined, botToken);
  }

  return {
    status: 200,
    body: {
      ok: true,
      intent: 'open_order_closed',
      orgId,
      saleId,
      ticketNumber: nextTicketNumber,
      itemsCount: finalItems.length,
      totalUSD,
      totalBs,
    },
  };
}

export async function handleBarcodeScanOutcome(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  validation: BarcodeValidationResult;
  products: any[];
  exchangeRate: number;
  openOrder?: TelegramOpenOrder | null;
  captionQty?: number;
  suggestedProductName?: string;
  suggestedPriceUSD?: number;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    adminDb,
    chatId,
    chatIdStr,
    orgId,
    orgName,
    validation,
    products,
    exchangeRate,
    openOrder,
    captionQty = 1,
    suggestedProductName,
    suggestedPriceUSD,
    senderLabel,
    botToken,
  } = params;

  const matched = validation.code ? findProductByBarcode(products, validation.code) : undefined;
  const nowIso = new Date().toISOString();

  // If there is an active open order AND the scanned product exists, accumulate into the single open order!
  if (openOrder && openOrder.orgId === orgId && openOrder.status === 'open' && matched) {
    const qtyToAdd = captionQty > 0 ? captionQty : 1;
    const updatedOrder = accumulateProductIntoOpenOrder({
      order: openOrder,
      product: matched,
      quantity: qtyToAdd,
      exchangeRate,
    });
    await adminDb.collection('telegram_open_orders').doc(`${orgId}_${chatIdStr}`).set(updatedOrder);

    const addedLabel = `${qtyToAdd} ${matched.unit || 'und.'} ${matched.name}`;
    const checksumNotice = formatChecksumNoticeHtml(validation);
    const { html, replyMarkup } = formatOpenOrderSummaryReply(
      orgName,
      updatedOrder,
      addedLabel,
      checksumNotice ? `${checksumNotice}\n` : ''
    );
    await sendTelegramMessage(chatId, html, replyMarkup, botToken);

    return {
      status: 200,
      body: {
        ok: true,
        intent: 'open_order_item_added',
        orgId,
        orderId: updatedOrder.id,
        productId: matched.id,
        barcode: validation.code,
        itemsCount: updatedOrder.items.length,
      },
    };
  }

  // Otherwise store scan context strictly scoped by orgId & chatIdStr and show contextual buttons
  const scanContext: PendingBarcodeScanContext = {
    orgId,
    chatId: chatIdStr,
    barcode: validation.code,
    barcodeFormat: validation.format,
    checksumValid: validation.checksumValid,
    confidence: validation.confidence,
    needsManualReview: validation.needsManualReview,
    ...(validation.reason ? { reason: validation.reason } : {}),
    ...(matched ? { matchedProductId: matched.id, matchedProductName: matched.name } : {}),
    ...(suggestedProductName ? { suggestedProductName } : {}),
    ...(suggestedPriceUSD && suggestedPriceUSD > 0 ? { suggestedPriceUSD } : {}),
    pendingAction: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await adminDb.collection('telegram_barcode_scans').doc(`${orgId}_${chatIdStr}`).set(scanContext);

  if (matched) {
    const { html, replyMarkup } = buildBarcodeProductFoundReply({
      orgName,
      product: matched,
      validation,
      exchangeRate,
      includeButtons: true,
    });
    await sendTelegramMessage(chatId, html, replyMarkup, botToken);
    return {
      status: 200,
      body: {
        ok: true,
        intent: 'barcode_menu_found',
        orgId,
        productId: matched.id,
        barcode: validation.code,
        needsManualReview: validation.needsManualReview,
      },
    };
  }

  const { html, replyMarkup } = buildBarcodeProductNotFoundReply({
    orgName,
    validation,
    suggestedProductName,
  });
  await sendTelegramMessage(chatId, html, replyMarkup, botToken);
  return {
    status: 200,
    body: {
      ok: true,
      intent: 'barcode_menu_not_found',
      orgId,
      barcode: validation.code,
      needsManualReview: validation.needsManualReview,
      senderLabel,
    },
  };
}

export async function handleBarcodeCallbackAction(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  callbackData: string;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { adminDb, chatId, chatIdStr, orgId, orgName, callbackData, senderLabel, botToken } = params;
  const scanRef = adminDb.collection('telegram_barcode_scans').doc(`${orgId}_${chatIdStr}`);
  const scanSnap = await scanRef.get();

  if (!scanSnap.exists || scanSnap.data()?.orgId !== orgId) {
    await sendTelegramMessage(
      chatId,
      'ℹ️ No hay un código escaneado reciente. Envía nuevamente la foto del código de barras.',
      undefined,
      botToken
    );
    return { status: 200, body: { ok: false, intent: 'barcode_callback', reason: 'no_scan_context' } };
  }

  const scan = scanSnap.data() as PendingBarcodeScanContext;
  const [productsSnap, settingsSnap, customersSnap] = await Promise.all([
    adminDb.collection('products').where('organization_id', '==', orgId).get(),
    adminDb.collection('settings').doc(orgId).get(),
    adminDb.collection('customers').where('organization_id', '==', orgId).get(),
  ]);
  const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
  const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
  const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
  const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
  const nowIso = new Date().toISOString();

  const matchedProd =
    (scan.matchedProductId ? products.find((p) => p.id === scan.matchedProductId) : undefined) ||
    (scan.barcode ? findProductByBarcode(products, scan.barcode) : undefined);

  const validation: BarcodeValidationResult = {
    code: scan.barcode,
    format: scan.barcodeFormat || 'OTHER',
    checksumValid: scan.checksumValid ?? null,
    confidence: scan.confidence || 'high',
    needsManualReview: Boolean(scan.needsManualReview),
    ...(scan.reason ? { reason: scan.reason } : {}),
  };

  if (callbackData === 'bc_price') {
    if (!matchedProd) {
      await sendTelegramMessage(chatId, '❌ Ese producto ya no está en el catálogo.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: 'bc_price', reason: 'not_found' } };
    }
    await scanRef.set({ pendingAction: null, updatedAt: nowIso }, { merge: true });
    const { html } = buildBarcodeProductFoundReply({
      orgName,
      product: matchedProd,
      validation,
      exchangeRate,
      includeButtons: false,
    });
    await sendTelegramMessage(chatId, html, undefined, botToken);
    return { status: 200, body: { ok: true, intent: 'bc_price', orgId, productId: matchedProd.id } };
  }

  if (callbackData === 'bc_stock') {
    if (!matchedProd) {
      await sendTelegramMessage(chatId, '❌ Ese producto aún no existe en el catálogo.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: 'bc_stock', reason: 'not_found' } };
    }
    await scanRef.set({ pendingAction: 'awaiting_stock_qty', updatedAt: nowIso }, { merge: true });
    const curr = Number(matchedProd.currentStock ?? matchedProd.stock ?? 0);
    await sendTelegramMessage(
      chatId,
      `📦 <b>Sumar stock — ${escapeHtml(matchedProd.name)}</b>\n` +
        `Stock actual: <b>${curr} ${escapeHtml(matchedProd.unit || 'und.')}</b>\n\n` +
        `Escribe cuántas unidades deseas sumar (ej. <code>12</code>) o elige una opción rápida:`,
      {
        inline_keyboard: [
          [
            { text: '+1', callback_data: 'bc_qty:1' },
            { text: '+6', callback_data: 'bc_qty:6' },
            { text: '+12', callback_data: 'bc_qty:12' },
            { text: '+24', callback_data: 'bc_qty:24' },
          ],
        ],
      },
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'bc_stock_prompt', orgId, productId: matchedProd.id } };
  }

  if (callbackData.startsWith('bc_qty:')) {
    const qtyVal = Number(callbackData.split(':')[1] || 0);
    if (!matchedProd || !Number.isFinite(qtyVal) || qtyVal <= 0) {
      await sendTelegramMessage(chatId, '⚠️ Cantidad inválida o producto no encontrado.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: 'bc_qty', reason: 'invalid' } };
    }
    const prevStock = Number(matchedProd.currentStock ?? matchedProd.stock ?? 0);
    const nextStock = Number((prevStock + qtyVal).toFixed(2));
    await adminDb.collection('products').doc(matchedProd.id).update({
      currentStock: nextStock,
      stock: nextStock,
      updatedAt: nowIso,
    });
    await scanRef.set({ pendingAction: null, updatedAt: nowIso }, { merge: true });
    await sendTelegramMessage(
      chatId,
      `📦 <b>Stock actualizado en ${escapeHtml(orgName)}</b>\n` +
        `• <b>${escapeHtml(matchedProd.name)}</b>: +${qtyVal} ${escapeHtml(matchedProd.unit || 'und.')}\n` +
        `• Stock: ${prevStock} → <b>${nextStock}</b>\n` +
        `👤 Por: ${escapeHtml(senderLabel)}`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'bc_stock_added', orgId, productId: matchedProd.id, qtyAdded: qtyVal } };
  }

  if (callbackData === 'bc_order') {
    if (!matchedProd) {
      await sendTelegramMessage(chatId, '❌ Ese producto aún no existe en el catálogo.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: 'bc_order', reason: 'not_found' } };
    }
    await scanRef.set({ pendingAction: 'awaiting_order_customer', updatedAt: nowIso }, { merge: true });

    const keyboardRows: Array<Array<{ text: string; callback_data: string }>> = [
      [{ text: '💵 Consumidor Final (Contado)', callback_data: 'ord_open_walkin' }],
    ];
    for (const c of customers.slice(0, 6)) {
      const cb = `ord_open_cust:${c.id}`;
      if (Buffer.byteLength(cb, 'utf8') <= 64) {
        keyboardRows.push([
          {
            text: `👤 ${String(c.name)}${c.priceTier === 'wholesale' ? ' (Mayor)' : ''}`,
            callback_data: cb,
          },
        ]);
      }
    }

    await sendTelegramMessage(
      chatId,
      `🧾 <b>Cargar ${escapeHtml(matchedProd.name)} a orden / cliente</b>\n\n` +
        `Selecciona un cliente o escribe el nombre (ej. <i>Pedro</i>):`,
      { inline_keyboard: keyboardRows },
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'bc_order_prompt', orgId, productId: matchedProd.id } };
  }

  if (callbackData === 'bc_create') {
    await scanRef.set({ pendingAction: 'awaiting_create_details', updatedAt: nowIso }, { merge: true });
    const suggestedHint = scan.suggestedProductName || 'Harina PAN 1kg';
    await sendTelegramMessage(
      chatId,
      `🆕 <b>Crear producto con código <code>${escapeHtml(scan.barcode || 'N/A')}</code></b>\n` +
        formatChecksumNoticeHtml(validation) +
        `\nEscribe el nombre, precio en $ (o Bs) y stock inicial:\n` +
        `• Ejemplo: <i>${escapeHtml(suggestedHint)}, $1.35, 20 uds</i>`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'bc_create_prompt', orgId, barcode: scan.barcode } };
  }

  return { status: 200, body: { ok: false, intent: 'barcode_unknown_callback' } };
}

export async function handleOpenOrderCallbackAction(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  callbackData: string;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { adminDb, chatId, chatIdStr, orgId, orgName, callbackData, senderLabel, botToken } = params;
  const orderRef = adminDb.collection('telegram_open_orders').doc(`${orgId}_${chatIdStr}`);
  const nowIso = new Date().toISOString();

  // Opening a new order from bc_order inline buttons
  if (callbackData === 'ord_open_walkin' || callbackData.startsWith('ord_open_cust:')) {
    const [scanSnap, productsSnap, settingsSnap, customersSnap] = await Promise.all([
      adminDb.collection('telegram_barcode_scans').doc(`${orgId}_${chatIdStr}`).get(),
      adminDb.collection('products').where('organization_id', '==', orgId).get(),
      adminDb.collection('settings').doc(orgId).get(),
      adminDb.collection('customers').where('organization_id', '==', orgId).get(),
    ]);
    const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
    const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;

    const targetCustId = callbackData.startsWith('ord_open_cust:') ? callbackData.split(':')[1] : '';
    const cust = targetCustId ? customers.find((c) => c.id === targetCustId) : undefined;

    let order: TelegramOpenOrder = {
      id: `${orgId}_${chatIdStr}`,
      orgId,
      chatId: chatIdStr,
      ...(cust ? { customerId: cust.id } : {}),
      customerName: cust ? String(cust.name) : 'Consumidor Final',
      isFiado: Boolean(cust),
      isWholesale: cust?.priceTier === 'wholesale',
      status: 'open',
      items: [],
      exchangeRate,
      senderLabel,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    let addedLabel: string | undefined;
    if (scanSnap.exists && scanSnap.data()?.orgId === orgId) {
      const scan = scanSnap.data() as PendingBarcodeScanContext;
      const prod =
        (scan.matchedProductId ? products.find((p) => p.id === scan.matchedProductId) : undefined) ||
        (scan.barcode ? findProductByBarcode(products, scan.barcode) : undefined);
      if (prod) {
        order = accumulateProductIntoOpenOrder({
          order,
          product: prod,
          quantity: 1,
          exchangeRate,
        });
        addedLabel = `1 ${prod.unit || 'und.'} ${prod.name}`;
      }
      await scanSnap.ref.set({ pendingAction: null, updatedAt: nowIso }, { merge: true });
    }

    await orderRef.set(order);
    const { html, replyMarkup } = formatOpenOrderSummaryReply(orgName, order, addedLabel);
    await sendTelegramMessage(chatId, html, replyMarkup, botToken);
    return {
      status: 200,
      body: { ok: true, intent: 'open_order_started', orgId, customerName: order.customerName, itemsCount: order.items.length },
    };
  }

  const orderSnap = await orderRef.get();
  if (!orderSnap.exists || orderSnap.data()?.orgId !== orgId) {
    await sendTelegramMessage(chatId, 'ℹ️ No hay ninguna orden abierta en este momento.', undefined, botToken);
    return { status: 200, body: { ok: true, intent: 'open_order_none', orgId } };
  }
  const order = orderSnap.data() as TelegramOpenOrder;

  if (callbackData === 'ord_cancel') {
    await orderRef.delete();
    await sendTelegramMessage(
      chatId,
      `🗑️ Orden de <b>${escapeHtml(order.customerName)}</b> cancelada en <b>${escapeHtml(orgName)}</b>. No se creó ningún ticket ni se modificó el inventario.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'open_order_cancelled', orgId } };
  }

  if (callbackData === 'ord_continue') {
    await sendTelegramMessage(
      chatId,
      `👍 La orden de <b>${escapeHtml(order.customerName)}</b> sigue abierta (${order.items.length} ítem(s)).\nEnvía otra foto de código de barras o escribe el siguiente producto.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'open_order_continue', orgId } };
  }

  if (callbackData === 'ord_close') {
    const [productsSnap, customersSnap, salesSnap, settingsSnap] = await Promise.all([
      adminDb.collection('products').where('organization_id', '==', orgId).get(),
      adminDb.collection('customers').where('organization_id', '==', orgId).get(),
      adminDb.collection('sales').where('organization_id', '==', orgId).get(),
      adminDb.collection('settings').doc(orgId).get(),
    ]);
    return await commitOpenOrderToSingleTicket({
      adminDb,
      chatId,
      chatIdStr,
      orgId,
      orgName,
      order,
      products: productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })),
      customers: customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })),
      sales: salesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })),
      settings: settingsSnap.exists ? (settingsSnap.data() as any) : {},
      senderLabel,
      botToken,
    });
  }

  return { status: 200, body: { ok: false, intent: 'open_order_unknown_callback' } };
}

// ---------------------------------------------------------------------------
// REGISTRAR ABONO / PAGO DE DEUDA POR CLIENTE
// ---------------------------------------------------------------------------

export async function registerDebtPayment(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  rawText: string;
  customers: any[];
  sales: any[];
  ledgerEntries: any[];
  exchangeRate: number;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const {
    adminDb,
    chatId,
    chatIdStr,
    orgId,
    orgName,
    rawText,
    customers,
    sales,
    ledgerEntries,
    exchangeRate,
    senderLabel,
    botToken,
  } = params;

  const cmd = parseDebtPaymentCommand(rawText, exchangeRate);
  if (!cmd) {
    await sendTelegramMessage(
      chatId,
      `⚠️ No pude identificar el cliente o monto del pago en: <i>"${escapeHtml(rawText)}"</i>.\n\nEjemplos:\n• <i>Abono de Pedro $10 en efectivo</i>\n• <i>María pagó 500 bs de su fiado</i>\n• <i>Belkis Quintero pagó su deuda por pago móvil ref 2205</i>`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: false, intent: 'debt_payment', reason: 'invalid_command' } };
  }

  const matches = findMatchingCustomers(cmd.customerName, customers, sales, ledgerEntries);

  if (matches.length === 0) {
    const debtors = customers
      .filter((c) => Number(c.currentDebtUSD || 0) > 0)
      .sort((a, b) => Number(b.currentDebtUSD || 0) - Number(a.currentDebtUSD || 0))
      .slice(0, 5);

    let notFoundMsg = `🔍 No encontré ningún cliente llamado <i>"${escapeHtml(cmd.customerName)}"</i> en <b>${escapeHtml(orgName)}</b>.`;
    if (debtors.length > 0) {
      const suggestions = debtors
        .map((d) => `• <b>${escapeHtml(d.name)}</b> — $${Number(d.currentDebtUSD || 0).toFixed(2)}`)
        .join('\n');
      notFoundMsg += `\n\nClientes con saldo pendiente:\n${suggestions}`;
    }
    await sendTelegramMessage(chatId, notFoundMsg, undefined, botToken);
    return { status: 200, body: { ok: false, intent: 'debt_payment', matches: 0 } };
  }

  const top = matches[0];
  const second = matches[1];
  const isAmbiguous = Boolean(second && top.score < 95 && top.score - second.score < 15);

  if (isAmbiguous) {
    const listLines = matches.slice(0, 5).map((m) => {
      const usd = Number(m.currentDebtUSD || 0);
      const bsStr = Number((usd * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      return `• <b>${escapeHtml(m.name)}</b>: <b>$${usd.toFixed(2)}</b> (Bs. ${bsStr})`;
    });
    await sendTelegramMessage(
      chatId,
      `👥 Encontré varios clientes parecidos a <i>"${escapeHtml(cmd.customerName)}"</i> en <b>${escapeHtml(orgName)}</b>:\n${listLines.join('\n')}\n\nIndica el nombre completo para registrar el abono.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'debt_payment', ambiguous: true, matches: matches.length } };
  }

  const prevDebtUSD = Number((top.currentDebtUSD || 0).toFixed(2));
  if (prevDebtUSD <= 0) {
    await sendTelegramMessage(
      chatId,
      `✅ <b>${escapeHtml(top.name)}</b> ya está al día en <b>${escapeHtml(orgName)}</b> (Saldo pendiente: <b>$0.00</b>).`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'debt_payment', alreadySettled: true, customerName: top.name } };
  }

  let paidUSD = 0;
  let paidBs = 0;

  if (cmd.isFullSettlement || (cmd.amountUSD === undefined && cmd.amountBs === undefined)) {
    paidUSD = prevDebtUSD;
    paidBs = Number((paidUSD * exchangeRate).toFixed(2));
  } else if (cmd.amountBs !== undefined) {
    paidBs = Number(cmd.amountBs.toFixed(2));
    paidUSD = Number((paidBs / exchangeRate).toFixed(2));
  } else {
    paidUSD = Number((cmd.amountUSD || 0).toFixed(2));
    paidBs = Number((paidUSD * exchangeRate).toFixed(2));
  }

  if (paidUSD <= 0) {
    await sendTelegramMessage(
      chatId,
      `⚠️ El monto del abono para <b>${escapeHtml(top.name)}</b> debe ser mayor a $0.00.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: false, intent: 'debt_payment', reason: 'zero_amount' } };
  }

  const newDebtUSD = Math.max(0, Number((prevDebtUSD - paidUSD).toFixed(2)));
  const newDebtBs = Number((newDebtUSD * exchangeRate).toFixed(2));
  const nowIso = new Date().toISOString();
  const nowDate = new Date();
  const timeStr = nowDate.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

  const batch = adminDb.batch();
  let customerId = top.id;

  if (top.hasCustomerDoc && customerId) {
    batch.update(adminDb.collection('customers').doc(customerId), {
      currentDebtUSD: newDebtUSD,
      ...(newDebtUSD <= 0 ? { status: 'al_dia' } : {}),
      updatedAt: nowIso,
    });
  } else {
    customerId = `cust-${Date.now()}`;
    batch.set(adminDb.collection('customers').doc(customerId), {
      id: customerId,
      organization_id: orgId,
      name: top.name,
      phone: '',
      address: 'Registrado vía Telegram',
      creditLimitUSD: 100,
      currentDebtUSD: newDebtUSD,
      lastPurchaseDate: 'Hoy',
      status: newDebtUSD <= 0 ? 'al_dia' : 'aviso',
      priceTier: 'retail',
      updatedAt: nowIso,
    });
  }

  const ledgerId = `led-${Date.now()}`;
  const refLabel = cmd.reference || 'Abono vía Telegram';
  batch.set(adminDb.collection('ledger_entries').doc(ledgerId), {
    id: ledgerId,
    organization_id: orgId,
    customerId,
    customerName: top.name,
    date: 'Hoy',
    time: timeStr,
    type: 'abono',
    amountUSD: paidUSD,
    amountBs: paidBs,
    exchangeRate,
    paymentMethod: cmd.paymentMethod,
    reference: refLabel,
    details: `Abono registrado vía Telegram (${cmd.paymentMethod}${cmd.reference ? ` • Ref: ${cmd.reference}` : ''}) — Por: ${senderLabel}`,
    previousDebtUSD: prevDebtUSD,
    newDebtUSD,
    createdAt: nowIso,
    source: 'telegram',
    telegramChatId: chatIdStr,
  });

  await batch.commit();

  const paidBsStr = paidBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const newDebtBsStr = newDebtBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  let replyHtml =
    `💵 <b>${newDebtUSD <= 0 ? 'Deuda saldada' : 'Abono registrado'} en ${escapeHtml(orgName)}</b>\n` +
    `👤 Cliente: <b>${escapeHtml(top.name)}</b>\n` +
    `💰 Monto abonado: <b>$${paidUSD.toFixed(2)}</b> (Bs. ${paidBsStr})\n` +
    `💳 Método: <b>${escapeHtml(cmd.paymentMethod)}</b>`;

  if (cmd.reference) {
    replyHtml += `\n🔢 Referencia: <code>${escapeHtml(cmd.reference)}</code>`;
  }

  replyHtml +=
    `\n📊 Saldo anterior: $${prevDebtUSD.toFixed(2)} → <b>Saldo restante: $${newDebtUSD.toFixed(2)}</b> (Bs. ${newDebtBsStr})` +
    (newDebtUSD <= 0 ? ' ✅ <i>Al día</i>' : '') +
    `\n🧾 Registrado por: ${escapeHtml(senderLabel)}`;

  await sendTelegramMessage(chatId, replyHtml, undefined, botToken);

  return {
    status: 200,
    body: {
      ok: true,
      intent: 'debt_payment',
      orgId,
      customerId,
      customerName: top.name,
      paidUSD,
      paidBs,
      previousDebtUSD: prevDebtUSD,
      newDebtUSD,
      paymentMethod: cmd.paymentMethod,
      ...(cmd.reference ? { reference: cmd.reference } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// CONCILIACIÓN INTERACTIVA DE PENDING PAYMENTS (PAGO MÓVIL)
// ---------------------------------------------------------------------------

export async function handlePendingPagoMovilCallback(params: {
  adminDb: Firestore;
  chatId: number | string;
  chatIdStr: string;
  orgId: string;
  orgName: string;
  callbackData: string;
  senderLabel: string;
  botToken?: string;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { adminDb, chatId, chatIdStr, orgId, orgName, callbackData, senderLabel, botToken } = params;

  const parts = callbackData.split(':');
  const action = parts[0];
  const pendingId = parts[1] || '';
  const targetCustomerIdArg = parts[2] || '';

  if (!pendingId) {
    await sendTelegramMessage(chatId, '⚠️ Referencia de pago pendiente inválida.', undefined, botToken);
    return { status: 200, body: { ok: false, intent: 'pm_callback', reason: 'missing_id' } };
  }

  const pendingRef = adminDb.collection('pending_payments').doc(pendingId);
  const pendingSnap = await pendingRef.get();

  if (!pendingSnap.exists || pendingSnap.data()?.orgId !== orgId) {
    await sendTelegramMessage(chatId, 'ℹ️ Ese pago pendiente ya no existe o pertenece a otra bodega.', undefined, botToken);
    return { status: 200, body: { ok: true, intent: 'pm_callback', reason: 'not_found' } };
  }

  const pending = pendingSnap.data() as any;
  const currentStatus = String(pending.status || '');
  if (
    currentStatus.startsWith('resolved') ||
    currentStatus === 'ignored'
  ) {
    await sendTelegramMessage(
      chatId,
      `ℹ️ Este Pago Móvil (Ref. <code>${escapeHtml(String(pending.reference || 'S/N'))}</code>) ya fue procesado anteriormente.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'pm_callback', alreadyResolved: true } };
  }

  const amountBs = Number(pending.amountBs || 0);
  const amountUSD = Number(pending.amountUSD || 0);
  const exchangeRate = Number(pending.exchangeRate) > 0 ? Number(pending.exchangeRate) : 877.9;
  const refDisplay = String(pending.reference || 'S/N');
  const bankDisplay = String(pending.bank || 'Pago Móvil');
  const dedupKey = String(pending.dedupKey || '');
  const amountBsStr = amountBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const nowIso = new Date().toISOString();
  const timeStr = new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

  // 1) Ignorar
  if (action === 'pm_ignore') {
    const batch = adminDb.batch();
    batch.update(pendingRef, {
      status: 'ignored',
      resolvedBy: senderLabel,
      resolvedAt: nowIso,
      updatedAt: nowIso,
    });
    if (dedupKey) {
      batch.set(
        adminDb.collection('pago_movil_alerts').doc(dedupKey),
        { status: 'ignored', updatedAt: nowIso },
        { merge: true }
      );
    }
    await batch.commit();
    await sendTelegramMessage(
      chatId,
      `🚫 Pago Móvil Ref. <code>${escapeHtml(refDisplay)}</code> (Bs. ${amountBsStr}) ignorado por ${escapeHtml(senderLabel)}.`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'pm_ignore', pendingId } };
  }

  // 2) Solicitar asignación a otro cliente
  if (action === 'pm_assign') {
    const customersSnap = await adminDb
      .collection('customers')
      .where('organization_id', '==', orgId)
      .get();
    const debtors = customersSnap.docs
      .map((d) => ({ id: d.id, ...(d.data() as any) }))
      .filter((c) => Number(c.currentDebtUSD || 0) > 0.005)
      .sort((a, b) => Number(b.currentDebtUSD || 0) - Number(a.currentDebtUSD || 0))
      .slice(0, 8);

    await adminDb.collection('telegram_pending_pm_assign').doc(`${orgId}_${chatIdStr}`).set({
      pendingId,
      orgId,
      createdAt: nowIso,
    });

    if (debtors.length === 0) {
      await sendTelegramMessage(
        chatId,
        `ℹ️ No hay clientes con saldo pendiente en <b>${escapeHtml(orgName)}</b>.\nPuedes registrarlo como venta de contado o escribir <code>asignar a [nombre]</code>.`,
        undefined,
        botToken
      );
      return { status: 200, body: { ok: true, intent: 'pm_assign', debtors: 0 } };
    }

    const keyboardRows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (const c of debtors) {
      const cb = `pm_pick:${pendingId}:${c.id}`;
      if (Buffer.byteLength(cb, 'utf8') <= 64) {
        keyboardRows.push([
          {
            text: `👤 ${String(c.name)} ($${Number(c.currentDebtUSD).toFixed(2)})`,
            callback_data: cb,
          },
        ]);
      }
    }
    keyboardRows.push([{ text: '💵 Venta de contado', callback_data: `pm_cash_sale:${pendingId}` }]);

    await sendTelegramMessage(
      chatId,
      `📋 <b>Asignar Pago Móvil (Bs. ${amountBsStr} / $${amountUSD.toFixed(2)})</b>\n` +
        `Ref: <code>${escapeHtml(refDisplay)}</code>\n\n` +
        `Selecciona el cliente o escribe <code>asignar a [nombre]</code>:`,
      { inline_keyboard: keyboardRows },
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'pm_assign', pendingId, options: debtors.length } };
  }

  // 3) Registrar como venta de contado
  if (action === 'pm_cash_sale') {
    const salesSnap = await adminDb
      .collection('sales')
      .where('organization_id', '==', orgId)
      .get();
    let maxTicket = 0;
    salesSnap.docs.forEach((d) => {
      const t = Number(d.data()?.ticketNumber || 0);
      if (t > maxTicket) maxTicket = t;
    });
    const nextTicketNumber = maxTicket + 1;
    const saleId = `sale-${Date.now()}`;
    const customerName = pending.senderPhone
      ? `Pago Móvil (${pending.senderPhone})`
      : 'Consumidor Final';

    const batch = adminDb.batch();
    batch.set(adminDb.collection('sales').doc(saleId), {
      id: saleId,
      organization_id: orgId,
      ticketNumber: nextTicketNumber,
      date: 'Hoy',
      time: timeStr,
      customerName,
      items: [],
      totalUSD: amountUSD,
      totalBs: amountBs,
      exchangeRate,
      paymentMethod: 'pago_movil',
      status: 'saldada',
      orderType: 'retail',
      notes: `Venta contado por Pago Móvil (${bankDisplay} • Ref: ${refDisplay})`,
      cashier: `Telegram: ${senderLabel}`,
      createdAt: nowIso,
      source: 'bank_alert',
      dedupKey,
      telegramChatId: chatIdStr,
    });

    batch.update(pendingRef, {
      status: 'resolved_cash_sale',
      saleId,
      ticketNumber: nextTicketNumber,
      resolvedBy: senderLabel,
      resolvedAt: nowIso,
      updatedAt: nowIso,
    });

    if (dedupKey) {
      batch.set(
        adminDb.collection('pago_movil_alerts').doc(dedupKey),
        { status: 'resolved_cash_sale', saleId, updatedAt: nowIso },
        { merge: true }
      );
    }
    await batch.commit();

    await sendTelegramMessage(
      chatId,
      `💵 <b>Venta de contado registrada — ${escapeHtml(orgName)}</b>\n` +
        `🧾 Ticket <b>#${nextTicketNumber}</b>\n` +
        `💰 Total: <b>$${amountUSD.toFixed(2)}</b> (Bs. ${amountBsStr})\n` +
        `🏛️ Banco: ${escapeHtml(bankDisplay)} • Ref: <code>${escapeHtml(refDisplay)}</code>\n` +
        `👤 Confirmado por: ${escapeHtml(senderLabel)}`,
      undefined,
      botToken
    );
    return { status: 200, body: { ok: true, intent: 'pm_cash_sale', pendingId, saleId, ticketNumber: nextTicketNumber } };
  }

  // 4) Saldar por redondeo / Abonar monto exacto / Asignar a cliente específico
  if (action === 'pm_settle' || action === 'pm_exact' || action === 'pm_pick') {
    const customerId =
      action === 'pm_pick'
        ? targetCustomerIdArg
        : String(pending.suggestedCustomerId || '');

    if (!customerId) {
      await sendTelegramMessage(chatId, '⚠️ No hay un cliente seleccionado para este pago.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: action, reason: 'missing_customer' } };
    }

    const custRef = adminDb.collection('customers').doc(customerId);
    const custSnap = await custRef.get();
    if (!custSnap.exists) {
      await sendTelegramMessage(chatId, '❌ El cliente seleccionado ya no existe en la bodega.', undefined, botToken);
      return { status: 200, body: { ok: false, intent: action, reason: 'customer_not_found' } };
    }

    const custData = custSnap.data() as any;
    const custName = String(custData.name || 'Cliente');
    const prevDebtUSD = Number(Number(custData.currentDebtUSD || 0).toFixed(2));

    const isRoundingSettle = action === 'pm_settle';
    const rawRemaining = Math.max(0, Number((prevDebtUSD - amountUSD).toFixed(2)));
    const newDebtUSD = isRoundingSettle || rawRemaining <= 0.03 ? 0 : rawRemaining;
    const roundingDiffUSD = Number((amountUSD - prevDebtUSD).toFixed(2));
    const roundingNote = isRoundingSettle
      ? `Ajuste por redondeo Pago Móvil (${roundingDiffUSD >= 0 ? '+' : ''}$${roundingDiffUSD.toFixed(2)} USD)`
      : undefined;

    const ledgerId = `led-${Date.now()}`;
    const resolvedStatus = isRoundingSettle
      ? 'resolved_rounding'
      : action === 'pm_pick'
      ? 'resolved_assigned'
      : 'resolved_exact';

    const batch = adminDb.batch();
    batch.update(custRef, {
      currentDebtUSD: newDebtUSD,
      ...(newDebtUSD <= 0 ? { status: 'al_dia' } : {}),
      updatedAt: nowIso,
    });

    batch.set(adminDb.collection('ledger_entries').doc(ledgerId), {
      id: ledgerId,
      organization_id: orgId,
      customerId,
      customerName: custName,
      date: 'Hoy',
      time: timeStr,
      type: 'abono',
      amountUSD,
      amountBs,
      exchangeRate,
      paymentMethod: 'Pago Móvil',
      reference: pending.reference || `PM-${pending.dateKey || ''}`,
      details: isRoundingSettle
        ? `Pago Móvil (${bankDisplay} • Ref: ${refDisplay}) — Saldado por redondeo por ${senderLabel}`
        : `Pago Móvil (${bankDisplay} • Ref: ${refDisplay}) — Confirmado por ${senderLabel}`,
      ...(isRoundingSettle ? { roundingDiffUSD, roundingNote } : {}),
      previousDebtUSD: prevDebtUSD,
      newDebtUSD,
      createdAt: nowIso,
      source: 'bank_alert',
      dedupKey,
      telegramChatId: chatIdStr,
    });

    batch.update(pendingRef, {
      status: resolvedStatus,
      resolvedCustomerId: customerId,
      resolvedCustomerName: custName,
      ledgerId,
      ...(isRoundingSettle ? { roundingDiffUSD, roundingNote } : {}),
      resolvedBy: senderLabel,
      resolvedAt: nowIso,
      updatedAt: nowIso,
    });

    if (dedupKey) {
      batch.set(
        adminDb.collection('pago_movil_alerts').doc(dedupKey),
        { status: resolvedStatus, customerId, ledgerId, updatedAt: nowIso },
        { merge: true }
      );
    }

    if (action === 'pm_pick') {
      batch.delete(adminDb.collection('telegram_pending_pm_assign').doc(`${orgId}_${chatIdStr}`));
    }

    await batch.commit();

    await sendTelegramMessage(
      chatId,
      `✅ <b>Pago Móvil conciliado — ${escapeHtml(orgName)}</b>\n` +
        `👤 Cliente: <b>${escapeHtml(custName)}</b>\n` +
        `💰 Abono recibido: <b>$${amountUSD.toFixed(2)}</b> (Bs. ${amountBsStr})\n` +
        `🏛️ Banco: ${escapeHtml(bankDisplay)} • Ref: <code>${escapeHtml(refDisplay)}</code>\n` +
        (roundingNote ? `🔄 ${escapeHtml(roundingNote)}\n` : '') +
        `📊 Saldo: $${prevDebtUSD.toFixed(2)} → <b>$${newDebtUSD.toFixed(2)}</b>` +
        (newDebtUSD <= 0 ? ' ✅ <i>Al día</i>' : '') +
        `\n🧾 Confirmado por: ${escapeHtml(senderLabel)}`,
      undefined,
      botToken
    );

    return {
      status: 200,
      body: {
        ok: true,
        intent: action,
        pendingId,
        customerId,
        customerName: custName,
        amountUSD,
        amountBs,
        newDebtUSD,
        ledgerId,
      },
    };
  }

  return { status: 200, body: { ok: false, intent: 'pm_unknown_action' } };
}

// ---------------------------------------------------------------------------
// MAIN TELEGRAM WEBHOOK HANDLER
// ---------------------------------------------------------------------------

export interface TelegramWebhookRouting {
  botId?: string;
  orgId?: string;
}

export async function handleTelegramWebhook(
  update: any,
  secretTokenHeader?: string | null,
  routing?: TelegramWebhookRouting
): Promise<{ status: number; body: Record<string, unknown> }> {
  const routingBotId = (routing?.botId || '').trim();
  const routingOrgId = (routing?.orgId || '').trim();

  if (!update || typeof update !== 'object') {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const updateId = typeof update.update_id === 'number' ? update.update_id : null;
  const preliminaryScope = routingBotId || routingOrgId || 'default';
  if (updateId !== null && processedUpdateIds.has(`${preliminaryScope}_${updateId}`)) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  const callbackQuery = update.callback_query;
  const callbackData = typeof callbackQuery?.data === 'string' ? callbackQuery.data : '';
  const callbackId = typeof callbackQuery?.id === 'string' ? callbackQuery.id : '';

  const message = callbackQuery?.message || update.message;
  const chatId = message?.chat?.id;
  const rawText = typeof update.message?.text === 'string' ? update.message.text.trim() : '';
  const photoArray = Array.isArray(update.message?.photo) ? update.message.photo : [];
  const imageDocFileId =
    typeof update.message?.document?.file_id === 'string' &&
    String(update.message?.document?.mime_type || '').startsWith('image/')
      ? String(update.message.document.file_id)
      : '';
  const highestPhotoFileId =
    photoArray.length > 0
      ? String(photoArray[photoArray.length - 1]?.file_id || '')
      : imageDocFileId;
  const photoCaption =
    typeof update.message?.caption === 'string' ? update.message.caption.trim() : '';

  if (!chatId || (!rawText && !highestPhotoFileId && !callbackData)) {
    if (updateId !== null) markInMemoryProcessed(`${preliminaryScope}_${updateId}`);
    return { status: 200, body: { ok: true, ignored: true } };
  }

  if (!isAdminSdkConfigured()) {
    const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!routingBotId && !routingOrgId && configuredSecret && secretTokenHeader !== configuredSecret) {
      return {
        status: 401,
        body: { ok: false, error: 'Secret token de Telegram inválido (x-telegram-bot-api-secret-token).' },
      };
    }
    if (callbackId) {
      await answerTelegramCallbackQuery(callbackId);
    }
    await sendTelegramMessage(
      chatId,
      '⚠️ El servidor aún no tiene configurado Firebase Admin (<code>FIREBASE_SERVICE_ACCOUNT_JSON</code>).'
    );
    return {
      status: 200,
      body: { ok: false, requiresAdminSdk: true, error: 'FIREBASE_SERVICE_ACCOUNT_JSON no configurado.' },
    };
  }

  const adminDb = getAdminDb()!;

  // Resolve multi-tenant bot config from telegram_bots/{botId} or routing.orgId
  let resolvedBotData: Record<string, any> | null = null;
  let resolvedBotId = routingBotId;
  let routedOrgId = routingOrgId;
  let resolvedBotToken = '';

  if (routingBotId) {
    const botSnap = await adminDb.collection('telegram_bots').doc(routingBotId).get();
    if (botSnap.exists) {
      resolvedBotData = (botSnap.data() || {}) as Record<string, any>;
    }
  } else if (routingOrgId) {
    const botQuery = await adminDb
      .collection('telegram_bots')
      .where('organizationId', '==', routingOrgId)
      .limit(1)
      .get();
    if (!botQuery.empty) {
      resolvedBotId = botQuery.docs[0].id;
      resolvedBotData = (botQuery.docs[0].data() || {}) as Record<string, any>;
    }
  }

  if (resolvedBotData) {
    if (resolvedBotData.active === false) {
      return {
        status: 403,
        body: { ok: false, error: 'Este bot está desactivado para la bodega.' },
      };
    }
    const perBotSecret = String(resolvedBotData.webhookSecret || '').trim();
    if (perBotSecret && secretTokenHeader !== perBotSecret) {
      return {
        status: 401,
        body: { ok: false, error: 'Secret token de Telegram inválido para este bot.' },
      };
    }
    routedOrgId = String(resolvedBotData.organizationId || resolvedBotData.orgId || routedOrgId || '').trim();
    resolvedBotToken = String(resolvedBotData.botToken || '').trim();
  } else if (!routingBotId && !routingOrgId) {
    const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (configuredSecret && secretTokenHeader !== configuredSecret) {
      return {
        status: 401,
        body: { ok: false, error: 'Secret token de Telegram inválido (x-telegram-bot-api-secret-token).' },
      };
    }
  }

  // Persistent & scoped idempotency across serverless containers & bots
  const updateScope = resolvedBotId || routedOrgId || 'default';
  if (updateId !== null) {
    const memKey = `${updateScope}_${updateId}`;
    if (processedUpdateIds.has(memKey)) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    markInMemoryProcessed(memKey);
    const updateDocRef = adminDb.collection('telegram_updates').doc(`${updateScope}_${updateId}`);
    try {
      await updateDocRef.create({
        updateId,
        scope: updateScope,
        ...(routedOrgId ? { orgId: routedOrgId } : {}),
        chatId: String(chatId),
        createdAt: new Date().toISOString(),
      });
    } catch (err: any) {
      if (err?.code === 6 || String(err?.message || '').includes('ALREADY_EXISTS')) {
        return { status: 200, body: { ok: true, duplicate: true } };
      }
    }
  }

  const chatIdStr = String(chatId);
  const fromUser = callbackQuery?.from || update.message?.from || {};
  const senderFullName = [fromUser.first_name, fromUser.last_name].filter(Boolean).join(' ').trim();
  const senderHandle = fromUser.username ? `@${fromUser.username}` : '';
  const senderLabel = senderFullName
    ? senderHandle
      ? `${senderFullName} (${senderHandle})`
      : senderFullName
    : senderHandle || `Chat ${chatIdStr}`;

  let activeBotToken: string | undefined = resolvedBotToken || undefined;

  try {
    // -----------------------------------------------------------------------
    // 1. COMANDO /start [<orgId>]
    // -----------------------------------------------------------------------
    const startMatch = rawText ? rawText.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i) : null;
    if (startMatch) {
      if (callbackId) {
        await answerTelegramCallbackQuery(callbackId, undefined, activeBotToken);
      }
      return await handleStartCommand({
        adminDb,
        chatId,
        chatIdStr,
        targetOrgIdArg: (startMatch[1] || '').trim() || undefined,
        routedOrgId: routedOrgId || undefined,
        routedBotToken: activeBotToken,
      });
    }

    // -----------------------------------------------------------------------
    // 2. RESOLVER BODEGA ACTIVA (POR BOT/ORG ENRUTADA O TELEGRAM CHAT LINK)
    // -----------------------------------------------------------------------
    let orgDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    if (routedOrgId) {
      const candidateSnap = await adminDb.collection('organizations').doc(routedOrgId).get();
      if (candidateSnap.exists) {
        orgDoc = candidateSnap;
      }
    } else {
      const orgQuery = await adminDb
        .collection('organizations')
        .where('telegramChatIds', 'array-contains', chatIdStr)
        .limit(1)
        .get();
      if (!orgQuery.empty) {
        orgDoc = orgQuery.docs[0];
      }
    }

    if (!orgDoc || !orgDoc.exists) {
      if (callbackId) {
        await answerTelegramCallbackQuery(callbackId, undefined, activeBotToken);
      }
      await sendTelegramMessage(
        chatId,
        '⚠️ Tu Telegram aún no está vinculado a ninguna bodega.\n\nEntra a <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> para vincularlo en 1 clic.',
        undefined,
        activeBotToken
      );
      return { status: 200, body: { ok: false, unlinked: true } };
    }

    const orgId = orgDoc.id;
    const orgData = (orgDoc.data() || {}) as Record<string, any>;

    // Resolve final botToken if stored on organization or telegram_bots when not passed via botId
    if (!activeBotToken && typeof orgData.telegramBotToken === 'string' && orgData.telegramBotToken.trim()) {
      activeBotToken = orgData.telegramBotToken.trim();
    } else if (!activeBotToken && orgId !== DEFAULT_LIDA_ORG_ID) {
      const fallbackBotQuery = await adminDb
        .collection('telegram_bots')
        .where('organizationId', '==', orgId)
        .where('active', '==', true)
        .limit(1)
        .get();
      if (!fallbackBotQuery.empty) {
        const tok = String(fallbackBotQuery.docs[0].data()?.botToken || '').trim();
        if (tok) activeBotToken = tok;
      }
    }

    if (callbackId) {
      await answerTelegramCallbackQuery(callbackId, undefined, activeBotToken);
    }

    // Ensure chat is associated when talking via a dedicated routed bot
    if (routedOrgId && (!Array.isArray(orgData.telegramChatIds) || !orgData.telegramChatIds.includes(chatIdStr))) {
      await adminDb
        .collection('organizations')
        .doc(orgId)
        .set(
          {
            telegramChatIds: FieldValue.arrayUnion(chatIdStr),
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
    }

    const orgName = String(
      orgData.nombre_negocio || resolvedBotData?.bodegaName || (orgId === DEFAULT_LIDA_ORG_ID ? 'LidaSnacks' : 'Mi Bodega')
    );

    const pendingImportDocId = `${orgId}_${chatIdStr}`;
    const pendingPmAssignDocId = `${orgId}_${chatIdStr}`;
    const barcodeScanDocId = `${orgId}_${chatIdStr}`;
    const openOrderDocId = `${orgId}_${chatIdStr}`;

    // -----------------------------------------------------------------------
    // 2.05 CALLBACK DE BOTONES DE CONFIRMACIÓN DE FACTURA POR FOTO
    // -----------------------------------------------------------------------
    if (callbackData === 'inv_confirm' || callbackData === 'inv_cancel') {
      const draftRef = adminDb.collection('telegram_pending_imports').doc(pendingImportDocId);
      const draftSnap = await draftRef.get();
      if (!draftSnap.exists || draftSnap.data()?.orgId !== orgId) {
        await sendTelegramMessage(chatId, 'ℹ️ No hay ninguna factura pendiente por confirmar.', undefined, activeBotToken);
        return { status: 200, body: { ok: true, intent: 'photo_invoice_none' } };
      }

      if (callbackData === 'inv_cancel') {
        await draftRef.delete();
        await sendTelegramMessage(chatId, '🗑️ Carga de factura cancelada. No se modificó el inventario.', undefined, activeBotToken);
        return { status: 200, body: { ok: true, intent: 'photo_invoice_cancelled' } };
      }

      const productsSnap = await adminDb
        .collection('products')
        .where('organization_id', '==', orgId)
        .get();
      const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
      return await commitPendingPhotoImport({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        draft: draftSnap.data() as PendingPhotoImportDraft,
        products,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    // -----------------------------------------------------------------------
    // 2.055 CALLBACKS DE CÓDIGO DE BARRAS Y ÓRDENES ABIERTAS ACUMULABLES
    // -----------------------------------------------------------------------
    if (callbackData && callbackData.startsWith('bc_')) {
      return await handleBarcodeCallbackAction({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        callbackData,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    if (callbackData && callbackData.startsWith('ord_')) {
      return await handleOpenOrderCallbackAction({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        callbackData,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    // -----------------------------------------------------------------------
    // 2.06 CALLBACK DE CONCILIACIÓN PAGO MÓVIL (pending_payments)
    // -----------------------------------------------------------------------
    if (callbackData && callbackData.startsWith('pm_')) {
      return await handlePendingPagoMovilCallback({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        callbackData,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    // Text assignment shortcut when pm_assign is active ("asignar a Mamá de Mariana")
    const assignMatch = rawText.match(/^(?:asignar(?:\s+a)?|cliente)\s*[:\s]\s*(.+)$/i);
    if (assignMatch?.[1]) {
      const assignRef = adminDb.collection('telegram_pending_pm_assign').doc(pendingPmAssignDocId);
      const assignSnap = await assignRef.get();
      if (assignSnap.exists && assignSnap.data()?.orgId === orgId) {
        const pendingId = String(assignSnap.data()?.pendingId || '');
        const customersSnap = await adminDb
          .collection('customers')
          .where('organization_id', '==', orgId)
          .get();
        const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        const matches = findMatchingCustomers(assignMatch[1].trim(), customers, [], []);
        if (matches.length > 0 && matches[0].id) {
          return await handlePendingPagoMovilCallback({
            adminDb,
            chatId,
            chatIdStr,
            orgId,
            orgName,
            callbackData: `pm_pick:${pendingId}:${matches[0].id}`,
            senderLabel,
            botToken: activeBotToken,
          });
        }
        await sendTelegramMessage(
          chatId,
          `🔍 No encontré al cliente <i>"${escapeHtml(assignMatch[1].trim())}"</i> en <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'pm_assign_text', matches: 0 } };
      }
    }

    // -----------------------------------------------------------------------
    // 2.1 FOTO POR TELEGRAM: CÓDIGO DE BARRAS O FACTURA DE COMPRA (VISION)
    // -----------------------------------------------------------------------
    if (highestPhotoFileId) {
      const [fileData, productsSnap, settingsSnap, openOrderSnap] = await Promise.all([
        downloadTelegramFileAsBase64(highestPhotoFileId, activeBotToken),
        adminDb.collection('products').where('organization_id', '==', orgId).get(),
        adminDb.collection('settings').doc(orgId).get(),
        adminDb.collection('telegram_open_orders').doc(openOrderDocId).get(),
      ]);

      if (!fileData) {
        await sendTelegramMessage(
          chatId,
          '❌ No pude descargar la imagen desde Telegram. Por favor intenta enviarla nuevamente.',
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'photo_invoice', reason: 'download_failed' } };
      }

      const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
      const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
      const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
      const activeOpenOrder =
        openOrderSnap.exists &&
        openOrderSnap.data()?.orgId === orgId &&
        openOrderSnap.data()?.status === 'open'
          ? (openOrderSnap.data() as TelegramOpenOrder)
          : null;

      const visionResult = await analyzeTelegramPhotoWithOpenAI(
        fileData.base64,
        fileData.mimeType,
        photoCaption,
        products,
        exchangeRate
      );

      if (visionResult.error) {
        await sendTelegramMessage(
          chatId,
          `⚠️ No se pudo analizar la foto: <code>${escapeHtml(visionResult.error)}</code>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'photo_invoice', error: visionResult.error } };
      }

      const isBarcodeFlow =
        visionResult.photoType === 'barcode_product' ||
        Boolean(visionResult.barcode && (!hasClearInvoiceOrActionCaption(photoCaption) || activeOpenOrder));

      if (isBarcodeFlow) {
        const captionBarcode = extractStandaloneBarcode(photoCaption) || '';
        const rawCode = String(visionResult.barcode || captionBarcode || '').trim();
        const validation = detectAndValidateBarcode(
          rawCode,
          visionResult.barcodeFormat,
          visionResult.barcodeConfidence
        );
        const qtyMatch = photoCaption.match(/^x?\s*(\d+(?:[.,]\d+)?)\s*(?:uds?|unidades?|und\.?)?$/i);
        const captionQty = qtyMatch?.[1] ? Math.max(1, parseLocalizedNumber(qtyMatch[1])) : 1;

        return await handleBarcodeScanOutcome({
          adminDb,
          chatId,
          chatIdStr,
          orgId,
          orgName,
          validation,
          products,
          exchangeRate,
          openOrder: activeOpenOrder,
          captionQty,
          suggestedProductName: visionResult.suggestedProductName,
          suggestedPriceUSD: visionResult.suggestedPriceUSD,
          senderLabel,
          botToken: activeBotToken,
        });
      }

      if (!visionResult.items || visionResult.items.length === 0) {
        await sendTelegramMessage(
          chatId,
          `🤔 No pude identificar un código de barras ni productos/pesos claros en esa foto.\n\nPuedes reenviarla más cerca del código de barras o con una aclaración (ej. <i>"5kg maní salado $18"</i>).`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'photo_invoice', reason: 'no_items' } };
      }

      const nowIso = new Date().toISOString();
      const draft: PendingPhotoImportDraft = {
        orgId,
        chatId: chatIdStr,
        supplier: visionResult.supplier || 'Compra por foto',
        exchangeRate,
        ...(photoCaption ? { caption: photoCaption } : {}),
        senderLabel,
        items: visionResult.items.map((raw) => buildPendingImportItem(raw, products, exchangeRate)),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      await adminDb.collection('telegram_pending_imports').doc(pendingImportDocId).set(draft);
      const { html, replyMarkup } = formatPendingPhotoImportPreview(orgName, draft);
      await sendTelegramMessage(chatId, html, replyMarkup, activeBotToken);

      return {
        status: 200,
        body: { ok: true, intent: 'photo_invoice_preview', orgId, itemsCount: draft.items.length },
      };
    }

    // -----------------------------------------------------------------------
    // 2.15 EDICIÓN / CONFIRMACIÓN POR TEXTO DE FACTURA PENDIENTE
    // -----------------------------------------------------------------------
    if (looksLikePendingImportCommand(rawText)) {
      const draftRef = adminDb.collection('telegram_pending_imports').doc(pendingImportDocId);
      const draftSnap = await draftRef.get();
      if (draftSnap.exists && draftSnap.data()?.orgId === orgId) {
        const productsSnap = await adminDb
          .collection('products')
          .where('organization_id', '==', orgId)
          .get();
        const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        const draftAction = applyPendingPhotoImportEdit(
          rawText,
          draftSnap.data() as PendingPhotoImportDraft,
          products
        );

        if (draftAction?.action === 'cancel') {
          await draftRef.delete();
          await sendTelegramMessage(chatId, '🗑️ Carga de factura cancelada. No se modificó el inventario.', undefined, activeBotToken);
          return { status: 200, body: { ok: true, intent: 'photo_invoice_cancelled' } };
        }

        if (draftAction?.action === 'confirm') {
          return await commitPendingPhotoImport({
            adminDb,
            chatId,
            chatIdStr,
            orgId,
            orgName,
            draft: draftAction.draft,
            products,
            senderLabel,
            botToken: activeBotToken,
          });
        }

        if (draftAction?.action === 'edited') {
          await draftRef.set(draftAction.draft);
          const { html, replyMarkup } = formatPendingPhotoImportPreview(orgName, draftAction.draft);
          await sendTelegramMessage(chatId, html, replyMarkup, activeBotToken);
          return { status: 200, body: { ok: true, intent: 'photo_invoice_edited' } };
        }
      }
    }

    const intent = detectMessageIntent(rawText);

    // Fast path for complete help menu
    if (intent === 'help') {
      await sendTelegramMessage(
        chatId,
        formatHelpMenuMessage(orgName, orgId === DEFAULT_LIDA_ORG_ID),
        undefined,
        activeBotToken
      );
      return { status: 200, body: { ok: true, intent: 'help', orgId } };
    }

    // -----------------------------------------------------------------------
    // 2.16 SEGUIMIENTO DE ACCIÓN DE CÓDIGO DE BARRAS Y ÓRDENES ABIERTAS
    // -----------------------------------------------------------------------
    const [pendingScanSnap, openOrderSnap] = await Promise.all([
      adminDb.collection('telegram_barcode_scans').doc(barcodeScanDocId).get(),
      adminDb.collection('telegram_open_orders').doc(openOrderDocId).get(),
    ]);
    const activeOpenOrder =
      openOrderSnap.exists &&
      openOrderSnap.data()?.orgId === orgId &&
      openOrderSnap.data()?.status === 'open'
        ? (openOrderSnap.data() as TelegramOpenOrder)
        : null;
    const pendingScan =
      pendingScanSnap.exists && pendingScanSnap.data()?.orgId === orgId
        ? (pendingScanSnap.data() as PendingBarcodeScanContext)
        : null;

    if (pendingScan?.pendingAction) {
      if (pendingScan.pendingAction === 'awaiting_stock_qty' && /^\+?\s*\d+(?:[.,]\d+)?$/.test(rawText)) {
        const qtyToAdd = parseLocalizedNumber(rawText.replace('+', ''));
        return await handleBarcodeCallbackAction({
          adminDb,
          chatId,
          chatIdStr,
          orgId,
          orgName,
          callbackData: `bc_qty:${qtyToAdd}`,
          senderLabel,
          botToken: activeBotToken,
        });
      }

      if (pendingScan.pendingAction === 'awaiting_create_details' && intent === 'sale') {
        const settingsSnap = await adminDb.collection('settings').doc(orgId).get();
        const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
        const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
        const parsedCreate = parseQuickCreateProductReply(rawText, exchangeRate);
        if (parsedCreate) {
          const newId = `prod-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
          const nowIso = new Date().toISOString();
          const prefix = normalizeStr(parsedCreate.name).replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'PRD';
          const code = `${prefix}-${String(Date.now()).slice(-3)}`;
          await adminDb.collection('products').doc(newId).set({
            id: newId,
            organization_id: orgId,
            name: parsedCreate.name,
            code,
            category: 'Víveres Secos',
            unit: 'und.',
            costUSD: parsedCreate.priceUSD > 0 ? Number((parsedCreate.priceUSD / 1.3).toFixed(2)) : 0,
            priceUSD: parsedCreate.priceUSD,
            price: parsedCreate.priceUSD,
            marginPercent: 30,
            currentStock: parsedCreate.stock,
            stock: parsedCreate.stock,
            minStock: 5,
            supplier: `Telegram (${senderLabel})`,
            barcode: pendingScan.barcode || '',
            barcodeFormat: pendingScan.barcodeFormat || 'OTHER',
            pricingType: 'usd_anchored',
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          await pendingScanSnap.ref.set(
            {
              matchedProductId: newId,
              matchedProductName: parsedCreate.name,
              pendingAction: null,
              updatedAt: nowIso,
            },
            { merge: true }
          );
          await sendTelegramMessage(
            chatId,
            `✅ <b>Producto creado en ${escapeHtml(orgName)}</b>\n` +
              `• Nombre: <b>${escapeHtml(parsedCreate.name)}</b>\n` +
              (pendingScan.barcode ? `• Código (${escapeHtml(pendingScan.barcodeFormat)}): <code>${escapeHtml(pendingScan.barcode)}</code>\n` : '') +
              `• Precio detal: <b>$${parsedCreate.priceUSD.toFixed(2)}</b>\n` +
              `• Stock inicial: <b>${parsedCreate.stock}</b> und.`,
            {
              inline_keyboard: [[{ text: '🧾 Cargar a orden / cliente', callback_data: 'bc_order' }]],
            },
            activeBotToken
          );
          return { status: 200, body: { ok: true, intent: 'barcode_product_created', orgId, productId: newId } };
        }
      }

      if (pendingScan.pendingAction === 'awaiting_order_customer' && (intent === 'sale' || intent === 'open_order')) {
        const custQuery =
          parseOpenOrderCommand(rawText)?.customerName || rawText.trim();
        const [productsSnap, customersSnap, settingsSnap] = await Promise.all([
          adminDb.collection('products').where('organization_id', '==', orgId).get(),
          adminDb.collection('customers').where('organization_id', '==', orgId).get(),
          adminDb.collection('settings').doc(orgId).get(),
        ]);
        const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
        const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
        const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
        const matches = findMatchingCustomers(custQuery, customers, [], []);
        const cust = matches[0]?.id ? customers.find((c) => c.id === matches[0].id) : undefined;
        const isWalkin = /^(contado|efectivo|consumidor final)$/i.test(normalizeStr(custQuery));
        const nowIso = new Date().toISOString();

        let newOrder: TelegramOpenOrder = {
          id: openOrderDocId,
          orgId,
          chatId: chatIdStr,
          ...(cust ? { customerId: cust.id } : {}),
          customerName: isWalkin ? 'Consumidor Final' : cust ? String(cust.name) : custQuery,
          isFiado: !isWalkin,
          isWholesale: cust?.priceTier === 'wholesale',
          status: 'open',
          items: [],
          exchangeRate,
          senderLabel,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const prod =
          (pendingScan.matchedProductId ? products.find((p) => p.id === pendingScan.matchedProductId) : undefined) ||
          (pendingScan.barcode ? findProductByBarcode(products, pendingScan.barcode) : undefined);
        if (prod) {
          newOrder = accumulateProductIntoOpenOrder({
            order: newOrder,
            product: prod,
            quantity: 1,
            exchangeRate,
          });
        }
        await adminDb.collection('telegram_open_orders').doc(openOrderDocId).set(newOrder);
        await pendingScanSnap.ref.set({ pendingAction: null, updatedAt: nowIso }, { merge: true });

        const { html, replyMarkup } = formatOpenOrderSummaryReply(
          orgName,
          newOrder,
          prod ? `1 ${prod.unit || 'und.'} ${prod.name}` : undefined
        );
        await sendTelegramMessage(chatId, html, replyMarkup, activeBotToken);
        return {
          status: 200,
          body: { ok: true, intent: 'open_order_started', orgId, customerName: newOrder.customerName },
        };
      }
    }

    if (activeOpenOrder) {
      const normOrderCmd = normalizeStr(rawText).replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(?:cerrar\s+(?:la\s+)?(?:orden|cuenta|pedido)|finalizar\s+(?:la\s+)?(?:orden|cuenta)|(?:si\s+)?eso\s+es\s+todo|listo|generar\s+ticket)$/i.test(normOrderCmd)) {
        return await handleOpenOrderCallbackAction({
          adminDb,
          chatId,
          chatIdStr,
          orgId,
          orgName,
          callbackData: 'ord_close',
          senderLabel,
          botToken: activeBotToken,
        });
      }
      if (/^(?:cancelar|anular|descartar|borrar)\s+(?:la\s+)?(?:orden|cuenta|pedido)$/i.test(normOrderCmd)) {
        return await handleOpenOrderCallbackAction({
          adminDb,
          chatId,
          chatIdStr,
          orgId,
          orgName,
          callbackData: 'ord_cancel',
          senderLabel,
          botToken: activeBotToken,
        });
      }
    }

    const needsProducts =
      intent !== 'debt_query' &&
      intent !== 'debt_summary' &&
      intent !== 'debt_payment' &&
      intent !== 'cash_close' &&
      intent !== 'resend_ticket' &&
      intent !== 'set_pago_movil' &&
      intent !== 'set_customer_tier';
    const needsCustomers =
      intent === 'sale' ||
      intent === 'open_order' ||
      intent === 'delete_ticket' ||
      intent === 'debt_query' ||
      intent === 'debt_summary' ||
      intent === 'debt_payment' ||
      intent === 'set_customer_tier';
    const needsSales =
      intent === 'sale' ||
      intent === 'delete_ticket' ||
      intent === 'resend_ticket' ||
      intent === 'debt_query' ||
      intent === 'debt_summary' ||
      intent === 'debt_payment' ||
      intent === 'cash_close';
    const needsLedger =
      intent === 'delete_ticket' ||
      intent === 'debt_query' ||
      intent === 'debt_payment' ||
      intent === 'cash_close';

    const [productsSnap, settingsSnap, customersSnap, salesSnap, ledgerSnap] = await Promise.all([
      needsProducts
        ? adminDb.collection('products').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
      adminDb.collection('settings').doc(orgId).get(),
      needsCustomers
        ? adminDb.collection('customers').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
      needsSales
        ? adminDb.collection('sales').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
      needsLedger
        ? adminDb.collection('ledger_entries').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
    ]);

    const products = productsSnap ? productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) : [];
    const customers = customersSnap ? customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) : [];
    const sales = salesSnap ? salesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) : [];
    const ledgerEntries = ledgerSnap ? ledgerSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) : [];
    const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
    const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;

    // -----------------------------------------------------------------------
    // 2.17 ABRIR ORDEN ACUMULABLE ("abrir orden para Pedro", "nueva cuenta María")
    // -----------------------------------------------------------------------
    if (intent === 'open_order') {
      const cmd = parseOpenOrderCommand(rawText);
      if (!cmd) {
        await sendTelegramMessage(
          chatId,
          `⚠️ Indica para quién abrir la orden.\nEjemplo: <i>Abrir orden para Pedro</i>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'open_order', reason: 'invalid_command' } };
      }

      const matches =
        cmd.customerName !== 'Consumidor Final'
          ? findMatchingCustomers(cmd.customerName, customers, [], [])
          : [];
      const cust = matches[0]?.id ? customers.find((c) => c.id === matches[0].id) : undefined;
      const resolvedCustName = cust ? String(cust.name) : cmd.customerName;
      const nowIso = new Date().toISOString();

      const newOrder: TelegramOpenOrder = {
        id: openOrderDocId,
        orgId,
        chatId: chatIdStr,
        ...(cust ? { customerId: cust.id } : {}),
        customerName: resolvedCustName,
        isFiado: cmd.isFiado,
        isWholesale: cmd.isWholesale || cust?.priceTier === 'wholesale',
        status: 'open',
        items: [],
        exchangeRate,
        senderLabel,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      await adminDb.collection('telegram_open_orders').doc(openOrderDocId).set(newOrder);
      await sendTelegramMessage(
        chatId,
        `🧾 <b>Orden abierta para ${escapeHtml(resolvedCustName)}</b> en <b>${escapeHtml(orgName)}</b>\n` +
          `• Modalidad: <b>${newOrder.isFiado ? 'Fiado' : 'Contado'}</b>` +
          (newOrder.isWholesale ? ' 🏷️ <i>(Tarifa Mayorista)</i>' : '') +
          `\n\nEnvía las fotos de los códigos de barras o escribe cada producto para ir acumulándolos en un solo ticket.`,
        {
          inline_keyboard: [[{ text: '❌ Cancelar orden', callback_data: 'ord_cancel' }]],
        },
        activeBotToken
      );
      return {
        status: 200,
        body: { ok: true, intent: 'open_order_started', orgId, customerName: resolvedCustName },
      };
    }

    // -----------------------------------------------------------------------
    // 2.175 BÚSQUEDA DIRECTA POR CÓDIGO DE BARRAS EN TEXTO
    // -----------------------------------------------------------------------
    if (intent === 'barcode_lookup') {
      const code = extractStandaloneBarcode(rawText) || rawText.trim();
      const validation = detectAndValidateBarcode(code);
      return await handleBarcodeScanOutcome({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        validation,
        products,
        exchangeRate,
        openOrder: activeOpenOrder,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    // -----------------------------------------------------------------------
    // 2.18 CONFIGURAR O VER DATOS DE PAGO MÓVIL POR CHAT
    // -----------------------------------------------------------------------
    if (intent === 'set_pago_movil') {
      const cmd = parseSetPagoMovilCommand(rawText);
      if (!cmd || cmd.action === 'view') {
        const currentPm = resolvePagoMovilData(settings, orgId);
        if (!currentPm.bank && !currentPm.phone && !currentPm.ci) {
          await sendTelegramMessage(
            chatId,
            `📲 Aún no hay datos de Pago Móvil configurados para <b>${escapeHtml(orgName)}</b>.\n\n` +
              `Puedes configurarlos aquí mismo escribiendo:\n` +
              `<i>Configurar pago móvil: Banesco, 0412-1234567, V-12345678, ${escapeHtml(orgName)}</i>`,
            undefined,
            activeBotToken
          );
        } else {
          await sendTelegramMessage(
            chatId,
            `📲 <b>Datos de Pago Móvil actuales — ${escapeHtml(orgName)}</b>\n` +
              (currentPm.bank ? `• Banco: <b>${escapeHtml(currentPm.bank)}</b>\n` : '') +
              (currentPm.phone ? `• Teléfono: <code>${escapeHtml(currentPm.phone)}</code>\n` : '') +
              (currentPm.ci ? `• Cédula / RIF: <code>${escapeHtml(currentPm.ci)}</code>\n` : '') +
              (currentPm.holder ? `• Titular: <b>${escapeHtml(currentPm.holder)}</b>` : ''),
            undefined,
            activeBotToken
          );
        }
        return { status: 200, body: { ok: true, intent: 'set_pago_movil', action: 'view', orgId } };
      }

      const nextPagoMovil = {
        bank: cmd.bank || settings?.pagoMovil?.bank || settings?.pagoMovilBank || '',
        phone: cmd.phone || settings?.pagoMovil?.phone || settings?.pagoMovilPhone || '',
        ci: cmd.ci || settings?.pagoMovil?.ci || settings?.pagoMovilCI || '',
        holder: cmd.holder || settings?.pagoMovil?.holder || settings?.pagoMovilHolder || '',
      };

      await adminDb.collection('settings').doc(orgId).set(
        {
          organization_id: orgId,
          pagoMovil: nextPagoMovil,
          pagoMovilBank: nextPagoMovil.bank,
          pagoMovilPhone: nextPagoMovil.phone,
          pagoMovilCI: nextPagoMovil.ci,
          pagoMovilHolder: nextPagoMovil.holder,
          lastUpdated: new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' }),
        },
        { merge: true }
      );

      await sendTelegramMessage(
        chatId,
        `✅ <b>Datos de Pago Móvil guardados para ${escapeHtml(orgName)}</b>\n` +
          (nextPagoMovil.bank ? `• Banco: <b>${escapeHtml(nextPagoMovil.bank)}</b>\n` : '') +
          (nextPagoMovil.phone ? `• Teléfono: <code>${escapeHtml(nextPagoMovil.phone)}</code>\n` : '') +
          (nextPagoMovil.ci ? `• Cédula / RIF: <code>${escapeHtml(nextPagoMovil.ci)}</code>\n` : '') +
          (nextPagoMovil.holder ? `• Titular: <b>${escapeHtml(nextPagoMovil.holder)}</b>\n` : '') +
          `\nSe incluirán automáticamente en tus notas reenviables de pedidos al mayor.`,
        undefined,
        activeBotToken
      );
      return { status: 200, body: { ok: true, intent: 'set_pago_movil', action: 'set', orgId } };
    }

    // -----------------------------------------------------------------------
    // 2.19 REENVIAR / CONSULTAR NOTA DE PEDIDO POR NÚMERO DE TICKET
    // -----------------------------------------------------------------------
    if (intent === 'resend_ticket') {
      const ticketNum = parseResendTicketCommand(rawText);
      const matchedSale = ticketNum
        ? sales.find((s) => Number(s.ticketNumber) === ticketNum)
        : undefined;

      if (!ticketNum || !matchedSale) {
        await sendTelegramMessage(
          chatId,
          `❌ No se encontró el ticket <b>#${ticketNum || '?'}</b> en <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return {
          status: 200,
          body: { ok: false, intent: 'resend_ticket', ticketNumber: ticketNum, reason: 'not_found' },
        };
      }

      const forwardHtml = formatForwardableOrderNote({
        orgId,
        orgName,
        sale: matchedSale,
        settings,
        exchangeRate,
      });
      await sendTelegramMessage(chatId, forwardHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: { ok: true, intent: 'resend_ticket', orgId, ticketNumber: ticketNum },
      };
    }

    // -----------------------------------------------------------------------
    // 2.2 ELIMINAR / ANULAR TICKET POR NÚMERO ("elimina el ticket #4")
    // -----------------------------------------------------------------------
    if (intent === 'delete_ticket') {
      const ticketNum = extractTicketNumber(rawText);
      if (!ticketNum) {
        await sendTelegramMessage(
          chatId,
          `⚠️ Indica el número de ticket que deseas eliminar.\nEjemplo: <i>Elimina el ticket #4</i>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'delete_ticket', reason: 'missing_ticket_number' } };
      }

      const matchedSale = sales.find((s) => Number(s.ticketNumber) === ticketNum);
      if (!matchedSale) {
        await sendTelegramMessage(
          chatId,
          `❌ No se encontró el ticket <b>#${ticketNum}</b> en <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return {
          status: 200,
          body: { ok: false, intent: 'delete_ticket', ticketNumber: ticketNum, reason: 'not_found' },
        };
      }

      const batch = adminDb.batch();
      const nowIso = new Date().toISOString();
      const stockWorkingMap = new Map<string, number>();
      const restoredLines: string[] = [];

      const saleItemsList = Array.isArray(matchedSale.items) ? matchedSale.items : [];
      for (const item of saleItemsList) {
        const qty = Math.max(0, Number(item.quantity || 0));
        if (qty <= 0) continue;
        const matchedProd = findMatchingProduct(products, String(item.productName || ''), item.productId);
        if (matchedProd) {
          const baseStock = stockWorkingMap.has(matchedProd.id)
            ? stockWorkingMap.get(matchedProd.id)!
            : Number(matchedProd.currentStock ?? matchedProd.stock ?? 0);
          const nextStock = Number((baseStock + qty).toFixed(2));
          stockWorkingMap.set(matchedProd.id, nextStock);
          restoredLines.push(
            `• <b>${escapeHtml(matchedProd.name)}</b>: +${qty} ${escapeHtml(matchedProd.unit || item.unit || 'und.')} (Stock: <b>${nextStock}</b>)`
          );
        }
      }

      for (const [prodId, nextStock] of stockWorkingMap.entries()) {
        batch.update(adminDb.collection('products').doc(prodId), {
          currentStock: nextStock,
          stock: nextStock,
          updatedAt: nowIso,
        });
      }

      const isFiadoSale = matchedSale.paymentMethod === 'fiado' || matchedSale.status === 'fiado';
      const reversedUSD = Number(matchedSale.totalUSD || 0);
      const reversedBs =
        Number(matchedSale.totalBs || 0) > 0
          ? Number(matchedSale.totalBs)
          : Number((reversedUSD * exchangeRate).toFixed(2));

      const matchedCustomer = customers.find((c) => {
        if (matchedSale.customerId && c.id === matchedSale.customerId) return true;
        const sCustNorm = normalizeCustomerName(String(matchedSale.customerName || ''));
        if (!sCustNorm) return false;
        return (
          normalizeCustomerName(String(c.name || '')) === sCustNorm ||
          (c.alias && normalizeCustomerName(String(c.alias)) === sCustNorm)
        );
      });

      const matchingLedgerDocs = ledgerEntries.filter((l) => {
        if (Number(l.ticketNumber) !== ticketNum) return false;
        if (matchedSale.customerId && l.customerId) {
          return l.customerId === matchedSale.customerId;
        }
        const sCustNorm = normalizeCustomerName(String(matchedSale.customerName || ''));
        const lCustNorm = normalizeCustomerName(String(l.customerName || ''));
        return !sCustNorm || !lCustNorm || sCustNorm === lCustNorm;
      });

      let fiadoLedgerSumUSD = 0;
      for (const l of matchingLedgerDocs) {
        if (l.type !== 'abono') {
          fiadoLedgerSumUSD += Number(l.amountUSD || 0);
        }
        batch.delete(adminDb.collection('ledger_entries').doc(l.id));
      }

      let customerDebtInfo = '';
      if (matchedCustomer && (isFiadoSale || fiadoLedgerSumUSD > 0)) {
        const debtToSubtract = fiadoLedgerSumUSD > 0 ? fiadoLedgerSumUSD : reversedUSD;
        const prevDebt = Number(matchedCustomer.currentDebtUSD || 0);
        const newDebt = Math.max(0, Number((prevDebt - debtToSubtract).toFixed(2)));
        batch.update(adminDb.collection('customers').doc(matchedCustomer.id), {
          currentDebtUSD: newDebt,
          ...(newDebt <= 0 ? { status: 'al_dia' } : {}),
          updatedAt: nowIso,
        });
        customerDebtInfo = `\n👤 Saldo de <b>${escapeHtml(matchedCustomer.name)}</b>: $${prevDebt.toFixed(2)} → <b>$${newDebt.toFixed(2)}</b>`;
      }

      batch.delete(adminDb.collection('sales').doc(matchedSale.id));
      await batch.commit();

      const reversedBsStr = reversedBs.toLocaleString('es-VE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      let confirmHtml =
        `🗑️ <b>Ticket #${ticketNum} eliminado en ${escapeHtml(orgName)}</b>\n` +
        `💰 Monto revertido: <b>$${reversedUSD.toFixed(2)}</b> (Bs. ${reversedBsStr})`;

      if (restoredLines.length > 0) {
        confirmHtml += `\n\n📦 <b>Inventario devuelto:</b>\n${restoredLines.join('\n')}`;
      }
      if (customerDebtInfo) {
        confirmHtml += customerDebtInfo;
      }
      confirmHtml += `\n👤 Anulado por: ${escapeHtml(senderLabel)}`;

      await sendTelegramMessage(chatId, confirmHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: {
          ok: true,
          intent: 'delete_ticket',
          orgId,
          ticketNumber: ticketNum,
          deletedSaleId: matchedSale.id,
          reversedUSD,
          restoredProductsCount: stockWorkingMap.size,
        },
      };
    }

    // -----------------------------------------------------------------------
    // 2.25 REGISTRAR PAGO / ABONO DE DEUDA POR CLIENTE ("Belkis pagó su deuda...")
    // -----------------------------------------------------------------------
    if (intent === 'debt_payment') {
      return await registerDebtPayment({
        adminDb,
        chatId,
        chatIdStr,
        orgId,
        orgName,
        rawText,
        customers,
        sales,
        ledgerEntries,
        exchangeRate,
        senderLabel,
        botToken: activeBotToken,
      });
    }

    // -----------------------------------------------------------------------
    // 2.27 CIERRE DE CAJA (DIARIO / SEMANAL / MENSUAL)
    // -----------------------------------------------------------------------
    if (intent === 'cash_close') {
      const cmd = parseCashCloseCommand(rawText) || { period: 'daily', offset: 0 };
      const closeHtml = formatCashCloseMessage(
        orgName,
        sales,
        ledgerEntries,
        exchangeRate,
        cmd
      );
      await sendTelegramMessage(chatId, closeHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: { ok: true, intent: 'cash_close', orgId, period: cmd.period, offset: cmd.offset },
      };
    }

    // -----------------------------------------------------------------------
    // 2.28 LISTADO GENERAL DE DEUDAS / FIADOS ("listado de deudas", "ver deudores")
    // -----------------------------------------------------------------------
    if (intent === 'debt_summary') {
      const summaryHtml = formatAllDebtsMessage(orgName, customers, sales, exchangeRate);
      await sendTelegramMessage(chatId, summaryHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: { ok: true, intent: 'debt_summary', orgId },
      };
    }

    // -----------------------------------------------------------------------
    // 2.3 CONSULTA DE DEUDA Y FACTURACIONES POR CLIENTE ("cuánto debe...")
    // -----------------------------------------------------------------------
    if (intent === 'debt_query') {
      const customerQuery = extractDebtQueryCustomer(rawText) || rawText;
      const matches = findMatchingCustomers(customerQuery, customers, sales, ledgerEntries);

      if (matches.length === 0) {
        const debtors = customers
          .filter((c) => Number(c.currentDebtUSD || 0) > 0)
          .sort((a, b) => Number(b.currentDebtUSD || 0) - Number(a.currentDebtUSD || 0))
          .slice(0, 5);

        let notFoundMsg = `🔍 No encontré ningún cliente llamado <i>"${escapeHtml(customerQuery)}"</i> en <b>${escapeHtml(orgName)}</b>.`;
        if (debtors.length > 0) {
          const suggestions = debtors
            .map((d) => `• <b>${escapeHtml(d.name)}</b> — $${Number(d.currentDebtUSD || 0).toFixed(2)}`)
            .join('\n');
          notFoundMsg += `\n\nClientes con saldo pendiente:\n${suggestions}`;
        }
        await sendTelegramMessage(chatId, notFoundMsg, undefined, activeBotToken);
        return { status: 200, body: { ok: true, intent: 'debt_query', matches: 0 } };
      }

      const top = matches[0];
      const second = matches[1];
      const isAmbiguous = Boolean(second && top.score < 95 && top.score - second.score < 15);

      if (isAmbiguous) {
        const listLines = matches.slice(0, 5).map((m) => {
          const usd = Number(m.currentDebtUSD || 0);
          const bsStr = Number((usd * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });
          return `• <b>${escapeHtml(m.name)}</b>: <b>$${usd.toFixed(2)}</b> (Bs. ${bsStr})`;
        });
        await sendTelegramMessage(
          chatId,
          `👥 Encontré varios clientes parecidos a <i>"${escapeHtml(customerQuery)}"</i> en <b>${escapeHtml(orgName)}</b>:\n${listLines.join('\n')}\n\nEscribe el nombre más específico para ver el detalle de facturas.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: true, intent: 'debt_query', matches: matches.length, ambiguous: true } };
      }

      const debtHtml = formatCustomerDebtMessage(orgName, top, sales, ledgerEntries, exchangeRate);
      await sendTelegramMessage(chatId, debtHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: {
          ok: true,
          intent: 'debt_query',
          customerName: top.name,
          currentDebtUSD: top.currentDebtUSD,
        },
      };
    }

    // -----------------------------------------------------------------------
    // 2.4 CONFIGURAR CLIENTE REVENDEDOR / MAYORISTA POR CHAT
    // -----------------------------------------------------------------------
    if (intent === 'set_customer_tier') {
      const cmd = parseCustomerTierCommand(rawText);
      if (!cmd) {
        await sendTelegramMessage(
          chatId,
          `⚠️ Indica el cliente a actualizar.\nEjemplo: <i>Marcar a Mamá de Mariana como revendedor</i>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'set_customer_tier', reason: 'invalid_command' } };
      }

      const matches = findMatchingCustomers(cmd.customerName, customers, [], []);
      if (matches.length === 0 || !matches[0].id) {
        await sendTelegramMessage(
          chatId,
          `🔍 No encontré al cliente <i>"${escapeHtml(cmd.customerName)}"</i> en <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'set_customer_tier', matches: 0 } };
      }

      if (matches.length > 1 && matches[0].score < 95 && matches[0].score - matches[1].score < 15) {
        const listLines = matches
          .slice(0, 5)
          .map((m) => `• <b>${escapeHtml(m.name)}</b>`)
          .join('\n');
        await sendTelegramMessage(
          chatId,
          `👥 Encontré varios clientes parecidos a <i>"${escapeHtml(cmd.customerName)}"</i>:\n${listLines}\n\nIndica el nombre completo para actualizar su tarifa.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: true, intent: 'set_customer_tier', ambiguous: true } };
      }

      const targetCust = matches[0];
      await adminDb.collection('customers').doc(targetCust.id!).update({
        priceTier: cmd.tier,
        updatedAt: new Date().toISOString(),
      });

      const responseHtml =
        cmd.tier === 'wholesale'
          ? `🏷️ <b>${escapeHtml(targetCust.name)}</b> quedó marcado como <b>Revendedor / Mayorista</b> en <b>${escapeHtml(orgName)}</b>.\nLas próximas ventas o fiados aplicarán automáticamente el precio al mayor cuando el producto lo tenga configurado.`
          : `✅ <b>${escapeHtml(targetCust.name)}</b> volvió a tarifa <b>Detal (Normal)</b> en <b>${escapeHtml(orgName)}</b>.`;

      await sendTelegramMessage(chatId, responseHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: { ok: true, intent: 'set_customer_tier', customerId: targetCust.id, priceTier: cmd.tier },
      };
    }

    // -----------------------------------------------------------------------
    // 2.4.5 ACTUALIZAR PRECIO AL MAYOR DE PRODUCTO POR CHAT
    // -----------------------------------------------------------------------
    if (intent === 'set_wholesale_price') {
      const cmd = parseSetWholesalePriceCommand(rawText, exchangeRate);
      if (!cmd) {
        await sendTelegramMessage(
          chatId,
          `⚠️ Indica el producto y el precio al mayor.\nEjemplo: <i>Precio mayor de maní salado $1.10</i>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'set_wholesale_price', reason: 'invalid_command' } };
      }

      const matchedProd = findMatchingProduct(products, cmd.productName);
      if (!matchedProd) {
        await sendTelegramMessage(
          chatId,
          `🔍 No encontré el producto <i>"${escapeHtml(cmd.productName)}"</i> en el inventario de <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'set_wholesale_price', matches: 0 } };
      }

      const wholesaleUSD = Number(cmd.wholesalePriceUSD.toFixed(2));
      await adminDb.collection('products').doc(matchedProd.id).update({
        wholesalePrice: wholesaleUSD,
        updatedAt: new Date().toISOString(),
      });

      const retailUSD = Number(matchedProd.priceUSD ?? matchedProd.price ?? 0);
      const wholesaleBsStr = Number((wholesaleUSD * exchangeRate).toFixed(2)).toLocaleString('es-VE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      await sendTelegramMessage(
        chatId,
        `🏷️ <b>Precio al mayor actualizado en ${escapeHtml(orgName)}</b>\n` +
          `• Producto: <b>${escapeHtml(matchedProd.name)}</b>\n` +
          `• Precio detal: $${retailUSD.toFixed(2)}\n` +
          `• Precio mayor / revendedor: <b>$${wholesaleUSD.toFixed(2)}</b> (Bs. ${wholesaleBsStr})`,
        undefined,
        activeBotToken
      );

      return {
        status: 200,
        body: { ok: true, intent: 'set_wholesale_price', productId: matchedProd.id, wholesalePrice: wholesaleUSD },
      };
    }

    // -----------------------------------------------------------------------
    // 2.5 CONSULTA GENERAL DE INVENTARIO ("ver inventario", "qué productos tengo")
    // -----------------------------------------------------------------------
    if (intent === 'inventory_summary') {
      const summaryHtml = formatInventorySummaryMessage(orgName, products, exchangeRate);
      await sendTelegramMessage(chatId, summaryHtml, undefined, activeBotToken);
      return {
        status: 200,
        body: { ok: true, intent: 'inventory_summary', orgId, productCount: products.length },
      };
    }

    // -----------------------------------------------------------------------
    // 3. CONSULTA RÁPIDA DE STOCK ("¿Cuánto queda de [producto]?" / "stock de ...")
    // -----------------------------------------------------------------------
    if (intent === 'stock_query') {
      const searchTerm = extractStockQueryTerm(rawText);
      const matches = searchTerm
        ? products.filter((p) => {
            const pNorm = normalizeStr(p.name);
            const pCode = normalizeStr(p.code || '');
            const qTokens = searchTerm.split(/\s+/).map(singularizeToken).filter(Boolean);
            return (
              pNorm.includes(searchTerm) ||
              searchTerm.includes(pNorm) ||
              pCode === searchTerm ||
              (qTokens.length > 0 && qTokens.every((qt) => pNorm.includes(qt)))
            );
          })
        : products.slice(0, 10);

      if (matches.length === 0) {
        await sendTelegramMessage(
          chatId,
          `🔍 No encontré ningún producto llamado <i>"${escapeHtml(searchTerm || rawText)}"</i> en el inventario de <b>${escapeHtml(orgName)}</b>.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: true, intent: 'stock_query', matches: 0 } };
      }

      const lines = matches.slice(0, 6).map((p) => {
        const stockVal = Number(p.currentStock ?? p.stock ?? 0);
        const priceUSD = Number(p.priceUSD ?? p.price ?? 0);
        const priceBs =
          p.pricingType === 'fixed_bs' && Number(p.fixedPriceBs) > 0
            ? Number(p.fixedPriceBs)
            : Number((priceUSD * exchangeRate).toFixed(2));
        const priceBsStr = priceBs.toLocaleString('es-VE', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const unit = p.unit || 'und.';
        const wholesaleTag =
          typeof p.wholesalePrice === 'number' && p.wholesalePrice > 0
            ? ` | Mayor: <b>$${Number(p.wholesalePrice).toFixed(2)}</b>`
            : '';
        return `• <b>${escapeHtml(p.name)}</b>: <b>${stockVal}</b> ${escapeHtml(unit)} — <b>$${priceUSD.toFixed(2)}</b> (Bs. ${priceBsStr})${wholesaleTag}`;
      });

      await sendTelegramMessage(
        chatId,
        `📊 <b>Stock actual en ${escapeHtml(orgName)}</b>\n${lines.join('\n')}`,
        undefined,
        activeBotToken
      );
      return { status: 200, body: { ok: true, intent: 'stock_query', matches: matches.length } };
    }

    // -----------------------------------------------------------------------
    // 4. CARGA / ALTA DE INVENTARIO POR CHAT
    // -----------------------------------------------------------------------
    if (intent === 'inventory_add') {
      const parsedInvItems = await parseInventoryAddWithGemini(rawText, products, exchangeRate);
      if (parsedInvItems.length === 0) {
        await sendTelegramMessage(
          chatId,
          `📦 No pude entender qué productos cargar al inventario en: <i>"${escapeHtml(rawText)}"</i>.\n\nEjemplo:\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>\n• <i>Cargar 10 aceites a 350 bs</i>`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'inventory_add', reason: 'no_items' } };
      }

      const batch = adminDb.batch();
      const nowIso = new Date().toISOString();
      const summaryLines: string[] = [];

      for (const item of parsedInvItems) {
        const matched = findMatchingProduct(products, item.productName, item.productId);
        const qty = Math.max(0.01, Number(item.quantity || 1));

        if (matched) {
          const prevStock = Number(matched.currentStock ?? matched.stock ?? 0);
          const newStock = Number((prevStock + qty).toFixed(2));
          const finalPriceUSD =
            typeof item.priceUSD === 'number' && item.priceUSD > 0
              ? Number(item.priceUSD.toFixed(2))
              : Number(matched.priceUSD ?? matched.price ?? 0);
          const finalWholesaleUSD =
            typeof item.wholesalePrice === 'number' && item.wholesalePrice > 0
              ? Number(item.wholesalePrice.toFixed(2))
              : undefined;

          batch.update(adminDb.collection('products').doc(matched.id), {
            currentStock: newStock,
            stock: newStock,
            priceUSD: finalPriceUSD,
            price: finalPriceUSD,
            ...(finalWholesaleUSD !== undefined ? { wholesalePrice: finalWholesaleUSD } : {}),
            updatedAt: nowIso,
          });

          const unit = matched.unit || item.unit || 'uds';
          const effectiveWholesale =
            finalWholesaleUSD ??
            (typeof matched.wholesalePrice === 'number' && matched.wholesalePrice > 0
              ? Number(matched.wholesalePrice)
              : undefined);
          const wholesaleNote =
            effectiveWholesale !== undefined ? ` — Mayor: <b>$${effectiveWholesale.toFixed(2)}</b>` : '';
          summaryLines.push(
            `• <b>${escapeHtml(matched.name)}</b>: +${qty} ${escapeHtml(unit)} (Stock total: <b>${newStock}</b>) — Precio: <b>$${finalPriceUSD.toFixed(2)}</b>${wholesaleNote}`
          );
        } else {
          const newId = `prod-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
          const cleanName = item.productName.trim();
          const finalPriceUSD =
            typeof item.priceUSD === 'number' && item.priceUSD > 0
              ? Number(item.priceUSD.toFixed(2))
              : 0;
          const finalWholesaleUSD =
            typeof item.wholesalePrice === 'number' && item.wholesalePrice > 0
              ? Number(item.wholesalePrice.toFixed(2))
              : undefined;
          const costUSD = finalPriceUSD > 0 ? Number((finalPriceUSD / 1.3).toFixed(2)) : 0;
          const prefix = normalizeStr(cleanName).replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'PRD';
          const code = `${prefix}-${String(Date.now()).slice(-3)}`;
          const unit = item.unit || 'und.';

          batch.set(adminDb.collection('products').doc(newId), {
            id: newId,
            organization_id: orgId,
            name: cleanName,
            code,
            category: 'Víveres Secos',
            unit,
            costUSD,
            priceUSD: finalPriceUSD,
            price: finalPriceUSD,
            ...(finalWholesaleUSD !== undefined ? { wholesalePrice: finalWholesaleUSD } : {}),
            marginPercent: 30,
            currentStock: qty,
            stock: qty,
            minStock: 5,
            supplier: `Telegram (${senderLabel})`,
            barcode: '',
            pricingType: 'usd_anchored',
            createdAt: nowIso,
            updatedAt: nowIso,
          });

          const wholesaleNote =
            finalWholesaleUSD !== undefined ? ` — Mayor: <b>$${finalWholesaleUSD.toFixed(2)}</b>` : '';
          summaryLines.push(
            `• <b>${escapeHtml(cleanName)}</b> <i>(Nuevo)</i>: +${qty} ${escapeHtml(unit)} (Stock total: <b>${qty}</b>) — Precio: <b>$${finalPriceUSD.toFixed(2)}</b>${wholesaleNote}`
          );
        }
      }

      await batch.commit();

      await sendTelegramMessage(
        chatId,
        `📦 <b>Inventario actualizado en ${escapeHtml(orgName)}</b>\n${summaryLines.join('\n')}\n👤 Por: ${escapeHtml(senderLabel)}`,
        undefined,
        activeBotToken
      );

      return {
        status: 200,
        body: { ok: true, intent: 'inventory_add', orgId, updatedCount: summaryLines.length },
      };
    }

    // -----------------------------------------------------------------------
    // 5. VENTA O FIADO POR CHAT
    // -----------------------------------------------------------------------
    let parsedItems: Array<{
      productId?: string;
      productName: string;
      productCode?: string;
      quantity: number;
      unit?: string;
      priceUSD?: number;
      rawMention?: string;
    }> = [];
    let isCreditOrDebt = false;
    let paymentMethodHint = '';
    let detectedCustomerId = '';
    let detectedCustomerName = '';

    const geminiResult = await processSaleWithGemini({
      text: rawText,
      catalog: products.map((p) => ({
        id: p.id,
        name: p.name,
        code: p.code || '',
        priceUSD: Number(p.priceUSD ?? p.price ?? 0),
        unit: p.unit || 'und.',
        currentStock: Number(p.currentStock ?? p.stock ?? 0),
      })),
      knownCustomers: customers.map((c) => ({
        id: c.id,
        name: c.name,
        alias: c.alias || '',
      })),
    });

    if (!('fallback' in geminiResult) && geminiResult.items && geminiResult.items.length > 0) {
      const g = geminiResult as ParseSaleResponse;
      parsedItems = g.items;
      isCreditOrDebt = Boolean(g.isCreditOrDebt);
      paymentMethodHint = g.paymentMethodHint || '';
      detectedCustomerId = g.customerId || '';
      detectedCustomerName = g.customerName || '';
    } else {
      const local = parseSaleTextLocally(rawText, products, customers, exchangeRate);
      parsedItems = local.items.map((i) => ({
        productId: i.productId,
        productName: i.productName,
        productCode: i.productCode,
        quantity: i.quantity,
        unit: i.unit,
        priceUSD: i.priceUSD,
      }));
      isCreditOrDebt = local.isCreditOrDebt;
      paymentMethodHint = local.paymentMethodHint || '';
      detectedCustomerId = local.customer?.id || '';
      detectedCustomerName = local.detectedCustomerName || '';
    }

    if (parsedItems.length === 0) {
      await sendTelegramMessage(
        chatId,
        `🤔 No pude identificar productos del inventario en: <i>"${escapeHtml(rawText)}"</i>.\n\nEscribe <b>ayuda</b> (o <code>/help</code>) para ver la guía completa de comandos de <b>${escapeHtml(orgName)}</b>.`,
        undefined,
        activeBotToken
      );
      return { status: 200, body: { ok: false, reason: 'no_items_detected' } };
    }

    // If an open order is active, accumulate matched items instead of generating separate tickets
    if (activeOpenOrder) {
      let workingOrder = activeOpenOrder;
      const addedLabels: string[] = [];
      for (const item of parsedItems) {
        const matched = findMatchingProduct(products, item.productName, item.productId);
        if (!matched) continue;
        const qty = Math.max(0.01, Number(item.quantity || 1));
        const manualPriceSource = item.rawMention || (parsedItems.length === 1 ? rawText : '');
        const manualPriceUSD = extractManualPriceUSD(manualPriceSource, exchangeRate);
        workingOrder = accumulateProductIntoOpenOrder({
          order: workingOrder,
          product: matched,
          quantity: qty,
          exchangeRate,
          ...(manualPriceUSD && manualPriceUSD > 0 ? { forcePriceUSD: manualPriceUSD } : {}),
        });
        addedLabels.push(`${qty} ${matched.unit || 'und.'} ${matched.name}`);
      }

      if (addedLabels.length === 0) {
        await sendTelegramMessage(
          chatId,
          `🔍 No encontré esos productos en el catálogo de <b>${escapeHtml(orgName)}</b> para sumarlos a la orden de <b>${escapeHtml(activeOpenOrder.customerName)}</b>.`,
          undefined,
          activeBotToken
        );
        return { status: 200, body: { ok: false, intent: 'open_order_item_not_found', orgId } };
      }

      await adminDb.collection('telegram_open_orders').doc(openOrderDocId).set(workingOrder);
      const { html, replyMarkup } = formatOpenOrderSummaryReply(
        orgName,
        workingOrder,
        addedLabels.join(', ')
      );
      await sendTelegramMessage(chatId, html, replyMarkup, activeBotToken);
      return {
        status: 200,
        body: {
          ok: true,
          intent: 'open_order_item_added',
          orgId,
          orderId: workingOrder.id,
          itemsCount: workingOrder.items.length,
        },
      };
    }

    const paymentMethod = isCreditOrDebt
      ? 'fiado'
      : paymentMethodHint || 'efectivo_usd';
    const isFiado = paymentMethod === 'fiado' || isCreditOrDebt;
    const customerNameRaw = (detectedCustomerName || (isFiado ? 'Cliente Fiado' : 'Consumidor Final')).trim();

    // Resolve registered customer BEFORE pricing items so wholesale/reseller priceTier applies
    const matchedRegisteredCustomer =
      (detectedCustomerId ? customers.find((c) => c.id === detectedCustomerId) : undefined) ||
      (detectedCustomerName
        ? customers.find(
            (c) =>
              normalizeCustomerName(String(c.name || '')) === normalizeCustomerName(detectedCustomerName) ||
              (c.alias &&
                normalizeCustomerName(String(c.alias)) === normalizeCustomerName(detectedCustomerName))
          ) ||
          (() => {
            const fuzzy = findMatchingCustomers(detectedCustomerName, customers, [], []);
            return fuzzy.length > 0 && fuzzy[0].id
              ? customers.find((c) => c.id === fuzzy[0].id)
              : undefined;
          })()
        : undefined);

    const customerName = matchedRegisteredCustomer?.name || customerNameRaw;
    const customerIsWholesale = matchedRegisteredCustomer?.priceTier === 'wholesale';
    const messageRequestsWholesale = hasWholesaleMessageHint(rawText);
    const applyWholesaleTier = customerIsWholesale || messageRequestsWholesale;

    const batch = adminDb.batch();
    const nowIso = new Date().toISOString();
    const saleItems: any[] = [];
    let totalUSD = 0;
    let totalBs = 0;
    let wholesaleApplied = false;

    for (const item of parsedItems) {
      const matched = findMatchingProduct(products, item.productName, item.productId);

      const qty = Math.max(0.01, Number(item.quantity || 1));
      const manualPriceSource = item.rawMention || (parsedItems.length === 1 ? rawText : '');
      const manualPriceUSD = extractManualPriceUSD(manualPriceSource, exchangeRate);

      let pricingType = matched?.pricingType || 'usd_anchored';
      let fixedPriceBs = Number(matched?.fixedPriceBs || 0);
      let unitPriceUSD = 0;

      if (manualPriceUSD !== undefined && manualPriceUSD > 0) {
        // Respect explicit manual price stated by the user
        pricingType = 'usd_anchored';
        fixedPriceBs = 0;
        unitPriceUSD = manualPriceUSD;
      } else if (
        applyWholesaleTier &&
        matched &&
        typeof matched.wholesalePrice === 'number' &&
        matched.wholesalePrice > 0
      ) {
        pricingType = 'usd_anchored';
        fixedPriceBs = 0;
        unitPriceUSD = Number(matched.wholesalePrice);
        wholesaleApplied = true;
      } else {
        unitPriceUSD = matched ? Number(matched.priceUSD ?? matched.price ?? 0) : Number(item.priceUSD || 0);
      }

      const subtotalBs =
        pricingType === 'fixed_bs' && fixedPriceBs > 0
          ? Number((fixedPriceBs * qty).toFixed(2))
          : Number((unitPriceUSD * qty * exchangeRate).toFixed(2));
      const subtotalUSD =
        pricingType === 'fixed_bs' && fixedPriceBs > 0
          ? Number((subtotalBs / exchangeRate).toFixed(2))
          : Number((unitPriceUSD * qty).toFixed(2));

      totalUSD += subtotalUSD;
      totalBs += subtotalBs;

      saleItems.push({
        productId: matched?.id || item.productId || `unlisted-${Date.now()}`,
        productName: matched?.name || item.productName,
        productCode: matched?.code || item.productCode || '',
        quantity: qty,
        priceUSD: unitPriceUSD,
        subtotalUSD,
        subtotalBs,
        unit: matched?.unit || item.unit || 'und.',
        pricingType,
        ...(fixedPriceBs > 0 ? { fixedPriceBs } : {}),
      });

      if (matched) {
        const prevStock = Number(matched.currentStock ?? matched.stock ?? 0);
        const nextStock = Math.max(0, Number((prevStock - qty).toFixed(2)));
        batch.update(adminDb.collection('products').doc(matched.id), {
          currentStock: nextStock,
          stock: nextStock,
          updatedAt: nowIso,
        });
      }
    }

    totalUSD = Number(totalUSD.toFixed(2));
    totalBs = Number(totalBs.toFixed(2));

    let maxTicket = 0;
    salesSnap?.docs.forEach((s) => {
      const t = Number(s.data()?.ticketNumber || 0);
      if (t > maxTicket) maxTicket = t;
    });
    const nextTicketNumber = maxTicket + 1;

    const saleId = `sale-${Date.now()}`;
    const nowDate = new Date();
    const timeStr = nowDate.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

    let customerId = matchedRegisteredCustomer?.id || detectedCustomerId;
    let newDebtUSD = 0;

    if (isFiado) {
      const existingCustomer = matchedRegisteredCustomer;

      if (!existingCustomer) {
        customerId = `cust-${Date.now()}`;
        newDebtUSD = totalUSD;
        batch.set(adminDb.collection('customers').doc(customerId), {
          id: customerId,
          organization_id: orgId,
          name: customerName,
          phone: '',
          address: 'Registrado vía Telegram',
          creditLimitUSD: 100,
          currentDebtUSD: newDebtUSD,
          lastPurchaseDate: 'Hoy',
          status: 'al_dia',
          priceTier: 'retail',
          updatedAt: nowIso,
        });
      } else {
        customerId = existingCustomer.id;
        const prevDebt = Number(existingCustomer.currentDebtUSD || 0);
        newDebtUSD = Number((prevDebt + totalUSD).toFixed(2));
        batch.update(adminDb.collection('customers').doc(customerId), {
          currentDebtUSD: newDebtUSD,
          lastPurchaseDate: 'Hoy',
          updatedAt: nowIso,
        });
      }

      const ledgerId = `ledger-${Date.now()}`;
      batch.set(adminDb.collection('ledger_entries').doc(ledgerId), {
        id: ledgerId,
        organization_id: orgId,
        customerId,
        customerName,
        date: 'Hoy',
        time: timeStr,
        type: 'fiado',
        amountUSD: totalUSD,
        amountBs: totalBs,
        exchangeRate,
        paymentMethod: 'fiado',
        details: saleItems.map((i) => `${i.quantity}x ${i.productName}`).join(', '),
        ticketNumber: nextTicketNumber,
        previousDebtUSD: Number((newDebtUSD - totalUSD).toFixed(2)),
        newDebtUSD,
      });
    }

    const orderType: 'wholesale' | 'retail' = applyWholesaleTier ? 'wholesale' : 'retail';

    const savedSaleObj = {
      id: saleId,
      organization_id: orgId,
      ticketNumber: nextTicketNumber,
      date: 'Hoy',
      time: timeStr,
      customerName,
      ...(customerId ? { customerId } : {}),
      items: saleItems,
      totalUSD,
      totalBs,
      exchangeRate,
      paymentMethod,
      status: isFiado ? 'fiado' : 'saldada',
      orderType,
      notes: `Registrado vía Telegram (${senderLabel})`,
      cashier: `Telegram: ${senderLabel}`,
      createdAt: nowIso,
      source: 'telegram',
      telegramChatId: chatIdStr,
    };

    batch.set(adminDb.collection('sales').doc(saleId), savedSaleObj);

    await batch.commit();

    const itemsLines = saleItems
      .map(
        (i) =>
          `• ${i.quantity} ${escapeHtml(i.unit)} <b>${escapeHtml(i.productName)}</b> ($${i.subtotalUSD.toFixed(2)})`
      )
      .join('\n');

    const totalBsFormatted = totalBs.toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    let receipt =
      `✅ <b>${isFiado ? 'Fiado registrado' : 'Venta registrada'} en ${escapeHtml(orgName)}</b>\n` +
      (orderType === 'wholesale' ? `🏷️ <b>Pedido al Mayor / Revendedor</b>\n` : '') +
      `${itemsLines}\n` +
      `💰 Total: <b>$${totalUSD.toFixed(2)}</b> (Bs. ${totalBsFormatted})`;

    if (wholesaleApplied && orderType !== 'wholesale') {
      receipt += `\n🏷️ <i>Tarifa Revendedor aplicada</i>`;
    }
    if (isFiado) {
      receipt += `\n👤 Cliente: <b>${escapeHtml(customerName)}</b> (Saldo: $${newDebtUSD.toFixed(2)})`;
    }
    receipt += `\n🧾 Ticket #${nextTicketNumber} • Por: ${escapeHtml(senderLabel)}`;

    await sendTelegramMessage(chatId, receipt, undefined, activeBotToken);

    if (orderType === 'wholesale') {
      const forwardableNote = formatForwardableOrderNote({
        orgId,
        orgName,
        sale: savedSaleObj,
        settings,
        exchangeRate,
      });
      await sendTelegramMessage(chatId, forwardableNote, undefined, activeBotToken);
    }

    return {
      status: 200,
      body: {
        ok: true,
        intent: 'sale',
        orgId,
        saleId,
        ticketNumber: nextTicketNumber,
        totalUSD,
        totalBs,
        status: isFiado ? 'fiado' : 'saldada',
        orderType,
      },
    };
  } catch (err: any) {
    console.error('[Telegram] Error procesando webhook:', err);
    await sendTelegramMessage(
      chatId,
      '❌ Ocurrió un error temporal al procesar tu mensaje. Por favor intenta de nuevo en unos segundos.',
      undefined,
      activeBotToken
    );
    return { status: 200, body: { ok: false, error: err?.message || 'Error interno' } };
  }
}
