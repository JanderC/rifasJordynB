// ============================================================
//  envios.js — Cola de envío de tickets por WhatsApp (anti-bloqueo)
//
//  Al aprobar un pago NO se envía en el momento: se encola (tabla wa_envios)
//  y un trabajador los reparte de forma dinámica:
//   - Cliente "tibio" (ya nos escribió alguna vez): sale enseguida.
//   - Cliente "frío" (compró por la página y nunca escribió): es lo que más
//     bloquea WhatsApp, así que se espacian con pausas aleatorias largas,
//     con tope diario y nunca de noche. Si se llena el tope, espera a que el
//     cliente escriba (en ese momento sale al instante) o al día siguiente.
//   - Antes de escribirle a un número frío se verifica que tenga WhatsApp.
//   - Un solo mensaje por ticket: la foto con un texto corto y natural,
//     variado, sin enlaces ni plantilla fija.
//   - Reintentos con espera creciente si algo falla.
// ============================================================
const pool = require('../config/db');
const bus  = require('../services/waBus');
const { obtenerConfig } = require('./botConfig');

const videos = require('../services/videos');

let t = null;   // transporte: { enviarImagen, enviarVideo, enviarTexto, escribiendo, conectado, existeEnWhatsApp, toJID }
function init(transporte) { t = transporte; }
const personal = require('./numeroPersonal');
const plan = require('../services/plan');

// Por dónde sale un envío: por el número personal si el dueño lo puso como principal y está
// conectado (solo a números de teléfono; un chat @lid es del número del negocio)
const porPersonal = (envio) => personal.esPrincipal() && /@s\.whatsapp\.net$/.test(envio.jid);
function salida(envio) {
  if (porPersonal(envio)) {
    return {
      escribiendo: async () => {},   // el personal ya hace "escribiendo…" antes de cada mensaje
      enviarImagen: (jid, url, caption) => personal.enviarImagen(jid, url, caption, 'envio'),
      enviarVideo: (jid, url, caption) => personal.enviarVideo(jid, url, caption, 'envio'),
      enviarTexto: (jid, texto) => personal.enviarTexto(jid, texto, 'envio'),
    };
  }
  return t;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const azar = (a, b) => Math.floor(a + Math.random() * Math.max(1, b - a));
const elegir = (arr) => arr[Math.floor(Math.random() * arr.length)];

const tablaLista = (async () => {
  const sqls = [
    `CREATE TABLE IF NOT EXISTS wa_envios (
       id           BIGSERIAL PRIMARY KEY,
       tipo         VARCHAR(20) NOT NULL DEFAULT 'ticket',
       reserva_ids  UUID[] NOT NULL DEFAULT '{}',
       jid          TEXT NOT NULL,
       nombre       TEXT,
       rifa         TEXT,
       numeros      TEXT[] NOT NULL DEFAULT '{}',
       imagenes     TEXT[] NOT NULL DEFAULT '{}',
       nota         TEXT,
       frio         BOOLEAN NOT NULL DEFAULT TRUE,
       estado       VARCHAR(20) NOT NULL DEFAULT 'en_cola',   -- en_cola | esperando_cliente | enviando | enviado | error
       intentos     INTEGER NOT NULL DEFAULT 0,
       error        TEXT,
       proximo_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       enviado_at   TIMESTAMPTZ,
       created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS idx_wa_envios_pendientes ON wa_envios (estado, proximo_at)`,
    `CREATE INDEX IF NOT EXISTS idx_wa_envios_reservas ON wa_envios USING GIN (reserva_ids)`,
    // Imagen con los números de un vendedor (tipo 'numeros_vendedor')
    `ALTER TABLE wa_envios ADD COLUMN IF NOT EXISTS rifa_id UUID`,
    `ALTER TABLE wa_envios ADD COLUMN IF NOT EXISTS vendedor_id UUID`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS telefono VARCHAR(20)`,
  ];
  for (const sql of sqls) {
    try { await pool.query(sql); } catch (e) { console.error('[envios] esquema:', e.message); }
  }
})();

// ── Utilidades ───────────────────────────────────────────────
function horaVE() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Caracas' }));
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function horarioFrioAbierto(ab) {
  const h = horaVE();
  return h >= (ab.frio_desde || '08:00') && h <= (ab.frio_hasta || '20:30');
}
async function esTibio(jid) {
  const r = await pool.query(`SELECT 1 FROM wa_chat_mensajes WHERE jid = $1 AND de_mi = FALSE LIMIT 1`, [jid]);
  return r.rows.length > 0;
}
function emitir(envio) { bus.emit('wa:envio', envio); }

async function actualizar(id, cambios) {
  const campos = Object.keys(cambios);
  const r = await pool.query(
    `UPDATE wa_envios SET ${campos.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
    [id, ...campos.map((c) => cambios[c])]);
  if (r.rows[0]) emitir(r.rows[0]);
  return r.rows[0];
}

const CAPTION_MAX = 900;   // el texto programado a vendedores, si es más largo, va aparte de la foto

// El texto que acompaña la imagen: el que escribió el dueño en WhatsApp → Bot (textos_envio).
// Vacío = solo la imagen. Variables: {nombre} {rifa} {numeros}
function plantilla(texto, envio) {
  const v = {
    nombre: String(envio.nombre || '').trim().split(/\s+/)[0] || '',
    rifa: envio.rifa || '',
    numeros: (envio.numeros || []).join(', '),
  };
  return String(texto || '').replace(/\{(\w+)\}/g, (todo, k) => (k.toLowerCase() in v ? v[k.toLowerCase()] : todo)).trim();
}
function textoTicket(envio, i, total, textos = {}) {
  if (envio.tipo === 'numeros_vendedor' || envio.tipo === 'cliente') {
    if (envio.nota && envio.nota.length <= CAPTION_MAX) return envio.nota;
    // Texto largo (p. ej. con la lista de disponibles): la foto sola y el texto aparte
    if (envio.tipo === 'cliente') return '';
    return plantilla(textos.numeros, envio);
  }
  if (i > 0) return '';
  return [plantilla(textos.ticket, envio), envio.nota || ''].filter(Boolean).join('\n\n');
}

// ── Encolar tickets al aprobar ───────────────────────────────
// reservas: filas aprobadas (mismo cliente).
// tickets: [{ numero, url }] — la foto de cada número (si no hay fotos, sale solo el texto)
async function encolarTicket({ reservas, tickets = [], nota = null, destino }) {
  await tablaLista;
  if (!reservas?.length || !destino) return null;
  const numerosConFoto = tickets.map((x) => x.numero);
  const sinFoto = reservas.map((x) => String(x.numero).trim()).filter((n) => !numerosConFoto.includes(n));
  const jid = t?.toJID ? t.toJID(destino) : destino;
  const r0 = reservas[0];
  const rifaR = await pool.query(`SELECT nombre FROM rifas WHERE id = $1`, [r0.rifa_id]);
  const frio = !(await esTibio(jid));
  const ins = await pool.query(`
    INSERT INTO wa_envios (reserva_ids, jid, nombre, rifa, numeros, imagenes, nota, frio)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
  [reservas.map((x) => x.id), jid, r0.nombre_cliente, rifaR.rows[0]?.nombre || '',
    [...numerosConFoto, ...sinFoto], tickets.map((x) => x.url), nota && !/^auto-/i.test(nota) ? nota : null, frio]);
  emitir(ins.rows[0]);
  despertar();
  return ins.rows[0];
}

// Imagen con los números de un vendedor. Pasa por la misma cola que los tickets.
// Si ya tenía una sin salir, se cambia la imagen en vez de mandarle dos.
async function encolarNumerosVendedor({ rifaId, rifaNombre, vendedorId, nombre, destino, imagenUrl, nota = null }) {
  await tablaLista;
  const jid = t?.toJID ? t.toJID(destino) : destino;
  const frio = !(await esTibio(jid));
  const pendiente = await pool.query(`
    UPDATE wa_envios SET imagenes = $1, jid = $2, frio = $3, nota = $6, estado = 'en_cola', error = NULL, proximo_at = NOW()
     WHERE tipo = 'numeros_vendedor' AND rifa_id = $4 AND vendedor_id = $5 AND estado IN ('en_cola', 'esperando_cliente')
     RETURNING *`, [[imagenUrl], jid, frio, rifaId, vendedorId, nota]);
  const envio = pendiente.rows[0] || (await pool.query(`
    INSERT INTO wa_envios (tipo, rifa_id, vendedor_id, jid, nombre, rifa, imagenes, frio, nota)
    VALUES ('numeros_vendedor', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
  [rifaId, vendedorId, jid, nombre, rifaNombre, imagenUrl ? [imagenUrl] : [], frio, nota])).rows[0];
  emitir(envio);
  despertar();
  return envio;
}

// Publicidad programada de una rifa (imagen de su ciudad + texto). No lleva vendedor_id para
// no pisar ni mezclarse con el envío de sus números. Si tenía una sin salir, se reemplaza.
async function encolarPublicidadVendedor({ rifaId, rifaNombre, nombre, destino, imagenUrl, nota }) {
  await tablaLista;
  const jid = t?.toJID ? t.toJID(destino) : destino;
  const frio = !(await esTibio(jid));
  await pool.query(`
    DELETE FROM wa_envios WHERE tipo = 'numeros_vendedor' AND rifa_id = $1 AND vendedor_id IS NULL AND jid = $2
       AND estado IN ('en_cola', 'esperando_cliente')`, [rifaId, jid]);
  const ins = await pool.query(`
    INSERT INTO wa_envios (tipo, rifa_id, jid, nombre, rifa, imagenes, frio, nota)
    VALUES ('numeros_vendedor', $1, $2, $3, $4, $5, $6, $7) RETURNING *`,
  [rifaId, jid, nombre, rifaNombre, imagenUrl ? [imagenUrl] : [], frio, nota]);
  emitir(ins.rows[0]);
  despertar();
  return ins.rows[0];
}

// Difusión a un cliente de la cartera (imagen de la rifa + texto que invita a responder).
// Pasa por la cola anti-bloqueo: como son contactos fríos, se espacian con el tope diario.
async function encolarCliente({ nombre, destino, imagenUrl, nota = null, rifaId = null, rifaNombre = null }) {
  await tablaLista;
  const jid = t?.toJID ? t.toJID(destino) : destino;
  const frio = !(await esTibio(jid));
  const ins = await pool.query(`
    INSERT INTO wa_envios (tipo, jid, nombre, imagenes, frio, nota, rifa_id, rifa)
    VALUES ('cliente', $1, $2, $3, $4, $5, $6, $7) RETURNING *`,
  [jid, nombre, imagenUrl ? [imagenUrl] : [], frio, nota, rifaId, rifaNombre]);
  emitir(ins.rows[0]);
  despertar();
  return ins.rows[0];
}

// Prueba del dueño: mismo envío, sin rifa ni vendedor para no mezclarse con sus estados
async function encolarPrueba({ destino, imagenUrl, nota, rifaNombre, rifaId = null }) {
  await tablaLista;
  const jid = t?.toJID ? t.toJID(destino) : destino;
  const frio = !(await esTibio(jid));
  // rifa_id solo para {disponibles}; sin vendedor_id no se mezcla con los envíos a vendedores
  const ins = await pool.query(`
    INSERT INTO wa_envios (tipo, jid, rifa, imagenes, frio, nota, rifa_id) VALUES ('numeros_vendedor', $1, $2, $3, $4, $5, $6) RETURNING *`,
  [jid, rifaNombre, imagenUrl ? [imagenUrl] : [], frio, nota, rifaId]);
  emitir(ins.rows[0]);
  despertar();
}

// El último envío a cada vendedor de una rifa
async function estadoNumerosVendedor(rifaId) {
  await tablaLista;
  const r = await pool.query(`
    SELECT DISTINCT ON (vendedor_id) vendedor_id, estado, error, frio, enviado_at FROM wa_envios
     WHERE tipo = 'numeros_vendedor' AND rifa_id = $1 AND vendedor_id IS NOT NULL ORDER BY vendedor_id, id DESC`, [rifaId]);
  return r.rows;
}

// El cliente escribió: sus envíos pendientes salen ya (ahora es "tibio")
async function clienteEscribio(jid) {
  await tablaLista;
  const r = await pool.query(`
    UPDATE wa_envios SET frio = FALSE, estado = CASE WHEN estado = 'esperando_cliente' THEN 'en_cola' ELSE estado END, proximo_at = NOW()
     WHERE jid = $1 AND estado IN ('en_cola', 'esperando_cliente') RETURNING *`, [jid]);
  if (r.rows.length) { r.rows.forEach(emitir); despertar(); }
}

async function reintentar(id) {
  const e = await actualizar(id, { estado: 'en_cola', proximo_at: new Date(), error: null });
  despertar();
  return e;
}

async function porReservas(ids) {
  await tablaLista;
  const r = await pool.query(`SELECT DISTINCT ON (id) * FROM wa_envios WHERE reserva_ids && $1::uuid[] ORDER BY id DESC`, [ids]);
  return r.rows;
}

// ── Trabajador ───────────────────────────────────────────────
let ultimoFrio = 0;     // cuándo se le escribió al último contacto frío
let trabajando = false;
let timer = null;
function despertar() { clearTimeout(timer); timer = setTimeout(ciclo, 300); }

async function ciclo() {
  if (trabajando) return;
  trabajando = true;
  try {
    await tablaLista;
    if (!t?.conectado() && !personal.esPrincipal()) return;
    const ab = (await obtenerConfig()).antiban;

    // Plan sin envíos masivos: los masivos en espera no salen (quedan con el aviso del plan)
    if (plan.actual().masivosDia <= 0) {
      await pool.query(`UPDATE wa_envios SET estado = 'error', error = $1
                         WHERE estado IN ('en_cola', 'esperando_cliente') AND tipo = ANY($2)`, [plan.MENSAJE, [...ES_MASIVO]]);
    }

    // Los que esperaban por el tope diario vuelven a la cola cuando se cumple su espera
    await pool.query(`UPDATE wa_envios SET estado = 'en_cola' WHERE estado = 'esperando_cliente' AND proximo_at <= NOW()`);

    // Los tibios primero; los fríos solo si toca según el ritmo dinámico
    const r = await pool.query(`
      SELECT * FROM wa_envios
       WHERE estado = 'en_cola' AND proximo_at <= NOW()
       ORDER BY frio ASC, created_at ASC LIMIT 1`);
    const envio = r.rows[0];
    if (!envio) return;

    // Por el número personal del dueño no hay "desconocidos": son sus contactos (vendedores y clientes
    // que ya le escriben). El tope de chats nuevos es del número del negocio.
    if (envio.frio && porPersonal(envio)) {
      await actualizar(envio.id, { frio: false });
      envio.frio = false;
    }
    if (envio.frio) {
      if (!horarioFrioAbierto(ab)) return;                       // de noche no se le escribe a desconocidos
      const esperaMin = (ab.frio_espera_min_seg ?? 90) * 1000;
      const esperaMax = (ab.frio_espera_max_seg ?? 240) * 1000;
      const siguiente = ultimoFrio + azar(esperaMin, esperaMax);
      if (Date.now() < siguiente) { timer = setTimeout(ciclo, siguiente - Date.now()); return; }
      // ¿Ese número tiene WhatsApp? (escribirle a números sin WhatsApp también penaliza)
      const existe = await t.existeEnWhatsApp(envio.jid).catch(() => null);
      if (existe === false) {
        await actualizar(envio.id, { estado: 'error', error: 'Ese número no tiene WhatsApp' });
        return;
      }
      // Tope diario de contactos fríos: esperar a que escriba o al día siguiente
      const hoy = await pool.query(`
        SELECT COUNT(DISTINCT jid)::int n FROM wa_envios
         WHERE frio AND estado = 'enviado' AND enviado_at >= date_trunc('day', NOW() AT TIME ZONE 'America/Caracas') AT TIME ZONE 'America/Caracas'`);
      if (hoy.rows[0].n >= (ab.max_chats_nuevos_dia || 30)) {
        // El mensaje a vendedores dice "hoy juega": mañana ya estaría viejo
        if (envio.tipo === 'numeros_vendedor' && envio.nota) {
          await actualizar(envio.id, { estado: 'error', error: 'Tope diario de contactos nuevos: pídele que le escriba una vez a este WhatsApp' });
          return;
        }
        await actualizar(envio.id, { estado: 'esperando_cliente', proximo_at: new Date(Date.now() + 6 * 3600000), error: 'Tope diario de contactos nuevos: sale cuando el cliente escriba o mañana' });
        return;
      }
    }

    await enviar(envio, ab);
  } catch (e) {
    console.error('❌ [Envíos] ciclo:', e.message);
  } finally {
    trabajando = false;
  }
}

// Mensaje de la cartera: sus variables ({nombre} {fecha} {precio} {disponibles}…) se
// llenan al salir, porque la tanda va a goteo y los números/tasas cambian mientras tanto.
async function prepararNota(envio) {
  // Publicidad a vendedores: {disponibles} = los libres de la página, al momento de salir
  if (envio.tipo === 'numeros_vendedor' && envio.rifa_id && /\{disponibles\}/i.test(envio.nota || '')) {
    return { ...envio, nota: await require('./recordatoriosVendedores').ponerDisponibles(envio.nota, envio.rifa_id) };
  }
  if (envio.tipo !== 'cliente' || !envio.nota || !/\{\w+\}/.test(envio.nota)) return envio;
  try {
    const nota = await require('../services/clientes').renderizar({ texto: envio.nota, rifaId: envio.rifa_id, nombre: envio.nombre });
    return { ...envio, nota };
  } catch (e) {
    console.error('[envios] plantilla cliente:', e.message);
    return { ...envio, nota: envio.nota.replace(/\{\w+\}/g, '').trim() };
  }
}

// Masivos (cartera de clientes y difusión a vendedores): cuentan para el plan.
// Los tickets no: siempre salen.
const ES_MASIVO = new Set(['cliente', 'numeros_vendedor']);

async function enviar(envio, ab) {
  if (ES_MASIVO.has(envio.tipo)) {
    try { await plan.consumir(); }
    catch (e) {
      if (!plan.esLimite(e)) throw e;
      await actualizar(envio.id, { estado: 'error', error: plan.MENSAJE });
      despertar();
      return;
    }
  }
  await actualizar(envio.id, { estado: 'enviando', intentos: envio.intentos + 1 });
  envio = await prepararNota(envio);
  const textos = (await obtenerConfig()).textos_envio || {};
  const t = salida(envio);
  try {
    // "escribiendo…" como una persona antes de mandar
    await t.escribiendo(envio.jid, azar(1500, 3500));
    const imgs = envio.imagenes.length ? envio.imagenes : [];
    let notaEnviada = false;
    if (imgs.length) {
      try {
        for (let i = 0; i < imgs.length; i++) {
          const mandar = videos.esVideo(imgs[i]) ? t.enviarVideo : t.enviarImagen;
          await mandar(envio.jid, imgs[i], textoTicket(envio, i, imgs.length, textos), { autor: 'sistema', prioridad: envio.frio ? 'bot' : 'humano' });
          if (i < imgs.length - 1) await sleep(azar(1200, 2800));
        }
        // Números que se aprobaron sin foto (van al final de la lista): que al menos salgan en texto
        const sinFoto = envio.tipo === 'ticket' ? (envio.numeros || []).slice(imgs.length) : [];
        if (sinFoto.length) {
          await sleep(azar(1200, 2800));
          await t.enviarTexto(envio.jid, `🎟️ *${envio.rifa}* · ${sinFoto.join(', ')}`, { autor: 'sistema' })
            .catch((e) => console.error('⚠️ [Envíos] Números sin foto:', e.message));   // no repetir las fotos por esto
        }
      } catch (e) {
        // La imagen no se pudo descargar (p. ej. Cloudinary caído): el mensaje a vendedores sale solo con el texto
        if (!(envio.tipo === 'numeros_vendedor' && envio.nota && /video ya no está|fetch stream|Failed to fetch|40[13]|disabled|ECONN|ETIMEDOUT/i.test(e.message))) throw e;
        console.error(`⚠️ [Envíos] Sin imagen para ${envio.nombre || envio.jid} (${e.message.slice(0, 80)}): sale solo el texto`);
        await t.enviarTexto(envio.jid, envio.nota, { autor: 'sistema' });
        notaEnviada = true;
      }
    } else if (envio.tipo === 'cliente') {
      await t.enviarTexto(envio.jid, envio.nota || '', { autor: 'sistema' });
      notaEnviada = true;
    } else {
      // Sin foto: el texto del dueño o, si no hay, solo lo indispensable (la rifa y los números)
      await t.enviarTexto(envio.jid, textoTicket(envio, 0, 1, textos) || `🎟️ *${envio.rifa}* · ${(envio.numeros || []).join(', ')}`, { autor: 'sistema' });
    }
    if ((envio.tipo === 'numeros_vendedor' || envio.tipo === 'cliente') && envio.nota?.length > CAPTION_MAX && !notaEnviada) {
      await sleep(azar(1200, 2800));
      await t.enviarTexto(envio.jid, envio.nota, { autor: 'sistema' });
    }
    if (envio.frio) ultimoFrio = Date.now();
    await actualizar(envio.id, { estado: 'enviado', enviado_at: new Date(), error: null });
  } catch (e) {
    const limite = /Límite diario|Límite de .* chats nuevos/i.test(e.message);
    const espera = [60, 300, 900][Math.min(envio.intentos, 2)] * 1000;
    await actualizar(envio.id, {
      estado: limite ? 'esperando_cliente' : envio.intentos + 1 >= 4 ? 'error' : 'en_cola',
      error: e.message.slice(0, 300),
      proximo_at: new Date(Date.now() + (limite ? 6 * 3600000 : espera)),
    });
  } finally {
    despertar();
  }
}

// Revisión periódica (por si se reinició el servidor o toca un reintento)
setInterval(() => ciclo(), 30 * 1000).unref();

const conectado = () => !!t?.conectado() || personal.esPrincipal();
const aJid = (telefono) => (t?.toJID ? t.toJID(telefono) : telefono);

module.exports = { init, conectado, aJid, encolarTicket, encolarNumerosVendedor, encolarPublicidadVendedor, encolarCliente, encolarPrueba, estadoNumerosVendedor, clienteEscribio, reintentar, porReservas, tablaLista };
