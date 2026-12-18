// ============================================================
//   RIFAS JORDYN — Rutas: Módulo de Caja (v5)
//   Endpoint único /rifas/:rifaId/vendedores — fuente de verdad
//   + todas las rutas que usan otros módulos del sistema
// ============================================================
const router = require('express').Router();
const pool   = require('../config/db');
const { authMiddleware, soloDueno } = require('../middleware/auth');

router.use(authMiddleware, soloDueno);

/* ══════════════════════════════════════════════════════════
   HELPERS
══════════════════════════════════════════════════════════ */
async function recalcularLote(client, loteId) {
  const r = await client.query(
    `SELECT por_pagar, abono FROM caja_lotes WHERE id=$1 FOR UPDATE`, [loteId]
  );
  if (!r.rows[0]) return;
  const porPagar  = Number(r.rows[0].por_pagar || 0);
  const abono     = Number(r.rows[0].abono     || 0);
  const pendiente = Math.max(porPagar - abono, 0);
  const estado    = pendiente <= 0 && porPagar > 0 ? 'pagado'
                  : abono > 0                      ? 'parcial'
                  : 'pendiente';
  await client.query(
    `UPDATE caja_lotes SET pendiente=$1, estado=$2 WHERE id=$3`,
    [pendiente, estado, loteId]
  );
  return { porPagar, abono, pendiente, estado };
}

// Garantiza (en bloque) un lote por vendedor en la semana y sincroniza
// su por_pagar si el vendedor no está cuadrado. Antes esto se hacía con
// 2-3 queries POR VENDEDOR; con la BD remota (~350 ms por round-trip)
// una rifa de 60+ vendedores tardaba casi un minuto. Ahora son como
// máximo 3 queries sin importar cuántos vendedores haya.
//   items: [{ vendedor_id, vendedor_nombre, porPagar, cuadrado }]
//   devuelve: { [vendedor_id]: { id, abono, por_pagar, pendiente, estado } }
async function sincronizarLotes(client, semanaId, items) {
  if (!items.length) return {};

  const existR = await client.query(`
    SELECT DISTINCT ON (vendedor_id)
           id::text, vendedor_id::text, abono, por_pagar, pendiente, estado
    FROM caja_lotes
    WHERE semana_id=$1 AND vendedor_id = ANY($2::uuid[])
    ORDER BY vendedor_id, created_at, id
  `, [semanaId, items.map(i => i.vendedor_id)]);
  const lotes = {};
  for (const row of existR.rows) lotes[row.vendedor_id] = row;

  const nuevos = items.filter(i => !lotes[i.vendedor_id]);
  const cambios = items.filter(i => {
    const l = lotes[i.vendedor_id];
    return l && !i.cuadrado && i.porPagar > 0 && Number(l.por_pagar) !== i.porPagar;
  });

  if (cambios.length) {
    const upR = await client.query(`
      UPDATE caja_lotes l
      SET por_pagar=x.por_pagar, pendiente=GREATEST(x.por_pagar - COALESCE(l.abono,0), 0)
      FROM unnest($1::uuid[], $2::numeric[]) AS x(id, por_pagar)
      WHERE l.id = x.id
      RETURNING l.id::text, l.vendedor_id::text, l.abono, l.por_pagar, l.pendiente, l.estado
    `, [cambios.map(i => lotes[i.vendedor_id].id), cambios.map(i => i.porPagar)]);
    for (const row of upR.rows) lotes[row.vendedor_id] = row;
  }

  if (nuevos.length) {
    const insR = await client.query(`
      INSERT INTO caja_lotes
        (semana_id, vendedor_nombre, vendedor_id, numeros_fijos,
         cant_entregados, abono, por_pagar, pendiente, estado)
      SELECT $1, x.nombre, x.vendedor_id, true, 0, 0, x.por_pagar, x.por_pagar, 'pendiente'
      FROM unnest($2::text[], $3::uuid[], $4::numeric[]) AS x(nombre, vendedor_id, por_pagar)
      RETURNING id::text, vendedor_id::text, abono, por_pagar, pendiente, estado
    `, [semanaId, nuevos.map(i => i.vendedor_nombre), nuevos.map(i => i.vendedor_id), nuevos.map(i => i.porPagar)]);
    for (const row of insR.rows) lotes[row.vendedor_id] = row;
  }

  return lotes;
}

async function getSemana(client, rifaId, userId, rifaNombre) {
  const r = await client.query(
    `SELECT id FROM caja_semanas WHERE rifa_id=$1 ORDER BY created_at DESC LIMIT 1`, [rifaId]
  );
  if (r.rows[0]) return r.rows[0].id;
  const n = await client.query(`
    INSERT INTO caja_semanas (nombre, rifa_id, notas, created_by)
    VALUES ($1,$2,NULL,$3) RETURNING id
  `, [`Caja — ${rifaNombre}`, rifaId, userId]);
  return n.rows[0].id;
}

// Devuelve el historial de abonos de uno o varios lotes.
// La fecha se formatea en SQL (to_char) para que no la altere ninguna
// conversión de zona horaria entre Postgres → Node → navegador.
async function getAbonosDeLotes(client, loteIds) {
  if (!loteIds || !loteIds.length) return {};
  const r = await client.query(`
    SELECT a.id,
           a.lote_id::text AS lote_id,
           a.monto,
           a.nota,
           a.created_at            AS fecha,
           to_char(a.created_at, 'DD/MM/YYYY HH24:MI') AS fecha_txt,
           u.nombre                AS registrado_por_nombre
    FROM caja_abonos a
    LEFT JOIN users u ON u.id = a.registrado_por
    WHERE a.lote_id = ANY($1::uuid[])
    ORDER BY a.created_at ASC, a.id ASC
  `, [loteIds]);
  const map = {};
  for (const row of r.rows) {
    if (!map[row.lote_id]) map[row.lote_id] = [];
    map[row.lote_id].push({
      id: row.id,
      lote_id: row.lote_id,
      monto: Number(row.monto || 0),
      nota: row.nota || '',
      fecha: row.fecha,
      fecha_txt: row.fecha_txt,
      registrado_por_nombre: row.registrado_por_nombre || null,
    });
  }
  return map;
}

function parseNums(str) {
  if (!str) return [];
  const nums = new Set();
  String(str).split(',').forEach(p => {
    p = p.trim();
    if (p.includes('-')) {
      const [a, b] = p.split('-').map(Number);
      for (let i = a; i <= b; i++) nums.add(i);
    } else if (p !== '') {
      const n = Number(p);
      if (!isNaN(n)) nums.add(n);
    }
  });
  return [...nums].sort((a, b) => a - b);
}

/* ══════════════════════════════════════════════════════════
   SETUP TABLAS
══════════════════════════════════════════════════════════ */
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_rifa_config (
        rifa_id    UUID PRIMARY KEY REFERENCES rifas(id) ON DELETE CASCADE,
        porcentaje NUMERIC(5,2) NOT NULL DEFAULT 50,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_pagos_numero (
        id          SERIAL PRIMARY KEY,
        rifa_id     UUID NOT NULL REFERENCES rifas(id) ON DELETE CASCADE,
        vendedor_id UUID NOT NULL,
        numero      VARCHAR(10) NOT NULL,
        serie       VARCHAR(5)  NOT NULL DEFAULT 'A',
        pagado      BOOLEAN     NOT NULL DEFAULT FALSE,
        pagado_at   TIMESTAMPTZ,
        UNIQUE(rifa_id, vendedor_id, numero, serie)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS caja_cuadre_vendedor (
        rifa_id          UUID NOT NULL REFERENCES rifas(id) ON DELETE CASCADE,
        vendedor_id      UUID NOT NULL,
        cuadrado         BOOLEAN NOT NULL DEFAULT FALSE,
        pendiente_flag   BOOLEAN NOT NULL DEFAULT FALSE,
        monto_cuadrado   NUMERIC(12,2),
        nums_cuadrados   INTEGER,
        monto_entregado  NUMERIC(12,2),
        notas            TEXT,
        updated_at       TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (rifa_id, vendedor_id)
      )
    `);
    for (const sql of [
      `ALTER TABLE caja_cuadre_vendedor ADD COLUMN IF NOT EXISTS pendiente_flag  BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE caja_cuadre_vendedor ADD COLUMN IF NOT EXISTS monto_cuadrado  NUMERIC(12,2)`,
      `ALTER TABLE caja_cuadre_vendedor ADD COLUMN IF NOT EXISTS nums_cuadrados  INTEGER`,
      `ALTER TABLE caja_cuadre_vendedor ADD COLUMN IF NOT EXISTS monto_entregado NUMERIC(12,2)`,
    ]) { await pool.query(sql).catch(() => {}); }
  } catch (e) {
    console.error('[caja v5] setup:', e.message);
  }
})();

/* ══════════════════════════════════════════════════════════
   GET /api/caja/rifas/:rifaId/vendedores   ← NUEVO — fuente única
   Devuelve rifa + porcentaje + precio_boleto_efectivo +
   vendedores con lote + cuadre, TODO en una transacción.
══════════════════════════════════════════════════════════ */
router.get('/rifas/:rifaId/vendedores', async (req, res) => {
  const { rifaId } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Rifa + configuración de porcentaje en un solo round-trip
    const rifaR = await client.query(`
      SELECT r.*, crc.porcentaje AS _cfg_porcentaje
      FROM rifas r
      LEFT JOIN caja_rifa_config crc ON crc.rifa_id = r.id
      WHERE r.id=$1
    `, [rifaId]);
    if (!rifaR.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Rifa no encontrada' }); }
    const { _cfg_porcentaje: cfgPorcentaje, ...rifa } = rifaR.rows[0];
    const precioBoleto = Number(rifa.precio || 0);

    const porcentaje = Number(cfgPorcentaje || 50);
    if (cfgPorcentaje == null) {
      await client.query(`INSERT INTO caja_rifa_config (rifa_id,porcentaje) VALUES ($1,50) ON CONFLICT DO NOTHING`, [rifaId]);
    }
    const precioEfectivo = precioBoleto > 0 ? +(precioBoleto * porcentaje / 100).toFixed(2) : 0;

    const semanaId = await getSemana(client, rifaId, req.user.id, rifa.nombre);

    // ── FUENTE ÚNICA DE VENDEDORES: rifa_vendedores_sel ──
    // Es la misma tabla que usa /api/rifas para listar vendedores de la
    // rifa (por eso ahí aparecían 69). Antes caja.js solo miraba
    // numeros_vendedor (fijos), perdiendo vendedores que solo tenían
    // extras o que aún no tenían ningún número cargado.
    // El conteo automático (fijos + extras) se trae aparte, solo como
    // referencia; nunca decide el por_pagar si hay un valor manual.
    // Vendedores + conteo + cuadre en una sola query
    const vendsR = await client.query(`
      SELECT
        rvs.vendedor_id::text,
        u.nombre AS vendedor_nombre,
        u.cedula,
        COALESCE(cnt.total_auto, 0)::int AS total_numeros_auto,
        ccv.cuadrado, ccv.pendiente_flag,
        ccv.monto_cuadrado, ccv.nums_cuadrados, ccv.monto_entregado,
        ccv.total_numeros_manual
      FROM rifa_vendedores_sel rvs
      JOIN users u ON u.id = rvs.vendedor_id
      LEFT JOIN (
        SELECT vendedor_id, COUNT(*)::int AS total_auto
        FROM numeros_vendedor_rifa_completo
        WHERE rifa_id = $1
        GROUP BY vendedor_id
      ) cnt ON cnt.vendedor_id = rvs.vendedor_id
      LEFT JOIN caja_cuadre_vendedor ccv
        ON ccv.rifa_id = rvs.rifa_id AND ccv.vendedor_id = rvs.vendedor_id
      WHERE rvs.rifa_id = $1
      ORDER BY u.nombre
    `, [rifaId]);

    const calculados = vendsR.rows.map(v => {
      // El número manual (si existe) manda sobre el conteo automático.
      const totalNumeros = v.total_numeros_manual != null
        ? Number(v.total_numeros_manual)
        : v.total_numeros_auto;
      const porPagar = precioEfectivo > 0 ? +(precioEfectivo * totalNumeros).toFixed(2) : 0;
      return { v, totalNumeros, porPagar };
    });

    const lotesMap = await sincronizarLotes(client, semanaId, calculados.map(({ v, porPagar }) => ({
      vendedor_id: v.vendedor_id, vendedor_nombre: v.vendedor_nombre,
      porPagar, cuadrado: v.cuadrado === true,
    })));

    // Historial de abonos de todos los lotes (una sola query)
    const abonosMap = await getAbonosDeLotes(client, Object.values(lotesMap).map(l => l.id));

    const vendedores = [];
    for (const { v, totalNumeros } of calculados) {
      const lote = lotesMap[v.vendedor_id];
      vendedores.push({
        vendedor_id:          v.vendedor_id,
        vendedor_nombre:      v.vendedor_nombre,
        cedula:               v.cedula || null,
        total_numeros:        totalNumeros,
        total_numeros_auto:   v.total_numeros_auto,
        total_numeros_manual: v.total_numeros_manual ?? null,
        lote_id:              lote.id,
        por_pagar:            Number(lote.por_pagar  || 0),
        abono:                Number(lote.abono      || 0),
        pendiente:            Number(lote.pendiente  || 0),
        estado_lote:          lote.estado || 'pendiente',
        cuadrado:             v.cuadrado        || false,
        pendiente_flag:       v.pendiente_flag  || false,
        monto_cuadrado:       v.monto_cuadrado  ?? null,
        nums_cuadrados:       v.nums_cuadrados  ?? null,
        monto_entregado:      v.monto_entregado ?? null,
        abonos:               abonosMap[String(lote.id)] || [],
        total_abonado:        (abonosMap[String(lote.id)] || [])
                                .reduce((s, a) => s + Number(a.monto || 0), 0),
      });
    }

    await client.query('COMMIT');
    res.json({
      rifa, porcentaje,
      precio_boleto_original: precioBoleto,
      precio_boleto_efectivo: precioEfectivo,
      semana_id: semanaId,
      vendedores,
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[caja v5] /vendedores:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   GET /api/caja/rifas/:rifaId/ventas-online
   Números vendidos por la página web y por WhatsApp (reservas aprobadas).
   El pago ya se verificó al aprobar el comprobante, así que cuadran
   aparte de los vendedores.
══════════════════════════════════════════════════════════ */
router.get('/rifas/:rifaId/ventas-online', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT v.id, TRIM(v.numero) AS numero, v.nombre_comprador, v.telefono, v.cedula,
             v.precio_venta, v.created_at,
             COALESCE(v.origen, rc.origen, 'web') AS origen,
             rc.metodo_pago, rc.comprobante_base64 AS comprobante_url
        FROM ventas v
        LEFT JOIN reservas_cliente rc ON rc.id = v.reserva_id
       WHERE v.rifa_id = $1
         AND (v.origen IN ('web','whatsapp') OR v.observacion LIKE 'Compra online%' OR v.observacion LIKE 'Compra por WhatsApp%')
       ORDER BY v.created_at DESC`, [req.params.rifaId]);

    const porOrigen = { web: { numeros: 0, monto: 0 }, whatsapp: { numeros: 0, monto: 0 } };
    const ventas = r.rows.map((x) => {
      const origen = x.origen === 'whatsapp' ? 'whatsapp' : 'web';
      porOrigen[origen].numeros += 1;
      porOrigen[origen].monto += Number(x.precio_venta || 0);
      return {
        ...x, origen, precio_venta: Number(x.precio_venta || 0),
        comprobante_url: /^https?:\/\//.test(x.comprobante_url || '') ? x.comprobante_url : null,
      };
    });
    const redondear = (n) => +n.toFixed(2);
    porOrigen.web.monto = redondear(porOrigen.web.monto);
    porOrigen.whatsapp.monto = redondear(porOrigen.whatsapp.monto);

    // Lo que viene en camino: comprobantes por aprobar y números apartados por el bot
    const enCamino = await pool.query(`
      SELECT COALESCE(rc.origen, 'web') AS origen, rc.estado, COUNT(*)::int AS numeros
        FROM reservas_cliente rc
       WHERE rc.rifa_id = $1
         AND (rc.estado = 'pendiente' OR (rc.estado = 'apartado' AND (rc.apartado_hasta > NOW() OR rc.tiene_abono)))
       GROUP BY 1, 2`, [req.params.rifaId]);
    const precioR = await pool.query(`SELECT precio FROM rifas WHERE id=$1`, [req.params.rifaId]);
    const precio = Number(precioR.rows[0]?.precio || 0);
    const pendientes = { web: { numeros: 0, monto: 0 }, whatsapp: { numeros: 0, monto: 0 } };
    let apartadosWhatsapp = 0;
    for (const row of enCamino.rows) {
      const o = row.origen === 'whatsapp' ? 'whatsapp' : 'web';
      if (row.estado === 'apartado') { apartadosWhatsapp += row.numeros; continue; }
      pendientes[o].numeros += row.numeros;
      pendientes[o].monto = redondear(pendientes[o].numeros * precio);
    }

    // Abonos de números apartados: dinero ya recibido que todavía no es venta
    // (cuando el cliente completa el pago pasa a ser una venta y sale de aquí)
    const abonosRifa = await require('../services/abonos').resumenRifa(req.params.rifaId);

    res.json({
      abonos: abonosRifa,
      total_numeros: ventas.length,
      total_monto: redondear(porOrigen.web.monto + porOrigen.whatsapp.monto),
      por_origen: porOrigen,
      pendientes,                          // comprobantes recibidos, por aprobar en Reservas
      apartados_whatsapp: apartadosWhatsapp, // bloqueados por el bot esperando comprobante
      ventas,
    });
  } catch (e) {
    console.error('[caja v5] /ventas-online:', e);
    res.status(500).json({ error: e.message });
  }
});

/* ══════════════════════════════════════════════════════════
   GET /api/caja/rifas/:rifaId/lotes-vendedores  ← ALIAS LEGACY
   Retorna el mismo shape que esperaba el frontend viejo.
══════════════════════════════════════════════════════════ */
router.get('/rifas/:rifaId/lotes-vendedores', async (req, res) => {
  const { rifaId } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const rifaR = await client.query(`SELECT id, precio FROM rifas WHERE id=$1`, [rifaId]);
    if (!rifaR.rows[0]) { await client.query('ROLLBACK'); return res.json({ semana_id: null, lotes: [] }); }
    const precioBoleto = Number(rifaR.rows[0].precio || 0);

    const cfgR = await client.query(`SELECT porcentaje FROM caja_rifa_config WHERE rifa_id=$1`, [rifaId]);
    const porcentaje = Number(cfgR.rows[0]?.porcentaje || 50);
    if (!cfgR.rows[0]) {
      await client.query(`INSERT INTO caja_rifa_config (rifa_id,porcentaje) VALUES ($1,50) ON CONFLICT DO NOTHING`, [rifaId]);
    }
    const precioConPct = precioBoleto > 0 ? +(precioBoleto * porcentaje / 100).toFixed(2) : 0;

    const semR = await client.query(
      `SELECT id FROM caja_semanas WHERE rifa_id=$1 ORDER BY created_at DESC LIMIT 1`, [rifaId]
    );
    if (!semR.rows[0]) {
      await client.query('ROLLBACK');
      return res.json({ semana_id: null, lotes: [], porcentaje, precio_con_pct: precioConPct });
    }
    const semanaId = semR.rows[0].id;

    const vendsR = await client.query(`
      SELECT
        rvs.vendedor_id::text,
        u.nombre AS vendedor_nombre,
        COALESCE(cnt.total_auto, 0)::int AS total_numeros_auto,
        ccv.total_numeros_manual,
        ccv.cuadrado
      FROM rifa_vendedores_sel rvs
      JOIN users u ON u.id = rvs.vendedor_id
      LEFT JOIN (
        SELECT vendedor_id, COUNT(*)::int AS total_auto
        FROM numeros_vendedor_rifa_completo WHERE rifa_id=$1 GROUP BY vendedor_id
      ) cnt ON cnt.vendedor_id = rvs.vendedor_id
      LEFT JOIN caja_cuadre_vendedor ccv ON ccv.rifa_id = rvs.rifa_id AND ccv.vendedor_id = rvs.vendedor_id
      WHERE rvs.rifa_id=$1
    `, [rifaId]);

    const calculados = vendsR.rows.map(v => {
      const totalNumeros = v.total_numeros_manual != null ? Number(v.total_numeros_manual) : v.total_numeros_auto;
      const porPagar = precioConPct > 0 ? +(precioConPct * totalNumeros).toFixed(2) : 0;
      return { v, totalNumeros, porPagar };
    });
    const lotesMap = await sincronizarLotes(client, semanaId, calculados.map(({ v, porPagar }) => ({
      vendedor_id: v.vendedor_id, vendedor_nombre: v.vendedor_nombre,
      porPagar, cuadrado: v.cuadrado === true,
    })));

    const lotes = [];
    for (const { v, totalNumeros, porPagar } of calculados) {
      const lote = lotesMap[v.vendedor_id];
      const abono = Number(lote.abono || 0);
      const porPagarFinal = Number(lote.por_pagar || porPagar);
      const pendiente = Number(lote.pendiente ?? Math.max(porPagarFinal - abono, 0));
      lotes.push({
        lote_id: lote.id, vendedor_id: v.vendedor_id, vendedor_nombre: v.vendedor_nombre,
        por_pagar: porPagarFinal, precio_ticket: precioConPct,
        total_numeros: totalNumeros, abono, pendiente,
        estado: lote.estado || (pendiente <= 0 && porPagarFinal > 0 ? 'pagado' : abono > 0 ? 'parcial' : 'pendiente'),
      });
    }

    await client.query('COMMIT');
    res.json({ semana_id: semanaId, lotes, porcentaje, precio_con_pct: precioConPct });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[caja v5] /lotes-vendedores:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   GET /api/caja/rifas/:rifaId/cobro-vendedores  ← ALIAS LEGACY
   Shape completo igual al que usaba CajaRifa.js
══════════════════════════════════════════════════════════ */
router.get('/rifas/:rifaId/cobro-vendedores', async (req, res) => {
  const { rifaId } = req.params;
  const porcentajeParsed = Math.min(Math.max(Number(req.query.porcentaje) || 50, 1), 100);

  try {
    // Queries independientes → en paralelo (cada una usa su propia conexión del pool)
    const [rifaR, cfgR, vendR, pagosR, cuadreR] = await Promise.all([
      pool.query(`SELECT * FROM rifas WHERE id=$1`, [rifaId]),
      pool.query(`SELECT porcentaje FROM caja_rifa_config WHERE rifa_id=$1`, [rifaId]),
      pool.query(`
        SELECT nv.vendedor_id, u.nombre AS vendedor_nombre,
          JSON_AGG(JSON_BUILD_OBJECT(
            'numero', LPAD(nv.numero::text,3,'0'), 'serie', COALESCE(nv.serie,'A'), 'origen','fijo'
          ) ORDER BY nv.numero, nv.serie) AS numeros
        FROM numeros_vendedor nv JOIN users u ON u.id=nv.vendedor_id
        WHERE nv.rifa_id=$1 GROUP BY nv.vendedor_id, u.nombre ORDER BY u.nombre
      `, [rifaId]),
      pool.query(
        `SELECT vendedor_id::text, numero, serie, pagado FROM caja_pagos_numero WHERE rifa_id=$1`, [rifaId]
      ),
      pool.query(`
        SELECT vendedor_id::text, cuadrado, pendiente_flag,
               monto_cuadrado, nums_cuadrados, monto_entregado, notas
        FROM caja_cuadre_vendedor WHERE rifa_id=$1
      `, [rifaId]),
    ]);
    if (!rifaR.rows[0]) return res.status(404).json({ error: 'Rifa no encontrada' });
    const rifa = rifaR.rows[0];

    const porcentaje = req.query.porcentaje ? porcentajeParsed : Number(cfgR.rows[0]?.porcentaje || 50);
    const precioBoleto = Number(rifa.precio || 0);
    const precioConPct = +(precioBoleto * porcentaje / 100).toFixed(2);

    const pagosMap = {};
    for (const p of pagosR.rows) pagosMap[`${p.vendedor_id}|${p.numero}|${p.serie}`] = p.pagado;

    const cuadreMap = {};
    for (const row of cuadreR.rows) cuadreMap[row.vendedor_id] = row;

    const vendedoresMap = {};
    for (const v of vendR.rows) {
      vendedoresMap[v.vendedor_id] = { vendedor_id: v.vendedor_id, vendedor_nombre: v.vendedor_nombre, numeros: v.numeros || [] };
    }

    const vendedores = Object.values(vendedoresMap).map(v => {
      const seen = new Set();
      const nums = [];
      for (const n of v.numeros) {
        const key = `${n.numero}|${n.serie}`;
        if (!seen.has(key)) {
          seen.add(key);
          const pk = `${v.vendedor_id}|${n.numero}|${n.serie}`;
          nums.push({ ...n, pagado: pagosMap[pk] === true });
        }
      }
      nums.sort((a, b) => a.numero.localeCompare(b.numero));
      const totalNums    = nums.length;
      const totalPagados = nums.filter(n => n.pagado).length;
      const c = cuadreMap[v.vendedor_id] || {};
      return {
        ...v, numeros: nums, total_numeros: totalNums, total_pagados: totalPagados,
        precio_por_num: precioConPct,
        total_cobrar:   +(precioConPct * totalNums).toFixed(2),
        cobrado:        +(precioConPct * totalPagados).toFixed(2),
        deuda:          +(precioConPct * (totalNums - totalPagados)).toFixed(2),
        cuadrado:        c.cuadrado        || false,
        pendiente_flag:  c.pendiente_flag  || false,
        monto_cuadrado:  c.monto_cuadrado  || null,
        nums_cuadrados:  c.nums_cuadrados  || null,
        monto_entregado: c.monto_entregado || null,
      };
    });

    res.json({ rifa, porcentaje, precio_boleto_original: precioBoleto, precio_boleto_efectivo: precioConPct, vendedores });
  } catch (e) {
    console.error('[caja v5] /cobro-vendedores:', e);
    res.status(500).json({ error: e.message });
  }
});

/* ══════════════════════════════════════════════════════════
   PUT /api/caja/rifas/:rifaId/porcentaje  ← NUEVO
   PUT /api/caja/rifas/:rifaId/cobro-vendedores/porcentaje ← ALIAS LEGACY
══════════════════════════════════════════════════════════ */
async function handleGuardarPorcentaje(req, res) {
  const { rifaId } = req.params;
  const pct = Number(req.body.porcentaje);
  if (!pct || pct < 1 || pct > 100)
    return res.status(400).json({ error: 'porcentaje debe estar entre 1 y 100' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO caja_rifa_config (rifa_id, porcentaje, updated_at)
      VALUES ($1,$2,NOW())
      ON CONFLICT (rifa_id) DO UPDATE SET porcentaje=$2, updated_at=NOW()
    `, [rifaId, pct]);

    const rifaR = await client.query(`SELECT precio FROM rifas WHERE id=$1`, [rifaId]);
    const precio = Number(rifaR.rows[0]?.precio || 0);
    const precioEfectivo = precio > 0 ? +(precio * pct / 100).toFixed(2) : 0;

    if (precioEfectivo > 0) {
      const semR = await client.query(
        `SELECT id FROM caja_semanas WHERE rifa_id=$1 ORDER BY created_at DESC LIMIT 1`, [rifaId]
      );
      if (semR.rows[0]) {
        const semanaId = semR.rows[0].id;
        const cuadradosR = await client.query(
          `SELECT vendedor_id::text FROM caja_cuadre_vendedor WHERE rifa_id=$1 AND cuadrado=true`, [rifaId]
        );
        const cuadrados = new Set(cuadradosR.rows.map(r => r.vendedor_id));
        const vendsR = await client.query(`
          SELECT
            rvs.vendedor_id::text,
            COALESCE(cnt.total_auto, 0)::int AS total_auto,
            ccv.total_numeros_manual
          FROM rifa_vendedores_sel rvs
          LEFT JOIN (
            SELECT vendedor_id, COUNT(*)::int AS total_auto
            FROM numeros_vendedor_rifa_completo WHERE rifa_id=$1 GROUP BY vendedor_id
          ) cnt ON cnt.vendedor_id = rvs.vendedor_id
          LEFT JOIN caja_cuadre_vendedor ccv ON ccv.rifa_id = rvs.rifa_id AND ccv.vendedor_id = rvs.vendedor_id
          WHERE rvs.rifa_id=$1
        `, [rifaId]);
        // Un solo UPDATE para todos los vendedores no cuadrados
        const aActualizar = vendsR.rows
          .filter(v => !cuadrados.has(v.vendedor_id))
          .map(v => {
            const total = v.total_numeros_manual != null ? Number(v.total_numeros_manual) : v.total_auto;
            return { vendedor_id: v.vendedor_id, por_pagar: +(precioEfectivo * total).toFixed(2) };
          });
        if (aActualizar.length) {
          await client.query(`
            UPDATE caja_lotes l
            SET por_pagar=x.por_pagar,
                pendiente=GREATEST(x.por_pagar - COALESCE(l.abono,0), 0),
                estado=CASE
                  WHEN GREATEST(x.por_pagar - COALESCE(l.abono,0),0) <= 0 AND x.por_pagar > 0 THEN 'pagado'
                  WHEN COALESCE(l.abono,0) > 0 THEN 'parcial'
                  ELSE 'pendiente' END
            FROM unnest($2::uuid[], $3::numeric[]) AS x(vendedor_id, por_pagar)
            WHERE l.semana_id=$1 AND l.vendedor_id = x.vendedor_id
          `, [semanaId, aActualizar.map(v => v.vendedor_id), aActualizar.map(v => v.por_pagar)]);
        }
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, porcentaje: pct, precio_efectivo: precioEfectivo });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[caja v5] /porcentaje:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
}

router.put('/rifas/:rifaId/porcentaje', handleGuardarPorcentaje);
router.put('/rifas/:rifaId/cobro-vendedores/porcentaje', handleGuardarPorcentaje);

/* ══════════════════════════════════════════════════════════
   POST /api/caja/rifas/:rifaId/cobro-vendedores/:vendedorId/pagar-numero
   (usado por CajaRifa.js — pantalla de cobro por número)
══════════════════════════════════════════════════════════ */
router.post('/rifas/:rifaId/cobro-vendedores/:vendedorId/pagar-numero', async (req, res) => {
  const { rifaId, vendedorId } = req.params;
  const { numero, serie = 'A', pagado = true } = req.body;
  if (!numero) return res.status(400).json({ error: 'numero requerido' });
  try {
    const rifaR  = await pool.query(`SELECT COALESCE(cifras, 3) AS cifras FROM rifas WHERE id = $1`, [rifaId]);
    const numPad = String(numero).padStart(Number(rifaR.rows[0]?.cifras) || 3, '0');
    const pagado_at = pagado ? new Date() : null;
    await pool.query(`
      INSERT INTO caja_pagos_numero (rifa_id, vendedor_id, numero, serie, pagado, pagado_at)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (rifa_id, vendedor_id, numero, serie) DO UPDATE SET pagado=$5, pagado_at=$6
    `, [rifaId, vendedorId, numPad, serie.toUpperCase(), pagado, pagado_at]);
    res.json({ ok: true, numero: numPad, serie, pagado });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ══════════════════════════════════════════════════════════
   PUT /api/caja/rifas/:rifaId/cuadre/:vendedorId
══════════════════════════════════════════════════════════ */
router.put('/rifas/:rifaId/cuadre/:vendedorId', async (req, res) => {
  const { rifaId, vendedorId } = req.params;
  const b = req.body || {};
  const numOrNull = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
  const intOrNull = v => (v === null || v === undefined || v === '' || isNaN(parseInt(v))) ? null : parseInt(v, 10);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // total_numeros_manual es opcional: si no viene en el body, se
    // conserva el valor ya guardado (no se borra por accidente).
    const totalManual = Object.prototype.hasOwnProperty.call(b, 'total_numeros_manual')
      ? intOrNull(b.total_numeros_manual)
      : undefined;

    const r = await client.query(`
      INSERT INTO caja_cuadre_vendedor
        (rifa_id, vendedor_id, cuadrado, pendiente_flag, monto_cuadrado,
         nums_cuadrados, monto_entregado, notas, total_numeros_manual, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
      ON CONFLICT (rifa_id, vendedor_id) DO UPDATE SET
        cuadrado             = EXCLUDED.cuadrado,
        pendiente_flag       = EXCLUDED.pendiente_flag,
        monto_cuadrado       = EXCLUDED.monto_cuadrado,
        nums_cuadrados       = EXCLUDED.nums_cuadrados,
        monto_entregado      = EXCLUDED.monto_entregado,
        notas                = EXCLUDED.notas,
        total_numeros_manual = COALESCE($10, caja_cuadre_vendedor.total_numeros_manual),
        updated_at           = NOW()
      RETURNING *
    `, [rifaId, vendedorId, !!b.cuadrado, !!b.pendiente_flag,
        numOrNull(b.monto_cuadrado), intOrNull(b.nums_cuadrados),
        numOrNull(b.monto_entregado), b.notas ?? null,
        totalManual === undefined ? null : totalManual,
        totalManual === undefined ? null : totalManual]);

    const cuadre = r.rows[0];

    // Si se editó el número manual y el vendedor NO está cuadrado,
    // recalculamos por_pagar del lote actual de inmediato (no esperamos
    // a que se vuelva a abrir la pantalla).
    let lote = null;
    if (totalManual !== undefined && !cuadre.cuadrado) {
      const rifaR = await client.query(`SELECT precio FROM rifas WHERE id=$1`, [rifaId]);
      const cfgR  = await client.query(`SELECT porcentaje FROM caja_rifa_config WHERE rifa_id=$1`, [rifaId]);
      const precio     = Number(rifaR.rows[0]?.precio || 0);
      const porcentaje = Number(cfgR.rows[0]?.porcentaje || 50);
      const precioEfectivo = precio > 0 ? +(precio * porcentaje / 100).toFixed(2) : 0;
      const nuevoTotal = totalManual ?? 0;
      const nuevoPorPagar = +(precioEfectivo * nuevoTotal).toFixed(2);

      const loteR = await client.query(
        `SELECT id FROM caja_lotes WHERE semana_id=(
           SELECT id FROM caja_semanas WHERE rifa_id=$1 ORDER BY created_at DESC LIMIT 1
         ) AND vendedor_id=$2 LIMIT 1`,
        [rifaId, vendedorId]
      );
      if (loteR.rows[0]) {
        await client.query(`
          UPDATE caja_lotes
          SET por_pagar=$1, pendiente=GREATEST($1 - COALESCE(abono,0), 0)
          WHERE id=$2
        `, [nuevoPorPagar, loteR.rows[0].id]);
        const r2 = await recalcularLote(client, loteR.rows[0].id);
        lote = { id: loteR.rows[0].id, ...r2 };
      }
    }

    await client.query('COMMIT');
    res.json({ ok: true, cuadre, lote });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[caja v5] /cuadre:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   POST /api/caja/abonos
══════════════════════════════════════════════════════════ */
router.post('/abonos', async (req, res) => {
  const { lote_id, monto, nota } = req.body;
  if (!lote_id || !monto || Number(monto) <= 0)
    return res.status(400).json({ error: 'lote_id y monto > 0 requeridos' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const check = await client.query(`SELECT id FROM caja_lotes WHERE id=$1 FOR UPDATE`, [lote_id]);
    if (!check.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Lote no encontrado' }); }

    const abonoR = await client.query(
      `INSERT INTO caja_abonos (lote_id, monto, nota, registrado_por) VALUES ($1,$2,$3,$4) RETURNING *`,
      [lote_id, Number(monto), nota || 'Abono', req.user.id]
    );
    await client.query(`
      UPDATE caja_lotes
      SET abono = (SELECT COALESCE(SUM(monto),0) FROM caja_abonos WHERE lote_id=$1)
      WHERE id=$1
    `, [lote_id]);
    await recalcularLote(client, lote_id);

    // Historial actualizado (dentro de la misma transacción)
    const abonosMap = await getAbonosDeLotes(client, [lote_id]);
    await client.query('COMMIT');

    const loteR = await pool.query(`SELECT * FROM caja_lotes WHERE id=$1`, [lote_id]);
    res.status(201).json({
      abono: abonoR.rows[0],
      lote:  loteR.rows[0],
      abonos: abonosMap[String(lote_id)] || [],
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[caja v5] /abonos:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   DELETE /api/caja/abonos/:id
══════════════════════════════════════════════════════════ */
router.delete('/abonos/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ab = await client.query(`DELETE FROM caja_abonos WHERE id=$1 RETURNING *`, [req.params.id]);
    if (!ab.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Abono no encontrado' }); }
    const lote_id = ab.rows[0].lote_id;
    await client.query(`
      UPDATE caja_lotes
      SET abono=(SELECT COALESCE(SUM(monto),0) FROM caja_abonos WHERE lote_id=$1)
      WHERE id=$1
    `, [lote_id]);
    await recalcularLote(client, lote_id);
    const abonosMap = await getAbonosDeLotes(client, [lote_id]);
    await client.query('COMMIT');
    const loteR = await pool.query(`SELECT * FROM caja_lotes WHERE id=$1`, [lote_id]);
    res.json({ ok: true, lote: loteR.rows[0], abonos: abonosMap[String(lote_id)] || [] });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   HISTORIAL DE PAGOS
   GET /api/caja/lotes/:loteId/abonos
        → abonos de un lote puntual
   GET /api/caja/rifas/:rifaId/vendedores/:vendedorId/abonos
        → abonos de ese vendedor en esa rifa (todas sus semanas)
   GET /api/caja/vendedores/:vendedorId/historial-pagos
        → historial completo del vendedor en todas las rifas
══════════════════════════════════════════════════════════ */
router.get('/lotes/:loteId/abonos', async (req, res) => {
  const client = await pool.connect();
  try {
    const loteR = await client.query(
      `SELECT id, por_pagar, abono, pendiente, estado FROM caja_lotes WHERE id=$1`,
      [req.params.loteId]
    );
    if (!loteR.rows[0]) return res.status(404).json({ error: 'Lote no encontrado' });
    const map = await getAbonosDeLotes(client, [req.params.loteId]);
    const abonos = map[String(req.params.loteId)] || [];
    res.json({
      lote: loteR.rows[0],
      abonos,
      total_abonado: abonos.reduce((s, a) => s + Number(a.monto || 0), 0),
    });
  } catch (e) {
    console.error('[caja v5] /lotes/:id/abonos:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

router.get('/rifas/:rifaId/vendedores/:vendedorId/abonos', async (req, res) => {
  const { rifaId, vendedorId } = req.params;
  try {
    const r = await pool.query(`
      SELECT a.id,
             a.lote_id::text AS lote_id,
             a.monto,
             a.nota,
             a.created_at AS fecha,
             to_char(a.created_at, 'DD/MM/YYYY HH24:MI') AS fecha_txt,
             u.nombre  AS registrado_por_nombre,
             s.nombre  AS semana_nombre
      FROM caja_abonos a
      JOIN caja_lotes   l ON l.id = a.lote_id
      JOIN caja_semanas s ON s.id = l.semana_id
      LEFT JOIN users u ON u.id = a.registrado_por
      WHERE s.rifa_id = $1 AND l.vendedor_id = $2
      ORDER BY a.created_at ASC, a.id ASC
    `, [rifaId, vendedorId]);
    const abonos = r.rows.map(x => ({ ...x, monto: Number(x.monto || 0) }));
    res.json({
      abonos,
      total_abonado: abonos.reduce((s, a) => s + a.monto, 0),
    });
  } catch (e) {
    console.error('[caja v5] /vendedores/:id/abonos:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/vendedores/:vendedorId/historial-pagos', async (req, res) => {
  const { vendedorId } = req.params;
  try {
    const r = await pool.query(`
      SELECT a.id,
             a.monto,
             a.nota,
             a.created_at AS fecha,
             to_char(a.created_at, 'DD/MM/YYYY HH24:MI') AS fecha_txt,
             r.id::text   AS rifa_id,
             r.nombre     AS rifa_nombre,
             r.fecha_sorteo,
             s.nombre     AS semana_nombre,
             l.id::text   AS lote_id,
             l.por_pagar,
             u.nombre     AS registrado_por_nombre
      FROM caja_abonos a
      JOIN caja_lotes   l ON l.id = a.lote_id
      JOIN caja_semanas s ON s.id = l.semana_id
      JOIN rifas        r ON r.id = s.rifa_id
      LEFT JOIN users u ON u.id = a.registrado_por
      WHERE l.vendedor_id = $1
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 500
    `, [vendedorId]);

    const porRifa = {};
    for (const x of r.rows) {
      if (!porRifa[x.rifa_id]) {
        porRifa[x.rifa_id] = {
          rifa_id: x.rifa_id,
          rifa_nombre: x.rifa_nombre,
          fecha_sorteo: x.fecha_sorteo,
          total: 0,
          abonos: [],
        };
      }
      porRifa[x.rifa_id].total += Number(x.monto || 0);
      porRifa[x.rifa_id].abonos.push({
        id: x.id,
        monto: Number(x.monto || 0),
        nota: x.nota || '',
        fecha: x.fecha,
        fecha_txt: x.fecha_txt,
        semana_nombre: x.semana_nombre,
        lote_id: x.lote_id,
        registrado_por_nombre: x.registrado_por_nombre || null,
      });
    }

    res.json({
      total_general: r.rows.reduce((s, x) => s + Number(x.monto || 0), 0),
      rifas: Object.values(porRifa),
    });
  } catch (e) {
    console.error('[caja v5] /historial-pagos:', e);
    res.status(500).json({ error: e.message });
  }
});

/* ══════════════════════════════════════════════════════════
   GET /api/caja/rifa-activa
══════════════════════════════════════════════════════════ */
router.get('/rifa-activa', async (req, res) => {
  const client = await pool.connect();
  try {
    const rifaR = await client.query(`
      SELECT * FROM rifas
      WHERE activa=true AND fecha_sorteo IS NOT NULL AND fecha_sorteo::date >= CURRENT_DATE
      ORDER BY fecha_sorteo ASC LIMIT 1
    `);
    const rifa = rifaR.rows[0] || null;

    const vencR = await client.query(`
      SELECT l.id AS lote_id, l.vendedor_nombre, l.pendiente AS monto_pendiente,
             r.nombre AS rifa_nombre, r.id AS rifa_id, r.fecha_sorteo
      FROM caja_lotes l
      JOIN caja_semanas s ON s.id=l.semana_id
      JOIN rifas r ON r.id=s.rifa_id
      WHERE l.estado IN ('pendiente','parcial')
        AND l.deuda_traspasada IS NOT TRUE
        AND r.fecha_sorteo IS NOT NULL
        AND r.fecha_sorteo::date < (CURRENT_DATE - INTERVAL '3 days')
        AND ($1::uuid IS NULL OR r.id != $1::uuid)
      ORDER BY r.fecha_sorteo DESC, l.vendedor_nombre
    `, [rifa?.id || null]);

    let deudasAnteriores = [];
    if (rifa) {
      const antR = await client.query(`
        SELECT l.id AS lote_id, l.vendedor_nombre, l.pendiente AS monto_pendiente, r.nombre AS rifa_nombre
        FROM caja_lotes l
        JOIN caja_semanas s ON s.id=l.semana_id
        JOIN rifas r ON r.id=s.rifa_id
        WHERE l.deuda_traspasada=true AND l.deuda_saldada IS NOT TRUE AND r.id!=$1
        ORDER BY l.vendedor_nombre
      `, [rifa.id]);
      deudasAnteriores = antR.rows;
    }

    res.json({ rifa, deudas_vencidas: vencR.rows, deudas_anteriores: deudasAnteriores });
  } catch (e) {
    console.error('[caja v5] /rifa-activa:', e);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

/* ══════════════════════════════════════════════════════════
   POST /api/caja/rifa-activa/traspasar-deudas
══════════════════════════════════════════════════════════ */
router.post('/rifa-activa/traspasar-deudas', async (req, res) => {
  const { lote_ids } = req.body;
  if (!Array.isArray(lote_ids) || !lote_ids.length)
    return res.status(400).json({ error: 'lote_ids requerido' });
  try {
    await pool.query(`UPDATE caja_lotes SET deuda_traspasada=true WHERE id=ANY($1::uuid[])`, [lote_ids]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════════════════════════
   PUT /api/caja/lotes/:id/saldar-deuda-anterior
══════════════════════════════════════════════════════════ */
router.put('/lotes/:id/saldar-deuda-anterior', async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE caja_lotes SET deuda_saldada=true, estado='pagado' WHERE id=$1 RETURNING *`, [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Lote no encontrado' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════════════════════════
   SEMANAS (legacy — otros módulos las usan)
══════════════════════════════════════════════════════════ */
router.get('/semanas', async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM vista_caja_semanas ORDER BY created_at DESC`);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/semanas/:id', async (req, res) => {
  try {
    const [semR, lotesR] = await Promise.all([
      pool.query(`SELECT * FROM vista_caja_semanas WHERE id=$1`, [req.params.id]),
      pool.query(`
        SELECT l.*,
          COALESCE(json_agg(json_build_object('id',a.id,'monto',a.monto,'nota',a.nota,'fecha',a.created_at) ORDER BY a.created_at) FILTER (WHERE a.id IS NOT NULL), '[]') AS abonos_historial
        FROM caja_lotes l LEFT JOIN caja_abonos a ON a.lote_id=l.id
        WHERE l.semana_id=$1 GROUP BY l.id ORDER BY l.vendedor_nombre
      `, [req.params.id]),
    ]);
    if (!semR.rows[0]) return res.status(404).json({ error: 'Semana no encontrada' });
    res.json({ ...semR.rows[0], lotes: lotesR.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/semanas/:id', async (req, res) => {
  const { nombre, estado, notas } = req.body;
  try {
    const r = await pool.query(
      `UPDATE caja_semanas SET nombre=COALESCE($1,nombre), estado=COALESCE($2,estado), notas=COALESCE($3,notas) WHERE id=$4 RETURNING *`,
      [nombre, estado, notas, req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Semana no encontrada' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/semanas/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM caja_semanas WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* LOTES CRUD */
router.put('/lotes/:id', async (req, res) => {
  const { vendedor_nombre, direccion, numeros_fijos, cant_entregados, cant_vendidos, numeros_asignados, observacion } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      UPDATE caja_lotes SET
        vendedor_nombre=COALESCE($1,vendedor_nombre), direccion=COALESCE($2,direccion),
        numeros_fijos=COALESCE($3,numeros_fijos), cant_entregados=COALESCE($4,cant_entregados),
        cant_vendidos=COALESCE($5,cant_vendidos), numeros_asignados=COALESCE($6,numeros_asignados),
        observacion=COALESCE($7,observacion) WHERE id=$8
    `, [vendedor_nombre, direccion, numeros_fijos, cant_entregados, cant_vendidos, numeros_asignados, observacion, req.params.id]);
    if (numeros_asignados !== undefined) {
      const semR = await client.query(
        `SELECT r.precio FROM caja_semanas s JOIN rifas r ON r.id=s.rifa_id
         WHERE s.id=(SELECT semana_id FROM caja_lotes WHERE id=$1)`, [req.params.id]
      );
      if (semR.rows[0]) {
        const nums = parseNums(numeros_asignados || '');
        await client.query(`UPDATE caja_lotes SET por_pagar=$1 WHERE id=$2`,
          [nums.length * Number(semR.rows[0].precio), req.params.id]);
      }
      await recalcularLote(client, req.params.id);
    }
    await client.query('COMMIT');
    const updated = await pool.query(`SELECT * FROM caja_lotes WHERE id=$1`, [req.params.id]);
    if (!updated.rows[0]) return res.status(404).json({ error: 'Lote no encontrado' });
    res.json(updated.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

router.delete('/lotes/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM caja_lotes WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/semanas/:id/por-zona', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT COALESCE(direccion,'Sin zona') AS zona, COUNT(*) AS lotes,
             SUM(cant_entregados) AS entregados, SUM(cant_vendidos) AS vendidos,
             SUM(por_pagar) AS por_cobrar, SUM(abono) AS cobrado, SUM(pendiente) AS pendiente
      FROM caja_lotes WHERE semana_id=$1 GROUP BY direccion ORDER BY SUM(por_pagar) DESC
    `, [req.params.id]);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cobrarle al vendedor por WhatsApp ──────────────────────
// POST /api/caja/rifas/:rifaId/vendedores/:vendedorId/cobrar-whatsapp  { texto }
// Sale SOLO por el número personal del dueño (el del sistema no se usa para esto).
router.post('/rifas/:rifaId/vendedores/:vendedorId/cobrar-whatsapp', async (req, res) => {
  const texto = String(req.body?.texto || '').trim();
  if (!texto) return res.status(400).json({ error: 'Escribe el mensaje' });
  if (texto.length > 3000) return res.status(400).json({ error: 'El mensaje es muy largo' });
  try {
    const personal = require('../whatsapp/numeroPersonal');
    if (!personal.conectado()) return res.status(400).json({ error: 'Tu número personal no está conectado. Vincúlalo en WhatsApp → Número personal.' });
    const v = (await pool.query(`SELECT nombre, telefono FROM users WHERE id = $1`, [req.params.vendedorId])).rows[0];
    if (!v) return res.status(404).json({ error: 'Vendedor no encontrado' });
    let n = String(v.telefono || '').replace(/\D/g, '');
    if (n.startsWith('0')) n = '58' + n.slice(1);
    if (n.startsWith('580')) n = '58' + n.slice(3);
    if (n.length < 10) return res.status(400).json({ error: `${v.nombre} no tiene un teléfono válido` });
    // Va a la cola anti-bloqueo del número personal; no se espera a que salga
    personal.enviarTexto(`${n}@s.whatsapp.net`, texto, 'cobro')
      .catch((e) => console.error(`❌ [Caja] Cobro a ${v.nombre}:`, e.message));
    res.json({ ok: true, telefono: n });
  } catch (e) {
    console.error('cobrar-whatsapp:', e);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

module.exports = router;