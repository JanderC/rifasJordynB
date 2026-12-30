// Pruebas del asistente de IA. No usan la base de datos ni la IA real:
// el "sistema" es un fetch simulado que anota cada llamada.   →  npm test
process.env.JWT_SECRET = 'prueba';
process.env.CLOUDINARY_CLOUD_NAME = 'nube';
delete process.env.ASSISTANT_USER_IDS;

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// ── Dobles: base de datos y tabla de borradores en memoria ───
const usuarios = {};
const poner = (ruta, exports) => { const f = require.resolve(ruta); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
const responderSql = async (sql, p) => ({ rows: /FROM users WHERE id/.test(sql) && usuarios[p?.[0]] ? [usuarios[p[0]]] : [], rowCount: 0 });
poner('../config/db', { query: responderSql, connect: async () => ({ query: responderSql, release() {} }), on() {} });

const mem = { borradores: [], mensajes: [], auditoria: [] };
poner('../services/assistant/db', {
  MINUTOS_BORRADOR: 30, tablasListas: Promise.resolve(),
  usadosHoy: async () => mem.mensajes.length,
  abrirMensaje: async (u, c, limite) => (mem.mensajes.length < limite ? mem.mensajes.push(1) : null),
  cerrarMensaje: async (id, uso, ok) => { mem.cierre = { uso, ok }; },
  crearBorrador: async (d) => { const f = { id: String(mem.borradores.length + 1), user_id: d.userId, conversation_id: d.conversationId, tool: d.tool, summary: d.summary, request: JSON.parse(JSON.stringify(d.request)), status: 'PENDIENTE', created_at: new Date() }; mem.borradores.push(f); return f; },
  borrador: async (id, u) => { const d = mem.borradores.find((x) => x.id === id && x.user_id === u); return d ? { ...d } : null; },
  vencido: (d) => Date.now() - new Date(d.created_at) > 30 * 60000,
  tomarBorrador: async (id, u) => { const d = mem.borradores.find((x) => x.id === id && x.user_id === u && x.status === 'PENDIENTE'); if (!d) return null; d.status = 'EJECUTANDO'; return d; },
  terminarBorrador: async (id, status, result) => { Object.assign(mem.borradores.find((x) => x.id === id), { status, result }); },
  cancelarBorradores: async (ids, u) => mem.borradores.filter((d) => ids.includes(d.id) && d.user_id === u && d.status === 'PENDIENTE').map((d) => Object.assign(d, { status: 'CANCELADO' })),
  borradoresDeConversacion: async (c) => mem.borradores.filter((d) => d.conversation_id === c),
  auditar: async (a) => { mem.auditoria.push(a); },
});

const { redact, toResult, crearCaller, MAX_CARACTERES } = require('../services/assistant/caller');
const { TOOLS, apiTools, runTool } = require('../services/assistant/tools');
const drafts = require('../services/assistant/drafts');
const agent = require('../services/assistant/agent');
const router = require('../routes/assistant');
const { parecido, hoyVE } = require('../services/assistant/textos');

// ── El "sistema" simulado ────────────────────────────────────
const RIFA = '11111111-1111-4111-8111-111111111111', RIFA2 = '22222222-2222-4222-8222-222222222222';
const R1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', R2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', A1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const en = (h) => new Date(Date.now() + h * 3600000).toISOString();
const base = () => ({
  rifas: [
    { id: RIFA, nombre: 'LA FRESA', premio: 'Moto', precio: '20000', moneda: 'COP', tipo: 'sencilla', cifras: 3, activa: true, estado: 'activa', ofertas: [{ cantidad: 2, precio_total: 30000 }], pago_diferido: true, diferido_max_numeros: 3, venta_minima: 1, total_ventas: 4 },
    { id: RIFA2, nombre: 'COROLLA', premio: 'Carro', precio: '50', moneda: 'USD', tipo: 'simultanea', cifras: 3, activa: true, estado: 'activa', ofertas: [], pago_diferido: false, venta_minima: 1 },
  ],
  pendientes: [
    { id: R1, rifa_id: RIFA, rifa_nombre: 'LA FRESA', numero: '045', nombre_cliente: 'Yusbeli Pérez', telefono: '04121234567', estado: 'pendiente', precio: '20000', moneda: 'COP', ofertas: [{ cantidad: 2, precio_total: 30000 }], comprobante_base64: 'data:image/png;base64,AAAA', comprobante_datos: { monto: '30.000' }, created_at: en(-1) },
    { id: R2, rifa_id: RIFA, rifa_nombre: 'LA FRESA', numero: '046', nombre_cliente: 'yusbeli pérez ', telefono: '04121234567', estado: 'pendiente', precio: '20000', moneda: 'COP', ofertas: [{ cantidad: 2, precio_total: 30000 }], created_at: en(-1) },
  ],
  apartados: [{ id: A1, rifa_id: RIFA, rifa_nombre: 'LA FRESA', numero: '100', nombre_cliente: 'Carlos Ruiz', telefono: '04141112233', estado: 'apartado', precio: '20000', moneda: 'COP', ofertas: [], apartado_hasta: en(20), tiene_abono: true, abonado: '5000', created_at: en(-5) }],
  abonos: [{ id: '7', rifa_id: RIFA, rifa_nombre: 'LA FRESA', moneda: 'COP', nombre_cliente: 'Carlos Ruiz', monto: 5000, numeros: ['100'], total: 20000, abonado: 5000, saldo: 15000, apartado_vigente: true }],
  libre: true,
  vendedores: [{ id: '33333333-3333-4333-8333-333333333333', nombre: 'Lorena Díaz', usuario: 'lorena', password: '$2a$10$abc', password_hash: 'xyz', token: 't', ubicacion: 'Barinas', activo: true, total_numeros_fijos: 3, rifas: [] }],
  lotes: [{ vendedor_id: 'v', vendedor_nombre: 'Lorena Díaz', lote_id: 'l1', por_pagar: 50000, abono: 10000, pendiente: 40000, total_numeros: 5 }],
});
let datos, llamadas;
const VACIO = { rifas: [], pendientes: [], apartados: [], abonos: [], vendedores: [], lotes: [], libre: true };
function sistema(url, op) {
  const u = new URL(url), p = u.pathname;
  llamadas.push({ metodo: op.method, ruta: p + u.search, headers: op.headers, body: op.body ? JSON.parse(op.body) : undefined });
  const ok = (x) => ({ ok: true, status: 200, json: async () => x });
  if (op.method !== 'GET') return ok({ ok: true, aprobados: 1 });
  if (p === '/api/rifas') return ok(datos.rifas);
  if (/^\/api\/rifas\/[^/]+$/.test(p)) return ok(datos.rifas.find((r) => p.endsWith(r.id)));
  if (p.endsWith('/disponibilidad')) return ok({ disponible: datos.libre });
  if (p.endsWith('/quien')) return ok({ compradores_en_linea: [], ventas_registradas: [], vendedores: datos.libre ? [] : [{ vendedor: 'Lorena Díaz' }], reservas_en_curso: [] });
  if (p === '/api/publico/admin/reservas') return ok(u.searchParams.get('estado') === 'apartado' ? datos.apartados : datos.pendientes);
  if (p === '/api/publico/admin/abonos') return ok(datos.abonos);
  if (/\/numero\/\d+$/.test(p)) return ok({ numero: p.split('/').pop(), estado: datos.libre ? 'disponible' : 'agotado' });
  if (p.endsWith('/numeros-disponibles')) return ok(datos.rifas.length ? [{ numero: '001', estado: 'disponible' }, { numero: '002', estado: 'vendido_1' }] : []);
  if (p.endsWith('/directorio')) return ok(datos.vendedores.filter((v) => v.nombre.toLowerCase().includes((u.searchParams.get('q') || '').toLowerCase())));
  if (/^\/api\/vendedores\/[^/]+$/.test(p)) return ok({ vendedor: datos.vendedores[0] });
  if (/\/caja\/rifas\/[^/]+\/vendedores$/.test(p)) return ok({ vendedores: datos.lotes });
  if (p.endsWith('/rifa-activa')) return ok({ rifa: datos.rifas[0] || null, deudas_vencidas: [], deudas_anteriores: [] });
  if (p.endsWith('/ventas-online')) return ok({ total_numeros: 0, total_monto: 0 });
  if (p === '/api/clientes' || p.endsWith('/resultados')) return ok([]);
  if (p.endsWith('/tasas')) return ok({});
  return ok({});
}
const fetchImpl = async (url, op) => sistema(url, op);
const ctx = () => { const c = crearCaller({ auth: 'Bearer x', fetchImpl }); return { get: (r) => c('GET', r) }; };
const correr = async (nombre, params) => { const r = await runTool(nombre, params, ctx()); return { ...r, datos: JSON.parse(r.content) }; };

beforeEach(() => { datos = base(); llamadas = []; mem.borradores = []; mem.mensajes = []; mem.auditoria = []; });

const DUENO = { id: '99999999-9999-4999-8999-999999999999', nombre: 'Dueño', rol: 'dueno', activo: true };
const VENDEDOR = { id: '88888888-8888-4888-8888-888888888888', nombre: 'V', rol: 'vendedor', activo: true };

describe('acceso', () => {
  test('solo el dueño; la lista restringe y nunca abre a un vendedor', () => {
    assert.equal(router.tieneAcceso(DUENO), true);
    assert.equal(router.tieneAcceso(VENDEDOR), false);
    assert.equal(router.tieneAcceso(undefined), false);
    process.env.ASSISTANT_USER_IDS = `otro, ${VENDEDOR.id}`;
    assert.equal(router.tieneAcceso(DUENO), false);
    assert.equal(router.tieneAcceso(VENDEDOR), false);
    process.env.ASSISTANT_USER_IDS = ` ${DUENO.id} ,otro`;
    assert.equal(router.tieneAcceso(DUENO), true);
    delete process.env.ASSISTANT_USER_IDS;
  });

  test('rutas: 401 sin sesión, vendedor sin asistente y 403 al chatear o confirmar', async () => {
    const express = require('express'), jwt = require('jsonwebtoken');
    usuarios[DUENO.id] = DUENO; usuarios[VENDEDOR.id] = VENDEDOR;
    const app = express().use(express.json()).use('/api/assistant', router);
    const srv = app.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}/api/assistant`;
    const h = (u) => ({ Authorization: `Bearer ${jwt.sign({ id: u.id }, 'prueba')}`, 'Content-Type': 'application/json' });
    try {
      assert.equal((await fetch(`${url}/status`)).status, 401);
      assert.equal((await fetch(`${url}/chat`, { method: 'POST' })).status, 401);
      const v = await (await fetch(`${url}/status`, { headers: h(VENDEDOR) })).json();
      assert.equal(v.enabled, false);
      const d = await (await fetch(`${url}/status`, { headers: h(DUENO) })).json();
      assert.deepEqual([d.enabled, d.limit, d.remaining, d.model], [true, 100, 100, 'claude-sonnet-5-6']);
      for (const ruta of ['chat', 'drafts/1/confirm', 'drafts/1/cancel']) {
        assert.equal((await fetch(`${url}/${ruta}`, { method: 'POST', headers: h(VENDEDOR), body: '{"message":"hola"}' })).status, 403);
      }
      assert.equal((await fetch(`${url}/chat`, { method: 'POST', headers: h(DUENO), body: JSON.stringify({ message: 'x'.repeat(2001) }) })).status, 400);
      assert.equal((await fetch(`${url}/chat`, { method: 'POST', headers: h(DUENO), body: JSON.stringify({ message: 'hola', rol: 'x' }) })).status, 400);
    } finally { srv.close(); srv.closeAllConnections(); }
  });
});

describe('caller', () => {
  test('el de lectura rechaza todo lo que no sea GET, sin llamar', async () => {
    const c = crearCaller({ auth: 'x', fetchImpl });
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) await assert.rejects(c(m, '/api/rifas', {}), /solo pueden leer/);
    assert.equal(llamadas.length, 0);
  });
  test('no puede llamarse a sí mismo ni salir de la API', async () => {
    const c = crearCaller({ auth: 'x', fetchImpl });
    for (const r of ['/api/assistant/status', '/api/Assistant/chat', '/api/rifas/../assistant/status', '/api/%61ssistant/status', '/api//assistant', '/api/x%2f..%2fassistant', '//evil.com/api/x', 'http://evil.com/api/x', '/otra']) {
      await assert.rejects(c('GET', r), /asistente|permitida|inválida/, r);
    }
    assert.equal(llamadas.length, 0);
  });
  test('el de escritura solo admite las rutas de los borradores y manda x-assistant-draft', async () => {
    const c = crearCaller({ auth: 'Bearer yo', soloLectura: false, draftId: 5, fetchImpl });
    for (const [m, r] of [['DELETE', `/api/rifas/${RIFA}`], ['PUT', '/api/tasas'], ['POST', '/api/clientes/enviar-tanda'], ['DELETE', '/api/numeros/venta/1']]) await assert.rejects(c(m, r, {}), /no está permitida/);
    assert.equal(llamadas.length, 0);
    await c('POST', '/api/caja/abonos', { a: 1 });
    assert.equal(llamadas[0].headers['x-assistant-draft'], '5');
    assert.equal(llamadas[0].headers.Authorization, 'Bearer yo');
  });
});

describe('redact y toResult', () => {
  test('quita claves sensibles a cualquier profundidad y archivos incrustados', () => {
    const r = redact({ nombre: 'A', password: 'x', a: [{ passwordHash: 'x', Token: 'x', ok: 1, b: { api_key: 'x', apiKey: 'x', clientSecret: 'x', session: {}, sessionId: 1, qrBase64: 'x', pin: 1, authorization: 'x', seed: 1 } }], foto: 'data:image/png;base64,AAAA' });
    assert.deepEqual(r, { nombre: 'A', a: [{ ok: 1, b: {} }], foto: '[archivo]' });
  });
  test('recorta resultados enormes y siguen siendo JSON', () => {
    const t = toResult({ total: 5000, items: Array.from({ length: 5000 }, (_, i) => ({ i, texto: 'x'.repeat(50) })) });
    assert.ok(t.length <= MAX_CARACTERES);
    const j = JSON.parse(t);
    assert.equal(j.recortado, true); assert.equal(j.total, 5000); assert.ok(j.items.length > 50);
    assert.ok(toResult({ x: 'y'.repeat(100000) }).length <= MAX_CARACTERES);
    assert.ok(toResult({ x: '"'.repeat(100000) }).length <= MAX_CARACTERES);
  });
});

describe('herramientas', () => {
  test('nombres únicos, sin SQL ni rutas genéricas, y esquemas estrictos', async () => {
    const n = TOOLS.map((t) => t.name);
    assert.equal(new Set(n).size, n.length);
    assert.ok(!n.some((x) => /sql|query|ejecutar|http|request|fetch|api/i.test(x)));
    for (const t of apiTools()) { assert.equal(t.input_schema.type, 'object'); assert.equal(t.input_schema.additionalProperties, false, t.name); assert.ok(t.description.length > 30); }
    const r = await runTool('ejecutar_sql', { sql: 'SELECT 1' }, ctx());
    assert.equal(r.ok, false); assert.match(r.content, /no existe/); assert.equal(llamadas.length, 0);
  });
  test('parámetros inválidos o de más se rechazan sin llamar a la API', async () => {
    for (const t of TOOLS) { const r = await runTool(t.name, { clave_rara: 1 }, ctx()); assert.equal(r.ok, false, t.name); }
    for (const [n, p] of [['buscar_numero', { rifa: 'x', numero: '12a' }], ['buscar_numero', { rifa: 'x', numero: 45 }], ['listar_rifas', { por_pagina: 500 }], ['listar_rifas', { pagina: 0 }], ['detalle_rifa', null], ['ganadores', 'hola'], ['historial_cliente', {}]]) {
      assert.equal((await runTool(n, p, ctx())).ok, false, n);
    }
    assert.equal(llamadas.length, 0);
  });
  test('fechas futuras, inexistentes o al revés se rechazan', async () => {
    const manana = hoyVE(new Date(Date.now() + 86400000));
    for (const p of [{ desde: hoyVE(), hasta: manana }, { desde: '2026-02-30', hasta: '2026-03-01' }, { desde: '2026-03-02', hasta: '2026-03-01' }, { desde: '2020-01-01', hasta: '2026-01-01' }, { desde: "2026-01-01' OR 1=1", hasta: '2026-01-02' }]) {
      assert.equal((await runTool('reporte_ventas', p, ctx())).ok, false, JSON.stringify(p));
    }
    assert.equal(llamadas.length, 0);
    assert.equal((await runTool('reporte_ventas', { desde: '2026-12-01', hasta: '2026-12-02' }, ctx())).ok, true);
  });
  test('sin datos no se rompen y dan total 0', async () => {
    datos = { ...VACIO };
    for (const [n, p] of [['listar_rifas', {}], ['buscar_cliente', { texto: 'ana' }], ['historial_cliente', { nombre: 'ana maria' }], ['comprobantes_pendientes', {}], ['apartados_sin_pagar', {}], ['listar_vendedores', {}], ['deudas_vendedores', {}], ['ganadores', {}]]) {
      const r = await correr(n, p); assert.equal(r.ok, true, n + r.content); assert.equal(r.datos.total, 0, n);
    }
    for (const n of ['resumen_del_dia', 'estado_caja', 'tasas_actuales']) assert.equal((await correr(n, {})).ok, true, n);
  });
  test('una falla de la API nunca lanza', async () => {
    const roto = { get: async () => { throw new TypeError('algo interno'); } };
    for (const t of TOOLS) { const r = await runTool(t.name, { rifa: 'x', numero: '1', desde: '2026-01-01', hasta: '2026-01-01' }, roto); assert.equal(r.ok, false); assert.doesNotMatch(r.content, /algo interno/); }
  });
  test('listar_vendedores y detalle_vendedor no filtran claves', async () => {
    for (const r of [await correr('listar_vendedores', {}), await correr('detalle_vendedor', { vendedor: 'lorena' })]) {
      assert.equal(r.ok, true); assert.match(r.content, /Lorena/); assert.doesNotMatch(r.content, /password|hash|\$2a|token|"t"/i);
    }
  });
  test('comprobantes: agrupa la compra, aplica la oferta y no manda la imagen', async () => {
    const r = await correr('comprobantes_pendientes', { cliente: 'jusbely peres' });
    assert.equal(r.datos.total, 1);
    assert.deepEqual(r.datos.items[0].numeros, ['045', '046']);
    assert.equal(r.datos.items[0].total_a_pagar, '30.000 pesos');
    assert.doesNotMatch(r.content, /base64|AAAA/);
  });
  test('nombres dictados: se parecen los que suenan igual', () => {
    for (const [a, b] of [['yusbeli', 'Jusbely Rodríguez'], ['yusbeli', 'Yusvelis Mora'], ['cesar hernandes', 'César Hernández']]) assert.ok(parecido(a, b) > 0.5, `${a}/${b}`);
    assert.equal(parecido('pedro', 'María López'), 0);
  });
  test('rifa ambigua: pregunta en vez de adivinar', async () => {
    datos.rifas.push({ ...datos.rifas[0], id: RIFA.replace('1', '4'), nombre: 'LA FRESA ESPECIAL' }, { ...datos.rifas[0], id: RIFA.replace('1', '5'), nombre: 'LA FRESA NUEVA' });
    datos.rifas[0].nombre = 'LA FRESA VIEJA';
    const r = await correr('detalle_rifa', { rifa: 'la fresa' });
    assert.equal(r.ok, false); assert.match(r.content, /varias/);
  });
});

const VALIDOS = {
  borrador_vender_numero: { rifa: 'la fresa', numero: '7', nombre_cliente: 'Ana Mora', metodo_pago: 'Efectivo' },
  borrador_apartar_numeros: { rifa: 'fresa', numeros: ['12', '013'], nombre_cliente: 'Ana Mora', telefono: '0412 999 8877' },
  borrador_aprobar_pago: { reserva_id: R1 },
  borrador_rechazar_pago: { reserva_id: R2, motivo: 'No llegó el dinero' },
  borrador_aprobar_abono: { abono_id: 7 },
  borrador_registrar_abono: { rifa: 'fresa', numero: '100', monto: 5000 },
  borrador_liberar_numero: { rifa: 'fresa', numeros: ['100'] },
  borrador_abono_vendedor: { rifa: 'fresa', vendedor: 'lorena', monto: 15000 },
};

describe('borradores', () => {
  test('todos solo hacen GET y devuelven llamadas permitidas', async () => {
    const nombres = TOOLS.filter((t) => t.name.startsWith('borrador_'));
    assert.deepEqual(nombres.map((t) => t.name).sort(), Object.keys(VALIDOS).sort());
    assert.ok(nombres.every((t) => t.borrador)); assert.ok(TOOLS.every((t) => !!t.borrador === t.name.startsWith('borrador_')));
    const { RUTAS_ESCRITURA } = require('../services/assistant/caller');
    for (const [n, p] of Object.entries(VALIDOS)) {
      const r = await correr(n, p);
      assert.equal(r.ok, true, n + r.content);
      assert.ok(r.borrador.summary && r.borrador.calls.length);
      for (const c of r.borrador.calls) assert.ok(RUTAS_ESCRITURA.some(([m, re]) => m === c.method && re.test(c.path)), c.path);
    }
    assert.ok(llamadas.length && llamadas.every((l) => l.metodo === 'GET'));
  });
  test('montos inválidos', async () => {
    for (const monto of [0, -5, NaN, Infinity, 2e9, '5000']) assert.equal((await runTool('borrador_registrar_abono', { ...VALIDOS.borrador_registrar_abono, monto }, ctx())).ok, false, String(monto));
    assert.equal(llamadas.length, 0);
    for (const [n, p] of [['borrador_registrar_abono', { monto: 15001 }], ['borrador_registrar_abono', { monto: 10.5 }], ['borrador_abono_vendedor', { monto: 40001 }], ['borrador_aprobar_abono', { monto_recibido: 15001 }]]) {
      assert.equal((await runTool(n, { ...VALIDOS[n], ...p }, ctx())).ok, false, n);
    }
  });
  test('números ocupados, fuera de rango o de rifas que no permiten apartar', async () => {
    assert.match((await runTool('borrador_apartar_numeros', { ...VALIDOS.borrador_apartar_numeros, rifa: 'corolla' }, ctx())).content, /no permite apartar/);
    assert.match((await runTool('borrador_apartar_numeros', { ...VALIDOS.borrador_apartar_numeros, numeros: ['1', '2', '3', '4'] }, ctx())).content, /máximo 3/);
    assert.match((await runTool('borrador_vender_numero', { ...VALIDOS.borrador_vender_numero, numero: '1234' }, ctx())).content, /3 cifras/);
    datos.libre = false;
    assert.match((await runTool('borrador_vender_numero', VALIDOS.borrador_vender_numero, ctx())).content, /lo tiene el vendedor Lorena/);
    assert.match((await runTool('borrador_apartar_numeros', VALIDOS.borrador_apartar_numeros, ctx())).content, /No están libres/);
  });
  test('liberar avisa si hay dinero abonado', async () => {
    assert.match((await correr('borrador_liberar_numero', VALIDOS.borrador_liberar_numero)).content, /dinero abonado \(5.000 pesos\)/);
  });

  const preparar = async (tool) => {
    const r = await correr(tool, VALIDOS[tool]);
    const { summary, details, calls, firma = null } = r.borrador;
    const d = await require('../services/assistant/db').crearBorrador({ userId: DUENO.id, conversationId: 'c', tool, summary, request: { params: r.params, details, calls, firma } });
    llamadas = [];
    return d;
  };
  const confirmar = (id, extra = {}) => drafts.confirmar({ id, user: DUENO, auth: 'Bearer x', fetchImpl, ...extra });
  const escrituras = () => llamadas.filter((l) => l.metodo !== 'GET');

  test('confirmar ejecuta una sola vez aunque se toque dos veces', async () => {
    const d = await preparar('borrador_abono_vendedor');
    const rs = await Promise.all([confirmar(d.id), confirmar(d.id)]);
    assert.equal(rs.filter((r) => r.ok).length, 1);
    assert.equal(escrituras().length, 1);
    assert.deepEqual(escrituras()[0].body, { lote_id: 'l1', monto: 15000, nota: 'Abono · vía asistente IA' });
    assert.equal(mem.borradores[0].status, 'CONFIRMADO');
    assert.equal((await confirmar(d.id)).status, 409);
    assert.ok(mem.auditoria.some((a) => a.accion === 'confirmado'));
  });
  test('no ejecuta: de otro usuario, vencido, cancelado o si algo cambió', async () => {
    let d = await preparar('borrador_abono_vendedor');
    assert.equal((await confirmar(d.id, { user: { id: 'otro' } })).status, 404);
    d.created_at = new Date(Date.now() - 31 * 60000);
    assert.equal((await confirmar(d.id)).status, 410);
    d = await preparar('borrador_abono_vendedor');
    assert.equal((await drafts.cancelar({ id: d.id, user: DUENO })).ok, true);
    assert.equal((await confirmar(d.id)).status, 409);
    d = await preparar('borrador_abono_vendedor');
    datos.lotes[0].pendiente = 39000;   // entregó dinero mientras tanto
    assert.match((await confirmar(d.id)).error, /Algo cambió/);
    d = await preparar('borrador_rechazar_pago');
    datos.pendientes = [];
    assert.match((await confirmar(d.id)).error, /ya no está pendiente/);
    assert.equal(escrituras().length, 0);
  });
  test('aprobar un pago exige la foto de cada número, de nuestro Cloudinary', async () => {
    const d = await preparar('borrador_aprobar_pago');
    const f = (numero, url = `https://res.cloudinary.com/nube/t-${numero}.png`) => ({ numero, url });
    for (const t of [undefined, [f('045')], [f('045'), f('046', 'https://evil.com/x.png')], [f('045'), f('046', 'https://res.cloudinary.com/otra/x.png')]]) assert.equal((await confirmar(d.id, { tickets: t })).status, 400);
    assert.equal(mem.borradores[0].status, 'PENDIENTE');
    const r = await confirmar(d.id, { tickets: [f('046'), f('045'), f('999')] });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(escrituras().map((e) => e.body.tickets.map((t) => t.numero)), [['045', '046']]);
  });
  test('no aprueba si al cliente le entró otro pago después de prepararlo', async () => {
    const d = await preparar('borrador_aprobar_pago');
    datos.pendientes.push({ ...datos.pendientes[0], id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', numero: '047' });
    const r = await confirmar(d.id, { tickets: ['045', '046'].map((numero) => ({ numero, url: `https://res.cloudinary.com/nube/${numero}.png` })) });
    assert.match(r.error, /Algo cambió/); assert.equal(escrituras().length, 0);
  });
});

// ── Conversación con una IA simulada ─────────────────────────
function iaFalsa(pasos) {
  const pedidos = [];
  return {
    pedidos,
    beta: { messages: { stream: (p) => {
      pedidos.push(JSON.parse(JSON.stringify(p)));
      const paso = pasos[Math.min(pedidos.length - 1, pasos.length - 1)];
      let alTexto = () => {};
      return { on: (e, f) => { if (e === 'text') alTexto = f; }, finalMessage: async () => {
        if (paso instanceof Error) throw paso;
        for (const b of paso.content) if (b.type === 'text') alTexto(b.text);
        return { usage: { input_tokens: 10, output_tokens: 5 }, ...paso };
      } };
    } } },
  };
}
const dice = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text }] });
const usa = (name, input, stop_reason = 'tool_use') => ({ stop_reason, content: [{ type: 'tool_use', id: `t${Math.random()}`, name, input }] });
async function hablar(cliente, extra = {}) {
  const eventos = [];
  const r = await agent.chat({ user: DUENO, auth: 'Bearer x', message: 'hola', limite: 100, cliente, fetchImpl, emit: (e, d) => eventos.push([e, d]), ...extra });
  return { ...r, eventos };
}

describe('conversación', () => {
  test('usa herramientas, crea el borrador y después cuenta qué pasó, sin editar lo anterior', async () => {
    const ia = iaFalsa([usa('borrador_abono_vendedor', VALIDOS.borrador_abono_vendedor), dice('Listo para confirmar.'), dice('Quedó registrado.')]);
    const r = await hablar(ia, { voice: true });
    assert.deepEqual(r.eventos.map((e) => e[0]), ['conversation', 'tool', 'draft', 'text']);
    assert.equal(mem.borradores[0].status, 'PENDIENTE');
    assert.equal(llamadas.filter((l) => l.metodo !== 'GET').length, 0);
    assert.match(ia.pedidos[0].messages[0].content, /Respuesta para VOZ/);
    await drafts.confirmar({ id: '1', user: DUENO, auth: 'x', fetchImpl });
    await hablar(ia, { conversationId: r.conversationId, message: '¿quedó?' });
    const [a, , c] = ia.pedidos;
    assert.match(c.messages.at(-1).content, /CONFIRMADO y ejecutado/);
    assert.deepEqual(c.system, a.system); assert.deepEqual(c.tools, a.tools);
    assert.deepEqual(c.messages.slice(0, ia.pedidos[1].messages.length), ia.pedidos[1].messages);
    assert.deepEqual([a.model, a.fallbacks, a.betas[0], a.output_config.effort], ['claude-sonnet-5-6', 'default', 'server-side-fallback-2026-07-01', 'medium']);
  });
  test('si el turno falla no se guarda y sus borradores se cancelan', async () => {
    const ia = iaFalsa([usa('borrador_abono_vendedor', VALIDOS.borrador_abono_vendedor), { stop_reason: 'refusal', content: [] }]);
    await assert.rejects(hablar(ia), agent.ErrorAmable);
    assert.equal(mem.borradores[0].status, 'CANCELADO');
    assert.equal(mem.cierre.ok, false);
    await hablar(iaFalsa([dice('hola')]));   // el usuario no queda bloqueado
  });
  test('herramienta cortada por tamaño no se ejecuta', async () => {
    await assert.rejects(hablar(iaFalsa([usa('listar_rifas', {}, 'max_tokens')])), /cortada/);
    assert.equal(llamadas.length, 0);
  });
  test('máximo 10 rondas de herramientas', async () => {
    const ia = iaFalsa([usa('listar_rifas', {})]);
    await assert.rejects(hablar(ia), /demasiadas consultas/);
    assert.equal(ia.pedidos.length, 12);
    assert.equal(llamadas.length, 10);
  });
  test('tope diario y conversación ajena', async () => {
    await assert.rejects(hablar(iaFalsa([dice('x')]), { limite: 0 }), /máximo de 0 mensajes/);
    const mia = await hablar(iaFalsa([dice('x')]));
    const ia = iaFalsa([dice('x')]);
    const otra = await hablar(ia, { user: { ...DUENO, id: 'otro' }, conversationId: mia.conversationId });
    assert.notEqual(otra.conversationId, mia.conversationId);
    assert.equal(ia.pedidos[0].messages.length, 1);
  });
  test('con clave de OpenRouter: otra dirección, su nombre de modelo y solo Anthropic', async () => {
    process.env.ASSISTANT_OPENROUTER_API_KEY = 'sk-or-v1-prueba';
    try {
      const c = agent.crearCliente();
      assert.deepEqual([c.baseURL, c.apiKey, c.authToken], ['https://openrouter.ai/api', null, 'sk-or-v1-prueba']);
      const ia = iaFalsa([dice('hola')]);
      await hablar(ia);
      const p = ia.pedidos[0];
      assert.deepEqual([p.model, p.provider, p.fallbacks, p.betas], ['anthropic/claude-sonnet-5.6', { only: ['anthropic'] }, undefined, undefined]);
      process.env.ASSISTANT_MODEL = 'anthropic/claude-opus-5.6';
      assert.equal(agent.MODELO(), 'anthropic/claude-opus-5.6');
      process.env.ASSISTANT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b:free';
      const otra = iaFalsa([dice('hola')]);
      await hablar(otra);
      assert.deepEqual([otra.pedidos[0].model, otra.pedidos[0].provider, otra.pedidos[0].betas], ['nvidia/nemotron-3-ultra-550b-a55b:free', undefined, undefined]);
    } finally { delete process.env.ASSISTANT_OPENROUTER_API_KEY; delete process.env.ASSISTANT_MODEL; }
    assert.equal(agent.MODELO(), 'claude-sonnet-5-6');
  });
  test('errores de la IA en palabras sencillas y sin repetir la clave', () => {
    const Anthropic = require('@anthropic-ai/sdk');
    const e = (s, type, message) => Anthropic.APIError.generate(s, { type: 'error', error: { type, message } }, message, new Headers());
    assert.match(agent.mensajeDeError(e(401, 'authentication_error', 'invalid x-api-key')), /clave/);
    assert.match(agent.mensajeDeError(e(400, 'invalid_request_error', 'Your credit balance is too low')), /créditos/);
    assert.match(agent.mensajeDeError(e(429, 'rate_limit_error', 'x')), /minuto/);
    assert.match(agent.mensajeDeError(e(529, 'overloaded_error', 'x')), /problemas/);
    assert.doesNotMatch(agent.mensajeDeError(new Error('sk-ant-123')), /sk-ant/);
  });
});
