// ============================================================
//  rifaOpciones.js — Opciones de cada rifa para la venta en línea
//   • publicada: si sale en la página del cliente (y la ofrece el bot)
//   • premio_segundo / premio_tercero: 2.º y 3.er premio de la rifa (texto, opcionales)
//   • premios_extra: PREMIOS ESPECIALES de la rifa, cada uno con su requisito para
//     participar y su propia fecha de sorteo (juega ese día, una sola vez): [{ nombre, detalle, requisito, fecha_sorteo }]
//   • pago_diferido: el cliente puede APARTAR sin pagar y pagar después,
//     hasta `diferido_limite_horas` antes del sorteo. Si no paga, el número
//     se libera. El bot le va recordando por WhatsApp.
// ============================================================
const pool = require('../config/db');
const vendedoresRifa = require('./vendedoresRifa');
const videos = require('./videos');
const { eliminarImagen, extraerPublicId } = require('../config/cloudinary');

const esquemaListo = (async () => {
  const sqls = [
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS publicada BOOLEAN NOT NULL DEFAULT TRUE`,
    // Moneda del precio: 'COP' o 'USD' (anclada al dólar). Precio, ofertas, ventas, abonos y caja van en esa moneda.
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS moneda VARCHAR(3) NOT NULL DEFAULT 'COP'`,
    // Publicidad según la ciudad del vendedor y mensaje programado a los vendedores
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS imagenes_ubicacion JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS recordatorio_vendedores JSONB NOT NULL DEFAULT '{}'::jsonb`,
    // Diseños de ticket por ciudad (para imprimir): [{ ubicacion, template_id }]; el principal es ticket_template_id
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS tickets_ubicacion JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS premios_extra JSONB NOT NULL DEFAULT '[]'::jsonb`,
    // Más fotos de la rifa (además de la principal, imagen_url): se ven como carrusel en la página
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS imagenes JSONB NOT NULL DEFAULT '[]'::jsonb`,
    // Quién envió el pago (métodos que lo piden, p. ej. Zelle)
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS pagador TEXT`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS premio_segundo TEXT`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS premio_tercero TEXT`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS pago_diferido BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS diferido_limite_horas SMALLINT NOT NULL DEFAULT 3`,
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS diferido_max_numeros SMALLINT NOT NULL DEFAULT 10`,
    // Venta mínima: cuántos números hay que llevar, como mínimo, en cada compra en línea (página y bot)
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS venta_minima SMALLINT NOT NULL DEFAULT 1`,
    // Recordatorios de pago en días y horas elegidos para ESTA rifa (momentos ISO); vacío = la frecuencia general del bot
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS recordatorios_programados JSONB NOT NULL DEFAULT '[]'::jsonb`,
    // La desactivación programada cierra las ventas pero la rifa sigue en la página del cliente ("¡Suerte para todos!")
    `ALTER TABLE rifas ADD COLUMN IF NOT EXISTS cerrada_visible BOOLEAN NOT NULL DEFAULT FALSE`,
    // Reserva apartada para pagar después (distinta del apartado corto del bot mientras llega el comprobante)
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS pago_diferido BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS recordatorios JSONB NOT NULL DEFAULT '[]'::jsonb`,
    `CREATE INDEX IF NOT EXISTS idx_reservas_diferidas ON reservas_cliente (rifa_id) WHERE estado = 'apartado' AND pago_diferido`,
    // Abonos (pagos parciales) de números apartados — ver services/abonos.js
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS tiene_abono BOOLEAN NOT NULL DEFAULT FALSE`,   // con abono confirmado no se libera solo
    `CREATE TABLE IF NOT EXISTS reserva_abonos (
       id                BIGSERIAL PRIMARY KEY,
       rifa_id           UUID NOT NULL REFERENCES rifas(id) ON DELETE CASCADE,
       reserva_ids       UUID[] NOT NULL DEFAULT '{}',       -- apartados a los que se abona
       nombre_cliente    TEXT,
       cedula            TEXT,
       telefono          TEXT,
       wa_jid            TEXT,
       monto             NUMERIC(14,2) NOT NULL,             -- en la moneda de las rifas (pesos)
       metodo_pago       TEXT,
       pagador           TEXT,                               -- quién envió el pago (si el método lo pide)
       comprobante_url   TEXT,
       comprobante_datos JSONB,
       origen            VARCHAR(20) NOT NULL DEFAULT 'web', -- web | whatsapp | panel
       estado            VARCHAR(12) NOT NULL DEFAULT 'pendiente',   -- pendiente | aprobado | rechazado
       aplicado          BOOLEAN NOT NULL DEFAULT FALSE,     -- ya quedó dentro de la venta final
       nota_admin        TEXT,
       created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `ALTER TABLE reserva_abonos ADD COLUMN IF NOT EXISTS pagador TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_abonos_rifa ON reserva_abonos (rifa_id, estado)`,
    `CREATE INDEX IF NOT EXISTS idx_abonos_reservas ON reserva_abonos USING GIN (reserva_ids)`,
  ];
  for (const sql of sqls) {
    try { await pool.query(sql); } catch (e) { console.error('[rifaOpciones] esquema:', e.message); }
  }
})();

// Columnas para los SELECT de rifas (alias de la tabla)
const COLUMNAS = (a = 'r') => `
  ${a}.publicada, COALESCE(${a}.premios_extra, '[]'::jsonb) AS premios_extra,
  ${a}.premio_segundo, ${a}.premio_tercero, COALESCE(${a}.imagenes, '[]'::jsonb) AS imagenes,
  ${a}.pago_diferido, ${a}.diferido_limite_horas, ${a}.diferido_max_numeros,
  COALESCE(${a}.recordatorios_programados, '[]'::jsonb) AS recordatorios_programados, COALESCE(${a}.cerrada_visible, FALSE) AS cerrada_visible,
  COALESCE(${a}.venta_minima, 1)::int AS venta_minima, ${a}.moneda,
  COALESCE(${a}.imagenes_ubicacion, '[]'::jsonb) AS imagenes_ubicacion, COALESCE(${a}.recordatorio_vendedores, '{}'::jsonb) AS recordatorio_vendedores,
  COALESCE(${a}.tickets_ubicacion, '[]'::jsonb) AS tickets_ubicacion`;

// Momentos válidos, sin repetir y en orden (máximo 12)
function limpiarProgramados(lista) {
  const ms = (Array.isArray(lista) ? lista : []).map((x) => new Date(x).getTime()).filter((t) => Number.isFinite(t));
  return [...new Set(ms)].sort((a, b) => a - b).slice(0, 12).map((t) => new Date(t).toISOString());
}

// Día en que se sortea un premio especial (los guardados antes lo traen como fecha_tope)
const fechaEspecial = (p) => [p?.fecha_sorteo, p?.fecha_tope].map(String).find((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)) || null;

function limpiarPremios(lista) {
  return (Array.isArray(lista) ? lista : [])
    .map((p) => ({
      nombre: String(p?.nombre ?? '').trim().slice(0, 120),
      detalle: String(p?.detalle ?? '').trim().slice(0, 200),
      requisito: String(p?.requisito ?? '').trim().slice(0, 200),             // qué hay que hacer para participar
      fecha_sorteo: fechaEspecial(p),                                          // qué día se sortea
    }))
    .filter((p) => p.nombre)
    .slice(0, 12);
}

// Una ciudad por diseño, sin repetir la ciudad (máximo 8)
function limpiarTicketsUbicacion(lista) {
  const vistas = new Set();
  return (Array.isArray(lista) ? lista : [])
    .map((x) => ({ ubicacion: String(x?.ubicacion || '').replace(/\s+/g, ' ').trim().slice(0, 80), template_id: Number(x?.template_id) }))
    .filter((x) => x.ubicacion && Number.isInteger(x.template_id) && x.template_id > 0 && !vistas.has(x.ubicacion.toLowerCase()) && vistas.add(x.ubicacion.toLowerCase()))
    .slice(0, 8);
}

// Guarda las opciones que vengan en el body (las que no vienen no se tocan)
async function guardar(db, rifaId, body = {}) {
  await esquemaListo;
  const sets = [];
  const vals = [];
  const poner = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (typeof body.publicada === 'boolean') poner('publicada', body.publicada);
  if (body.moneda === 'COP' || body.moneda === 'USD') poner('moneda', body.moneda);
  if (body.premios_extra !== undefined) poner('premios_extra', JSON.stringify(limpiarPremios(body.premios_extra)));
  if (body.imagenes !== undefined) {
    // Solo fotos ya subidas a Cloudinary o videos de este servidor (el panel los sube uno por uno); máximo 10
    const nuevas = (Array.isArray(body.imagenes) ? body.imagenes : []).filter((u) => /^https:\/\/res\.cloudinary\.com\//.test(String(u || '')) || videos.esPropio(u)).slice(0, 10);
    const { imagenes: antes = [], imagen_url: principal } = (await db.query(`SELECT COALESCE(imagenes, '[]'::jsonb) AS imagenes, imagen_url FROM rifas WHERE id = $1`, [rifaId])).rows[0] || {};
    poner('imagenes', JSON.stringify(nuevas));
    // Las que se quitaron se borran de Cloudinary (sin esperar: no debe frenar el guardado),
    // menos la que pasó a ser la principal
    antes.filter((u) => !nuevas.includes(u) && u !== principal).forEach((u) => { const id = extraerPublicId(u); if (id) eliminarImagen(id); });
  }
  if (body.premio_segundo !== undefined) poner('premio_segundo', String(body.premio_segundo ?? '').trim().slice(0, 160) || null);
  if (body.premio_tercero !== undefined) poner('premio_tercero', String(body.premio_tercero ?? '').trim().slice(0, 160) || null);
  if (typeof body.pago_diferido === 'boolean') poner('pago_diferido', body.pago_diferido);
  if (body.diferido_limite_horas !== undefined) poner('diferido_limite_horas', Math.min(72, Math.max(0, Math.round(Number(body.diferido_limite_horas)) || 0)));
  if (body.diferido_max_numeros !== undefined) poner('diferido_max_numeros', Math.min(50, Math.max(1, Math.round(Number(body.diferido_max_numeros)) || 10)));
  if (body.venta_minima !== undefined) poner('venta_minima', Math.min(50, Math.max(1, Math.round(Number(body.venta_minima)) || 1)));
  if (body.recordatorios_programados !== undefined) poner('recordatorios_programados', JSON.stringify(limpiarProgramados(body.recordatorios_programados)));
  if (body.imagenes_ubicacion !== undefined) poner('imagenes_ubicacion', JSON.stringify(vendedoresRifa.limpiarImagenes(body.imagenes_ubicacion)));
  if (body.tickets_ubicacion !== undefined) poner('tickets_ubicacion', JSON.stringify(limpiarTicketsUbicacion(body.tickets_ubicacion)));
  if (body.recordatorio_vendedores !== undefined) poner('recordatorio_vendedores', JSON.stringify(vendedoresRifa.limpiarConfig(body.recordatorio_vendedores)));
  // Al volver a activarla deja de ser una rifa "cerrada a la vista"
  if (body.activa === true) poner('cerrada_visible', false);
  if (!sets.length) return null;
  vals.push(rifaId);
  const r = await db.query(
    `UPDATE rifas SET ${sets.join(', ')} WHERE id = $${vals.length}
     RETURNING publicada, premios_extra, imagenes, premio_segundo, premio_tercero, pago_diferido, diferido_limite_horas, diferido_max_numeros,
               recordatorios_programados, cerrada_visible, venta_minima, moneda`, vals);
  return r.rows[0] || null;
}

// Premios especiales que todavía no se han sorteado (sin fecha, o que juegan hoy o después, hora de Venezuela)
function especialesVigentes(rifa) {
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Caracas' });
  return (Array.isArray(rifa?.premios_extra) ? rifa.premios_extra : []).filter((p) => p?.nombre && (!fechaEspecial(p) || fechaEspecial(p) >= hoy));
}
// "domingo 27 de diciembre"
function diaEspecial(p) {
  const f = fechaEspecial(p);
  return f ? new Date(`${f}T12:00:00-04:00`).toLocaleDateString('es-VE', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Caracas' }).replace(',', '') : '';
}
// "Moto Bera (requisito: participa con abonos de 10$; se sortea el domingo 27 de diciembre)"
function describirEspecial(p) {
  const extra = [p.detalle, p.requisito ? `requisito: ${p.requisito}` : null, diaEspecial(p) ? `se sortea el ${diaEspecial(p)}` : null].filter(Boolean).join('; ');
  return extra ? `${p.nombre} (${extra})` : p.nombre;
}

// Momento del sorteo (hora de Venezuela). Sin hora cargada se asume 8:00 p. m.
function momentoSorteo(rifa) {
  if (!rifa?.fecha_sorteo) return null;
  const fecha = String(rifa.fecha_sorteo).slice(0, 10);
  const hora = rifa.hora_sorteo ? String(rifa.hora_sorteo).slice(0, 8).padEnd(8, ':00').slice(0, 8) : '20:00:00';
  const d = new Date(`${fecha}T${hora}-04:00`);
  return isNaN(d.getTime()) ? null : d;
}

// Hasta cuándo se puede pagar un número apartado (Date) o null si la rifa no lo permite
function limiteDePago(rifa) {
  if (!rifa?.pago_diferido) return null;
  const sorteo = momentoSorteo(rifa);
  if (!sorteo) return null;
  return new Date(sorteo.getTime() - (Number(rifa.diferido_limite_horas) || 0) * 3600000);
}

// ¿Se puede apartar sin pagar ahora mismo? (queda al menos media hora para pagar)
function puedeApartarse(rifa) {
  const limite = limiteDePago(rifa);
  return !!limite && limite.getTime() - Date.now() > 30 * 60000;
}

// "sábado 4 de octubre a las 7:10 p. m."
function fmtLimite(d) {
  if (!d) return '';
  const dia = d.toLocaleDateString('es-VE', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Caracas' });
  // "7:10 pm" (sin puntos, para que la frase pueda terminar en punto sin duplicarlo)
  const hora = d.toLocaleTimeString('es-VE', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'America/Caracas' })
    .replace(/\s*([ap])\.\s*m\.?/i, (m, l) => ` ${l.toLowerCase()}m`);
  return `${dia} a las ${hora}`;
}

module.exports = { esquemaListo, COLUMNAS, guardar, limpiarPremios, especialesVigentes, describirEspecial, diaEspecial, momentoSorteo, limiteDePago, puedeApartarse, fmtLimite };
