/**
 * anotAI — Vercel Serverless Function
 * POST /api/parse-audio
 *
 * Recibe un audio de WhatsApp en base64 + { mimeType, catalog, todayDate },
 * valida formato (.ogg, .opus, .m4a, .mp3, .wav) y tamaño (máx. 4 MB),
 * llama a Gemini API usando process.env.GEMINI_API_KEY (nunca expuesta en el frontend)
 * y devuelve pedidos con ítems cruzados contra el catálogo (sin extraer precios ni totales).
 */

const { resolveReferenceDate, callGeminiExtraction } = require('./_gemini');

const MAX_AUDIO_BYTES = 4 * 1024 * 1024; // 4 MB decodificados (~15 min de nota de voz de WhatsApp)

const MIME_MAP = {
  'audio/ogg': 'audio/ogg',
  'application/ogg': 'audio/ogg',
  'audio/opus': 'audio/ogg',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/webm': 'audio/webm',
};

const EXT_TO_MIME = {
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

function normalizeMimeType(rawMime, fileName) {
  if (typeof rawMime === 'string' && rawMime.trim()) {
    const baseMime = rawMime.split(';')[0].trim().toLowerCase();
    if (MIME_MAP[baseMime]) {
      return MIME_MAP[baseMime];
    }
  }
  if (typeof fileName === 'string' && fileName.includes('.')) {
    const ext = fileName.slice(fileName.lastIndexOf('.')).trim().toLowerCase();
    if (EXT_TO_MIME[ext]) {
      return EXT_TO_MIME[ext];
    }
  }
  return null;
}

async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      code: 'METHOD_NOT_ALLOWED',
      error: 'Método no permitido. Usa POST para enviar el audio.',
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return res.status(503).json({
      code: 'MISSING_API_KEY',
      error:
        'Falta configurar la variable de entorno GEMINI_API_KEY en Vercel para transcribir notas de voz.',
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (_) {
      return res.status(400).json({
        code: 'INVALID_JSON',
        error: 'El cuerpo de la solicitud no es un JSON válido.',
      });
    }
  }

  if (!body || typeof body !== 'object') {
    return res.status(400).json({
      code: 'EMPTY_BODY',
      error: 'No se recibieron datos de audio.',
    });
  }

  const { audioBase64, mimeType, fileName, todayDate, catalog, existingOrder } = body;

  if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
    return res.status(400).json({
      code: 'MISSING_AUDIO',
      error: 'Falta el contenido del audio en formato base64.',
    });
  }

  const cleanBase64 = audioBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleanBase64)) {
    return res.status(400).json({
      code: 'INVALID_BASE64',
      error: 'El archivo de audio no pudo codificarse correctamente.',
    });
  }

  const estimatedBytes = Math.floor((cleanBase64.length * 3) / 4);
  if (estimatedBytes < 64) {
    return res.status(400).json({
      code: 'AUDIO_TOO_SMALL',
      error: 'El archivo de audio está vacío o dañado.',
    });
  }
  if (estimatedBytes > MAX_AUDIO_BYTES) {
    return res.status(413).json({
      code: 'AUDIO_TOO_LARGE',
      error:
        'El audio supera el límite de 4 MB. Envía una nota de voz más corta o divídela en partes.',
    });
  }

  const normalizedMime = normalizeMimeType(mimeType, fileName);
  if (!normalizedMime) {
    return res.status(415).json({
      code: 'UNSUPPORTED_MIME',
      error:
        'Formato de audio no compatible. Sube archivos .ogg, .opus, .m4a, .mp3 o .wav.',
    });
  }

  const referenceDate = resolveReferenceDate(todayDate || body.currentDate || body.fechaHoy);
  const cleanExisting = existingOrder && typeof existingOrder === 'object' ? existingOrder : null;

  const result = await callGeminiExtraction({
    apiKey,
    referenceDate,
    catalog: Array.isArray(catalog) ? catalog : [],
    sourceType: 'audio',
    existingOrder: cleanExisting,
    parts: [
      {
        inline_data: {
          mime_type: normalizedMime,
          data: cleanBase64,
        },
      },
      {
        text: cleanExisting
          ? 'Escucha esta nota de voz y actualiza el pedido existente (conservando lo que no cambia, sin extraer precios ni costos). Sintetiza los cambios en "sintesisHilo" y devuelve el pedido actualizado en "pedidos".'
          : 'Escucha esta nota de voz de WhatsApp. Primero sintetiza lo acordado, correcciones y ruido en "sintesisHilo", y luego anota los pedidos definitivos cruzándolos con el catálogo en "pedidos" (sin extraer precios ni costos).',
      },
    ],
  });

  return res.status(result.status).json(result.body);
}

module.exports = handler;
module.exports.MAX_AUDIO_BYTES = MAX_AUDIO_BYTES;
module.exports.config = {
  api: {
    bodyParser: {
      sizeLimit: '6mb',
    },
  },
};
