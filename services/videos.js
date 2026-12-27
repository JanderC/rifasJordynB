// ============================================================
//  videos.js — Videos de la publicidad a los vendedores
//  Se guardan en el disco permanente (volumen) del servidor de Railway,
//  no en Cloudinary. Al subirlos se convierten a MP4 (H.264 + AAC, hasta
//  720p) para que abran en cualquier teléfono —los del iPhone vienen en
//  MOV/HEVC— y pesen lo que WhatsApp acepta. De cada uno quedan 3 archivos:
//   <id>.mp4  el video · <id>.jpg  su portada · <id>.json  medidas y duración
//  Su dirección es https://<servidor>/api/videos/<id>.mp4
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const sharp = require('sharp');
const FFMPEG = require('ffmpeg-static');

const MAX_SUBIDA_MB = 100;      // lo que pesa el archivo original
const MAX_SEGUNDOS  = 180;
const MAX_FINAL_MB  = 15;       // WhatsApp muestra como video hasta ~16 MB
const LIMITE_MS     = 6 * 60 * 1000;

// En Railway el disco del contenedor se borra en cada despliegue: sin volumen no se guarda nada
const DIR = process.env.VIDEOS_DIR
  || (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'videos')
    : process.env.RAILWAY_ENVIRONMENT_ID ? null
    : path.join(__dirname, '..', 'uploads', 'videos'));
if (DIR) fs.mkdirSync(DIR, { recursive: true });

const RE_URL = /^https?:\/\/([^/?#]+)\/api\/videos\/([a-f0-9]{32})\.mp4$/;
const ruta = (id, ext) => path.join(DIR || '', `${id}.${ext}`);
const idDe = (url) => (String(url || '').match(RE_URL) || [])[2] || null;
const esVideo = (url) => !!idDe(url);
// ¿Es un video de ESTE servidor? (lo que se acepta al guardar la rifa)
function esPropio(url) {
  const m = String(url || '').match(RE_URL);
  return !!m && (!process.env.RAILWAY_PUBLIC_DOMAIN || m[1] === process.env.RAILWAY_PUBLIC_DOMAIN);
}

// Cuando la principal de una rifa es un video, en rifas.imagen_url queda su portada (.jpg).
// Esto devuelve el video para enviarlo; si es una foto normal (o el video ya no está), la misma dirección.
function videoDe(url) {
  const v = String(url || '').replace(/(\/api\/videos\/[a-f0-9]{32})\.jpg$/, '$1.mp4');
  return v !== url && esPropio(v) && DIR && fs.existsSync(ruta(idDe(v), 'mp4')) ? v : url;
}

class ErrorVideo extends Error {}   // mensajes que se le muestran al dueño

function ffmpeg(args, limite = LIMITE_MS) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    let vencido = false;
    p.stderr.on('data', (d) => { log = (log + d).slice(-20000); });
    const reloj = setTimeout(() => { vencido = true; p.kill('SIGKILL'); }, limite);
    p.on('error', (e) => { clearTimeout(reloj); reject(e); });
    p.on('close', (codigo) => { clearTimeout(reloj); resolve({ codigo, log, vencido }); });
  });
}

// Duración del original. Sin archivo de salida ffmpeg termina con error, pero describe la entrada.
async function analizar(archivo) {
  const { log } = await ffmpeg(['-i', archivo], 30000);
  const d = log.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!d || !/Stream #.*Video:/.test(log)) throw new ErrorVideo('Ese archivo no es un video válido');
  return Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
}

async function convertir(original, id) {
  const segundos = await analizar(original);
  if (segundos > MAX_SEGUNDOS + 1) throw new ErrorVideo(`El video dura más de ${MAX_SEGUNDOS / 60} minutos. Recórtalo y vuelve a subirlo.`);
  const temporal = ruta(id, 'tmp.mp4');
  try {
    // El video se comprime lo justo para no pasar de MAX_FINAL_MB (96 kbps son del audio)
    const kbps = Math.max(300, Math.min(2500, Math.floor((MAX_FINAL_MB * 8192 * 0.95) / Math.max(segundos, 1) - 96)));
    const r = await ffmpeg(['-y', '-i', original, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
      '-fpsmax', '30', '-threads', '4', '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-crf', '24',
      '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-map_metadata', '-1', '-movflags', '+faststart', temporal]);
    if (r.vencido) throw new ErrorVideo('El video tardó demasiado en prepararse. Prueba con uno más corto.');
    if (r.codigo !== 0) {
      if (/No space left/i.test(r.log)) throw new ErrorVideo('No queda espacio en el servidor para más videos.');
      console.error('❌ [Videos] ffmpeg:', r.log.slice(-800));
      throw new ErrorVideo('No se pudo preparar ese video. Prueba con otro archivo.');
    }
    const p = await ffmpeg(['-y', '-ss', String(Math.min(1, segundos / 2)), '-i', temporal, '-frames:v', '1', '-q:v', '3', ruta(id, 'jpg')], 60000);
    if (p.codigo !== 0) throw new ErrorVideo('No se pudo preparar ese video. Prueba con otro archivo.');
    const { width, height } = await sharp(ruta(id, 'jpg')).metadata();
    fs.writeFileSync(ruta(id, 'json'), JSON.stringify({ ancho: width, alto: height, segundos: Math.max(1, Math.round(segundos)) }));
    fs.renameSync(temporal, ruta(id, 'mp4'));   // de último: si existe el mp4, está completo
  } catch (e) {
    for (const ext of ['tmp.mp4', 'jpg', 'json']) fs.rmSync(ruta(id, ext), { force: true });
    throw e;
  }
}

// ── Trabajos: la subida responde enseguida y el panel pregunta si ya está listo ──
const trabajos = new Map();   // id → { estado: 'preparando' | 'listo' | 'error', url?, error? }
let fila = Promise.resolve();  // de a uno, para no cargar el servidor

function preparar(original, base) {
  const id = crypto.randomBytes(16).toString('hex');
  trabajos.set(id, { estado: 'preparando' });
  fila = fila.then(async () => {
    try {
      await convertir(original, id);
      trabajos.set(id, { estado: 'listo', url: `${base}/api/videos/${id}.mp4` });
    } catch (e) {
      if (!(e instanceof ErrorVideo)) console.error('❌ [Videos]', e.message);
      trabajos.set(id, { estado: 'error', error: e instanceof ErrorVideo ? e.message : 'No se pudo preparar el video' });
    } finally {
      fs.rm(original, { force: true }, () => {});
      setTimeout(() => trabajos.delete(id), 60 * 60 * 1000).unref();
    }
  });
  return id;
}
const estado = (id) => trabajos.get(id) || null;

// ── Para WhatsApp ────────────────────────────────────────────
// Lo que se le pasa a Baileys. Se lee del disco, no por internet.
async function paraWhatsApp(url) {
  const id = idDe(url);
  if (!id || !DIR || !fs.existsSync(ruta(id, 'mp4'))) throw new Error('El video ya no está en el servidor');
  let m = {};
  try { m = JSON.parse(fs.readFileSync(ruta(id, 'json'), 'utf8')); } catch (_) {}
  const jpegThumbnail = await sharp(ruta(id, 'jpg')).resize(320, 320, { fit: 'inside' }).jpeg({ quality: 55 }).toBuffer().catch(() => undefined);
  return {
    video: { url: ruta(id, 'mp4') }, mimetype: 'video/mp4', jpegThumbnail,
    ...(m.ancho ? { width: m.ancho, height: m.alto, seconds: m.segundos } : {}),
  };
}

// La portada en un Buffer (para la imagen con los números del vendedor)
const portada = async (url) => fs.promises.readFile(ruta(idDe(url), 'jpg')).catch(() => null);

// WhatsApp sube cada video a sus servidores: con esto se sube una vez y se reutiliza
// con todos los vendedores en vez de subirlo por cada uno. Una por cada número.
function crearCache(horas = 6) {
  const m = new Map();
  return {
    get: (k) => { const e = m.get(k); if (e && e.vence > Date.now()) return e.v; m.delete(k); return undefined; },
    set: (k, v) => {
      for (const [k2, e] of m) if (e.vence <= Date.now()) m.delete(k2);
      m.set(k, { v, vence: Date.now() + horas * 3600000 });
    },
    del: (k) => m.delete(k),
    flushAll: () => m.clear(),
  };
}

module.exports = { DIR, MAX_SUBIDA_MB, esVideo, esPropio, videoDe, preparar, estado, paraWhatsApp, portada, crearCache };
