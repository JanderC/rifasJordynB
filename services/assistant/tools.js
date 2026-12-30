// ============================================================
//  assistant/tools.js — Lo que el asistente puede consultar y preparar
//   • Consultas: leen la API del panel (solo GET).
//   • borrador_*: solo VALIDAN (también con GET) y devuelven qué se haría:
//     { summary, details, calls:[{method,path,body}] }. Nada se ejecuta hasta
//     que el dueño toca «Confirmar» (assistant/drafts.js).
//  No existe (ni debe existir) una herramienta genérica de SQL o de rutas.
// ============================================================
const { z } = require('zod');
const { calcularPrecioReal } = require('../reservas');
const { toResult } = require('./caller');
const { plano, tel10, buscarParecidos, dinero, hoyVE, fechaHora } = require('./textos');

// Error que el modelo puede leer y explicar (no es una falla del sistema)
class Aviso extends Error {}

// ── Piezas de los esquemas ───────────────────────────────────
const pagina = z.number().int().min(1).max(500).default(1).describe('Página de resultados (empieza en 1)');
const porPagina = z.number().int().min(1).max(50).default(20).describe('Filas por página (máximo 50)');
const rifaTxt = z.string().trim().min(1).max(120).describe('Nombre (o parte del nombre o del premio) de la rifa, o su id');
const numeroTxt = z.string().trim().regex(/^\d{1,4}$/, 'El número debe tener de 1 a 4 cifras').describe('Número de la rifa como texto, con sus ceros: "045"');
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'id inválido');
const monto = z.number().positive('El monto debe ser mayor que cero').max(1e9, 'El monto está fuera de rango').describe('Monto en la moneda de la rifa');
const nombre = z.string().trim().min(3, 'Falta el nombre completo').max(80);
const telefono = z.string().trim().max(25).refine((t) => { const n = t.replace(/\D/g, '').length; return n >= 10 && n <= 15; }, 'Teléfono inválido: debe tener de 10 a 15 cifras');
const nota = z.string().trim().max(200);
const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha en formato AAAA-MM-DD')
  .refine((f) => { const d = new Date(`${f}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f; }, 'Esa fecha no existe')
  .refine((f) => f <= hoyVE(), 'La fecha no puede ser futura');
const metodo = z.string().trim().min(2).max(40).describe('Cómo pagó: Efectivo, Zelle, Pago Móvil, Nequi…');

// ── Ayudas ───────────────────────────────────────────────────
const paginar = (lista, { pagina: p = 1, por_pagina: n = 20 }) => ({
  total: lista.length, pagina: p, paginas: Math.max(1, Math.ceil(lista.length / n)), items: lista.slice((p - 1) * n, p * n),
});
const enc = encodeURIComponent;
const lista = (x) => (Array.isArray(x) ? x : []);
const num = (x) => String(x ?? '').trim();
const contar = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

async function buscarRifa(ctx, texto) {
  const rifas = lista(await ctx.get('/api/rifas'));
  const porId = rifas.find((r) => r.id === texto);
  if (porId) return porId;
  const exactas = rifas.filter((r) => plano(r.nombre) === plano(texto));
  const r = exactas.length ? exactas.map((x) => ({ x, puntos: 1 })) : buscarParecidos(rifas, texto, (x) => `${x.nombre} ${x.premio || ''}`);
  // Entre parecidas mandan las que están en venta (hay rifas archivadas con el mismo nombre)
  const activas = r.filter((c) => c.x.activa);
  const cand = activas.length ? activas : r;
  if (!cand.length) throw new Aviso(`No encontré ninguna rifa parecida a "${texto}". En venta: ${rifas.filter((x) => x.activa).map((x) => x.nombre).join(', ') || 'ninguna'}.`);
  const mejores = cand.filter((c) => c.puntos >= cand[0].puntos - 0.05);
  if (mejores.length > 1) throw new Aviso(`Hay varias rifas que coinciden con "${texto}": ${mejores.slice(0, 8).map((c) => c.x.nombre).join(', ')}. Pregunta cuál es.`);
  return cand[0].x;
}

function normalizar(numero, rifa) {
  const cifras = Number(rifa.cifras) || 3;
  if (numero.length > cifras) throw new Aviso(`Los números de ${rifa.nombre} son de ${cifras} cifras: ${numero} no existe.`);
  return numero.padStart(cifras, '0');
}
const exigirActiva = (rifa) => { if (!rifa.activa || (rifa.estado && rifa.estado !== 'activa')) throw new Aviso(`La rifa ${rifa.nombre} no está en venta.`); };

const quienTiene = (ctx, rifa, n) => ctx.get(`/api/wa-chat/resultados/quien?rifa_id=${enc(rifa.id)}&numero=${enc(n)}`);
const reservasCon = async (ctx, estado) => lista(await ctx.get(`/api/publico/admin/reservas?estado=${estado}`));
const vigente = (r) => !!r.tiene_abono || new Date(r.apartado_hasta).getTime() > Date.now();
const totalDe = (filas) => calcularPrecioReal(filas.length, filas[0].ofertas, Number(filas[0].precio));

// Un comprobante cubre todas las reservas pendientes del mismo nombre en la rifa
// (la misma regla con la que el servidor las aprueba juntas)
const claveCompra = (r) => `${r.rifa_id}|${String(r.nombre_cliente || '').trim().toLowerCase()}`;
// Los apartados se agrupan por teléfono, igual que los abonos
const claveApartado = (r) => `${r.rifa_id}|${tel10(r.telefono) || r.wa_jid || plano(r.nombre_cliente)}`;
function agrupar(filas, clave) {
  const m = new Map();
  for (const f of filas) { const k = clave(f); if (!m.has(k)) m.set(k, []); m.get(k).push(f); }
  return [...m.values()];
}

// Del comprobante leído con IA solo pasan los datos sueltos (texto corto), nunca la imagen
function lectura(datos) {
  if (!datos || typeof datos !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(datos)) if (['string', 'number', 'boolean'].includes(typeof v) && String(v).length <= 120) out[k] = v;
  return Object.keys(out).length ? out : null;
}

function fichaApartado(g) {
  const total = totalDe(g), abonado = Number(g[0].abonado) || 0;
  return {
    cliente: g[0].nombre_cliente, telefono: g[0].telefono, rifa: g[0].rifa_nombre, numeros: g.map((x) => num(x.numero)),
    total: dinero(total, g[0].moneda), abonado: dinero(abonado, g[0].moneda), le_falta: dinero(Math.max(total - abonado, 0), g[0].moneda),
    puede_pagar_hasta: fechaHora(g.map((x) => x.apartado_hasta).filter(Boolean).sort()[0]), apartado_el: fechaHora(g[0].created_at),
  };
}

async function buscarVendedor(ctx, texto) {
  if (uuid.safeParse(texto).success) return { id: texto };
  let todos = lista(await ctx.get(`/api/vendedores/directorio?q=${enc(texto)}`));
  if (!todos.length) todos = lista(await ctx.get('/api/vendedores/directorio'));
  return unico(todos, texto, (v) => v.nombre, 'vendedor');
}
function unico(todos, texto, campo, que) {
  const exactos = todos.filter((v) => plano(campo(v)) === plano(texto));
  const cand = exactos.length ? exactos.map((x) => ({ x, puntos: 1 })) : buscarParecidos(todos, texto, campo);
  if (!cand.length) throw new Aviso(`No encontré ningún ${que} parecido a "${texto}".`);
  const mejores = cand.filter((c) => c.puntos >= cand[0].puntos - 0.05);
  if (mejores.length > 1) throw new Aviso(`Hay varios que coinciden con "${texto}": ${mejores.slice(0, 8).map((c) => campo(c.x)).join(', ')}. Pregunta cuál es (nombre completo).`);
  return cand[0].x;
}

// ── Consultas ────────────────────────────────────────────────
const LECTURA = [
  {
    name: 'resumen_del_dia', etiqueta: 'Revisando el día…',
    description: 'Resumen de hoy: ventas en línea y registradas de hoy, comprobantes y abonos por aprobar, chats que esperan respuesta y los próximos sorteos. Úsala para "¿cómo vamos hoy?".',
    schema: z.strictObject({}),
    async run(_, ctx) {
      const hoy = hoyVE();
      const [ventas, pendientes, abonos, chats, rifas] = await Promise.all([
        ctx.get(`/api/reportes/ventas?desde=${hoy}&hasta=${hoy}`), reservasCon(ctx, 'pendiente'),
        ctx.get('/api/publico/admin/abonos?estado=pendiente'), ctx.get('/api/wa-chat/resumen'), ctx.get('/api/rifas')]);
      return {
        fecha: hoy, ventas_de_hoy: ventas,
        pagos_por_aprobar: agrupar(pendientes, claveCompra).length, numeros_por_aprobar: pendientes.length,
        abonos_por_confirmar: lista(abonos).length,
        chats: { sin_leer: chats?.no_leidos ?? 0, piden_atencion: chats?.atencion ?? 0 },
        proximos_sorteos: lista(rifas).filter((r) => r.activa && r.fecha_sorteo && r.fecha_sorteo >= hoy)
          .sort((a, b) => a.fecha_sorteo.localeCompare(b.fecha_sorteo)).slice(0, 8)
          .map((r) => ({ rifa: r.nombre, fecha: r.fecha_sorteo, hora: r.hora_sorteo, vendidos: r.total_ventas })),
      };
    },
  },
  {
    name: 'listar_rifas', etiqueta: 'Consultando rifas…',
    description: 'Lista las rifas con precio, fecha de sorteo, moneda y números vendidos. Por defecto solo las que están en venta.',
    schema: z.strictObject({ cuales: z.enum(['en_venta', 'todas']).default('en_venta'), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const rifas = lista(await ctx.get('/api/rifas')).filter((r) => p.cuales === 'todas' || r.activa);
      return paginar(rifas.map((r) => ({
        id: r.id, nombre: r.nombre, premio: r.premio, precio: dinero(r.precio, r.moneda), tipo: r.tipo, cifras: r.cifras,
        fecha_sorteo: r.fecha_sorteo, hora_sorteo: r.hora_sorteo, loteria: r.loteria_ref, en_venta: r.activa, vendidos: r.total_ventas,
      })), p);
    },
  },
  {
    name: 'detalle_rifa', etiqueta: 'Consultando la rifa…',
    description: 'Todo sobre una rifa: premios, ofertas, avance de venta (vendidos, reservados, en manos de vendedores, disponibles) y dinero de la venta en línea.',
    schema: z.strictObject({ rifa: rifaTxt }),
    async run(p, ctx) {
      const base = await buscarRifa(ctx, p.rifa);
      const [r, avance, linea] = await Promise.all([
        ctx.get(`/api/rifas/${enc(base.id)}`), ctx.get(`/api/publico/rifas/${enc(base.id)}/progreso`), ctx.get(`/api/caja/rifas/${enc(base.id)}/ventas-online`)]);
      return {
        id: r.id, nombre: r.nombre, premio: r.premio, segundo_premio: r.premio_segundo, tercer_premio: r.premio_tercero, premios_especiales: r.premios_extra,
        precio: dinero(r.precio, r.moneda), ofertas: r.ofertas, tipo: r.tipo, cifras: r.cifras, fecha_sorteo: r.fecha_sorteo, hora_sorteo: r.hora_sorteo,
        loteria: r.loteria_ref, en_venta: r.activa, permite_apartar_sin_pagar: r.pago_diferido, venta_minima: r.venta_minima,
        avance: avance && { total: avance.total, vendidos: avance.vendidos, reservados: avance.reservados, en_vendedores: avance.asignados_vendedor, disponibles: avance.disponibles, porcentaje_ocupado: avance.pct },
        venta_en_linea: linea && { numeros: linea.total_numeros, monto: dinero(linea.total_monto, r.moneda) },
      };
    },
  },
  {
    name: 'buscar_numero', etiqueta: 'Buscando el número…',
    description: 'Dice quién tiene un número en una rifa (comprador, vendedor o reserva en curso) o si está libre.',
    schema: z.strictObject({ rifa: rifaTxt, numero: numeroTxt }),
    async run(p, ctx) {
      const rifa = await buscarRifa(ctx, p.rifa);
      const numero = normalizar(p.numero, rifa);
      const q = await quienTiene(ctx, rifa, numero);
      const grupos = ['compradores_en_linea', 'ventas_registradas', 'vendedores', 'reservas_en_curso'];
      return { rifa: rifa.nombre, ...q, numero, nadie_lo_tiene: grupos.every((g) => !lista(q?.[g]).length), simultanea_dos_series: rifa.tipo === 'simultanea' };
    },
  },
  {
    name: 'numeros_disponibles', etiqueta: 'Buscando números libres…',
    description: 'Números libres de una rifa. Se puede filtrar por terminación. En rifas de 4 cifras devuelve una muestra.',
    schema: z.strictObject({ rifa: rifaTxt, termina_en: z.string().regex(/^\d{1,3}$/).optional().describe('Solo los que terminan en estas cifras'), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const rifa = await buscarRifa(ctx, p.rifa);
      const r = await ctx.get(`/api/publico/rifas/${enc(rifa.id)}/numeros-disponibles`);
      if (!Array.isArray(r)) {
        const s = await ctx.get(`/api/publico/rifas/${enc(rifa.id)}/sugerencias?cantidad=20${p.termina_en ? `&termina=${p.termina_en}` : ''}`);
        return { rifa: rifa.nombre, total: Number(s?.total_libres) || 0, muestra: true, items: lista(s?.numeros) };
      }
      const libres = [...new Set(r.filter((x) => x.estado === 'disponible').map((x) => num(x.numero)))].filter((n) => !p.termina_en || n.endsWith(p.termina_en));
      return { rifa: rifa.nombre, ...paginar(libres, p) };
    },
  },
  {
    name: 'buscar_cliente', etiqueta: 'Buscando al cliente…',
    description: 'Busca clientes por nombre (tolera errores de dictado) o por teléfono, en la cartera y en las compras. Devuelve candidatos con su teléfono.',
    schema: z.strictObject({ texto: z.string().trim().min(2).max(80).describe('Nombre o teléfono'), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const [cartera, reservas, apartados] = await Promise.all([ctx.get('/api/clientes'), reservasCon(ctx, 'todos'), reservasCon(ctx, 'apartado')]);
      const m = new Map();
      const anotar = (nombreC, tel, extra) => {
        const k = tel10(tel) || plano(nombreC);
        if (!k) return;
        const c = m.get(k) || { nombre: nombreC, telefono: tel || null, numeros_comprados: 0, apartados_sin_pagar: 0 };
        if (extra) c[extra] += 1;
        m.set(k, c);
      };
      for (const c of lista(cartera)) anotar(c.nombre, c.telefono);
      for (const r of reservas) anotar(r.nombre_cliente, r.telefono, r.estado === 'aprobado' ? 'numeros_comprados' : null);
      for (const r of apartados.filter(vigente)) anotar(r.nombre_cliente, r.telefono, 'apartados_sin_pagar');
      const d = p.texto.replace(/\D/g, '');
      const hallados = d.length >= 4 && !/[a-z]/i.test(p.texto)
        ? [...m.values()].filter((c) => String(c.telefono || '').replace(/\D/g, '').includes(d.replace(/^0/, '')))
        : buscarParecidos([...m.values()], p.texto, (c) => c.nombre).map((r) => r.x);
      return paginar(hallados, p);
    },
  },
  {
    name: 'historial_cliente', etiqueta: 'Revisando el historial…',
    description: 'Compras, pagos por aprobar, apartados y rechazos de UN cliente, por su teléfono (preferido) o su nombre.',
    schema: z.strictObject({ telefono: telefono.optional(), nombre: nombre.optional(), pagina, por_pagina: porPagina })
      .refine((p) => p.telefono || p.nombre, 'Indica el teléfono o el nombre del cliente'),
    async run(p, ctx) {
      const [otras, apartados] = await Promise.all([reservasCon(ctx, 'todos'), reservasCon(ctx, 'apartado')]);
      let filas = [...apartados.filter(vigente), ...otras];
      if (p.telefono) filas = filas.filter((r) => tel10(r.telefono) === tel10(p.telefono));
      else {
        const clientes = agrupar(filas, (r) => tel10(r.telefono) || plano(r.nombre_cliente)).map((g) => ({ nombre: g[0].nombre_cliente, g }));
        const c = buscarParecidos(clientes, p.nombre, (x) => x.nombre);
        if (c.length > 1 && c[1].puntos >= c[0].puntos - 0.05) {
          return { varios_clientes: true, aviso: 'Hay varios: pregunta cuál es y repite con su teléfono.', items: c.slice(0, 10).map(({ x }) => ({ nombre: x.nombre, telefono: x.g[0].telefono })), total: c.length };
        }
        filas = c[0]?.x.g || [];
      }
      return {
        cliente: filas[0]?.nombre_cliente || p.nombre || null, telefono: filas[0]?.telefono || p.telefono || null,
        ...paginar(filas.map((r) => ({
          rifa: r.rifa_nombre, numero: num(r.numero), estado: r.estado === 'apartado' ? 'apartado sin pagar' : r.estado, metodo_pago: r.metodo_pago,
          precio: dinero(r.precio, r.moneda), fecha: fechaHora(r.created_at), ticket: r.envio_estado || null,
        })), p),
      };
    },
  },
  {
    name: 'comprobantes_pendientes', etiqueta: 'Consultando comprobantes…',
    description: 'Pagos con comprobante y abonos que esperan aprobación. Da el reserva_id o abono_id que piden los borradores para aprobar o rechazar.',
    schema: z.strictObject({ rifa: rifaTxt.optional(), cliente: z.string().trim().min(2).max(80).optional().describe('Filtrar por nombre del cliente'), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const rifa = p.rifa ? await buscarRifa(ctx, p.rifa) : null;
      const [reservas, abonos] = await Promise.all([reservasCon(ctx, 'pendiente'), ctx.get('/api/publico/admin/abonos?estado=pendiente')]);
      let items = [
        ...agrupar(reservas, claveCompra).map((g) => ({
          tipo: 'pago', reserva_id: g[0].id, rifa_id: g[0].rifa_id, cliente: g[0].nombre_cliente, telefono: g[0].telefono, rifa: g[0].rifa_nombre,
          numeros: g.map((x) => num(x.numero)), total_a_pagar: dinero(totalDe(g), g[0].moneda), metodo_pago: g[0].metodo_pago, pagador: g[0].pagador,
          comprobante: g.some((x) => x.comprobante_base64) ? 'sí' : 'NO TIENE', leido_del_comprobante: lectura(g[0].comprobante_datos), llego: fechaHora(g[0].created_at),
        })),
        ...lista(abonos).map((a) => ({
          tipo: 'abono', abono_id: Number(a.id), rifa_id: a.rifa_id, cliente: a.nombre_cliente, telefono: a.telefono, rifa: a.rifa_nombre, numeros: a.numeros,
          monto_del_abono: dinero(a.monto, a.moneda), le_falta_antes_de_este: a.saldo == null ? null : dinero(a.saldo, a.moneda), metodo_pago: a.metodo_pago,
          leido_del_comprobante: lectura(a.comprobante_datos), llego: fechaHora(a.created_at), apartado_vigente: a.apartado_vigente,
        })),
      ];
      if (rifa) items = items.filter((x) => x.rifa_id === rifa.id);
      if (p.cliente) items = buscarParecidos(items, p.cliente, (x) => x.cliente).map((r) => r.x);
      return paginar(items.map(({ rifa_id, ...x }) => x), p);
    },
  },
  {
    name: 'apartados_sin_pagar', etiqueta: 'Consultando apartados…',
    description: 'Clientes con números apartados que todavía no pagan: cuánto deben, cuánto abonaron y hasta cuándo pueden pagar.',
    schema: z.strictObject({ rifa: rifaTxt.optional(), cliente: z.string().trim().min(2).max(80).optional(), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const rifa = p.rifa ? await buscarRifa(ctx, p.rifa) : null;
      let grupos = agrupar((await reservasCon(ctx, 'apartado')).filter((r) => vigente(r) && (!rifa || r.rifa_id === rifa.id)), claveApartado).map(fichaApartado);
      if (p.cliente) grupos = buscarParecidos(grupos, p.cliente, (x) => x.cliente).map((r) => r.x);
      return paginar(grupos, p);
    },
  },
  {
    name: 'reporte_ventas', etiqueta: 'Consultando ventas…',
    description: 'Ventas entre dos fechas (hora de Venezuela), con totales por moneda, por rifa, por canal y por día. Pesos y dólares van separados: no los sumes.',
    schema: z.strictObject({ desde: fecha, hasta: fecha, rifa: rifaTxt.optional() })
      .refine((p) => p.desde <= p.hasta, 'La fecha inicial va antes que la final')
      .refine((p) => (new Date(p.hasta) - new Date(p.desde)) / 86400000 <= 366, 'Máximo un año por consulta'),
    async run(p, ctx) {
      const rifa = p.rifa ? await buscarRifa(ctx, p.rifa) : null;
      return ctx.get(`/api/reportes/ventas?desde=${p.desde}&hasta=${p.hasta}${rifa ? `&rifa_id=${enc(rifa.id)}` : ''}`);
    },
  },
  {
    name: 'listar_vendedores', etiqueta: 'Consultando vendedores…',
    description: 'Lista de vendedores (nombre, ciudad, números fijos y rifas en las que participa). Se puede filtrar por nombre o ciudad.',
    schema: z.strictObject({ texto: z.string().trim().max(80).optional().describe('Nombre o ciudad'), solo_activos: z.boolean().default(true), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      let v = lista(await ctx.get(`/api/vendedores/directorio?q=${enc(p.texto || '')}`));
      if (!v.length && p.texto) v = buscarParecidos(lista(await ctx.get('/api/vendedores/directorio')), p.texto, (x) => x.nombre).map((r) => r.x);
      return paginar(v.filter((x) => !p.solo_activos || x.activo).map((x) => ({
        id: x.id, nombre: x.nombre, ciudad: x.ubicacion, activo: x.activo, numeros_fijos: x.total_numeros_fijos, rifas_activas: lista(x.rifas).filter((r) => r.activa).length,
      })), p);
    },
  },
  {
    name: 'detalle_vendedor', etiqueta: 'Consultando al vendedor…',
    description: 'Ficha de un vendedor: teléfono, ciudad y las rifas donde participa con cuántos números tiene.',
    schema: z.strictObject({ vendedor: z.string().trim().min(2).max(80).describe('Nombre o id del vendedor') }),
    async run(p, ctx) {
      const v = await buscarVendedor(ctx, p.vendedor);
      const d = await ctx.get(`/api/vendedores/${enc(v.id)}`);
      const f = d?.vendedor || {};
      return {
        id: f.id, nombre: f.nombre, telefono: f.telefono, ciudad: f.ubicacion, activo: f.activo,
        rifas: lista(v.rifas || d?.rifas_participando).slice(0, 30).map((r) => ({ rifa: r.rifa || r.rifa_nombre, activa: r.activa, numeros: r.cantidad ?? r.numeros_en_rifa })),
      };
    },
  },
  {
    name: 'estado_caja', etiqueta: 'Revisando la caja…',
    description: 'Caja de una rifa: venta en línea, abonos recibidos y lo que deben los vendedores en total. Sin rifa usa la próxima a sortear.',
    schema: z.strictObject({ rifa: rifaTxt.optional() }),
    async run(p, ctx) {
      const rifa = p.rifa ? await buscarRifa(ctx, p.rifa) : (await ctx.get('/api/caja/rifa-activa'))?.rifa;
      if (!rifa) return { aviso: 'No hay ninguna rifa próxima a sortear.' };
      const [linea, caja] = await Promise.all([ctx.get(`/api/caja/rifas/${enc(rifa.id)}/ventas-online`), ctx.get(`/api/caja/rifas/${enc(rifa.id)}/vendedores`)]);
      const v = lista(caja?.vendedores), suma = (k) => dinero(v.reduce((s, x) => s + Number(x[k] || 0), 0), rifa.moneda);
      return {
        rifa: rifa.nombre,
        venta_en_linea: { numeros: linea?.total_numeros || 0, monto: dinero(linea?.total_monto, rifa.moneda), por_aprobar: linea?.pendientes },
        abonos_de_apartados: linea?.abonos && Object.fromEntries(Object.entries(linea.abonos).filter(([, x]) => typeof x !== 'object')),
        vendedores: { cuantos: v.length, por_pagar: suma('por_pagar'), entregado: suma('abono'), deben: suma('pendiente'), con_deuda: v.filter((x) => x.pendiente > 0).length },
      };
    },
  },
  {
    name: 'deudas_vendedores', etiqueta: 'Consultando deudas…',
    description: 'Vendedores que deben en la caja de una rifa, de mayor a menor. Sin rifa usa la próxima a sortear e incluye deudas de rifas ya jugadas.',
    schema: z.strictObject({ rifa: rifaTxt.optional(), vendedor: z.string().trim().min(2).max(80).optional(), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      let rifa, viejas = [];
      if (p.rifa) rifa = await buscarRifa(ctx, p.rifa);
      else { const a = await ctx.get('/api/caja/rifa-activa'); rifa = a?.rifa; viejas = [...lista(a?.deudas_vencidas), ...lista(a?.deudas_anteriores)]; }
      const caja = rifa ? await ctx.get(`/api/caja/rifas/${enc(rifa.id)}/vendedores`) : null;
      const deben = lista(caja?.vendedores).filter((v) => v.pendiente > 0).map((v) => ({ vendedor: v.vendedor_nombre, rifa: rifa.nombre, debe: Number(v.pendiente), entregado: Number(v.abono), numeros: v.total_numeros, moneda: rifa.moneda || 'COP' }));
      let items = [...deben, ...viejas.filter((d) => Number(d.monto_pendiente) > 0).map((d) => ({ vendedor: d.vendedor_nombre, rifa: d.rifa_nombre, debe: Number(d.monto_pendiente), rifa_ya_jugada: true }))];
      items = p.vendedor ? buscarParecidos(items, p.vendedor, (x) => x.vendedor).map((r) => r.x) : items.sort((a, b) => b.debe - a.debe);
      return { rifa: rifa?.nombre || null, ...paginar(items, p) };
    },
  },
  {
    name: 'tasas_actuales', etiqueta: 'Consultando tasas…',
    description: 'Tasas de cambio que usa el sistema y las del día (BCV, paralelo, dólar oficial de Colombia).',
    schema: z.strictObject({}),
    async run(_, ctx) {
      const [t, r] = await Promise.all([ctx.get('/api/tasas'), ctx.get('/api/tasas/referencias')]);
      return { del_sistema: Object.entries(t || {}).map(([clave, x]) => ({ clave, valor: x.valor, que_es: x.descripcion, actualizada: fechaHora(x.updated_at) })), del_dia: r?.referencias };
    },
  },
  {
    name: 'ganadores', etiqueta: 'Consultando resultados…',
    description: 'Sorteos recientes con el número ganador registrado y quién ganó. Dice también cuáles ya jugaron y no tienen resultado.',
    schema: z.strictObject({ dias: z.number().int().min(1).max(120).default(30).describe('Cuántos días hacia atrás'), pagina, por_pagina: porPagina }),
    async run(p, ctx) {
      const s = lista(await ctx.get(`/api/wa-chat/resultados?dias=${p.dias}`));
      return paginar(s.map((r) => ({ rifa: r.nombre, premio: r.premio, fecha: r.fecha_sorteo, hora: r.hora_sorteo, ya_jugo: r.ya_sorteo, resultados: r.resultados })), p);
    },
  },
];

// ── Borradores ───────────────────────────────────────────────
const fila = (etiqueta, valor) => ({ etiqueta, valor: String(valor) });

async function grupoPendiente(ctx, reservaId) {
  const todas = await reservasCon(ctx, 'pendiente');
  const r = todas.find((x) => x.id === reservaId);
  if (!r) throw new Aviso('Ese pago ya no está pendiente (quizás ya se aprobó o se rechazó).');
  return [r, ...todas.filter((x) => x.id !== r.id && claveCompra(x) === claveCompra(r))];
}

async function apartadosPorNumero(ctx, rifaTexto, numeros) {
  const rifa = await buscarRifa(ctx, rifaTexto);
  const pedidos = [...new Set(numeros.map((n) => normalizar(n, rifa)))];
  const enRifa = (await reservasCon(ctx, 'apartado')).filter((r) => r.rifa_id === rifa.id && vigente(r));
  const filas = [];
  for (const n of pedidos) {
    const f = enRifa.filter((r) => num(r.numero) === n);
    if (!f.length) throw new Aviso(`El número ${n} no está apartado en ${rifa.nombre}.`);
    if (f.length > 1) throw new Aviso(`El número ${n} está apartado por dos personas en ${rifa.nombre} (dos series): hazlo desde Reservas.`);
    filas.push(f[0]);
  }
  return { rifa, filas, enRifa };
}

const BORRADORES = [
  {
    name: 'borrador_vender_numero', etiqueta: 'Preparando la venta…',
    description: 'Prepara el registro de UNA venta directa del dueño, ya pagada (un número). No manda ticket al cliente. Para varios números, un borrador por número.',
    schema: z.strictObject({ rifa: rifaTxt, numero: numeroTxt, nombre_cliente: nombre, telefono: telefono.optional(), metodo_pago: metodo.optional(), nota: nota.optional() }),
    async run(p, ctx) {
      const rifa = await buscarRifa(ctx, p.rifa);
      exigirActiva(rifa);
      if (Number(rifa.cifras || 3) !== 3) throw new Aviso(`En rifas de ${rifa.cifras} cifras la venta directa se registra desde el panel.`);
      const numero = normalizar(p.numero, rifa);
      const [d, q] = await Promise.all([ctx.get(`/api/rifas/${enc(rifa.id)}/numero/${numero}/disponibilidad`), quienTiene(ctx, rifa, numero)]);
      const ranuras = rifa.tipo === 'simultanea' ? 2 : 1;
      const deVendedor = lista(q.vendedores), registradas = lista(q.ventas_registradas);
      const ocupados = deVendedor.length + registradas.length + lista(q.compradores_en_linea).length + lista(q.reservas_en_curso).length;
      if (!d.disponible || ocupados >= ranuras) {
        const dueno = deVendedor[0]?.vendedor ? `lo tiene el vendedor ${deVendedor[0].vendedor}` : 'ya está vendido o reservado';
        throw new Aviso(`El número ${numero} de ${rifa.nombre} no está libre: ${dueno}.`);
      }
      if (registradas.length) throw new Aviso(`El número ${numero} ya tiene una venta registrada en una de sus dos series: la otra regístrala desde el panel.`);
      const observacion = [p.metodo_pago && `Pagó por ${p.metodo_pago}`, p.nota, 'vía asistente IA'].filter(Boolean).join(' · ');
      return {
        summary: `Vender el ${numero} de ${rifa.nombre} a ${p.nombre_cliente} por ${dinero(rifa.precio, rifa.moneda)}`,
        details: {
          filas: [fila('Rifa', rifa.nombre), fila('Número', numero), fila('Cliente', p.nombre_cliente), fila('Teléfono', p.telefono || 'Sin teléfono'), fila('Precio', dinero(rifa.precio, rifa.moneda)), fila('Pago', p.metodo_pago || 'Sin indicar')],
          avisos: ['Se registra como venta ya pagada. No se le envía ticket al cliente.'],
        },
        calls: [{ method: 'POST', path: '/api/numeros/vender', body: { rifa_id: rifa.id, numero, nombre_comprador: p.nombre_cliente, telefono: p.telefono || null, observacion } }],
      };
    },
  },
  {
    name: 'borrador_apartar_numeros', etiqueta: 'Preparando el apartado…',
    description: 'Prepara apartar números a un cliente para que pague después. Necesita su WhatsApp y que la rifa permita apartar.',
    schema: z.strictObject({ rifa: rifaTxt, numeros: z.array(numeroTxt).min(1).max(50), nombre_cliente: nombre, telefono }),
    async run(p, ctx) {
      const rifa = await buscarRifa(ctx, p.rifa);
      exigirActiva(rifa);
      if (!rifa.pago_diferido) throw new Aviso(`La rifa ${rifa.nombre} no permite apartar sin pagar.`);
      const numeros = [...new Set(p.numeros.map((n) => normalizar(n, rifa)))];
      if (numeros.length < (rifa.venta_minima || 1)) throw new Aviso(`La venta mínima de ${rifa.nombre} es de ${rifa.venta_minima} números.`);
      const max = Number(rifa.diferido_max_numeros) || 10;
      const suyos = (await reservasCon(ctx, 'apartado')).filter((r) => r.rifa_id === rifa.id && vigente(r) && tel10(r.telefono) === tel10(p.telefono));
      if (suyos.length + numeros.length > max) throw new Aviso(`En ${rifa.nombre} se pueden apartar máximo ${max} números por persona${suyos.length ? ` y ese teléfono ya tiene ${suyos.length}` : ''}.`);
      const estados = await Promise.all(numeros.map((n) => ctx.get(`/api/publico/rifas/${enc(rifa.id)}/numero/${n}`)));
      const ocupados = estados.filter((e) => e.estado !== 'disponible').map((e) => e.numero);
      if (ocupados.length) throw new Aviso(`No están libres en ${rifa.nombre}: ${ocupados.join(', ')}.`);
      const total = calcularPrecioReal(numeros.length, rifa.ofertas, Number(rifa.precio));
      return {
        summary: `Apartar ${contar(numeros.length, 'número', 'números')} (${numeros.join(', ')}) de ${rifa.nombre} a ${p.nombre_cliente}`,
        details: {
          filas: [fila('Rifa', rifa.nombre), fila('Números', numeros.join(', ')), fila('Cliente', p.nombre_cliente), fila('WhatsApp', p.telefono), fila('Total a pagar', dinero(total, rifa.moneda))],
          avisos: ['Si no paga antes de la fecha límite de la rifa, se liberan solos.'],
        },
        calls: [{ method: 'POST', path: '/api/publico/reservar', body: { rifa_id: rifa.id, numeros, nombre_cliente: p.nombre_cliente, telefono: p.telefono, apartar: true } }],
      };
    },
  },
  {
    name: 'borrador_aprobar_pago', etiqueta: 'Preparando la aprobación…',
    description: 'Prepara aprobar un pago pendiente (reserva_id de comprobantes_pendientes). Al confirmar se registra la venta y se envía el ticket al cliente por WhatsApp.',
    schema: z.strictObject({ reserva_id: uuid }),
    async run(p, ctx) {
      const g = await grupoPendiente(ctx, p.reserva_id);
      const r = g[0], numeros = g.map((x) => num(x.numero)), total = dinero(totalDe(g), r.moneda);
      const leido = lectura(r.comprobante_datos);
      const avisos = [];
      if (!g.some((x) => x.comprobante_base64)) avisos.push('Este pago NO tiene comprobante.');
      if (!r.telefono && !r.wa_jid) avisos.push('El cliente no tiene teléfono: no se le puede enviar el ticket.');
      return {
        summary: `Aprobar el pago de ${r.nombre_cliente}: ${contar(numeros.length, 'número', 'números')} (${numeros.join(', ')}) de ${r.rifa_nombre}, ${total}`,
        details: {
          filas: [fila('Cliente', r.nombre_cliente), fila('Rifa', r.rifa_nombre), fila('Números', numeros.join(', ')), fila('Debe pagar', total), fila('Método', r.metodo_pago || 'Sin indicar'),
            ...(leido?.monto != null ? [fila('Monto en el comprobante', leido.monto)] : [])],
          avisos: [...avisos, 'Revisa que el dinero haya llegado: se registra la venta y le llega el ticket por WhatsApp.'],
          comprobante_url: /^https:\/\//.test(r.comprobante_base64 || '') ? r.comprobante_base64 : null,
          // Las fotos del ticket las genera el panel al confirmar (igual que en Reservas)
          ticket: { rifa_id: r.rifa_id, referencia: r.id.slice(0, 8), numeros, cliente: { nombre: r.nombre_cliente, telefono: r.telefono || null } },
        },
        calls: [{ method: 'POST', path: `/api/baileys/reservas/${r.id}/confirmar`, body: { nota: '', ticketUrls: [], tickets: [], mensajeTexto: 'Pago confirmado' } }],
        firma: g.map((x) => x.id).sort(),
      };
    },
  },
  {
    name: 'borrador_rechazar_pago', etiqueta: 'Preparando el rechazo…',
    description: 'Prepara rechazar un pago pendiente (reserva_id de comprobantes_pendientes). Libera los números y le avisa al cliente con el motivo.',
    schema: z.strictObject({ reserva_id: uuid, motivo: z.string().trim().min(4).max(200).describe('Motivo que leerá el cliente') }),
    async run(p, ctx) {
      const g = await grupoPendiente(ctx, p.reserva_id);
      const r = g[0], numeros = g.map((x) => num(x.numero));
      return {
        summary: `Rechazar el pago de ${r.nombre_cliente}: ${numeros.join(', ')} de ${r.rifa_nombre}`,
        details: {
          filas: [fila('Cliente', r.nombre_cliente), fila('Rifa', r.rifa_nombre), fila('Números', numeros.join(', ')), fila('Motivo', p.motivo)],
          avisos: ['Los números quedan libres para otra persona. El cliente puede recibir el motivo por WhatsApp.'],
        },
        calls: [{ method: 'PUT', path: '/api/publico/admin/reservas-bulk', body: { ids: g.map((x) => x.id), estado: 'rechazado', nota_admin: p.motivo } }],
      };
    },
  },
  {
    name: 'borrador_aprobar_abono', etiqueta: 'Preparando el abono…',
    description: 'Prepara confirmar un abono que mandó un cliente (abono_id de comprobantes_pendientes). Se puede corregir el monto con lo que llegó de verdad.',
    schema: z.strictObject({ abono_id: z.number().int().positive(), monto_recibido: monto.optional().describe('Solo si llegó un monto distinto al que dice el abono') }),
    async run(p, ctx) {
      const a = lista(await ctx.get('/api/publico/admin/abonos?estado=pendiente')).find((x) => Number(x.id) === p.abono_id);
      if (!a) throw new Aviso('Ese abono ya no está por confirmar.');
      if (!a.apartado_vigente) throw new Aviso('Los números de ese abono ya no están apartados: revísalo en Reservas.');
      const valor = p.monto_recibido ?? Number(a.monto);
      if (!Number.isInteger(valor)) throw new Aviso('Los abonos se registran sin decimales.');
      if (valor > a.saldo) throw new Aviso(`Le falta ${dinero(a.saldo, a.moneda)}: el abono no puede ser mayor.`);
      const queda = a.saldo - valor;
      return {
        summary: `Confirmar el abono de ${a.nombre_cliente} por ${dinero(valor, a.moneda)} (${a.rifa_nombre})`,
        details: {
          filas: [fila('Cliente', a.nombre_cliente), fila('Rifa', a.rifa_nombre), fila('Números', a.numeros.join(', ')), fila('Abono', dinero(valor, a.moneda)), fila('Le quedaría debiendo', dinero(queda, a.moneda))],
          avisos: [queda <= 0 ? 'Con esto completa el pago: pasa a Pendientes para aprobarlo y mandar el ticket.' : 'Al cliente no se le manda mensaje por el abono.'],
          comprobante_url: /^https:\/\//.test(a.comprobante_url || '') ? a.comprobante_url : null,
        },
        calls: [{ method: 'PUT', path: `/api/publico/admin/abonos/${p.abono_id}`, body: { accion: 'aprobar', monto: valor } }],
      };
    },
  },
  {
    name: 'borrador_registrar_abono', etiqueta: 'Preparando el abono…',
    description: 'Prepara registrar un abono que el dueño recibió por fuera (efectivo, en persona) de un cliente con números apartados. Queda con fecha de hoy.',
    schema: z.strictObject({ rifa: rifaTxt, numero: numeroTxt.describe('Cualquiera de los números que el cliente tiene apartados'), monto, metodo_pago: metodo.default('Efectivo') }),
    async run(p, ctx) {
      const { rifa, filas, enRifa } = await apartadosPorNumero(ctx, p.rifa, [p.numero]);
      const g = enRifa.filter((r) => claveApartado(r) === claveApartado(filas[0]));
      if (!Number.isInteger(p.monto)) throw new Aviso('Los abonos se registran sin decimales.');
      const total = totalDe(g), saldo = Math.max(total - (Number(filas[0].abonado) || 0), 0);
      if (p.monto > saldo) throw new Aviso(`A ${filas[0].nombre_cliente} le falta ${dinero(saldo, rifa.moneda)}: el abono no puede ser mayor.`);
      const queda = saldo - p.monto;
      return {
        summary: `Registrar abono de ${filas[0].nombre_cliente} por ${dinero(p.monto, rifa.moneda)} (${rifa.nombre})`,
        details: {
          filas: [fila('Cliente', filas[0].nombre_cliente), fila('Rifa', rifa.nombre), fila('Números', g.map((x) => num(x.numero)).join(', ')), fila('Abono', dinero(p.monto, rifa.moneda)), fila('Método', p.metodo_pago), fila('Le quedaría debiendo', dinero(queda, rifa.moneda))],
          avisos: [queda <= 0 ? 'Con esto completa el pago: pasa a Pendientes para aprobarlo y mandar el ticket.' : 'Al cliente no se le manda mensaje por el abono.'],
        },
        calls: [{ method: 'POST', path: '/api/publico/admin/abonos', body: { ids: g.map((x) => x.id), monto: p.monto, metodo_pago: p.metodo_pago, nota: 'Abono recibido directamente' } }],
      };
    },
  },
  {
    name: 'borrador_liberar_numero', etiqueta: 'Preparando la liberación…',
    description: 'Prepara liberar números APARTADOS sin pagar para que otra persona los pueda comprar. No sirve para ventas ya hechas.',
    schema: z.strictObject({ rifa: rifaTxt, numeros: z.array(numeroTxt).min(1).max(50) }),
    async run(p, ctx) {
      const { rifa, filas } = await apartadosPorNumero(ctx, p.rifa, p.numeros);
      const conAbono = filas.filter((r) => r.tiene_abono || Number(r.abonado) > 0);
      const quien = [...new Set(filas.map((r) => r.nombre_cliente))].join(', ');
      return {
        summary: `Liberar ${filas.map((r) => num(r.numero)).join(', ')} de ${rifa.nombre} (apartado por ${quien})`,
        details: {
          filas: [fila('Rifa', rifa.nombre), fila('Números', filas.map((r) => num(r.numero)).join(', ')), fila('Apartados por', quien)],
          avisos: [
            ...(conAbono.length ? [`¡Ojo! Tiene dinero abonado (${dinero(conAbono[0].abonado, rifa.moneda)}): si lo liberas, ese abono queda sin números.`] : []),
            'No se puede deshacer y al cliente no se le avisa.'],
        },
        calls: [{ method: 'DELETE', path: '/api/publico/admin/apartados', body: { ids: filas.map((r) => r.id) } }],
        firma: conAbono.map((r) => r.id).sort(),
      };
    },
  },
  {
    name: 'borrador_abono_vendedor', etiqueta: 'Preparando el abono…',
    description: 'Prepara registrar en Caja el dinero que entregó un vendedor por una rifa. Queda con fecha de hoy.',
    schema: z.strictObject({ rifa: rifaTxt, vendedor: z.string().trim().min(2).max(80), monto, nota: nota.optional() }),
    async run(p, ctx) {
      const rifa = await buscarRifa(ctx, p.rifa);
      const caja = await ctx.get(`/api/caja/rifas/${enc(rifa.id)}/vendedores`);
      const v = unico(lista(caja?.vendedores), p.vendedor, (x) => x.vendedor_nombre, `vendedor en la caja de ${rifa.nombre}`);
      if (Math.abs(p.monto * 100 - Math.round(p.monto * 100)) > 1e-6) throw new Aviso('El monto tiene demasiados decimales.');
      if (p.monto > v.pendiente) throw new Aviso(`${v.vendedor_nombre} debe ${dinero(v.pendiente, rifa.moneda)} en ${rifa.nombre}: el abono no puede ser mayor.`);
      return {
        summary: `Abono de ${v.vendedor_nombre} por ${dinero(p.monto, rifa.moneda)} en la caja de ${rifa.nombre}`,
        details: {
          filas: [fila('Vendedor', v.vendedor_nombre), fila('Rifa', rifa.nombre), fila('Abono', dinero(p.monto, rifa.moneda)), fila('Debe hoy', dinero(v.pendiente, rifa.moneda)), fila('Le quedaría debiendo', dinero(v.pendiente - p.monto, rifa.moneda))],
          avisos: [],
        },
        calls: [{ method: 'POST', path: '/api/caja/abonos', body: { lote_id: v.lote_id, monto: p.monto, nota: `${p.nota || 'Abono'} · vía asistente IA` } }],
        firma: [String(v.pendiente)],
      };
    },
  },
];

const TOOLS = [...LECTURA, ...BORRADORES.map((t) => ({ ...t, borrador: true }))];
const POR_NOMBRE = new Map(TOOLS.map((t) => [t.name, t]));

// Definiciones para la API de Claude (siempre iguales y en el mismo orden: así se aprovecha la caché)
let _apiTools = null;
function apiTools() {
  if (!_apiTools) {
    _apiTools = TOOLS.map((t) => {
      const { $schema, ...input_schema } = z.toJSONSchema(t.schema, { io: 'input' });
      return { name: t.name, description: t.description, input_schema, eager_input_streaming: true };
    });
  }
  return _apiTools;
}

const mensajeZod = (e) => e.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'datos'}: ${i.message}`).join('; ');

// NUNCA lanza: cualquier problema vuelve como { ok:false, content } para que el modelo lo explique.
// ctx: { get(ruta) } — un caller de solo lectura
async function runTool(name, input, ctx) {
  const t = POR_NOMBRE.get(name);
  if (!t) return { ok: false, content: JSON.stringify({ error: `La herramienta "${name}" no existe.` }) };
  try {
    const p = t.schema.safeParse(input ?? {});
    if (!p.success) return { ok: false, content: JSON.stringify({ error: `Datos inválidos: ${mensajeZod(p.error)}` }) };
    const r = await t.run(p.data, ctx);
    if (t.borrador) return { ok: true, borrador: r, params: p.data, content: toResult({ summary: r.summary, details: r.details }) };
    return { ok: true, params: p.data, content: toResult(r) };
  } catch (e) {
    const propio = e instanceof Aviso || e?.name === 'ErrorApi';
    if (!propio) console.error(`[asistente] ${name}:`, e.message);
    return { ok: false, content: JSON.stringify({ error: propio ? e.message : 'No se pudo consultar esa información.' }) };
  }
}

module.exports = { TOOLS, apiTools, runTool, etiqueta: (n) => POR_NOMBRE.get(n)?.etiqueta || 'Consultando…' };
