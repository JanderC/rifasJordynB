// ============================================================
//  /api/assistant — Asistente de IA por voz del panel (solo el dueño)
//   GET  /status              → si aparece el asistente y cuántos mensajes quedan
//   POST /chat                → respuesta en vivo (SSE)
//   POST /drafts/:id/confirm  → ejecuta un borrador (el dueño tocó «Confirmar»)
//   POST /drafts/:id/cancel
// ============================================================
const express = require('express');
const router = express.Router();
const { z } = require('zod');
const { authMiddleware } = require('../middleware/auth');
const agent = require('../services/assistant/agent');
const drafts = require('../services/assistant/drafts');
const db = require('../services/assistant/db');

const limiteDiario = () => { const n = parseInt(process.env.ASSISTANT_DAILY_LIMIT, 10); return n > 0 ? n : 100; };

// Solo el dueño. Si ASSISTANT_USER_IDS tiene ids, además debe estar en la lista
// (la lista restringe: nunca le abre la puerta a un vendedor).
function tieneAcceso(user) {
  if (user?.rol !== 'dueno') return false;
  const ids = String(process.env.ASSISTANT_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return !ids.length || ids.includes(String(user.id));
}
const soloAsistente = (req, res, next) => (tieneAcceso(req.user) ? next() : res.status(403).json({ error: 'No tienes acceso al asistente.' }));

router.use(authMiddleware);

router.get('/status', async (req, res) => {
  if (!tieneAcceso(req.user)) return res.json({ enabled: false, configured: false, model: null, limit: 0, remaining: 0 });
  try {
    const limit = limiteDiario();
    res.json({ enabled: true, configured: agent.configurado(), model: agent.MODELO(), limit, remaining: Math.max(0, limit - await db.usadosHoy(req.user.id)) });
  } catch (e) { console.error('[asistente] status:', e.message); res.status(500).json({ error: 'Error del servidor' }); }
});

const cuerpoChat = z.strictObject({
  message: z.string().trim().min(1, 'Escribe o dicta un mensaje').max(2000, 'El mensaje es muy largo (máximo 2000 caracteres)'),
  conversationId: z.uuid().nullish(),
  voice: z.boolean().optional(),
});

router.post('/chat', soloAsistente, async (req, res) => {
  const p = cuerpoChat.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0].message });

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const emit = (evento, datos) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${evento}\ndata: ${JSON.stringify(datos)}\n\n`); };
  const ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n'); }, 15000);
  const corte = new AbortController();
  res.on('close', () => { if (!res.writableEnded) corte.abort(); });

  try {
    const r = await agent.chat({
      user: req.user, auth: req.headers.authorization, message: p.data.message, conversationId: p.data.conversationId,
      voice: !!p.data.voice, limite: limiteDiario(), emit, signal: corte.signal,
    });
    emit('done', { conversationId: r.conversationId });
  } catch (e) {
    if (!corte.signal.aborted) {
      if (!(e instanceof agent.ErrorAmable)) console.error('[asistente] chat:', e.status || '', e.name, String(e.message || '').slice(0, 300));
      emit('error', { message: agent.mensajeDeError(e) });
    }
  } finally {
    clearInterval(ping);
    res.end();
  }
});

const idBorrador = (req, res) => {
  if (/^\d{1,15}$/.test(req.params.id)) return req.params.id;
  res.status(400).json({ error: 'Borrador inválido' });
  return null;
};
const responder = (res, r) => (r.ok ? res.json(r) : res.status(r.status || 400).json({ error: r.error }));

router.post('/drafts/:id/confirm', soloAsistente, async (req, res) => {
  const id = idBorrador(req, res);
  if (!id) return;
  try { responder(res, await drafts.confirmar({ id, user: req.user, auth: req.headers.authorization, tickets: req.body?.tickets })); }
  catch (e) { console.error('[asistente] confirmar:', e.message); res.status(500).json({ error: 'Error del servidor' }); }
});

router.post('/drafts/:id/cancel', soloAsistente, async (req, res) => {
  const id = idBorrador(req, res);
  if (!id) return;
  try { responder(res, await drafts.cancelar({ id, user: req.user })); }
  catch (e) { console.error('[asistente] cancelar:', e.message); res.status(500).json({ error: 'Error del servidor' }); }
});

module.exports = router;
module.exports.tieneAcceso = tieneAcceso;
