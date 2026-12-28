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
//   - Los clientes de Jordyn se registran SOLOS: cada reserva (apartado o pago,
//     por la página o el bot) y cada venta que registra el dueño en el panel los
//     agrega o actualiza, sin repetir (se reconocen por cédula o teléfono). Los
//     clientes de los vendedores NO entran.
// ============================================================
const pool = require('../config/db');
const envios = require('../whatsapp/envios');
const plan = require('./plan');
const videos = require('./videos');

const TAM_DEFECTO = 25;
const TAM_MAX = 50;

// Mensaje por defecto: invita a responder (no es publicidad pura) y trae baja.
const MENSAJE_DEFECTO = [
  '¡Hola {nombre}! 👋 Soy de *Resuelve tu Semana* 🍀',
  '',
  '🎟️ *{rifa}*',
  '🏆 Premio: {premio}',
  '📅 Sorteo: {fecha} {hora}',
  '💎 Precio del ticket: {precio}',
  '',
  '¿Te aparto números? Respóndeme por aquí 👇',
].join('\n');

// Variables que se llenan solas (las mismas del mensaje a vendedores + las del cliente)
const VARIABLES = [
  'nombre', 'rifa', 'premio', 'fecha', 'hora', 'cuando', 'precio', 'precio_bs',
  'tasa', 'tasa_pesos', 'tasa_efectivo', 'tasa_bcv', 'cuentas', 'cantidad', 'disponibles',
];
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
    // Registro automático desde las compras
    `ALTER TABLE clientes_cartera ADD COLUMN IF NOT EXISTS cedula TEXT`,
    `ALTER TABLE clientes_cartera ADD COLUMN IF NOT EXISTS origen TEXT NOT NULL DEFAULT 'manual'`,
    `ALTER TABLE clientes_cartera ADD COLUMN IF NOT EXISTS ultima_compra_at TIMESTAMPTZ`,
    `ALTER TABLE clientes_cartera ADD COLUMN IF NOT EXISTS ultima_rifa_id UUID`,
    `CREATE INDEX IF NOT EXISTS idx_clientes_cartera_cedula ON clientes_cartera (cedula)`,
  ];
  for (const sql of sqls) {
    try { await pool.query(sql); } catch (e) { console.error('[clientes] esquema:', e.message); }
  }
})();

// ── CRUD ─────────────────────────────────────────────────────
// Lo que cuenta como compra de Jordyn: reservas aprobadas (página/bot) y ventas
// que el dueño registró en el panel. Se cruza con la cartera por los últimos 10 dígitos.
const SQL_COMPRAS_DUENO = `
  SELECT RIGHT(regexp_replace(telefono, '\\D', '', 'g'), 10) AS t10, rifa_id
    FROM reservas_cliente WHERE estado = 'aprobado' AND telefono IS NOT NULL
  UNION ALL
  SELECT RIGHT(regexp_replace(telefono, '\\D', '', 'g'), 10), rifa_id
    FROM ventas
   WHERE reserva_id IS NULL AND telefono IS NOT NULL
     AND vendedor_id = (SELECT id FROM users WHERE rol = 'dueno' LIMIT 1)`;

async function listar({ q = '' } = {}) {
  await tablaLista;
  const busca = `%${String(q || '').trim()}%`;
  const r = await pool.query(`
    WITH est AS (
      SELECT t10, COUNT(DISTINCT rifa_id)::int AS rifas, COUNT(*)::int AS numeros
        FROM (${SQL_COMPRAS_DUENO}) x GROUP BY t10
    )
    SELECT c.id, c.nombre, c.telefono, c.cedula, c.activo, c.comprador, c.origen,
           c.ultimo_envio_at, c.baja_at, c.created_at, c.ultima_compra_at,
           r.nombre AS ultima_rifa, COALESCE(e.rifas, 0) AS rifas, COALESCE(e.numeros, 0) AS numeros
      FROM clientes_cartera c
      LEFT JOIN est e ON e.t10 = RIGHT(c.telefono, 10)
      LEFT JOIN rifas r ON r.id = c.ultima_rifa_id
     WHERE ($1 = '%%' OR c.nombre ILIKE $1 OR c.telefono ILIKE $1 OR c.cedula ILIKE $1)
     ORDER BY c.nombre ASC, c.id`, [busca]);
  return r.rows;
}

async function crear({ nombre, telefono, comprador = false }) {
  await tablaLista;
  const tel = soloDigitos(telefono);
  if (tel.length < 10) throw new Error('Teléfono no válido (mínimo 10 dígitos)');
  // Mismo número con otro formato (0412… / 58412…): es el mismo cliente
  const ya = (await pool.query(`SELECT id FROM clientes_cartera WHERE RIGHT(telefono, 10) = RIGHT($1, 10) LIMIT 1`, [tel])).rows[0];
  if (ya) {
    const u = await pool.query(`
      UPDATE clientes_cartera SET nombre = COALESCE(NULLIF($2, ''), nombre), comprador = comprador OR $3
       WHERE id = $1 RETURNING *`, [ya.id, String(nombre || '').trim(), !!comprador]);
    return u.rows[0];
  }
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
      const dup = await pool.query(`SELECT 1 FROM clientes_cartera WHERE RIGHT(telefono, 10) = RIGHT($1, 10) LIMIT 1`, [tel]);
      if (dup.rows.length) { repetidos += 1; continue; }
      const r = await pool.query(`
        INSERT INTO clientes_cartera (nombre, telefono) VALUES ($1, $2)
        ON CONFLICT (telefono) DO NOTHING RETURNING id`, [nombre, tel]);
      if (r.rows[0]) agregados += 1; else repetidos += 1;
    } catch { invalidos += 1; }
  }
  return { agregados, repetidos, invalidos };
}

// ── Registro automático desde las compras ────────────────────
// Busca al cliente por teléfono (últimos 10 dígitos) o por cédula; si existe, lo
// actualiza, si no, lo crea. No toca "activo": quien pidió la baja sigue de baja.
// pagado = ya mandó el pago (no solo apartó). Devuelve 'nuevo' | 'actualizado' | null.
async function registrarDesdeCompra({ nombre, cedula, telefono, rifaId = null, pagado = false, fecha = null }) {
  await tablaLista;
  const tel = soloDigitos(telefono);
  if (tel.length < 10) return null;
  const ced = soloDigitos(cedula);
  const cedOk = ced.length >= 5 ? ced : '';
  const cuando = fecha ? new Date(fecha) : new Date();
  const nom = String(nombre || '').trim().replace(/\s+/g, ' ');

  const ya = (await pool.query(`
    SELECT id, telefono, ultima_compra_at FROM clientes_cartera
     WHERE RIGHT(telefono, 10) = RIGHT($1, 10)
        OR ($2 <> '' AND regexp_replace(COALESCE(cedula, ''), '\\D', '', 'g') = $2)
     ORDER BY (RIGHT(telefono, 10) = RIGHT($1, 10)) DESC, created_at ASC
     LIMIT 1`, [tel, cedOk])).rows[0];

  if (!ya) {
    const ins = await pool.query(`
      INSERT INTO clientes_cartera (nombre, telefono, cedula, comprador, origen, ultima_compra_at, ultima_rifa_id)
      VALUES ($1, $2, $3, $4, 'compra', $5, $6)
      ON CONFLICT (telefono) DO NOTHING RETURNING id`,
    [nom, tel, cedOk || null, !!pagado, cuando, rifaId]);
    return ins.rows[0] ? 'nuevo' : null;
  }

  const masReciente = !ya.ultima_compra_at || cuando >= new Date(ya.ultima_compra_at);
  await pool.query(`
    UPDATE clientes_cartera SET
      nombre           = CASE WHEN nombre = '' THEN $2 ELSE nombre END,
      cedula           = COALESCE(NULLIF($3, ''), cedula),
      comprador        = comprador OR $4,
      ultima_compra_at = CASE WHEN $6 THEN $5 ELSE ultima_compra_at END,
      ultima_rifa_id   = CASE WHEN $6 AND $7::uuid IS NOT NULL THEN $7::uuid ELSE ultima_rifa_id END
     WHERE id = $1`,
  [ya.id, nom, cedOk, !!pagado, cuando, masReciente, rifaId]);

  // Misma cédula con otro teléfono: se queda con el de la compra más reciente
  if (masReciente && ult10(ya.telefono) !== ult10(tel)) {
    try { await pool.query(`UPDATE clientes_cartera SET telefono = $2 WHERE id = $1`, [ya.id, tel]); }
    catch { /* ese teléfono ya es de otro cliente de la cartera: se deja como está */ }
  }
  return 'actualizado';
}
const ult10 = (t) => soloDigitos(t).slice(-10);

// Para los ganchos de reservas/ventas: nunca frena ni rompe la compra.
function registrarEnSegundoPlano(datos) {
  setImmediate(() => {
    registrarDesdeCompra(datos).catch((e) => console.error('[clientes] registro automático:', e.message));
  });
}

// Trae de una vez a todos los que ya compraron o apartaron con Jordyn
// (reservas de la página/bot y ventas del dueño en el panel). Sin repetidos.
async function traerHistorico() {
  await tablaLista;
  const r = await pool.query(`
    SELECT nombre, cedula, telefono, rifa_id, pagado, fecha FROM (
      SELECT nombre_cliente AS nombre, cedula, telefono, rifa_id,
             estado IN ('pendiente', 'aprobado') AS pagado, created_at AS fecha
        FROM reservas_cliente WHERE telefono IS NOT NULL
      UNION ALL
      SELECT nombre_comprador, cedula, telefono, rifa_id, TRUE, created_at
        FROM ventas
       WHERE reserva_id IS NULL AND telefono IS NOT NULL
         AND vendedor_id = (SELECT id FROM users WHERE rol = 'dueno' LIMIT 1)
    ) x ORDER BY fecha ASC`);

  // Una persona por teléfono, con lo último que se sabe de ella
  const personas = new Map();
  for (const f of r.rows) {
    const t10 = ult10(f.telefono);
    if (t10.length < 10) continue;
    const p = personas.get(t10) || { pagado: false };
    personas.set(t10, {
      nombre: String(f.nombre || '').trim() || p.nombre,
      cedula: soloDigitos(f.cedula).length >= 5 ? f.cedula : p.cedula,
      telefono: f.telefono,
      rifaId: f.rifa_id,
      pagado: p.pagado || f.pagado,
      fecha: f.fecha,
    });
  }

  let nuevos = 0, actualizados = 0;
  const lista = [...personas.values()].sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
  for (const p of lista) {
    try {
      const res = await registrarDesdeCompra(p);
      if (res === 'nuevo') nuevos += 1; else if (res === 'actualizado') actualizados += 1;
    } catch (e) { console.error('[clientes] histórico:', e.message); }
  }
  return { nuevos, actualizados, revisados: lista.length };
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

// {disponibles}: los números libres de la rifa, los mismos que ve el cliente en la
// página. Se calcula JUSTO al salir cada mensaje (envios.js), no al encolar, porque
// la tanda sale a goteo y los números cambian mientras tanto.
// Rifas de 2-3 cifras: todos los libres. De 4 cifras: 20 al azar + cuántos quedan.
// Van con un trébol entre número y número, de 5 por fila (con 10 la fila se parte en el celular).
function conTreboles(numeros) {
  const filas = [];
  for (let i = 0; i < numeros.length; i += 5) filas.push(numeros.slice(i, i + 5).join(' 🍀 '));
  return filas.join('\n');
}
async function disponiblesDe(rifaId) {
  if (!rifaId) return { texto: '', total: 0 };
  const reservas = require('./reservas');
  const rifa = await reservas.infoRifa(pool, rifaId);
  if (!rifa) return { texto: '', total: 0 };
  const cifras = Number(rifa.cifras) || 3;
  const agotado = '¡Ya no quedan números disponibles! 🙌';
  if (cifras >= 4) {
    const r = await reservas.numerosLibres(pool, rifa, { cantidad: 20 });
    if (!r.libres.length) return { texto: agotado, total: 0 };
    const resto = r.totalLibres - r.libres.length;
    return { texto: conTreboles(r.libres) + (resto > 0 ? `\n_…y ${resto} más en la página_` : ''), total: r.totalLibres };
  }
  const todos = Array.from({ length: 10 ** cifras }, (_, i) => String(i).padStart(cifras, '0'));
  const occ = await reservas.ocupacionNumeros(pool, rifa, todos);
  const libres = todos.filter((n) => occ[n].disponible);
  if (!libres.length) return { texto: agotado, total: 0 };
  return { texto: conTreboles(libres), total: libres.length };
}
const textoDisponibles = async (rifaId) => (await disponiblesDe(rifaId)).texto;

// "19:00:00" → "7:00 pm"
function fmtHora(h) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(h || ''));
  if (!m) return '';
  const hh = Number(m[1]);
  return `${((hh + 11) % 12) + 1}:${m[2]} ${hh < 12 ? 'am' : 'pm'}`;
}

// Llena la plantilla del cliente con los datos de la rifa, AL MOMENTO de salir:
// {nombre} {rifa} {premio} {fecha} {hora} {cuando} {precio} {precio_bs} {tasa}
// {tasa_pesos} {tasa_efectivo} {tasa_bcv} {cuentas} {cantidad} {disponibles}.
// Usa el mismo armado que el mensaje a vendedores (armarTexto), con el precio y el
// premio de la página (no los de cada ciudad). Una línea con datos vacíos no sale.
async function renderizar({ texto, rifaId = null, nombre = '' }) {
  let t = String(texto || '');
  if (!/\{\w+\}/.test(t)) return t.trim();
  // {nombre}: si no tiene nombre, "¡Hola!" en vez de "¡Hola !"
  const pn = primerNombre(nombre);
  t = t.replace(/ ?\{nombre\}/gi, pn ? ` ${pn}` : '').replace(/^ /gm, '');
  if (!rifaId) return t.replace(/\{(rifa|disponibles)\}/gi, '').trim();

  const rv = require('../whatsapp/recordatoriosVendedores');
  const { momentoDe } = require('./vendedoresRifa');
  const rifa = await rv.leerRifa(rifaId);
  if (!rifa) return t.trim();
  const [tasas, disp] = await Promise.all([
    rv.tasasDelDia().catch(() => ({})),
    /\{(disponibles|cantidad)\}/i.test(t) ? disponiblesDe(rifaId) : Promise.resolve({ texto: '', total: 0 }),
  ]);
  t = t.replace(/\{hora\}/gi, fmtHora(rifa.hora_sorteo));
  const momento = momentoDe(rifa.fecha_sorteo, rv.ahoraVE().fecha);
  t = rv.armarTexto({
    config: { mensaje: t }, rifa: { ...rifa, imagenes_ubicacion: [] },
    vendedor: { vendedor_nombre: '' }, momento, tasas, libres: disp.total, ubicacion: null,
  });
  return t.replace(/\{disponibles\}/gi, disp.texto).replace(/\n{3,}/g, '\n\n').trim();
}

// El texto final para un cliente: variables reemplazadas + línea de baja
// Las variables se llenan al salir (renderizar), así salen al día aunque la tanda tarde.
function armarNota(texto, { conBaja }) {
  return [String(texto || '').trim(), conBaja ? LINEA_BAJA : ''].filter(Boolean).join('\n\n');
}

// Prueba: el mismo mensaje, pero solo al teléfono que diga el dueño (no toca la vuelta)
async function enviarPrueba({ telefono, mensaje = '', imagenUrl = null, rifaId = null, rifaNombre = '', conBaja = true } = {}) {
  if (soloDigitos(telefono).length < 10) throw new Error('Escribe un teléfono válido');
  if (!envios.conectado()) throw new Error('WhatsApp no está conectado.');
  if (!String(mensaje || '').trim() && !imagenUrl) throw new Error('Escribe un mensaje o elige una rifa con imagen.');
  await plan.verificar(1);
  // La prueba sale de una vez: se llena ya, como le llegaría a un cliente llamado Jordyn
  const nota = await renderizar({ texto: armarNota(mensaje, { conBaja }), rifaId, nombre: 'Jordyn' });
  await envios.encolarPrueba({ destino: soloDigitos(telefono), imagenUrl: videos.videoDe(imagenUrl), nota, rifaId, rifaNombre });
}

// Envía la próxima tanda. imagenUrl y rifaNombre: la rifa elegida. mensaje: con {nombre} {rifa}.
async function enviarTanda({ mensaje = '', imagenUrl = null, rifaId = null, rifaNombre = '', tamano = TAM_DEFECTO, soloCompradores = false, conBaja = true } = {}) {
  await tablaLista;
  if (!envios.conectado()) throw new Error('WhatsApp no está conectado.');
  const texto = String(mensaje || '').trim();
  if (!texto && !imagenUrl) throw new Error('Escribe un mensaje o elige una rifa con imagen.');

  const activos = await activosCount();
  if (!activos) return { enviados: 0, vuelta: await cicloGuardado(), restantes: 0 };
  // El plan: que quepa la tanda entera hoy (si no, ni se empieza)
  await plan.verificar(Math.min(activos, Math.min(Math.max(Number(tamano) || TAM_DEFECTO, 1), TAM_MAX)));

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

  const publicidad = videos.videoDe(imagenUrl);   // si la principal de la rifa es un video, va el video
  let enviados = 0;
  for (const c of sel.rows) {
    try {
      const nota = armarNota(texto, { conBaja });
      await envios.encolarCliente({ nombre: c.nombre, destino: c.telefono, imagenUrl: publicidad, nota, rifaId, rifaNombre });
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
  MENSAJE_DEFECTO, LINEA_BAJA, TAM_DEFECTO, VARIABLES, renderizar,
  listar, crear, crearMuchos, actualizar, eliminar, bajaPorTelefono, alResponder,
  resumen, enviarTanda, enviarPrueba,
  registrarDesdeCompra, registrarEnSegundoPlano, traerHistorico, textoDisponibles,
};
