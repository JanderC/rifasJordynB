// ============================================================
//  assistant/db.js — Tablas del asistente: borradores, consumo y auditoría
// ============================================================
const pool = require('../../config/db');
const { TZ } = require('./textos');

const MINUTOS_BORRADOR = 30;

const tablasListas = (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS assistant_drafts (
      id              BIGSERIAL PRIMARY KEY,
      user_id         UUID NOT NULL,
      conversation_id UUID NOT NULL,
      tool            TEXT NOT NULL,
      summary         TEXT NOT NULL,
      request         JSONB NOT NULL,
      status          TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK (status IN ('PENDIENTE','EJECUTANDO','CONFIRMADO','CANCELADO','ERROR')),
      result          JSONB,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at      TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_drafts_conv ON assistant_drafts (conversation_id);
    CREATE TABLE IF NOT EXISTS assistant_messages (
      id                 BIGSERIAL PRIMARY KEY,
      user_id            UUID NOT NULL,
      conversation_id    UUID NOT NULL,
      input_tokens       INT NOT NULL DEFAULT 0,
      output_tokens      INT NOT NULL DEFAULT 0,
      cache_read_tokens  INT NOT NULL DEFAULT 0,
      cache_write_tokens INT NOT NULL DEFAULT 0,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_messages_dia ON assistant_messages (user_id, created_at);
    CREATE TABLE IF NOT EXISTS assistant_audit (
      id              BIGSERIAL PRIMARY KEY,
      user_id         UUID NOT NULL,
      conversation_id UUID,
      draft_id        BIGINT,
      accion          TEXT NOT NULL,
      tool            TEXT NOT NULL,
      params          JSONB,
      result          TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_audit_fecha ON assistant_audit (created_at);`);
})();
tablasListas.catch((e) => console.error('[asistente] tablas:', e.message));

const INICIO_DIA = `(date_trunc('day', NOW() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')`;

async function usadosHoy(userId) {
  await tablasListas;
  const r = await pool.query(`SELECT COUNT(*)::int AS n FROM assistant_messages WHERE user_id = $1 AND created_at >= ${INICIO_DIA}`, [userId]);
  return r.rows[0].n;
}

// Aparta el cupo ANTES de llamar a la IA (dos mensajes a la vez no se saltan el tope). null = sin cupo
async function abrirMensaje(userId, conversationId, limite) {
  await tablasListas;
  const r = await pool.query(
    `INSERT INTO assistant_messages (user_id, conversation_id)
     SELECT $1, $2 WHERE (SELECT COUNT(*) FROM assistant_messages WHERE user_id = $1 AND created_at >= ${INICIO_DIA}) < $3
     RETURNING id`, [userId, conversationId, limite]);
  return r.rows[0]?.id ?? null;
}

// Un mensaje que falló sin gastar nada no cuenta para el tope
async function cerrarMensaje(id, uso, ok) {
  if (!ok && !uso.input && !uso.output && !uso.cacheRead && !uso.cacheWrite) {
    await pool.query(`DELETE FROM assistant_messages WHERE id = $1`, [id]);
    return;
  }
  await pool.query(
    `UPDATE assistant_messages SET input_tokens = $2, output_tokens = $3, cache_read_tokens = $4, cache_write_tokens = $5 WHERE id = $1`,
    [id, uso.input, uso.output, uso.cacheRead, uso.cacheWrite]);
}

async function crearBorrador({ userId, conversationId, tool, summary, request }) {
  await tablasListas;
  const r = await pool.query(
    `INSERT INTO assistant_drafts (user_id, conversation_id, tool, summary, request) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [userId, conversationId, tool, summary, JSON.stringify(request)]);
  return r.rows[0];
}

const vencido = (d) => Date.now() - new Date(d.created_at).getTime() > MINUTOS_BORRADOR * 60000;

async function borrador(id, userId) {
  await tablasListas;
  const r = await pool.query(`SELECT * FROM assistant_drafts WHERE id = $1 AND user_id = $2`, [id, userId]);
  return r.rows[0] || null;
}

// PENDIENTE → EJECUTANDO en un solo paso: de dos toques seguidos solo uno lo consigue
async function tomarBorrador(id, userId) {
  const r = await pool.query(
    `UPDATE assistant_drafts SET status = 'EJECUTANDO', decided_at = NOW()
      WHERE id = $1 AND user_id = $2 AND status = 'PENDIENTE' AND created_at > NOW() - INTERVAL '${MINUTOS_BORRADOR} minutes'
      RETURNING *`, [id, userId]);
  return r.rows[0] || null;
}

async function terminarBorrador(id, status, result) {
  await pool.query(`UPDATE assistant_drafts SET status = $2, result = $3, decided_at = NOW() WHERE id = $1`, [id, status, JSON.stringify(result ?? null)]);
}

// Cancela solo si sigue pendiente (nunca uno que ya se está ejecutando)
async function cancelarBorradores(ids, userId, motivo) {
  if (!ids.length) return [];
  const r = await pool.query(
    `UPDATE assistant_drafts SET status = 'CANCELADO', result = $3, decided_at = NOW()
      WHERE id = ANY($1::bigint[]) AND user_id = $2 AND status = 'PENDIENTE' RETURNING *`,
    [ids, userId, JSON.stringify({ motivo })]);
  return r.rows;
}

async function borradoresDeConversacion(conversationId, userId) {
  await tablasListas;
  const r = await pool.query(
    `SELECT id, tool, summary, status, result, created_at FROM assistant_drafts WHERE conversation_id = $1 AND user_id = $2 ORDER BY id`, [conversationId, userId]);
  return r.rows;
}

// La auditoría nunca tumba la operación, pero si falla queda en el registro del servidor
async function auditar({ userId, conversationId = null, draftId = null, accion, tool, params = null, result = null }) {
  try {
    await tablasListas;
    await pool.query(
      `INSERT INTO assistant_audit (user_id, conversation_id, draft_id, accion, tool, params, result) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [userId, conversationId, draftId, accion, String(tool).slice(0, 80), JSON.stringify(params), result == null ? null : String(result).slice(0, 2000)]);
  } catch (e) { console.error('[asistente] auditoría:', e.message); }
}

module.exports = {
  MINUTOS_BORRADOR, tablasListas, usadosHoy, abrirMensaje, cerrarMensaje, crearBorrador, borrador, vencido,
  tomarBorrador, terminarBorrador, cancelarBorradores, borradoresDeConversacion, auditar,
};
