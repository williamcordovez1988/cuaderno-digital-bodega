import { getAdminDb, isAdminSdkConfigured } from './firebaseAdmin.ts';
import {
  escapeHtml,
  parseLocalizedNumber,
  sendTelegramMessage,
} from './telegramLogic.ts';

const DEFAULT_ORG_ID =
  process.env.PAGO_MOVIL_DEFAULT_ORG_ID ||
  process.env.DEFAULT_ORG_ID ||
  'org-1797210805914-2776';

const CARACAS_OFFSET_MS = 4 * 60 * 60 * 1000;

function normalizeText(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function getCaracasDateKey(timestampMs: number): string {
  const wall = new Date(timestampMs - CARACAS_OFFSET_MS);
  const y = wall.getUTCFullYear();
  const m = String(wall.getUTCMonth() + 1).padStart(2, '0');
  const d = String(wall.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseTimestampMs(rawTs: any, fallbackText = ''): number {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs > 1e12 ? rawTs : rawTs * 1000;
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const latam = rawTs.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (latam) {
      const h = latam[4] ? Number(latam[4]) : 12;
      const min = latam[5] ? Number(latam[5]) : 0;
      return (
        Date.UTC(Number(latam[3]), Number(latam[2]) - 1, Number(latam[1]), h, min, 0) +
        CARACAS_OFFSET_MS
      );
    }
    const parsed = Date.parse(rawTs);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const textDate = fallbackText.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (textDate) {
    return (
      Date.UTC(Number(textDate[3]), Number(textDate[2]) - 1, Number(textDate[1]), 12, 0, 0) +
      CARACAS_OFFSET_MS
    );
  }
  return Date.now();
}

function extractPhoneDigits(raw?: string): string {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('58') && digits.length >= 12) {
    return `0${digits.slice(2, 12)}`;
  }
  if (digits.length === 10 && digits.startsWith('4')) {
    return `0${digits}`;
  }
  return digits.slice(-11);
}

const KNOWN_VE_BANKS: Array<[RegExp, string]> = [
  [/\bbanesco\b/i, 'Banesco'],
  [/\b(?:bdv|banco\s+de\s+venezuela|venezuela)\b/i, 'Banco de Venezuela'],
  [/\bmercantil\b/i, 'Mercantil'],
  [/\b(?:provincial|bbva)\b/i, 'BBVA Provincial'],
  [/\bbnc\b/i, 'BNC'],
  [/\bbancamiga\b/i, 'Bancamiga'],
  [/\btesoro\b/i, 'Banco del Tesoro'],
  [/\bbicentenario\b/i, 'Bicentenario'],
  [/\bbanplus\b/i, 'Banplus'],
  [/\bbancaribe\b/i, 'Bancaribe'],
  [/\bexterior\b/i, 'Banco Exterior'],
];

export interface ParsedBankAlert {
  orgId: string;
  amountBs: number;
  reference: string;
  bank: string;
  senderPhone: string;
  timestampMs: number;
  dateKey: string;
  dedupKey: string;
  rawText: string;
}

export function buildPagoMovilDedupKey(
  orgId: string,
  reference: string,
  amountBs: number,
  dateKey: string
): string {
  const cleanRef = (reference || 'SINREF').replace(/[^a-zA-Z0-9_-]/g, '').toUpperCase() || 'SINREF';
  const cleanAmt = Number(amountBs).toFixed(2);
  return `${orgId}__${cleanRef}__${cleanAmt}__${dateKey}`;
}

export function parseBankAlertPayload(payload: Record<string, any>): ParsedBankAlert | null {
  if (!payload || typeof payload !== 'object') return null;

  const orgId = String(
    payload.orgId || payload.organizationId || payload.organization_id || DEFAULT_ORG_ID
  ).trim();
  const rawText = String(
    payload.rawText || payload.text || payload.message || payload.body || payload.sms || ''
  ).trim();

  // 1. Amount in Bs
  let amountBs = 0;
  if (payload.amountBs !== undefined && payload.amountBs !== null && payload.amountBs !== '') {
    amountBs =
      typeof payload.amountBs === 'number'
        ? payload.amountBs
        : parseLocalizedNumber(String(payload.amountBs));
  } else if (payload.amount !== undefined && payload.amount !== null && payload.amount !== '') {
    amountBs =
      typeof payload.amount === 'number'
        ? payload.amount
        : parseLocalizedNumber(String(payload.amount));
  } else if (rawText) {
    const bsBefore = rawText.match(
      /(?:bs\.?s?|ves|bol[ií]vares|monto)\s*[:\-]?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?![\d.,])/i
    );
    const bsAfter = rawText.match(
      /(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:bs\.?s?|ves|bol[ií]vares)\b/i
    );
    const numToken = bsBefore?.[1] || bsAfter?.[1] || '';
    if (numToken) {
      amountBs = parseLocalizedNumber(numToken);
    }
  }

  if (!Number.isFinite(amountBs) || amountBs <= 0) {
    return null;
  }
  amountBs = Number(amountBs.toFixed(2));

  // 2. Reference
  let reference = String(payload.reference || payload.ref || payload.referencia || '').trim();
  if (!reference && rawText) {
    const refMatch = rawText.match(
      /(?:ref(?:erencia)?\.?|nro\.?\s*ref|comprobante|operaci[oó]n)\s*(?:#|:|n°|no\.?)?\s*([a-z0-9-]{3,24})\b/i
    );
    if (refMatch?.[1]) {
      reference = refMatch[1].trim();
    }
  }
  reference = reference.toUpperCase();

  // 3. Sender phone
  let senderPhone = String(payload.senderPhone || payload.phone || payload.telefono || '').trim();
  if (!senderPhone && rawText) {
    const phoneMatch = rawText.match(/(?:\+?58[-\s]?)?(0?4(?:12|14|16|24|26)[-\s]?\d{7})\b/);
    if (phoneMatch?.[0]) {
      senderPhone = extractPhoneDigits(phoneMatch[0]);
    }
  } else if (senderPhone) {
    senderPhone = extractPhoneDigits(senderPhone);
  }

  // 4. Bank
  let bank = String(payload.bank || payload.banco || '').trim();
  if (!bank && rawText) {
    for (const [rx, name] of KNOWN_VE_BANKS) {
      if (rx.test(rawText)) {
        bank = name;
        break;
      }
    }
  }

  // 5. Timestamp & Caracas date key
  const timestampMs = parseTimestampMs(payload.timestamp || payload.date || payload.fecha, rawText);
  const dateKey = getCaracasDateKey(timestampMs);
  const dedupKey = buildPagoMovilDedupKey(orgId, reference, amountBs, dateKey);

  return {
    orgId,
    amountBs,
    reference,
    bank: bank || 'Pago Móvil',
    senderPhone,
    timestampMs,
    dateKey,
    dedupKey,
    rawText,
  };
}

export interface DebtMatchResult {
  kind: 'exact' | 'needs_confirmation' | 'unmatched';
  customer?: {
    id: string;
    name: string;
    phone?: string;
    currentDebtUSD: number;
  };
  matchedTicketNumber?: number;
  roundingDiffUSD?: number;
  confidenceScore?: number;
}

export interface ReconciliationThresholds {
  exactMaxDiffUSD?: number;
  exactMaxDiffBs?: number;
  roundingMaxPercent?: number;
  roundingMaxDiffUSD?: number;
}

export function findDebtMatchCandidate(
  params: {
    amountBs: number;
    amountUSD: number;
    exchangeRate: number;
    senderPhone?: string;
    customers: any[];
    sales?: any[];
  },
  thresholds: ReconciliationThresholds = {}
): DebtMatchResult {
  const { amountBs, amountUSD, exchangeRate, senderPhone = '', customers, sales = [] } = params;
  const exactMaxDiffUSD = thresholds.exactMaxDiffUSD ?? 0.03;
  const exactMaxDiffBs = thresholds.exactMaxDiffBs ?? 25;
  const roundingMaxPercent =
    thresholds.roundingMaxPercent ?? (Number(process.env.PAGO_MOVIL_ROUNDING_MAX_PCT) || 0.2);
  const roundingMaxDiffUSD =
    thresholds.roundingMaxDiffUSD ?? (Number(process.env.PAGO_MOVIL_ROUNDING_MAX_USD) || 1.5);

  const activeDebtors = customers.filter((c) => Number(c.currentDebtUSD || 0) > 0.005);
  if (activeDebtors.length === 0) {
    return { kind: 'unmatched' };
  }

  const phoneNorm = extractPhoneDigits(senderPhone);

  interface ScoredCandidate {
    customer: any;
    targetUSD: number;
    matchedTicketNumber?: number;
    absDiffUSD: number;
    absDiffBs: number;
    pctDiff: number;
    phoneMatches: boolean;
    isExact: boolean;
    isWithinRounding: boolean;
    score: number;
  }

  const scoredList: ScoredCandidate[] = [];

  for (const cust of activeDebtors) {
    const custDebtUSD = Number(Number(cust.currentDebtUSD || 0).toFixed(2));
    const custPhoneNorm = extractPhoneDigits(String(cust.phone || ''));
    const phoneMatches = Boolean(phoneNorm && custPhoneNorm && phoneNorm.slice(-10) === custPhoneNorm.slice(-10));

    // Targets: total customer debt, plus individual open fiado tickets for that customer
    const targets: Array<{ usd: number; ticketNumber?: number }> = [{ usd: custDebtUSD }];
    for (const s of sales) {
      if (s.paymentMethod !== 'fiado' && s.status !== 'fiado') continue;
      if (s.status === 'saldada' || s.status === 'anulada') continue;
      const belongs =
        (s.customerId && s.customerId === cust.id) ||
        (s.customerName && normalizeText(s.customerName) === normalizeText(cust.name));
      const tUSD = Number(Number(s.totalUSD || 0).toFixed(2));
      if (belongs && tUSD > 0 && tUSD <= custDebtUSD + 0.05) {
        targets.push({ usd: tUSD, ticketNumber: Number(s.ticketNumber || 0) || undefined });
      }
    }

    let bestForCust: ScoredCandidate | null = null;

    for (const tgt of targets) {
      const absDiffUSD = Math.abs(amountUSD - tgt.usd);
      const absDiffBs = Math.abs(amountBs - tgt.usd * exchangeRate);
      const pctDiff = tgt.usd > 0 ? absDiffUSD / tgt.usd : 1;

      const isExact = absDiffUSD <= exactMaxDiffUSD || absDiffBs <= exactMaxDiffBs;
      const isWithinRounding =
        isExact || pctDiff <= roundingMaxPercent || absDiffUSD <= roundingMaxDiffUSD;

      if (!isWithinRounding) continue;

      let score = 100 - pctDiff * 100 - absDiffUSD * 5;
      if (isExact) score += 50;
      if (phoneMatches) score += 40;
      if (!tgt.ticketNumber) score += 5; // Prefer settling full customer balance on tie

      if (!bestForCust || score > bestForCust.score) {
        bestForCust = {
          customer: cust,
          targetUSD: tgt.usd,
          matchedTicketNumber: tgt.ticketNumber,
          absDiffUSD,
          absDiffBs,
          pctDiff,
          phoneMatches,
          isExact,
          isWithinRounding,
          score,
        };
      }
    }

    if (bestForCust) {
      scoredList.push(bestForCust);
    }
  }

  if (scoredList.length === 0) {
    return { kind: 'unmatched' };
  }

  scoredList.sort((a, b) => b.score - a.score);
  const top = scoredList[0];
  const second = scoredList[1];

  const isAmbiguousTie = Boolean(
    second && Math.abs(top.score - second.score) < 10 && !top.phoneMatches
  );

  const roundingDiffUSD = Number((amountUSD - Number(top.customer.currentDebtUSD || 0)).toFixed(2));

  if (top.isExact && !isAmbiguousTie && !top.matchedTicketNumber) {
    return {
      kind: 'exact',
      customer: {
        id: top.customer.id,
        name: String(top.customer.name || 'Cliente'),
        phone: top.customer.phone || undefined,
        currentDebtUSD: Number(Number(top.customer.currentDebtUSD || 0).toFixed(2)),
      },
      roundingDiffUSD,
      confidenceScore: top.score,
    };
  }

  return {
    kind: 'needs_confirmation',
    customer: {
      id: top.customer.id,
      name: String(top.customer.name || 'Cliente'),
      phone: top.customer.phone || undefined,
      currentDebtUSD: Number(Number(top.customer.currentDebtUSD || 0).toFixed(2)),
    },
    ...(top.matchedTicketNumber ? { matchedTicketNumber: top.matchedTicketNumber } : {}),
    roundingDiffUSD,
    confidenceScore: top.score,
  };
}

export async function handlePagoMovilWebhook(
  payload: Record<string, any>,
  secretHeader?: string | null
): Promise<{ status: number; body: Record<string, unknown> }> {
  const configuredSecret = process.env.PAGO_MOVIL_WEBHOOK_SECRET;
  if (configuredSecret && secretHeader !== configuredSecret) {
    return {
      status: 401,
      body: { ok: false, error: 'Token secreto inválido (x-webhook-secret).' },
    };
  }

  if (!isAdminSdkConfigured()) {
    return {
      status: 503,
      body: { ok: false, error: 'FIREBASE_SERVICE_ACCOUNT_JSON no configurado.' },
    };
  }

  const parsed = parseBankAlertPayload(payload || {});
  if (!parsed) {
    return {
      status: 400,
      body: { ok: false, error: 'No se pudo extraer un monto válido en Bolívares de la alerta.' },
    };
  }

  const adminDb = getAdminDb()!;
  const alertRef = adminDb.collection('pago_movil_alerts').doc(parsed.dedupKey);

  // Atomic idempotency check
  try {
    await alertRef.create({
      dedupKey: parsed.dedupKey,
      orgId: parsed.orgId,
      amountBs: parsed.amountBs,
      reference: parsed.reference,
      bank: parsed.bank,
      senderPhone: parsed.senderPhone,
      dateKey: parsed.dateKey,
      status: 'processing',
      createdAt: new Date().toISOString(),
    });
  } catch (err: any) {
    if (err?.code === 6 || String(err?.message || '').includes('ALREADY_EXISTS')) {
      return {
        status: 200,
        body: { ok: true, duplicate: true, dedupKey: parsed.dedupKey },
      };
    }
    throw err;
  }

  const [orgSnap, settingsSnap, customersSnap, salesSnap, botQuerySnap] = await Promise.all([
    adminDb.collection('organizations').doc(parsed.orgId).get(),
    adminDb.collection('settings').doc(parsed.orgId).get(),
    adminDb.collection('customers').where('organization_id', '==', parsed.orgId).get(),
    adminDb.collection('sales').where('organization_id', '==', parsed.orgId).get(),
    adminDb
      .collection('telegram_bots')
      .where('organizationId', '==', parsed.orgId)
      .where('active', '==', true)
      .limit(1)
      .get(),
  ]);

  const orgData = orgSnap.exists ? (orgSnap.data() as any) : {};
  const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
  const activeBotToken =
    String(
      (!botQuerySnap.empty ? botQuerySnap.docs[0].data()?.botToken : '') ||
        orgData?.telegramBotToken ||
        process.env.TELEGRAM_BOT_TOKEN ||
        ''
    ).trim() || undefined;
  const orgName = String(
    settings?.bodegaName ||
      orgData?.nombre_negocio ||
      (parsed.orgId === 'org-1797210805914-2776' ? 'LidaSnacks' : 'Mi Bodega')
  );
  const chatIds: string[] = Array.isArray(orgData?.telegramChatIds)
    ? orgData.telegramChatIds.map(String)
    : [];

  const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;
  const amountUSD = Number((parsed.amountBs / exchangeRate).toFixed(2));

  const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
  const sales = salesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));

  const match = findDebtMatchCandidate({
    amountBs: parsed.amountBs,
    amountUSD,
    exchangeRate,
    senderPhone: parsed.senderPhone,
    customers,
    sales,
  });

  const nowIso = new Date().toISOString();
  const timeStr = new Date().toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });
  const amountBsStr = parsed.amountBs.toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const refDisplay = parsed.reference || 'S/N';

  const notifyAll = async (html: string, replyMarkup?: Record<string, unknown>) => {
    await Promise.all(
      chatIds.map((cid) => sendTelegramMessage(cid, html, replyMarkup, activeBotToken))
    );
  };

  // -------------------------------------------------------------------------
  // CASE 1: EXACT MATCH -> Auto-reconcile customer debt + ledger_entries
  // -------------------------------------------------------------------------
  if (match.kind === 'exact' && match.customer) {
    const cust = match.customer;
    const prevDebtUSD = cust.currentDebtUSD;
    const rawNewDebt = Math.max(0, Number((prevDebtUSD - amountUSD).toFixed(2)));
    // Exact tolerances within $0.03 close cleanly to $0.00
    const newDebtUSD = rawNewDebt <= 0.03 ? 0 : rawNewDebt;
    const ledgerId = `led-${Date.now()}`;

    const batch = adminDb.batch();
    batch.update(adminDb.collection('customers').doc(cust.id), {
      currentDebtUSD: newDebtUSD,
      ...(newDebtUSD <= 0 ? { status: 'al_dia' } : {}),
      updatedAt: nowIso,
    });

    batch.set(adminDb.collection('ledger_entries').doc(ledgerId), {
      id: ledgerId,
      organization_id: parsed.orgId,
      customerId: cust.id,
      customerName: cust.name,
      date: 'Hoy',
      time: timeStr,
      type: 'abono',
      amountUSD,
      amountBs: parsed.amountBs,
      exchangeRate,
      paymentMethod: 'Pago Móvil',
      reference: parsed.reference || `PM-${parsed.dateKey}`,
      details: `Pago Móvil conciliado automáticamente (${parsed.bank} • Ref: ${refDisplay})`,
      previousDebtUSD: prevDebtUSD,
      newDebtUSD,
      createdAt: nowIso,
      source: 'bank_alert',
      dedupKey: parsed.dedupKey,
    });

    batch.update(alertRef, {
      status: 'reconciled_exact',
      amountUSD,
      exchangeRate,
      customerId: cust.id,
      ledgerId,
      updatedAt: nowIso,
    });

    await batch.commit();

    const msg =
      `🏦 <b>Pago Móvil conciliado — ${escapeHtml(orgName)}</b>\n` +
      `👤 Cliente: <b>${escapeHtml(cust.name)}</b>\n` +
      `💰 Recibido: <b>Bs. ${amountBsStr}</b> (<b>$${amountUSD.toFixed(2)}</b>)\n` +
      `🏛️ Banco: ${escapeHtml(parsed.bank)} • Ref: <code>${escapeHtml(refDisplay)}</code>\n` +
      `📊 Saldo: $${prevDebtUSD.toFixed(2)} → <b>$${newDebtUSD.toFixed(2)}</b>` +
      (newDebtUSD <= 0 ? ' ✅ <i>Al día</i>' : '');

    await notifyAll(msg);

    return {
      status: 200,
      body: {
        ok: true,
        status: 'reconciled_exact',
        dedupKey: parsed.dedupKey,
        customerId: cust.id,
        customerName: cust.name,
        amountBs: parsed.amountBs,
        amountUSD,
        newDebtUSD,
        ledgerId,
      },
    };
  }

  // -------------------------------------------------------------------------
  // CASE 2: ROUNDING / CLOSE MATCH -> pending_payments (needs_confirmation)
  // -------------------------------------------------------------------------
  const pendingId = `pm-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

  if (match.kind === 'needs_confirmation' && match.customer) {
    const cust = match.customer;
    const diffUSD = match.roundingDiffUSD ?? Number((amountUSD - cust.currentDebtUSD).toFixed(2));
    const diffSign = diffUSD >= 0 ? '+' : '';

    const pendingDoc = {
      id: pendingId,
      orgId: parsed.orgId,
      status: 'needs_confirmation',
      amountBs: parsed.amountBs,
      amountUSD,
      exchangeRate,
      reference: parsed.reference,
      bank: parsed.bank,
      senderPhone: parsed.senderPhone,
      dateKey: parsed.dateKey,
      dedupKey: parsed.dedupKey,
      suggestedCustomerId: cust.id,
      suggestedCustomerName: cust.name,
      suggestedDebtUSD: cust.currentDebtUSD,
      ...(match.matchedTicketNumber ? { matchedTicketNumber: match.matchedTicketNumber } : {}),
      roundingDiffUSD: diffUSD,
      rawText: parsed.rawText,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const batch = adminDb.batch();
    batch.set(adminDb.collection('pending_payments').doc(pendingId), pendingDoc);
    batch.update(alertRef, {
      status: 'needs_confirmation',
      amountUSD,
      exchangeRate,
      pendingPaymentId: pendingId,
      suggestedCustomerId: cust.id,
      updatedAt: nowIso,
    });
    await batch.commit();

    const msg =
      `🏦 <b>Alerta Pago Móvil (posible redondeo) — ${escapeHtml(orgName)}</b>\n` +
      `💰 Recibido: <b>Bs. ${amountBsStr}</b> (<b>$${amountUSD.toFixed(2)}</b>)\n` +
      `🏛️ Banco: ${escapeHtml(parsed.bank)} • Ref: <code>${escapeHtml(refDisplay)}</code>` +
      (parsed.senderPhone ? ` • Tel: <code>${escapeHtml(parsed.senderPhone)}</code>` : '') +
      `\n\n👤 Posible cliente: <b>${escapeHtml(cust.name)}</b>\n` +
      `💳 Deuda actual: <b>$${cust.currentDebtUSD.toFixed(2)}</b> (Diferencia: <b>${diffSign}$${diffUSD.toFixed(2)}</b>)\n\n` +
      `Elige una acción:`;

    const replyMarkup = {
      inline_keyboard: [
        [{ text: '✅ Saldar deuda (redondeo)', callback_data: `pm_settle:${pendingId}` }],
        [{ text: '➖ Abonar monto exacto', callback_data: `pm_exact:${pendingId}` }],
        [
          { text: '📋 Otro cliente', callback_data: `pm_assign:${pendingId}` },
          { text: '🚫 Ignorar', callback_data: `pm_ignore:${pendingId}` },
        ],
      ],
    };

    await notifyAll(msg, replyMarkup);

    return {
      status: 200,
      body: {
        ok: true,
        status: 'needs_confirmation',
        pendingId,
        dedupKey: parsed.dedupKey,
        suggestedCustomerId: cust.id,
        amountBs: parsed.amountBs,
        amountUSD,
        roundingDiffUSD: diffUSD,
      },
    };
  }

  // -------------------------------------------------------------------------
  // CASE 3: UNMATCHED -> pending_payments (unmatched)
  // -------------------------------------------------------------------------
  const pendingDoc = {
    id: pendingId,
    orgId: parsed.orgId,
    status: 'unmatched',
    amountBs: parsed.amountBs,
    amountUSD,
    exchangeRate,
    reference: parsed.reference,
    bank: parsed.bank,
    senderPhone: parsed.senderPhone,
    dateKey: parsed.dateKey,
    dedupKey: parsed.dedupKey,
    rawText: parsed.rawText,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const batch = adminDb.batch();
  batch.set(adminDb.collection('pending_payments').doc(pendingId), pendingDoc);
  batch.update(alertRef, {
    status: 'unmatched',
    amountUSD,
    exchangeRate,
    pendingPaymentId: pendingId,
    updatedAt: nowIso,
  });
  await batch.commit();

  const msg =
    `🏦 <b>Pago Móvil sin coincidencia automática — ${escapeHtml(orgName)}</b>\n` +
    `💰 Recibido: <b>Bs. ${amountBsStr}</b> (<b>$${amountUSD.toFixed(2)}</b>)\n` +
    `🏛️ Banco: ${escapeHtml(parsed.bank)} • Ref: <code>${escapeHtml(refDisplay)}</code>` +
    (parsed.senderPhone ? ` • Tel: <code>${escapeHtml(parsed.senderPhone)}</code>` : '') +
    `\n\n¿Qué deseas hacer con este ingreso?`;

  const replyMarkup = {
    inline_keyboard: [
      [{ text: '💵 Registrar como venta de contado', callback_data: `pm_cash_sale:${pendingId}` }],
      [
        { text: '📋 Asignar a cliente', callback_data: `pm_assign:${pendingId}` },
        { text: '🚫 Ignorar', callback_data: `pm_ignore:${pendingId}` },
      ],
    ],
  };

  await notifyAll(msg, replyMarkup);

  return {
    status: 200,
    body: {
      ok: true,
      status: 'unmatched',
      pendingId,
      dedupKey: parsed.dedupKey,
      amountBs: parsed.amountBs,
      amountUSD,
    },
  };
}
