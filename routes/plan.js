// ============================================================
//  routes/plan.js — El plan contratado (solo lectura para el dueño)
//  El plan se cambia en Railway (variable PLAN del backend), no desde aquí.
// ============================================================
const express = require('express');
const router = express.Router();
const { authMiddleware, soloDueno } = require('../middleware/auth');
const plan = require('../services/plan');

router.get('/', authMiddleware, soloDueno, async (req, res) => {
  try { res.json(await plan.resumen()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
