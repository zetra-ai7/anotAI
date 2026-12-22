/**
 * anotAI — Módulo compartido para llamadas a Gemini API (texto y audio)
 *
 * Regla central de anotAI:
 * La IA NUNCA extrae ni inventa precios, costos ni totales de los mensajes o audios.
 * Solo detecta logística, cliente, estado de pago e ítems haciendo match con el Catálogo.
 * Todo monto en CLP se calcula de forma 100% determinista en el frontend con el Catálogo.
 *
 * En Vercel, los archivos con prefijo "_" dentro de api/ no se exponen como rutas HTTP.
 */

const REQUEST_TIMEOUT_MS = 45000;
const ALLOWED_METHODS = ['Transferencia', 'Efectivo', 'Débito', 'Crédito'];
const MAX_CATALOG_ITEMS = 250;

function getChileTodayDate() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Santiago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

function formatReferenceDateEs(isoDate) {
  const parts = isoDate.split('-').map(Number);
  const dateObj = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12, 0, 0));
  try {
    return new Intl.DateTimeFormat('es-CL', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(dateObj);
  } catch (_) {
    return isoDate;
  }
}

function sanitizeCatalogInput(rawCatalog) {
  if (!Array.isArray(rawCatalog)) return [];
  return rawCatalog
    .slice(0, MAX_CATALOG_ITEMS)
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const id = typeof item.id === 'string' ? item.id.trim().slice(0, 80) : '';
      const nombre = typeof item.nombre === 'string' ? item.nombre.trim().slice(0, 120) : '';
      if (!id || !nombre) return null;
      let alias = '';
      if (Array.isArray(item.alias)) {
        alias = item.alias
          .map((a) => (typeof a === 'string' ? a.trim() : ''))
          .filter(Boolean)
          .join(', ')
          .slice(0, 240);
      } else if (typeof item.alias === 'string') {
        alias = item.alias.trim().slice(0, 240);
      }
      return { id, nombre, alias };
    })
    .filter(Boolean);
}

function buildSystemPrompt(referenceIsoDate, catalog, sourceType = 'text') {
  const humanDate = formatReferenceDateEs(referenceIsoDate);
  const sourceDesc =
    sourceType === 'audio'
      ? 'escuchar una nota de voz de WhatsApp en español chileno'
      : 'leer uno o varios mensajes reales y desordenados de WhatsApp, Instagram DM o dictado por voz en español chileno (incluso sin signos de puntuación)';

  const catalogLines =
    catalog.length > 0
      ? catalog
          .map((p) =>
            p.alias
              ? `- id: "${p.id}" | nombre: "${p.nombre}" | alias: "${p.alias}"`
              : `- id: "${p.id}" | nombre: "${p.nombre}"`
          )
          .join('\n')
      : '(El vendedor aún no tiene productos en su catálogo: devuelve productId: null para todos los ítems detectados.)';

  return [
    'Eres el motor de extracción de pedidos de anotAI para pequeños negocios en Chile (pastelerías, comida casera, florerías, sushi, tiendas de Instagram).',
    `Tu tarea es ${sourceDesc} y devolver TODOS los pedidos detectados en un JSON estricto.`,
    `Fecha actual de referencia en Chile: ${referenceIsoDate} (${humanDate}).`,
    '',
    'CATÁLOGO DEL VENDEDOR (usa estos IDs exactos para hacer match en "items"):',
    catalogLines,
    '',
    'REGLAS ESTRICTAS DE EXTRACCIÓN:',
    '1. PROHIBIDO EXTRAER O INVENTAR PRECIOS, COSTOS O TOTALES:',
    '   - NO incluyas ni calcules ningún precio, monto ni total en tu respuesta.',
    '   - Ignora completamente cualquier precio mencionado en el mensaje ("15 lucas", "$20.000", "15k", "dos y media") así como números de calles, departamentos o teléfonos para efectos monetarios.',
    '2. MATCH DE PRODUCTOS CON EL CATÁLOGO ("items"):',
    '   - Cada elemento de "items" debe tener: { productId, nombreDetectado, cantidad }.',
    '   - Si el producto pedido coincide con un producto del catálogo por su nombre o cualquiera de sus alias (tolerando plurales, tildes, diminutivos y modismos chilenos), asigna su "productId" exacto del catálogo.',
    '   - Si el producto NO existe en el catálogo o el catálogo está vacío, devuelve productId: null, "nombreDetectado" con el nombre limpio del producto y "cantidad" (entero >= 1).',
    '   - Interpreta cantidades habladas: "un/una" = 1, "dos" = 2, "media docena" = 6, "una docena" = 12 (salvo que el producto del catálogo ya sea una caja/docena, ej. "1 docena de alfajores" -> cantidad: 1 si el producto es "Caja de 12 alfajores").',
    '   - No incluyas saludos, direcciones, fechas ni notas de pago dentro de "nombreDetectado".',
    '3. DIRECCIÓN, TELÉFONO, NOTAS Y TIPO DE ENTREGA:',
    '   - Números de calle y departamento (ej. "Av. Irarrázaval 2450 depto 804, Ñuñoa", "Av. Italia 1450 depto 302") van SOLO en "direccion".',
    '   - Si el mensaje trae un número de teléfono o WhatsApp (ej. "+56 9 8765 4321", "987654321"), guárdalo en "telefono" (nunca en "direccion" ni en "items"). Si no aparece, devuelve "".',
    '   - "notas": extrae instrucciones especiales, alergias, dedicatorias o indicaciones de entrega (ej. "sin nueces", "mensaje: Feliz cumple Mamá", "tocar timbre 804", "dejar en conserjería"). Si no hay notas, devuelve "".',
    '   - "tipoEntrega": "Despacho" si mencionan envío, delivery, despacho o dirección de entrega; "Retiro" si mencionan retiro, local, tienda o pasar a buscar; null si no se menciona.',
    '   - Si tipoEntrega es "Retiro", deja direccion: "".',
    '4. FECHAS RELATIVAS, FECHA DEL MENSAJE Y HORA:',
    '   - Si el mensaje incluye un encabezado con fecha de envío de WhatsApp (ej. "[14:15, 20/12] Nombre:", "[20/12/2026, 14:15] Nombre:" o "20/12/2026, 14:15 - Nombre:"), USA LA FECHA DE ESE MENSAJE como fecha base para calcular fechas relativas ("hoy" = fecha del mensaje, "mañana" = fecha del mensaje + 1 día, "pasado mañana" = fecha del mensaje + 2 días, "el viernes" = próximo viernes desde esa fecha). Ejemplo: "[14:15, 20/12] Ana: quiero 1 torta para mañana" -> fechaEntrega: "2026-12-21".',
    '   - Si el mensaje NO trae fecha en el encabezado, usa la fecha actual de referencia en Chile indicada arriba como fecha base ("mañana" = fecha de referencia + 1 día).',
    '   - Devuelve SIEMPRE la fecha calendario fija resultante en formato YYYY-MM-DD (nunca texto relativo como "mañana").',
    '   - NUNCA uses la hora del encabezado de WhatsApp (ej. "14:15") como horaEntrega: esa es solo la hora en que se envió el mensaje.',
    '   - "horaEntrega" en formato 24h HH:MM (ej. "6 de la tarde" -> "18:00"). Si no aparece, devuelve "".',
    '   - Si no aparece fecha de entrega, devuelve fechaEntrega: "".',
    '5. PAGO Y CLIENTE:',
    '   - "cliente": nombre de la persona o "" si no aparece. Nunca inventes nombres.',
    '   - "metodoPago": "Transferencia", "Efectivo", "Débito", "Crédito" o "" si no aparece.',
    '   - "pagado": true si confirman que ya pagaron/transfirieron el total/enviaron comprobante; false si dicen explícitamente que está por pagar o pagan al recibir/retirar; null si no se menciona estado de pago.',
    '6. MÚLTIPLES PEDIDOS:',
    '   - Si en un mismo mensaje o audio hay varios clientes o varios pedidos distintos, devuélvelos todos como objetos separados en "pedidos".',
    sourceType === 'audio'
      ? '7. Incluye una "transcripcion" fiel del audio en español.'
      : '7. Devuelve "transcripcion": "" para entradas de texto.',
    'Responde únicamente con JSON válido siguiendo el esquema exacto.',
  ].join('\n');
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    transcripcion: {
      type: 'STRING',
      description: 'Transcripción del audio (o cadena vacía si el origen fue texto).',
    },
    pedidos: {
      type: 'ARRAY',
      description: 'Lista de pedidos detectados (sin precios ni totales).',
      items: {
        type: 'OBJECT',
        properties: {
          cliente: { type: 'STRING', description: 'Nombre del cliente o "" si no aparece' },
          telefono: { type: 'STRING', description: 'Teléfono del cliente (ej. +56 9 8765 4321) o "" si no aparece' },
          fechaEntrega: { type: 'STRING', description: 'Formato YYYY-MM-DD o "" si no aparece' },
          horaEntrega: { type: 'STRING', description: 'Formato HH:MM o "" si no aparece' },
          tipoEntrega: { type: 'STRING', enum: ['Retiro', 'Despacho'], nullable: true },
          direccion: { type: 'STRING', description: 'Dirección y comuna o "" si no aplica/no aparece' },
          notas: { type: 'STRING', description: 'Notas del pedido (ej. sin nueces, dedicatoria, timbre) o "" si no hay' },
          metodoPago: { type: 'STRING', description: 'Transferencia, Efectivo, Débito, Crédito o ""' },
          pagado: {
            type: 'BOOLEAN',
            nullable: true,
            description: 'true si ya pagó, false si está por pagar, null si no se menciona',
          },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                productId: {
                  type: 'STRING',
                  nullable: true,
                  description: 'ID exacto del catálogo o null si no coincide con ningún producto',
                },
                nombreDetectado: { type: 'STRING', description: 'Nombre limpio del producto detectado' },
                cantidad: { type: 'INTEGER', description: 'Cantidad entera >= 1' },
              },
              required: ['productId', 'nombreDetectado', 'cantidad'],
            },
          },
        },
        required: [
          'cliente',
          'telefono',
          'fechaEntrega',
          'horaEntrega',
          'tipoEntrega',
          'direccion',
          'notas',
          'metodoPago',
          'pagado',
          'items',
        ],
      },
    },
  },
  required: ['transcripcion', 'pedidos'],
};

function sanitizeOrder(raw, validCatalogIds = new Set()) {
  const safeStr = (v) => (typeof v === 'string' ? v.trim() : '');
  const isoRegex = /^\d{4}-\d{2}-\d{2}$/;

  let items = [];
  const rawItems = Array.isArray(raw && raw.items)
    ? raw.items
    : Array.isArray(raw && raw.productos)
      ? raw.productos
      : [];

  items = rawItems
    .map((item) => {
      if (typeof item === 'string' && item.trim()) {
        return { productId: null, nombreDetectado: item.trim(), cantidad: 1 };
      }
      if (item && typeof item === 'object') {
        const nombreDetectado = safeStr(item.nombreDetectado || item.nombre || item.producto || item.item);
        const cantidad = Math.max(1, Math.round(Number(item.cantidad) || 1));
        const rawPid = typeof item.productId === 'string' ? item.productId.trim() : '';
        const productId = rawPid && validCatalogIds.has(rawPid) ? rawPid : null;
        if (nombreDetectado || productId) {
          return {
            productId,
            nombreDetectado: nombreDetectado || 'Producto del catálogo',
            cantidad,
          };
        }
      }
      return null;
    })
    .filter(Boolean);

  const rawTipo = safeStr(raw && raw.tipoEntrega).toLowerCase();
  const direccion = safeStr(raw && raw.direccion);
  let tipoEntrega = '';
  if (rawTipo.includes('despacho') || rawTipo.includes('delivery') || rawTipo.includes('env')) {
    tipoEntrega = 'Despacho';
  } else if (rawTipo.includes('retiro')) {
    tipoEntrega = 'Retiro';
  } else if (direccion) {
    tipoEntrega = 'Despacho';
  }

  const rawDate = safeStr(raw && raw.fechaEntrega);
  const fechaEntrega = isoRegex.test(rawDate) ? rawDate : '';

  let horaEntrega = safeStr(raw && raw.horaEntrega);
  const timeMatch = horaEntrega.match(/^(\d{1,2}):(\d{2})$/);
  if (timeMatch) {
    horaEntrega = `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}`;
  } else if (horaEntrega.length > 20) {
    horaEntrega = horaEntrega.slice(0, 20);
  }

  const metodoRaw = safeStr(raw && raw.metodoPago);
  let metodoPago = '';
  if (metodoRaw && !/^(?:por\s+definir|no\s+especificado|ninguno|n\/a|null)$/i.test(metodoRaw)) {
    metodoPago =
      ALLOWED_METHODS.find((m) => m.toLowerCase() === metodoRaw.toLowerCase()) || metodoRaw;
  }

  const rawClient = safeStr(raw && raw.cliente);
  const cliente =
    rawClient && !/^(?:cliente\s+sin\s+nombre|desconocido|no\s+especificado|n\/a|null)$/i.test(rawClient)
      ? rawClient
      : '';

  const rawPhone = safeStr(raw && raw.telefono);
  const phoneDigits = rawPhone.replace(/\D/g, '');
  const telefono =
    phoneDigits.length >= 8 && !/^(?:no\s+especificado|ninguno|n\/a|null)$/i.test(rawPhone)
      ? rawPhone.slice(0, 32)
      : '';

  const rawNotes = safeStr(raw && raw.notas);
  const notas =
    rawNotes && !/^(?:ninguna|sin\s+notas|no\s+aplica|n\/a|null)$/i.test(rawNotes)
      ? rawNotes.slice(0, 300)
      : '';

  let pagado = null;
  if (raw && raw.pagado === true) pagado = true;
  else if (raw && raw.pagado === false) pagado = false;

  // Regla central: nunca devolver totalCLP, costoTotalCLP, costoDespachoCLP, abonoCLP ni precios desde la IA.
  return {
    cliente,
    telefono,
    fechaEntrega,
    horaEntrega,
    tipoEntrega,
    direccion: tipoEntrega === 'Retiro' ? '' : direccion,
    notas,
    metodoPago,
    pagado,
    items,
  };
}

function resolveReferenceDate(todayDate) {
  return typeof todayDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayDate.trim())
    ? todayDate.trim()
    : getChileTodayDate();
}

async function callGeminiExtraction({
  apiKey,
  parts,
  referenceDate,
  catalog = [],
  sourceType = 'text',
}) {
  const cleanCatalog = sanitizeCatalogInput(catalog);
  const validCatalogIds = new Set(cleanCatalog.map((p) => p.id));

  const model = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const generationConfig = {
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA,
  };

  // En Gemini 3.5 Flash-Lite el thinking ya viene en MINIMAL por defecto y temperature está deprecado.
  if (/^gemini-2\.5/i.test(model)) {
    generationConfig.temperature = 0.1;
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const payload = {
    system_instruction: {
      parts: [{ text: buildSystemPrompt(referenceDate, cleanCatalog, sourceType) }],
    },
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    generationConfig,
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const geminiResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim(),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!geminiResponse.ok) {
      let errDetails = '';
      try {
        const errJson = await geminiResponse.json();
        errDetails = (errJson && errJson.error && errJson.error.message) || '';
      } catch (_) {
        errDetails = '';
      }

      if (geminiResponse.status === 401 || geminiResponse.status === 403) {
        return {
          status: 502,
          body: {
            code: 'INVALID_API_KEY',
            error:
              'La variable GEMINI_API_KEY configurada en Vercel no es válida o no tiene permisos.',
          },
        };
      }
      if (geminiResponse.status === 429) {
        return {
          status: 429,
          body: {
            code: 'RATE_LIMITED',
            error:
              'Se alcanzó el límite temporal de solicitudes de Gemini. Intenta nuevamente en unos segundos.',
          },
        };
      }
      return {
        status: 502,
        body: {
          code: 'GEMINI_ERROR',
          error: errDetails
            ? `No se pudo procesar con Gemini: ${errDetails}`
            : 'No se pudo procesar la solicitud con Gemini en este momento.',
        },
      };
    }

    const data = await geminiResponse.json();
    const rawText =
      data &&
      data.candidates &&
      data.candidates[0] &&
      data.candidates[0].content &&
      Array.isArray(data.candidates[0].content.parts)
        ? data.candidates[0].content.parts
            .map((p) => (typeof p.text === 'string' ? p.text : ''))
            .join('')
            .trim()
        : '';

    if (!rawText) {
      return {
        status: 422,
        body: {
          code: 'EMPTY_EXTRACTION',
          error: 'No se detectaron pedidos claros. Revisa el contenido e intenta nuevamente.',
        },
      };
    }

    let parsed;
    try {
      const cleanedJson = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      parsed = JSON.parse(cleanedJson);
    } catch (_) {
      return {
        status: 502,
        body: {
          code: 'INVALID_MODEL_JSON',
          error: 'La respuesta del modelo no tuvo el formato JSON esperado. Intenta nuevamente.',
        },
      };
    }

    const rawPedidos = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed && parsed.pedidos)
        ? parsed.pedidos
        : [];

    const pedidos = rawPedidos.map((item) => sanitizeOrder(item, validCatalogIds));

    return {
      status: 200,
      body: {
        engine: 'gemini',
        transcripcion: typeof parsed.transcripcion === 'string' ? parsed.transcripcion.trim() : '',
        pedidos,
        ...(pedidos.length === 0
          ? {
              warning:
                'No se identificaron pedidos claros en el contenido. Puedes revisarlo o agregar el pedido manualmente.',
            }
          : {}),
      },
    };
  } catch (err) {
    clearTimeout(timeoutId);
    if (err && err.name === 'AbortError') {
      return {
        status: 504,
        body: {
          code: 'TIMEOUT',
          error: 'El procesamiento tardó demasiado. Intenta con un mensaje o audio más corto.',
        },
      };
    }
    return {
      status: 500,
      body: {
        code: 'INTERNAL_ERROR',
        error: 'Ocurrió un error interno al consultar Gemini.',
      },
    };
  }
}

module.exports = {
  getChileTodayDate,
  sanitizeCatalogInput,
  buildSystemPrompt,
  RESPONSE_SCHEMA,
  sanitizeOrder,
  resolveReferenceDate,
  callGeminiExtraction,
};
