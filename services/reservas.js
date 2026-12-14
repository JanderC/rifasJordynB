// ============================================================
//  reservas.js — Lógica única de disponibilidad, reservas y aprobación
//  La usan: la pantalla pública (/publico/reservar), el bot de WhatsApp
//  y la aprobación desde GestionReservas (web o con envío por WhatsApp).
//
//  Al aprobar, SIEMPRE se registra la venta en `ventas` con su origen
//  ('web' | 'whatsapp') para que Caja pueda cuadrar lo vendido en línea.
// ============================================================
const pool = require('../config/db');
const bus  = require('./waBus');
const opciones = require('./rifaOpciones');

// ── Esquema: columnas nuevas (idempotente) ───────────────────
const esquemaListo = (async () => {
  const sqls = [
    `ALTER TABLE ventas ADD COLUMN IF NOT EXISTS origen VARCHAR(20)`,
    `ALTER TABLE ventas ADD COLUMN IF NOT EXISTS reserva_id UUID`,
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS comprobante_datos JSONB`,
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS wa_jid TEXT`,
    `ALTER TABLE reservas_cliente ADD COLUMN IF NOT EXISTS apartado_hasta TIMESTAMPTZ`,
    // Nuevo estado 'apartado' (el CHECK original solo permitía pendiente/aprobado/rechazado)
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_constraint
                       WHERE conname = 'reservas_cliente_estado_check'
                         AND pg_get_constraintdef(oid) LIKE '%apartado%') THEN
         ALTER TABLE reservas_cliente DROP CONSTRAINT IF EXISTS reservas_cliente_estado_check;
         ALTER TABLE reservas_cliente ADD CONSTRAINT reservas_cliente_estado_check
           CHECK (estado IN ('pendiente','aprobado','rechazado','apartado'));
       END IF;
     END $$`,
    // La página ya no pide cédula (ni correo): pasan a ser opcionales
    `ALTER TABLE reservas_cliente ALTER COLUMN cedula DROP NOT NULL`,
    `ALTER TABLE reservas_cliente ALTER COLUMN correo DROP NOT NULL`,
    `ALTER TABLE ventas ALTER COLUMN cedula DROP NOT NULL`,
    `ALTER TABLE ventas ALTER COLUMN correo DROP NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_ventas_rifa_origen ON ventas (rifa_id, origen)`,
    `CREATE INDEX IF NOT EXISTS idx_reservas_telefono ON reservas_cliente (telefono)`,
    // max_dos_ventas era UNIQUE (rifa_id, numero, vendedor_id). Las ventas en línea se
    // guardan a nombre del dueño, así que la 2da compra en línea del mismo número (serie
    // B de una simultánea) chocaba y se perdía sin aviso. Ahora:
    //  - venta en línea: una por reserva
    //  - venta del panel (sin reserva): la regla de siempre por vendedor
    // El tope de 2 ventas por número lo sigue poniendo el trigger check_max_ventas.
    // Se crean los índices nuevos ANTES de quitar el viejo (nunca queda sin protección).
    `DO $$ BEGIN
       CREATE UNIQUE INDEX IF NOT EXISTS ventas_una_por_reserva
         ON ventas (reserva_id) WHERE reserva_id IS NOT NULL;
       CREATE UNIQUE INDEX IF NOT EXISTS ventas_vendedor_numero_unico
         ON ventas (rifa_id, numero, vendedor_id) WHERE reserva_id IS NULL;
       ALTER TABLE ventas DROP CONSTRAINT IF EXISTS max_dos_ventas;
     END $$`,
  ];
  for (const sql of sqls) {
    try { await pool.query(sql); } catch (e) { console.error('[reservas] esquema:', e.message); }
  }
})();

// Una reserva ocupa el número si está pendiente de aprobar o si está
// "apartada" (el bot de WhatsApp la bloqueó mientras llega el comprobante).
const SQL_RESERVA_OCUPA = `(estado = 'pendiente' OR (estado = 'apartado' AND (apartado_hasta > NOW() OR tiene_abono)))`;

// Mejor precio total aplicando ofertas (p. ej. 3 números por $X)
function calcularPrecioReal(cantidad, ofertas, precioUnitario) {
  if (!Array.isArray(ofertas) || ofertas.length === 0 || cantidad === 0)
    return precioUnitario * cantidad;
  let mejorTotal = precioUnitario * cantidad;
  for (const o of ofertas) {
    if (cantidad >= o.cantidad && cantidad % o.cantidad === 0) {
      const total = o.precio_total * (cantidad / o.cantidad);
      if (total < mejorTotal) mejorTotal = total;
    }
  }
  return mejorTotal;
}

async function infoRifa(db, rifaId) {
  const r = await db.query(`
    SELECT id, nombre, premio, precio, descripcion, activa,
           COALESCE(estado, 'activa')     AS estado,
           COALESCE(tipo, 'sencilla')     AS tipo,
           COALESCE(cifras, 3)            AS cifras,
           COALESCE(ofertas, '[]'::jsonb) AS ofertas,
           fecha_sorteo::text             AS fecha_sorteo,
           hora_sorteo::text              AS hora_sorteo,
           loteria_ref, fecha_desactivacion_compra,
           ${opciones.COLUMNAS('rifas')}
      FROM rifas WHERE id = $1`, [rifaId]);
  return r.rows[0] || null;
}

// Rifas donde un cliente puede comprar ahora mismo.
// Por defecto solo las publicadas (lo que ofrece el bot); todas=true incluye
// las que están en venta pero ocultas de la página (para el dueño).
async function rifasEnVenta(db = pool, { todas = false } = {}) {
  await opciones.esquemaListo;
  const r = await db.query(`
    SELECT id, nombre, premio, precio, descripcion,
           COALESCE(tipo, 'sencilla')     AS tipo,
           COALESCE(cifras, 3)            AS cifras,
           COALESCE(ofertas, '[]'::jsonb) AS ofertas,
           fecha_sorteo::text             AS fecha_sorteo,
           hora_sorteo::text              AS hora_sorteo,
           loteria_ref,
           ${opciones.COLUMNAS('rifas')}
      FROM rifas
     WHERE activa = true
       AND (publicada OR $1::boolean)
       AND COALESCE(estado, 'activa') = 'activa'
       AND (fecha_desactivacion_compra IS NULL OR fecha_desactivacion_compra > NOW())
       -- el bot no ofrece rifas cuyo sorteo ya pasó aunque sigan marcadas activas
       AND (fecha_sorteo IS NULL OR fecha_sorteo >= (NOW() AT TIME ZONE 'America/Caracas')::date)
     ORDER BY fecha_sorteo NULLS LAST, created_at DESC`, [todas]);
  return r.rows;
}

// "7" → "007" según las cifras de la rifa; null si no cabe
function normalizarNumero(n, cifras) {
  const raw = String(n ?? '').replace(/\D/g, '');
  if (!raw || raw.length > Number(cifras)) return null;
  return raw.padStart(Number(cifras), '0');
}

// Ocupación de varios números en una sola pasada (misma regla que /reservar):
// ventas + reservas pendientes + números asignados a vendedores (fijos/extras).
async function ocupacionNumeros(db, rifa, numeros) {
  const maxRanuras = rifa.tipo === 'simultanea' ? 2 : 1;
  const consultas = [
    [`SELECT numero, COUNT(*)::int n FROM ventas WHERE rifa_id=$1 AND numero = ANY($2) GROUP BY numero`],
    [`SELECT numero, COUNT(*)::int n FROM reservas_cliente WHERE rifa_id=$1 AND numero = ANY($2) AND ${SQL_RESERVA_OCUPA} GROUP BY numero`],
    [`SELECT numero, COUNT(DISTINCT serie)::int n FROM (
        SELECT numero, COALESCE(serie,'A') AS serie FROM numeros_vendedor WHERE rifa_id=$1 AND numero = ANY($2)
        UNION
        SELECT numero, serie FROM boleteria_numeros_extra WHERE rifa_id=$1 AND numero = ANY($2)
      ) s GROUP BY numero`],
  ];
  // Con el pool van en paralelo; dentro de una transacción (un solo cliente) en serie
  const ejecutar = ([sql]) => db.query(sql, [rifa.id, numeros]);
  const [vend, pend, asig] = db === pool
    ? await Promise.all(consultas.map(ejecutar))
    : [await ejecutar(consultas[0]), await ejecutar(consultas[1]), await ejecutar(consultas[2])];
  const aMapa = (rows) => Object.fromEntries(rows.map((x) => [String(x.numero).trim(), x.n]));
  const v = aMapa(vend.rows), p = aMapa(pend.rows), a = aMapa(asig.rows);
  const out = {};
  for (const numero of numeros) {
    const vendidas = v[numero] || 0, pendientes = p[numero] || 0, asignadas = a[numero] || 0;
    const ocupadas = vendidas + pendientes + asignadas;
    let razon = null;
    if (ocupadas >= maxRanuras) {
      razon = vendidas >= maxRanuras ? 'vendido'
            : asignadas > 0 && vendidas + asignadas >= maxRanuras ? 'asignado_vendedor'
            : 'reservado';
    }
    out[numero] = { numero, disponible: ocupadas < maxRanuras, razon };
  }
  return out;
}

// Números libres al azar (opcionalmente que terminen en X)
async function numerosLibres(db, rifa, { cantidad = 5, terminacion = '' } = {}) {
  const cifras = Number(rifa.cifras) || 3;
  const total = 10 ** cifras;
  const term = String(terminacion || '').replace(/\D/g, '');
  // Rifas grandes (4 cifras) sin terminación: no hace falta revisar los 10.000 números.
  // Se sortean unos cuantos, se revisan solo esos y el total de libres sale de un conteo.
  if (!term && total > 2000 && rifa.tipo !== 'simultanea') {
    const pedir = Math.min(20, cantidad);
    const muestra = new Set();
    while (muestra.size < Math.min(total, pedir * 6)) muestra.add(String(Math.floor(Math.random() * total)).padStart(cifras, '0'));
    const occ = await ocupacionNumeros(db, rifa, [...muestra]);
    const libres = [...muestra].filter((n) => occ[n].disponible).slice(0, pedir);
    const ocupados = await db.query(
      `SELECT COUNT(*)::int AS n FROM (
         SELECT numero FROM ventas WHERE rifa_id = $1
         UNION SELECT numero FROM reservas_cliente WHERE rifa_id = $1 AND ${SQL_RESERVA_OCUPA}
         UNION SELECT numero FROM numeros_vendedor WHERE rifa_id = $1
         UNION SELECT numero FROM boleteria_numeros_extra WHERE rifa_id = $1
       ) x`, [rifa.id]);
    // Casi agotada: la muestra no alcanzó → se revisa completa (abajo)
    if (libres.length >= pedir || total - ocupados.rows[0].n <= libres.length) {
      return { libres: libres.sort(), totalLibres: Math.max(total - ocupados.rows[0].n, libres.length) };
    }
  }
  const candidatos = [];
  for (let i = 0; i < total; i++) {
    const n = String(i).padStart(cifras, '0');
    if (!term || n.endsWith(term)) candidatos.push(n);
  }
  const occ = await ocupacionNumeros(db, rifa, candidatos);
  const libres = candidatos.filter((n) => occ[n].disponible);
  for (let i = libres.length - 1; i > 0; i--) {           // barajar
    const j = Math.floor(Math.random() * (i + 1));
    [libres[i], libres[j]] = [libres[j], libres[i]];
  }
  return { libres: libres.slice(0, Math.min(20, cantidad)).sort(), totalLibres: libres.length };
}

// Libres PARECIDOS a un número que no está disponible: los vecinos y los de su misma
// terminación (3 y 2 últimas cifras). Para ofrecer alternativas en el buscador.
async function numerosParecidos(db, rifa, numero, cantidad = 8) {
  const cifras = Number(rifa.cifras) || 3;
  const n = normalizarNumero(numero, cifras);
  if (!n) return [];
  const total = 10 ** cifras, base = Number(n);
  const pad = (x) => String(x).padStart(cifras, '0');
  const orden = [];
  for (let d = 1; d <= 4; d++) { if (base + d < total) orden.push(pad(base + d)); if (base - d >= 0) orden.push(pad(base - d)); }
  for (const largo of [3, 2]) {
    if (cifras <= largo) continue;
    const fin = n.slice(-largo);
    for (let i = 0; i < 10 ** (cifras - largo); i++) orden.push(String(i).padStart(cifras - largo, '0') + fin);
  }
  const vecinos = orden.slice(0, 8);
  const candidatos = [...new Set(orden)].filter((x) => x !== n);
  const occ = await ocupacionNumeros(db, rifa, candidatos);
  const libres = candidatos.filter((x) => occ[x].disponible);
  // Mitad vecinos (el de al lado) y mitad con su misma terminación
  const tope = Math.min(20, cantidad);
  const cerca = libres.filter((x) => vecinos.includes(x)).slice(0, Math.ceil(tope / 2));
  const mismaTerminacion = libres.filter((x) => !vecinos.includes(x)).slice(0, tope - cerca.length);
  return [...cerca, ...mismaTerminacion, ...libres.filter((x) => vecinos.includes(x)).slice(cerca.length)].slice(0, tope);
}

// Teléfono desde el JID de WhatsApp (solo los @s.whatsapp.net llevan el número)
const telDeJid = (jid) => (/@s\.whatsapp\.net$/.test(String(jid || '')) ? String(jid).split('@')[0].split(':')[0] : null);

// ── Crear reservas (pendientes de aprobación) dentro de una transacción ──
// Devuelve { ok, status?, error?, reservas, conflictos }
async function crearReservasTx(client, datos) {
  const {
    rifa_id, nombre_cliente, cedula, correo, telefono, metodo_pago,
    comprobanteUrl, comprobante_nombre, comprobante_datos, wa_jid,
    origen = 'web',
    estado = 'pendiente',        // 'apartado' = bloqueado hasta que llegue el comprobante
    apartadoHasta = null,
    pagoDiferido = false,        // apartado para pagar después (rifas con pago diferido)
    pagador = null,              // quién envió el pago (métodos que lo piden, p. ej. Zelle)
  } = datos;
  const numeros = [...datos.numeros];
  await esquemaListo;   // la cédula ya es opcional antes de la primera reserva

  const rifa = await infoRifa(client, rifa_id);
  if (!rifa) return { ok: false, status: 404, error: 'Rifa no encontrada' };

  const cifras = Number(rifa.cifras) || 3;
  for (let i = 0; i < numeros.length; i++) {
    const n = normalizarNumero(numeros[i], cifras);
    if (!n) return { ok: false, status: 400, error: `Número fuera de rango para rifa de ${cifras} cifras: ${numeros[i]}` };
    numeros[i] = n;
  }
  if (rifa.activa === false) {
    return { ok: false, status: 403, error: 'Las ventas de esta rifa ya cerraron. ¡Suerte para todos!', compra_desactivada: true };
  }
  if (rifa.fecha_desactivacion_compra && new Date(rifa.fecha_desactivacion_compra) <= new Date()) {
    return { ok: false, status: 403, error: 'La compra de esta rifa está desactivada. El sorteo ya fue realizado.', compra_desactivada: true };
  }

  const esSimultanea = rifa.tipo === 'simultanea';
  const aProcesar = esSimultanea ? numeros : [...new Set(numeros)];
  const reservas = [];
  const conflictos = [];

  // Uno por uno: en simultánea el mismo número puede venir dos veces y la
  // primera inserción cuenta como pendiente para la segunda.
  for (const numero of aProcesar) {
    const occ = (await ocupacionNumeros(client, rifa, [numero]))[numero];
    if (!occ.disponible) {
      conflictos.push({ numero, razon: occ.razon === 'vendido' ? 'agotado' : occ.razon === 'reservado' ? 'reserva_pendiente' : occ.razon });
      continue;
    }
    const r = await client.query(`
      INSERT INTO reservas_cliente
        (rifa_id, numero, nombre_cliente, cedula, correo, telefono, metodo_pago,
         comprobante_base64, comprobante_nombre, origen, comprobante_datos, wa_jid,
         estado, apartado_hasta, pago_diferido, pagador)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      RETURNING id, numero, nombre_cliente, cedula, correo, estado, created_at`,
    [
      rifa_id, numero, String(nombre_cliente).trim(), String(cedula || '').trim() || null,
      correo?.trim() || null, telefono || null, metodo_pago || null,
      comprobanteUrl, comprobante_nombre || null, origen,
      comprobante_datos ? JSON.stringify(comprobante_datos) : null, wa_jid || null,
      estado, estado === 'apartado' ? apartadoHasta : null,
      estado === 'apartado' && !!pagoDiferido,
      String(pagador || '').trim().slice(0, 120) || null,
    ]);
    reservas.push(r.rows[0]);
  }

  if (reservas.length === 0) return { ok: false, status: 409, error: 'Ningún número pudo reservarse', reservas, conflictos };
  // Cliente de Jordyn: queda (o se actualiza) solo en la cartera. 'pendiente' = ya mandó el pago.
  require('./clientes').registrarEnSegundoPlano({
    nombre: nombre_cliente, cedula, telefono: telefono || telDeJid(wa_jid),
    rifaId: rifa_id, pagado: estado === 'pendiente',
  });
  return { ok: true, reservas, conflictos, rifa };
}

// ── Aprobar reservas pendientes → crea las ventas ────────────
// Precio con ofertas por cliente+rifa. Si el número ya alcanzó su máximo de
// ventas, la reserva se auto-rechaza. Devuelve el detalle de lo procesado.
async function aprobarReservasTx(client, ids, nota) {
  const dueno = await client.query(`SELECT id FROM users WHERE rol='dueno' LIMIT 1`);
  const vendedorId = dueno.rows[0]?.id || null;

  const reservasQ = await client.query(`
    SELECT rc.id, rc.rifa_id, rc.nombre_cliente, r.precio, COALESCE(r.ofertas, '[]'::jsonb) AS ofertas
      FROM reservas_cliente rc JOIN rifas r ON r.id = rc.rifa_id
     WHERE rc.id = ANY($1) AND rc.estado = 'pendiente'`, [ids]);

  const grupos = {};
  for (const row of reservasQ.rows) {
    const key = `${String(row.nombre_cliente).trim().toLowerCase()}||${row.rifa_id}`;
    if (!grupos[key]) grupos[key] = { precio: Number(row.precio), ofertas: row.ofertas, ids: [] };
    grupos[key].ids.push(row.id);
  }
  const preciosMap = {};
  for (const g of Object.values(grupos)) {
    const unit = calcularPrecioReal(g.ids.length, g.ofertas, g.precio) / g.ids.length;
    for (const id of g.ids) preciosMap[id] = unit;
  }

  const aprobadas = [];
  const autoRechazadas = [];
  const enTx = {};
  for (const id of ids) {
    const upd = await client.query(`
      UPDATE reservas_cliente SET estado='aprobado', nota_admin=$1, updated_at=NOW()
       WHERE id=$2 AND estado='pendiente' RETURNING *`, [nota || null, id]);
    const reserva = upd.rows[0];
    if (!reserva) continue;

    const rifaInfo = (await client.query(
      `SELECT precio, COALESCE(tipo,'sencilla') AS tipo FROM rifas WHERE id=$1`, [reserva.rifa_id])).rows[0];
    const maxVentas = rifaInfo?.tipo === 'simultanea' ? 2 : 1;
    const clave = `${reserva.rifa_id}|${reserva.numero}`;
    const enBD = parseInt((await client.query(
      `SELECT COUNT(*) FROM ventas WHERE rifa_id=$1 AND numero=$2`, [reserva.rifa_id, reserva.numero])).rows[0].count, 10);

    if (enBD + (enTx[clave] || 0) >= maxVentas) {
      await client.query(
        `UPDATE reservas_cliente SET estado='rechazado', nota_admin=$1, updated_at=NOW() WHERE id=$2`,
        [`Auto-rechazado: el número ${reserva.numero} ya alcanzó el máximo de ventas permitidas`, id]);
      autoRechazadas.push({ ...reserva, estado: 'rechazado' });
      continue;
    }
    enTx[clave] = (enTx[clave] || 0) + 1;

    const origen = reserva.origen === 'whatsapp' ? 'whatsapp' : 'web';
    const ins = await client.query(`
      INSERT INTO ventas
        (rifa_id, numero, vendedor_id, nombre_comprador, cedula, correo, telefono,
         precio_venta, observacion, origen, reserva_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT DO NOTHING`,
    [
      reserva.rifa_id, reserva.numero, vendedorId, reserva.nombre_cliente,
      reserva.cedula || null, reserva.correo || null, reserva.telefono,
      preciosMap[id] ?? Number(rifaInfo?.precio || 0),
      `Compra ${origen === 'whatsapp' ? 'por WhatsApp' : 'online'} - Reserva #${reserva.id.slice(0, 8)} - ${reserva.metodo_pago || ''}`,
      origen, reserva.id,
    ]);
    // Sin fila nueva = ya existía la venta de esta reserva (bien) o chocó con otra
    // regla: entonces no se aprueba a medias (pago aprobado sin venta en Caja)
    if (!ins.rowCount) {
      const ya = await client.query(`SELECT 1 FROM ventas WHERE reserva_id = $1`, [reserva.id]);
      if (!ya.rows.length) throw new Error(`No se pudo registrar la venta del número ${String(reserva.numero).trim()}. Intenta de nuevo.`);
    }
    aprobadas.push(reserva);
    require('./clientes').registrarEnSegundoPlano({
      nombre: reserva.nombre_cliente, cedula: reserva.cedula,
      telefono: reserva.telefono || telDeJid(reserva.wa_jid), rifaId: reserva.rifa_id, pagado: true,
    });
  }
  return { aprobadas, autoRechazadas };
}

// El comprobante llegó: los números apartados pasan a "pendiente" (aparecen en Reservas)
async function confirmarApartadoTx(client, ids, { comprobanteUrl, comprobante_datos, metodo_pago, comprobante_nombre = 'comprobante-whatsapp', pagador = null }) {
  const r = await client.query(`
    UPDATE reservas_cliente
       SET estado = 'pendiente', apartado_hasta = NULL, comprobante_base64 = $2,
           comprobante_nombre = $5, comprobante_datos = $3,
           metodo_pago = COALESCE($4, metodo_pago), pagador = COALESCE($6, pagador), updated_at = NOW()
     WHERE id = ANY($1) AND estado = 'apartado'
     RETURNING id, numero, nombre_cliente, estado`,
  [ids, comprobanteUrl, comprobante_datos ? JSON.stringify(comprobante_datos) : null, metodo_pago || null, comprobante_nombre,
   String(pagador || '').trim().slice(0, 120) || null]);
  return r.rows;
}

// ── Apartados para pagar después (rifas con pago diferido) ───
const soloDigitos = (t) => String(t || '').replace(/\D/g, '');

// Apartados sin pagar de una persona (por su WhatsApp o su teléfono), agrupados por rifa:
// [{ rifa (infoRifa), ids, numeros, nombre, cedula, telefono, limite (Date),
//    total (precio de todos sus números), abonado (abonos confirmados),
//    por_confirmar (abonos enviados sin confirmar), saldo (lo que le falta pagar) }]
async function apartadosDe({ jid = null, telefono = null, rifaId = null } = {}) {
  await opciones.esquemaListo;
  const tel = soloDigitos(telefono);
  if (!jid && tel.length < 7) return [];
  const r = await pool.query(`
    SELECT id, rifa_id, TRIM(numero) AS numero, nombre_cliente, cedula, telefono, apartado_hasta, wa_jid
      FROM reservas_cliente
     WHERE estado = 'apartado' AND pago_diferido AND (apartado_hasta > NOW() OR tiene_abono)
       AND ($1::text IS NOT NULL AND wa_jid = $1
            OR $2 <> '' AND RIGHT(regexp_replace(COALESCE(telefono, ''), '\\D', '', 'g'), 10) = RIGHT($2, 10))
       AND ($3::uuid IS NULL OR rifa_id = $3)
     ORDER BY created_at`, [jid, tel, rifaId]);
  const porRifa = new Map();
  for (const x of r.rows) {
    const g = porRifa.get(x.rifa_id) || { ids: [], numeros: [], nombre: x.nombre_cliente, cedula: x.cedula, telefono: x.telefono, limite: x.apartado_hasta, wa_jid: x.wa_jid };
    g.ids.push(x.id); g.numeros.push(x.numero);
    if (new Date(x.apartado_hasta) < new Date(g.limite)) g.limite = x.apartado_hasta;
    porRifa.set(x.rifa_id, g);
  }
  const out = [];
  for (const [id, g] of porRifa) {
    const rifa = await infoRifa(pool, id);
    if (!rifa) continue;
    const total = calcularPrecioReal(g.numeros.length, rifa.ofertas, Number(rifa.precio));
    const ab = await pool.query(
      `SELECT COALESCE(SUM(monto) FILTER (WHERE estado = 'aprobado'), 0) AS abonado,
              COALESCE(SUM(monto) FILTER (WHERE estado = 'pendiente'), 0) AS por_confirmar
         FROM reserva_abonos WHERE reserva_ids && $1::uuid[] AND NOT aplicado`, [g.ids]);
    const abonado = Number(ab.rows[0].abonado);
    out.push({ rifa, ...g, limite: new Date(g.limite), total, abonado, por_confirmar: Number(ab.rows[0].por_confirmar), saldo: Math.max(total - abonado, 0) });
  }
  return out;
}

// El dueño recibió el pago por fuera (efectivo, en persona): el apartado pasa a
// "pendiente" para aprobarlo en Reservas como cualquier otro (ahí sale el ticket).
async function marcarApartadosPagados(ids, nota) {
  const r = await pool.query(`
    UPDATE reservas_cliente
       SET estado = 'pendiente', apartado_hasta = NULL, metodo_pago = COALESCE(NULLIF(metodo_pago, ''), 'Efectivo'),
           nota_admin = COALESCE($2, nota_admin), updated_at = NOW()
     WHERE id = ANY($1) AND estado = 'apartado'
     RETURNING *`, [ids, nota || null]);
  // Sus abonos ya quedan dentro de la venta final: Caja deja de contarlos aparte
  if (r.rows.length) {
    await pool.query(`UPDATE reserva_abonos SET aplicado = TRUE, updated_at = NOW() WHERE reserva_ids && $1::uuid[] AND estado = 'aprobado'`, [r.rows.map((x) => x.id)]);
  }
  return r.rows;
}

// Libera apartados (cancelados por el cliente o vencidos sin comprobante)
async function liberarApartados(ids) {
  if (!ids?.length) return [];
  const r = await pool.query(`DELETE FROM reservas_cliente WHERE id = ANY($1) AND estado = 'apartado' RETURNING *`, [ids]);
  return r.rows;
}
async function liberarApartadosVencidos() {
  // Con un abono confirmado hay dinero de por medio: no se libera solo, lo decide el dueño
  const r = await pool.query(`DELETE FROM reservas_cliente WHERE estado = 'apartado' AND apartado_hasta <= NOW() AND NOT tiene_abono RETURNING *`);
  return r.rows;
}

async function rechazarReservasTx(client, ids, nota, { soloPendientes = true } = {}) {
  const r = await client.query(`
    UPDATE reservas_cliente SET estado='rechazado', nota_admin=$1, updated_at=NOW()
     WHERE id = ANY($2) ${soloPendientes ? "AND estado='pendiente'" : ''}
     RETURNING *`, [nota || null, ids]);
  return r.rows;
}

// Avisos para el bot (se emiten DESPUÉS del COMMIT)
function avisarAprobadas(reservas) { if (reservas?.length) bus.emit('reservas:aprobadas', reservas); }
function avisarRechazadas(reservas) { if (reservas?.length) bus.emit('reservas:rechazadas', reservas); }

module.exports = {
  esquemaListo,
  SQL_RESERVA_OCUPA,
  confirmarApartadoTx,
  apartadosDe,
  marcarApartadosPagados,
  liberarApartados,
  liberarApartadosVencidos,
  calcularPrecioReal,
  infoRifa,
  rifasEnVenta,
  normalizarNumero,
  ocupacionNumeros, numerosParecidos,
  numerosLibres,
  crearReservasTx,
  aprobarReservasTx,
  rechazarReservasTx,
  avisarAprobadas,
  avisarRechazadas,
};
