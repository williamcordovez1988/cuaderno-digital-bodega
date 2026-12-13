import { getAdminDb, isAdminSdkConfigured } from './firebaseAdmin.ts';
import { processSaleWithGemini, ParseSaleResponse } from './parseSaleLogic.ts';

export interface WhatsAppWebhookPayload {
  text?: string;
  message?: string;
  organizationId?: string;
  bodegaPhone?: string;
  senderPhone?: string;
  senderName?: string;
  paymentMethodOverride?: 'pago_movil' | 'efectivo_usd' | 'efectivo_bs' | 'fiado';
}

function normalizeStr(str: string): string {
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export async function handleWhatsAppSaleWebhook(
  payload: WhatsAppWebhookPayload,
  webhookSecretHeader?: string | null
) {
  const configuredSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
  if (configuredSecret && webhookSecretHeader !== configuredSecret) {
    return {
      status: 401,
      body: { ok: false, error: 'Webhook secret inválido o ausente (x-webhook-secret).' },
    };
  }

  const rawText = (payload.text || payload.message || '').trim();
  if (!rawText) {
    return {
      status: 400,
      body: { ok: false, error: 'El mensaje de texto está vacío.' },
    };
  }

  if (!isAdminSdkConfigured()) {
    return {
      status: 501,
      body: {
        ok: false,
        requiresAdminSdk: true,
        error:
          'FIREBASE_SERVICE_ACCOUNT_JSON no está configurado en el servidor. Configúralo para registrar ventas de WhatsApp directamente en Firestore.',
      },
    };
  }

  const adminDb = getAdminDb()!;

  try {
    let orgId = (payload.organizationId || '').trim();
    if (!orgId && payload.bodegaPhone) {
      const cleanPhone = payload.bodegaPhone.replace(/\D/g, '');
      const orgSnap = await adminDb.collection('organizations').get();
      for (const docSnap of orgSnap.docs) {
        const d = docSnap.data();
        const phoneA = (d.ownerPhone || '').toString().replace(/\D/g, '');
        const phoneB = (d.telefono || '').toString().replace(/\D/g, '');
        if ((phoneA && phoneA.endsWith(cleanPhone.slice(-10))) || (phoneB && phoneB.endsWith(cleanPhone.slice(-10)))) {
          orgId = docSnap.id;
          break;
        }
      }
    }

    if (!orgId) {
      return {
        status: 400,
        body: {
          ok: false,
          error: 'Debes enviar organizationId o bodegaPhone para identificar la bodega.',
        },
      };
    }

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

    const parsed = await processSaleWithGemini({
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

    if ('fallback' in parsed && parsed.fallback) {
      return {
        status: 422,
        body: {
          ok: false,
          error: 'No se pudo interpretar el pedido con IA (verifica GEMINI_API_KEY).',
          replyMessage: '⚠️ No pude entender ese mensaje automáticamente. Escribe por ejemplo: "María compró 2 arroz fiado".',
        },
      };
    }

    const saleParsed = parsed as ParseSaleResponse;
    if (!saleParsed.items || saleParsed.items.length === 0) {
      return {
        status: 422,
        body: {
          ok: false,
          error: 'No se detectaron productos del catálogo en el mensaje.',
          replyMessage: `⚠️ No encontré productos del inventario en: "${rawText}". Intenta indicar cantidad y nombre del producto.`,
        },
      };
    }

    const saleItems: any[] = [];
    let totalUSD = 0;
    let totalBs = 0;

    const batch = adminDb.batch();
    const nowIso = new Date().toISOString();

    for (const item of saleParsed.items) {
      const matched = products.find(
        (p) =>
          p.id === item.productId ||
          normalizeStr(p.name) === normalizeStr(item.productName)
      );
      const qty = Math.max(0.01, Number(item.quantity || 1));
      const unitPriceUSD = matched ? Number(matched.priceUSD || 0) : Number(item.priceUSD || 0);
      const pricingType = matched?.pricingType || 'usd_anchored';
      const fixedPriceBs = Number(matched?.fixedPriceBs || 0);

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

    const paymentMethod =
      payload.paymentMethodOverride ||
      (saleParsed.isCreditOrDebt
        ? 'fiado'
        : (saleParsed.paymentMethodHint as any) || 'efectivo_usd');

    const isFiado = paymentMethod === 'fiado' || saleParsed.isCreditOrDebt;
    const customerName = (saleParsed.customerName || payload.senderName || 'Cliente WhatsApp').trim();

    let maxTicket = 0;
    salesSnap.docs.forEach((s) => {
      const t = Number(s.data()?.ticketNumber || 0);
      if (t > maxTicket) maxTicket = t;
    });

    const saleId = `sale-${Date.now()}`;
    const nowDate = new Date();
    const timeStr = nowDate.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });

    let customerId = saleParsed.customerId || '';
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
          phone: payload.senderPhone || '',
          address: 'Registrado vía WhatsApp',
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
        ticketNumber: maxTicket + 1,
        previousDebtUSD: Number((newDebtUSD - totalUSD).toFixed(2)),
        newDebtUSD,
      });
    }

    batch.set(adminDb.collection('sales').doc(saleId), {
      id: saleId,
      organization_id: orgId,
      ticketNumber: maxTicket + 1,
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
      notes: `Registrado desde WhatsApp (${payload.senderPhone || 'Bot'})`,
      cashier: 'Bot WhatsApp',
    });

    await batch.commit();

    const itemsSummary = saleItems
      .map((i) => `• ${i.quantity} ${i.unit} ${i.productName} ($${i.subtotalUSD.toFixed(2)})`)
      .join('\n');

    const replyMessage =
      `✅ *Anotado en Cuaderno Digital* (Ticket #${maxTicket + 1})\n` +
      `👤 *Cliente:* ${customerName}\n` +
      `${itemsSummary}\n` +
      `💵 *Total:* $${totalUSD.toFixed(2)} USD (~${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })} Bs)\n` +
      `📌 *Estado:* ${isFiado ? `Fiado (Saldo total: $${newDebtUSD.toFixed(2)} USD)` : 'Saldada'}`;

    return {
      status: 200,
      body: {
        ok: true,
        saleId,
        ticketNumber: maxTicket + 1,
        customerName,
        totalUSD,
        totalBs,
        status: isFiado ? 'fiado' : 'saldada',
        newDebtUSD: isFiado ? newDebtUSD : undefined,
        items: saleItems,
        replyMessage,
      },
    };
  } catch (err: any) {
    console.error('WhatsApp webhook error:', err);
    return {
      status: 500,
      body: { ok: false, error: err?.message || 'Error interno procesando pedido de WhatsApp.' },
    };
  }
}
