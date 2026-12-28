// ============================================================
//  assistant/textos.js — Nombres dictados, montos y fechas
// ============================================================
const TZ = 'America/Caracas';

const plano = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const digitos = (t) => String(t ?? '').replace(/\D/g, '');
const tel10 = (t) => { const d = digitos(t); return d.length >= 10 ? d.slice(-10) : ''; };

// Cómo suena: el dictado escribe "Yusbeli", "Jusbely" o "Llusveli" para la misma persona
const suena = (palabra) => palabra
  .replace(/ch/g, 'x').replace(/ph/g, 'f').replace(/qu/g, 'k').replace(/ll/g, 'y').replace(/h/g, '')
  .replace(/c(?=[ei])/g, 's').replace(/g(?=[ei])/g, 'j').replace(/c/g, 'k').replace(/z/g, 's').replace(/v/g, 'b').replace(/w/g, 'u')
  .replace(/y$/, 'i').replace(/(.)\1+/g, '$1');

function distancia(a, b) {
  let fila = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const nueva = [i];
    for (let j = 1; j <= b.length; j++) nueva[j] = Math.min(fila[j] + 1, nueva[j - 1] + 1, fila[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    fila = nueva;
  }
  return fila[b.length];
}

// 0 = nada que ver, 1 = igual. Todas las palabras buscadas deben parecerse a alguna.
function parecido(buscado, texto) {
  const q = plano(buscado).split(' ').filter(Boolean).map(suena);
  const t = plano(texto).split(' ').filter(Boolean).map(suena);
  if (!q.length || !t.length) return 0;
  let suma = 0;
  for (const p of q) {
    let mejor = 0;
    for (const x of t) {
      let s = 0;
      if (p === x) s = 1;
      else if (p.length >= 3 && x.startsWith(p)) s = 0.9;
      else if (p.length >= 4 && x.includes(p)) s = 0.8;
      else if (Math.min(p.length, x.length) >= 4) {
        const d = distancia(p, x);
        if (d === 1) s = 0.75; else if (d === 2 && Math.min(p.length, x.length) >= 7) s = 0.6;
      }
      if (s > mejor) mejor = s;
    }
    if (!mejor) return 0;
    suma += mejor;
  }
  return suma / q.length;
}

const buscarParecidos = (lista, texto, campo) => lista
  .map((x) => ({ x, puntos: parecido(texto, campo(x)) }))
  .filter((r) => r.puntos > 0)
  .sort((a, b) => b.puntos - a.puntos);

const dinero = (n, moneda) => (moneda === 'USD'
  ? `${Number(n || 0).toLocaleString('es-CO', { maximumFractionDigits: 2 })} dólares`
  : `${Math.round(Number(n) || 0).toLocaleString('es-CO')} pesos`);

const hoyVE = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: TZ });
const fechaHora = (f) => (f ? new Date(f).toLocaleString('es-VE', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ }) : null);

module.exports = { TZ, plano, digitos, tel10, parecido, buscarParecidos, dinero, hoyVE, fechaHora };
