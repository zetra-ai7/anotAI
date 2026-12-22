'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const parseTextHandler = require('../api/parse-text.js');
const parseAudioHandler = require('../api/parse-audio.js');

const EXPECTED_API_ORDER_KEYS = [
  'cliente',
  'fechaEntrega',
  'horaEntrega',
  'tipoEntrega',
  'direccion',
  'metodoPago',
  'pagado',
  'items',
].sort();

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
    '\nmodule.exports = { EXAMPLE_CATALOG, parseTextToOrders, hydrateDraftFromCatalog, buildOrderSnapshot, computeOrderFinancials, computeUnitMetrics, matchCatalogProduct, buildWhatsAppSummary, getLocalIsoDate, parseBulkCatalogText, mergeCatalogProducts, formatCatalogAsText };';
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

test('api/parse-text.js — hace match contra catálogo, sanitiza IDs inventados y NUNCA devuelve precios ni totales', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';
  const mock = mockGeminiSuccess({
    transcripcion: '',
    pedidos: [
      {
        cliente: 'Camila Rojas',
        fechaEntrega: '2026-12-22',
        horaEntrega: '18:30',
        tipoEntrega: 'Despacho',
        direccion: 'Av. Irarrázaval 2450 depto 804, Ñuñoa',
        metodoPago: 'Transferencia',
        pagado: true,
        totalCLP: 999999, // incluso si el modelo intenta colar un precio, sanitizeOrder lo descarta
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
          text: 'Hola! Soy Camila Rojas (+56 9 8765 4321), quiero 1 torta tres leches, 2 cajitas brownie y 3 galletas sorpresa para mañana 18:30 en Av. Irarrázaval 2450 depto 804, Ñuñoa. Ya transferí 10 lucas!',
          catalog: SAMPLE_CATALOG.map(({ id, nombre, alias }) => ({ id, nombre, alias })),
          todayDate: '2026-12-21',
        },
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.engine, 'gemini');
    assert.equal(res.body.pedidos.length, 1);

    const p = res.body.pedidos[0];
    assert.deepEqual(Object.keys(p).sort(), EXPECTED_API_ORDER_KEYS);
    assert.equal('totalCLP' in p, false);
    assert.equal('costoTotalCLP' in p, false);
    assert.equal(p.cliente, 'Camila Rojas');
    assert.equal(p.direccion, 'Av. Irarrázaval 2450 depto 804, Ñuñoa');
    assert.equal(p.items.length, 3);
    assert.equal(p.items[0].productId, 'cat_torta_tres_leches');
    assert.equal(p.items[1].productId, 'cat_brownies_6');
    assert.equal(p.items[2].productId, null); // ID alucinado saneado a null

    // Verifica configuración de llamada a Gemini (gemini-3.5-flash-lite y esquema válido)
    const call = mock.calls[0];
    assert.match(call.url, /models\/gemini-3\.5-flash-lite:generateContent$/);
    assert.equal(call.init.headers['x-goog-api-key'], 'test-key-only');
    assert.equal(call.body.generationConfig.responseMimeType, 'application/json');
    assert.equal('temperature' in call.body.generationConfig, false);
    assert.equal('thinkingConfig' in call.body.generationConfig, false);
    const tipoSchema =
      call.body.generationConfig.responseSchema.properties.pedidos.items.properties.tipoEntrega;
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

test('api/parse-audio.js — normaliza .opus a audio/ogg, cruza catálogo y comparte esquema exacto con parse-text', async () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key-only';
  const mock = mockGeminiSuccess({
    transcripcion: 'Hola soy Diego, quiero dos cajitas brownie retiro hoy en efectivo',
    pedidos: [
      {
        cliente: 'Diego',
        fechaEntrega: '2026-12-21',
        horaEntrega: '',
        tipoEntrega: 'Retiro',
        direccion: '',
        metodoPago: 'Efectivo',
        pagado: null,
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
    assert.deepEqual(Object.keys(resAudio.body.pedidos[0]).sort(), EXPECTED_API_ORDER_KEYS);
    assert.equal(resAudio.body.pedidos[0].pagado, null);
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
test('Frontend determinista — Av. Irarrázaval 2450 depto 804 + teléfono + "10 lucas" ignora plata del mensaje y calcula TODO desde el Catálogo', () => {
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
  assert.equal(raw.pagado, true);
  assert.equal('totalCLP' in raw, false); // El parser NUNCA extrae precios

  // Hidrata precios y costos 100% desde el catálogo
  const draft = engine.hydrateDraftFromCatalog(raw, catalogCopy);
  const savedOrder = engine.buildOrderSnapshot(draft);

  // 1x Torta tres leches ($26.000 / costo $11.500) + 2x Caja 6 brownies ($8.500 / costo $3.400)
  // Venta: 26000 + 17000 = 43000 | Costo: 11500 + 6800 = 18300 | Ganancia: 24700
  assert.equal(savedOrder.totalCLP, 43000);
  assert.equal(savedOrder.costoTotalCLP, 18300);
  assert.equal(savedOrder.gananciaCLP, 24700);
  assert.equal(savedOrder.margenPct, 57.4);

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
  assert.equal(o1.pagado, true);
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


