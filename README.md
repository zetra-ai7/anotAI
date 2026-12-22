# anotAI

Aplicación web en español para pequeños negocios en Chile (pastelerías, comida casera, florerías, sushi, tiendas de Instagram) que ordena pedidos recibidos por texto, dictado o nota de voz en WhatsApp y calcula automáticamente **ventas, costos, ganancias y márgenes en CLP** cruzándolos contra tu Catálogo.

## Regla central de anotAI

El precio y el costo **nunca se extraen ni inventan** a partir de los mensajes o audios de WhatsApp. Todo monto en CLP se calcula de forma **100% determinista en JavaScript** usando el Catálogo del vendedor, congelando un snapshot histórico (`precioUnitario` y `costoUnitario`) en cada pedido guardado para que editar tu catálogo en el futuro no altere pedidos antiguos.

## Estructura del proyecto

```text
.
├── index.html            # Frontend completo de anotAI (Pedidos + Catálogo, sin build)
├── api/
│   ├── _gemini.js        # Módulo compartido de Gemini (match contra catálogo, sin precios)
│   ├── parse-text.js     # POST /api/parse-text (texto y dictado, máx. 4.000 caracteres)
│   └── parse-audio.js    # POST /api/parse-audio (notas de voz WhatsApp, máx. 4 MB)
└── tests/
    └── anotai.test.js    # Pruebas automatizadas en Node (sin dependencias externas)
```

## Persistencia local

- Pedidos: `localStorage` bajo `anotai_orders_v1`
- Catálogo: `localStorage` bajo `anotai_catalog_v1`

## Cómo desplegar en Vercel

1. Sube el proyecto a un repositorio en GitHub (o despliega con `vercel`).
2. En tu proyecto de Vercel, ve a **Settings → Environment Variables**.
3. Agrega:
   - **Name:** `GEMINI_API_KEY`
   - **Value:** tu API key de Google AI Studio (`https://aistudio.google.com/apikey`)
4. (Opcional) Puedes definir `GEMINI_MODEL` (por defecto `gemini-3.5-flash-lite`).
5. Haz **Redeploy**.

> Si abres `index.html` localmente o aún no configuras `GEMINI_API_KEY`, el sistema hace fallback automático al extractor local `parseTextToOrders` (que también cruza los ítems con tu Catálogo por nombre/alias) mostrando un aviso discreto.

## Ejecutar pruebas automatizadas

```bash
node --test tests/anotai.test.js
```
