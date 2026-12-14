import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb, isAdminSdkConfigured } from './firebaseAdmin.ts';
import { processSaleWithGemini, ParseSaleResponse } from './parseSaleLogic.ts';
import { parseSaleTextLocally } from '../services/nlpService.ts';

const processedUpdateIds = new Set<number>();

function markInMemoryProcessed(updateId: number): void {
  processedUpdateIds.add(updateId);
  if (processedUpdateIds.size > 1000) {
    const first = processedUpdateIds.values().next().value;
    if (first !== undefined) {
      processedUpdateIds.delete(first);
    }
  }
}

function escapeMarkdown(text: string): string {
  return (text || '').replace(/([_*`\[])/g, '\\$1');
}

function normalizeStr(str: string): string {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

async function sendTelegramMessage(chatId: number | string, text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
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
        text,
        parse_mode: 'Markdown',
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      console.warn('[Telegram] Markdown sendMessage failed, retrying plain text:', resp.status, errBody);
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.replace(/[*_`\\]/g, ''),
        }),
      }).catch(() => {});
    }
  } catch (err) {
    console.error('[Telegram] Error enviando mensaje:', err);
  }
}

export async function handleTelegramWebhook(
  update: any,
  secretTokenHeader?: string | null
): Promise<{ status: number; body: Record<string, unknown> }> {
  const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (configuredSecret && secretTokenHeader !== configuredSecret) {
    return {
      status: 401,
      body: { ok: false, error: 'Secret token de Telegram inválido (x-telegram-bot-api-secret-token).' },
    };
  }

  if (!update || typeof update !== 'object') {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const updateId = typeof update.update_id === 'number' ? update.update_id : null;
  if (updateId !== null && processedUpdateIds.has(updateId)) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  const message = update.message;
  const chatId = message?.chat?.id;
  const rawText = typeof message?.text === 'string' ? message.text.trim() : '';

  if (!chatId || !rawText) {
    if (updateId !== null) markInMemoryProcessed(updateId);
    return { status: 200, body: { ok: true, ignored: true } };
  }

  if (!isAdminSdkConfigured()) {
    await sendTelegramMessage(
      chatId,
      '⚠️ El servidor aún no tiene configurado Firebase Admin (`FIREBASE_SERVICE_ACCOUNT_JSON`).'
    );
    return {
      status: 200,
      body: { ok: false, requiresAdminSdk: true, error: 'FIREBASE_SERVICE_ACCOUNT_JSON no configurado.' },
    };
  }

  const adminDb = getAdminDb()!;

  // Persistent idempotency across serverless containers
  if (updateId !== null) {
    markInMemoryProcessed(updateId);
    const updateDocRef = adminDb.collection('telegram_updates').doc(String(updateId));
    try {
      await updateDocRef.create({
        updateId,
        chatId: String(chatId),
        createdAt: new Date().toISOString(),
      });
    } catch (err: any) {
      // ALREADY_EXISTS (gRPC code 6) means another worker already processed this update_id
      if (err?.code === 6 || String(err?.message || '').includes('ALREADY_EXISTS')) {
        return { status: 200, body: { ok: true, duplicate: true } };
      }
    }
  }

  const chatIdStr = String(chatId);
  const fromUser = message.from || {};
  const senderFullName = [fromUser.first_name, fromUser.last_name].filter(Boolean).join(' ').trim();
  const senderHandle = fromUser.username ? `@${fromUser.username}` : '';
  const senderLabel = senderFullName
    ? senderHandle
      ? `${senderFullName} (${senderHandle})`
      : senderFullName
    : senderHandle || `Chat ${chatIdStr}`;

  try {
    // -----------------------------------------------------------------------
    // 1. COMANDO /start <orgId>
    // -----------------------------------------------------------------------
    const startMatch = rawText.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i);
    if (startMatch) {
      const targetOrgId = (startMatch[1] || '').trim();
      if (!targetOrgId) {
        const linkedSnap = await adminDb
          .collection('organizations')
          .where('telegramChatIds', 'array-contains', chatIdStr)
          .limit(1)
          .get();

        if (!linkedSnap.empty) {
          const orgName = linkedSnap.docs[0].data()?.nombre_negocio || 'tu bodega';
          await sendTelegramMessage(
            chatId,
            `✅ Tu Telegram ya está vinculado a *${escapeMarkdown(orgName)}*.\n\nEscribe cualquier venta o fiado como hablas normal. Ejemplos:\n• _Vendí 2 harinas pan y 1 aceite_\n• _Fiado a Pedro 3 refrescos_`
          );
        } else {
          await sendTelegramMessage(
            chatId,
            '👋 ¡Hola! Para vincular tu bodega, entra en *Cuaderno Digital → Configuración → "Conectar Telegram"* y presiona el botón para abrir este bot.'
          );
        }
        return { status: 200, body: { ok: true, command: 'start' } };
      }

      const orgRef = adminDb.collection('organizations').doc(targetOrgId);
      const orgSnap = await orgRef.get();
      if (!orgSnap.exists) {
        await sendTelegramMessage(
          chatId,
          '❌ No encontramos esa bodega. Entra a *Cuaderno Digital → Configuración → "Conectar Telegram"* e inténtalo de nuevo.'
        );
        return { status: 200, body: { ok: false, error: 'Organization not found' } };
      }

      const orgData = orgSnap.data() || {};
      const orgName = orgData.nombre_negocio || 'tu bodega';

      await orgRef.set(
        {
          telegramChatIds: FieldValue.arrayUnion(chatIdStr),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      await sendTelegramMessage(
        chatId,
        `✅ *¡Conectado!* Tu Telegram ya está vinculado a *${escapeMarkdown(orgName)}*.\n\nEscribe cualquier venta o fiado como hablas normal. Ejemplos:\n• _Vendí 2 harinas pan y 1 aceite_\n• _Fiado a Pedro 3 refrescos_`
      );
      return { status: 200, body: { ok: true, linkedOrgId: targetOrgId } };
    }

    // -----------------------------------------------------------------------
    // 2. MENSAJE DE TEXTO NORMAL -> BUSCAR BODEGA Y PROCESAR VENTA / FIADO
    // -----------------------------------------------------------------------
    const orgQuery = await adminDb
      .collection('organizations')
      .where('telegramChatIds', 'array-contains', chatIdStr)
      .limit(1)
      .get();

    if (orgQuery.empty) {
      await sendTelegramMessage(
        chatId,
        '⚠️ Tu Telegram aún no está vinculado a ninguna bodega.\n\nEntra a *Cuaderno Digital → Configuración → "Conectar Telegram"* para vincularlo en 1 clic.'
      );
      return { status: 200, body: { ok: false, unlinked: true } };
    }

    const orgDoc = orgQuery.docs[0];
    const orgId = orgDoc.id;
    const orgName = (orgDoc.data()?.nombre_negocio || 'Mi Bodega').toString();

    const [productsSnap, customersSnap, settingsSnap, salesSnap] = await Promise.all([
      adminDb.collection('products').where('organization_id', '==', orgId).get(),
      adminDb.collection('customers').where('organization_id', '==', orgId).get(),
      adminDb.collection('settings').doc(orgId).get(),
      adminDb.collection('sales').where('organization_id', '==', orgId).get(),
    ]);

    const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const customers = customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
    const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;

    // Parse with Gemini AI first, with automatic fallback to local heuristic parser
    let parsedItems: Array<{
      productId?: string;
      productName: string;
      productCode?: string;
      quantity: number;
      unit?: string;
      priceUSD?: number;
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
        priceUSD: Number(p.priceUSD || 0),
        unit: p.unit || 'und.',
        currentStock: Number(p.currentStock || 0),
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
        `🤔 No pude identificar productos del inventario en: _"${escapeMarkdown(rawText)}"_.\n\nPrueba escribiendo así:\n• _Vendí 2 harinas pan y 1 aceite_\n• _Fiado a Pedro 3 refrescos_`
      );
      return { status: 200, body: { ok: false, reason: 'no_items_detected' } };
    }

    const batch = adminDb.batch();
    const nowIso = new Date().toISOString();
    const saleItems: any[] = [];
    let totalUSD = 0;
    let totalBs = 0;

    for (const item of parsedItems) {
      const matched = products.find(
        (p) =>
          p.id === item.productId ||
          normalizeStr(p.name) === normalizeStr(item.productName)
      );

      const qty = Math.max(0.01, Number(item.quantity || 1));
      const pricingType = matched?.pricingType || 'usd_anchored';
      const fixedPriceBs = Number(matched?.fixedPriceBs || 0);
      const unitPriceUSD = matched ? Number(matched.priceUSD || 0) : Number(item.priceUSD || 0);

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
        const nextStock = Math.max(0, Number((Number(matched.currentStock || 0) - qty).toFixed(2)));
        batch.update(adminDb.collection('products').doc(matched.id), {
          currentStock: nextStock,
          updatedAt: nowIso,
        });
      }
    }

    totalUSD = Number(totalUSD.toFixed(2));
    totalBs = Number(totalBs.toFixed(2));

    const paymentMethod = isCreditOrDebt
      ? 'fiado'
      : paymentMethodHint || 'efectivo_usd';
    const isFiado = paymentMethod === 'fiado' || isCreditOrDebt;
    const customerName = (detectedCustomerName || (isFiado ? 'Cliente Fiado' : 'Consumidor Final')).trim();

    let maxTicket = 0;
    salesSnap.docs.forEach((s) => {
      const t = Number(s.data()?.ticketNumber || 0);
      if (t > maxTicket) maxTicket = t;
    });
    const nextTicketNumber = maxTicket + 1;

    const saleId = `sale-${Date.now()}`;
    const nowDate = new Date();
    const timeStr = nowDate.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

    let customerId = detectedCustomerId;
    let newDebtUSD = 0;

    if (isFiado) {
      const existingCustomer = customers.find(
        (c) =>
          (customerId && c.id === customerId) ||
          normalizeStr(c.name) === normalizeStr(customerName) ||
          (c.alias && normalizeStr(c.alias) === normalizeStr(customerName))
      );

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

    batch.set(adminDb.collection('sales').doc(saleId), {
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
      notes: `Registrado vía Telegram (${senderLabel})`,
      cashier: `Telegram: ${senderLabel}`,
      source: 'telegram',
      telegramChatId: chatIdStr,
    });

    await batch.commit();

    const itemsLines = saleItems
      .map((i) => `• ${i.quantity} ${escapeMarkdown(i.unit)} *${escapeMarkdown(i.productName)}* ($${i.subtotalUSD.toFixed(2)})`)
      .join('\n');

    const totalBsFormatted = totalBs.toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    let receipt =
      `✅ *${isFiado ? 'Fiado registrado' : 'Venta registrada'} en ${escapeMarkdown(orgName)}*\n` +
      `${itemsLines}\n` +
      `💰 Total: *$${totalUSD.toFixed(2)}* (Bs. ${totalBsFormatted})`;

    if (isFiado) {
      receipt += `\n👤 Cliente: *${escapeMarkdown(customerName)}* (Saldo: $${newDebtUSD.toFixed(2)})`;
    }
    receipt += `\n🧾 Ticket #${nextTicketNumber} • Por: ${escapeMarkdown(senderLabel)}`;

    await sendTelegramMessage(chatId, receipt);

    return {
      status: 200,
      body: {
        ok: true,
        orgId,
        saleId,
        ticketNumber: nextTicketNumber,
        totalUSD,
        totalBs,
        status: isFiado ? 'fiado' : 'saldada',
      },
    };
  } catch (err: any) {
    console.error('[Telegram] Error procesando webhook:', err);
    await sendTelegramMessage(
      chatId,
      '❌ Ocurrió un error temporal al registrar la venta. Por favor intenta de nuevo en unos segundos.'
    );
    return { status: 200, body: { ok: false, error: err?.message || 'Error interno' } };
  }
}
