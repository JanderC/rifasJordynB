// ============================================================
//  routes/clientes.js — Cartera de clientes (difusión por tandas)
//  Solo el dueño. La lógica vive en services/clientes.js.
// ============================================================
const express = require('express');
const router = express.Router();
const { authMiddleware, soloDueno } = require('../middleware/auth');
const clientes = require('../services/clientes');

router.use(authMiddleware, soloDueno);

// Plantilla por defecto del mensaje
router.get('/defecto', (req, res) => {
  res.json({ mensaje: clientes.MENSAJE_DEFECTO, linea_baja: clientes.LINEA_BAJA, tamano: clientes.TAM_DEFECTO, variables: clientes.VARIABLES });
});

// Resumen + vista previa de la próxima tanda
router.get('/resumen', async (req, res) => {
  try {
    res.json(await clientes.resumen(req.query.tamano));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Listado (con búsqueda ?q=)
router.get('/', async (req, res) => {
  try {
    res.json(await clientes.listar({ q: req.query.q || '' }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Agregar uno
router.post('/', async (req, res) => {
  try {
    res.json(await clientes.crear(req.body || {}));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Importar muchos (texto pegado)
router.post('/importar', async (req, res) => {
  try {
    res.json(await clientes.crearMuchos(req.body?.texto || ''));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Editar (nombre, telefono, activo, comprador)
router.put('/:id', async (req, res) => {
  try {
    const r = await clientes.actualizar(req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Eliminar
router.delete('/:id', async (req, res) => {
  try {
    await clientes.eliminar(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Traer de una vez a todos los que ya compraron/apartaron con Jordyn
router.post('/traer-historico', async (req, res) => {
  try {
    res.json(await clientes.traerHistorico());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Prueba: el mensaje solo al teléfono indicado (no toca la vuelta)
router.post('/prueba', async (req, res) => {
  try {
    const { telefono, mensaje, imagen_url, rifa_id, rifa_nombre, con_baja } = req.body || {};
    await clientes.enviarPrueba({
      telefono, mensaje, imagenUrl: imagen_url || null, rifaId: rifa_id || null,
      rifaNombre: rifa_nombre || '', conBaja: con_baja !== false,
    });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Enviar la próxima tanda
router.post('/enviar-tanda', async (req, res) => {
  try {
    const { mensaje, imagen_url, rifa_id, rifa_nombre, tamano, solo_compradores, con_baja } = req.body || {};
    const r = await clientes.enviarTanda({
      mensaje,
      imagenUrl: imagen_url || null,
      rifaId: rifa_id || null,
      rifaNombre: rifa_nombre || '',
      tamano,
      soloCompradores: !!solo_compradores,
      conBaja: con_baja !== false,
    });
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
