import { FieldValue } from 'firebase-admin/firestore';
import { GoogleGenAI, Type } from '@google/genai';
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

function escapeHtml(text: string): string {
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

function findMatchingProduct(products: any[], rawName: string, productId?: string): any | undefined {
  if (productId) {
    const byId = products.find((p) => p.id === productId);
    if (byId) return byId;
  }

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

async function sendTelegramMessage(chatId: number | string, htmlText: string): Promise<void> {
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
        text: htmlText,
        parse_mode: 'HTML',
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
        }),
      }).catch(() => {});
    }
  } catch (err) {
    console.error('[Telegram] Error enviando mensaje:', err);
  }
}

// ---------------------------------------------------------------------------
// INTENT CLASSIFICATION & PARSERS (STOCK QUERY / INVENTORY ADD / SALE)
// ---------------------------------------------------------------------------

export type MessageIntent = 'inventory_summary' | 'stock_query' | 'inventory_add' | 'sale';

export function detectMessageIntent(rawText: string): MessageIntent {
  const norm = normalizeStr(rawText);
  const normClean = norm.replace(/[¿?!¡.,:]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Explicit sale / fiado keywords take priority unless explicitly prefixed with inventario
  const hasExplicitInventoryPrefix =
    /^(agregar|cargar|subir|sumar|anadir|meter|ingresar|reponer)\s+(al\s+)?inventario\b/i.test(normClean) ||
    /^(llegaron|llego|recibi|entrada\s+de)\b/i.test(normClean);

  if (hasExplicitInventoryPrefix) {
    return 'inventory_add';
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
    return `• <b>${escapeHtml(String(p.name || 'Producto'))}</b>: ${stockVal} uds — $${priceUSD.toFixed(2)} (Bs. ${priceBsStr})${statusBadge}`;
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
    // Match patterns like: "20 harinas pan a $1.20", "15 refrescos a 2.5$", "10 aceites a 350 bs", "12 arroz"
    const match = seg.match(
      /^(\d+(?:[.,]\d+)?)\s+(?:de\s+)?(.+?)(?:\s+(?:a|en|por|precio)\s+(\$?\s*\d+(?:[.,]\d+)?\s*(?:\$|usd|dolares|dólares|bs|bolivares|bolívares)?))?$/i
    );
    if (!match) continue;

    const qty = Number(match[1].replace(',', '.'));
    if (!(qty > 0)) continue;

    let name = match[2].trim();
    const pricePart = match[3]?.trim();
    let priceUSD: number | undefined;

    if (pricePart) {
      const numMatch = pricePart.match(/(\d+(?:[.,]\d+)?)/);
      if (numMatch) {
        const rawAmount = Number(numMatch[1].replace(',', '.'));
        if (rawAmount > 0) {
          const isBs = /\b(bs|bolivar|bolivares|bolívares)\b/i.test(pricePart);
          priceUSD = isBs
            ? Number((rawAmount / exchangeRate).toFixed(2))
            : Number(rawAmount.toFixed(2));
        }
      }
    }

    // Capitalize first letter cleanly
    name = name.charAt(0).toUpperCase() + name.slice(1);
    items.push({
      productName: name,
      quantity: qty,
      ...(priceUSD !== undefined ? { priceUSD } : {}),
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
- priceUSD: Precio de venta unitario en USD ($). Si el usuario lo dio en Bolívares (Bs), divídelo entre ${exchangeRate} y redondéalo a 2 decimales. Si no indicó precio, devuelve 0.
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
// MAIN TELEGRAM WEBHOOK HANDLER
// ---------------------------------------------------------------------------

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
      '⚠️ El servidor aún no tiene configurado Firebase Admin (<code>FIREBASE_SERVICE_ACCOUNT_JSON</code>).'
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
            `✅ Tu Telegram ya está vinculado a <b>${escapeHtml(orgName)}</b>.\n\nEscribe cualquier venta, fiado o inventario como hablas normal. Ejemplos:\n• <i>Vendí 2 harinas pan y 1 aceite</i>\n• <i>Fiado a Pedro 3 refrescos</i>\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>\n• <i>¿Cuánto queda de harina pan?</i>`
          );
        } else {
          await sendTelegramMessage(
            chatId,
            '👋 ¡Hola! Para vincular tu bodega, entra en <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> y presiona el botón para abrir este bot.'
          );
        }
        return { status: 200, body: { ok: true, command: 'start' } };
      }

      const orgRef = adminDb.collection('organizations').doc(targetOrgId);
      const orgSnap = await orgRef.get();
      if (!orgSnap.exists) {
        await sendTelegramMessage(
          chatId,
          '❌ No encontramos esa bodega. Entra a <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> e inténtalo de nuevo.'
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
        `✅ <b>¡Conectado!</b> Tu Telegram ya está vinculado a <b>${escapeHtml(orgName)}</b>.\n\nEscribe cualquier venta, fiado o movimiento de inventario como hablas normal. Ejemplos:\n• <i>Vendí 2 harinas pan y 1 aceite</i>\n• <i>Fiado a Pedro 3 refrescos</i>\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>\n• <i>¿Cuánto queda de harina pan?</i>`
      );
      return { status: 200, body: { ok: true, linkedOrgId: targetOrgId } };
    }

    // -----------------------------------------------------------------------
    // 2. RESOLVER BODEGA VINCULADA AL CHAT
    // -----------------------------------------------------------------------
    const orgQuery = await adminDb
      .collection('organizations')
      .where('telegramChatIds', 'array-contains', chatIdStr)
      .limit(1)
      .get();

    if (orgQuery.empty) {
      await sendTelegramMessage(
        chatId,
        '⚠️ Tu Telegram aún no está vinculado a ninguna bodega.\n\nEntra a <b>Cuaderno Digital → Configuración → "Conectar Telegram"</b> para vincularlo en 1 clic.'
      );
      return { status: 200, body: { ok: false, unlinked: true } };
    }

    const orgDoc = orgQuery.docs[0];
    const orgId = orgDoc.id;
    const orgName = (orgDoc.data()?.nombre_negocio || 'Mi Bodega').toString();

    const intent = detectMessageIntent(rawText);

    const [productsSnap, settingsSnap, customersSnap, salesSnap] = await Promise.all([
      adminDb.collection('products').where('organization_id', '==', orgId).get(),
      adminDb.collection('settings').doc(orgId).get(),
      intent === 'sale'
        ? adminDb.collection('customers').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
      intent === 'sale'
        ? adminDb.collection('sales').where('organization_id', '==', orgId).get()
        : Promise.resolve(null),
    ]);

    const products = productsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
    const customers = customersSnap ? customersSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) : [];
    const settings = settingsSnap.exists ? (settingsSnap.data() as any) : {};
    const exchangeRate = Number(settings.bcvExchangeRate) > 0 ? Number(settings.bcvExchangeRate) : 877.9;

    // -----------------------------------------------------------------------
    // 2.5 CONSULTA GENERAL DE INVENTARIO ("ver inventario", "qué productos tengo")
    // -----------------------------------------------------------------------
    if (intent === 'inventory_summary') {
      const summaryHtml = formatInventorySummaryMessage(orgName, products, exchangeRate);
      await sendTelegramMessage(chatId, summaryHtml);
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
          `🔍 No encontré ningún producto llamado <i>"${escapeHtml(searchTerm || rawText)}"</i> en el inventario de <b>${escapeHtml(orgName)}</b>.`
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
        return `• <b>${escapeHtml(p.name)}</b>: <b>${stockVal}</b> ${escapeHtml(unit)} — <b>$${priceUSD.toFixed(2)}</b> (Bs. ${priceBsStr})`;
      });

      await sendTelegramMessage(
        chatId,
        `📊 <b>Stock actual en ${escapeHtml(orgName)}</b>\n${lines.join('\n')}`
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
          `📦 No pude entender qué productos cargar al inventario en: <i>"${escapeHtml(rawText)}"</i>.\n\nEjemplo:\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>\n• <i>Cargar 10 aceites a 350 bs</i>`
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

          batch.update(adminDb.collection('products').doc(matched.id), {
            currentStock: newStock,
            stock: newStock,
            priceUSD: finalPriceUSD,
            price: finalPriceUSD,
            updatedAt: nowIso,
          });

          const unit = matched.unit || item.unit || 'uds';
          summaryLines.push(
            `• <b>${escapeHtml(matched.name)}</b>: +${qty} ${escapeHtml(unit)} (Stock total: <b>${newStock}</b>) — Precio: <b>$${finalPriceUSD.toFixed(2)}</b>`
          );
        } else {
          const newId = `prod-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
          const cleanName = item.productName.trim();
          const finalPriceUSD =
            typeof item.priceUSD === 'number' && item.priceUSD > 0
              ? Number(item.priceUSD.toFixed(2))
              : 0;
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

          summaryLines.push(
            `• <b>${escapeHtml(cleanName)}</b> <i>(Nuevo)</i>: +${qty} ${escapeHtml(unit)} (Stock total: <b>${qty}</b>) — Precio: <b>$${finalPriceUSD.toFixed(2)}</b>`
          );
        }
      }

      await batch.commit();

      await sendTelegramMessage(
        chatId,
        `📦 <b>Inventario actualizado en ${escapeHtml(orgName)}</b>\n${summaryLines.join('\n')}\n👤 Por: ${escapeHtml(senderLabel)}`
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
        `🤔 No pude identificar productos del inventario en: <i>"${escapeHtml(rawText)}"</i>.\n\nPrueba escribiendo así:\n• <i>Vendí 2 harinas pan y 1 aceite</i>\n• <i>Fiado a Pedro 3 refrescos</i>\n• <i>Agregar inventario: 20 harinas pan a $1.20</i>\n• <i>Ver inventario</i>\n• <i>¿Cuánto queda de harina pan?</i>`
      );
      return { status: 200, body: { ok: false, reason: 'no_items_detected' } };
    }

    const batch = adminDb.batch();
    const nowIso = new Date().toISOString();
    const saleItems: any[] = [];
    let totalUSD = 0;
    let totalBs = 0;

    for (const item of parsedItems) {
      const matched = findMatchingProduct(products, item.productName, item.productId);

      const qty = Math.max(0.01, Number(item.quantity || 1));
      const pricingType = matched?.pricingType || 'usd_anchored';
      const fixedPriceBs = Number(matched?.fixedPriceBs || 0);
      const unitPriceUSD = matched ? Number(matched.priceUSD ?? matched.price ?? 0) : Number(item.priceUSD || 0);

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

    const paymentMethod = isCreditOrDebt
      ? 'fiado'
      : paymentMethodHint || 'efectivo_usd';
    const isFiado = paymentMethod === 'fiado' || isCreditOrDebt;
    const customerName = (detectedCustomerName || (isFiado ? 'Cliente Fiado' : 'Consumidor Final')).trim();

    let maxTicket = 0;
    salesSnap?.docs.forEach((s) => {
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
      `${itemsLines}\n` +
      `💰 Total: <b>$${totalUSD.toFixed(2)}</b> (Bs. ${totalBsFormatted})`;

    if (isFiado) {
      receipt += `\n👤 Cliente: <b>${escapeHtml(customerName)}</b> (Saldo: $${newDebtUSD.toFixed(2)})`;
    }
    receipt += `\n🧾 Ticket #${nextTicketNumber} • Por: ${escapeHtml(senderLabel)}`;

    await sendTelegramMessage(chatId, receipt);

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
      },
    };
  } catch (err: any) {
    console.error('[Telegram] Error procesando webhook:', err);
    await sendTelegramMessage(
      chatId,
      '❌ Ocurrió un error temporal al procesar tu mensaje. Por favor intenta de nuevo en unos segundos.'
    );
    return { status: 200, body: { ok: false, error: err?.message || 'Error interno' } };
  }
}
