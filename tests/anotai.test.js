'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const parseTextHandler = require('../api/parse-text.js');
const parseAudioHandler = require('../api/parse-audio.js');

const EXPECTED_API_ORDER_KEYS = [
  'abonoReportadoCLP',
  'cliente',
  'direccion',
  'faltantes',
  'fechaEntrega',
  'horaEntrega',
  'items',
  'metodoPago',
  'notas',
  'pagoReportado',
  'telefono',
  'tipoEntrega',
].sort();

function assertNoEmptyEnumValues(node, pathLabel = 'responseSchema') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.enum)) {
    for (const val of node.enum) {
      assert.notEqual(
        String(val).trim(),
        '',
        `Enum en ${pathLabel} no puede contener strings vacíos`
      );
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') {
      assertNoEmptyEnumValues(v, `${pathLabel}.${k}`);
    }
  }
}

const SAMPLE_CATALOG = [
  {
    id: 'cat_torta_tres_leches',
    nombre: 'Torta tres leches (15 pers)',
    alias: 'torta tres leches, tres leches, torta',
    costoCLP: 11500,
    precioCLP: 26000,
  },
  {
    id: 'cat_brownies_6',
    nombre: 'Caja de 6 brownies',
    alias: 'brownie, brownies, cajita brownie, cajitas brownie',
    costoCLP: 3400,
    precioCLP: 8500,
  },
  {
    id: 'cat_empanada_pino',
    nombre: 'Empanada de pino horneada',
    alias: 'empanada de pino, empanadas de pino, empanada, empanadas',
    costoCLP: 1050,
    precioCLP: 2400,
  },
];

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

function mockGeminiSuccess(modelJsonObject) {
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(modelJsonObject) }],
            },
          },
        ],
      }),
    };
  };
  return {
    calls,
    restore() {
      global.fetch = originalFetch;
    },
  };
}

function loadFrontendEngine() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Debe existir el bloque <script> en index.html');
  const idx = scriptMatch[1].indexOf(
    '/* ================================================================\n         DOM REFERENCES'
  );
  assert.ok(idx > 0, 'Debe existir la sección DOM REFERENCES');
  const code =
    scriptMatch[1].slice(0, idx) +
    '\nmodule.exports = { EXAMPLE_CATALOG, parseTextToOrders, parseTextWithSynthesisLocal, parseWhatsAppThreadLocal, detectInputIsThread, extractReportedAbonoCLP, hydrateDraftFromCatalog, buildOrderSnapshot, computeOrderFinancials, computeUnitMetrics, matchCatalogProduct, mergeParsedUpdateWithExisting, applyLocalOrderUpdate, computeOrderUpdateDiff, computeOrderMissingFields, buildMissingInfoWhatsAppMessage, buildMissingInfoWhatsAppUrl, buildOrderTemplateText, buildWhatsAppSummary, normalizeChileanPhoneForWa, buildOrderWhatsAppConfirmation, buildWhatsAppOrderUrl, buildProductionSummary, buildOrdersCsv, buildBackupPayload, parseBackupPayload, getLocalIsoDate, addDaysToIsoDate, formatHumanDate, parseBulkCatalogText, mergeCatalogProducts, formatCatalogAsText, shiftYearMonth, computePercentChange, computeMarginPointsDelta, aggregateOrdersMetrics, computeStatisticsReport, generateSample60DayOrders };';
  const sandbox = {
    module: { exports: {} },
    console,
    Date,
    Intl,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    JSON,
  };
  vm.runInNewContext(code.replace(/^\s*\(\(\)\s*=>\s*\{/, ''), sandbox);
  return sandbox.module.exports;
}

/* ============================================================================
   1. PRUEBAS DE api/parse-text.js
============================================================================ */
test('api/parse-text.js — valida método HTTP (405 / 204)', async () => {
  const resGet = createMockRes();
  await parseTextHandler({ method: 'GET' }, resGet);
  assert.equal(resGet.statusCode, 405);
  assert.equal(resGet.body.code, 'METHOD_NOT_ALLOWED');

  const resOpt = createMockRes();
  await parseTextHandler({ method: 'OPTIONS' }, resOpt);
  assert.equal(resOpt.statusCode, 204);
  assert.equal(resOpt.ended, true);
});

test('api/parse-text.js — devuelve 503 cuando falta process.env.GEMINI_API_KEY', async () => {
  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const res = createMockRes();
    await parseTextHandler({ method: 'POST', body: { text: '2 brownies' } }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'MISSING_API_KEY');
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  }
});

test('api/parse-text.js — valida texto vacío, no-string, JSON inválido y límite de 4.000 caracteres', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';
  const mock = mockGeminiSuccess({ transcripcion: '', pedidos: [] });

  try {
    for (const badBody of [{ text: '' }, { text: '   \n  ' }, { text: 999 }, {}]) {
      const r = createMockRes();
      await parseTextHandler({ method: 'POST', body: badBody }, r);
      assert.equal(r.statusCode, 400);
      assert.equal(r.body.code, 'EMPTY_TEXT');
    }

    const rJson = createMockRes();
    await parseTextHandler({ method: 'POST', body: '{mal' }, rJson);
    assert.equal(rJson.statusCode, 400);
    assert.equal(rJson.body.code, 'INVALID_JSON');

    // 4.001 caracteres -> rechazado con 413 sin llamar a Gemini
    const rOver = createMockRes();
    await parseTextHandler({ method: 'POST', body: { text: 'x'.repeat(4001) } }, rOver);
    assert.equal(rOver.statusCode, 413);
    assert.equal(rOver.body.code, 'TEXT_TOO_LONG');
    assert.equal(mock.calls.length, 0);

    // 4.000 caracteres -> aceptado
    const rExact = createMockRes();
    await parseTextHandler(
      { method: 'POST', body: { text: 'x'.repeat(4000), catalog: SAMPLE_CATALOG, todayDate: '2026-12-21' } },
      rExact
    );
    assert.equal(rExact.statusCode, 200);
    assert.equal(mock.calls.length, 1);
  } finally {
    mock.restore();
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('api/parse-text.js — hace match contra catálogo, sanitiza IDs inventados, devuelve sintesisHilo y NUNCA precios ni totales', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';
  const mock = mockGeminiSuccess({
    transcripcion: '',
    sintesisHilo: {
      resumen: 'Camila Rojas pidió 1 torta tres leches, 2 cajitas brownie y 3 galletas sorpresa con despacho.',
      correccionesAplicadas: [],
      ruidoDescartado: ['mención informal de monto aproximado'],
    },
    pedidos: [
      {
        cliente: 'Camila Rojas',
        telefono: '+56 9 8765 4321',
        fechaEntrega: '2026-12-22',
        horaEntrega: '18:30',
        tipoEntrega: 'Despacho',
        direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
        notas: 'sin nueces · tocar timbre 804',
        metodoPago: 'Transferencia',
        abonoReportadoCLP: 10000,
        pagoReportado: true,
        faltantes: ['confirmar_producto'],
        totalCLP: 999999, // incluso si el modelo intenta colar un precio, sanitizeOrder lo descarta
        costoDespachoCLP: 5000, // también descartado
        abonoCLP: 10000, // también descartado (nunca auto-confirma abonoCLP)
        items: [
          { productId: 'cat_torta_tres_leches', nombreDetectado: 'torta tres leches', cantidad: 1 },
          { productId: 'cat_brownies_6', nombreDetectado: 'cajitas brownie', cantidad: 2 },
          { productId: 'cat_inventado_que_no_existe', nombreDetectado: 'galleta sorpresa', cantidad: 3 },
        ],
      },
    ],
  });

  try {
    const res = createMockRes();
    await parseTextHandler(
      {
        method: 'POST',
        body: {
          text: 'Hola! Soy Camila Rojas (+56 9 8765 4321), quiero 1 torta tres leches sin nueces, 2 cajitas brownie y 3 galletas sorpresa para mañana 18:30 en Av. Irarrázaval 2450 depto 804, Ñuñoa (tocar timbre 804). Ya transferí 10 lucas!',
          catalog: SAMPLE_CATALOG.map(({ id, nombre, alias }) => ({ id, nombre, alias })),
          todayDate: '2026-12-21',
        },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.engine, 'gemini');
    assert.equal(res.body.pedidos.length, 1);
    assert.ok(res.body.sintesisHilo && typeof res.body.sintesisHilo.resumen === 'string');

    const p = res.body.pedidos[0];
    assert.deepEqual(Object.keys(p).sort(), EXPECTED_API_ORDER_KEYS);
    assert.equal('totalCLP' in p, false);
    assert.equal('costoTotalCLP' in p, false);
    assert.equal('costoDespachoCLP' in p, false);
    assert.equal('abonoCLP' in p, false);
    assert.equal('pagado' in p, false);
    assert.equal(p.cliente, 'Camila Rojas');
    assert.equal(p.telefono, '+56 9 8765 4321');
    assert.equal(p.notas, 'sin nueces · tocar timbre 804');
    assert.equal(p.direccion, 'Av. Irarrázaval 2450 depto 804, Ñuñoa');
    assert.equal(p.abonoReportadoCLP, 10000);
    assert.equal(p.pagoReportado, true);
    assert.deepEqual(p.faltantes, ['confirmar_producto']);
    assert.equal(p.items.length, 3);
    assert.equal(p.items[0].productId, 'cat_torta_tres_leches');
    assert.equal(p.items[1].productId, 'cat_brownies_6');
    assert.equal(p.items[2].productId, null); // ID alucinado saneado a null

    // Verifica configuración de llamada a Gemini (gemini-3.5-flash-lite, 2 etapas en orden y sin enums vacíos)
    const call = mock.calls[0];
    assert.match(call.url, /models\/gemini-3\.5-flash-lite:generateContent$/);
    assert.equal(call.init.headers['x-goog-api-key'], 'test-key-only');
    assert.equal(call.body.generationConfig.responseMimeType, 'application/json');
    assert.equal('temperature' in call.body.generationConfig, false);
    assert.equal('thinkingConfig' in call.body.generationConfig, false);
    const schema = call.body.generationConfig.responseSchema;
    assertNoEmptyEnumValues(schema);
    const schemaKeys = Object.keys(schema.properties);
    assert.ok(
      schemaKeys.indexOf('sintesisHilo') < schemaKeys.indexOf('pedidos'),
      'sintesisHilo debe ir antes de pedidos en responseSchema'
    );
    const tipoSchema = schema.properties.pedidos.items.properties.tipoEntrega;
    assert.deepEqual(tipoSchema.enum, ['Retiro', 'Despacho']);
    assert.equal(tipoSchema.nullable, true);
    const sysPrompt = call.body.system_instruction.parts[0].text;
    assert.match(sysPrompt, /PROHIBIDO EXTRAER O INVENTAR PRECIOS/i);
    assert.match(sysPrompt, /cat_brownies_6/);
    assert.match(sysPrompt, /2026-12-21/);
  } finally {
    mock.restore();
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

/* ============================================================================
   2. PRUEBAS DE api/parse-audio.js
============================================================================ */
test('api/parse-audio.js — valida método, clave ausente, formato MIME y tamaño máximo 4 MB', async () => {
  const resGet = createMockRes();
  await parseAudioHandler({ method: 'GET' }, resGet);
  assert.equal(resGet.statusCode, 405);

  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const resNoKey = createMockRes();
    await parseAudioHandler({ method: 'POST', body: {} }, resNoKey);
    assert.equal(resNoKey.statusCode, 503);
    assert.equal(resNoKey.body.code, 'MISSING_API_KEY');
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
  }

  process.env.GEMINI_API_KEY = 'test-key-only';
  try {
    const dummyB64 = Buffer.alloc(128, 5).toString('base64');
    const resBadMime = createMockRes();
    await parseAudioHandler(
      { method: 'POST', body: { audioBase64: dummyB64, mimeType: 'image/jpeg', fileName: 'x.jpg' } },
      resBadMime
    );
    assert.equal(resBadMime.statusCode, 415);
    assert.equal(resBadMime.body.code, 'UNSUPPORTED_MIME');

    const tooBig = Buffer.alloc(4 * 1024 * 1024 + 500, 1).toString('base64');
    const resTooBig = createMockRes();
    await parseAudioHandler(
      { method: 'POST', body: { audioBase64: tooBig, mimeType: 'audio/ogg', fileName: 'nota.ogg' } },
      resTooBig
    );
    assert.equal(resTooBig.statusCode, 413);
    assert.equal(resTooBig.body.code, 'AUDIO_TOO_LARGE');
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('api/parse-audio.js — normaliza .opus a audio/ogg, extrae telefono/notas y valida response_schema sin enums vacíos', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';
  const mock = mockGeminiSuccess({
    transcripcion: 'Hola soy Diego, mi celu es 987654321, quiero dos cajitas brownie sin nueces retiro hoy en efectivo',
    sintesisHilo: {
      resumen: 'Diego encargó 2 cajitas brownie sin nueces con retiro hoy.',
      correccionesAplicadas: [],
      ruidoDescartado: [],
    },
    pedidos: [
      {
        cliente: 'Diego',
        telefono: '987654321',
        fechaEntrega: '2026-12-21',
        horaEntrega: '',
        tipoEntrega: 'Retiro',
        direccion: '',
        notas: 'sin nueces',
        metodoPago: 'Efectivo',
        abonoReportadoCLP: null,
        pagoReportado: false,
        faltantes: ['hora'],
        items: [{ productId: 'cat_brownies_6', nombreDetectado: 'cajitas brownie', cantidad: 2 }],
      },
    ],
  });

  try {
    const dummyB64 = Buffer.alloc(160, 7).toString('base64');
    const resAudio = createMockRes();
    await parseAudioHandler(
      {
        method: 'POST',
        body: {
          audioBase64: dummyB64,
          mimeType: 'audio/opus',
          fileName: 'PTT-20261221.opus',
          catalog: SAMPLE_CATALOG.map(({ id, nombre, alias }) => ({ id, nombre, alias })),
          todayDate: '2026-12-21',
        },
      },
      resAudio
    );

    assert.equal(resAudio.statusCode, 200);
    assert.equal(mock.calls[0].body.contents[0].parts[0].inline_data.mime_type, 'audio/ogg');
    assertNoEmptyEnumValues(mock.calls[0].body.generationConfig.responseSchema);
    assert.deepEqual(Object.keys(resAudio.body.pedidos[0]).sort(), EXPECTED_API_ORDER_KEYS);
    assert.equal(resAudio.body.pedidos[0].telefono, '987654321');
    assert.equal(resAudio.body.pedidos[0].notas, 'sin nueces');
    assert.equal(resAudio.body.pedidos[0].pagoReportado, false);
    assert.equal(resAudio.body.pedidos[0].abonoReportadoCLP, null);
    assert.deepEqual(resAudio.body.pedidos[0].faltantes, ['hora']);
    assert.equal(resAudio.body.pedidos[0].items[0].productId, 'cat_brownies_6');
  } finally {
    mock.restore();
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

/* ============================================================================
   3. CASOS CHILENOS DETERMINISTAS, SNAPSHOT INMUTABLE Y PRIVACIDAD WHATSAPP
============================================================================ */
test('Frontend determinista — Av. Irarrázaval 2450 depto 804 + teléfono + "10 lucas" ignora plata como precio, marca pagoReportado (sin auto-confirmar) y calcula TODO desde el Catálogo', () => {
  const engine = loadFrontendEngine();
  const catalogCopy = SAMPLE_CATALOG.map((p) => ({ ...p }));

  const messyMsg =
    'Hola! Soy Camila Rojas (+56 9 9123 4567), quiero 1 torta tres leches y 2 cajitas brownie para mañana a las 18:30. Despacho a Av. Irarrázaval 2450 depto 804, Ñuñoa. Creo que eran 10 lucas, ya transferí!';

  const rawOrders = engine.parseTextToOrders(messyMsg, catalogCopy);
  assert.equal(rawOrders.length, 1);

  const raw = rawOrders[0];
  assert.equal(raw.cliente, 'Camila Rojas');
  assert.equal(raw.direccion, 'Av. Irarrázaval 2450 depto 804, Ñuñoa');
  assert.equal(raw.tipoEntrega, 'Despacho');
  assert.equal(raw.horaEntrega, '18:30');
  assert.equal(raw.metodoPago, 'Transferencia');
  assert.equal(raw.pagoReportado, true);
  assert.equal('totalCLP' in raw, false); // El parser NUNCA extrae precios

  // Hidrata precios y costos 100% desde el catálogo (nunca auto-confirma pagado: true)
  const draft = engine.hydrateDraftFromCatalog(raw, catalogCopy);
  const savedOrder = engine.buildOrderSnapshot(draft);

  // 1x Torta tres leches ($26.000 / costo $11.500) + 2x Caja 6 brownies ($8.500 / costo $3.400)
  // Venta: 26000 + 17000 = 43000 | Costo: 11500 + 6800 = 18300 | Ganancia: 24700
  assert.equal(savedOrder.totalCLP, 43000);
  assert.equal(savedOrder.costoTotalCLP, 18300);
  assert.equal(savedOrder.gananciaCLP, 24700);
  assert.equal(savedOrder.margenPct, 57.4);
  assert.equal(savedOrder.pagoReportado, true);
  assert.equal(savedOrder.pagado, false); // Requiere confirmación explícita del vendedor
  assert.equal(savedOrder.abonoCLP, 0);

  // Inmutabilidad del snapshot: editar el catálogo DESPUÉS no debe alterar el pedido guardado
  catalogCopy[0].precioCLP = 35000;
  catalogCopy[0].costoCLP = 20000;
  catalogCopy[1].precioCLP = 12000;
  catalogCopy[1].costoCLP = 6000;

  assert.equal(savedOrder.items[0].precioUnitario, 26000);
  assert.equal(savedOrder.items[0].costoUnitario, 11500);
  assert.equal(savedOrder.items[1].precioUnitario, 8500);
  assert.equal(savedOrder.items[1].costoUnitario, 3400);
  assert.equal(savedOrder.totalCLP, 43000);
  assert.equal(savedOrder.costoTotalCLP, 18300);
  assert.equal(savedOrder.gananciaCLP, 24700);

  // Un pedido NUEVO sí usa los precios actualizados del catálogo
  const newDraft = engine.hydrateDraftFromCatalog(raw, catalogCopy);
  const newOrder = engine.buildOrderSnapshot(newDraft);
  assert.equal(newOrder.totalCLP, 35000 + 2 * 12000); // 59.000
  assert.equal(newOrder.costoTotalCLP, 20000 + 2 * 6000); // 32.000
  assert.equal(newOrder.gananciaCLP, 27000);
});

test('Privacidad en resumen de WhatsApp — nunca incluye costos, ganancias ni márgenes', () => {
  const engine = loadFrontendEngine();
  const today = engine.getLocalIsoDate(0);
  const order = engine.buildOrderSnapshot({
    cliente: 'Matías Contreras',
    fechaEntrega: today,
    horaEntrega: '20:00',
    tipoEntrega: 'Despacho',
    direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
    metodoPago: 'Efectivo',
    pagado: false,
    items: [
      {
        productId: 'cat_empanada_pino',
        nombre: 'Empanada de pino horneada',
        nombreDetectado: 'empanadas de pino',
        cantidad: 6,
        precioUnitario: 2400,
        costoUnitario: 1050,
      },
    ],
  });

  // Venta: 14.400 | Costo: 6.300 | Ganancia: 8.100
  assert.equal(order.totalCLP, 14400);
  assert.equal(order.costoTotalCLP, 6300);
  assert.equal(order.gananciaCLP, 8100);

  const summary = engine.buildWhatsAppSummary('hoy', [order]);
  assert.match(summary, /Matías Contreras/);
  assert.match(summary, /Av\. Irarrázaval 2450 depto 804, Ñuñoa/);
  assert.match(summary, /6x Empanada de pino horneada/);
  assert.match(summary, /\$14\.400/);

  // JAMÁS debe filtrar costos, ganancias ni márgenes al texto de WhatsApp
  assert.doesNotMatch(summary, /costo/i);
  assert.doesNotMatch(summary, /ganancia/i);
  assert.doesNotMatch(summary, /margen/i);
  assert.doesNotMatch(summary, /6\.300/);
  assert.doesNotMatch(summary, /8\.100/);
});

test('Respaldo local — bloque desafiante de 3 pedidos chilenos mal escritos sin ítems basura y con match fonético', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));

  const challengingPrompt = [
    'wena hola!! soy la cata morales mi celu es +569 87654321 te keria pedir 1 tres leches y 2 cajitas de brauni pa mañana tipo 6 y media d la tarde xfa!! mandar a av irarrazaval 2450 dpto 804 ñuñoa creo q eran como 10 lucas verdad?? ya te transferi recien',
    '',
    'oye soy diego perez anotame media docena empanadas de pino y 1 pie de limon pal viernes a mediodia paso a buscar al local pago en efectivo alla',
    '',
    'holi! fran silva: 1 docena de alfajores y 2 galletas de pistacho para hoy 20:00 despacho a av providencia 2500 of 12, providencia, por pagar en transferencia',
  ].join('\n');

  const parsed = engine.parseTextToOrders(challengingPrompt, cat);
  assert.equal(parsed.length, 3);

  // Pedido 1: Cata Morales — 1 tres leches ($26.000) + 2 cajitas de brauni ($8.500 c/u) = $43.000
  const o1 = engine.buildOrderSnapshot(engine.hydrateDraftFromCatalog(parsed[0], cat));
  assert.equal(o1.cliente, 'Cata Morales');
  assert.equal(o1.horaEntrega, '18:30');
  assert.equal(o1.tipoEntrega, 'Despacho');
  assert.match(o1.direccion, /av irarrazaval 2450 dpto 804 ñuñoa/i);
  assert.equal(o1.metodoPago, 'Transferencia');
  assert.equal(o1.pagoReportado, true);
  assert.equal(o1.pagado, false);
  assert.equal(o1.items.length, 2);
  assert.equal(o1.items[0].productId, 'cat_torta_tres_leches');
  assert.equal(o1.items[0].cantidad, 1);
  assert.equal(o1.items[1].productId, 'cat_brownies_6');
  assert.equal(o1.items[1].cantidad, 2);
  assert.equal(o1.totalCLP, 43000);
  assert.equal(o1.costoTotalCLP, 18300);
  assert.equal(o1.gananciaCLP, 24700);

  // Pedido 2: Diego Perez — 6 empanadas ($2.400 c/u = $14.400) + 1 pie ($12.500) = $26.900
  const o2 = engine.buildOrderSnapshot(engine.hydrateDraftFromCatalog(parsed[1], cat));
  assert.equal(o2.cliente, 'Diego Perez');
  assert.equal(o2.horaEntrega, '12:00');
  assert.equal(o2.tipoEntrega, 'Retiro');
  assert.equal(o2.direccion, '');
  assert.equal(o2.metodoPago, 'Efectivo');
  assert.equal(o2.pagado, false);
  assert.equal(o2.items.length, 2);
  assert.equal(o2.items[0].productId, 'cat_empanada_pino');
  assert.equal(o2.items[0].cantidad, 6);
  assert.equal(o2.items[1].productId, 'cat_pie_limon');
  assert.equal(o2.items[1].cantidad, 1);
  assert.equal(o2.totalCLP, 26900);

  // Pedido 3: Fran Silva — 1x Caja 12 alfajores ($9.500) + 2x Galletas de pistacho (fuera de catálogo, $0)
  const o3 = engine.buildOrderSnapshot(engine.hydrateDraftFromCatalog(parsed[2], cat));
  assert.equal(o3.cliente, 'Fran Silva');
  assert.equal(o3.horaEntrega, '20:00');
  assert.equal(o3.tipoEntrega, 'Despacho');
  assert.match(o3.direccion, /av providencia 2500 of 12, providencia/i);
  assert.equal(o3.metodoPago, 'Transferencia');
  assert.equal(o3.pagado, false);
  assert.equal(o3.items.length, 2);
  assert.equal(o3.items[0].productId, 'cat_alfajores_12');
  assert.equal(o3.items[0].cantidad, 1);
  assert.equal(o3.items[1].productId, null);
  assert.equal(o3.items[1].cantidad, 2);
  assert.match(o3.items[1].nombre, /galletas de pistacho/i);
  assert.equal(o3.totalCLP, 9500);
});

test('Catálogo copiar y pegar — soporta tablas Markdown, Excel/Sheets (TSV), listas y actualización sin duplicar', () => {
  const engine = loadFrontendEngine();

  // 1. Tabla Markdown tal cual copiada desde el chat
  const markdownTable = [
    '| Producto | Alias (cómo lo piden por WhatsApp) | Costo CLP | Precio CLP |',
    '| :--- | :--- | ---: | ---: |',
    '| **Torta tres leches (15 pers)** | `torta tres leches, tres leches, torta` | $11.500 | $26.000 |',
    '| **Caja de 6 brownies** | `brownie, brownies, cajita brownie` | $3.400 | $8.500 |',
  ].join('\n');

  const fromMd = engine.parseBulkCatalogText(markdownTable);
  assert.equal(fromMd.length, 2);
  assert.deepEqual({ ...fromMd[0] }, {
    nombre: 'Torta tres leches (15 pers)',
    alias: 'torta tres leches, tres leches, torta',
    costoCLP: 11500,
    precioCLP: 26000,
  });
  assert.deepEqual({ ...fromMd[1] }, {
    nombre: 'Caja de 6 brownies',
    alias: 'brownie, brownies, cajita brownie',
    costoCLP: 3400,
    precioCLP: 8500,
  });

  // 2. Tabla renderizada copiada desde navegador / Excel / Google Sheets (separada por TAB)
  const tsvTable = [
    'Producto\tAlias (cómo lo piden por WhatsApp)\tCosto CLP\tPrecio CLP',
    'Pie de limón casero\tpie de limon, pie limon, pie\t$5.200\t$12.500',
    'Empanada de pino horneada\tempanada de pino, empanadas\t$1.050\t$2.400',
  ].join('\n');

  const fromTsv = engine.parseBulkCatalogText(tsvTable);
  assert.equal(fromTsv.length, 2);
  assert.equal(fromTsv[0].nombre, 'Pie de limón casero');
  assert.equal(fromTsv[0].costoCLP, 5200);
  assert.equal(fromTsv[0].precioCLP, 12500);

  // 3. Formatos cortos (encabezado invertido Precio/Costo y líneas simples)
  const mixed = [
    'Producto | Precio | Costo',
    'Kuchen de frambuesa | 15.500 | 6.800',
    'Galletas de pistacho - $4.500',
  ].join('\n');
  const fromMixed = engine.parseBulkCatalogText(mixed);
  assert.equal(fromMixed.length, 2);
  assert.equal(fromMixed[0].precioCLP, 15500);
  assert.equal(fromMixed[0].costoCLP, 6800);
  assert.equal(fromMixed[1].nombre, 'Galletas de pistacho');
  assert.equal(fromMixed[1].precioCLP, 4500);
  assert.equal(fromMixed[1].costoCLP, 0);

  // 4. Merge: actualiza producto existente conservando su ID y agrega nuevos
  const existing = [
    {
      id: 'cat_torta_tres_leches',
      nombre: 'Torta tres leches (15 pers)',
      alias: 'tres leches',
      costoCLP: 10000,
      precioCLP: 24000,
    },
  ];
  const merged = engine.mergeCatalogProducts(existing, fromMd);
  assert.equal(merged.updatedCount, 1);
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.nextCatalog.length, 2);
  assert.equal(merged.nextCatalog[0].id, 'cat_torta_tres_leches');
  assert.equal(merged.nextCatalog[0].precioCLP, 26000);
  assert.equal(merged.nextCatalog[0].costoCLP, 11500);

  // 5. Round-trip: Copiar catálogo -> Pegar catálogo devuelve exactamente lo mismo
  const exported = engine.formatCatalogAsText(merged.nextCatalog);
  const reimported = engine.parseBulkCatalogText(exported);
  assert.equal(reimported.length, 2);
  assert.equal(reimported[0].precioCLP, 26000);
  assert.equal(reimported[1].nombre, 'Caja de 6 brownies');
});

/* ============================================================================
   4. DESPACHO SEPARADO, ABONOS/SALDO, PRODUCCIÓN, WHATSAPP, CSV Y RESPALDO
============================================================================ */
test('Despacho separado y abonos parciales — costoDespachoCLP no distorsiona margen y saldoPendienteCLP es exacto', () => {
  const engine = loadFrontendEngine();
  const baseItems = [
    {
      productId: 'cat_torta_tres_leches',
      nombre: 'Torta tres leches (15 pers)',
      cantidad: 1,
      precioUnitario: 26000,
      costoUnitario: 11500,
    },
    {
      productId: 'cat_brownies_6',
      nombre: 'Caja de 6 brownies',
      cantidad: 2,
      precioUnitario: 8500,
      costoUnitario: 3400,
    },
  ];

  // Sin despacho: subtotal $43.000, costo $18.300, ganancia $24.700, margen 57.4%
  const noShip = engine.buildOrderSnapshot({
    cliente: 'Camila Rojas',
    telefono: '+56 9 8765 4321',
    tipoEntrega: 'Despacho',
    direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
    notas: 'sin nueces · mensaje: Feliz cumple Mamá',
    costoDespachoCLP: 0,
    abonoCLP: 0,
    items: baseItems,
  });
  assert.equal(noShip.subtotalProductosCLP, 43000);
  assert.equal(noShip.costoDespachoCLP, 0);
  assert.equal(noShip.totalCLP, 43000);
  assert.equal(noShip.gananciaCLP, 24700);
  assert.equal(noShip.margenPct, 57.4);
  assert.equal(noShip.estadoPago, 'Sin pago');
  assert.equal(noShip.saldoPendienteCLP, 43000);
  assert.equal(noShip.pagado, false);

  // Con despacho $3.500 y abono parcial $15.000:
  // Total a cobrar = 46.500 | Saldo pendiente = 31.500 | Ganancia y margen % de productos NO cambian!
  const withShipAndPartial = engine.buildOrderSnapshot({
    cliente: 'Camila Rojas',
    telefono: '+56 9 8765 4321',
    tipoEntrega: 'Despacho',
    direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
    notas: 'sin nueces · tocar timbre 804',
    costoDespachoCLP: 3500,
    abonoCLP: 15000,
    items: baseItems,
  });
  assert.equal(withShipAndPartial.subtotalProductosCLP, 43000);
  assert.equal(withShipAndPartial.costoDespachoCLP, 3500);
  assert.equal(withShipAndPartial.totalCLP, 46500);
  assert.equal(withShipAndPartial.costoTotalCLP, 18300);
  assert.equal(withShipAndPartial.gananciaCLP, 24700);
  assert.equal(withShipAndPartial.margenPct, 57.4);
  assert.equal(withShipAndPartial.abonoCLP, 15000);
  assert.equal(withShipAndPartial.saldoPendienteCLP, 31500);
  assert.equal(withShipAndPartial.estadoPago, 'Abonado');
  assert.equal(withShipAndPartial.pagado, false);

  // Pagado completo (abonoCLP === totalCLP)
  const paidFull = engine.buildOrderSnapshot({
    ...withShipAndPartial,
    abonoCLP: 46500,
  });
  assert.equal(paidFull.saldoPendienteCLP, 0);
  assert.equal(paidFull.estadoPago, 'Pagado');
  assert.equal(paidFull.pagado, true);
});

test('Fallback local extrae teléfono y notas especiales sin contaminar ítems ni dirección', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));
  const msg =
    'Hola soy Sofía Méndez mi celu es +56 9 7788 1122 quiero 1 torta tres leches sin nueces para mañana 17:00 despacho a Av. Italia 1450 depto 302, Providencia. Mensaje: Feliz cumple Mamá. Tocar timbre 302.';

  const parsed = engine.parseTextToOrders(msg, cat);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].cliente, 'Sofía Méndez');
  assert.equal(parsed[0].telefono, '+56 9 7788 1122');
  assert.match(parsed[0].notas, /sin nueces/i);
  assert.match(parsed[0].notas, /Feliz cumple Mamá/i);
  assert.match(parsed[0].notas, /tocar timbre 302/i);
  assert.equal(parsed[0].items.length, 1);
  assert.equal(parsed[0].items[0].productId, 'cat_torta_tres_leches');
});

test('Lista de producción — suma productos pendientes por fecha, excluye entregados y nunca expone plata', () => {
  const engine = loadFrontendEngine();
  const tomorrow = engine.getLocalIsoDate(1);
  const today = engine.getLocalIsoDate(0);

  const o1 = engine.buildOrderSnapshot({
    cliente: 'Cata',
    fechaEntrega: tomorrow,
    horaEntrega: '18:00',
    notas: 'sin nueces',
    entregado: false,
    items: [
      { productId: 'cat_torta_tres_leches', nombre: 'Torta tres leches (15 pers)', cantidad: 2, precioUnitario: 26000, costoUnitario: 11500 },
      { productId: 'cat_empanada_pino', nombre: 'Empanada de pino horneada', cantidad: 12, precioUnitario: 2400, costoUnitario: 1050 },
    ],
  });
  const o2 = engine.buildOrderSnapshot({
    cliente: 'Diego',
    fechaEntrega: tomorrow,
    horaEntrega: '19:00',
    entregado: false,
    items: [
      { productId: 'cat_torta_tres_leches', nombre: 'Torta tres leches (15 pers)', cantidad: 1, precioUnitario: 26000, costoUnitario: 11500 },
      { productId: 'cat_empanada_pino', nombre: 'Empanada de pino horneada', cantidad: 6, precioUnitario: 2400, costoUnitario: 1050 },
      { productId: 'cat_brownies_6', nombre: 'Caja de 6 brownies', cantidad: 4, precioUnitario: 8500, costoUnitario: 3400 },
    ],
  });
  const deliveredTomorrow = engine.buildOrderSnapshot({
    cliente: 'Ya entregado',
    fechaEntrega: tomorrow,
    entregado: true,
    items: [
      { productId: 'cat_brownies_6', nombre: 'Caja de 6 brownies', cantidad: 10, precioUnitario: 8500, costoUnitario: 3400 },
    ],
  });
  const otherDay = engine.buildOrderSnapshot({
    cliente: 'Hoy',
    fechaEntrega: today,
    entregado: false,
    items: [
      { productId: 'cat_brownies_6', nombre: 'Caja de 6 brownies', cantidad: 5, precioUnitario: 8500, costoUnitario: 3400 },
    ],
  });

  const prod = engine.buildProductionSummary([o1, o2, deliveredTomorrow, otherDay], 'manana');
  assert.equal(prod.ordersCount, 2);
  assert.equal(prod.totalUnits, 25); // 18 empanadas + 4 brownies + 3 tortas
  assert.equal(prod.items[0].nombre, 'Empanada de pino horneada');
  assert.equal(prod.items[0].cantidadTotal, 18);
  assert.equal(prod.items[1].nombre, 'Caja de 6 brownies');
  assert.equal(prod.items[1].cantidadTotal, 4);
  assert.equal(prod.items[2].nombre, 'Torta tres leches (15 pers)');
  assert.equal(prod.items[2].cantidadTotal, 3);
  assert.match(prod.inlineSummary, /^Para mañana:/);
  assert.match(prod.inlineSummary, /18 Empanada de pino horneada/);
  assert.match(prod.inlineSummary, /4 Caja de 6 brownies/);
  assert.match(prod.inlineSummary, /3 Torta tres leches/);
  assert.equal(prod.kitchenNotes.length, 1);
  assert.match(prod.copyText, /sin nueces/i);
  assert.doesNotMatch(prod.copyText, /26\.000|11\.500|costo|ganancia/i);

  // También funciona eligiendo una fecha específica
  const prodByDate = engine.buildProductionSummary([o1, o2, otherDay], 'fecha', today);
  assert.equal(prodByDate.ordersCount, 1);
  assert.equal(prodByDate.items[0].cantidadTotal, 5);
});

test('Confirmar por WhatsApp — normaliza teléfonos chilenos (56), incluye abono/saldo/despacho y oculta costos/ganancias', () => {
  const engine = loadFrontendEngine();
  assert.equal(engine.normalizeChileanPhoneForWa('+56 9 8765 4321'), '56987654321');
  assert.equal(engine.normalizeChileanPhoneForWa('987654321'), '56987654321');
  assert.equal(engine.normalizeChileanPhoneForWa('09 8765-4321'), '56987654321');
  assert.equal(engine.normalizeChileanPhoneForWa('87654321'), '56987654321');

  const order = engine.buildOrderSnapshot({
    cliente: 'Cata Morales',
    telefono: '9 8765 4321',
    fechaEntrega: engine.getLocalIsoDate(1),
    horaEntrega: '18:30',
    tipoEntrega: 'Despacho',
    direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
    notas: 'Mensaje: Feliz cumple Mamá',
    costoDespachoCLP: 3000,
    abonoCLP: 15000,
    metodoPago: 'Transferencia',
    items: [
      { productId: 'cat_torta_tres_leches', nombre: 'Torta tres leches (15 pers)', cantidad: 1, precioUnitario: 26000, costoUnitario: 11500 },
    ],
  });

  const msg = engine.buildOrderWhatsAppConfirmation(order);
  assert.match(msg, /Cata Morales/);
  assert.match(msg, /1× Torta tres leches/);
  assert.match(msg, /Feliz cumple Mamá/);
  assert.match(msg, /Av\. Irarrázaval 2450 depto 804, Ñuñoa/);
  assert.match(msg, /Despacho: \$3\.000/);
  assert.match(msg, /Total: \$29\.000/);
  assert.match(msg, /Abonado: \$15\.000/);
  assert.match(msg, /Saldo pendiente: \$14\.000/);
  assert.doesNotMatch(msg, /costo|ganancia|margen|11\.500|14\.500/i);

  const url = engine.buildWhatsAppOrderUrl(order);
  assert.ok(url.startsWith('https://wa.me/56987654321?text='));
});

test('Exportar CSV (Excel) y Respaldar/Restaurar JSON conservan todos los campos y snapshots', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.slice(0, 2);
  const order = engine.buildOrderSnapshot({
    cliente: 'Diego Pérez',
    telefono: '+56 9 1122 3344',
    fechaEntrega: '2026-12-23',
    horaEntrega: '14:00',
    tipoEntrega: 'Despacho',
    direccion: 'Av. Providencia 2500, Providencia',
    notas: 'Sin nueces, timbre 12',
    costoDespachoCLP: 2500,
    abonoCLP: 10000,
    metodoPago: 'Transferencia',
    items: [
      { productId: cat[0].id, nombre: cat[0].nombre, cantidad: 1, precioUnitario: 26000, costoUnitario: 11500 },
    ],
  });

  const csv = engine.buildOrdersCsv([order]);
  assert.ok(csv.startsWith('\uFEFF'), 'Debe incluir BOM UTF-8 para Excel');
  assert.match(csv, /Subtotal productos CLP,Despacho CLP,Total a cobrar CLP,Costo productos CLP,Ganancia CLP/);
  assert.match(csv, /"Sin nueces, timbre 12"/);
  assert.match(csv, /26000,2500,28500,11500,14500,55\.8,Transferencia,Abonado,10000,18500,No/);

  const backup = engine.buildBackupPayload(cat, [order]);
  const restored = engine.parseBackupPayload(JSON.stringify(backup));
  assert.equal(restored.catalog.length, 2);
  assert.equal(restored.orders.length, 1);
  assert.equal(restored.orders[0].costoDespachoCLP, 2500);
  assert.equal(restored.orders[0].abonoCLP, 10000);
  assert.equal(restored.orders[0].saldoPendienteCLP, 18500);
  assert.equal(restored.orders[0].gananciaCLP, 14500);
  assert.equal(restored.orders[0].notas, 'Sin nueces, timbre 12');
});

test('Fechas fijas — "mañana" toma la fecha del mensaje y le suma 1 día quedando fija en YYYY-MM-DD', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));

  // 1. Mensaje enviado el 20/12/2026 diciendo "para mañana" -> queda fijo en 2026-12-21
  const wa1 = '[14:15, 20/12/2026] Ana López: hola quiero 1 torta tres leches para mañana retiro en local';
  const r1 = engine.parseTextToOrders(wa1, cat, '2026-12-22');
  assert.equal(r1.length, 1);
  assert.equal(r1[0].cliente, 'Ana López');
  assert.equal(r1[0].fechaEntrega, '2026-12-21');
  assert.equal(r1[0].horaEntrega, ''); // Nunca toma la hora 14:15 del encabezado

  // 2. Formato con guión (15/12/2026) diciendo "pa hoy" -> queda fijo en 2026-12-15
  const wa2 = '15/12/2026, 09:30 - Mati: 2 cajitas brownie pa hoy a las 18:00 retiro';
  const r2 = engine.parseTextToOrders(wa2, cat, '2026-12-22');
  assert.equal(r2[0].fechaEntrega, '2026-12-15');
  assert.equal(r2[0].horaEntrega, '18:00');

  // 3. Formato [DD/MM/YYYY, HH:MM] diciendo "pasado mañana" -> suma 2 días a 2026-12-18 = 2026-12-20
  const wa3 = '[18/12/2026, 10:00] Fran: 1 pie de limón pasado mañana';
  const r3 = engine.parseTextToOrders(wa3, cat, '2026-12-22');
  assert.equal(r3[0].fechaEntrega, '2026-12-20');

  // 4. Sin encabezado de fecha: toma fecha actual (2026-12-22) + 1 día = 2026-12-23 fijo
  const plain = 'Hola soy Diego, quiero 1 pie de limón para mañana retiro';
  const r4 = engine.parseTextToOrders(plain, cat, '2026-12-22');
  assert.equal(r4[0].fechaEntrega, '2026-12-23');
  const saved = engine.buildOrderSnapshot(engine.hydrateDraftFromCatalog(r4[0], cat));
  assert.equal(saved.fechaEntrega, '2026-12-23');

  // 5. formatHumanDate siempre muestra el día calendario fijo (no solo "Mañana")
  const tomorrowIso = engine.getLocalIsoDate(1);
  const tomorrowDay = String(Number(tomorrowIso.split('-')[2]));
  const humanLabel = engine.formatHumanDate(tomorrowIso);
  assert.match(humanLabel, new RegExp(`\\b${tomorrowDay}\\b`));
  assert.match(humanLabel, /\(Mañana\)/);

  // 6. Prompt de Gemini instruye explícitamente sumar +1 día desde la fecha del encabezado del mensaje
  const { buildSystemPrompt } = require('../api/_gemini.js');
  const prompt = buildSystemPrompt('2026-12-22', [], 'text');
  assert.match(prompt, /USA LA FECHA DE ESE MENSAJE como fecha base/i);
  assert.match(prompt, /fecha del mensaje \+ 1 d[ií]a/i);
});

/* ============================================================================
   5. ESTADÍSTICAS DETERMINISTAS (DIARIO, MENSUAL, VARIACIONES %, TOP PRODUCTOS)
============================================================================ */
test('Estadísticas — computePercentChange y computeMarginPointsDelta manejan división por cero sin NaN/Infinity', () => {
  const engine = loadFrontendEngine();

  // Período anterior = 0 y actual > 0 -> "Nuevo" (sin Infinity)
  const fromZeroUp = engine.computePercentChange(25000, 0);
  assert.equal(fromZeroUp.pct, null);
  assert.equal(fromZeroUp.label, 'Nuevo');
  assert.equal(fromZeroUp.direction, 'up');

  // Ambos en 0 -> "Sin datos previos" (sin NaN)
  const bothZero = engine.computePercentChange(0, 0);
  assert.equal(bothZero.pct, null);
  assert.equal(bothZero.label, 'Sin datos previos');
  assert.equal(bothZero.direction, 'flat');

  // Variación positiva exacta: 15000 vs 10000 = +50%
  const up = engine.computePercentChange(15000, 10000);
  assert.equal(up.pct, 50);
  assert.equal(up.direction, 'up');
  assert.match(up.label, /^\+50%$/);

  // Variación negativa exacta: 7500 vs 10000 = -25%
  const down = engine.computePercentChange(7500, 10000);
  assert.equal(down.pct, -25);
  assert.equal(down.direction, 'down');
  assert.match(down.label, /^-25%$/);

  // Margen pp sin pedidos previos -> "Nuevo" / "Sin datos previos"
  const marginNew = engine.computeMarginPointsDelta(55.4, 0, 0);
  assert.equal(marginNew.label, 'Nuevo');
  assert.equal(marginNew.direction, 'up');

  const marginEmpty = engine.computeMarginPointsDelta(0, 0, 0);
  assert.equal(marginEmpty.label, 'Sin datos previos');
  assert.equal(marginEmpty.direction, 'flat');

  const marginUp = engine.computeMarginPointsDelta(60.5, 55.0, 4);
  assert.equal(marginUp.diff, 5.5);
  assert.equal(marginUp.direction, 'up');
});

test('Estadísticas — agregación diaria, mensual, ticket promedio, exclusión de despacho, filtro entregados y top productos', () => {
  const engine = loadFrontendEngine();

  const torta = { productId: 'cat_torta', nombre: 'Torta tres leches', cantidad: 1, precioUnitario: 26000, costoUnitario: 11500 }; // gan 14.500
  const empanada6 = { productId: 'cat_emp', nombre: 'Empanada de pino', cantidad: 6, precioUnitario: 2400, costoUnitario: 1050 }; // sub 14.400, costo 6.300, gan 8.100
  const brownie2 = { productId: 'cat_brownie', nombre: 'Caja de 6 brownies', cantidad: 2, precioUnitario: 8500, costoUnitario: 3400 }; // sub 17.000, costo 6.800, gan 10.200

  const testOrders = [
    // Mes anterior (2026-11): 1 pedido entregado
    engine.buildOrderSnapshot({
      id: 'ord_nov_1',
      cliente: 'Ana Noviembre',
      fechaEntrega: '2026-11-15',
      tipoEntrega: 'Retiro',
      costoDespachoCLP: 0,
      abonoCLP: 26000,
      entregado: true,
      items: [torta], // sub 26.000, costo 11.500, gan 14.500, margen 55.8%
    }),
    // Día anterior (2026-12-21): 1 pedido entregado con despacho $3.000
    engine.buildOrderSnapshot({
      id: 'ord_dec_21',
      cliente: 'Luis Ayer',
      fechaEntrega: '2026-12-21',
      tipoEntrega: 'Despacho',
      direccion: 'Av. Italia 1450 depto 302',
      costoDespachoCLP: 3000,
      abonoCLP: 20000,
      entregado: true,
      items: [brownie2], // sub 17.000, desp 3.000 -> total 20.000 | costo 6.800 | gan 10.200 (NO incluye despacho)
    }),
    // Día seleccionado (2026-12-22): 2 pedidos (1 entregado + 1 pendiente con abono parcial)
    engine.buildOrderSnapshot({
      id: 'ord_dec_22_a',
      cliente: 'Camila Hoy',
      fechaEntrega: '2026-12-22',
      tipoEntrega: 'Despacho',
      direccion: 'Av. Irarrázaval 2450',
      costoDespachoCLP: 4000,
      abonoCLP: 15000, // Abonado parcial
      entregado: true,
      items: [torta], // sub 26.000, desp 4.000 -> total 30.000 | costo 11.500 | gan 14.500
    }),
    engine.buildOrderSnapshot({
      id: 'ord_dec_22_b',
      cliente: 'Matías Hoy',
      fechaEntrega: '2026-12-22',
      tipoEntrega: 'Retiro',
      costoDespachoCLP: 0,
      abonoCLP: 0, // Sin pago
      entregado: false,
      items: [empanada6], // sub 14.400, costo 6.300 | gan 8.100
    }),
  ];

  // Reporte: Todos los pedidos
  const reportAll = engine.computeStatisticsReport(testOrders, {
    monthIso: '2026-12',
    dayIso: '2026-12-22',
    onlyDelivered: false,
  });

  assert.equal(reportAll.hasEnoughForMonthComparison, true);
  assert.equal(reportAll.dailySeries.length, 31); // Diciembre tiene 31 días
  assert.equal(reportAll.monthlySeries.length, 6); // Últimos 6 meses
  assert.equal(reportAll.monthlySeries[5].monthIso, '2026-12');
  assert.equal(reportAll.monthlySeries[4].monthIso, '2026-11');

  // Día 2026-12-22 vs 2026-12-21
  // Hoy: ventas = 30.000 + 14.400 = 44.400 | despacho = 4.000 | subProd = 40.400 | costo = 17.800 | gan = 22.600
  assert.equal(reportAll.dayComparison.current.pedidosCount, 2);
  assert.equal(reportAll.dayComparison.current.ventasTotalesCLP, 44400);
  assert.equal(reportAll.dayComparison.current.despachoCLP, 4000);
  assert.equal(reportAll.dayComparison.current.gananciaCLP, 22600);
  // Ayer: ventas = 20.000 | gan = 10.200 -> salesDelta = (44400-20000)/20000 = +122%
  assert.equal(reportAll.dayComparison.prev.ventasTotalesCLP, 20000);
  assert.equal(reportAll.dayComparison.salesDelta.pct, 122);
  assert.equal(reportAll.dayComparison.ordersDelta.pct, 100);

  // Mes 2026-12 vs 2026-11
  // Dic: 3 pedidos | ventasTotales = 20.000 + 30.000 + 14.400 = 64.400 | subProd = 57.400 | desp = 7.000 | costo = 24.600 | gan = 32.800
  // Ticket promedio = round(64400 / 3) = 21.467
  // Margen % real (sin despacho) = round((32800 / 57400) * 1000) / 10 = 57.1%
  assert.equal(reportAll.monthComparison.current.pedidosCount, 3);
  assert.equal(reportAll.monthComparison.current.ventasTotalesCLP, 64400);
  assert.equal(reportAll.monthComparison.current.despachoCLP, 7000);
  assert.equal(reportAll.monthComparison.current.gananciaCLP, 32800);
  assert.equal(reportAll.monthComparison.current.ticketPromedioCLP, 21467);
  assert.equal(reportAll.monthComparison.current.margenPct, 57.1);
  // Nov: ventas = 26.000, gan = 14.500, ticket = 26.000
  assert.equal(reportAll.monthComparison.prev.ventasTotalesCLP, 26000);
  assert.equal(reportAll.monthComparison.ticketDelta.direction, 'down');

  // Top productos del mes:
  // Por unidades: Empanada de pino (6 uds) #1, Caja de 6 brownies (2 uds) #2, Torta (1 ud) #3
  assert.equal(reportAll.topProductsByUnits[0].nombre, 'Empanada de pino');
  assert.equal(reportAll.topProductsByUnits[0].unidades, 6);
  // Por ganancia: Torta tres leches ($14.500) #1, Caja de 6 brownies ($10.200) #2, Empanada ($8.100) #3
  assert.equal(reportAll.topProductsByProfit[0].nombre, 'Torta tres leches');
  assert.equal(reportAll.topProductsByProfit[0].gananciaCLP, 14500);

  // Desgloses del mes
  assert.equal(reportAll.deliveryBreakdown.despachoCount, 2);
  assert.equal(reportAll.deliveryBreakdown.retiroCount, 1);
  assert.equal(reportAll.paymentBreakdown.pagadoCount, 1);
  assert.equal(reportAll.paymentBreakdown.abonadoCount, 1);
  assert.equal(reportAll.paymentBreakdown.sinPagoCount, 1);

  // Historial diario solo incluye los 2 días con pedidos (22 y 21)
  assert.equal(reportAll.dailyTableRows.length, 2);
  assert.equal(reportAll.dailyTableRows[0].dateIso, '2026-12-22');

  // Filtro "Solo entregados" excluye ord_dec_22_b (entregado: false)
  const reportDelivered = engine.computeStatisticsReport(testOrders, {
    monthIso: '2026-12',
    dayIso: '2026-12-22',
    onlyDelivered: true,
  });
  assert.equal(reportDelivered.dayComparison.current.pedidosCount, 1);
  assert.equal(reportDelivered.dayComparison.current.ventasTotalesCLP, 30000);
  assert.equal(reportDelivered.monthComparison.current.pedidosCount, 2);
  assert.equal(reportDelivered.monthComparison.current.ventasTotalesCLP, 50000);
  assert.equal(reportDelivered.monthComparison.current.ticketPromedioCLP, 25000);
});

test('Estadísticas — generador de historial de ejemplo (60 días) cubre varios meses y produce reporte libre de NaN', () => {
  const engine = loadFrontendEngine();
  const sample = engine.generateSample60DayOrders(engine.EXAMPLE_CATALOG, '2026-12-22');
  assert.ok(sample.length >= 40, `Debe generar historial rico de 60 días (obtenido: ${sample.length})`);

  const report = engine.computeStatisticsReport(sample, {
    monthIso: '2026-12',
    dayIso: '2026-12-22',
    onlyDelivered: false,
  });

  assert.equal(report.hasEnoughForMonthComparison, true);
  assert.ok(report.monthsWithData >= 2, 'Debe abarcar al menos 2 meses distintos');
  assert.ok(report.topProductsByUnits.length > 0);
  assert.ok(report.topProductsByProfit.length > 0);
  assert.equal(report.weekdaySeries.length, 7);
  assert.ok(report.weekdaySeries.some((w) => w.isBest), 'Debe destacar el mejor día de la semana');

  // Confirmar que ningún valor serializado contiene NaN ni Infinity
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /NaN|Infinity/);
});

/* ============================================================================
   6. HILOS COMPLETOS DE WHATSAPP, ACTUALIZACIÓN CON DIFF Y ACELERADORES 1-CLIC
============================================================================ */
test('Hilo chileno real — vendedor sin stock ("no queda X, solo Y"), "súmale una más", cancelación, timestamp cruzando medianoche y abonoReportadoCLP sin confundir con precio', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));

  const thread = [
    `[22/12, 23:38] Valentina Muñoz: Hola!! consulta, todavía toman pedidos pa' mañana??`,
    `[22/12, 23:39] Yo: Hola Vale! Sí alcanzamos, qué buscabas?`,
    `[22/12, 23:40] Valentina Muñoz: Quería 1 torta tres leches, 2 cajitas brownie y 6 empanadas de pino`,
    `[22/12, 23:41] Yo: Pucha, no me queda torta tres leches, solo kuchen de frambuesa por mañana`,
    `[22/12, 23:42] Valentina Muñoz: Ya esa entonces! Y mejor súmale una más de brownie`,
    `[22/12, 23:43] Valentina Muñoz: Al final saca las empanadas porque mi hermana ya compró jajaja`,
    `[22/12, 23:45] Valentina Muñoz: Despacho a Av. Irarrázaval 2450 depto 804, Ñuñoa. Tocar timbre 804, sin nueces!`,
    `[22/12, 23:46] Valentina Muñoz: Mi celu es +56 9 8765 4321`,
    `[22/12, 23:48] Valentina Muñoz: Ya te transferí 15 lucas de abono, después te confirmo la hora!`,
  ].join('\n');

  assert.equal(engine.detectInputIsThread(thread), true);

  // Aunque hoy ya sea 2026-12-23, el mensaje fue escrito el 22/12 a las 23:40 diciendo "pa' mañana" -> fecha FIJA 2026-12-23!
  const result = engine.parseTextWithSynthesisLocal(thread, cat, '2026-12-23');
  assert.ok(result.sintesisHilo);
  assert.ok(result.sintesisHilo.correccionesAplicadas.length >= 2, 'Debe registrar correcciones aplicadas en sintesisHilo');
  assert.equal(result.pedidos.length, 1);

  const raw = result.pedidos[0];
  assert.equal(raw.cliente, 'Valentina Muñoz');
  assert.equal(raw.telefono, '+56 9 8765 4321');
  assert.equal(raw.fechaEntrega, '2026-12-23'); // 22/12 + 1 día, NO 24/12
  assert.equal(raw.horaEntrega, '');
  assert.equal(raw.tipoEntrega, 'Despacho');
  assert.match(raw.direccion, /Av\. Irarrázaval 2450 depto 804, Ñuñoa/i);
  assert.equal(raw.abonoReportadoCLP, 15000);
  assert.equal(raw.pagoReportado, true);
  assert.ok(raw.faltantes.includes('hora'), 'Debe marcar hora como dato faltante');

  const draft = engine.hydrateDraftFromCatalog(raw, cat);
  const saved = engine.buildOrderSnapshot(draft);

  // Productos finales esperados:
  // - 1× Kuchen de frambuesa ($15.500 / costo $6.800) — reemplazó torta tres leches agotada
  // - 3× Caja de 6 brownies ($8.500 c/u = $25.500 / costo $3.400 c/u = $10.200) — 2 + "súmale una más"
  // - Empanadas de pino -> eliminadas ("al final saca las empanadas")
  assert.equal(saved.items.length, 2);
  const kuchen = saved.items.find((it) => it.productId === 'cat_kuchen_frambuesa');
  const brownies = saved.items.find((it) => it.productId === 'cat_brownies_6');
  const empanadas = saved.items.find((it) => it.productId === 'cat_empanada_pino');
  const torta = saved.items.find((it) => it.productId === 'cat_torta_tres_leches');

  assert.ok(kuchen && kuchen.cantidad === 1, 'Debe tener 1× Kuchen de frambuesa');
  assert.ok(brownies && brownies.cantidad === 3, 'Debe tener 3× Caja de 6 brownies (2 + 1)');
  assert.equal(empanadas, undefined, 'Debe haber descartado las empanadas');
  assert.equal(torta, undefined, 'Debe haber reemplazado la torta tres leches agotada');

  // Cálculo 100% determinista desde el catálogo — jamás usa las "15 lucas" como precio ni auto-confirma pagado
  assert.equal(saved.totalCLP, 15500 + 3 * 8500); // 41.000
  assert.equal(saved.costoTotalCLP, 6800 + 3 * 3400); // 17.000
  assert.equal(saved.gananciaCLP, 24000);
  assert.equal(saved.abonoReportadoCLP, 15000);
  assert.equal(saved.pagoReportado, true);
  assert.equal(saved.pagado, false);
  assert.equal(saved.abonoCLP, 0);
});

test('api/parse-text.js — soporta múltiples entregas del mismo cliente, modo existingOrder y valida response_schema sin enums vacíos', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';

  // Caso A: Mismo cliente pide 2 entregas en fechas/direcciones distintas
  const mockMulti = mockGeminiSuccess({
    transcripcion: '',
    sintesisHilo: {
      resumen: 'Camila pidió dos entregas separadas: una para el 23/12 en Ñuñoa y otra para el 25/12 en Providencia.',
      correccionesAplicadas: ['Separó 2 entregas por fechas y direcciones distintas'],
      ruidoDescartado: ['saludos iniciales'],
    },
    pedidos: [
      {
        cliente: 'Camila Rojas',
        telefono: '+56 9 8765 4321',
        fechaEntrega: '2026-12-23',
        horaEntrega: '18:00',
        tipoEntrega: 'Despacho',
        direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
        notas: '',
        metodoPago: 'Transferencia',
        abonoReportadoCLP: 15000,
        pagoReportado: true,
        faltantes: [],
        items: [{ productId: 'cat_brownies_6', nombreDetectado: 'cajitas brownie', cantidad: 2 }],
      },
      {
        cliente: 'Camila Rojas',
        telefono: '+56 9 8765 4321',
        fechaEntrega: '2026-12-25',
        horaEntrega: '12:30',
        tipoEntrega: 'Despacho',
        direccion: 'Av. Italia 1450 depto 302, Providencia',
        notas: 'Feliz Navidad',
        metodoPago: null,
        abonoReportadoCLP: null,
        pagoReportado: false,
        faltantes: ['abono'],
        items: [{ productId: 'cat_torta_tres_leches', nombreDetectado: 'torta tres leches', cantidad: 1 }],
      },
    ],
  });

  try {
    const resMulti = createMockRes();
    await parseTextHandler(
      {
        method: 'POST',
        body: {
          text: 'Hola soy Camila, necesito 2 cajitas brownie pa mañana 18:00 en Av. Irarrázaval 2450 depto 804 (te transferí 15 lucas) y además 1 torta tres leches pal 25/12 a las 12:30 en Av. Italia 1450 depto 302, Providencia',
          catalog: SAMPLE_CATALOG.map(({ id, nombre, alias }) => ({ id, nombre, alias })),
          todayDate: '2026-12-22',
        },
      },
      resMulti
    );

    assert.equal(resMulti.statusCode, 200);
    assert.equal(resMulti.body.pedidos.length, 2);
    assert.equal(resMulti.body.pedidos[0].fechaEntrega, '2026-12-23');
    assert.equal(resMulti.body.pedidos[1].fechaEntrega, '2026-12-25');
    assert.equal(resMulti.body.pedidos[0].abonoReportadoCLP, 15000);
    assert.equal(resMulti.body.pedidos[1].abonoReportadoCLP, null);
    assertNoEmptyEnumValues(mockMulti.calls[0].body.generationConfig.responseSchema);
  } finally {
    mockMulti.restore();
  }

  // Caso B: Actualización parcial con existingOrder
  const mockUpdate = mockGeminiSuccess({
    transcripcion: '',
    sintesisHilo: {
      resumen: 'Se agregó dirección de despacho y 2 cajitas de brownie adicionales.',
      correccionesAplicadas: ['Dirección actualizada a Av. Italia 1450 depto 302', 'Agregó 2 cajitas brownie'],
      ruidoDescartado: [],
    },
    pedidos: [
      {
        cliente: 'Matías Contreras',
        telefono: '+56 9 1111 2222',
        fechaEntrega: '2026-12-23',
        horaEntrega: '19:00',
        tipoEntrega: 'Despacho',
        direccion: 'Av. Italia 1450 depto 302, Providencia',
        notas: '',
        metodoPago: 'Transferencia',
        abonoReportadoCLP: 15000,
        pagoReportado: true,
        faltantes: [],
        items: [
          { productId: 'cat_torta_tres_leches', nombreDetectado: 'Torta tres leches (15 pers)', cantidad: 1 },
          { productId: 'cat_brownies_6', nombreDetectado: 'Caja de 6 brownies', cantidad: 2 },
        ],
      },
    ],
  });

  try {
    const resUpd = createMockRes();
    await parseTextHandler(
      {
        method: 'POST',
        body: {
          text: 'Oye al final mándalo a Av. Italia 1450 depto 302, Providencia, agrega 2 cajitas brownie y ya te transferí 15 lucas',
          catalog: SAMPLE_CATALOG.map(({ id, nombre, alias }) => ({ id, nombre, alias })),
          todayDate: '2026-12-22',
          existingOrder: {
            cliente: 'Matías Contreras',
            telefono: '+56 9 1111 2222',
            fechaEntrega: '2026-12-23',
            horaEntrega: '19:00',
            tipoEntrega: 'Retiro',
            direccion: '',
            notas: '',
            metodoPago: 'Transferencia',
            items: [{ productId: 'cat_torta_tres_leches', nombre: 'Torta tres leches (15 pers)', cantidad: 1 }],
          },
        },
      },
      resUpd
    );

    assert.equal(resUpd.statusCode, 200);
    assert.equal(resUpd.body.pedidos.length, 1);
    assert.equal(resUpd.body.pedidos[0].direccion, 'Av. Italia 1450 depto 302, Providencia');
    assert.equal(resUpd.body.pedidos[0].abonoReportadoCLP, 15000);
    assert.equal(resUpd.body.pedidos[0].items.length, 2);
    const sysPrompt = mockUpdate.calls[0].body.system_instruction.parts[0].text;
    assert.match(sysPrompt, /MODO ACTUALIZACIÓN DE PEDIDO EXISTENTE/i);
    assert.match(sysPrompt, /Matías Contreras/);
    assertNoEmptyEnumValues(mockUpdate.calls[0].body.generationConfig.responseSchema);
  } finally {
    mockUpdate.restore();
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('Actualizar pedido existente (local + diff Antes -> Después) — conserva lo sin cambio, recalcula total/ganancia desde catálogo y no auto-confirma abono', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));

  const existing = engine.buildOrderSnapshot({
    id: 'ord_upd_1',
    cliente: 'Sofía Méndez',
    telefono: '+56 9 7788 1122',
    fechaEntrega: '2026-12-23',
    horaEntrega: '18:00',
    tipoEntrega: 'Despacho',
    direccion: '',
    notas: '',
    metodoPago: 'Transferencia',
    costoDespachoCLP: 0,
    abonoCLP: 0,
    items: [
      {
        productId: 'cat_torta_tres_leches',
        nombre: 'Torta tres leches (15 pers)',
        cantidad: 1,
        precioUnitario: 26000,
        costoUnitario: 11500,
      },
    ],
  });

  const updRes = engine.applyLocalOrderUpdate(
    existing,
    'Despacho a Av. Italia 1450 depto 302, Providencia. Agrega 2 cajitas brownie y ya te transferí 15 lucas!',
    cat,
    '2026-12-22'
  );
  const after = updRes.updatedOrder;

  // Conserva cliente, teléfono, fecha y hora intactos
  assert.equal(after.cliente, 'Sofía Méndez');
  assert.equal(after.telefono, '+56 9 7788 1122');
  assert.equal(after.fechaEntrega, '2026-12-23');
  assert.equal(after.horaEntrega, '18:00');
  assert.match(after.direccion, /Av\. Italia 1450 depto 302, Providencia/i);

  // Recalcula total y ganancia 100% determinista desde el catálogo (26.000 + 2×8.500 = 43.000)
  assert.equal(after.items.length, 2);
  assert.equal(after.totalCLP, 43000);
  assert.equal(after.costoTotalCLP, 18300);
  assert.equal(after.gananciaCLP, 24700);
  assert.equal(after.abonoReportadoCLP, 15000);
  assert.equal(after.pagoReportado, true);
  assert.equal(after.pagado, false); // Nunca auto-confirmado

  // Diff Antes -> Después contiene SOLO los campos que cambiaron
  const diff = engine.computeOrderUpdateDiff(existing, after);
  const changedFields = diff.map((d) => d.field);
  assert.ok(changedFields.includes('direccion'));
  assert.ok(changedFields.includes('items'));
  assert.ok(changedFields.includes('totalCLP'));
  assert.ok(changedFields.includes('gananciaCLP'));
  assert.ok(changedFields.includes('pagoReportado'));
  assert.equal(changedFields.includes('cliente'), false);
  assert.equal(changedFields.includes('telefono'), false);
  assert.equal(changedFields.includes('horaEntrega'), false);

  const totalRow = diff.find((d) => d.field === 'totalCLP');
  assert.equal(totalRow.before, '$26.000');
  assert.equal(totalRow.after, '$43.000');
});

test('Aceleradores 1-clic WhatsApp — pide SOLO datos faltantes, normaliza teléfono (56) y plantilla jamás expone costos ni ganancias', () => {
  const engine = loadFrontendEngine();
  const cat = engine.EXAMPLE_CATALOG.map((p) => ({ ...p }));

  const incompleteOrder = engine.buildOrderSnapshot({
    cliente: 'Valentina Muñoz',
    telefono: '9 8765 4321',
    fechaEntrega: '2026-12-23',
    horaEntrega: '',
    tipoEntrega: 'Despacho',
    direccion: '',
    metodoPago: 'Transferencia',
    items: [
      {
        productId: 'cat_kuchen_frambuesa',
        nombre: 'Kuchen de frambuesa',
        cantidad: 1,
        precioUnitario: 15500,
        costoUnitario: 6800,
      },
    ],
  });

  const missing = engine.computeOrderMissingFields(incompleteOrder, true);
  assert.ok(missing.includes('direccion'));
  assert.ok(missing.includes('hora'));
  assert.equal(missing.includes('telefono'), false);

  const askMsg = engine.buildMissingInfoWhatsAppMessage(incompleteOrder);
  assert.match(askMsg, /Valentina Muñoz/);
  assert.match(askMsg, /dirección exacta/i);
  assert.match(askMsg, /hora aproximada/i);
  assert.doesNotMatch(askMsg, /número de contacto/i); // Ya tiene teléfono
  assert.doesNotMatch(askMsg, /costo|ganancia|margen|6\.800|8\.700/i);

  const askUrl = engine.buildMissingInfoWhatsAppUrl(incompleteOrder);
  assert.ok(askUrl.startsWith('https://wa.me/56987654321?text='));

  const template = engine.buildOrderTemplateText(cat);
  assert.match(template, /Nombre/i);
  assert.match(template, /Producto y cantidad/i);
  assert.match(template, /Fecha y hora/i);
  assert.match(template, /Retiro.*Despacho/i);
  assert.doesNotMatch(template, /costo|ganancia|margen|11\.500|6\.800/i);
});





