// ============================================================
//  bot.js — Vendedor conversacional de WhatsApp
//
//  Ciclo de compra:
//   1. El cliente escribe → la IA conversa y consulta disponibilidad REAL
//      con herramientas (nunca inventa).
//   2. Con rifa + números + nombre (+ cédula) → preparar_compra: calcula el
//      total con ofertas y le da los datos de pago.
//   3. El cliente manda la foto del comprobante → se sube a Cloudinary, se
//      lee con visión (monto/referencia) y se crea la reserva pendiente.
//   4. El admin aprueba en Reservas → sale el ticket por WhatsApp, se registra
//      la venta (origen whatsapp, cuadra en Caja) y el ciclo vuelve a empezar.
//
//  El bot se calla si: está apagado, el chat lo tomó un humano, está fuera
//  de horario, el mensaje es viejo (backlog al reconectar) o detecta un bucle.
// ============================================================
const pool = require('../config/db');
const bus  = require('../services/waBus');
const chats = require('../services/waChats');
const reservas = require('../services/reservas');
const { obtenerConfig } = require('./botConfig');
const ia = require('./ia');
const metodosPago = require('../services/metodosPago');
const dueno = require('./dueno');
const envios = require('./envios');
const resultados = require('../services/resultados');
const herramientasDueno = require('./herramientasDueno');
const ganadores = require('../services/ganadores');
const publicaciones = require('../services/publicacionesResultado');
const videos = require('../services/videos');
const grupo = require('./grupo');
const opciones = require('../services/rifaOpciones');
const recordatorios = require('./recordatorios');
const abonos = require('../services/abonos');

let transporte = null;   // lo inyecta whatsappService: { enviarTexto, enviarImagen, escribiendo, leer, conectado }
function init(t) { transporte = t; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const azar = (a, b) => Math.floor(a + Math.random() * (b - a));

// ── Utilidades de fecha (hora Venezuela) ─────────────────────
function ahoraVE() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Caracas' }));
}
function dentroDeHorario(h) {
  if (!h?.activo) return true;
  const d = ahoraVE();
  if (Array.isArray(h.dias) && !h.dias.includes(d.getDay())) return false;
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return hhmm >= (h.desde || '00:00') && hhmm <= (h.hasta || '23:59');
}
const fmtMonto = (n, cfg, moneda) => `${Number(n || 0).toLocaleString('es-CO')} ${moneda === 'USD' ? 'dólares' : cfg.moneda || 'pesos'}`;
const fmtFechaVE = () => ahoraVE().toLocaleString('es-VE', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });

// ── Estado en memoria (se reconstruye solo) ──────────────────
const pendientes = new Map();          // jid → { timer, items }
const respuestasRecientes = new Map(); // jid → [timestamps] (anti-bucle)
const avisosEnviados = new Map();      // `${tipo}|${jid}` → timestamp (no repetir avisos)
const procesando = new Set();          // jids con un turno en curso

// El cliente de la página escribe con su código de reserva: sus reservas quedan
// unidas a este chat y, si su ticket esperaba en la cola, sale ya por aquí.
async function vincularReservaWeb(jid, texto) {
  const codigos = [...String(texto).matchAll(/#\s?([0-9a-f]{8})\b/gi)].map((m) => m[1].toLowerCase());
  if (!codigos.length) return;
  const r = await pool.query(`
    UPDATE reservas_cliente rc SET wa_jid = $1
     WHERE LEFT(rc.id::text, 8) = ANY($2) AND (rc.wa_jid IS NULL OR rc.wa_jid <> $1)
       AND rc.created_at > NOW() - INTERVAL '60 days'
     RETURNING rc.id`, [jid, codigos]);
  if (!r.rows.length) return;
  const ids = r.rows.map((x) => x.id);
  await pool.query(`
    UPDATE wa_envios SET jid = $1 WHERE reserva_ids && $2::uuid[] AND estado IN ('en_cola', 'esperando_cliente', 'error')`, [jid, ids]);
  await envios.clienteEscribio(jid);
}

// Compras recientes del cliente (página o WhatsApp) para que la IA sepa qué tiene
async function reservasDelCliente(chat) {
  const r = await pool.query(`
    SELECT TRIM(rc.numero) AS numero, rc.estado, r.nombre AS rifa
      FROM reservas_cliente rc JOIN rifas r ON r.id = rc.rifa_id
     WHERE (rc.wa_jid = $1 OR ($2::text IS NOT NULL AND regexp_replace(rc.telefono, '\\D', '', 'g') = $2))
       AND rc.estado IN ('pendiente', 'aprobado') AND rc.created_at > NOW() - INTERVAL '45 days'
     ORDER BY rc.created_at DESC LIMIT 12`, [chat.jid, chat.telefono || null]);
  if (!r.rows.length) return null;
  const txt = { pendiente: 'pendiente de verificar el pago (el ticket le llega al aprobarse)', aprobado: 'aprobado (ya tiene su ticket)' };
  return r.rows.map((x) => `${x.numero} en "${x.rifa}": ${txt[x.estado]}`).join('; ');
}

// ¿Ese chat es de un vendedor? (por los últimos 10 dígitos de su teléfono)
async function vendedorDe(jid) {
  const n = String(jid).split('@')[0].replace(/\D/g, '');
  if (!String(jid).endsWith('@s.whatsapp.net') || n.length < 10) return null;
  const r = await pool.query(`
    SELECT nombre, ubicacion FROM users
     WHERE rol = 'vendedor' AND activo AND RIGHT(regexp_replace(COALESCE(telefono, ''), '\\D', '', 'g'), 10) = RIGHT($1, 10)
     LIMIT 1`, [n]);
  return r.rows[0] || null;
}

// Un cliente necesita a una persona: se marca en el panel y se le avisa al dueño
async function marcarAtencion(jid, motivo, { pausarBot = false, notificar = true } = {}) {
  await chats.actualizarChat(jid, {
    necesita_humano: true, motivo_humano: String(motivo).slice(0, 200),
    ...(pausarBot ? { bot_activo: false } : {}),
  });
  if (notificar) dueno.avisarAtencion(jid, motivo).catch((e) => console.error('❌ [Dueño] aviso:', e.message));
}

function yaAvisado(tipo, jid, horas) {
  const k = `${tipo}|${jid}`;
  const t = avisosEnviados.get(k);
  if (t && Date.now() - t < horas * 3600 * 1000) return true;
  avisosEnviados.set(k, Date.now());
  return false;
}

// ─────────────────────────────────────────────────────────────
// ENTRADA: lo llama whatsappService por cada mensaje del cliente
//   item = { mensaje (fila guardada), chat, media?: { base64, mime } }
// ─────────────────────────────────────────────────────────────
async function alRecibir(item) {
  const cfg = await obtenerConfig();
  const { mensaje, chat } = item;
  // El dueño: si es una orden (cola, 1, 2, "dile que…") la atiende su asistente;
  // si no, el bot le responde normal (así también puede preguntarle o probarlo).
  if (dueno.esDueno(mensaje.jid, cfg)) {
    const esOrden = mensaje.texto ? await dueno.alRecibirDueno(mensaje.texto).catch((e) => { console.error('❌ [Dueño]', e.message); return true; }) : false;
    if (esOrden) return;
  }
  // Un vendedor que escribe (le llegan sus números por aquí): lo atiende una persona.
  // El bot no le vende ni toma sus capturas como compras suyas.
  if (!dueno.adminDe(mensaje.jid, cfg)) {
    const vend = await vendedorDe(mensaje.jid).catch(() => null);
    if (vend) {
      await marcarAtencion(mensaje.jid, `Vendedor: ${vend.nombre}${vend.ubicacion ? ` (${vend.ubicacion})` : ''}`, { notificar: !yaAvisado('vendedor', mensaje.jid, 6) });
      return;
    }
  }
  // "Hola, reservé el 045 (reserva #AB12CD34)" desde la página: se une su reserva a este chat
  if (mensaje.texto) await vincularReservaWeb(mensaje.jid, mensaje.texto).catch((e) => console.error('❌ [Bot] vincular reserva:', e.message));
  if (!cfg.activo || !chat?.bot_activo) return;

  // Mensajes viejos (llegaron mientras estábamos desconectados): no contestar
  // en ráfaga —patrón típico de bot— sino dejarlos para una persona.
  const edadMin = (Date.now() - new Date(mensaje.created_at).getTime()) / 60000;
  if (edadMin > (cfg.antiban.ignorar_viejos_min || 10)) {
    // Sin aviso inmediato (pueden ser muchos al reconectar): van en el resumen al dueño
    await marcarAtencion(mensaje.jid, 'Escribió mientras WhatsApp estaba desconectado', { notificar: false });
    return;
  }

  const jid = mensaje.jid;
  const e = pendientes.get(jid) || { timer: null, items: [], listo: false };
  e.items.push(item);
  e.listo = false;
  clearTimeout(e.timer);
  // Espera para juntar ráfagas ("hola" / "tienen rifas?" / "el 7?") en una sola respuesta
  e.timer = setTimeout(() => { e.listo = true; despachar(jid); }, cfg.antiban.agrupar_ms || 6000);
  pendientes.set(jid, e);
}

// Un solo turno a la vez por chat. Lo que llegue durante un turno espera a
// que termine y se atiende en UN turno siguiente (nunca turnos duplicados).
function despachar(jid) {
  const e = pendientes.get(jid);
  if (!e || !e.listo || procesando.has(jid)) return;
  pendientes.delete(jid);
  procesando.add(jid);
  procesar(jid, e.items)
    .catch((err) => console.error('❌ [Bot] Error procesando', jid, err))
    .finally(() => { procesando.delete(jid); despachar(jid); });
}

async function procesar(jid, items) {
  const cfg = await obtenerConfig();
  const chat = await chats.obtenerChat(jid);
  if (!cfg.activo || !chat?.bot_activo || !transporte?.conectado()) return;

  // Leer como una persona: un rato después, no al instante
  await sleep(azar(900, 2600));
  await transporte.leer(jid, items.map((i) => i.mensaje.wa_key).filter(Boolean)).catch(() => {});

  if (!dentroDeHorario(cfg.horario)) {
    if (!yaAvisado('fuera', jid, 6) && cfg.horario.mensaje_fuera) await responder(jid, cfg.horario.mensaje_fuera, cfg);
    return;
  }

  // Anti-bucle (p. ej. otro bot contestándonos)
  const recientes = (respuestasRecientes.get(jid) || []).filter((t) => Date.now() - t < 5 * 60000);
  // Se cuentan turnos (respuestas a un mensaje o ráfaga), no cada mensaje enviado: una persona
  // que escribe rápido no llega a 12 turnos en 5 minutos; otro bot sí.
  if (recientes.length >= Math.max(12, Number(cfg.antiban.max_respuestas_5min) || 0)) {
    await marcarAtencion(jid, 'está mandando demasiados mensajes seguidos (parece otro bot o algo raro)', { pausarBot: true });
    return;
  }
  respuestasRecientes.set(jid, [...recientes, Date.now()].slice(-40));

  // Si tiene números apartados para pagar después (por la página o por aquí), el chat
  // queda apuntando a ellos: así puede pagarlos por WhatsApp aunque escriba él primero.
  await recordatorios.vincularApartados(jid, chat).catch((e) => console.error('❌ [Bot] vincular apartados:', e.message));

  const imagen = [...items].reverse().find((i) => i.mensaje.tipo === 'imagen' && i.mensaje.media_url);
  const paso = chat.estado_compra?.paso;
  if (imagen && (paso === 'esperando_comprobante' || paso === 'apartado_vencido')) {
    await procesarComprobante(jid, chat, imagen, cfg);
    return;
  }
  if (imagen && (!paso || paso === 'comprobante_sin_compra')) {
    // Foto sin compra en curso: puede ser un comprobante enviado "antes de tiempo".
    // Se guarda para usarla apenas la IA prepare la compra.
    await chats.actualizarChat(jid, {
      estado_compra: { paso: 'comprobante_sin_compra', comprobante: { url: imagen.mensaje.media_url, mime: imagen.mensaje.media_mime, at: Date.now() } },
    });
    chat.estado_compra = (await chats.obtenerChat(jid)).estado_compra;
  }

  // Pidió las cuentas / dijo con qué paga: los datos salen ya, sin depender de la IA
  if (await atajoCuentas(jid, chat, items, cfg).catch((e) => { console.error('❌ [Bot] atajo de cuentas:', e.message); return false; })) return;

  await turnoIA(jid, chat, items, cfg);
}

// ─────────────────────────────────────────────────────────────
// CUENTAS DE PAGO
// Cuando el cliente ya tiene números apartados y pide los datos para pagar
// ("pásame el pago móvil", "nequi y bancolombia", "¿y por zelle cuánto es?"),
// el SISTEMA le manda de una vez la cuenta y el monto exacto de cada método
// que nombró. Así nunca queda esperando unos datos que "ya se pidieron".
// ─────────────────────────────────────────────────────────────
const planoTxt = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ$ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const metodosEnLinea = () => Object.keys(metodosPago.METODOS_PAGO).filter((m) => !metodosPago.METODOS_PAGO[m].presencial);

// Métodos de pago nombrados en un texto (pueden ser varios), en el orden en que aparecen
function metodosEnTexto(texto) {
  const t = planoTxt(texto);
  if (!t) return [];
  const junto = t.replace(/ /g, '');
  const hallados = [];
  for (const n of metodosEnLinea()) {
    const pn = planoTxt(n);
    let pos = t.indexOf(pn);
    if (pos < 0) { const j = junto.indexOf(pn.replace(/ /g, '')); if (j >= 0) pos = j; }
    // Formas comunes de decirlo
    if (pos < 0 && /movil/.test(pn)) pos = t.search(/\bpago ?m[ou]vil\b|\bpagomovil\b/);
    if (pos < 0 && /zelle/.test(pn)) pos = t.search(/\bzel+e?\b|\bzelle\b/);
    if (pos < 0 && /nequi/.test(pn)) pos = t.search(/\bne[qk]u?i\b/);
    if (pos >= 0) hallados.push([pos, n]);
  }
  return hallados.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}

// Mensajes que hablan de un pago ya hecho, de abonar o de un monto: esos los conversa la IA
const NO_ES_PEDIDO_DE_CUENTA = /\b(pague|pagado|transferi|deposite|consigne|ya (hice|mande|envie|pase)|abon\w*|una parte|la mitad|el resto|comprobante|captura)\b|\bno (tengo|uso|manejo|puedo|quiero|voy)\b|\d/;
const PIDE_CUENTAS_EN_GENERAL = /\b(pasa(me)?|envia(me)?|manda(me)?|dame|deme|necesito|quiero|regala(me)?|cual(es)? (es|son))\b.{0,25}\b(cuentas?|datos)\b|\b(datos|cuentas?) (de|del|para) (el )?(pago|pagar|transfer\w*|deposit\w*)\b|\b(a )?donde (te )?(pago|deposito|transfiero|consigno|envio)\b|\bcomo (te |le )?(pago|puedo pagar|hago el pago|cancelo)\b|\b(metodos?|formas?|medios?) de pago\b/;

// → { metodos: [...] } si nombró métodos · { general: true } si pidió "las cuentas" sin decir cuál · null si no es eso
function cuentasPedidas(texto, anteriores = '') {
  const t = planoTxt(texto);
  if (!t || t.split(' ').length > 25 || NO_ES_PEDIDO_DE_CUENTA.test(t)) return null;
  let metodos = metodosEnTexto(t);
  if (!metodos.length && /\b(los dos|las dos|ambos|ambas|los tres|las tres|todos|todas)\b/.test(t)) {
    // "envíame los dos": los que se venían nombrando; "todas las cuentas": todas
    const previos = metodosEnTexto(anteriores);
    if (previos.length >= 2 && !/\btod[oa]s\b/.test(t)) metodos = previos;
    else if (/\btod[oa]s\b/.test(t) && /\b(cuentas?|datos|metodos?|formas?)\b/.test(t)) metodos = metodosEnLinea();
  }
  if (metodos.length) return { metodos };
  return PIDE_CUENTAS_EN_GENERAL.test(t) ? { general: true } : null;
}

// Manda los datos de pago de esos métodos y deja la compra apuntando a ellos
async function enviarCuentas(jid, chat, metodos, cfg) {
  const ec = chat.estado_compra;
  const efectos = {};
  let monto = null;
  // Solo cuentas activas
  metodos = metodos.filter((m) => metodosPago.admiteMetodo(m, ec.moneda));
  if (!metodos.length) metodos = metodosPago.metodosDeRifa(ec.moneda);
  for (const m of metodos) monto = await prepararPago(m, ec, efectos);
  const uno = metodos.length === 1 ? metodos[0] : null;
  const nuevo = { ...ec, metodo: uno, monto: uno ? monto : null, cuentas_enviadas: [...new Set([...(ec.cuentas_enviadas || []), ...metodos])] };
  await chats.actualizarChat(jid, { estado_compra: nuevo });
  if (uno && ec.reservas?.length) await pool.query(`UPDATE reservas_cliente SET metodo_pago = $1 WHERE id = ANY($2)`, [uno, ec.reservas]);
  chat.estado_compra = nuevo;
  await responder(jid, uno ? `Claro, aquí tienes los datos de *${uno}* 👇` : 'Claro, aquí te van 👇', cfg);
  for (const msg of efectos.mensajesPago) {
    await sleep(azar(500, 1200));
    await enviarBloque(jid, msg, cfg);
  }
}

const preguntaMetodo = () => {
  const lista = metodosEnLinea();
  return `¿Con cuál vas a pagar? Tenemos ${lista.join(', ')}.\n\nDime cuál (pueden ser varias) y te paso los datos de una vez 👇`;
};

// Devuelve true si el turno quedó atendido (no hace falta la IA)
async function atajoCuentas(jid, chat, items, cfg) {
  const ec = chat.estado_compra;
  if (ec?.paso !== 'esperando_comprobante' || dueno.adminDe(jid, cfg)) return false;
  if (items.some((i) => !['texto', 'audio'].includes(i.mensaje.tipo))) return false;
  const texto = items.map((i) => i.mensaje.texto || '').join(' ').trim();
  if (!texto) return false;
  let pedido = cuentasPedidas(texto);
  if (!pedido && /\b(los dos|las dos|ambos|ambas|los tres|las tres)\b/.test(planoTxt(texto))) {
    const ids = new Set(items.map((i) => String(i.mensaje.id)));
    const previos = (await chats.historialReciente(jid, 10)).filter((m) => !ids.has(String(m.id)) && m.autor !== 'sistema').slice(-6).map((m) => m.texto || '').join(' ');
    pedido = cuentasPedidas(texto, previos);
  }
  if (!pedido) return false;
  const lista = metodosEnLinea();
  if (!lista.length) return false;
  const metodos = pedido.metodos?.length ? pedido.metodos : (lista.length === 1 ? lista : null);
  if (metodos) await enviarCuentas(jid, chat, metodos, cfg);
  else await responder(jid, preguntaMetodo(), cfg);
  // Si además preguntó otra cosa larga, que la IA siga la conversación con los datos ya enviados
  return planoTxt(texto).split(' ').length <= 14;
}

// ── Enviar respuesta como persona: "escribiendo…" y en partes ─
// Markdown → formato de WhatsApp (**negrita** no existe allá: es *negrita*)
function aFormatoWhatsApp(texto) {
  return String(texto)
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1: $2')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .trim();
}

function dividir(texto) {
  const partes = String(texto).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (partes.length <= 3) return partes;
  return [...partes.slice(0, 2), partes.slice(2).join('\n\n')];
}

// Un mensaje tal cual, sin partir en párrafos (p. ej. los datos de pago)
async function enviarBloque(jid, texto, cfg) {
  const cps = cfg.antiban.escribiendo_cps || 28;
  await transporte.escribiendo(jid, Math.min(5000, Math.max(900, (texto.length / (cps * 2)) * 1000)));
  await transporte.enviarTexto(jid, texto, { autor: 'bot' });
}

async function responder(jid, texto, cfg) {
  const cps = cfg.antiban.escribiendo_cps || 28;
  // Última barrera: lo ilegible (puntos sueltos, caracteres invisibles) no se envía
  const partes = dividir(aFormatoWhatsApp(ia.limpiarTexto(texto)));
  for (let i = 0; i < partes.length; i++) {
    const p = partes[i];
    const ms = Math.min(7000, Math.max(900, (p.length / cps) * 1000)) + azar(0, 600);
    await transporte.escribiendo(jid, ms);
    await transporte.enviarTexto(jid, p, { autor: 'bot' });
    if (i < partes.length - 1) await sleep(azar(500, 1400));
  }
}

// Fotos que pidió enviar la IA (ganadores, tickets): salen después de su texto
// fotos: [{ url, caption }]
const MAX_FOTOS_TURNO = 4;
async function enviarFotos(jid, fotos) {
  for (const f of fotos.slice(0, MAX_FOTOS_TURNO)) {
    await sleep(azar(900, 2000));
    await transporte.escribiendo(jid, azar(900, 1800));
    await (videos.esVideo(f.url) ? transporte.enviarVideo : transporte.enviarImagen)(jid, f.url, f.caption || '', { autor: 'bot' });
  }
}

// ─────────────────────────────────────────────────────────────
// HERRAMIENTAS que la IA puede usar
// ─────────────────────────────────────────────────────────────
const HERRAMIENTAS = [
  {
    nombre: 'ver_rifas',
    descripcion: 'Lista las rifas activas en venta: premio, precio por número, ofertas, fecha del sorteo y cuántas cifras tienen los números.',
    parametros: { type: 'object', properties: {}, required: [] },
  },
  {
    nombre: 'consultar_numeros',
    descripcion: 'Verifica en la base de datos si uno o varios números están disponibles en una rifa. Úsala SIEMPRE antes de decir que un número está libre u ocupado.',
    parametros: {
      type: 'object',
      properties: {
        rifa_id: { type: 'string', description: 'id de la rifa (de ver_rifas)' },
        numeros: { type: 'array', items: { type: 'string' }, description: 'Números tal como los dijo el cliente, ej. ["7","045"]' },
      },
      required: ['rifa_id', 'numeros'],
    },
  },
  {
    nombre: 'numeros_disponibles',
    descripcion: 'Sugiere números libres al azar de una rifa, opcionalmente que terminen en ciertas cifras (ej. terminacion "7").',
    parametros: {
      type: 'object',
      properties: {
        rifa_id: { type: 'string' },
        cantidad: { type: 'integer', description: 'Cuántos sugerir (máx 20)' },
        terminacion: { type: 'string', description: 'Cifras finales deseadas, opcional' },
      },
      required: ['rifa_id'],
    },
  },
  {
    nombre: 'ver_resultados',
    descripcion: 'Resultados de los sorteos recientes: qué número salió y quién ganó. Úsala SIEMPRE que pregunten por resultados, el número ganador o quién ganó. Nunca inventes un resultado. Si un resultado trae foto_ganador_id, hay foto del ganador para enviar.',
    parametros: { type: 'object', properties: {}, required: [] },
  },
  {
    nombre: 'enviar_resultado_publicado',
    descripcion: 'Envía la PUBLICACIÓN OFICIAL del resultado de un sorteo (la imagen con el mensaje completo: sorteo, número ganador, premio). La manda el SISTEMA. Úsala cuando pregunten por el resultado de un sorteo que tenga publicacion_id en ver_resultados (o por "el último resultado" sin decir cuál). Nunca mandes la de otro sorteo distinto al que preguntan.',
    parametros: {
      type: 'object',
      properties: { publicacion_id: { type: 'integer', description: 'El publicacion_id que trae ver_resultados' } },
      required: ['publicacion_id'],
    },
  },
  {
    nombre: 'enviar_foto_ganador',
    descripcion: 'Envía por WhatsApp la foto del ganador de un sorteo (la manda el SISTEMA después de tu mensaje). Úsala cuando respondas qué número cayó o quién ganó y ese resultado tenga foto_ganador_id en ver_resultados. Solo las fotos del sorteo por el que preguntan.',
    parametros: {
      type: 'object',
      properties: { foto_ids: { type: 'array', items: { type: 'integer' }, description: 'Los foto_ganador_id de ver_resultados' } },
      required: ['foto_ids'],
    },
  },
  {
    nombre: 'preparar_compra',
    descripcion: 'Aparta (bloquea) los números para el cliente cuando ya tienes rifa, números disponibles, nombre y cédula. Si ya sabes cómo va a pagar, pasa metodo_pago y el SISTEMA le envía solo los datos de pago y el monto exacto. Después el cliente manda la captura del comprobante.',
    parametros: {
      type: 'object',
      properties: {
        rifa_id: { type: 'string' },
        numeros: { type: 'array', items: { type: 'string' } },
        nombre: { type: 'string', description: 'Nombre y apellido del cliente' },
        cedula: { type: 'string', description: 'Cédula de identidad del cliente' },
        metodo_pago: { type: 'string', description: 'Nombre del método de pago tal como lo dijo el cliente, p. ej. Pago Móvil, Nequi, Zelle (opcional si aún no lo dijo)' },
        pagador: { type: 'string', description: 'Nombre de quien envía el pago, SOLO si el cliente ya lo dijo. Nunca lo pidas antes de enviar la cuenta' },
      },
      required: ['rifa_id', 'numeros', 'nombre'],
    },
  },
  {
    nombre: 'elegir_metodo_pago',
    descripcion: 'Envía AL INSTANTE la cuenta y el monto exacto de un método de pago (o de varios) en una compra ya apartada. Llámala SIEMPRE que el cliente diga con qué va a pagar, cambie de método, pregunte cuánto es por un método o pida los datos/la cuenta de uno o varios. Es la ÚNICA forma de que le lleguen los datos: si no la llamas, no le llega nada. No hace falta ningún dato previo del cliente.',
    parametros: {
      type: 'object',
      properties: {
        metodo_pago: { type: 'string', description: 'El método tal como lo dijo el cliente (Pago Móvil, Nequi, Zelle…). Si pide varios, todos separados por coma: "Pago Móvil, Zelle"' },
        pagador: { type: 'string', description: 'Nombre de quien envía el pago, SOLO si el cliente ya lo dijo. Nunca lo pidas antes de enviar la cuenta' },
      },
      required: ['metodo_pago'],
    },
  },
  {
    nombre: 'registrar_pagador',
    descripcion: 'Anota el nombre y apellido de la persona que envió (o va a enviar) el pago, cuando el cliente lo dice. Solo hace falta en métodos como Zelle.',
    parametros: {
      type: 'object',
      properties: { nombre: { type: 'string', description: 'Nombre y apellido de quien envía el pago' } },
      required: ['nombre'],
    },
  },
  {
    nombre: 'abonar_apartado',
    descripcion: 'Solo cuando el cliente tiene números APARTADOS PARA PAGAR DESPUÉS y quiere pagar UNA PARTE ahora (un abono) y el resto luego. Registra cuánto va a abonar; si dice el método, el SISTEMA le envía los datos de pago con ese monto. Luego el cliente manda la captura. Para pagar todo lo que falta usa elegir_metodo_pago, no esta.',
    parametros: {
      type: 'object',
      properties: {
        monto: { type: 'number', description: 'Cuánto va a abonar ahora, en la moneda del precio de la rifa. Ej: 20000' },
        metodo_pago: { type: 'string', description: 'Método con el que paga, si ya lo dijo' },
        pagador: { type: 'string', description: 'Nombre de quien envía el pago, SOLO si el cliente ya lo dijo. Nunca lo pidas antes de enviar la cuenta' },
      },
      required: ['monto'],
    },
  },
  {
    nombre: 'cancelar_compra',
    descripcion: 'Cancela la compra apartada y libera los números (cuando el cliente ya no la quiere o quiere cambiar los números).',
    parametros: { type: 'object', properties: {}, required: [] },
  },
  {
    nombre: 'mis_compras',
    descripcion: 'Muestra las compras/reservas de este cliente y su estado (pendiente de verificar, aprobada, rechazada).',
    parametros: { type: 'object', properties: {}, required: [] },
  },
  {
    nombre: 'pasar_a_humano',
    descripcion: 'Pasa la conversación a una persona del equipo. Úsala SOLO si: el cliente pide explícitamente hablar con una persona, quiere pagar en efectivo, reclama un pago o un premio que no puedes verificar, o pregunta algo que no puedes responder con tus herramientas ni con la información del negocio. No la uses por dudas normales ni porque el cliente esté impaciente.',
    parametros: {
      type: 'object',
      properties: { motivo: { type: 'string', description: 'Qué quiere el cliente, en una frase y en tercera persona, ej. "quiere pagar en efectivo mañana en la tienda"' } },
      required: ['motivo'],
    },
  },
];

async function rifaValida(rifaId) {
  const enVenta = await reservas.rifasEnVenta();
  return enVenta.find((r) => r.id === rifaId) || null;
}

// Envía los datos de pago y el monto EXACTOS (no los redacta la IA)
async function prepararPago(metodo, ec, efectos) {
  if (!metodosPago.METODOS_PAGO[metodo]) throw new Error(`El método de pago "${metodo}" ya no está disponible`);
  const tasas = await metodosPago.obtenerTasas();
  // Si va a abonar una parte se cobra ese monto; si no, todo lo que falta
  const monto = metodosPago.montoEnMetodo(ec.abono_monto || ec.total, metodo, tasas, ec.moneda);
  let msg = metodosPago.mensajeDePago(metodo, monto, { numeros: ec.numeros, rifa: ec.rifa_nombre });
  // Zelle y similares: hace falta saber quién envía, pero se le pide junto con la captura (no antes de darle la cuenta)
  if (metodosPago.pideTitular(metodo) && !ec.pagador) msg += '\n✍️ Con la captura dime también el nombre y apellido de quien envía el pago.';
  efectos.mensajesPago = [...(efectos.mensajesPago || []), msg];
  efectos.mensajePago = efectos.mensajesPago.join('\n\n');
  return monto;
}

// El apartado se configura en horas: al cliente se le dice "3 horas", "1 hora y 30 minutos" o "45 minutos"
function duracionTexto(min) {
  const total = Math.max(0, Math.round(min));
  const horas = Math.floor(total / 60);
  const resto = total % 60;
  const h = horas ? `${horas} ${horas === 1 ? 'hora' : 'horas'}` : '';
  const m = resto || !horas ? `${resto} ${resto === 1 ? 'minuto' : 'minutos'}` : '';
  return h && m ? `${h} y ${m}` : h || m;
}

// Los datos salen SIEMPRE justo después del texto de la IA: que no los anuncie como algo por llegar
const DATOS_YA_SALEN = 'Los datos de pago y el monto exacto se le envían SOLOS justo después de tu mensaje (salen seguro, al instante). Escribe UNA sola frase corta y natural, tipo "Claro, aquí te van 👇". NO repitas datos bancarios ni montos, NO menciones "el sistema" ni "un mensaje aparte", y NUNCA digas que los pediste, que hay que esperar o que alguien los tiene que confirmar.';
const NOTA_PAGO_ENVIADO = (min) =>
  `${DATOS_YA_SALEN} Puedes agregar que le apartaste los números por ${duracionTexto(min)} mientras paga.`;

// Métodos como Zelle piden el nombre de quien envía el pago. Devuelve el nombre a guardar,
// o { error } para que la IA se lo pregunte al cliente antes de enviar los datos de pago.
// Nunca frena el envío de la cuenta: si falta, el mensaje de pago se lo pide junto con la captura.
function titularDelPago(metodo, args, ec) {
  const nombre = String(args?.pagador || ec?.pagador || '').trim().slice(0, 120);
  return { pagador: nombre.length >= 3 ? nombre : null };
}

// Lo que la IA debe decir tras enviarse los datos de pago: cuánto dura el apartado
const notaPago = (ec, minutos) => (ec?.diferido
  ? `${DATOS_YA_SALEN} Puedes agregar que sus números siguen apartados y que puede pagar hasta el ${opciones.fmtLimite(new Date(ec.apartado_hasta))}.`
  : NOTA_PAGO_ENVIADO(minutos));

// prueba=true: modo simulador del panel (no escribe nada en la BD)
function crearEjecutor(jid, chat, cfg, efectos, { prueba = false } = {}) {
  const minutos = cfg.apartado_minutos || 45;
  const nombresMetodos = Object.keys(metodosPago.METODOS_PAGO);
  return async (nombre, args) => {
    try {
      // Herramientas del dueño: solo si el mensaje viene de su número o del de un administrador
      if (nombre.startsWith('dueno_')) {
        if (!dueno.adminDe(jid, cfg)) return { error: 'Esa información es solo para el dueño.' };
        return (await herramientasDueno.ejecutar(nombre, { ...args, _telefonoDueno: dueno.telefonoDueno(cfg) }, { efectos, prueba })) || { error: `Herramienta desconocida: ${nombre}` };
      }
      switch (nombre) {
        case 'ver_resultados': {
          const sorteos = await resultados.sorteosRecientes(21);
          if (!sorteos.length) return { sorteos: [], nota: 'No hay sorteos recientes.' };
          const fotos = await ganadores.fotosDeResultados(sorteos.slice(0, 6)).catch(() => new Map());
          // Publicaciones del módulo Resultados (imagen + mensaje oficial), por sorteo
          const pubs = await publicaciones.recientes(30);
          const pubDe = (s) => pubs.find((p) => p.rifa_id === s.id) || null;
          // Sin número cargado ni publicación: se le pide al dueño
          const sinCargar = sorteos.filter((s) => s.ya_sorteo && !s.resultados.length && !pubDe(s));
          if (sinCargar.length) efectos.resultadoFaltante = sinCargar[0];
          const sueltas = pubs.filter((p) => !p.rifa_id || !sorteos.slice(0, 6).some((s) => s.id === p.rifa_id));
          return {
            ...(pubs.length ? { nota_publicaciones: 'Si preguntan por un sorteo con publicacion_id, usa enviar_resultado_publicado: el sistema le manda la imagen con el mensaje oficial. Tú solo escribe una frase corta y natural (ej: "¡Aquí tienes el resultado! 👇"), sin repetir los datos.' } : {}),
            ...(fotos.size ? { nota_fotos: 'Los resultados con foto_ganador_id tienen foto del ganador: si te preguntan por ese sorteo, envíala con enviar_foto_ganador.' } : {}),
            ...(sueltas.length ? { otras_publicaciones: sueltas.slice(0, 4).map((p) => ({ publicacion_id: Number(p.id), titulo: p.titulo, fecha: p.fecha, numero_ganador: p.numero || null })) } : {}),
            sorteos: sorteos.slice(0, 6).map((s) => ({
              rifa: s.nombre, fecha: s.fecha_sorteo, hora: s.hora_sorteo?.slice(0, 5) || null, loteria: s.loteria_ref || null,
              ...(pubDe(s) ? { publicacion_id: Number(pubDe(s).id), ...(pubDe(s).numero && !s.resultados.length ? { numero_ganador_publicado: pubDe(s).numero } : {}) } : {}),
              ...(s.resultados.length
                ? { resultados: s.resultados.map((x) => ({
                    premio: x.premio, numero_ganador: x.numero, ...(x.serie ? { serie: x.serie } : {}),
                    // Al cliente no se le dan nombres de vendedores ni datos de otros clientes
                    ganador: x.ganador
                      || (/^Nadie/i.test(x.detalle || '') ? 'nadie tenía ese número, esta vez no hubo ganador'
                        : 'lo vendió uno de nuestros vendedores; el nombre del ganador se anuncia pronto'),
                    ...(fotos.has(x.id) ? { foto_ganador_id: fotos.get(x.id).id } : {}),
                  })) }
                : pubDe(s)
                  ? { resultados: `Publicado: ${pubDe(s).numero ? `cayó el ${pubDe(s).numero}. ` : ''}Envíale la publicación oficial con enviar_resultado_publicado (publicacion_id ${Number(pubDe(s).id)}).` }
                : { resultados: s.ya_sorteo ? 'AÚN NO CARGADO: dile que todavía no tienes el resultado confirmado y que apenas lo tengan se lo dices. No lo inventes.' : 'El sorteo todavía no se ha hecho.' }),
            })),
          };
        }
        case 'enviar_resultado_publicado': {
          const p = await publicaciones.porId(Number(args.publicacion_id));
          if (!p) return { error: 'Esa publicación no existe o está oculta. Responde con los datos de ver_resultados.' };
          if (!prueba && !dueno.adminDe(jid, cfg) && yaAvisado(`resultado_pub_${p.id}`, jid, 6)) return { ok: true, nota: 'Esa publicación ya se la enviaste hace poco en este chat; no la repitas.' };
          // Por privado sale la plantilla "respuesta privada" (sin el nombre de quien lo vendió)
          efectos.fotos = [...(efectos.fotos || []), { url: p.imagen_url, caption: await publicaciones.textoPrivado(p) }];
          efectos.fotosPrimero = true;
          return { ok: true, nota: 'El SISTEMA le acaba de enviar la imagen con el mensaje oficial del resultado (sale ANTES de tu texto). Escribe solo una frase corta que la acompañe (ej: "¡Ahí lo tienes! Felicidades al ganador 🎉"), sin repetir el número ni los datos.' };
        }
        case 'enviar_foto_ganador': {
          const lista = await ganadores.porIds(args.foto_ids);
          if (!lista.length) return { error: 'No hay foto cargada de ese ganador. No digas que la envías.' };
          // No repetirle la misma foto al mismo chat
          const nuevas = lista.filter((g) => prueba || !yaAvisado(`foto_ganador_${g.id}`, jid, 12));
          if (!nuevas.length) return { ok: true, nota: 'Esa foto ya se la enviaste hace poco en este chat; no la repitas.' };
          efectos.fotos = [...(efectos.fotos || []), ...nuevas.map((g) => ({
            url: g.imagen_url,
            caption: `🏆 ${g.nombre}${g.premio ? ` — ${g.premio}` : ''}${g.numero ? ` · número ${g.numero}` : ''}`,
          }))];
          return { ok: true, nota: `El SISTEMA envía ${nuevas.length > 1 ? 'las fotos' : 'la foto'} justo después de tu mensaje. Menciónalo en una frase corta y natural, sin enlaces.` };
        }
        case 'ver_rifas': {
          const rifas = await reservas.rifasEnVenta();
          if (!rifas.length) return { rifas: [], nota: 'No hay rifas en venta ahora mismo.' };
          const tasasHoy = await metodosPago.obtenerTasas();
          return {
            rifas: rifas.map((r) => ({
              rifa_id: r.id, nombre: r.nombre, premio: r.premio, precio_por_numero: fmtMonto(r.precio, cfg, r.moneda) + (r.moneda === 'USD' ? ` (hoy ${metodosPago.equivalenteDeDolares(Number(r.precio), tasasHoy)})` : ''),
              ofertas: (r.ofertas || []).map((o) => `${o.cantidad} números por ${fmtMonto(o.precio_total, cfg, r.moneda)}`),
              sorteo: [r.fecha_sorteo, r.hora_sorteo?.slice(0, 5)].filter(Boolean).join(' ') || 'por anunciar',
              loteria: r.loteria_ref || null,
              numeros_van_de: `${'0'.repeat(r.cifras)} a ${'9'.repeat(r.cifras)}`,
              ...(Number(r.venta_minima) > 1 ? { venta_minima: `En cada compra hay que llevar mínimo ${r.venta_minima} números (no se vende ni se aparta menos)` } : {}),
              ...(r.premio_segundo ? { segundo_premio: r.premio_segundo } : {}),
              ...(r.premio_tercero ? { tercer_premio: r.premio_tercero } : {}),
              ...(opciones.especialesVigentes(r).length ? { premios_especiales: opciones.especialesVigentes(r).map(opciones.describirEspecial) } : {}),
              ...(opciones.puedeApartarse(r) ? { apartar_sin_pagar: `Sí: puede apartar ahora y pagar después, hasta el ${opciones.fmtLimite(opciones.limiteDePago(r))} (máximo ${r.diferido_max_numeros} números sin pagar). Si no paga a tiempo se liberan.` } : {}),
            })),
          };
        }
        case 'consultar_numeros': {
          const rifa = await rifaValida(args.rifa_id);
          if (!rifa) return { error: 'Esa rifa no está en venta. Usa ver_rifas.' };
          const invalidos = [];
          const nums = [];
          for (const n of args.numeros || []) {
            const v = reservas.normalizarNumero(n, rifa.cifras);
            if (v) nums.push(v); else invalidos.push(String(n));
          }
          const occ = nums.length ? await reservas.ocupacionNumeros(pool, rifa, nums) : {};
          return {
            rifa: rifa.nombre,
            numeros: nums.map((n) => ({ numero: n, disponible: occ[n].disponible })),
            ...(invalidos.length ? { fuera_de_rango: invalidos, rango: `${'0'.repeat(rifa.cifras)}-${'9'.repeat(rifa.cifras)}` } : {}),
          };
        }
        case 'numeros_disponibles': {
          const rifa = await rifaValida(args.rifa_id);
          if (!rifa) return { error: 'Esa rifa no está en venta. Usa ver_rifas.' };
          const { libres, totalLibres } = await reservas.numerosLibres(pool, rifa, { cantidad: args.cantidad || 6, terminacion: args.terminacion });
          return { rifa: rifa.nombre, sugeridos: libres, total_libres: totalLibres };
        }
        case 'preparar_compra': {
          const rifa = await rifaValida(args.rifa_id);
          if (!rifa) return { error: 'Esa rifa no está en venta.' };
          const nombreCli = String(args.nombre || '').trim();
          if (nombreCli.length < 3) return { error: 'Falta el nombre completo del cliente. Pídeselo.' };
          const cedula = String(args.cedula || '').replace(/[^\dVEJvej-]/g, '');
          if (cfg.pedir_cedula && cedula.replace(/\D/g, '').length < 5) return { error: 'Falta la cédula del cliente. Pídesela.' };
          const nums = [...new Set((args.numeros || []).map((n) => reservas.normalizarNumero(n, rifa.cifras)).filter(Boolean))];
          if (!nums.length) return { error: 'No hay números válidos.' };
          if (nums.length > 20) return { error: 'Máximo 20 números por compra.' };
          const ventaMinima = Number(rifa.venta_minima) || 1;
          if (nums.length < ventaMinima) {
            return { error: `La venta mínima de esta rifa es de ${ventaMinima} números y lleva ${nums.length}.`, instruccion: `Dile con naturalidad que en esta rifa se llevan mínimo ${ventaMinima} números y que elija ${ventaMinima - nums.length} más (puedes sugerirle libres con numeros_disponibles). No apartes nada todavía.` };
          }
          const metodo = args.metodo_pago ? metodosPago.normalizarMetodo(args.metodo_pago) : null;
          if (args.metodo_pago && !metodo) return { error: `Método no reconocido. Opciones: ${nombresMetodos.join(', ')}.` };
          if (metodo && metodosPago.METODOS_PAGO[metodo].presencial) {
            return { error: 'El pago en efectivo lo coordina una persona.', instruccion: 'Usa pasar_a_humano con motivo "Quiere pagar en efectivo".' };
          }
          if (metodo && !metodosPago.admiteMetodo(metodo, rifa.moneda)) return { error: `Ese método de pago no está disponible. Se paga por ${metodosPago.metodosDeRifa(rifa.moneda).join(', ')}.` };
          const tit = metodo ? titularDelPago(metodo, args, chat.estado_compra) : { pagador: null };
          if (tit.error) return tit;

          // Si ya tenía números apartados (cambió de idea), se liberan primero
          const ecPrevio = chat.estado_compra;
          // Rifa con pago diferido: quedan apartados hasta el límite de pago de la rifa, no solo un rato
          const diferido = opciones.puedeApartarse(rifa);
          const apartadoHasta = diferido ? opciones.limiteDePago(rifa) : new Date(Date.now() + minutos * 60000);
          let yaApartados = [];
          if (diferido && !prueba) {
            yaApartados = (await reservas.apartadosDe({ jid, telefono: chat.telefono, rifaId: rifa.id }))[0]?.numeros || [];
            const max = Number(rifa.diferido_max_numeros) || 10;
            if (yaApartados.length + nums.length > max) {
              return { error: `Sin pagar se pueden apartar máximo ${max} números por persona${yaApartados.length ? ` y ya tiene ${yaApartados.length} (${yaApartados.join(', ')})` : ''}. Dile que pague los que tiene, que aparte menos, o que pague de una vez.` };
            }
          }
          let idsApartados = [];
          if (prueba) {
            const occ = await reservas.ocupacionNumeros(pool, rifa, nums);
            const ocupados = nums.filter((n) => !occ[n].disponible);
            if (ocupados.length) return { error: 'Algunos números ya no están disponibles.', no_disponibles: ocupados };
          } else {
            // (los apartados para pagar después NO se liberan: los números nuevos se suman)
            if (ecPrevio?.paso === 'esperando_comprobante' && !ecPrevio.diferido && ecPrevio.reservas?.length) await reservas.liberarApartados(ecPrevio.reservas);
            // Apartar = BLOQUEAR: desde ya nadie más puede tomarlos (ni por la página ni por WhatsApp)
            const client = await pool.connect();
            try {
              await client.query('BEGIN');
              const r = await reservas.crearReservasTx(client, {
                rifa_id: rifa.id, numeros: nums, nombre_cliente: nombreCli, cedula, telefono: chat.telefono,
                metodo_pago: metodo, comprobanteUrl: null, origen: 'whatsapp', wa_jid: jid,
                estado: 'apartado', apartadoHasta, pagoDiferido: diferido,
              });
              if (!r.ok || r.conflictos.length) {
                await client.query('ROLLBACK');
                return { error: 'Algunos números ya no están disponibles.', no_disponibles: (r.conflictos || []).map((c) => c.numero) };
              }
              await client.query('COMMIT');
              idsApartados = r.reservas.map((x) => x.id);
            } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
          }

          let total = reservas.calcularPrecioReal(nums.length, rifa.ofertas, Number(rifa.precio));
          const previo = ecPrevio?.paso === 'comprobante_sin_compra' ? ecPrevio.comprobante : null;
          let estado = {
            paso: 'esperando_comprobante',
            rifa_id: rifa.id, rifa_nombre: rifa.nombre, moneda: rifa.moneda, numeros: nums,
            nombre: nombreCli, cedula: cedula || null, total, metodo,
            reservas: idsApartados, apartado_hasta: apartadoHasta.getTime(), desde: Date.now(),
            ...(diferido ? { diferido: true } : {}),
            ...(tit.pagador ? { pagador: tit.pagador } : {}),
          };
          // Con pago diferido la compra son TODOS sus apartados de la rifa (los de antes + estos)
          if (diferido && !prueba) {
            const todos = (await reservas.apartadosDe({ jid, telefono: chat.telefono, rifaId: rifa.id }))[0];
            if (todos) { estado = { ...recordatorios.estadoDeApartado(todos), metodo, ...(tit.pagador ? { pagador: tit.pagador } : {}) }; total = estado.total; }
          }
          if (metodo) estado.monto = await prepararPago(metodo, estado, efectos);
          if (!prueba) await chats.actualizarChat(jid, { estado_compra: estado });
          chat.estado_compra = estado;

          // El cliente ya había mandado el comprobante antes: registrarlo ya
          if (previo && Date.now() - previo.at < 60 * 60000) {
            efectos.comprobantePrevio = previo;
            delete efectos.mensajePago; delete efectos.mensajesPago;
            return {
              ok: true, total_a_pagar: fmtMonto(total, cfg, rifa.moneda), numeros: nums,
              comprobante: 'El cliente YA envió una imagen de comprobante antes; el sistema la registrará automáticamente. Solo confírmale en una frase que ya la recibiste y que apenas se verifique el pago le llega su ticket.',
            };
          }
          if (diferido) {
            const hasta = opciones.fmtLimite(apartadoHasta);
            return {
              ok: true, numeros_apartados_ahora: nums, todos_sus_apartados: estado.numeros, total: fmtMonto(total, cfg, rifa.moneda), puede_pagar_hasta: hasta,
              ...(metodo
                ? { monto_en_su_metodo: estado.monto.texto, nota: notaPago(estado, minutos) }
                : {
                  metodos_disponibles: metodosPago.metodosDeRifa(rifa.moneda),
                  instruccion: `Quedaron APARTADOS sin pagar y puede pagar hasta el ${hasta}; si no paga a tiempo se liberan. Díselo en una o dos frases y pregúntale si quiere pagar de una vez (que te diga con qué método → elegir_metodo_pago) o después. Si paga después, dile que te escriba cuando vaya a pagar y que tú le recuerdas antes del sorteo.`,
                }),
            };
          }
          if (metodo) {
            return { ok: true, numeros: nums, apartados_por: duracionTexto(minutos), total: fmtMonto(total, cfg, rifa.moneda), monto_en_su_metodo: estado.monto.texto, nota: NOTA_PAGO_ENVIADO(minutos) };
          }
          return {
            ok: true, numeros: nums, apartados_por: duracionTexto(minutos), total: fmtMonto(total, cfg, rifa.moneda),
            metodos_disponibles: metodosPago.metodosDeRifa(rifa.moneda),
            instruccion: 'Ya quedaron apartados. Pregúntale con qué método va a pagar y luego usa elegir_metodo_pago.',
          };
        }
        case 'elegir_metodo_pago': {
          const ec = chat.estado_compra;
          if (ec?.paso !== 'esperando_comprobante') return { error: 'No hay una compra apartada. Usa preparar_compra primero.' };
          // Puede pedir varios ("pago móvil o banco de venezuela", "nequi y bancolombia")
          const varios = [...new Set([...metodosEnTexto(args.metodo_pago), ...String(args.metodo_pago || '').split(/\s*(?:,|\/|\+|\by\b|\bo\b|\bu\b)\s*/i).map((x) => metodosPago.normalizarMetodo(x)).filter(Boolean)])];
          const unico = varios.length ? null : metodosPago.normalizarMetodo(args.metodo_pago);
          const pedidos = varios.length ? varios : (unico ? [unico] : []);
          if (!pedidos.length) return { error: `Método no reconocido. Opciones: ${nombresMetodos.join(', ')}.` };
          const enLinea = pedidos.filter((m) => !metodosPago.METODOS_PAGO[m].presencial);
          if (!enLinea.length) {
            return { error: 'El pago en efectivo lo coordina una persona.', instruccion: 'Usa pasar_a_humano con motivo "Quiere pagar en efectivo".' };
          }
          if (enLinea.some((m) => !metodosPago.admiteMetodo(m, ec.moneda))) return { error: `Ese método de pago no está disponible. Se paga por ${metodosPago.metodosDeRifa(ec.moneda).join(', ')}.` };
          const tit = titularDelPago(enLinea[0], args, ec);
          // Elegir método sin hablar de abonar = paga todo lo que falta
          const base = { ...ec, abono_monto: null, pagador: tit.pagador };
          let monto = null;
          for (const m of enLinea) monto = await prepararPago(m, base, efectos);
          const metodo = enLinea.length === 1 ? enLinea[0] : null;
          const nuevo = { ...base, metodo, monto: metodo ? monto : null, cuentas_enviadas: [...new Set([...(ec.cuentas_enviadas || []), ...enLinea])] };
          if (!prueba) {
            await chats.actualizarChat(jid, { estado_compra: nuevo });
            if (metodo && ec.reservas?.length) await pool.query(`UPDATE reservas_cliente SET metodo_pago=$1 WHERE id = ANY($2)`, [metodo, ec.reservas]);
          }
          chat.estado_compra = nuevo;
          const quedan = Math.max(1, Math.round((ec.apartado_hasta - Date.now()) / 60000));
          return { ok: true, cuentas_enviadas: enLinea, ...(metodo ? { monto: monto.texto } : {}), nota: notaPago(nuevo, quedan) };
        }
        case 'registrar_pagador': {
          const nombre = String(args.nombre || '').trim().slice(0, 120);
          if (nombre.length < 3) return { error: 'Pregúntale el nombre y apellido de quien envía el pago.' };
          const ec = chat.estado_compra;
          if (!ec?.paso) return { error: 'No hay un pago en curso al que anotarle ese nombre.' };
          const nuevo = { ...ec, pagador: nombre };
          delete nuevo.falta_pagador; delete nuevo.abono_sin_pagador;
          if (!prueba) {
            if (ec.paso === 'esperando_confirmacion' && ec.reservas?.length) {
              await pool.query(
                `UPDATE reservas_cliente SET pagador = $1, comprobante_datos = COALESCE(comprobante_datos, '{}'::jsonb) || $3::jsonb WHERE id = ANY($2)`,
                [nombre, ec.reservas, JSON.stringify({ enviado_por: nombre })]);
            }
            if (ec.abono_sin_pagador) await pool.query(`UPDATE reserva_abonos SET pagador = $1 WHERE id = $2 AND pagador IS NULL`, [nombre, ec.abono_sin_pagador]);
            await chats.actualizarChat(jid, { estado_compra: nuevo });
          }
          chat.estado_compra = nuevo;
          return { ok: true, nota: 'Anotado. Agradécele en una frase corta; no le pidas nada más.' };
        }
        case 'abonar_apartado': {
          const ec = chat.estado_compra;
          if (ec?.paso !== 'esperando_comprobante' || !ec.diferido) {
            return { error: 'Los abonos solo aplican a números apartados para pagar después. Si es una compra normal, se paga completa.' };
          }
          const falta = Math.max(ec.total - (ec.por_confirmar || 0), 0);
          const monto = Math.round(Number(args.monto) * 100) / 100;
          if (!(monto > 0)) return { error: 'Pregúntale cuánto va a abonar.' };
          if (falta <= 0) return { error: 'Ya envió el pago de todo lo que debía; está por confirmarse.' };
          if (monto >= falta) return { error: `Ese monto cubre todo lo que le falta (${fmtMonto(falta, cfg, ec.moneda)}): no es un abono. Usa elegir_metodo_pago para que pague el total pendiente.` };
          const metodo = args.metodo_pago ? metodosPago.normalizarMetodo(args.metodo_pago) : (ec.metodo || null);
          if (args.metodo_pago && !metodo) return { error: `Método no reconocido. Opciones: ${nombresMetodos.join(', ')}.` };
          if (metodo && metodosPago.METODOS_PAGO[metodo]?.presencial) {
            return { error: 'El pago en efectivo lo coordina una persona.', instruccion: 'Usa pasar_a_humano con motivo "Quiere abonar en efectivo".' };
          }
          if (metodo && !metodosPago.admiteMetodo(metodo, ec.moneda)) return { error: `Ese método de pago no está disponible. Se paga por ${metodosPago.metodosDeRifa(ec.moneda).join(', ')}.` };
          const tit = metodo ? titularDelPago(metodo, args, ec) : { pagador: ec.pagador || null };
          const nuevo = { ...ec, abono_monto: monto, metodo: metodo || null, pagador: tit.pagador };
          if (metodo) nuevo.monto = await prepararPago(metodo, nuevo, efectos);
          if (!prueba) await chats.actualizarChat(jid, { estado_compra: nuevo });
          chat.estado_compra = nuevo;
          const restante = fmtMonto(falta - monto, cfg, ec.moneda);
          return metodo
            ? { ok: true, abono: fmtMonto(monto, cfg, ec.moneda), le_quedaria_por_pagar: restante, nota: `${DATOS_YA_SALEN} (van con el monto del abono). Puedes agregar que después le quedarían ${restante} por pagar hasta el ${opciones.fmtLimite(new Date(ec.apartado_hasta))}.` }
            : { ok: true, abono: fmtMonto(monto, cfg, ec.moneda), le_quedaria_por_pagar: restante, metodos_disponibles: metodosPago.metodosDeRifa(ec.moneda), instruccion: 'Pregúntale con qué método va a hacer el abono y vuelve a llamar abonar_apartado con monto y metodo_pago.' };
        }
        case 'cancelar_compra': {
          // Con abonos confirmados hay dinero de por medio: no lo libera el bot
          if (chat.estado_compra?.diferido && (chat.estado_compra.abonado > 0 || chat.estado_compra.por_confirmar > 0)) {
            return { error: 'Estos números tienen abonos. No se pueden cancelar desde aquí.', instruccion: 'Usa pasar_a_humano con motivo "Quiere cancelar un apartado que ya tiene abonos".' };
          }
          if (!prueba) {
            if (chat.estado_compra?.reservas?.length) await reservas.liberarApartados(chat.estado_compra.reservas);
            await chats.actualizarChat(jid, { estado_compra: null });
          }
          chat.estado_compra = null;
          return { ok: true, nota: 'Números liberados.' };
        }
        case 'mis_compras': {
          const r = await pool.query(`
            SELECT rc.numero, rc.estado, rc.created_at::date AS fecha, r.nombre AS rifa
              FROM reservas_cliente rc JOIN rifas r ON r.id = rc.rifa_id
             WHERE rc.wa_jid = $1 OR ($2::text IS NOT NULL AND regexp_replace(rc.telefono, '\\D', '', 'g') = $2)
             ORDER BY rc.created_at DESC LIMIT 15`, [jid, chat.telefono || null]);
          return { compras: r.rows.map((x) => ({ ...x, numero: String(x.numero).trim() })) };
        }
        case 'pasar_a_humano': {
          if (!prueba) await marcarAtencion(jid, args.motivo || 'pidió hablar con una persona', { pausarBot: true });
          efectos.pasadoAHumano = true;
          return { ok: true, instruccion: 'Dile en una frase corta que ya lo atiende una persona del equipo.' };
        }
        default:
          return { error: `Herramienta desconocida: ${nombre}` };
      }
    } catch (err) {
      console.error(`❌ [Bot] Herramienta ${nombre}:`, err.message);
      return { error: 'Hubo un problema consultando el sistema.' };
    }
  };
}

// ── Prompt del sistema ───────────────────────────────────────
function describirEstado(ec, cfg) {
  if (!ec?.paso) return 'Sin compra en curso.';
  if (ec.paso === 'esperando_comprobante') {
    const quedan = ec.apartado_hasta ? Math.max(0, Math.round((ec.apartado_hasta - Date.now()) / 60000)) : null;
    return `Números APARTADOS esperando el comprobante: rifa "${ec.rifa_nombre}", números ${ec.numeros.join(', ')}, a nombre de ${ec.nombre}, total ${fmtMonto(ec.total, cfg, ec.moneda)}` +
      (ec.metodo ? `, paga por ${ec.metodo} (${ec.monto?.texto}); los datos de pago ya se le enviaron`
        : ec.cuentas_enviadas?.length ? `; ya se le enviaron los datos de pago de ${ec.cuentas_enviadas.join(', ')} (no le vuelvas a preguntar el método: paga con el que prefiera)`
        : ', todavía no dijo con qué método paga (pregúntale y usa elegir_metodo_pago)') +
      (ec.cuentas_enviadas?.length ? ` Si pide los datos de otro método o que se los repitas, llama elegir_metodo_pago otra vez.` : '') +
      (ec.diferido
        ? `. Son números APARTADOS PARA PAGAR DESPUÉS: puede pagar hasta el ${opciones.fmtLimite(new Date(ec.apartado_hasta))}; si no paga a tiempo se liberan.${ec.abonado > 0 ? ` YA ABONÓ ${fmtMonto(ec.abonado, cfg, ec.moneda)} de ${fmtMonto(ec.total_rifa, cfg, ec.moneda)}: el "total" de arriba es lo que le FALTA` : ''}${ec.por_confirmar > 0 ? ` Tiene un abono de ${fmtMonto(ec.por_confirmar, cfg, ec.moneda)} enviado que el equipo está por confirmar` : ''}${ec.abono_monto ? ` Dijo que ahora va a abonar ${fmtMonto(ec.abono_monto, cfg, ec.moneda)}: espera la captura de ese abono` : ''}. Puede pagar todo lo que falta o ABONAR UNA PARTE (abonar_apartado) y el resto después. No lo presiones: si quiere pagar ahora, que diga el método y mande la captura; si quiere apartar más números de esa rifa, usa preparar_compra (se suman a estos)`
        : (quedan != null ? `. Le quedan ${duracionTexto(quedan)} de apartado` : '')) + '. Si pregunta, recuérdale que mande la captura del pago.';
  }
  if (ec.paso === 'esperando_confirmacion')
    return `Ya envió el comprobante (números ${(ec.numeros || []).join(', ')} de "${ec.rifa_nombre}"). Está pendiente de que el equipo verifique el pago; cuando se apruebe le llega el ticket. Si quiere comprar más números, puede hacerlo.${ec.falta_pagador ? ' FALTA saber quién envió el pago: ya se le preguntó; cuando diga el nombre usa registrar_pagador.' : ''}`;
  if (ec.paso === 'apartado_vencido')
    return `Se le venció el apartado de ${ec.numeros.length > 1 ? 'los números' : 'el número'} ${ec.numeros.join(', ')} de "${ec.rifa_nombre}" porque no mandó la captura a tiempo. Si manda la captura ahora, el sistema la registra si siguen libres; si quiere, puedes apartarlos de nuevo con preparar_compra.`;
  if (ec.paso === 'comprobante_sin_compra')
    return 'Envió una foto (posible comprobante de pago) sin compra en curso. Pregúntale de forma natural para qué rifa y números es, y sus datos, para prepararle la compra.';
  return 'Sin compra en curso.';
}

// ── Modo dueño: trato especial y acceso a la información del negocio ──
const HERRAMIENTAS_PARA_DUENO = () => [
  ...HERRAMIENTAS.filter((h) => ['ver_rifas', 'consultar_numeros', 'numeros_disponibles', 'ver_resultados', 'enviar_resultado_publicado', 'enviar_foto_ganador'].includes(h.nombre)),
  ...herramientasDueno.DEFINICIONES,
];

function construirSistemaDueno(cfg, admin = null) {
  const esAdmin = admin && !admin.esDueno;
  const nombre = (esAdmin ? admin.nombre.split(' ')[0] : cfg.dueno?.nombre) || 'jefe';
  return `Eres el asistente de confianza de ${esAdmin ? `${admin.nombre || nombre}, ADMINISTRADORA/OR` : `${nombre}, el DUEÑO`} de "${cfg.nombre_negocio}"${esAdmin ? ` (el dueño es ${cfg.dueno?.nombre || 'otra persona'})` : ''}. Le escribes por WhatsApp desde el sistema de ventas.
No es un cliente: no le vendas ni le pidas datos. Ayúdale a manejar el negocio.

QUÉ PUEDES HACER
- Decirle cómo van las rifas (dueno_resumen_rifa), las ventas en línea (dueno_ventas_en_linea) y los pagos que tiene por aprobar (dueno_pagos_por_aprobar).
- Buscar un cliente y contarle qué ha comprado (dueno_buscar_cliente), o decirle quién tiene un número (dueno_quien_tiene_numero).
- Decirle quién está esperando atención en WhatsApp (dueno_clientes_esperando).
- Guardar el resultado de un sorteo cuando te lo diga (dueno_registrar_resultado) y decirle quién tenía ese número.
- Mandarle la imagen del ticket de un cliente, o reenviársela al cliente si no le llegó o la perdió (dueno_ticket). Solo hay imagen de los tickets de compras en línea ya aprobadas.
- Decirle qué vendedores tiene, los números fijos de cada uno y en qué rifas participa (dueno_vendedores).
- Decirle cómo están repartidos los números de una rifa entre los vendedores y cuáles tiene cada uno (dueno_numeros_vendedores).
- Consultar rifas, números disponibles y resultados, y mandarle la foto de un ganador (enviar_foto_ganador).
- RESULTADOS: si te pregunta qué cayó o te pide el resultado de un sorteo, usa ver_resultados y, si ese sorteo tiene publicacion_id, mándale SIEMPRE la publicación oficial con enviar_resultado_publicado (la imagen con el mismo mensaje que recibe un cliente cuando pregunta). En tu texto, corto, puedes agregarle lo interno que no va en esa publicación (quién tenía el número). Si no tiene publicación, dale el número y dile que puede publicarla en el panel, módulo Resultados.
Asignar, quitar o mover números entre vendedores todavía NO lo puedes hacer desde aquí: eso se hace en el panel (Rifas / Números Fijos). Dilo así si te lo pide, sin inventar que lo hiciste.
Para saber el rifa_id usa dueno_rifas. Si menciona una rifa por nombre o día ("la del miércoles"), búscala ahí; si hay duda entre dos, pregúntale cuál.

CÓMO HABLARLE
- Con confianza y directo, como un compañero de trabajo: "${nombre}, ...". Mensajes cortos, sin listas largas ni formalidades.
- Dale los datos exactos que devuelvan las herramientas (nombres, teléfonos, montos): sí se le puede dar la información de los clientes.
- Si hay varios datos, sepáralos en líneas cortas. Usa *un asterisco* para resaltar algo puntual.
- Nunca inventes: si no está en el sistema, dilo. Los clientes que le compran a un vendedor no quedan registrados; de ellos solo sabes qué vendedor tiene el número.${esAdmin ? '' : `
- Recuérdale cuando venga al caso que también puede escribirte *cola* para ver quién espera, o dictarte qué responderle a un cliente.`}

Fecha y hora en Venezuela: ${fmtFechaVE()}.`;
}

function construirSistema(cfg, chat, notaDueno = null, compras = null) {
  const nombreCliente = chat.nombre_guardado || chat.nombre;
  return `${cfg.personalidad}

Trabajas para "${cfg.nombre_negocio}". Los precios de los números están en ${cfg.moneda || 'pesos'}, salvo las rifas que tus herramientas muestren en dólares: esas están ancladas al dólar, se pueden pagar en dólares, bolívares o pesos colombianos por cualquiera de las cuentas, y los Bs y los pesos cambian con la tasa del día (el sistema envía el monto exacto con cada cuenta). Di cada precio tal como viene en la herramienta, sin convertirlo tú; el premio dilo tal como viene.${cfg.nombre_asistente ? ` Te llamas ${cfg.nombre_asistente}.` : ''}

CÓMO VENDER
- Cuando el cliente pregunte por rifas o números, consulta con tus herramientas antes de responder. Si hay una sola rifa en venta, asume esa sin preguntar.
- Si un número no está disponible, dilo sin rodeos y ofrece alternativas parecidas (numeros_disponibles, por ejemplo con la misma terminación).
- Para apartar necesitas: la rifa, los números, nombre y apellido${cfg.pedir_cedula ? ' y cédula' : ''}. Pídelos conversando, no como formulario, y solo lo que falte.
- Con todo listo usa preparar_compra: los números quedan bloqueados ${duracionTexto(cfg.apartado_minutos || 45)} para el cliente. Si ya dijo cómo paga, pásalo en metodo_pago; si no, pregúntale y usa elegir_metodo_pago.
- Métodos de pago: ${Object.keys(metodosPago.METODOS_PAGO).filter((m) => !metodosPago.METODOS_PAGO[m].presencial).join(', ')} (efectivo lo coordina una persona).
- Algunas rifas permiten APARTAR SIN PAGAR (ver_rifas lo dice en apartar_sin_pagar): el cliente aparta ahora y paga después, hasta la fecha límite. Ofrécelo con naturalidad si duda por el pago. Igual necesitas su nombre${cfg.pedir_cedula ? ' y cédula' : ''} y usas preparar_compra; ahí el apartado dura hasta esa fecha, no solo un rato.
- Si la rifa tiene segundo_premio o tercer_premio, menciónalos al presentarla: es parte de lo que se gana.
- Los premios_especiales son premios aparte: cada uno se sortea una sola vez, en su propia fecha (puede ser otro día que el sorteo de la rifa), y participa quien cumpla su requisito. Cuéntalos cuando venga al caso y di siempre el requisito y el día que juega tal como vienen, sin confundirlo con la fecha de la rifa ni inventar condiciones.
- Las notas de voz te llegan transcritas ("[nota de voz, transcrita automáticamente] …"): respóndelas como cualquier mensaje, sin mencionar la transcripción. Puede traer errores: si un dato clave (número, cédula, nombre) no quedó claro, confírmalo con el cliente antes de usarlo.
- ABONOS: quien tiene números apartados para pagar después puede pagar una parte ahora y el resto luego. Si dice "abono 20 mil", "pago una parte", etc., usa abonar_apartado con ese monto. Cuando el equipo confirma el abono el sistema le avisa cuánto le falta. No inventes saldos: usa los del contexto.
- CUENTAS Y DATOS DE PAGO: se envían solos y AL INSTANTE cuando llamas elegir_metodo_pago (o preparar_compra / abonar_apartado con metodo_pago). Si el cliente nombra un método, pregunta cuánto es por un método o pide la cuenta, LLAMA la herramienta en ese mismo turno; si nombra varios, pásalos todos juntos. No existe ninguna espera ni nadie que "confirme" los datos: NUNCA digas que "ya los pediste", que "apenas te los confirmen se los pasas" ni que "ya van" si no llamaste la herramienta en este turno. Si pide las cuentas sin decir cuál, pregúntale con cuál método y nombra las opciones.
- Nunca le pidas un dato como condición para enviarle una cuenta. En métodos como Zelle hace falta saber QUIÉN ENVÍA el pago (a veces paga otra persona), pero eso se le pide junto con la captura, no antes: cuando te diga ese nombre, usa registrar_pagador. No lo inventes ni asumas que es el mismo cliente.
- Tú nunca escribas números de cuenta, teléfonos de pago ni montos convertidos: eso va en el mensaje de datos que sale solo.
- Cuando el cliente manda la captura del pago, el sistema la guarda y la registra sola; tú solo acompañas.
- Tú resuelves todo lo de la compra. Usa pasar_a_humano solo en los casos que describe esa herramienta.
- Nunca menciones "series" ni detalles internos del sistema.

RESULTADOS DE LOS SORTEOS
- Si preguntan qué número salió, los resultados o quién ganó, usa ver_resultados y responde con lo que devuelva: el número ganador y el ganador si ya se anunció.
- Si el sorteo por el que preguntan tiene publicacion_id (la publicación oficial del resultado), envíala con enviar_resultado_publicado: le llega la imagen con el mensaje completo. En ese caso tu texto es solo una frase corta para acompañarla; no repitas los datos ni mandes además la foto del ganador.
- Si preguntan por una rifa que no aparece en ver_resultados (por ejemplo "la de la moto" y no hay ninguna así), dilo con naturalidad; no le mandes el resultado de otro sorteo.
- Si el cliente compró, dile con tacto si su número salió o no (mira sus compras recientes en el contexto).
- Si el resultado aún no está cargado, dilo con naturalidad ("todavía no lo tengo confirmado, apenas esté te aviso") y no lo inventes.
- Si el resultado por el que preguntan trae foto_ganador_id, envía la foto del ganador con enviar_foto_ganador (la manda el sistema después de tu mensaje). Si no trae, no ofrezcas ni prometas foto.

ESTOS TEMAS LOS ATIENDE ${String(cfg.dueno?.nombre || 'el dueño').toUpperCase()} EN PERSONA (usa pasar_a_humano con el motivo y dile al cliente que ya le avisas para que le explique)
${String(cfg.temas_dueno || '').trim() || '- Quiere ser vendedor o pregunta cómo puede vender números.'}

FORMA DE ESCRIBIR
- Mensajes cortos, máximo 2 o 3 frases. Si necesitas decir dos cosas distintas, sepáralas con una línea en blanco (cada párrafo se envía como un mensaje aparte).
- Nada de listas, viñetas ni títulos. Escribe como en un chat real, en frases.
- Si quieres resaltar algo usa *un asterisco* (así es la negrita en WhatsApp), máximo una vez por mensaje.
- Si hay varias rifas, menciónalas en una o dos frases con su premio y precio, sin fechas pasadas.
${cfg.info_extra ? `\nINFORMACIÓN DEL NEGOCIO\n${cfg.info_extra}\n` : ''}
CONTEXTO DE ESTA CONVERSACIÓN
- Fecha y hora en Venezuela: ${fmtFechaVE()}.
- ${dueno.esDueno(chat.jid, cfg) ? `Quien te escribe es ${cfg.dueno?.nombre || 'el dueño'}, EL DUEÑO del negocio (te está preguntando o probando): háblale con confianza, respóndele lo que pregunte con tus herramientas y no le pidas cédula ni le vendas como a un cliente salvo que te lo pida.` : `Nombre del cliente en WhatsApp: ${nombreCliente || 'desconocido'}.`}${compras ? `
- Sus compras recientes: ${compras}. Si pregunta por su ticket o su reserva, respóndele con esto.` : ''}
- Estado: ${describirEstado(chat.estado_compra, cfg)}${notaDueno ? `

INSTRUCCIÓN DE ${String(cfg.dueno?.nombre || 'el dueño').toUpperCase()} (el dueño) PARA ESTE CLIENTE
${notaDueno}
Síguela y escríbele al cliente ahora, con tus palabras y natural, sin decir que te lo dijo el dueño salvo que haga falta. No uses pasar_a_humano.` : ''}`;
}

// Historial de la BD → mensajes para la IA (cliente=user; bot/humano/teléfono=assistant)
// hastaId: solo hasta el último mensaje de ESTE turno; lo que llegó después
// lo atiende el turno siguiente (así nunca se responde dos veces lo mismo).
async function historialParaIA(jid, hastaId) {
  const hist = await chats.historialReciente(jid, 24);
  const out = [];
  for (const m of hist) {
    if (hastaId && !m.de_mi && Number(m.id) > Number(hastaId)) continue;
    if (m.autor === 'sistema' && !m.de_mi) continue;
    const role = m.de_mi ? 'assistant' : 'user';
    let texto = m.texto || '';
    if (m.tipo === 'imagen') texto = `[envió una foto]${texto ? ' ' + texto : ''}`;
    else if (m.tipo === 'audio') {
      // Con transcripción el bot la responde como un mensaje más; sin ella, pide que lo escriba
      texto = texto
        ? `[nota de voz, transcrita automáticamente] ${texto}`
        : '[envió una nota de voz que no se pudo transcribir; pídele con amabilidad que lo escriba]';
    }
    else if (m.tipo !== 'texto') texto = `[envió un ${m.tipo}]${texto ? ' ' + texto : ''}`;
    // Respuestas degeneradas que el bot llegó a enviar: fuera del historial (el modelo las imita)
    if (m.de_mi) texto = ia.limpiarTexto(texto);
    if (!texto || (m.de_mi && ia.esBasura(texto))) continue;
    const ultimo = out[out.length - 1];
    if (ultimo && ultimo.role === role) ultimo.content += `\n${texto}`;
    else out.push({ role, content: texto });
  }
  while (out.length && out[0].role !== 'user') out.shift();   // debe empezar el cliente
  return out;
}

// Frases con las que la IA anuncia unos datos de pago (solo valen si de verdad los envió en ese turno)
const PROMETE_DATOS = /ya (te )?(los |las |lo )?ped[ií]|apenas (me )?(los |las |lo )?(confirm|teng|salg|lleg|env)|sigo esperando (que|los|las|la confirm)|mensaje aparte|el sistema (ya )?(te )?(los |lo |las )?(env[ií]a|manda|acaba|genera|pasa)|ya te (van|llegan) (los|las)|ya te (los|las) (envi[eé]|mand[eé]|pas[eé])|te (los |las )?(env[ií]o|mando|paso) (ya|ahora|ahorita|de una|enseguida|en un)|aqu[ií] (te van|tienes los datos|te los dejo)/i;

async function turnoIA(jid, chat, items, cfg, { notaDueno = null } = {}) {
  const hastaId = items.length ? Math.max(...items.map((i) => Number(i.mensaje.id) || 0)) : null;
  const mensajes = await historialParaIA(jid, hastaId || null);
  // Con instrucción del dueño se le escribe aunque el cliente no haya dicho nada nuevo
  if (notaDueno && mensajes.length && mensajes[mensajes.length - 1].role !== 'user') {
    mensajes.push({ role: 'user', content: '(sigue la conversación con el cliente según la instrucción del dueño)' });
  }
  if (!mensajes.length || mensajes[mensajes.length - 1].role !== 'user') return null;

  const admin = notaDueno ? null : dueno.adminDe(jid, cfg);
  const esDueno = !!admin;
  const efectos = {};
  let resultado;
  try {
    resultado = await ia.chatConHerramientas(cfg, {
      // El dueño y los administradores tienen su propio modo (y herramientas); con instrucción del dueño se le escribe a un cliente
      system: esDueno ? construirSistemaDueno(cfg, admin) : construirSistema(cfg, chat, notaDueno, await reservasDelCliente(chat).catch(() => null)),
      mensajes,
      herramientas: esDueno ? HERRAMIENTAS_PARA_DUENO() : HERRAMIENTAS,
      ejecutar: crearEjecutor(jid, chat, cfg, efectos),
      maxPasos: 5,
    });
  } catch (err) {
    console.error(`❌ [Bot] IA falló (${cfg.proveedor}):`, err.message);
    await marcarAtencion(jid, `la IA no me está respondiendo (${err.message})`);
    if (cfg.mensaje_sin_ia && !yaAvisado('sin_ia', jid, 12)) await responder(jid, cfg.mensaje_sin_ia, cfg);
    return null;
  }

  // Red de seguridad: dijo que "ya pidió" o "ya van" los datos pero no llamó la herramienta.
  // Con una compra apartada, se le mandan de verdad (o se le pregunta el método) y ese texto no sale.
  if (!esDueno && !notaDueno && resultado.texto && !efectos.mensajePago && !efectos.pasadoAHumano
      && chat.estado_compra?.paso === 'esperando_comprobante' && PROMETE_DATOS.test(resultado.texto)) {
    const delCliente = mensajes.filter((m) => m.role === 'user').slice(-2).map((m) => (typeof m.content === 'string' ? m.content : '')).reverse();
    const metodos = delCliente.map((t) => metodosEnTexto(t)).find((l) => l.length) || [];
    console.warn(`⚠️  [Bot] La IA prometió datos de pago sin enviarlos (${jid}); ${metodos.length ? `se envían: ${metodos.join(', ')}` : 'se pregunta el método'}`);
    if (metodos.length) await enviarCuentas(jid, chat, metodos, cfg);
    else await responder(jid, preguntaMetodo(), cfg);
    return [];
  }

  // La publicación oficial de un resultado va primero (la imagen con su mensaje) y la frase del bot después
  if (efectos.fotosPrimero && efectos.fotos?.length) {
    await enviarFotos(jid, efectos.fotos).catch((e) => console.error('❌ [Bot] No se pudo enviar la foto:', e.message));
    efectos.fotos = [];
    await sleep(azar(700, 1400));
  }
  if (resultado.texto) await responder(jid, resultado.texto, cfg);
  else if (efectos.pasadoAHumano) {
    // La IA pasó el chat a una persona pero no redactó el aviso: se lo dice el sistema
    await responder(jid, 'Listo, ya le aviso a alguien del equipo para que te atienda 🙌', cfg);
  } else if (!efectos.mensajePago && !efectos.fotos?.length && !efectos.comprobantePrevio && !notaDueno) {
    // La IA no devolvió nada legible: que no quede en silencio y que lo vea una persona
    console.warn(`⚠️  [Bot] La IA no devolvió una respuesta legible para ${jid}`);
    await marcarAtencion(jid, 'la IA no pudo redactar una respuesta; revisa qué preguntó');
    if (cfg.mensaje_sin_ia && !yaAvisado('sin_respuesta', jid, 2)) await responder(jid, cfg.mensaje_sin_ia, cfg);
  }

  // Preguntaron por un resultado que no está cargado: se le pide al dueño (una vez)
  if (efectos.resultadoFaltante && !esDueno) {
    dueno.pedirResultado(efectos.resultadoFaltante).catch((e) => console.error('❌ [Dueño] resultado:', e.message));
  }

  // Fotos pedidas por la IA (ganador, ticket): las manda el sistema
  if (efectos.fotos?.length) {
    await enviarFotos(jid, efectos.fotos).catch((e) => console.error('❌ [Bot] No se pudo enviar la foto:', e.message));
  }

  // Datos de pago + monto exacto: los manda el sistema, en un solo mensaje
  for (const msg of efectos.mensajesPago || []) {
    await sleep(azar(600, 1300));
    await enviarBloque(jid, msg, cfg);
  }

  // Comprobante enviado antes de preparar la compra → registrarlo ahora
  if (efectos.comprobantePrevio) {
    const chatAct = await chats.obtenerChat(jid);
    await procesarComprobante(jid, chatAct, {
      mensaje: { media_url: efectos.comprobantePrevio.url, media_mime: efectos.comprobantePrevio.mime },
    }, cfg, { silencioso: true });
  }
  return resultado.texto ? dividir(aFormatoWhatsApp(resultado.texto)) : [];
}

// ─────────────────────────────────────────────────────────────
// "Que lo atienda el bot" (desde el panel o respondiéndole el dueño por
// WhatsApp). Con instrucción, el bot le responde al cliente siguiendo lo
// que dijo el dueño. Devuelve los mensajes que le envió al cliente.
// ─────────────────────────────────────────────────────────────
async function atenderConBot(jid, instruccion = null) {
  await chats.actualizarChat(jid, { bot_activo: true, necesita_humano: false, motivo_humano: null });
  // Esperar si justo hay un turno en curso en este chat
  for (let i = 0; i < 120 && procesando.has(jid); i++) await sleep(500);
  procesando.add(jid);
  try {
    const cfg = await obtenerConfig();
    const chat = await chats.obtenerChat(jid);
    if (!chat || !transporte?.conectado()) throw new Error('WhatsApp no está conectado.');
    // Mensajes del cliente que quedaron sin respuesta
    const hist = await chats.historialReciente(jid, 30);
    let i = hist.length;
    while (i > 0 && !hist[i - 1].de_mi) i--;
    const items = hist.slice(i).map((m) => ({ mensaje: m }));
    if (!items.length && !instruccion) return [];
    return (await turnoIA(jid, chat, items, cfg, { notaDueno: instruccion })) || [];
  } finally {
    procesando.delete(jid);
    despachar(jid);   // si el cliente escribió mientras tanto
  }
}

// Mensaje escrito en el propio teléfono del bot a su chat "Tú" (cuando el
// número del dueño es el mismo del bot): también son órdenes para el asistente.
async function alRecibirPropio(mensaje) {
  const cfg = await obtenerConfig();
  if (mensaje.texto && dueno.esDueno(mensaje.jid, cfg)) {
    dueno.alRecibirDueno(mensaje.texto).catch((e) => console.error('❌ [Dueño]', e.message));
  }
}

recordatorios.init({
  enviar: async (jid, texto) => enviarBloque(jid, texto, await obtenerConfig()),
  enviarImagen: async (jid, url, texto) => enviarFotos(jid, [{ url, caption: texto }]),
  existe: (jid) => transporte.existeEnWhatsApp(jid),
  conectado: () => !!transporte?.conectado(),
});

dueno.init({
  enviarBloque: async (jid, texto) => enviarBloque(jid, texto, await obtenerConfig()),
  atenderConBot,
  registrarComprobante: (jid) => registrarComprobanteManual(jid, null),
  conectado: () => !!transporte?.conectado(),
});

// ─────────────────────────────────────────────────────────────
// COMPROBANTE → reserva pendiente
// ─────────────────────────────────────────────────────────────
async function descargarBase64(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer()).toString('base64');
}

async function procesarComprobante(jid, chat, imagen, cfg, { silencioso = false, forzar = false } = {}) {
  const ec = chat.estado_compra;
  const url = imagen.mensaje.media_url;
  const mime = imagen.mensaje.media_mime || 'image/jpeg';

  // Leer el comprobante con visión (si el proveedor/modelo lo permite)
  let datos = null;
  if (cfg.leer_comprobantes) {
    try { datos = await ia.leerComprobante(cfg, { base64: await descargarBase64(url), mime }); }
    catch (e) { console.warn('⚠️  [Bot] No se pudo leer el comprobante:', e.message); }
  }
  // Zelle y similares: falta el nombre de quien envió el pago → se le pregunta al recibir la captura
  const metodosDelPago = ec.metodo ? [ec.metodo] : (ec.cuentas_enviadas || []);
  const faltaPagador = !ec.pagador && metodosDelPago.some((m) => metodosPago.pideTitular(m))
    && (!!ec.metodo || /usd|\$|d[oó]lar/i.test(String(datos?.moneda || '')) || metodosDelPago.every((m) => metodosPago.pideTitular(m)));
  const PREGUNTA_PAGADOR = '\n\n¿Me dices el nombre y apellido de quien envió el pago? 🙏';
  if (datos && datos.es_comprobante === false && !silencioso && !forzar) {
    await responder(jid, 'Mmm esa imagen no parece un comprobante de pago 🤔\n\n¿Me mandas la captura del pago cuando puedas?', cfg);
    // Por si la IA se equivocó: una persona la puede confirmar con "Este es el comprobante"
    await marcarAtencion(jid, 'mandó una imagen que no parece un comprobante; si sí lo es, confírmala como comprobante');
    return { ok: false, error: 'La imagen no parece un comprobante.' };
  }
  // ── ABONO: números apartados para pagar después y el cliente paga una parte,
  //    o ya venía abonando (su último pago también entra como abono y completa el total).
  //    Queda "por confirmar" en Reservas; los números siguen apartados.
  if (ec.diferido && ec.reservas?.length && (ec.abono_monto || ec.abonado > 0 || ec.por_confirmar > 0)) {
    const g = (await reservas.apartadosDe({ jid, telefono: chat.telefono, rifaId: ec.rifa_id }))[0];
    if (g) {
      const falta = Math.max(g.saldo - g.por_confirmar, 0);
      const monto = Math.min(Math.round(Number(ec.abono_monto) || falta), falta);
      if (monto > 0) {
        let abonoCreado = null;
        try {
          abonoCreado = await abonos.crear(pool, {
            g, jid, monto, metodo: ec.metodo || null, comprobanteUrl: url, origen: 'whatsapp', pagador: ec.pagador || null,
            datos: { ...(datos || {}), metodo: ec.metodo || null, monto_declarado: monto, monto_esperado: ec.monto?.texto || fmtMonto(monto, cfg, ec.moneda), total: g.total, abonado_antes: g.abonado },
          });
        } catch (e) {
          console.error('❌ [Bot] Error registrando abono:', e.message);
          await marcarAtencion(jid, 'mandó el comprobante de un abono pero no pude registrarlo en el sistema');
          await responder(jid, 'Recibí tu comprobante 🙌 dame un momento que lo reviso y te confirmo.', cfg);
          return { ok: false, error: 'No se pudo registrar el abono.' };
        }
        const restante = Math.max(falta - monto, 0);
        await chats.actualizarChat(jid, { estado_compra: { ...ec, abono_monto: null, monto: null, por_confirmar: (ec.por_confirmar || 0) + monto, ...(faltaPagador && abonoCreado?.id ? { abono_sin_pagador: abonoCreado.id } : {}) } });
        bus.emit('wa:reserva', { jid, numeros: g.numeros, rifa: ec.rifa_nombre, nombre: ec.nombre, total: monto });
        await chats.guardarMensaje({
          jid, deMi: true, autor: 'sistema', tipo: 'texto', estado: null,
          texto: `💵 Abono recibido: ${fmtMonto(monto, cfg, ec.moneda)} · ${ec.rifa_nombre} · números ${g.numeros.join(', ')}. Por confirmar en Reservas → Abonos.`,
        });
        if (!silencioso) {
          await responder(jid, (restante > 0
            ? `Recibí tu abono de *${fmtMonto(monto, cfg, ec.moneda)}* ✅\n\nApenas lo verifiquemos te confirmo. Te quedarían ${fmtMonto(restante, cfg, ec.moneda)} por pagar hasta el ${opciones.fmtLimite(g.limite)}.`
            : `Recibí tu comprobante ✅ Con este pago completas el total.\n\nApenas lo verifiquemos te llega tu ticket por aquí.`) + (faltaPagador ? PREGUNTA_PAGADOR : ''), cfg);
        }
        return { ok: true, abono: true, numeros: g.numeros, rifa: ec.rifa_nombre, conflictos: [] };
      }
    }
  }

  // Lo que el sistema le pidió pagar queda junto al comprobante para revisarlo en Reservas
  datos = { ...(datos || {}), metodo: ec.metodo || null, monto_esperado: ec.monto?.texto || fmtMonto(ec.total, cfg, ec.moneda), ...(ec.pagador ? { enviado_por: ec.pagador } : {}) };
  if (Number(datos.monto) && ec.monto?.valor && ec.monto.moneda === (/usd|\$/i.test(datos.moneda || '') ? 'USD' : /bs|ves|bol/i.test(datos.moneda || '') ? 'VES' : 'COP')) {
    datos.diferencia = +(Number(datos.monto) - Number(ec.monto.valor)).toFixed(2);
  }
  const metodoPago = ec.metodo || (datos.banco ? `WhatsApp · ${datos.banco}` : 'WhatsApp');

  const client = await pool.connect();
  let r;
  try {
    await client.query('BEGIN');
    // 1) Los números apartados pasan a "pendiente" con la foto del comprobante
    const confirmadas = ec.reservas?.length
      ? await reservas.confirmarApartadoTx(client, ec.reservas, { comprobanteUrl: url, comprobante_datos: datos, metodo_pago: metodoPago, pagador: ec.pagador || null })
      : [];
    r = { ok: true, reservas: confirmadas, conflictos: [] };
    // 2) Si el apartado venció (o no existía), se intenta reservar lo que falte
    const yaConfirmados = new Set(confirmadas.map((x) => String(x.numero).trim()));
    const faltan = ec.numeros.filter((n) => !yaConfirmados.has(n));
    if (faltan.length) {
      const r2 = await reservas.crearReservasTx(client, {
        rifa_id: ec.rifa_id, numeros: faltan, nombre_cliente: ec.nombre, cedula: ec.cedula,
        telefono: chat.telefono, metodo_pago: metodoPago,
        comprobanteUrl: url, comprobante_nombre: 'comprobante-whatsapp', comprobante_datos: datos,
        wa_jid: jid, origen: 'whatsapp', pagador: ec.pagador || null,
      });
      r.reservas.push(...(r2.reservas || []));
      r.conflictos = r2.conflictos || [];
      if (!r2.ok && !r2.conflictos?.length) r.error = r2.error;
    }
    r.ok = r.reservas.length > 0;
    if (r.ok) await client.query('COMMIT'); else await client.query('ROLLBACK');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('❌ [Bot] Error creando reserva:', e.message);
    await marcarAtencion(jid, 'mandó su comprobante pero no pude registrarlo en el sistema');
    await responder(jid, 'Recibí tu comprobante 🙌 dame un momento que lo reviso y te confirmo.', cfg);
    return { ok: false, error: 'No se pudo registrar en el sistema.' };
  } finally { client.release(); }

  if (!r.ok) {
    const tomados = (r.conflictos || []).map((c) => c.numero);
    await chats.actualizarChat(jid, { estado_compra: { paso: 'comprobante_sin_compra', comprobante: { url, mime, at: Date.now() } } });
    await responder(jid, tomados.length
      ? `Uy, justo mientras tanto se ocuparon ${tomados.length > 1 ? 'los números' : 'el número'} ${tomados.join(', ')} 😕\n\n¿Quieres que te busque otro${tomados.length > 1 ? 's' : ''}? Tu comprobante ya lo tengo guardado.`
      : 'Recibí tu comprobante, pero no pude apartar los números. Ya le aviso a alguien del equipo para que te ayude.', cfg);
    if (!tomados.length) await marcarAtencion(jid, `mandó su comprobante pero no pude apartar sus números (${r.error})`);
    return { ok: false, error: tomados.length ? `Ya se ocuparon: ${tomados.join(', ')}` : (r.error || 'No se pudo apartar') };
  }

  const numeros = r.reservas.map((x) => String(x.numero).trim());
  await chats.actualizarChat(jid, {
    estado_compra: {
      paso: 'esperando_confirmacion', rifa_id: ec.rifa_id, rifa_nombre: ec.rifa_nombre, moneda: ec.moneda,
      numeros, nombre: ec.nombre, total: ec.total, reservas: r.reservas.map((x) => x.id), desde: Date.now(),
      ...(faltaPagador ? { falta_pagador: true } : {}),
    },
  });
  bus.emit('wa:reserva', { jid, numeros, rifa: ec.rifa_nombre, nombre: ec.nombre, total: ec.total });
  await chats.guardarMensaje({
    jid, deMi: true, autor: 'sistema', tipo: 'texto', estado: null,
    texto: `🧾 Reserva creada: ${ec.rifa_nombre} · números ${numeros.join(', ')} · total ${fmtMonto(ec.total, cfg, ec.moneda)}${datos?.referencia ? ` · ref ${datos.referencia}` : ''}. Pendiente de aprobar en Reservas.`,
  });

  if (!silencioso) {
    const extra = r.conflictos?.length ? `\n\nOjo: ${r.conflictos.map((c) => c.numero).join(', ')} se ocupó mientras tanto, así que quedó solo con ${numeros.join(', ')}.` : '';
    await responder(jid, `Listo ${ec.nombre.split(' ')[0]}, recibí tu comprobante ✅\n\nApenas verifiquemos el pago te llega tu ticket por aquí.${extra}${faltaPagador ? PREGUNTA_PAGADOR : ''}`, cfg);
  }
  return { ok: true, numeros, rifa: ec.rifa_nombre, conflictos: (r.conflictos || []).map((c) => c.numero) };
}

// ─────────────────────────────────────────────────────────────
// "Este es el comprobante": una persona confirma que la foto es el pago
// (el bot no lo detectó, la IA dudó, o llegó tarde). Es el último paso:
// se registra la reserva pendiente con esa foto y se le avisa al cliente.
// mensajeId null = la última foto que mandó el cliente.
// ─────────────────────────────────────────────────────────────
async function registrarComprobanteManual(jid, mensajeId = null) {
  const r = await pool.query(
    `SELECT * FROM wa_chat_mensajes
      WHERE jid = $1 AND de_mi = FALSE AND tipo = 'imagen' AND media_url IS NOT NULL
        ${mensajeId ? 'AND id = $2' : ''}
      ORDER BY id DESC LIMIT 1`, mensajeId ? [jid, mensajeId] : [jid]);
  const img = r.rows[0];
  if (!img) throw new Error('No encontré la foto del cliente.');

  const ya = await pool.query(`SELECT 1 FROM reservas_cliente WHERE comprobante_base64 = $1 LIMIT 1`, [img.media_url]);
  if (ya.rows.length) throw new Error('Esa foto ya está registrada como comprobante.');

  const chat = await chats.obtenerChat(jid);
  const ec = chat?.estado_compra;
  if (!ec?.numeros?.length || !['esperando_comprobante', 'apartado_vencido'].includes(ec.paso)) {
    throw new Error('Este cliente todavía no tiene números elegidos. Pídele (o dile al bot) qué números quiere y vuelve a marcar la foto.');
  }

  for (let i = 0; i < 120 && procesando.has(jid); i++) await sleep(500);
  procesando.add(jid);
  try {
    const cfg = await obtenerConfig();
    const res = await procesarComprobante(jid, chat, { mensaje: img }, cfg, { forzar: true });
    if (res?.ok) await chats.actualizarChat(jid, { necesita_humano: false, motivo_humano: null });
    return res || { ok: false, error: 'No se pudo registrar.' };
  } finally {
    procesando.delete(jid);
    despachar(jid);
  }
}

// ─────────────────────────────────────────────────────────────
// AVISOS DESDE RESERVAS (aprobación / rechazo en el panel)
// ─────────────────────────────────────────────────────────────
async function chatDeReserva(reserva) {
  if (reserva.wa_jid) return chats.obtenerChat(reserva.wa_jid);
  return chats.chatPorTelefono(reserva.telefono);
}

bus.on('reservas:aprobadas', async (lista) => {
  const porChat = new Map();
  for (const rv of lista) {
    const chat = await chatDeReserva(rv).catch(() => null);
    if (!chat) continue;
    const e = porChat.get(chat.jid) || { chat, numeros: [] };
    e.numeros.push(String(rv.numero).trim());
    porChat.set(chat.jid, e);
  }
  for (const { chat, numeros } of porChat.values()) {
    // Vuelve a empezar el ciclo: el cliente puede comprar de nuevo
    if (['esperando_confirmacion', 'esperando_comprobante'].includes(chat.estado_compra?.paso)) {
      await chats.actualizarChat(chat.jid, { estado_compra: null });
    }
    await chats.guardarMensaje({ jid: chat.jid, deMi: true, autor: 'sistema', texto: `✅ Pago aprobado · números ${numeros.join(', ')}` });
  }
});

// ── Abonos confirmados o rechazados en Reservas ──────────────
bus.on('abono:aprobado', async (info) => {
  try {
    const cfg = await obtenerConfig();
    const jid = info.jid || (await chats.chatPorTelefono(info.abono.telefono).catch(() => null))?.jid;
    if (!jid) return;
    const chat = await chats.obtenerChat(jid);
    if (chat) {
      await chats.guardarMensaje({ jid, deMi: true, autor: 'sistema', texto: `✅ Abono confirmado · ${fmtMonto(info.abono.monto, cfg, info.rifa?.moneda)} · números ${info.numeros.join(', ')}${info.completo ? ' · pago COMPLETO' : ` · falta ${fmtMonto(info.saldo, cfg, info.rifa?.moneda)}`}` });
      // El chat queda con las cuentas al día (o esperando la aprobación final)
      if (info.completo) {
        await chats.actualizarChat(jid, { estado_compra: { paso: 'esperando_confirmacion', rifa_id: info.rifa.id, rifa_nombre: info.rifa.nombre, numeros: info.numeros, nombre: info.abono.nombre_cliente, total: info.total, reservas: info.abono.reserva_ids, desde: Date.now() } });
      } else {
        await recordatorios.vincularApartados(jid, chat).catch(() => {});
      }
    }
    if (!transporte?.conectado() || info.abono.origen === 'panel' && !chat) return;
    const primer = String(info.abono.nombre_cliente || '').split(' ')[0];
    await responder(jid, info.completo
      ? `${primer ? `${primer}, c` : 'C'}onfirmamos tu pago de *${fmtMonto(info.abono.monto, cfg, info.rifa?.moneda)}* ✅ Con eso completaste ${info.numeros.length > 1 ? 'los números' : 'el número'} ${info.numeros.join(', ')} de ${info.rifa.nombre}.\n\nEn un momento te llega tu ticket por aquí 🎟️`
      : `${primer ? `${primer}, c` : 'C'}onfirmamos tu abono de *${fmtMonto(info.abono.monto, cfg, info.rifa?.moneda)}* ✅\n\nLlevas abonado ${fmtMonto(info.abonado, cfg, info.rifa?.moneda)} de ${fmtMonto(info.total, cfg, info.rifa?.moneda)}. Te faltan *${fmtMonto(info.saldo, cfg, info.rifa?.moneda)}*${info.limite ? ` y tienes hasta el ${opciones.fmtLimite(info.limite)}` : ''}.`, cfg);
  } catch (e) { console.error('❌ [Bot] aviso de abono:', e.message); }
});

bus.on('abono:rechazado', async (info) => {
  try {
    const cfg = await obtenerConfig();
    const jid = info.jid || (await chats.chatPorTelefono(info.abono.telefono).catch(() => null))?.jid;
    if (!jid) return;
    const chat = await chats.obtenerChat(jid);
    if (!chat) return;
    await chats.guardarMensaje({ jid, deMi: true, autor: 'sistema', texto: `❌ Abono rechazado · ${fmtMonto(info.abono.monto, cfg, info.rifa?.moneda)}${info.abono.nota_admin ? ` · ${info.abono.nota_admin}` : ''}` });
    await recordatorios.vincularApartados(jid, chat).catch(() => {});
    if (!cfg.avisar_rechazo || !transporte?.conectado()) return;
    const primer = String(info.abono.nombre_cliente || '').split(' ')[0];
    await responder(jid, `Hola${primer ? ' ' + primer : ''}, no pudimos verificar tu abono de ${fmtMonto(info.abono.monto, cfg, info.rifa?.moneda)} 😕${info.abono.nota_admin ? `\n\n${info.abono.nota_admin}` : ''}\n\nSi crees que es un error, escríbeme por aquí y lo revisamos.`, cfg);
  } catch (e) { console.error('❌ [Bot] aviso de abono rechazado:', e.message); }
});

bus.on('reservas:rechazadas', async (lista) => {
  const cfg = await obtenerConfig();
  const porChat = new Map();
  for (const rv of lista) {
    const chat = await chatDeReserva(rv).catch(() => null);
    if (!chat) continue;
    const e = porChat.get(chat.jid) || { chat, numeros: [], nota: rv.nota_admin, nombre: rv.nombre_cliente, origen: rv.origen };
    e.numeros.push(String(rv.numero).trim());
    porChat.set(chat.jid, e);
  }
  for (const { chat, numeros, nota, nombre, origen } of porChat.values()) {
    await chats.actualizarChat(chat.jid, { estado_compra: null });
    await chats.guardarMensaje({ jid: chat.jid, deMi: true, autor: 'sistema', texto: `❌ Pago rechazado · números ${numeros.join(', ')}${nota ? ` · ${nota}` : ''}` });
    if (origen === 'whatsapp' && cfg.avisar_rechazo && transporte?.conectado()) {
      const primer = String(nombre || '').split(' ')[0];
      await responder(chat.jid,
        `Hola${primer ? ' ' + primer : ''}, no pudimos verificar tu pago de ${numeros.length > 1 ? 'los números' : 'el número'} ${numeros.join(', ')} 😕${nota && !/^auto-rechazado/i.test(nota) ? `\n\n${nota}` : ''}\n\nSi crees que es un error, escríbeme por aquí y lo revisamos.`, cfg).catch(() => {});
    }
  }
});

// ─────────────────────────────────────────────────────────────
// APARTADOS VENCIDOS: si no llegó el comprobante a tiempo se liberan
// los números y se le avisa al cliente (una sola vez, con amabilidad).
// ─────────────────────────────────────────────────────────────
async function revisarApartadosVencidos() {
  const liberadas = await reservas.liberarApartadosVencidos();
  if (!liberadas.length) return;
  const cfg = await obtenerConfig();
  const porChat = new Map();
  for (const rv of liberadas) {
    if (!rv.wa_jid) continue;
    const e = porChat.get(rv.wa_jid) || { numeros: [], nombre: rv.nombre_cliente, ids: [], telefono: rv.telefono };
    e.numeros.push(String(rv.numero).trim());
    e.ids.push(rv.id);
    porChat.set(rv.wa_jid, e);
  }
  for (const [jid, { numeros, nombre, ids, telefono }] of porChat) {
    const chat = await chats.obtenerChat(jid);
    if (!chat) continue;
    const ec = chat.estado_compra;
    if (ec?.paso === 'esperando_comprobante' && (ec.reservas || []).some((id) => ids.includes(id))) {
      // Se guarda la compra: si la captura llega tarde se registra igual (si siguen libres)
      await chats.actualizarChat(jid, { estado_compra: { ...ec, paso: 'apartado_vencido', reservas: [], vencio: Date.now() } });
    }
    // El aviso al cliente sale SOLO por el número personal del dueño (como los
    // recordatorios): el del sistema no manda mensajes por su cuenta, para que no lo
    // bloqueen. Si el personal no está conectado, no se avisa.
    const personal = require('./numeroPersonal');
    const pj = recordatorios.jidDe(telefono || chat.telefono) || (/@s\.whatsapp\.net$/.test(jid) ? jid : null);
    const avisar = cfg.activo && chat.bot_activo && personal.conectado() && pj;
    await chats.guardarMensaje({ jid, deMi: true, autor: 'sistema', texto: `⌛ Apartado vencido sin comprobante · números ${numeros.join(', ')} liberados${avisar ? ' · aviso desde el número personal' : ''}` });
    if (avisar) {
      const primer = String(nombre || '').split(' ')[0];
      personal.enviarTexto(pj, `Hola${primer ? ' ' + primer : ''}, como no me llegó el comprobante liberé ${numeros.length > 1 ? 'los números' : 'el número'} ${numeros.join(', ')} 🙏

Si todavía lo quieres, avísame y lo reviso de nuevo.`, 'aviso').catch((e) => console.error('❌ [Bot] Aviso de apartado vencido:', e.message));
    }
  }
}
setInterval(() => revisarApartadosVencidos().catch((e) => console.error('❌ [Bot] Apartados vencidos:', e.message)), 60 * 1000).unref();

// ─────────────────────────────────────────────────────────────
// GRUPO DE WHATSAPP: alguien mencionó al bot. Respuesta corta y pública.
// Solo herramientas de consulta y en modo prueba (no escribe nada en la BD):
// en el grupo no se aparta, no se cobra ni se piden datos.
// ─────────────────────────────────────────────────────────────
const HERRAMIENTAS_GRUPO = ['ver_rifas', 'consultar_numeros', 'numeros_disponibles', 'ver_resultados', 'enviar_resultado_publicado', 'enviar_foto_ganador'];

async function responderEnGrupo(pregunta, nombre) {
  const cfg = await obtenerConfig();
  if (!dentroDeHorario(cfg.horario)) return null;
  const chatFalso = { jid: 'grupo@whatsapp', nombre, telefono: null, estado_compra: null };
  const efectos = {};
  const system = `Eres del equipo de "${cfg.nombre_negocio}" y estás en el GRUPO de WhatsApp del negocio, donde hay muchos clientes leyendo.${cfg.nombre_asistente ? ` Te llamas ${cfg.nombre_asistente}.` : ''}
Te mencionaron en el grupo${nombre ? ` (${nombre})` : ''}. Responde SOLO a lo que preguntaron.

REGLAS DEL GRUPO
- Máximo 2 o 3 frases, en un solo mensaje, tono cercano. Sin listas ni títulos. Usa *un asterisco* para resaltar algo.
- Solo información pública: rifas en venta, premios, precios, fechas de sorteo, si un número está libre, resultados y ganadores. Consúltala SIEMPRE con tus herramientas; nunca la inventes.
- Los precios están en ${cfg.moneda || 'pesos'}, salvo las rifas que tus herramientas muestren en dólares.
- En el grupo NO se compra: no apartes números, no pidas nombre ni cédula y no des datos de pago ni cuentas. Si quiere comprar o apartar, dile que te escriba por privado y con gusto lo atiendes.
- Nunca des datos de otros clientes (teléfonos, cédulas, nombres completos) ni información interna (vendedores, ventas, montos recaudados).
- Reclamos, pagos o premios: dile que te escriba por privado.
- Si no es una pregunta sobre el negocio (saludos, bromas, discusiones), responde con una sola frase amable y corta, sin inventar nada.
- Si el resultado por el que preguntan trae foto_ganador_id, envía la foto con enviar_foto_ganador.
${cfg.info_extra ? `\nINFORMACIÓN DEL NEGOCIO\n${cfg.info_extra}\n` : ''}
Fecha y hora en Venezuela: ${fmtFechaVE()}.`;
  const { texto } = await ia.chatConHerramientas(cfg, {
    system,
    mensajes: [{ role: 'user', content: pregunta }],
    herramientas: HERRAMIENTAS.filter((h) => HERRAMIENTAS_GRUPO.includes(h.nombre)),
    ejecutar: crearEjecutor(chatFalso.jid, chatFalso, cfg, efectos, { prueba: true }),
    maxPasos: 4,
  });
  // Preguntaron por un resultado que no está cargado: se le pide al dueño (una vez)
  if (efectos.resultadoFaltante) dueno.pedirResultado(efectos.resultadoFaltante).catch(() => {});
  return { texto: texto ? aFormatoWhatsApp(texto).replace(/\n{3,}/g, '\n\n') : null, fotos: efectos.fotos || [] };
}
grupo.usarBot({ responderEnGrupo });

// ── Probar el bot desde el panel (no envía nada ni escribe en la BD) ─
// estadoPrevio: el estado de compra de la simulación anterior (lo guarda el panel)
async function probarConversacion(mensajesPrueba, estadoPrevio = null) {
  const cfg = await obtenerConfig({ fresca: true });
  const chatFalso = { jid: 'prueba@panel', nombre: 'Cliente de prueba', telefono: null, estado_compra: estadoPrevio };
  const llamadas = [];
  const efectos = {};
  const ejecutarReal = crearEjecutor(chatFalso.jid, chatFalso, cfg, efectos, { prueba: true });
  const ejecutar = async (nombre, args) => {
    const r = nombre === 'mis_compras' ? { compras: [], nota: 'modo prueba' } : await ejecutarReal(nombre, args);
    llamadas.push({ nombre, args, resultado: r });
    return r;
  };
  const { texto } = await ia.chatConHerramientas(cfg, {
    system: construirSistema(cfg, chatFalso),
    mensajes: mensajesPrueba,
    herramientas: HERRAMIENTAS,
    ejecutar,
    maxPasos: 5,
  });
  const partes = dividir(aFormatoWhatsApp(texto || ''));
  for (const f of efectos.fotos || []) partes.push(`📷 [foto] ${f.caption || ''}\n${f.url}`);
  for (const msg of efectos.mensajesPago || []) partes.push(msg);
  return { respuesta: texto, partes, llamadas, estado_compra: chatFalso.estado_compra };
}

// Igual que probarConversacion pero como si escribiera el dueño (no envía nada ni escribe en la BD)
async function probarConversacionDueno(mensajesPrueba) {
  const cfg = await obtenerConfig({ fresca: true });
  const jidDueno = `${String(cfg.dueno?.telefono || '').replace(/\D/g, '')}@s.whatsapp.net`;
  const admin = dueno.adminDe(jidDueno, cfg);
  const chatFalso = { jid: jidDueno, nombre: 'Dueño (prueba)', telefono: null, estado_compra: null };
  const llamadas = [];
  const efectos = {};
  const ejecutarReal = crearEjecutor(jidDueno, chatFalso, cfg, efectos, { prueba: true });
  const ejecutar = async (nombre, args) => {
    const r = await ejecutarReal(nombre, args);   // el ejecutor ya atiende también las herramientas del dueño
    llamadas.push({ nombre, args, resultado: r });
    return r;
  };
  const { texto } = await ia.chatConHerramientas(cfg, { system: construirSistemaDueno(cfg, admin), mensajes: mensajesPrueba, herramientas: HERRAMIENTAS_PARA_DUENO(), ejecutar, maxPasos: 5 });
  return { respuesta: texto, fotos: efectos.fotos || [], llamadas, esDueno: !!admin };
}

module.exports = { vendedorDe, probarConversacionDueno, cuentasPedidas, metodosEnTexto, atajoCuentas, PROMETE_DATOS, init, alRecibir, alRecibirPropio, atenderConBot, registrarComprobanteManual, probarConversacion, responderEnGrupo, revisarApartadosVencidos, HERRAMIENTAS };
