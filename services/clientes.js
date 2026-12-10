// ============================================================
//  clientes.js — Cartera de clientes (difusión por tandas)
//
//  El estado de WhatsApp ya no le llega a quien no chatea con Jordyn, así que
//  se vende menos. Esta cartera permite escribirle al privado a los clientes,
//  pero SIN quemar el número:
//   - Sale por la misma cola anti-bloqueo (envios.js, tipo 'cliente'): como son
//     contactos "fríos", se espacian con el tope diario de contactos nuevos.
//   - Se manda por TANDAS en orden alfabético. El sistema recuerda por dónde va
//     (ciclo): hoy los primeros 25, la próxima vez los siguientes, y así hasta
//     cubrir toda la cartera; al terminar la vuelta, vuelve a empezar por el principio.
//   - El mensaje invita a responder (para que WhatsApp le vuelva a mostrar el
//     estado a ese cliente) y lleva una línea para darse de baja.
//   - Si el cliente responde "NO/STOP/baja", queda inactivo y no se le escribe más.
// ============================================================
const pool = require('../config/db');
const envios = require('../whatsapp/envios');

const TAM_DEFECTO = 25;
const TAM_MAX = 50;

// Mensaje por defecto: invita a responder (no es publicidad pura) y trae baja.
const MENSAJE_DEFECTO = '¡Hola {nombre}! 👋 Soy de *Resuelve tu Semana* 🍀 Esta semana tenemos *{rifa}*. ¿Te aparto números? Respóndeme por aquí 👇';
const LINEA_BAJA = '_Responde NO si no quieres recibir más información._';

const soloDigitos = (t) => String(t || '').replace(/\D/g, '');
const primerNombre = (n) => String(n || '').trim().split(/\s+/)[0] || '';

const tablaLista = (async () => {
  const sqls = [
    `CREATE TABLE IF NOT EXISTS clientes_cartera (
       id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
       nombre          TEXT NOT NULL DEFAULT '',
       telefono        TEXT NOT NULL,
       activo          BOOLEAN NOT NULL DEFAULT TRUE,
       comprador       BOOLEAN NOT NULL DEFAULT FALSE,
       ciclo_enviado   INTEGER NOT NULL DEFAULT 0,
       ultimo_envio_at TIMESTAMPTZ,
       baja_at         TIMESTAMPTZ,
       created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_clientes_cartera_tel ON clientes_cartera (telefono)`,
    `CREATE TABLE IF NOT EXISTS clientes_cartera_estado (
       id    INTEGER PRIMARY KEY DEFAULT 1,
       ciclo INTEGER NOT NULL DEFAULT 1,
       CHECK (id = 1)
     )`,
    `INSERT INTO clientes_cartera_estado (id, ciclo) VALUES (1, 1) ON CONFLICT DO NOTHING`,
  ];
  for (const sql of sqls) {
    try { await pool.query(sql); } catch (e) { console.error('[clientes] esquema:', e.message); }
  }
})();

// ── CRUD ─────────────────────────────────────────────────────
async function listar({ q = '' } = {}) {
  await tablaLista;
  const busca = `%${String(q || '').trim()}%`;
  const r = await pool.query(`
    SELECT id, nombre, telefono, activo, comprador, ultimo_envio_at, baja_at, created_at
      FROM clientes_cartera
     WHERE ($1 = '%%' OR nombre ILIKE $1 OR telefono ILIKE $1)
     ORDER BY nombre ASC, id`, [busca]);
  return r.rows;
}

async function crear({ nombre, telefono, comprador = false }) {
  await tablaLista;
  const tel = soloDigitos(telefono);
  if (tel.length < 10) throw new Error('Teléfono no válido (mínimo 10 dígitos)');
  const r = await pool.query(`
    INSERT INTO clientes_cartera (nombre, telefono, comprador)
    VALUES ($1, $2, $3)
    ON CONFLICT (telefono) DO UPDATE SET nombre = COALESCE(NULLIF(EXCLUDED.nombre, ''), clientes_cartera.nombre)
    RETURNING *`, [String(nombre || '').trim(), tel, !!comprador]);
  return r.rows[0];
}

// Importación masiva: líneas "nombre, telefono" o solo el teléfono.
async function crearMuchos(texto) {
  await tablaLista;
  let agregados = 0, repetidos = 0, invalidos = 0;
  const lineas = String(texto || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const linea of lineas) {
    // Separa por coma, tab o punto y coma; el último trozo con dígitos suficientes es el teléfono
    const partes = linea.split(/[,;\t]/).map((p) => p.trim()).filter(Boolean);
    let tel = '', nombre = '';
    if (partes.length >= 2) {
      // el trozo con más dígitos es el teléfono; el resto, el nombre
      const conTel = partes.reduce((a, b) => (soloDigitos(b).length >= soloDigitos(a).length ? b : a));
      tel = soloDigitos(conTel);
      nombre = partes.filter((p) => p !== conTel).join(' ').trim();
    } else {
      tel = soloDigitos(partes[0] || '');
    }
    if (tel.length < 10) { invalidos += 1; continue; }
    try {
      const r = await pool.query(`
        INSERT INTO clientes_cartera (nombre, telefono) VALUES ($1, $2)
        ON CONFLICT (telefono) DO NOTHING RETURNING id`, [nombre, tel]);
      if (r.rows[0]) agregados += 1; else repetidos += 1;
    } catch { invalidos += 1; }
  }
  return { agregados, repetidos, invalidos };
}

async function actualizar(id, cambios = {}) {
  await tablaLista;
  const campos = [];
  const vals = [];
  if (cambios.nombre !== undefined) { campos.push(`nombre = $${campos.length + 1}`); vals.push(String(cambios.nombre || '').trim()); }
  if (cambios.telefono !== undefined) {
    const tel = soloDigitos(cambios.telefono);
    if (tel.length < 10) throw new Error('Teléfono no válido');
    campos.push(`telefono = $${campos.length + 1}`); vals.push(tel);
  }
  if (cambios.activo !== undefined) {
    campos.push(`activo = $${campos.length + 1}`); vals.push(!!cambios.activo);
    campos.push(`baja_at = ${cambios.activo ? 'NULL' : 'NOW()'}`);
  }
  if (cambios.comprador !== undefined) { campos.push(`comprador = $${campos.length + 1}`); vals.push(!!cambios.comprador); }
  if (!campos.length) return null;
  vals.push(id);
  const r = await pool.query(`UPDATE clientes_cartera SET ${campos.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
  return r.rows[0] || null;
}

async function eliminar(id) {
  await tablaLista;
  await pool.query(`DELETE FROM clientes_cartera WHERE id = $1`, [id]);
}

// El cliente pidió no recibir más (respondió NO/STOP): queda inactivo.
async function bajaPorTelefono(telefono) {
  await tablaLista;
  const tel = soloDigitos(telefono);
  if (tel.length < 10) return 0;
  const r = await pool.query(`
    UPDATE clientes_cartera SET activo = FALSE, baja_at = NOW()
     WHERE activo AND RIGHT(telefono, 10) = RIGHT($1, 10) RETURNING id`, [tel]);
  return r.rowCount;
}

// Lo llama whatsappService cuando un cliente escribe: si pide la baja, se marca.
async function alResponder(jid, texto) {
  const t = String(texto || '').trim().toLowerCase();
  // Solo frases claras de baja (no un "no" suelto, que puede ser respuesta a otra cosa)
  if (!/\b(stop|baja|no\s*m[aá]s|no\s+quiero\s+m[aá]s|no\s+me\s+(escrib|mand)|dejar\s+de\s+recibir|no\s+env[ií]e)/.test(t)) return;
  const n = soloDigitos(String(jid).split('@')[0]);
  if (n.length < 10) return;
  try { await bajaPorTelefono(n); } catch (e) { console.error('[clientes] baja:', e.message); }
}

// ── Tandas (ciclo alfabético con memoria) ────────────────────
const cicloGuardado = async () => (await pool.query(`SELECT ciclo FROM clientes_cartera_estado WHERE id = 1`)).rows[0]?.ciclo || 1;
const activosCount = async () => (await pool.query(`SELECT COUNT(*)::int n FROM clientes_cartera WHERE activo AND telefono <> ''`)).rows[0].n;
const pendientesEn = async (ciclo) => (await pool.query(
  `SELECT COUNT(*)::int n FROM clientes_cartera WHERE activo AND telefono <> '' AND ciclo_enviado < $1`, [ciclo])).rows[0].n;

// El ciclo que corresponde ahora. Si ya se cubrió la vuelta, empieza la siguiente.
async function cicloEfectivo() {
  const guardado = await cicloGuardado();
  const activos = await activosCount();
  if (!activos) return { ciclo: guardado, activos: 0, pendientes: 0, nuevaVuelta: false };
  const pend = await pendientesEn(guardado);
  if (pend === 0) return { ciclo: guardado + 1, activos, pendientes: activos, nuevaVuelta: true };
  return { ciclo: guardado, activos, pendientes: pend, nuevaVuelta: false };
}

// Vista previa: a quién le toca en la próxima tanda y cuánto falta en la vuelta.
async function resumen(tamano = TAM_DEFECTO) {
  await tablaLista;
  const n = Math.min(Math.max(Number(tamano) || TAM_DEFECTO, 1), TAM_MAX);
  const [tot, act, baja, comp] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int c FROM clientes_cartera`),
    pool.query(`SELECT COUNT(*)::int c FROM clientes_cartera WHERE activo AND telefono <> ''`),
    pool.query(`SELECT COUNT(*)::int c FROM clientes_cartera WHERE NOT activo`),
    pool.query(`SELECT COUNT(*)::int c FROM clientes_cartera WHERE activo AND comprador AND telefono <> ''`),
  ]);
  const ef = await cicloEfectivo();
  const prox = await pool.query(`
    SELECT nombre, telefono FROM clientes_cartera
     WHERE activo AND telefono <> '' AND ciclo_enviado < $1
     ORDER BY nombre ASC, id LIMIT $2`, [ef.ciclo, n]);
  return {
    total: tot.rows[0].c,
    activos: act.rows[0].c,
    de_baja: baja.rows[0].c,
    compradores: comp.rows[0].c,
    vuelta: ef.ciclo,
    pendientes_vuelta: ef.pendientes,
    tamano: n,
    proxima_tanda: prox.rows.map((c) => ({ nombre: c.nombre, telefono: c.telefono })),
    conectado: envios.conectado(),
  };
}

// Envía la próxima tanda. imagenUrl y rifaNombre: la rifa elegida. mensaje: con {nombre} {rifa}.
async function enviarTanda({ mensaje = '', imagenUrl = null, rifaNombre = '', tamano = TAM_DEFECTO, soloCompradores = false, conBaja = true } = {}) {
  await tablaLista;
  if (!envios.conectado()) throw new Error('WhatsApp no está conectado.');
  const texto = String(mensaje || '').trim();
  if (!texto && !imagenUrl) throw new Error('Escribe un mensaje o elige una rifa con imagen.');

  const activos = await activosCount();
  if (!activos) return { enviados: 0, vuelta: await cicloGuardado(), restantes: 0 };

  // Fija el ciclo si empieza una vuelta nueva
  const guardado = await cicloGuardado();
  const pend = await pendientesEn(guardado);
  const ciclo = pend === 0 ? guardado + 1 : guardado;
  if (ciclo !== guardado) await pool.query(`UPDATE clientes_cartera_estado SET ciclo = $1 WHERE id = 1`, [ciclo]);

  const n = Math.min(Math.max(Number(tamano) || TAM_DEFECTO, 1), TAM_MAX);
  const sel = await pool.query(`
    SELECT id, nombre, telefono FROM clientes_cartera
     WHERE activo AND telefono <> '' AND ciclo_enviado < $1 ${soloCompradores ? 'AND comprador' : ''}
     ORDER BY nombre ASC, id LIMIT $2`, [ciclo, n]);

  let enviados = 0;
  for (const c of sel.rows) {
    try {
      const cuerpo = texto.replace(/\{(\w+)\}/g, (t, k) => {
        const v = { nombre: primerNombre(c.nombre), rifa: rifaNombre };
        return k.toLowerCase() in v ? v[k.toLowerCase()] : t;
      }).trim();
      const nota = [cuerpo, conBaja ? LINEA_BAJA : ''].filter(Boolean).join('\n\n');
      await envios.encolarCliente({ nombre: c.nombre, destino: c.telefono, imagenUrl, nota });
      enviados += 1;
    } catch (e) { console.error(`❌ [Cartera] ${c.nombre || c.telefono}: ${e.message}`); }
  }
  if (sel.rows.length) {
    await pool.query(`UPDATE clientes_cartera SET ciclo_enviado = $1, ultimo_envio_at = NOW() WHERE id = ANY($2)`,
      [ciclo, sel.rows.map((c) => c.id)]);
  }
  const restantes = await pendientesEn(ciclo);
  return { enviados, vuelta: ciclo, restantes };
}

module.exports = {
  MENSAJE_DEFECTO, LINEA_BAJA, TAM_DEFECTO,
  listar, crear, crearMuchos, actualizar, eliminar, bajaPorTelefono, alResponder,
  resumen, enviarTanda,
};
