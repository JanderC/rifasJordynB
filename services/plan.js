// ============================================================
//  plan.js — Plan contratado (mensualidad) y sus límites
//
//  El plan lo pone el administrador del sistema en Railway: variable PLAN del
//  backend ('premium'; sin ella o cualquier otro valor = 'basico'). Jordyn no
//  puede cambiarlo desde la página.
//
//  Qué limita (solo lo MASIVO; el bot y los tickets nunca se frenan, para no
//  dejar sin respuesta a los compradores):
//   - Difusión a vendedores (publicidad y números), cartera de clientes y
//     recordatorios de pago: básico = 0 al día (bloqueado), premium = 500 al día.
//   - Sesiones de WhatsApp vinculadas: básico 1 (solo el del negocio), premium 3.
//   - Historial de chats: básico ve los últimos 7 días; premium todo + descarga.
// ============================================================
const pool = require('../config/db');

const PLANES = {
  basico:  { clave: 'basico',  nombre: 'Básico',  masivosDia: 0,   sesiones: 1, historialDias: 7 },
  premium: { clave: 'premium', nombre: 'Premium', masivosDia: 500, sesiones: 3, historialDias: null },
};
const MENSAJE = 'Límite de mensajes alcanzado. Actualiza tu plan: 500 mensajes diarios, 3 sesiones vinculadas y respaldo de mensajes.';

const actual = () => (String(process.env.PLAN || '').trim().toLowerCase() === 'premium' ? PLANES.premium : PLANES.basico);

class LimitePlan extends Error {
  constructor(msg = MENSAJE) { super(msg); this.code = 'PLAN_LIMITE'; this.status = 402; }
}
const esLimite = (e) => e?.code === 'PLAN_LIMITE' || /Actualiza tu plan/i.test(String(e?.message || ''));

const tablaLista = pool.query(`
  CREATE TABLE IF NOT EXISTS plan_uso (
    fecha    DATE PRIMARY KEY,
    masivos  INTEGER NOT NULL DEFAULT 0
  )`).catch((e) => console.error('[plan] esquema:', e.message));

// El día de Venezuela (el contador se reinicia a medianoche de allá)
const HOY = `(NOW() AT TIME ZONE 'America/Caracas')::date`;

async function usadosHoy() {
  await tablaLista;
  return (await pool.query(`SELECT masivos FROM plan_uso WHERE fecha = ${HOY}`)).rows[0]?.masivos || 0;
}

// Antes de lanzar un envío masivo: ¿caben n más hoy? Si no, LimitePlan.
async function verificar(n = 1) {
  const p = actual();
  if (p.masivosDia <= 0) throw new LimitePlan();
  if ((await usadosHoy()) + n > p.masivosDia) throw new LimitePlan();
}

// Justo al salir cada mensaje masivo: lo cuenta (atómico). Si ya no cabe, LimitePlan.
async function consumir() {
  const p = actual();
  if (p.masivosDia <= 0) throw new LimitePlan();
  await tablaLista;
  const r = await pool.query(`
    INSERT INTO plan_uso (fecha, masivos) VALUES (${HOY}, 1)
    ON CONFLICT (fecha) DO UPDATE SET masivos = plan_uso.masivos + 1
     WHERE plan_uso.masivos < $1
    RETURNING masivos`, [p.masivosDia]);
  if (!r.rows[0]) throw new LimitePlan();
}

async function resumen() {
  const p = actual();
  return { ...p, usados_hoy: await usadosHoy(), mensaje: MENSAJE, bloqueado: p.masivosDia <= 0 };
}

module.exports = { PLANES, MENSAJE, actual, LimitePlan, esLimite, verificar, consumir, usadosHoy, resumen };
