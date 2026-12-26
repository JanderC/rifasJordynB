// ============================================================
//  routes/videos.js — Videos de la publicidad a los vendedores
//   POST /api/videos               form-data "video" → { id }  (dueño; se prepara aparte)
//   GET  /api/videos/estado/:id    { estado: preparando | listo | error, url?, error? }  (dueño)
//   GET  /api/videos/:id.mp4|.jpg  el video y su portada (públicos, como las imágenes)
// ============================================================
const express = require('express');
const os = require('os');
const multer = require('multer');
const router = express.Router();
const { authMiddleware, soloDueno } = require('../middleware/auth');
const videos = require('../services/videos');

const subida = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: videos.MAX_SUBIDA_MB * 1024 * 1024, files: 1 },
}).single('video');

router.post('/', authMiddleware, soloDueno, (req, res) => {
  if (!videos.DIR) return res.status(503).json({ error: 'El servidor no tiene disco para guardar videos' });
  subida(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `El video pesa más de ${videos.MAX_SUBIDA_MB}MB` });
      console.error('Error subiendo video:', err.message);
      return res.status(400).json({ error: 'No se pudo subir el video' });
    }
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún video' });
    const dominio = process.env.RAILWAY_PUBLIC_DOMAIN;
    const base = dominio ? `https://${dominio}` : `${req.protocol}://${req.get('host')}`;
    res.json({ id: videos.preparar(req.file.path, base) });
  });
});

router.get('/estado/:id', authMiddleware, soloDueno, (req, res) => {
  const e = videos.estado(req.params.id);
  if (!e) return res.status(404).json({ error: 'El servidor se reinició mientras preparaba el video. Vuelve a subirlo.' });
  res.set('Cache-Control', 'no-store').json(e);
});

// sendFile responde por partes (Range): sin eso el iPhone no reproduce el video
router.get('/:archivo', (req, res) => {
  if (!videos.DIR || !/^[a-f0-9]{32}\.(mp4|jpg)$/.test(req.params.archivo)) return res.status(404).end();
  res.sendFile(req.params.archivo, { root: videos.DIR, maxAge: '30d', immutable: true }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

module.exports = router;
