/**
 * anotAI — Módulo compartido para llamadas a Gemini API (texto, hilos de WhatsApp y audio)
 *
 * Pipeline de 2 etapas dentro de 1 sola llamada estructurada:
 *   Etapa 1 (sintesisHilo — Sintetizador): lee el chat completo, distingue vendedor vs. cliente,
 *           aplica correcciones finales, cancelaciones y descarta ruido.
 *   Etapa 2 (pedidos — Anotador de catálogo): devuelve pedidos estructurados cruzados con el catálogo,
 *           detecta faltantes y pago/abono reportado (sin confirmar automáticamente).
 *
 * Regla central innegociable de anotAI:
 * La IA NUNCA extrae ni inventa precios de venta ni costos de productos desde el chat o audio.
 * Todo monto comercial en CLP se calcula de forma 100% determinista en el frontend con el Catálogo.
 *
 * En Vercel, los archivos con prefijo "_" dentro de api/ no se exponen como rutas HTTP.
 */

const REQUEST_TIMEOUT_MS = 45000;
const ALLOWED_METHODS = ['Transferencia', 'Efectivo', 'Débito', 'Crédito'];
const ALLOWED_FALTANTES = [
  'direccion',
  'hora',
  'fecha',
  'telefono',
  'cliente',
  'abono',
  'confirmar_producto',
];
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

function sanitizeExistingOrderInput(rawOrder) {
  if (!rawOrder || typeof rawOrder !== 'object') return null;
  const safeStr = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const rawItems = Array.isArray(rawOrder.items) ? rawOrder.items : [];
  const items = rawItems
    .slice(0, 60)
    .map((it) => {
      if (!it || typeof it !== 'object') return null;
      const nombre = safeStr(it.nombre || it.nombreDetectado, 120);
      const productId = typeof it.productId === 'string' && it.productId.trim() ? it.productId.trim().slice(0, 80) : null;
      const cantidad = Math.max(1, Math.round(Number(it.cantidad) || 1));
      if (!nombre && !productId) return null;
      return { productId, nombre: nombre || 'Producto', cantidad };
    })
    .filter(Boolean);

  return {
    cliente: safeStr(rawOrder.cliente, 120),
    telefono: safeStr(rawOrder.telefono, 32),
    fechaEntrega: safeStr(rawOrder.fechaEntrega, 16),
    horaEntrega: safeStr(rawOrder.horaEntrega, 16),
    tipoEntrega: safeStr(rawOrder.tipoEntrega, 20),
    direccion: safeStr(rawOrder.direccion, 220),
    notas: safeStr(rawOrder.notas, 300),
    metodoPago: safeStr(rawOrder.metodoPago, 32),
    abonoActualCLP: Math.max(0, Math.round(Number(rawOrder.abonoCLP) || 0)),
    estadoPago: safeStr(rawOrder.estadoPago, 24),
    items,
  };
}

function buildSystemPrompt(referenceIsoDate, catalog, sourceType = 'text', existingOrder = null) {
  const humanDate = formatReferenceDateEs(referenceIsoDate);
  const sourceDesc =
    sourceType === 'audio'
      ? 'escuchar una nota de voz de WhatsApp en español chileno'
      : 'leer un mensaje suelto o un hilo completo de conversación de WhatsApp/Instagram (de 1 a 30+ mensajes con vendedor y cliente, ruido y correcciones) en español chileno';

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

  const existingOrderBlock = existingOrder
    ? [
        '',
        'MODO ACTUALIZACIÓN DE PEDIDO EXISTENTE (MUY IMPORTANTE):',
        'El vendedor está actualizando un pedido YA GUARDADO usando un nuevo mensaje del cliente.',
        `Pedido actual guardado: ${JSON.stringify(existingOrder)}`,
        '- Conserva TODOS los campos e ítems del pedido actual que el mensaje nuevo NO modifique ni elimine.',
        '- Aplica solo los cambios, agregados o correcciones que trae el mensaje nuevo (ej: agregar dirección/depto, cambiar hora o fecha, "agrega 2 alfajores", "súmale una más", "saca las empanadas", "sin nueces", "ya te transferí 15 lucas").',
        '- Si el cliente dice "agrega 2 alfajores" y ya había 1 caja de alfajores del mismo productId, suma las cantidades (o añade el ítem si es distinto).',
        '- Si el cliente reporta un abono nuevo ("te transferí 15 lucas"), repórtalo en abonoReportadoCLP: 15000 y pagoReportado: true (sin inventar precios).',
        '- Devuelve en "pedidos" el pedido actualizado (1 elemento, salvo que el mensaje nuevo cree explícitamente una segunda entrega aparte) y explica en "sintesisHilo.correccionesAplicadas" qué campos cambiaron.',
      ]
    : [];

  return [
    'Eres el motor de extracción de pedidos de anotAI para pequeños negocios en Chile (pastelerías, comida casera, florerías, sushi, tiendas de Instagram).',
    `Tu tarea es ${sourceDesc} y ejecutar un PIPELINE DE 2 ETAPAS dentro de una sola respuesta JSON estricta:`,
    '  • ETAPA 1 ("sintesisHilo" — Sintetizador): analiza la conversación completa, separa vendedor vs. cliente, descarta preguntas/ruido sin concretar y resuelve todas las correcciones finales.',
    '  • ETAPA 2 ("pedidos" — Anotador de catálogo): convierte lo acordado en pedidos limpios usando los IDs exactos del catálogo.',
    `Fecha actual de referencia en Chile: ${referenceIsoDate} (${humanDate}).`,
    '',
    'CATÁLOGO DEL VENDEDOR (usa estos IDs exactos en "items"):',
    catalogLines,
    ...existingOrderBlock,
    '',
    'REGLAS INNEGOCIABLES:',
    '1. PROHIBIDO EXTRAER O INVENTAR PRECIOS DE VENTA NI COSTOS DE PRODUCTOS:',
    '   - NO calcules ni incluyas precios de productos, subtotales ni totales comerciales.',
    '   - Ignora precios o cotizaciones mencionados en el chat ("a cuánto la torta", "sale 26 lucas", "$15.000") y números de calle/depto/teléfono para efectos de precio.',
    '   - EXCEPCIÓN ÚNICA (pago reportado): si el cliente reporta explícitamente haber transferido/abonado un monto ("te transferí 15 lucas", "aboné 10k", "mandé $8.500"), guarda ese entero en "abonoReportadoCLP" y pon "pagoReportado": true. Si dice "ya transferí" o "te mandé comprobante" sin monto, pon abonoReportadoCLP: null y pagoReportado: true. Si no reporta pago, pon abonoReportadoCLP: null y pagoReportado: false. Esto es SOLO un reporte para que el vendedor verifique en su banco (nunca un precio ni pago confirmado automático).',
    '2. ETAPA 1 — SÍNTESIS DEL HILO ("sintesisHilo"):',
    '   - "resumen": 1 a 2 frases claras con lo que realmente quedó acordado.',
    '   - "correccionesAplicadas": lista breve de cambios/correcciones aplicadas (ej. "Vendedor sin tres leches; cliente eligió manjar", "Cambió de 1 a 2 cajas de brownies", "Descartó empanadas"). Si no hubo cambios, [].',
    '   - "ruidoDescartado": lista breve de saludos, consultas sin concretar o preguntas descartadas (ej. "Preguntó por torta de lúcuma", "Consultó precio de despacho"). Si no hubo ruido relevante, [].',
    '3. CASOS BORDE CHILENOS EN HILOS DE WHATSAPP:',
    '   - VENDEDOR vs. CLIENTE: distingue quién vende y quién compra. Si el vendedor dice "no me queda tres leches, solo manjar" o "se agotaron las empanadas" y el cliente responde "ya esa entonces" o "dale con manjar", anota SOLO lo disponible que el cliente aceptó.',
    '   - CORRECCIONES FINALES Y SUMAS RELATIVAS: aplica siempre la última intención confirmada: "mejor 2 en vez de 1" -> cantidad 2; "súmale una más" / "agrégale otra" -> suma +1 a la cantidad previa; "al final saca las empanadas" / "sin las empanadas mejor" -> elimina ese ítem; "la grande en vez de la chica" -> conserva solo la versión final.',
    '   - MODISMOS DE CANTIDAD CHILENOS: "un/una" = 1, "un par" = 2, "dos" = 2, "media docena" = 6, "una docena" = 12 (salvo que el producto del catálogo ya sea una caja/docena, ej. "1 docena de alfajores" -> cantidad: 1 si el producto es "Caja de 12 alfajores"), "2 cajitas" = 2, "un cuarto" = 1 (conserva "un cuarto" en nombreDetectado si aplica).',
    '   - MÚLTIPLES ENTREGAS DEL MISMO CLIENTE: si un mismo cliente pide dos entregas en fechas distintas O a direcciones distintas (ej. "una torta para hoy a mi casa y otra para el viernes a la oficina"), sepáralas como objetos distintos en "pedidos". Si varios mensajes corresponden a la misma entrega del mismo cliente, júntalos en 1 solo pedido.',
    '4. MATCH DE PRODUCTOS CON EL CATÁLOGO ("items"):',
    '   - Cada ítem: { productId, nombreDetectado, cantidad }.',
    '   - Si coincide con un producto del catálogo por nombre o alias (tolerando plurales, tildes, diminutivos y errores de tipeo), asigna su "productId" exacto.',
    '   - Si NO está en el catálogo o hay ambigüedad, devuelve productId: null, "nombreDetectado" limpio y agrega "confirmar_producto" en "faltantes".',
    '5. TIMESTAMPS, FECHAS RELATIVAS Y HORA:',
    '   - Si el mensaje/hilo trae timestamps de WhatsApp (ej. "[22/12, 23:40] Camila:", "[14:15, 20/12] Ana:", "22/12/2026, 23:40 - Camila:"), USA LA FECHA DE ESE MENSAJE como fecha base para resolver expresiones relativas ("hoy" = fecha del mensaje, "mañana" / "pa\' mañana" = fecha del mensaje + 1 día, incluso si fue escrito a las 23:40 del día anterior; "pasado mañana" = fecha del mensaje + 2 días). Ejemplo: "[22/12, 23:40] Camila: lo quiero pa\' mañana" -> fechaEntrega: "2026-12-23", NO el día en que se pegó el chat.',
    '   - Si NO trae fecha en el encabezado, usa la fecha actual de referencia en Chile como base.',
    '   - Devuelve SIEMPRE fecha calendario fija YYYY-MM-DD (o "" si no aparece).',
    '   - NUNCA uses la hora del encabezado de WhatsApp (ej. "23:40") como horaEntrega.',
    '   - "horaEntrega" en formato 24h HH:MM (ej. "6 y media de la tarde" -> "18:30") o "" si no aparece.',
    '6. DIRECCIÓN, TELÉFONO, NOTAS, ENTREGA Y FALTANTES:',
    '   - Números de calle y departamento (ej. "Av. Italia 1450 depto 302", "Av. Irarrázaval 2450 depto 804, Ñuñoa") van SOLO en "direccion".',
    '   - "telefono": teléfono/WhatsApp del cliente si aparece, si no "".',
    '   - "notas": alergias, dedicatorias, timbre, conserjería, sabores especiales, etc. Si no hay, "".',
    '   - "tipoEntrega": "Despacho" o "Retiro" (o null si no se menciona). Si es "Retiro", deja direccion: "".',
    '   - "metodoPago": "Transferencia", "Efectivo", "Débito", "Crédito" o null si no se menciona.',
    '   - "faltantes": array usando SOLO los valores permitidos ("direccion", "hora", "fecha", "telefono", "cliente", "abono", "confirmar_producto") para señalar datos clave que realmente falten (ej. "direccion" si es Despacho sin dirección, "hora" si no indicó hora, "fecha" si no indicó día, "confirmar_producto" si algún ítem no hizo match). No inventes datos faltantes.',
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
      description: 'Transcripción fiel del audio o cadena vacía si el origen fue texto.',
    },
    sintesisHilo: {
      type: 'OBJECT',
      description: 'Etapa 1 (Sintetizador): resumen de lo realmente acordado, correcciones aplicadas y ruido descartado.',
      properties: {
        resumen: {
          type: 'STRING',
          description: 'Resumen breve en 1-2 frases de lo que realmente quedó confirmado.',
        },
        correccionesAplicadas: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Cambios, reemplazos por stock o correcciones finales aplicadas.',
        },
        ruidoDescartado: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Consultas no concretadas, precios preguntados o mensajes descartados.',
        },
      },
      required: ['resumen', 'correccionesAplicadas', 'ruidoDescartado'],
    },
    pedidos: {
      type: 'ARRAY',
      description: 'Etapa 2 (Anotador de catálogo): lista de pedidos estructurados sin precios ni costos.',
      items: {
        type: 'OBJECT',
        properties: {
          cliente: { type: 'STRING', description: 'Nombre del cliente o "" si no aparece' },
          telefono: { type: 'STRING', description: 'Teléfono del cliente (ej. +56 9 8765 4321) o "" si no aparece' },
          fechaEntrega: { type: 'STRING', description: 'Fecha fija YYYY-MM-DD o "" si no aparece' },
          horaEntrega: { type: 'STRING', description: 'Hora 24h HH:MM o "" si no aparece' },
          tipoEntrega: { type: 'STRING', enum: ['Retiro', 'Despacho'], nullable: true },
          direccion: { type: 'STRING', description: 'Dirección y comuna o "" si no aplica/no aparece' },
          notas: { type: 'STRING', description: 'Notas especiales del pedido o "" si no hay' },
          metodoPago: {
            type: 'STRING',
            enum: ['Transferencia', 'Efectivo', 'Débito', 'Crédito'],
            nullable: true,
          },
          abonoReportadoCLP: {
            type: 'INTEGER',
            nullable: true,
            description: 'Monto en CLP que el cliente dice haber transferido/abonado (nunca un precio de producto), o null',
          },
          pagoReportado: {
            type: 'BOOLEAN',
            description: 'true si el cliente reporta haber transferido o pagado (por confirmar por el vendedor), false si no',
          },
          faltantes: {
            type: 'ARRAY',
            items: {
              type: 'STRING',
              enum: [
                'direccion',
                'hora',
                'fecha',
                'telefono',
                'cliente',
                'abono',
                'confirmar_producto',
              ],
            },
            description: 'Lista de datos clave faltantes detectados en el pedido',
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
          'abonoReportadoCLP',
          'pagoReportado',
          'faltantes',
          'items',
        ],
      },
    },
  },
  required: ['transcripcion', 'sintesisHilo', 'pedidos'],
};

function sanitizeSynthesis(raw) {
  const safeList = (arr) =>
    Array.isArray(arr)
      ? arr
          .map((s) => (typeof s === 'string' ? s.trim().slice(0, 180) : ''))
          .filter(Boolean)
          .slice(0, 10)
      : [];

  if (!raw || typeof raw !== 'object') {
    return {
      resumen: '',
      correccionesAplicadas: [],
      ruidoDescartado: [],
    };
  }

  return {
    resumen: typeof raw.resumen === 'string' ? raw.resumen.trim().slice(0, 420) : '',
    correccionesAplicadas: safeList(raw.correccionesAplicadas),
    ruidoDescartado: safeList(raw.ruidoDescartado),
  };
}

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
      ALLOWED_METHODS.find((m) => m.toLowerCase() === metodoRaw.toLowerCase()) || '';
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

  // Solo pago/abono reportado por el cliente (nunca precio ni pagado confirmado automático)
  let abonoReportadoCLP = null;
  if (raw && raw.abonoReportadoCLP !== null && raw.abonoReportadoCLP !== undefined && raw.abonoReportadoCLP !== '') {
    const parsedAbono = Math.round(Number(raw.abonoReportadoCLP));
    if (Number.isFinite(parsedAbono) && parsedAbono > 0 && parsedAbono <= 50000000) {
      abonoReportadoCLP = parsedAbono;
    }
  }

  const pagoReportado = Boolean(
    (raw && raw.pagoReportado === true) ||
      (raw && raw.pagado === true) ||
      (abonoReportadoCLP !== null && abonoReportadoCLP > 0)
  );

  const rawFaltantes = Array.isArray(raw && raw.faltantes) ? raw.faltantes : [];
  const faltantesSet = new Set();
  for (const f of rawFaltantes) {
    const clean = safeStr(f).toLowerCase();
    if (ALLOWED_FALTANTES.includes(clean)) faltantesSet.add(clean);
  }
  // Saneamiento determinista de faltantes coherentes con los campos extraídos
  if (tipoEntrega === 'Despacho' && !direccion) faltantesSet.add('direccion');
  if (tipoEntrega === 'Retiro' || direccion) faltantesSet.delete('direccion');
  if (!horaEntrega) faltantesSet.add('hora');
  else faltantesSet.delete('hora');
  if (!fechaEntrega) faltantesSet.add('fecha');
  else faltantesSet.delete('fecha');
  if (!cliente) faltantesSet.add('cliente');
  else faltantesSet.delete('cliente');
  if (items.some((it) => !it.productId)) faltantesSet.add('confirmar_producto');

  // Regla central: nunca devolver totalCLP, costoTotalCLP, costoDespachoCLP ni precios desde la IA.
  return {
    cliente,
    telefono,
    fechaEntrega,
    horaEntrega,
    tipoEntrega,
    direccion: tipoEntrega === 'Retiro' ? '' : direccion,
    notas,
    metodoPago,
    abonoReportadoCLP,
    pagoReportado,
    faltantes: Array.from(faltantesSet),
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
  existingOrder = null,
}) {
  const cleanCatalog = sanitizeCatalogInput(catalog);
  const validCatalogIds = new Set(cleanCatalog.map((p) => p.id));
  const cleanExistingOrder = sanitizeExistingOrderInput(existingOrder);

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
      parts: [{ text: buildSystemPrompt(referenceDate, cleanCatalog, sourceType, cleanExistingOrder) }],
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

    const sintesisHilo = sanitizeSynthesis(parsed && parsed.sintesisHilo);
    const pedidos = rawPedidos.map((item) => sanitizeOrder(item, validCatalogIds));

    return {
      status: 200,
      body: {
        engine: 'gemini',
        transcripcion: typeof parsed.transcripcion === 'string' ? parsed.transcripcion.trim() : '',
        sintesisHilo,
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
  sanitizeExistingOrderInput,
  sanitizeSynthesis,
  buildSystemPrompt,
  RESPONSE_SCHEMA,
  ALLOWED_FALTANTES,
  sanitizeOrder,
  resolveReferenceDate,
  callGeminiExtraction,
};
