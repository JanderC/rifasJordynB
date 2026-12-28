// ============================================================
//  assistant/caller.js — Cómo llega el asistente a los datos
//  Las herramientas NO tocan la base de datos: llaman a la propia API
//  (127.0.0.1) con la sesión del usuario, así aplican los mismos permisos
//  que en el panel. Leer = solo GET. Escribir = solo al confirmar un
//  borrador, y solo en las rutas de RUTAS_ESCRITURA.
// ============================================================
const CLAVES_SENSIBLES = /password|hash|token|secret|apikey|api_key|seed|pin\b|authorization|session|qr/i;
const MAX_CARACTERES = 24000;

// Quita claves sensibles a cualquier profundidad y los archivos incrustados (base64)
function redact(valor) {
  if (Array.isArray(valor)) return valor.map(redact);
  if (valor instanceof Date) return valor.toISOString();
  if (valor && typeof valor === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(valor)) {
      if (!CLAVES_SENSIBLES.test(k)) out[k] = redact(v);
    }
    return out;
  }
  if (typeof valor === 'string' && /^data:[^,]{0,100};base64,/i.test(valor)) return '[archivo]';
  return valor;
}

// Resultado para el modelo: JSON sin datos sensibles y de tamaño limitado.
// Si no cabe se quitan filas del final de `items` (sigue siendo JSON válido).
function toResult(datos) {
  const limpio = redact(datos);
  const texto = JSON.stringify(limpio) ?? 'null';
  if (texto.length <= MAX_CARACTERES) return texto;
  if (limpio && Array.isArray(limpio.items)) {
    const items = [...limpio.items];
    while (items.length) {
      items.length = Math.floor(items.length * 0.8);
      const t = JSON.stringify({ ...limpio, items, recortado: true, aviso: 'Resultado recortado por tamaño: pide menos filas o filtra más.' });
      if (t.length <= MAX_CARACTERES) return t;
    }
  }
  return JSON.stringify({ recortado: true, aviso: 'Resultado recortado por tamaño: filtra más.', texto: texto.slice(0, MAX_CARACTERES / 2) }).slice(0, MAX_CARACTERES);
}

// Lo único que un borrador confirmado puede ejecutar
const ID = '[0-9a-f-]{36}';
const RUTAS_ESCRITURA = [
  ['POST', /^\/api\/numeros\/vender$/],
  ['POST', /^\/api\/publico\/reservar$/],
  ['POST', new RegExp(`^/api/baileys/reservas/${ID}/confirmar$`)],
  ['PUT', /^\/api\/publico\/admin\/reservas-bulk$/],
  ['PUT', /^\/api\/publico\/admin\/abonos\/\d+$/],
  ['POST', /^\/api\/publico\/admin\/abonos$/],
  ['DELETE', /^\/api\/publico\/admin\/apartados$/],
  ['POST', /^\/api\/caja\/abonos$/],
];

class ErrorApi extends Error {
  constructor(mensaje, status = null) { super(mensaje); this.name = 'ErrorApi'; this.status = status; }
}

function crearCaller({ auth, soloLectura = true, draftId = null, fetchImpl = fetch, puerto = process.env.PORT || 5000 }) {
  const base = `http://127.0.0.1:${puerto}`;
  return async function llamar(metodo, ruta, body) {
    const m = String(metodo).toUpperCase();
    if (soloLectura && m !== 'GET') throw new ErrorApi(`Las herramientas solo pueden leer (se intentó ${m}).`);

    // La ruta se resuelve antes de revisarla: "/api/x/../assistant" también queda bloqueada
    const url = new URL(ruta, base);
    let camino;
    try { camino = decodeURIComponent(url.pathname); } catch { throw new ErrorApi('Ruta inválida.'); }
    if (url.origin !== base || !camino.startsWith('/api/') || /\/{2,}|\.\.|\\/.test(camino)) throw new ErrorApi('Ruta no permitida.');
    if (/^\/api\/assistant(\/|$)/i.test(camino)) throw new ErrorApi('El asistente no puede llamarse a sí mismo.');
    if (m !== 'GET' && !RUTAS_ESCRITURA.some(([x, re]) => x === m && re.test(camino))) throw new ErrorApi('Esa acción no está permitida para el asistente.');

    const headers = { Authorization: auth };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (draftId != null) headers['x-assistant-draft'] = String(draftId);
    let r;
    try {
      r = await fetchImpl(url.href, {
        method: m, headers, redirect: 'error',
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(m === 'GET' ? 25000 : 60000),
      });
    } catch (e) {
      throw new ErrorApi(m === 'GET' ? 'El sistema tardó demasiado en responder.'
        : 'No hubo respuesta del sistema: revisa en el panel si quedó hecho antes de repetirlo.');
    }
    const datos = await r.json().catch(() => null);
    if (!r.ok) throw new ErrorApi(datos?.message || datos?.error || `El sistema respondió ${r.status}.`, r.status);
    return datos;
  };
}

module.exports = { redact, toResult, crearCaller, ErrorApi, MAX_CARACTERES, RUTAS_ESCRITURA };
