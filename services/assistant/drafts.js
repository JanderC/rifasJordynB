// ============================================================
//  assistant/drafts.js — Confirmar o cancelar un borrador
//  Es el ÚNICO sitio donde el asistente escribe, y solo porque el dueño
//  tocó «Confirmar».
// ============================================================
const db = require('./db');
const { crearCaller, redact } = require('./caller');
const { runTool } = require('./tools');

// Compara sin importar el orden de las claves (jsonb las reordena)
const canon = (x) => (Array.isArray(x) ? x.map(canon)
  : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
const iguales = (a, b) => JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));

const falla = (status, error) => ({ ok: false, status, error });

// Las fotos del ticket: solo de nuestro Cloudinary y una por cada número del borrador
function validarTickets(ticket, tickets) {
  const nube = process.env.CLOUDINARY_CLOUD_NAME;
  const prefijo = `https://res.cloudinary.com/${nube ? `${nube}/` : ''}`;
  const lista = Array.isArray(tickets) ? tickets : [];
  const out = ticket.numeros.map((numero) => {
    const t = lista.find((x) => String(x?.numero) === numero);
    return t && typeof t.url === 'string' && t.url.length < 500 && t.url.startsWith(prefijo) ? { numero, url: t.url } : null;
  });
  return out.every(Boolean) ? out : null;
}

// Lo que quedó hecho, en una frase (o el error si el servidor no procesó nada)
function interpretar(r) {
  if (r?.procesadas === 0 || r?.liberados === 0 || r?.aprobados === 0) return { error: 'No se procesó nada: quizás ya se había hecho desde el panel.' };
  const avisos = [];
  if (r?.conflictos?.length) avisos.push(`No se pudieron apartar: ${r.conflictos.map((c) => c.numero).join(', ')}.`);
  if (r?.auto_rechazados) avisos.push('Uno de los números ya estaba vendido y se rechazó solo.');
  if (r?.waError) avisos.push('Quedó aprobado, pero el ticket no se pudo poner en cola: envíalo desde Reservas.');
  if (r?.sinTelefono) avisos.push('Quedó aprobado, pero el cliente no tiene teléfono para enviarle el ticket.');
  if (r?.pago_hasta_texto) avisos.push(`Puede pagar hasta el ${r.pago_hasta_texto}.`);
  if (r?.completo) avisos.push('Completó el pago: falta aprobarlo en Reservas.');
  return { avisos };
}

async function confirmar({ id, user, auth, tickets, fetchImpl }) {
  const previo = await db.borrador(id, user.id);
  if (!previo) return falla(404, 'No encontré ese borrador.');
  if (previo.status !== 'PENDIENTE') return falla(409, previo.status === 'EJECUTANDO' ? 'Ya se está ejecutando.' : 'Ese borrador ya se decidió.');
  const registro = { userId: user.id, conversationId: previo.conversation_id, draftId: id, tool: previo.tool, params: previo.request.params };
  if (db.vencido(previo)) {
    await db.cancelarBorradores([id], user.id, 'vencido');
    await db.auditar({ ...registro, accion: 'vencido' });
    return falla(410, `Ese borrador venció (duran ${db.MINUTOS_BORRADOR} minutos). Pídemelo otra vez.`);
  }

  let fotos = null;
  if (previo.request.details?.ticket) {
    fotos = validarTickets(previo.request.details.ticket, tickets);
    if (!fotos) return falla(400, 'No se pudieron preparar las fotos del ticket. Intenta de nuevo o apruébalo desde Reservas.');
  }

  const d = await db.tomarBorrador(id, user.id);
  if (!d) return falla(409, 'Ese borrador ya se está ejecutando.');

  const terminar = async (status, httpStatus, error, extra = {}) => {
    await db.terminarBorrador(id, status, redact({ ...(error ? { error } : {}), ...extra }));
    await db.auditar({ ...registro, accion: status === 'CONFIRMADO' ? 'confirmado' : 'error', result: error || 'Ejecutado' });
    return error ? falla(httpStatus, error) : { ok: true, summary: d.summary, ...extra };
  };

  try {
    // Se vuelve a validar con los mismos datos: si algo cambió desde que se preparó, no se ejecuta
    const leer = crearCaller({ auth, fetchImpl });
    const ahora = await runTool(d.tool, d.request.params, { get: (ruta) => leer('GET', ruta) });
    if (!ahora.ok) return await terminar('ERROR', 409, JSON.parse(ahora.content).error);
    if (!iguales(ahora.borrador.calls, d.request.calls) || !iguales(ahora.borrador.firma, d.request.firma)) {
      return await terminar('ERROR', 409, 'Algo cambió desde que preparé esto, así que no lo ejecuté. Pídemelo otra vez.');
    }

    const escribir = crearCaller({ auth, soloLectura: false, draftId: id, fetchImpl });
    const avisos = [];
    for (const c of d.request.calls) {
      const body = fotos ? { ...c.body, tickets: fotos, ticketUrls: fotos.map((f) => f.url) } : c.body;
      const r = interpretar(await escribir(c.method, c.path, body));
      if (r.error) return await terminar('ERROR', 409, r.error);
      avisos.push(...r.avisos);
    }
    return await terminar('CONFIRMADO', 200, null, { avisos });
  } catch (e) {
    if (e?.name !== 'ErrorApi') console.error('[asistente] confirmar:', e.message);
    return terminar('ERROR', 502, e?.name === 'ErrorApi' ? e.message : 'No se pudo ejecutar. Revisa en el panel si quedó hecho antes de repetirlo.');
  }
}

async function cancelar({ id, user }) {
  const [d] = await db.cancelarBorradores([id], user.id, 'cancelado por el usuario');
  if (!d) return falla(409, 'Ese borrador ya no se puede cancelar.');
  await db.auditar({ userId: user.id, conversationId: d.conversation_id, draftId: id, accion: 'cancelado', tool: d.tool, params: d.request.params });
  return { ok: true };
}

module.exports = { confirmar, cancelar, canon, iguales, validarTickets, interpretar };
