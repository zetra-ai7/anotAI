/**
 * anotAI — Vercel Serverless Function
 * POST /api/parse-text
 *
 * Recibe { text, catalog, todayDate } (texto pegado o dictado por voz en español chileno),
 * valida texto no vacío y límite máximo de 4.000 caracteres, llama a Gemini API usando
 * process.env.GEMINI_API_KEY (nunca expuesta en el frontend) y devuelve pedidos con
 * ítems cruzados contra el catálogo (sin extraer precios ni totales del texto).
 */

const { resolveReferenceDate, callGeminiExtraction } = require('./_gemini');

const MAX_TEXT_CHARS = 4000;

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
      error: 'Método no permitido. Usa POST para enviar el texto.',
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return res.status(503).json({
      code: 'MISSING_API_KEY',
      error:
        'Falta configurar la variable de entorno GEMINI_API_KEY en Vercel para usar la extracción con IA.',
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
      error: 'No se recibió texto para analizar.',
    });
  }

  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    return res.status(400).json({
      code: 'EMPTY_TEXT',
      error: 'El texto está vacío. Pega o dicta un pedido antes de ordenar.',
    });
  }

  if (text.length > MAX_TEXT_CHARS) {
    return res.status(413).json({
      code: 'TEXT_TOO_LONG',
      error:
        'El texto supera el límite máximo de 4.000 caracteres. Divídelo en tandas más cortas e intenta nuevamente.',
    });
  }

  const referenceDate = resolveReferenceDate(body.todayDate || body.currentDate || body.fechaHoy);
  const catalog = Array.isArray(body.catalog) ? body.catalog : [];
  const existingOrder = body.existingOrder && typeof body.existingOrder === 'object' ? body.existingOrder : null;

  const userInstruction = existingOrder
    ? `Aplica el siguiente mensaje/hilo nuevo de WhatsApp para actualizar el pedido existente (conservando lo que no cambia, sin extraer precios ni costos), sintetiza primero qué cambió en "sintesisHilo" y devuelve el pedido actualizado en "pedidos":\n\n"""\n${text}\n"""`
    : `Analiza el siguiente mensaje o hilo completo de conversación de WhatsApp/Instagram/dictado. Primero sintetiza lo realmente acordado, las correcciones aplicadas y el ruido descartado en "sintesisHilo", y luego anota los pedidos definitivos cruzándolos con el catálogo en "pedidos" (sin extraer precios ni costos):\n\n"""\n${text}\n"""`;

  const result = await callGeminiExtraction({
    apiKey,
    referenceDate,
    catalog,
    sourceType: 'text',
    existingOrder,
    parts: [
      {
        text: userInstruction,
      },
    ],
  });

  return res.status(result.status).json(result.body);
}

module.exports = handler;
module.exports.MAX_TEXT_CHARS = MAX_TEXT_CHARS;
