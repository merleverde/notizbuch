'use strict';
/* Notizbuch – handschriftliche Notizen und PDF-Anmerkungen.
   Notizen liegen lokal in IndexedDB. Geöffnete PDFs werden über die File System Access API
   direkt in die Originaldatei zurückgeschrieben (z. B. über den Nextcloud-Speicherort von Android).
   Beim Speichern wird die Schrift als bearbeitbare Ebene (JSON + Original-PDF) in die PDF eingebettet. */

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

const $ = (s, r = document) => r.querySelector(s);
const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const FSA = 'showOpenFilePicker' in window && 'showSaveFilePicker' in window;
const NATIVE = !!window.NATIVE_APP;                      // läuft in der Android-App (native.js)
const revive = h => (window.reviveHandle ? window.reviveHandle(h) : h);
const A4 = [595.28, 841.89];
const PAPER = { A0: [2383.94, 3370.39], A1: [1683.78, 2383.94], A2: [1190.55, 1683.78], A3: [841.89, 1190.55], A4, A5: [419.53, 595.28] };
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif';
/* Schriftarten für Textfelder (alle auf Android eingebaut, funktionieren also auch offline) */
const FONTS = { sans: FONT, serif: '"Noto Serif", Georgia, "Times New Roman", serif', mono: '"Droid Sans Mono", "Courier New", monospace', hand: '"Dancing Script", cursive' };
const fontOf = it => FONTS[it.font] || FONT;
/* Linienarten für Formen: gestrichelt, kurz, lang, gepunktet, Strich-Punkt (Muster wächst mit der Strichstärke) */
const DASHES = [['', 'Durchgezogen'], ['dash', 'Gestrichelt'], ['short', 'Kurze Striche'], ['long', 'Lange Striche'], ['dot', 'Gepunktet'], ['dashdot', 'Strich-Punkt']];
const dashKind = d => d === true ? 'dash' : (d || '');
function dashPattern(it) {
  const k = dashKind(it.dash), w = it.size || 1, g = Math.max(3, w * 2.5);
  if (!k) return null;
  if (k === 'short') return [Math.max(2, w * 1.5), Math.max(2.5, w * 2)];
  if (k === 'long') return [Math.max(10, w * 8), Math.max(4, w * 3)];
  if (k === 'dot') return [0.01, Math.max(3, w * 2.5)];
  if (k === 'dashdot') return [Math.max(8, w * 6), g, 0.01, g];
  return [Math.max(3, w * 3), g];
}
const dashIcon = k => `<svg viewBox="0 0 40 12"><path d="M3 6h34" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" ${k ? `stroke-dasharray="${({ dash: '7 5', short: '3 4', long: '13 5', dot: '0.01 5', dashdot: '9 4 0.01 4' })[k]}"` : ''}/></svg>`;
const COLORS = ['#1b1f24', '#1f4fd1', '#d0312d', '#1e8e4f', '#ef8a00', '#8a3fc2', '#ffd21f'];
// Eigene Lieblingsfarben (lange auf eine Farbe drücken = ersetzen); sonst die Standardfarben
const favColors = () => (Array.isArray(prefs.favColors) && prefs.favColors.length === COLORS.length ? prefs.favColors : COLORS);
const SIZE_RANGE = { pen: [0.5, 10, 0.5], marker: [4, 40, 1], eraser: [6, 60, 2], shape: [0.5, 10, 0.5], stamp: [12, 90, 2], restyle: [0.5, 10, 0.5] };
const DATA_NAME = 'notizbuch.json';
const ORIG_NAME = 'notizbuch-original.pdf';

/* ---------------- Einstellungen ---------------- */
const prefs = Object.assign({
  tool: 'pen', color: COLORS[0], sizes: { pen: 2, marker: 14, eraser: 20, shape: 2 },
  penStyle: 'fountain', smoothing: 0, shape: 'rect', emode: 'area', textSize: 16, bold: false, finger: false, editable: true, folders: []
}, (() => { try { return JSON.parse(localStorage.getItem('notizbuch.prefs')) || {}; } catch { return {}; } })());
// neue Werkzeuge bekommen ihre Standardgröße auch bei schon gespeicherten Einstellungen
prefs.sizes = { pen: 2, marker: 14, eraser: 20, shape: 2, stamp: 32, restyle: 2.5, ...prefs.sizes };
delete prefs.ruler;                                     // Lineal gibt es nicht mehr (alte Einstellung entfernen)
function savePrefs() { try { localStorage.setItem('notizbuch.prefs', JSON.stringify(prefs)); } catch {} }

/* ---------------- IndexedDB ---------------- */
let dbp;
function openDb() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('notizbuch', 1);
    r.onupgradeneeded = () => {
      for (const n of ['notes', 'blobs', 'handles'])
        if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
  });
}
const dbGet = (s, id) => tx(s, 'readonly', st => st.get(id));
const dbPut = (s, v) => tx(s, 'readwrite', st => st.put(v));
const dbDel = (s, id) => tx(s, 'readwrite', st => st.delete(id));
const dbAll = s => tx(s, 'readonly', st => st.getAll());

/* ---------------- Zustand ---------------- */
const S = {
  note: null, pdf: null, origBytes: null, handle: null,
  zoom: 1, undo: [], redo: [], sel: null, editing: null, fileDirty: false, saveT: 0,
  folder: '', search: ''
};
const pageEls = new Map();      // page.id -> Seitenelemente
const elToPe = new WeakMap();
const pageById = id => S.note.pages.find(p => p.id === id);

/* ---------------- Hilfen ---------------- */
let toastT;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms);
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? clamp(((px - ax) * dx + (py - ay) * dy) / l, 0, 1) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function inPoly(x, y, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}
const fmtDate = t => new Date(t).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });

/* ---------------- Zeichnen ---------------- */
/* Stiftarten: Breite (w) und Farbintensität (i) hängen vom Druck p (0…1) ab.
   Striche ohne „style“ stammen aus älteren Versionen und behalten ihr Aussehen. */
const PEN_STYLES = {
  fountain:    { w: (s, p) => s * (0.35 + 0.9 * p), i: p => 0.5 + 0.5 * p, max: 1.25 },
  ball:        { w: (s, p) => s * (0.8 + 0.3 * p), i: p => 0.55 + 0.45 * p, max: 1.1 },
  pencil:      { w: (s, p) => s * (0.7 + 0.5 * p), i: p => 0.15 + 0.85 * p, max: 1.2, grain: true },
  brush:       { w: (s, p) => s * (0.15 + 2.2 * p), i: p => 0.65 + 0.35 * p, max: 2.35 },
  calligraphy: { w: (s, p, a) => s * (0.25 + 1.6 * Math.abs(Math.sin(a - Math.PI / 4))) * (0.6 + 0.5 * p), i: p => 0.7 + 0.3 * p, max: 2 },
  legacy:      { w: (s, p) => s * (0.35 + 0.9 * p), i: () => 1, max: 1.25 },
  // Reste radierter Formen: gleichmäßig breite, gerade verbundene Linie wie die Form selbst
  shape:       { w: s => s, i: () => 1, max: 1, solid: true }
};
const penStyle = it => PEN_STYLES[it.style] || PEN_STYLES.legacy;
const penMaxW = it => (it.tool === 'marker' || it.tool === 'cover') ? it.size : it.size * penStyle(it).max;

/* Wenig Druck = hellere Farbe (zum Papierweiß hin gemischt), in 12 Stufen zwischengespeichert */
const shadeCache = new Map();
function shade(hex, i) {
  i = Math.round(clamp(i, 0, 1) * 12) / 12;
  const key = hex + i;
  let c = shadeCache.get(key);
  if (!c) {
    const n = parseInt(hex.slice(1), 16), f = v => Math.round(v + (255 - v) * (1 - i) * 0.85);
    c = `rgb(${f(n >> 16 & 255)},${f(n >> 8 & 255)},${f(n & 255)})`;
    shadeCache.set(key, c);
  }
  return c;
}
/* Bleistift-Körnung: Farbe mit zufällig durchlässigen Pixeln (fester Zufall → immer gleiches Muster) */
function penPaint(ctx, it, st, pr) {
  return shade(it.color, st.i(pr));
}

/* Bleistift: Der Strich wird erst deckend in einen Zwischenpuffer gemalt (so entstehen an den Überlappungen
   der Teilstücke keine dunklen Perlen) und dann mit einer feinen Papierstruktur ausgestanzt.
   Die Struktur hängt am Bildschirm-Pixelraster, damit die Körnung bei jedem Zoom gleich fein bleibt. */
let toothCanvas = null;
function paperTooth() {
  if (toothCanvas) return toothCanvas;
  const N = 96, c = document.createElement('canvas'); c.width = c.height = N;
  const g = c.getContext('2d'), d = g.createImageData(N, N);
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const v = new Float32Array(N * N).map(rnd);
  const at = (x, y) => v[((y + N) % N) * N + ((x + N) % N)];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    // leicht verwischt und schräg betont: wirkt wie Papierfasern statt wie Rauschen
    const s = (2 * at(x, y) + at(x + 1, y) + at(x - 1, y) + at(x, y + 1) + at(x, y - 1) + 1.5 * at(x + 1, y + 1) + 1.5 * at(x - 1, y - 1)) / 9;
    d.data[(y * N + x) * 4 + 3] = Math.round(255 * (0.58 + 0.42 * clamp((s - 0.32) / 0.4, 0, 1)));
  }
  g.putImageData(d, 0, 0);
  return toothCanvas = c;
}
const pencilBuf = document.createElement('canvas');
function drawPencil(ctx, it) {
  const st = penStyle(it), pts = it.pts, n = pts.length, m = ctx.getTransform(), sc = Math.hypot(m.a, m.b) || 1;
  const b = bbox(it);
  const x0 = Math.floor(b.x * sc + m.e), y0 = Math.floor(b.y * sc + m.f);
  const W = Math.ceil(b.w * sc) + 3, H = Math.ceil(b.h * sc) + 3;
  if (W < 1 || H < 1 || W * H > 2.5e7) return;
  if (pencilBuf.width < W) pencilBuf.width = W;
  if (pencilBuf.height < H) pencilBuf.height = H;
  const g = pencilBuf.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, W, H);
  g.setTransform(sc, 0, 0, sc, m.e - x0, m.f - y0);
  g.lineCap = g.lineJoin = 'round';
  if (n < 3) {
    for (const [x, y, pr] of pts) { g.fillStyle = shade(it.color, st.i(pr)); g.beginPath(); g.arc(x, y, st.w(it.size, pr, 0) / 2, 0, 7); g.fill(); }
    if (n === 2) { g.strokeStyle = shade(it.color, st.i(pts[1][2])); g.lineWidth = st.w(it.size, pts[1][2], 0); g.beginPath(); g.moveTo(pts[0][0], pts[0][1]); g.lineTo(pts[1][0], pts[1][1]); g.stroke(); }
  } else {
    let sx = pts[0][0], sy = pts[0][1];
    for (let i = 1; i < n - 1; i++) {
      const ex = i === n - 2 ? pts[n - 1][0] : (pts[i][0] + pts[i + 1][0]) / 2;
      const ey = i === n - 2 ? pts[n - 1][1] : (pts[i][1] + pts[i + 1][1]) / 2;
      g.lineWidth = st.w(it.size, pts[i][2], 0);
      g.strokeStyle = shade(it.color, st.i(pts[i][2]));
      g.beginPath(); g.moveTo(sx, sy); g.quadraticCurveTo(pts[i][0], pts[i][1], ex, ey); g.stroke();
      sx = ex; sy = ey;
    }
  }
  // Papierstruktur ausstanzen, verankert am Bildschirm-Raster
  const pat = g.createPattern(paperTooth(), 'repeat');
  pat.setTransform(new DOMMatrix([1, 0, 0, 1, -x0, -y0]));
  g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'destination-in';
  g.fillStyle = pat; g.fillRect(0, 0, W, H);
  g.globalCompositeOperation = 'source-over';
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha *= 0.92;
  ctx.drawImage(pencilBuf, 0, 0, W, H, x0, y0, W, H);
  ctx.restore();
}

/* Papiervorlagen. Auf dunklem Papier werden die Hilfslinien hell gezeichnet. */
function paperDark(p) {
  const n = parseInt((p.paper || '#ffffff').slice(1), 16);
  return (n >> 16 & 255) * 0.3 + (n >> 8 & 255) * 0.59 + (n & 255) * 0.11 < 110;
}
// Druckbereich: Rand in mm (p.mg = {t, b, l, r}); ohne Rand die ganze Seite
function paperArea(p) {
  const mm = 72 / 25.4, M = !p.endless && p.mg;
  if (!M) return null;
  const a = { x0: M.l * mm, y0: M.t * mm, x1: p.w - M.r * mm, y1: p.h - M.b * mm };
  return a.x1 - a.x0 > 40 && a.y1 - a.y0 > 40 ? a : null;
}
function drawPaper(ctx, p) {
  ctx.fillStyle = p.paper || '#fff'; ctx.fillRect(0, 0, p.w, p.h);
  const dark = paperDark(p), A = paperArea(p), MM = 72 / 25.4;
  // Raster mit fester Kästchengröße: beginnt am Rand oben links, endet mit dem letzten vollen Kästchen
  const fit = (a, b, s) => a + Math.floor((b - a) / s + 1e-6) * s;
  const soft = dark ? 'rgba(255,255,255,.14)' : '#dde3ea', line = dark ? 'rgba(255,255,255,.24)' : '#c9d6e3', strong = dark ? 'rgba(255,255,255,.45)' : '#9fb0c2';
  const rule = (x1, y1, x2, y2) => { ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); };
  ctx.save();
  if (A && p.bg === 'blank') {
    // Blanko: nur feine Eckwinkel zeigen den Druckbereich
    const c = 10; ctx.strokeStyle = line; ctx.lineWidth = 0.7; ctx.beginPath();
    for (const [x, y, dx, dy] of [[A.x0, A.y0, 1, 1], [A.x1, A.y0, -1, 1], [A.x0, A.y1, 1, -1], [A.x1, A.y1, -1, -1]]) { ctx.moveTo(x + dx * c, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * c); }
    ctx.stroke();
  } else if (A && p.bg === 'grid') {
    const s = 5 * MM, x1 = fit(A.x0, A.x1, s), y1 = fit(A.y0, A.y1, s);
    ctx.strokeStyle = soft; ctx.lineWidth = 0.6; ctx.beginPath();
    for (let x = A.x0; x <= x1 + 0.01; x += s) rule(x, A.y0, x, y1);
    for (let y = A.y0; y <= y1 + 0.01; y += s) rule(A.x0, y, x1, y);
    ctx.stroke();
  } else if (A && p.bg === 'mm') {
    const x1 = fit(A.x0, A.x1, 10 * MM), y1 = fit(A.y0, A.y1, 10 * MM);
    [[1, soft, 0.25], [5, line, 0.45], [10, strong, 0.7]].forEach(([step, col, lw]) => {
      ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.beginPath();
      for (let x = A.x0; x <= x1 + 0.01; x += MM * step) rule(x, A.y0, x, y1);
      for (let y = A.y0; y <= y1 + 0.01; y += MM * step) rule(A.x0, y, x1, y);
      ctx.stroke();
    });
  } else if (A && p.bg === 'dots') {
    ctx.fillStyle = dark ? 'rgba(255,255,255,.4)' : '#aab4bd';
    for (let x = A.x0; x <= A.x1 + 0.01; x += 17) for (let y = A.y0; y <= A.y1 + 0.01; y += 17) { ctx.beginPath(); ctx.arc(x, y, 0.9, 0, 7); ctx.fill(); }
  } else if (p.bg === 'lined') {
    const L = A ? A.x0 : 28, R = A ? A.x1 : p.w - 28, T = A ? A.y0 + 24 : 80, B = A ? A.y1 + 0.01 : p.h - 30;
    ctx.strokeStyle = line; ctx.lineWidth = 0.7; ctx.beginPath();
    for (let y = T; y < B; y += 24) rule(L, y, R, y);
    ctx.stroke();
  } else if (p.bg === 'grid') {
    ctx.strokeStyle = soft; ctx.lineWidth = 0.6; ctx.beginPath();
    for (let x = 14.17; x < p.w; x += 14.17) rule(x, 0, x, p.h);
    for (let y = 14.17; y < p.h; y += 14.17) rule(0, y, p.w, y);
    ctx.stroke();
  } else if (p.bg === 'dots') {
    ctx.fillStyle = dark ? 'rgba(255,255,255,.4)' : '#aab4bd';
    for (let x = 17; x < p.w; x += 17) for (let y = 17; y < p.h; y += 17) { ctx.beginPath(); ctx.arc(x, y, 0.9, 0, 7); ctx.fill(); }
  } else if (p.bg === 'cornell') {
    // Cornell-Methode: Stichwortspalte links, Notizen rechts, Zusammenfassung unten
    const L = A ? A.x0 : 28, R = A ? A.x1 : p.w - 28, B = A ? A.y1 + 0.01 : p.h - 30;
    const cue = A ? L + (R - L) * 0.26 : p.w * 0.28, top = A ? A.y0 : 84, sum = A ? A.y1 - 120 : p.h - 150;
    ctx.strokeStyle = line; ctx.lineWidth = 0.7; ctx.beginPath();
    for (let y = top + 24; y < sum - 6; y += 24) rule(cue + 10, y, R, y);
    for (let y = sum + 30; y < B; y += 24) rule(L, y, R, y);
    ctx.stroke();
    ctx.strokeStyle = strong; ctx.lineWidth = 1.1; ctx.beginPath();
    rule(L, top, R, top); rule(cue, top, cue, sum); rule(L, sum, R, sum);
    ctx.stroke();
  } else if (p.bg === 'music') {
    ctx.strokeStyle = dark ? 'rgba(255,255,255,.5)' : '#8996a3'; ctx.lineWidth = 0.6; ctx.beginPath();
    const L = A ? A.x0 : 36, R = A ? A.x1 : p.w - 36, B = A ? A.y1 + 0.01 : p.h - 40;
    for (let y = A ? A.y0 + 10 : 70; y + 28 < B; y += 76) for (let i = 0; i < 5; i++) rule(L, y + i * 7, R, y + i * 7);
    ctx.stroke();
  } else if (p.bg === 'mm') {
    const mm = 72 / 25.4;
    [[1, soft, 0.25], [5, line, 0.45], [10, strong, 0.7]].forEach(([step, col, lw]) => {
      ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.beginPath();
      for (let x = 0; x <= p.w; x += mm * step) rule(x, 0, x, p.h);
      for (let y = 0; y <= p.h; y += mm * step) rule(0, y, p.w, y);
      ctx.stroke();
    });
  } else if (p.bg === 'planner') {
    const days = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
    const x0 = A ? A.x0 : 28, x1 = A ? A.x1 : p.w - 28, top = A ? A.y0 + 24 : 70, rowH = ((A ? A.y1 : p.h - 30) - top) / 7;
    ctx.strokeStyle = strong; ctx.lineWidth = 0.9; ctx.beginPath();
    for (let i = 0; i <= 7; i++) rule(x0, top + i * rowH, x1, top + i * rowH);
    rule(x0, top, x0, top + 7 * rowH); rule(x1, top, x1, top + 7 * rowH); rule(x0 + 92, top, x0 + 92, top + 7 * rowH);
    ctx.stroke();
    ctx.fillStyle = dark ? 'rgba(255,255,255,.7)' : '#5d6b78'; ctx.font = `600 11px ${FONT}`; ctx.textBaseline = 'top';
    days.forEach((d, i) => ctx.fillText(d, x0 + 8, top + i * rowH + 8));
  }
  ctx.restore();
}

// Freihand-Strich (Stift, Textmarker) gestrichelt/gepunktet: entlang der Länge in Stücke zerlegen
function dashParts(it) {
  const pat = dashPattern(it), P = it.pts; if (!pat || P.length < 2) return [P];
  const out = []; let k = 0, left = Math.max(0.01, pat[0]), on = true, cur = [P[0]], a = P[0];
  for (let i = 1; i < P.length; i++) {
    const b = P[i]; let start = a, L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    while (L >= left) {
      const t = left / L, m = [start[0] + (b[0] - start[0]) * t, start[1] + (b[1] - start[1]) * t, (start[2] ?? .5) + ((b[2] ?? .5) - (start[2] ?? .5)) * t];
      if (on) { cur.push(m); out.push(cur); cur = null; }
      on = !on; k = (k + 1) % pat.length; left = Math.max(0.01, pat[k]);
      if (on) cur = [m];
      L -= Math.hypot(m[0] - start[0], m[1] - start[1]); start = m;
    }
    left -= L; if (on && cur) cur.push(b); a = b;
  }
  if (on && cur && cur.length) out.push(cur);
  return out;
}
function drawStroke(ctx, it) {
  const pts = it.pts, n = pts.length;
  if (!n) return;
  if (it.dash && ((it.tool === 'pen' && !penStyle(it).solid) || it.tool === 'marker')) {
    for (const part of dashParts(it)) drawStroke(ctx, { ...it, dash: undefined, pts: part });
    return;
  }
  if (it.tool === 'pen' && penStyle(it).grain && ctx.getTransform) return drawPencil(ctx, it);
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = it.color;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (it.tool === 'pen' && penStyle(it).solid) {
    // Rest einer radierten Form: gerade Verbindungen, damit Ecken spitz bleiben
    ctx.lineWidth = it.size;
    if (it.dash) ctx.setLineDash(dashPattern(it));
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    if (n === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]);
    for (let i = 1; i < n; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  } else if (it.tool === 'marker' || it.tool === 'cover') {
    // Textmarker halbtransparent; Abdecken = deckend in Papierweiß
    ctx.globalAlpha = it.tool === 'marker' ? (it.alpha ?? 0.38) : 1; ctx.lineWidth = it.size;
    if (it.cap) ctx.lineCap = it.cap;                  // an Text eingerastete Markierungen enden gerade
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    if (n === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]);
    for (let i = 1; i < n - 1; i++) {
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
    }
    if (n > 1) ctx.lineTo(pts[n - 1][0], pts[n - 1][1]);
    ctx.stroke();
  } else if (n < 3) {
    const st = penStyle(it), a = n === 2 ? Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]) : 0;
    for (const [x, y, pr] of pts) { ctx.fillStyle = penPaint(ctx, it, st, pr); ctx.beginPath(); ctx.arc(x, y, st.w(it.size, pr, a) / 2, 0, 7); ctx.fill(); }
    if (n === 2) { ctx.strokeStyle = penPaint(ctx, it, st, pts[1][2]); ctx.lineWidth = st.w(it.size, pts[1][2], a); ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); ctx.lineTo(pts[1][0], pts[1][1]); ctx.stroke(); }
  } else {
    const st = penStyle(it);
    let sx = pts[0][0], sy = pts[0][1];
    for (let i = 1; i < n - 1; i++) {
      const ex = i === n - 2 ? pts[n - 1][0] : (pts[i][0] + pts[i + 1][0]) / 2;
      const ey = i === n - 2 ? pts[n - 1][1] : (pts[i][1] + pts[i + 1][1]) / 2;
      ctx.lineWidth = st.w(it.size, pts[i][2], Math.atan2(ey - sy, ex - sx));
      ctx.strokeStyle = penPaint(ctx, it, st, pts[i][2]);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.quadraticCurveTo(pts[i][0], pts[i][1], ex, ey); ctx.stroke();
      sx = ex; sy = ey;
    }
  }
  ctx.restore();
}

/* Pfeilspitze: Form hf = open (offen) | fill (gefüllt) | stealth (spitz), Größe hs = 0 klein, 1 mittel, 2 groß */
const HEAD_ICONS = { none: '<path d="M4 12h16" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>', open: '<path d="M4 12h15M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>', fill: '<path d="M4 12h9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M12 6l8 6-8 6z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>', stealth: '<path d="M4 12h9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 12L10 6l3 6-3 6z" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>' };
function headLen(it) { return Math.max(10, it.size * 4.5) * [0.65, 1, 1.5][it.hs ?? 1]; }
function arrowHead(it) {
  const { x1, y1, x2, y2 } = it, a = Math.atan2(y2 - y1, x2 - x1), L = headLen(it), hf = it.hf || 'open';
  const P = (l, da) => [x2 - l * Math.cos(a + da), y2 - l * Math.sin(a + da)];
  if (hf === 'fill') return { filled: true, pts: [P(L, -0.42), [x2, y2], P(L, 0.42)], end: P(L * Math.cos(0.42) * 0.8, 0) };
  if (hf === 'stealth') return { filled: true, pts: [P(L, -0.4), [x2, y2], P(L, 0.4), P(L * 0.6, 0)], end: P(L * 0.62, 0) };
  return { filled: false, pts: [P(L, -0.45), [x2, y2], P(L, 0.45)], end: [x2, y2] };
}
/* Offener Linienzug/Spline (kind 'path') mit optionaler Pfeilspitze am Ende.
   Richtung der Spitze: vom Punkt etwa eine Spitzenlänge vor dem Ende (bei Splines sonst zu unruhig). */
function pathHead(it) {
  if (!it.hf || it.hf === 'none' || it.pts.length < 2) return null;
  const P = it.pts, e = P[P.length - 1], L = headLen(it);
  let q = P[P.length - 2];
  for (let i = P.length - 2; i >= 0; i--) { q = P[i]; if (Math.hypot(e[0] - q[0], e[1] - q[1]) >= L * 0.8) break; }
  if (Math.hypot(e[0] - q[0], e[1] - q[1]) < 0.01) return null;
  return arrowHead({ ...it, x1: q[0], y1: q[1], x2: e[0], y2: e[1] });
}
// Linienverlauf von Linie/Pfeil/Linienzug; die Linie endet dort, wo die Spitze beginnt
function linePath(it) {
  if (it.kind === 'path') {
    const hd = pathHead(it), P = it.pts;
    if (!hd) return { pts: P, hd: null };
    const e = P[P.length - 1], dEnd = Math.hypot(hd.end[0] - e[0], hd.end[1] - e[1]);
    let j = P.length - 1; while (j > 0 && Math.hypot(P[j][0] - e[0], P[j][1] - e[1]) <= dEnd + 0.01) j--;
    return { pts: [...P.slice(0, j + 1), hd.end], hd };
  }
  const hd = it.kind === 'arrow' ? arrowHead(it) : null;
  return { pts: [[it.x1, it.y1], hd ? hd.end : [it.x2, it.y2]], hd };
}
// Pfeilspitze setzen/entfernen (ändert die übergebene Kopie): Linie ↔ Pfeil, Linienzug-Strich → Linienzug-Form
function setHead(c, hf, hs) {
  if (c.t === 'stroke') {
    if (hf === 'none') return c;
    c.t = 'shape'; c.kind = 'path'; c.pts = c.pts.map(([x, y]) => [x, y]); delete c.tool; delete c.style;
  }
  if (hf === 'none') { if (c.kind === 'arrow') c.kind = 'line'; delete c.hf; delete c.hs; return c; }
  if (c.kind === 'line') c.kind = 'arrow';
  c.hf = hf; c.hs = hs; return c;
}
const headable = it => (it.t === 'shape' && ['line', 'arrow', 'path'].includes(it.kind)) || (it.t === 'stroke' && it.style === 'shape' && it.pts.length >= 2);
const headOf = it => it.t === 'shape' && (it.kind === 'arrow' || it.kind === 'path') && it.hf ? it.hf : 'none';
const polyTool = () => prefs.shape === 'polyline' || prefs.shape === 'spline';
const flowHf = () => prefs.flowHf || 'fill', flowHs = () => prefs.flowHs ?? 1;
/* Bemaßung: Maßlinie mit Begrenzungsstrichen und Schrägstrichen (Bauzeichnung), Maßzahl darüber */
const dimFs = it => it.fs || 11;
function dimLabel(it) {
  if (it.text != null && it.text !== '') return it.text;
  if (it.ang) {
    const deg = angGeom(it).sw * 180 / Math.PI, rd = Math.round(deg);
    return (Math.abs(deg - rd) < 0.05 ? String(rd) : deg.toLocaleString('de-DE', { maximumFractionDigits: 1 })) + '°';
  }
  const mm = (it.rad ? Math.hypot(it.x2 - it.x1, it.y2 - it.y1) : dimDir(it)[2]) / 72 * 25.4 * (it.scale || 1);
  const u = it.unit ?? 'm', v = u === 'm' ? mm / 1000 : u === 'cm' ? mm / 10 : mm, dec = it.dec ?? 2;
  return (it.rad ? 'R ' : '') + v.toLocaleString('de-DE', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + (u ? ' ' + u : '');
}
// Radius: passt die Maßzahl nicht auf die Linie, steht sie außen an der verlängerten Maßlinie (Rückgabe: geschätzte Textbreite)
function radTextOut(it) {
  if (!it.rad) return 0;
  const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1), est = dimLabel(it).length * dimFs(it) * 0.52;
  return est > len * 0.75 ? est : 0;
}
function dimTextPos(it, ax, ay, bx, by) {
  if (it.ang) {
    // Winkelzahl außen am Bogen, in Bogenrichtung, nie kopfüber
    const { r, a0, sw } = angGeom(it), m = a0 + sw / 2, fs = dimFs(it), off = fs * 0.35 + it.size;
    let a = m + Math.PI / 2; a = normA(a); if (a > Math.PI) a -= TAU; if (a > Math.PI / 2) a -= Math.PI; else if (a <= -Math.PI / 2) a += Math.PI;
    const ux = Math.sin(a), uy = -Math.cos(a), rx = Math.cos(m), ry = Math.sin(m);
    const rr = ux * rx + uy * ry > 0 ? r : r + 2 * off + fs;
    return { a, mx: it.x1 + rx * rr, my: it.y1 + ry * rr, off };
  }
  let a = it.rad ? Math.atan2(it.y2 - it.y1, it.x2 - it.x1) : Math.atan2(dimDir(it)[1], dimDir(it)[0]); if (a > Math.PI / 2) a -= Math.PI; else if (a <= -Math.PI / 2) a += Math.PI;
  const est = radTextOut(it);
  if (est) {
    const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1) || 1, d = len + dimFs(it) * 0.4 + est / 2;
    return { a, mx: it.x1 + (it.x2 - it.x1) / len * d, my: it.y1 + (it.y2 - it.y1) / len * d, off: dimFs(it) * 0.35 + it.size };
  }
  return { a, mx: (ax + bx) / 2, my: (ay + by) / 2, off: dimFs(it) * 0.35 + it.size };
}
/* PDF: Maß als Vektor – Linien wie gewohnt, die Maßzahl als echte Schrift (bleibt beim Heranzoomen am PC scharf) */
async function pdfDim(out, pg, v, it) {
  const label = dimLabel(it), fs = dimFs(it), c = parseColor(it.color) || [0, 0, 0, 1];
  const font = out._nbHelv ||= await out.embedFont(PDFLib.StandardFonts.Helvetica);
  let enc; try { enc = font.encodeText(label); } catch { return false; }          // Zeichen außerhalb der Standardschrift: als Bild
  const keys = (out._nbHelvKeys ||= new Map());
  if (!keys.has(pg)) keys.set(pg, pg.node.newFontDictionary('Fd', font.ref));
  drawDim(v, it, true);
  const d = dimPts(it), { a, mx, my, off } = dimTextPos(it, d.a[0], d.a[1], d.b[0], d.b[1]);
  const w = font.widthOfTextAtSize(label, fs), co = Math.cos(a), si = Math.sin(a);
  v.alpha(1, false);
  v.ops.push(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(co, si, -si, co, mx, my), PDFLib.concatTransformationMatrix(1, 0, 0, -1, 0, 0),
    PDFLib.setFillingRgbColor(c[0], c[1], c[2]), PDFLib.beginText(), PDFLib.setFontAndSize(keys.get(pg), fs),
    PDFLib.moveText(-w / 2, off + fs * 0.22), PDFLib.showText(enc), PDFLib.endText(), PDFLib.popGraphicsState());
  v.cur = {};
  return true;
}
// [ux, uy, Länge]: bei waagrecht/senkrecht zählt nur der Abstand in x bzw. y (kein Schrägmaß bei versetzten Punkten)
function dimDir(it) {
  if (it.ortho === 'h') return [Math.sign(it.x2 - it.x1) || 1, 0, Math.abs(it.x2 - it.x1)];
  if (it.ortho === 'v') return [0, Math.sign(it.y2 - it.y1) || 1, Math.abs(it.y2 - it.y1)];
  const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1), l = len || 1;
  return [(it.x2 - it.x1) / l, (it.y2 - it.y1) / l, len];
}
/* Winkelmaß: x1|y1 = Scheitel, x2|y2 = Punkt auf dem Maßbogen (bestimmt Radius und welcher der 4 Winkel),
   t1/t2 = Richtungen der beiden Linien. Liefert Radius r, Startwinkel a0 und Öffnung sw. */
const TAU = Math.PI * 2, normA = a => ((a % TAU) + TAU) % TAU;
function angGeom(it) {
  const r = Math.hypot(it.x2 - it.x1, it.y2 - it.y1), f = normA(Math.atan2(it.y2 - it.y1, it.x2 - it.x1));
  const rays = [it.t1, it.t1 + Math.PI, it.t2, it.t2 + Math.PI].map(normA).sort((a, b) => a - b);
  let a0 = rays[3], a1 = rays[0] + TAU;
  for (let i = 0; i < 4; i++) { const b = i < 3 ? rays[i + 1] : rays[0] + TAU; if (f >= rays[i] && f < b) { a0 = rays[i]; a1 = b; break; } }
  if (f < rays[0]) { a0 = rays[3] - TAU; a1 = rays[0]; }
  return { r, a0, sw: a1 - a0 };
}
function drawAngDim(ctx, it, noText) {
  const { x1: cx, y1: cy } = it, { r, a0, sw } = angGeom(it), fs = dimFs(it); if (r < 2 || sw < 1e-3) return;
  const a1 = a0 + sw, al = Math.min(Math.max(6, fs * 0.7), r * sw * 0.35), w = al * 0.32, e = Math.max(5, fs * 0.6);
  const P = (a, rr = r) => [cx + rr * Math.cos(a), cy + rr * Math.sin(a)];
  ctx.save(); ctx.strokeStyle = ctx.fillStyle = it.color; ctx.lineWidth = it.size; ctx.lineCap = 'round';
  ctx.beginPath();
  arcPts(cx, cy, r, a0, a1, Math.max(8, Math.ceil(sw / 0.08))).forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  for (const a of [a0, a1]) { const [x, y] = P(a, Math.max(0, r - e)), [u, v] = P(a, r + e * 0.6); ctx.moveTo(x, y); ctx.lineTo(u, v); }   // kurze Hilfslinien
  ctx.stroke();
  // Pfeilspitzen an beiden Bogenenden, nach außen zeigend
  for (const [a, dir] of [[a0, 1], [a1, -1]]) {
    const [x, y] = P(a), tx = -Math.sin(a) * dir, ty = Math.cos(a) * dir, rx = Math.cos(a), ry = Math.sin(a);
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + tx * al + rx * w, y + ty * al + ry * w); ctx.lineTo(x + tx * al - rx * w, y + ty * al - ry * w); ctx.closePath(); ctx.fill();
  }
  if (!noText) {
    const { a, mx, my, off } = dimTextPos(it);
    ctx.translate(mx, my); ctx.rotate(a);
    ctx.font = `${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.fillText(dimLabel(it), 0, -off);
  }
  ctx.restore();
}
function dimPts(it) {
  if (it.ang) return { nx: 0, ny: 0, a: [it.x1, it.y1], b: [it.x2, it.y2] };
  const [ux, uy, len] = dimDir(it), nx = -uy, ny = ux, o = it.off || 0, a = [it.x1 + nx * o, it.y1 + ny * o];
  return { nx, ny, a, b: [a[0] + ux * len, a[1] + uy * len] };
}
/* Maßlinie verschieben: rastet auf der Linie anderer, paralleler Maße ein (Maßkette in einer Flucht).
   Liefert { off, o } mit dem neuen Abstand und dem Maß, an dem eingerastet wurde. */
function snapDimOff(p, d, off, k) {
  const [ux, uy] = dimDir(d), nx = -uy, ny = ux;
  let best = null;
  for (const o of p.items) {
    if (o.id === d.id || o.t !== 'shape' || o.kind !== 'dim' || o.rad || o.ang) continue;
    const [vx, vy, ol] = dimDir(o); if (ol < 1) continue;
    if (Math.abs(vx * uy - vy * ux) > 0.02) continue;                                // nicht parallel
    const { a } = dimPts(o), t = (a[0] - d.x1) * nx + (a[1] - d.y1) * ny, dd = Math.abs(t - off) * k;
    if (dd < 12 && (!best || dd < best.dd)) best = { off: +t.toFixed(2), o, dd };
  }
  return best || { off };
}
// pinke Hilfslinie entlang der gemeinsamen Flucht beider Maße
function drawDimSnap(ctx, d, o, k) {
  const A = dimPts(d), B = dimPts(o), [ux, uy] = dimDir(d);
  const ts = [A.a, A.b, B.a, B.b].map(q => (q[0] - A.a[0]) * ux + (q[1] - A.a[1]) * uy), t0 = Math.min(...ts) - 12 / k, t1 = Math.max(...ts) + 12 / k;
  ctx.save(); ctx.strokeStyle = '#e83e8c'; ctx.lineWidth = 1.5 / k; ctx.setLineDash([6 / k, 4 / k]);
  ctx.beginPath(); ctx.moveTo(A.a[0] + ux * t0, A.a[1] + uy * t0); ctx.lineTo(A.a[0] + ux * t1, A.a[1] + uy * t1); ctx.stroke(); ctx.restore();
}
function drawDim(ctx, it, noText) {
  if (it.ang) return drawAngDim(ctx, it, noText);
  const { x1, y1, x2, y2 } = it, rl = Math.hypot(x2 - x1, y2 - y1);
  const [ux, uy, len] = it.rad ? [(x2 - x1) / (rl || 1), (y2 - y1) / (rl || 1), rl] : dimDir(it); if (len < 0.5) return;
  const nx = -uy, ny = ux, fs = dimFs(it);
  if (it.rad) {
    // Radius: Linie vom Mittelpunkt zum Bogen, Pfeil am Bogen, kleines Kreuz im Mittelpunkt
    const al = Math.min(Math.max(6, fs * 0.7), len * 0.45), w = al * 0.32, c = Math.max(2.5, fs * 0.25);
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = it.color; ctx.lineWidth = it.size; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x1, y1); ctx.lineTo(x2 - ux * al * 0.8, y2 - uy * al * 0.8);
    ctx.moveTo(x1 - c, y1); ctx.lineTo(x1 + c, y1); ctx.moveTo(x1, y1 - c); ctx.lineTo(x1, y1 + c);
    const est = radTextOut(it);
    if (est) { const e = fs * 0.4 + est; ctx.moveTo(x2, y2); ctx.lineTo(x2 + ux * e, y2 + uy * e); }   // Maßlinie außen verlängert
    ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(x2 - ux * al + nx * w, y2 - uy * al + ny * w); ctx.lineTo(x2 - ux * al - nx * w, y2 - uy * al - ny * w); ctx.closePath(); ctx.fill();
    if (!noText) {
      const { a, mx, my, off } = dimTextPos(it, x1, y1, x2, y2);
      ctx.translate(mx, my); ctx.rotate(a);
      ctx.font = `${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText(dimLabel(it), 0, -off);
    }
    ctx.restore(); return;
  }
  const e = Math.max(5, fs * 0.6), t = Math.max(3.5, fs * 0.4), o = it.off || 0;
  const { a: [ax, ay], b: [bx, by] } = dimPts(it);                                     // Maßlinie (parallel verschoben)
  const o2 = (bx - x2) * nx + (by - y2) * ny;                                          // Abstand am 2. Punkt (bei waagrecht/senkrecht anders)
  ctx.save();
  ctx.strokeStyle = it.color; ctx.lineWidth = it.size; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(ax - ux * e * 0.5, ay - uy * e * 0.5); ctx.lineTo(bx + ux * e * 0.5, by + uy * e * 0.5);   // Maßlinie (leicht überstehend)
  for (const [px, py, qx, qy, oo] of [[x1, y1, ax, ay, o], [x2, y2, bx, by, o2]]) {
    // Maßhilfslinie: vom gemessenen Punkt (kleine Lücke) bis etwas über die Maßlinie hinaus
    const sg = Math.sign(oo) || 1;
    if (Math.abs(oo) > e) { const g = Math.min(3, Math.abs(oo) * 0.2); ctx.moveTo(px + nx * sg * g, py + ny * sg * g); ctx.lineTo(qx + nx * sg * e * 0.6, qy + ny * sg * e * 0.6); }
    else { ctx.moveTo(qx - nx * e, qy - ny * e); ctx.lineTo(qx + nx * e, qy + ny * e); }
    const dx = (ux + nx) * Math.SQRT1_2 * t, dy = (uy + ny) * Math.SQRT1_2 * t;                      // 45°-Schrägstrich
    ctx.moveTo(qx - dx, qy - dy); ctx.lineTo(qx + dx, qy + dy);
  }
  ctx.stroke();
  if (noText) { ctx.restore(); return; }
  // Maßzahl mittig über der Linie, immer lesbar (nie kopfüber)
  const { a, mx, my, off } = dimTextPos(it, ax, ay, bx, by);
  ctx.translate(mx, my); ctx.rotate(a);
  ctx.fillStyle = it.color; ctx.font = `${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.fillText(dimLabel(it), 0, -off);
  ctx.restore();
}
const closedShape = it => it.kind === 'rect' || it.kind === 'ellipse' || it.kind === 'poly';
/* Runde Ecken für Rechteck und Vieleck: it.corner = { t: 'out' (außen rund) | 'in' (innen rund), r: Radius in pt }.
   Liefert den Umriss (geschlossen), die geraden Kanten und die Rundungsbögen (für die Radius-Bemaßung). */
const roundCache = new WeakMap();
const canRound = it => it && it.t === 'shape' && (it.kind === 'rect' || (it.kind === 'poly' && it.pts.length >= 3));
// Ecken der Form (Rechteck: oben links, oben rechts, unten rechts, unten links)
const roundVerts = it => it.kind === 'rect'
  ? (([a, b, c, d]) => [[a, b], [c, b], [c, d], [a, d]])([Math.min(it.x1, it.x2), Math.min(it.y1, it.y2), Math.max(it.x1, it.x2), Math.max(it.y1, it.y2)])
  : it.pts.map(([x, y]) => [x, y]);
// Rundung einer einzelnen Ecke: it.corners[i] (null = spitz) hat Vorrang vor it.corner (alle Ecken)
const cornerAt = (it, i) => Array.isArray(it.corners) ? (it.corners[i] || null) : (it.corner || null);
const hasRound = it => canRound(it) && !!(it.corner || (Array.isArray(it.corners) && it.corners.some(Boolean)));
function roundInfo(it) {
  let ri = roundCache.get(it); if (ri) return ri;
  const V = roundVerts(it);
  const n = V.length, pts = [], arcs = [], ends = [];
  for (let i = 0; i < n; i++) {
    const cc = cornerAt(it, i), R = cc?.r || 0;
    const P0 = V[(i - 1 + n) % n], C = V[i], P1 = V[(i + 1) % n];
    const l0 = Math.hypot(P0[0] - C[0], P0[1] - C[1]), l1 = Math.hypot(P1[0] - C[0], P1[1] - C[1]);
    if (!R || l0 < 1e-6 || l1 < 1e-6) { pts.push(C); ends.push([C, C]); continue; }
    const u0 = [(P0[0] - C[0]) / l0, (P0[1] - C[1]) / l0], u1 = [(P1[0] - C[0]) / l1, (P1[1] - C[1]) / l1];
    const ang = Math.acos(clamp(u0[0] * u1[0] + u0[1] * u1[1], -1, 1));
    if (ang < 0.02 || ang > Math.PI - 0.02) { pts.push(C); ends.push([C, C]); continue; }
    let cen, rr, T0, T1;
    if (cc.t === 'in') {
      rr = Math.min(R, 0.5 * Math.min(l0, l1)); cen = C;
      T0 = [C[0] + u0[0] * rr, C[1] + u0[1] * rr]; T1 = [C[0] + u1[0] * rr, C[1] + u1[1] * rr];
    } else {
      const d = Math.min(R / Math.tan(ang / 2), 0.5 * Math.min(l0, l1)); rr = d * Math.tan(ang / 2);
      const bl = Math.hypot(u0[0] + u1[0], u0[1] + u1[1]), h = rr / Math.sin(ang / 2);
      cen = [C[0] + (u0[0] + u1[0]) / bl * h, C[1] + (u0[1] + u1[1]) / bl * h];
      T0 = [C[0] + u0[0] * d, C[1] + u0[1] * d]; T1 = [C[0] + u1[0] * d, C[1] + u1[1] * d];
    }
    const a0 = Math.atan2(T0[1] - cen[1], T0[0] - cen[0]);
    let sw = Math.atan2(T1[1] - cen[1], T1[0] - cen[0]) - a0;
    if (sw > Math.PI) sw -= 2 * Math.PI; else if (sw < -Math.PI) sw += 2 * Math.PI;     // kurzer Weg
    const k = Math.max(4, Math.ceil(Math.abs(sw) / 0.14));
    for (let j = 0; j <= k; j++) { const t = a0 + sw * j / k; pts.push([cen[0] + rr * Math.cos(t), cen[1] + rr * Math.sin(t)]); }
    arcs.push({ cx: cen[0], cy: cen[1], r: rr, a0, a1: a0 + sw, v: i });
    ends.push([T0, T1]);
  }
  const edges = ends.map((e, i) => [e[1], ends[(i + 1) % n][0]]);
  ri = { pts: [...pts, pts[0]], arcs, edges };
  roundCache.set(it, ri); return ri;
}
function drawShape(ctx, it) {
  if (it.kind === 'dim') return drawDim(ctx, it);
  ctx.save();
  ctx.strokeStyle = it.color; ctx.lineWidth = it.size; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const { x1, y1, x2, y2 } = it;
  if (it.dash) ctx.setLineDash(dashPattern(it));
  ctx.beginPath();
  if (hasRound(it)) { roundInfo(it).pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); }
  else if (it.kind === 'poly') { it.pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); }
  else if (it.kind === 'rect') ctx.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  else if (it.kind === 'ellipse') ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2, 0, 0, Math.PI * 2);
  else {
    const lp = linePath(it), hd = lp.hd;
    lp.pts.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]));
    if (hd && !hd.filled) { const [p, q, r] = hd.pts; ctx.moveTo(...p); ctx.lineTo(...q); ctx.lineTo(...r); }
    if (hd && hd.filled) {
      // gefüllte Spitze: erst die Linie, dann die Spitze (ohne Strichelung) darüber
      if (!it.noStroke) ctx.stroke();
      ctx.setLineDash([]); ctx.beginPath(); hd.pts.forEach((pt, i) => i ? ctx.lineTo(...pt) : ctx.moveTo(...pt)); ctx.closePath();
      ctx.fillStyle = it.color; ctx.fill(); ctx.lineWidth = Math.min(it.size, 2); ctx.stroke();
      ctx.restore(); return;
    }
  }
  // helle Füllung immer aus der Linienfarbe berechnen: so werden auch ältere (deckende) helle Füllungen durchscheinend
  if (it.fill && closedShape(it)) { ctx.fillStyle = it.fillMode === 1 ? fillFor(it.fc || it.color, 1) : it.fill; ctx.fill(); }
  if (!it.noStroke) ctx.stroke();
  if (it.hatch && closedShape(it)) drawHatch(ctx, it);
  ctx.restore();
}

/* ---------------- Schraffuren (Baustoffe) ----------------
   Die Linien werden selbst berechnet und an der Form abgeschnitten (kein clip, kein Muster):
   so sieht die Schraffur in der App und in der gespeicherten PDF gleich aus und bleibt dort scharf.
   Abstände in pt (1 mm ≈ 2,83 pt). */
const HATCHES = {
  rc:       { label: 'Stahlbeton', title: 'Stahlbeton: Schraffur unter 45°, abwechselnd durchgezogen und gestrichelt' },
  steel:    { label: 'Stahl',      title: 'Stahl: enge Schraffur unter 45°' },
  wood:     { label: 'Holz',       title: 'Holz in Faserrichtung (entlang der langen Seite)' },
  endgrain: { label: 'Hirnholz',   title: 'Hirnholz: Auskreuzung von Ecke zu Ecke' },
  soil:     { label: 'Erdreich',   title: 'Erdreich (gewachsener Boden): Dreiergruppen unter 45°' },
  insul:    { label: 'Dämmung weich', title: 'Weicher Dämmstoff: Bögen und sich kreuzende Schrägen über die ganze Dicke' },
  insulHard: { label: 'Dämmung hart', title: 'Harter Dämmstoff: Zickzack über die ganze Dicke' }
};
// Teilstücke der Strecke a–b, die innerhalb des (geschlossenen) Vielecks liegen
function clipSeg(a, b, poly) {
  const dx = b[0] - a[0], dy = b[1] - a[1], ts = [0, 1], out = [];
  for (let i = 1; i < poly.length; i++) {
    const [px, py] = poly[i - 1], ex = poly[i][0] - px, ey = poly[i][1] - py, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((px - a[0]) * ey - (py - a[1]) * ex) / den, u = ((px - a[0]) * dy - (py - a[1]) * dx) / den;
    if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
  }
  ts.sort((p, q) => p - q);
  for (let i = 1; i < ts.length; i++) {
    const t0 = ts[i - 1], t1 = ts[i], tm = (t0 + t1) / 2;
    if (t1 - t0 > 1e-6 && inPoly(a[0] + dx * tm, a[1] + dy * tm, poly)) out.push([[a[0] + dx * t0, a[1] + dy * t0], [a[0] + dx * t1, a[1] + dy * t1]]);
  }
  return out;
}
// Linienzug abschneiden; aneinanderstoßende Stücke bleiben ein Zug (saubere Wellenlinien)
function clipLine(pts, poly) {
  const out = []; let cur = null;
  // schnell: liegen beide Enden eines kurzen Stücks innen, wird es ohne Schnittberechnung übernommen
  const ins = pts.length > 2 ? pts.map(([x, y]) => inPoly(x, y, poly)) : null;
  for (let i = 1; i < pts.length; i++) for (const [p, q] of (ins && ins[i - 1] && ins[i] ? [[pts[i - 1], pts[i]]] : clipSeg(pts[i - 1], pts[i], poly))) {
    const e = cur && cur[cur.length - 1];
    if (e && Math.abs(e[0] - p[0]) < 1e-6 && Math.abs(e[1] - p[1]) < 1e-6) cur.push(q);
    else { cur = [p, q]; out.push(cur); }
  }
  return out;
}
// Schar paralleler Linien unter dem Winkel ang im Abstand s (am Seitenraster ausgerichtet: Nachbarformen passen zusammen)
function hatchFamily(poly, ang, s, wave = 0, sc = 1, group = [0]) {
  const c = Math.cos(ang), sn = Math.sin(ang), out = [];
  const pn = poly.map(([x, y]) => -x * sn + y * c), pd = poly.map(([x, y]) => x * c + y * sn);
  const n0 = Math.min(...pn), n1 = Math.max(...pn), d0 = Math.min(...pd) - 1, d1 = Math.max(...pd) + 1;
  if ((n1 - n0) / s > 400) s = (n1 - n0) / 400;           // Schutz bei riesigen Formen
  const P = (t, o) => [t * c - o * sn, t * sn + o * c];
  for (let k = Math.floor(n0 / s); k * s < n1; k++) for (const g of group) {
    const off = k * s + g, line = [];
    if (off <= n0 || off >= n1) continue;
    if (!wave) line.push(P(d0, off), P(d1, off));
    else for (let t = d0, st = Math.max(3 * sc, (d1 - d0) / 150); ; t = Math.min(t + st, d1)) { line.push(P(t, off + wave * Math.sin(t / (16 * sc) + k * 0.5))); if (t >= d1) break; }
    out.push(...clipLine(line, poly));
  }
  return out;
}
// Dämmstoff: Schlaufenlinie (Trochoide) entlang der langen Seite, Schlaufen reichen über die ganze Dicke
function insulLines(it, poly, sc, hard) {
  // Dämmstoff quer über die ganze Dicke, fortlaufend entlang der langen Seite
  //   weich: Bögen oben und unten (Durchmesser = Teilung), dazwischen sich kreuzende Schrägen
  //   hart:  Zickzack zwischen den beiden Rändern
  const ang = grainAngle(it, poly), c = Math.cos(ang), sn = Math.sin(ang);
  const pn = poly.map(([x, y]) => -x * sn + y * c), pd = poly.map(([x, y]) => x * c + y * sn);
  const n0 = Math.min(...pn) + 0.3, n1 = Math.max(...pn) - 0.3, d0 = Math.min(...pd), d1 = Math.max(...pd);
  const T = n1 - n0; if (T < 4 * sc) return [];               // zu dünn
  const p = Math.max(hard ? 0.25 * T : 0.2 * T, 2.5 * sc, (d1 - d0) / 400), r = p / 2;
  const P = (t, o) => [t * c - o * sn, t * sn + o * c], line = [];
  const arc = (cx, cy, a0, a1) => { for (let i = 0; i <= 10; i++) { const a = a0 + (a1 - a0) * i / 10; line.push(P(cx + r * Math.cos(a), cy + r * Math.sin(a))); } };
  for (let x = Math.floor(d0 / p) * p - p; x < d1 + p; x += p) {
    if (hard) { line.push(P(x, n1), P(x + r, n0)); continue; }
    if (T < 2 * p) { line.push(P(x, n1), P(x + r, n0)); continue; }  // flach: ohne Bögen
    arc(x + r, n0 + r, Math.PI, 2 * Math.PI);              // Bogen am einen Rand (x … x+p)
    line.push(P(x + r, n1 - r));                            // Schräge zurück zur Mitte
    arc(x + p, n1 - r, Math.PI, 0);                         // Bogen am anderen Rand (x+r … x+3r)
    line.push(P(x + p, n0 + r));                            // Schräge zum nächsten Bogen
  }
  return clipLine(line, poly);
}
// gerade Linien in Striche zerlegen (Raster entlang der Richtung ang: Striche benachbarter Linien liegen gleich)
function dashLines(lines, ang, on, off) {
  const c = Math.cos(ang), sn = Math.sin(ang), per = on + off, out = [];
  for (const [a, b] of lines) {
    let t0 = a[0] * c + a[1] * sn, t1 = b[0] * c + b[1] * sn;
    const flip = t1 < t0; if (flip) [t0, t1] = [t1, t0];
    const [p, q] = flip ? [b, a] : [a, b], L = t1 - t0 || 1;
    const at = t => [p[0] + (q[0] - p[0]) * (t - t0) / L, p[1] + (q[1] - p[1]) * (t - t0) / L];
    for (let k = Math.floor(t0 / per); k * per < t1; k++) {
      const s0 = Math.max(t0, k * per), s1 = Math.min(t1, k * per + on);
      if (s1 - s0 > 0.3) out.push([at(s0), at(s1)]);
    }
  }
  return out;
}
// Faserrichtung: entlang der längsten Seite (gedrehte Rechtecke sind Vielecke)
function grainAngle(it, poly) {
  if (it.kind !== 'poly') return Math.abs(it.x2 - it.x1) >= Math.abs(it.y2 - it.y1) ? 0 : Math.PI / 2;
  let best = -1, ang = 0;
  for (let i = 1; i < poly.length; i++) {
    const dx = poly[i][0] - poly[i - 1][0], dy = poly[i][1] - poly[i - 1][1], l = Math.hypot(dx, dy);
    if (l > best) { best = l; ang = Math.atan2(dy, dx); }
  }
  return ang;
}
const hatchCache = new Map();
function hatchLines(it, sc = 1) {
  const key = sc === 1 && [it.hatch, it.kind, it.x1, it.y1, it.x2, it.y2, it.pts ? it.pts.join(';') : '', it.corner ? it.corner.t + it.corner.r : '', it.corners ? JSON.stringify(it.corners) : ''].join('|');
  if (key && hatchCache.has(key)) return hatchCache.get(key);
  const poly = shapeOutline(it), Q = Math.PI / 4;
  let lines = [];
  if (it.hatch === 'rc') lines = [...hatchFamily(poly, -Q, 8 * sc), ...dashLines(hatchFamily(poly, -Q, 8 * sc, 0, sc, [4 * sc]), -Q, 3.5 * sc, 2 * sc)];
  else if (it.hatch === 'steel') lines = hatchFamily(poly, -Q, 2.5 * sc);
  else if (it.hatch === 'wood') lines = hatchFamily(poly, grainAngle(it, poly), 4.5 * sc, 1 * sc, sc);
  else if (it.hatch === 'soil') lines = hatchFamily(poly, -Q, 12 * sc, 0, sc, [0, 2.2 * sc, 4.4 * sc]);
  else if (it.hatch === 'insul' || it.hatch === 'insulHard') lines = insulLines(it, poly, sc, it.hatch === 'insulHard');
  else if (it.hatch === 'endgrain') {
    let a, b, c, d;
    if (it.kind === 'poly' && it.pts.length === 4) [a, b, c, d] = it.pts;
    else {
      const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      [a, b, c, d] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    }
    lines = [...clipSeg(a, c, poly), ...clipSeg(b, d, poly)];
  }
  if (key) { if (hatchCache.size > 500) hatchCache.clear(); hatchCache.set(key, lines); }
  return lines;
}
const hatchW = it => clamp(it.size * 0.45, 0.35, 1.2);
function drawHatch(ctx, it) {
  const lines = hatchLines(it); if (!lines.length) return;
  ctx.save(); ctx.setLineDash([]);
  ctx.strokeStyle = it.color; ctx.lineWidth = hatchW(it); ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
  ctx.beginPath();
  for (const l of lines) l.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.stroke(); ctx.restore();
}
// kleines Vorschaubild für Knopf und Auswahl
function hatchIcon(h) {
  const it = { kind: 'rect', x1: 3.5, y1: 6, x2: 20.5, y2: 18, hatch: h };
  const d = h ? hatchLines(it, 0.55).map(l => 'M' + l.map(([x, y]) => x.toFixed(2) + ' ' + y.toFixed(2)).join('L')).join('') : '';
  return `<svg viewBox="0 0 24 24"><path d="${d}" fill="none" stroke="currentColor" stroke-width="${h === 'steel' ? 0.7 : 1}"/><rect x="3.5" y="6" width="17" height="12" rx="1" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>`;
}

/* Bereichsradierer: Form in Linienzüge (Striche) umwandeln, die sich stückweise radieren lassen.
   Eine Füllung bleibt als eigene Form ohne Rand erhalten. */
function shapeToStrokes(it) {
  if (it.kind === 'dim') return [];          // Bemaßung wird beim Radieren als Ganzes gelöscht
  const base = { t: 'stroke', tool: 'pen', style: 'shape', color: it.color, size: it.size };
  if (it.dash) base.dash = it.dash;
  const lines = [], out0 = [];
  const { x1, y1, x2, y2 } = it;
  if (it.kind === 'ellipse') {
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = Math.abs(x2 - x1) / 2, ry = Math.abs(y2 - y1) / 2, o = [];
    const n = clamp(Math.ceil(Math.PI * (rx + ry) / 3), 24, 400);
    for (let i = 0; i <= n; i++) o.push([cx + rx * Math.cos(i / n * Math.PI * 2), cy + ry * Math.sin(i / n * Math.PI * 2)]);
    lines.push(o);
  } else if (closedShape(it)) lines.push(shapeOutline(it));
  else {
    const lp = linePath(it), hd = lp.hd;
    lines.push(lp.pts);
    if (hd && !hd.filled) lines.push(hd.pts);
    if (hd && hd.filled) {
      lines.push([...hd.pts, hd.pts[0]]);
      out0.push({ t: 'shape', kind: 'poly', id: uid(), color: it.color, size: 0.5, pts: hd.pts.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]), fill: it.color, fillMode: 2, noStroke: true });
    }
  }
  const out = [...out0];
  if ((it.fill || it.hatch) && closedShape(it)) out.push({ ...it, id: uid(), noStroke: true });
  lines.forEach((l, i) => out.push({ ...base, id: i ? uid() : it.id, pts: l.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2), 0.5]) }));
  return out;
}
/* Zwischenpunkte einfügen, damit auch lange gerade Abschnitte mittendrin radiert werden können */
function densify(pts, step) {
  const o = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      const pa = a[2] ?? 0.5, pb = b[2] ?? 0.5;
      o.push([+(a[0] + (b[0] - a[0]) * t).toFixed(2), +(a[1] + (b[1] - a[1]) * t).toFixed(2), +(pa + (pb - pa) * t).toFixed(2)]);
    }
    o.push(b);
  }
  return o;
}

const imgCache = new Map();
function getImg(src, cb) {
  let im = imgCache.get(src);
  if (!im) {
    im = new Image(); im._cbs = [];
    im.onload = im.onerror = () => { const c = im._cbs; im._cbs = null; c.forEach(f => f()); };
    im.src = src; imgCache.set(src, im);
  }
  if (im._cbs) { if (cb) im._cbs.push(cb); return null; }
  return im.naturalWidth ? im : null;
}
const loadImages = items => Promise.all(items.flatMap(i => i.t === 'img' ? [i.src] : i.t === 'table' ? tableFormulaSrcs(i) : []).map(src => new Promise(res => { if (getImg(src, res)) res(); })));

/* Formeln/Matrizen sind SVG (Vektor). Ein SVG-Bild würde beim Heranzoomen nur hochgezogen und unscharf;
   darum wird es passend zur Zoomstufe neu gerastert (Stufen 1, 2, 4, 8 … – je Bild zwischengespeichert). */
function svgRaster(im, w, h, s) {
  const b = Math.min(32, Math.pow(2, Math.ceil(Math.log2(Math.max(1, s * 1.05)))));
  let W = Math.round(w * b), H = Math.round(h * b);
  const lim = 12e6; if (W * H > lim) { const f = Math.sqrt(lim / (W * H)); W = Math.round(W * f); H = Math.round(H * f); }
  if (W < 1 || H < 1) return null;
  const key = W + 'x' + H, map = (im._ras ||= new Map());
  let c = map.get(key);
  if (!c) {
    c = document.createElement('canvas'); c.width = W; c.height = H;
    c.getContext('2d').drawImage(im, 0, 0, W, H);
    map.set(key, c);
    if (map.size > 4) map.delete(map.keys().next().value);      // nur wenige Stufen behalten (Speicher)
  }
  return c;
}
/* In Zeichenreihenfolge malen: so liegt Abdeck-Weiß über altem Inhalt und neue Schrift darüber */
function drawItems(ctx, items, onImg) {
  for (const it of items) {
    if (S.hideIds && S.hideIds.has(it.id)) continue;        // wird gerade als Vorschaubild verschoben
    if (it.t === 'img') {
      let im = getImg(it.src, onImg); if (!im) continue;
      if (ctx.getTransform && it.src.startsWith('data:image/svg')) {
        const m = ctx.getTransform(), r = svgRaster(im, it.w, it.h, Math.hypot(m.a, m.b)); if (r) im = r;
      }
      if (it.rot) { ctx.save(); ctx.translate(it.x + it.w / 2, it.y + it.h / 2); ctx.rotate(it.rot); ctx.drawImage(im, -it.w / 2, -it.h / 2, it.w, it.h); ctx.restore(); }
      else ctx.drawImage(im, it.x, it.y, it.w, it.h);
    }
    else if (it.t === 'shape') drawShape(ctx, it);
    else if (it.t === 'table') drawTable(ctx, it, onImg);
    else if (it.t === 'plot') drawPlot(ctx, it);
    else if (isExp(it)) drawItems(ctx, expItems(it));
    else if (it.t === 'stroke') drawStroke(ctx, it);
    // Text liegt in derselben Ebenenfolge; das gerade bearbeitete Textfeld zeigt das Eingabefeld selbst
    else if (it.t === 'text' && !(S.editing && S.editing.it.id === it.id)) drawText(ctx, it);
  }
}

/* Tabelle: Rahmen, Gitter, optional Kopfzeile (fett, leicht hinterlegt); Text pro Zelle mit Zeilenumbruch */
function drawTable(ctx, it, onImg) {
  const { x, y, w, h, rows, cols } = it, lw = it.lw || 1;
  const cw = it.cw || Array(cols).fill(1 / cols), rh = it.rh || Array(rows).fill(1 / rows);
  const xs = [x], ys = [y];
  cw.forEach(f => xs.push(xs[xs.length - 1] + f * w)); rh.forEach(f => ys.push(ys[ys.length - 1] + f * h));
  ctx.save();
  if (it.header && rows > 1) { ctx.fillStyle = fillFor(it.color, 1); ctx.fillRect(x, y, w, ys[1] - y); }
  for (const [k, F] of Object.entries(it.fmt || {})) {                 // Zellhintergründe
    const [r, c] = k.split(',').map(Number); if (!F.bg || r >= rows || c >= cols) continue;
    ctx.fillStyle = F.bg; ctx.fillRect(xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r]);
  }
  ctx.strokeStyle = it.color; ctx.lineWidth = lw; ctx.lineCap = 'butt';
  ctx.beginPath();
  ys.forEach(yy => { ctx.moveTo(x, yy); ctx.lineTo(x + w, yy); });
  xs.forEach(xx => { ctx.moveTo(xx, y); ctx.lineTo(xx, y + h); });
  ctx.stroke();
  ctx.textBaseline = 'alphabetic';
  const mc = (drawTable.mc ||= document.createElement('canvas').getContext('2d'));
  for (const cell of tableCells(it, xs, ys, (t, bold) => { mc.font = `${bold ? 700 : 400} ${it.size}px ${FONT}`; return mc.measureText(t).width; })) {
    ctx.save(); ctx.beginPath(); ctx.rect(...cell.clip); ctx.clip();
    if (cell.img) { const im = getImg(cell.img.src, onImg); if (im) ctx.drawImage(im, cell.img.x, cell.img.y, cell.img.w, cell.img.h); }
    else { ctx.fillStyle = cell.color; ctx.font = `${cell.bold ? 700 : 400} ${it.size}px ${FONT}`; for (const l of cell.lines) ctx.fillText(l.t, l.x, l.y); }
    ctx.restore();
  }
  ctx.restore();
}
/* Zellformat: it.fmt["r,c"] = { a: l|c|r, v: t|m|b, b: fett, bg: Füllung, fc: Schriftfarbe }.
   Zellen der Form $…$ sind Formeln: it.ftex["r,c"] = { src (SVG), ew, eh } – beim Übernehmen gesetzt. */
const cellFmt = (it, r, c) => it.fmt?.[r + ',' + c] || {};
const tableFormulaSrcs = it => Object.values(it.ftex || {}).map(f => f.src);
function tableCells(it, xs, ys, measure) {
  const out = [], pad = Math.max(2, it.size * 0.3), lh = it.size * 1.25;
  for (let r = 0; r < it.rows; r++) for (let c = 0; c < it.cols; c++) {
    const txt = it.cells?.[r]?.[c]; if (!txt) continue;
    const F = cellFmt(it, r, c), bold = F.b ?? !!(it.header && r === 0), a = F.a || 'l', va = F.v || 'm';
    const x0 = xs[c], x1 = xs[c + 1], y0 = ys[r], y1 = ys[r + 1], iw = x1 - x0 - 2 * pad, ih = y1 - y0 - 2 * pad;
    const cell = { r, c, bold, color: F.fc || it.color, clip: [x0, y0, x1 - x0, y1 - y0] };
    const ft = it.ftex?.[r + ',' + c];
    if (ft) {
      let w = ft.ew * it.size, h = ft.eh * it.size; const k = Math.min(1, iw / w, ih / h); w *= k; h *= k;
      const x = a === 'c' ? x0 + (x1 - x0 - w) / 2 : a === 'r' ? x1 - pad - w : x0 + pad;
      const y = va === 't' ? y0 + pad : va === 'b' ? y1 - pad - h : y0 + (y1 - y0 - h) / 2;
      cell.img = { src: ft.src, x, y, w, h }; out.push(cell); continue;
    }
    const lines = wrapLines(txt, it.size, bold, FONT, iw), bh = lines.length * lh;
    let ty = (va === 't' ? y0 + pad : va === 'b' ? Math.max(y0 + pad, y1 - pad - bh) : y0 + Math.max(pad, (y1 - y0 - bh) / 2)) + it.size * 0.95;
    cell.lines = lines.map(t => {
      const tw = a === 'l' ? 0 : measure(t, bold);
      const o = { t, x: a === 'c' ? x0 + (x1 - x0 - tw) / 2 : a === 'r' ? x1 - pad - tw : x0 + pad, y: ty }; ty += lh; return o;
    });
    out.push(cell);
  }
  return out;
}
function drawText(ctx, it) {
  ctx.save();
  ctx.fillStyle = it.color; ctx.font = `${it.bold ? 700 : 400} ${it.size}px ${fontOf(it)}`; ctx.textBaseline = 'alphabetic';
  const lh = it.size * 1.35;
  let y = it.y + (lh - it.size) / 2 + it.size * 0.86;
  for (const para of it.text.split('\n')) {
    let line = '';
    for (const w of para.split(/(\s+)/)) {
      const test = line + w;
      if (line.trim() && ctx.measureText(test.trimEnd()).width > it.w) { ctx.fillText(line.trimEnd(), it.x, y); y += lh; line = w.trimStart(); }
      else line = test;
    }
    ctx.fillText(line, it.x, y); y += lh;
  }
  ctx.restore();
}

/* Alles außer PDF-Hintergrund in einen Kontext malen (Export, Vorschaubild) */
async function paintOverlay(ctx, p, withPaper) {
  if (withPaper) drawPaper(ctx, p);
  await loadImages(p.items);
  drawItems(ctx, p.items);
}

/* ---------------- Geometrie der Elemente ---------------- */
function bbox(it) {
  if (it.t === 'stroke') {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const [x, y] of it.pts) { a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y); }
    const m = penMaxW(it) / 2; return { x: a - m, y: b - m, w: c - a + 2 * m, h: d - b + 2 * m };
  }
  if (it.t === 'shape' && (it.kind === 'poly' || it.kind === 'path')) {
    const xs = it.pts.map(p => p[0]), ys = it.pts.map(p => p[1]), m = it.kind === 'path' && it.hf ? Math.max(it.size / 2, headLen(it)) : it.size / 2;
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x: x - m, y: y - m, w: Math.max(...xs) - x + 2 * m, h: Math.max(...ys) - y + 2 * m };
  }
  if (it.t === 'shape' && it.kind === 'dim' && it.ang) {
    const r = Math.hypot(it.x2 - it.x1, it.y2 - it.y1) + dimFs(it) * 2.2;
    return { x: it.x1 - r, y: it.y1 - r, w: 2 * r, h: 2 * r };
  }
  if (it.t === 'shape' && it.kind === 'dim') {
    const d = dimPts(it), xs = [it.x1, it.x2, d.a[0], d.b[0]], ys = [it.y1, it.y2, d.a[1], d.b[1]], m = dimFs(it) * 1.6;
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x: x - m, y: y - m, w: Math.max(...xs) - x + 2 * m, h: Math.max(...ys) - y + 2 * m };
  }
  if (it.t === 'shape') {
    const m = it.kind === 'arrow' ? Math.max(it.size / 2, headLen(it)) : it.kind === 'dim' ? dimFs(it) * 1.6 : it.size / 2;
    return { x: Math.min(it.x1, it.x2) - m, y: Math.min(it.y1, it.y2) - m, w: Math.abs(it.x2 - it.x1) + 2 * m, h: Math.abs(it.y2 - it.y1) + 2 * m };
  }
  if (it.t === 'text') return { x: it.x, y: it.y, w: it.w, h: it.h || it.size * 1.35 };
  if (it.t === 'table') { const m = (it.lw || 1) / 2; return { x: it.x - m, y: it.y - m, w: it.w + 2 * m, h: it.h + 2 * m }; }
  if (it.t === 'plot') return { x: it.x, y: it.y, w: it.w, h: it.h };
  if (isExp(it)) { let b = expBoxCache.get(it); if (!b) expBoxCache.set(it, b = unionBox(expItems(it).map(bbox))); return { ...b }; }
  if (it.rot) {
    const c = Math.abs(Math.cos(it.rot)), s = Math.abs(Math.sin(it.rot)), w = it.w * c + it.h * s, h = it.w * s + it.h * c;
    return { x: it.x + it.w / 2 - w / 2, y: it.y + it.h / 2 - h / 2, w, h };
  }
  return { x: it.x, y: it.y, w: it.w, h: it.h };
}
function unionBox(bs) {
  const x = Math.min(...bs.map(b => b.x)), y = Math.min(...bs.map(b => b.y));
  return { x, y, w: Math.max(...bs.map(b => b.x + b.w)) - x, h: Math.max(...bs.map(b => b.y + b.h)) - y };
}
const inBox = (b, x, y, m = 0) => x >= b.x - m && x <= b.x + b.w + m && y >= b.y - m && y <= b.y + b.h + m;

function shapeOutline(it) {
  if (hasRound(it)) return roundInfo(it).pts;
  if (it.kind === 'path') return it.pts;
  if (it.kind === 'poly') return [...it.pts, it.pts[0]];
  if (it.kind === 'dim' && it.ang) { const { r, a0, sw } = angGeom(it); return arcPts(it.x1, it.y1, r, a0, a0 + sw, 24); }
  if (it.kind === 'dim') { const d = dimPts(it); return [[it.x1, it.y1], d.a, d.b, [it.x2, it.y2]]; }
  const { x1, y1, x2, y2 } = it;
  if (it.kind === 'rect') return [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]];
  if (it.kind === 'ellipse') {
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = Math.abs(x2 - x1) / 2, ry = Math.abs(y2 - y1) / 2, o = [];
    for (let i = 0; i <= 48; i++) o.push([cx + rx * Math.cos(i / 48 * Math.PI * 2), cy + ry * Math.sin(i / 48 * Math.PI * 2)]);
    return o;
  }
  return [[x1, y1], [x2, y2]];
}
function hitItem(it, x, y, r) {
  if (it.t === 'stroke') {
    if (!inBox(bbox(it), x, y, r)) return false;
    const w = penMaxW(it) / 2 + r, p = it.pts;
    if (p.length === 1) return Math.hypot(p[0][0] - x, p[0][1] - y) < w;
    for (let i = 1; i < p.length; i++) if (segDist(x, y, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) < w) return true;
    return false;
  }
  if (it.t === 'shape') {
    const o = shapeOutline(it);
    if ((it.fill || it.hatch) && closedShape(it) && inPoly(x, y, o)) return true;      // gefüllte/schraffierte Formen auch innen treffen
    for (let i = 1; i < o.length; i++) if (segDist(x, y, o[i - 1][0], o[i - 1][1], o[i][0], o[i][1]) < r + it.size / 2) return true;
    return false;
  }
  if (isExp(it)) return expItems(it).some(i => hitItem(i, x, y, r));
  return inBox(bbox(it), x, y);
}
/* Element verschieben/skalieren (fn, k) und optional um da drehen (fn enthält dann die Drehung).
   Striche und Formen behalten beim Vergrößern ihre Strichstärke (wie in Samsung Notes);
   Text und Bilder wachsen mit. */
// Gerade bzw. Linienzug als Strich (Stift-Gerade, Linienzug-Werkzeug): ungerundet mitführen, damit Längen exakt bleiben
const isLineStroke = it => it.t === 'stroke' && (it.style === 'shape' || it.pts.length === 2);
// Punkte einer Linie / eines Linienzugs / Vielecks (für „Maße …“), sonst null
function linePts(it) {
  if (it.t === 'shape' && (it.kind === 'line' || it.kind === 'arrow')) return { pts: [[it.x1, it.y1], [it.x2, it.y2]], closed: false };
  if (it.t === 'shape' && (it.kind === 'path' || it.kind === 'poly') && it.pts.length >= 2 && !it.spline) return { pts: it.pts.map(([x, y]) => [x, y]), closed: it.kind === 'poly' };
  if (isLineStroke(it) && it.pts.length >= 2 && it.pts.length <= 40) return { pts: it.pts.map(([x, y]) => [x, y]), closed: false };
  return null;
}
function setLinePts(it, P) {
  const c = structuredClone(it);
  if (c.t === 'shape' && (c.kind === 'line' || c.kind === 'arrow')) [[c.x1, c.y1], [c.x2, c.y2]] = P;
  else if (c.t === 'shape') c.pts = P.map(([x, y]) => [x, y]);
  else c.pts = P.map(([x, y], i) => [x, y, it.pts[i]?.[2] ?? 0.5]);
  return c;
}
function xform(src, fn, k, da = 0, kx = k, ky = k) {
  const it = structuredClone(src);
  if (it.t === 'stroke') { const ex = isLineStroke(it); it.pts = it.pts.map(([x, y, pr]) => { const [a, b] = fn(x, y); return ex ? [a, b, pr] : [+a.toFixed(2), +b.toFixed(2), pr]; }); }
  else if (it.t === 'shape') {
    // Rechteck/Ellipse lassen sich nur als Vieleck drehen
    if (da && (it.kind === 'rect' || it.kind === 'ellipse')) { it.pts = it.kind === 'rect' ? roundVerts(it) : shapeOutline(it).slice(0, -1); it.kind = 'poly'; }
    // gleichmäßig skaliert: Radien wachsen mit
    if (kx === ky && k !== 1) {
      if (it.corner) it.corner = { ...it.corner, r: +(it.corner.r * k).toFixed(2) };
      if (Array.isArray(it.corners)) it.corners = it.corners.map(c => c ? { ...c, r: +(c.r * k).toFixed(2) } : null);
    }
    if (it.kind === 'poly' || it.kind === 'path') it.pts = it.pts.map(([x, y]) => fn(x, y));
    else { [it.x1, it.y1] = fn(it.x1, it.y1); [it.x2, it.y2] = fn(it.x2, it.y2); if (it.kind === 'dim' && it.off) it.off *= Math.sqrt(kx * ky); if (it.ang && da) { it.t1 += da; it.t2 += da; } }
  } else if (it.t === 'sys') {
    // Knoten mitführen; gleichmäßig skaliert wachsen auch Lager und Strichstärken
    it.nodes = it.nodes.map(n => { const [a, b] = fn(n.x, n.y); return { ...n, x: +a.toFixed(2), y: +b.toFixed(2) }; });
    if (kx === ky && k !== 1) it.s = +(it.s * k).toFixed(2);
    if (da) it.nodes = it.nodes.map(n => n.sup && !['einsp', 'fuehr', 'gelenk'].includes(n.sup) ? { ...n, rot: +((((n.rot || 0) + da * 180 / Math.PI) % 360 + 360) % 360).toFixed(2) } : n);
  } else if (it.t === 'force') {
    [it.x1, it.y1] = fn(it.x1, it.y1).map(v => +v.toFixed(2));
    if (da && it.kind === 'F') it.ang = +((((it.ang ?? 90) + da * 180 / Math.PI) % 360 + 360) % 360).toFixed(2);
    if (kx === ky && k !== 1) { it.s = +(it.s * k).toFixed(2); if (it.L) it.L = +(it.L * k).toFixed(2); }
  } else if (it.t === 'load') {
    [it.x1, it.y1] = fn(it.x1, it.y1).map(v => +v.toFixed(2)); [it.x2, it.y2] = fn(it.x2, it.y2).map(v => +v.toFixed(2));
    if (kx === ky && k !== 1) { it.s = +(it.s * k).toFixed(2); it.h1 = +(it.h1 * k).toFixed(2); it.h2 = +(it.h2 * k).toFixed(2); }
  } else {
    // Bild/Text: Mittelpunkt mitführen; Bilder drehen sich mit, Textfelder bleiben gerade
    const h0 = it.t === 'img' || it.t === 'table' || it.t === 'plot' ? it.h : (it.h || it.size * 1.35);
    const [cx, cy] = fn(it.x + it.w / 2, it.y + h0 / 2);
    let h1 = h0;
    it.w *= kx;
    if (it.t === 'img') { it.h *= ky; h1 = it.h; if (da) it.rot = ((it.rot || 0) + da) % (Math.PI * 2); }
    else if (it.t === 'table') { it.h *= ky; h1 = it.h; if (kx === ky) it.size *= k; }
    else if (it.t === 'plot') { it.h *= ky; h1 = it.h; }                                 // Plot bleibt gerade, wird neu gezeichnet   // Tabelle bleibt gerade, Schrift wächst nur gleichmäßig
    else if (kx === ky) { it.size *= k; if (it.h) it.h *= k; h1 = h0 * k; }   // Text: nur gleichmäßig wächst die Schrift
    else if (it.t === 'text') delete it.auto;                                // Breite von Hand gezogen: danach nicht mehr automatisch
    it.x = cx - it.w / 2; it.y = cy - h1 / 2;
  }
  return it;
}

/* ---------------- Formerkennung (Stift am Ende kurz halten) ---------------- */
function rdp(P, eps) {
  if (P.length < 3) return P;
  const [ax, ay] = P[0], [bx, by] = P[P.length - 1];
  let md = 0, mi = 0;
  for (let i = 1; i < P.length - 1; i++) { const d = segDist(P[i][0], P[i][1], ax, ay, bx, by); if (d > md) { md = d; mi = i; } }
  if (md <= eps) return [P[0], P[P.length - 1]];
  return [...rdp(P.slice(0, mi + 1), eps).slice(0, -1), ...rdp(P.slice(mi), eps)];
}
/* Gerade auf 0°/45°/90° einrasten, wenn sie fast so liegt */
function snapLine(x1, y1, x2, y2) {
  if (!snapOK('angle')) return [x2, y2];
  const a = Math.atan2(y2 - y1, x2 - x1), L = Math.hypot(x2 - x1, y2 - y1), s = Math.PI / 4;
  const r = Math.round(a / s) * s;
  return Math.abs(a - r) < 0.09 ? [x1 + L * Math.cos(r), y1 + L * Math.sin(r)] : [x2, y2];
}
/* Kreisbogen: Kreis durch die Punkte legen (kleinste Quadrate), Bogen nur, wenn die Punkte gleichmäßig
   in eine Richtung um den Mittelpunkt laufen und nah am Kreis liegen */
function fitArc(P, size) {
  const n = P.length; if (n < 5) return null;
  let mx = 0, my = 0; for (const [x, y] of P) { mx += x; my += y; } mx /= n; my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of P) {
    const u = x - mx, v = y - my;
    suu += u * u; svv += v * v; suv += u * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv; if (Math.abs(det) < 1e-9) return null;
  const b1 = (suuu + suvv) / 2, b2 = (svvv + svuu) / 2;
  const uc = (b1 * svv - b2 * suv) / det, vc = (b2 * suu - b1 * suv) / det;
  const cx = mx + uc, cy = my + vc, r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  if (!(r > 5) || r > size * 8) return null;                        // fast gerade: das ist eine Linie
  let err = 0; for (const [x, y] of P) err += Math.abs(Math.hypot(x - cx, y - cy) - r);
  if (err / n / Math.max(size, 1) > 0.035) return null;
  // Winkel aufsummieren: muss stetig in eine Richtung laufen
  let a = Math.atan2(P[0][1] - cy, P[0][0] - cx), sweep = 0, back = 0;
  for (let i = 1; i < n; i++) {
    const b = Math.atan2(P[i][1] - cy, P[i][0] - cx); let d = b - a;
    if (d > Math.PI) d -= 2 * Math.PI; else if (d < -Math.PI) d += 2 * Math.PI;
    sweep += d; a = b; back += d;
  }
  let neg = 0, tot = 0; a = Math.atan2(P[0][1] - cy, P[0][0] - cx);
  for (let i = 1; i < n; i++) {
    const b = Math.atan2(P[i][1] - cy, P[i][0] - cx); let d = b - a;
    if (d > Math.PI) d -= 2 * Math.PI; else if (d < -Math.PI) d += 2 * Math.PI;
    tot += Math.abs(d); if (Math.sign(d) !== Math.sign(sweep)) neg += Math.abs(d); a = b;
  }
  if (Math.abs(sweep) < 0.35 || Math.abs(sweep) > Math.PI * 1.9 || neg > tot * 0.12) return null;
  const a0 = Math.atan2(P[0][1] - cy, P[0][0] - cx);
  return { kind: 'arc', cx, cy, r, a0, a1: a0 + sweep };
}
// Bogen als glatter Linienzug (wie andere umgewandelte Formen: Radierer, Lasso, PDF funktionieren wie gewohnt)
function arcStroke(arc, color, size) {
  const n = clamp(Math.ceil(arc.r * Math.abs(arc.a1 - arc.a0) / 3), 12, 160), pts = [];
  for (let i = 0; i <= n; i++) { const t = arc.a0 + (arc.a1 - arc.a0) * i / n; pts.push([+(arc.cx + arc.r * Math.cos(t)).toFixed(2), +(arc.cy + arc.r * Math.sin(t)).toFixed(2), 0.5]); }
  return { t: 'stroke', id: uid(), tool: 'pen', style: 'shape', color, size, pts };
}
function recognizeShape(pts) {
  const P = pts.map(p => [p[0], p[1]]), n = P.length;
  if (n < 4) return null;
  let len = 0; for (let i = 1; i < n; i++) len += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
  const xs = P.map(p => p[0]), ys = P.map(p => p[1]);
  const bx = Math.min(...xs), by = Math.min(...ys), bw = Math.max(...xs) - bx, bh = Math.max(...ys) - by, size = Math.max(bw, bh);
  if (size < 10) return null;
  const chord = Math.hypot(P[n - 1][0] - P[0][0], P[n - 1][1] - P[0][1]);
  if (chord / len > 0.9) {
    // flacher Bogen? (Wölbung deutlich größer als normales Zittern)
    let bulge = 0; for (const [x, y] of P) bulge = Math.max(bulge, segDist(x, y, P[0][0], P[0][1], P[n - 1][0], P[n - 1][1]));
    if (bulge > Math.max(6, chord * 0.06)) { const arc = fitArc(P, size); if (arc) return arc; }
    const [x2, y2] = snapLine(P[0][0], P[0][1], P[n - 1][0], P[n - 1][1]);
    return { kind: 'line', x1: P[0][0], y1: P[0][1], x2, y2 };
  }
  if (chord > Math.max(0.3 * size, 14)) return fitArc(P, size);   // offene Kurve: höchstens ein Kreisbogen
  // Ecken suchen: vereinfachen, dann fast gerade Knicke und zu nahe Punkte entfernen
  let C = rdp([...P, P[0]], size * 0.07).slice(0, -1);
  for (let changed = true; changed && C.length > 2;) {
    changed = false;
    for (let i = 0; i < C.length; i++) {
      const a = C[(i - 1 + C.length) % C.length], b = C[i], c = C[(i + 1) % C.length];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const l1 = Math.hypot(...v1), l2 = Math.hypot(...v2);
      const ang = Math.acos(clamp((v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2 || 1), -1, 1));
      if (ang > 2.6 || l1 < size * 0.12) { C.splice(i, 1); changed = true; break; }
    }
  }
  const polyErr = poly => {
    let s = 0; const o = [...poly, poly[0]];
    for (const [x, y] of P) { let d = Infinity; for (let i = 1; i < o.length; i++) d = Math.min(d, segDist(x, y, o[i - 1][0], o[i - 1][1], o[i][0], o[i][1])); s += d; }
    return s / n / size;
  };
  const cx = bx + bw / 2, cy = by + bh / 2, rx = Math.max(bw / 2, 1), ry = Math.max(bh / 2, 1);
  let eErr = 0; for (const [x, y] of P) eErr += Math.abs(Math.hypot((x - cx) / rx, (y - cy) / ry) - 1);
  eErr = eErr / n * ((rx + ry) / 2) / size;
  const cands = [{ err: eErr, kind: 'ellipse' }];
  if (C.length === 3 || C.length === 4) cands.push({ err: polyErr(C), kind: 'poly' });
  const best = cands.sort((a, b) => a.err - b.err)[0];
  if (best.err > 0.07) return null;
  if (best.kind === 'ellipse') {
    if (snapOK('eq') && Math.abs(bw - bh) < 0.15 * size) { const d = (bw + bh) / 2; return { kind: 'ellipse', x1: cx - d / 2, y1: cy - d / 2, x2: cx + d / 2, y2: cy + d / 2 }; }
    return { kind: 'ellipse', x1: bx, y1: by, x2: bx + bw, y2: by + bh };
  }
  if (C.length === 4) {
    // fast achsenparalleles Viereck → sauberes Rechteck
    const axis = C.every((p, i) => { const q = C[(i + 1) % 4], a = Math.abs(Math.atan2(q[1] - p[1], q[0] - p[0])) % (Math.PI / 2); return a < 0.26 || a > Math.PI / 2 - 0.26; });
    if (axis) {
      const qx = C.map(p => p[0]).sort((a, b) => a - b), qy = C.map(p => p[1]).sort((a, b) => a - b);
      const r = { kind: 'rect', x1: (qx[0] + qx[1]) / 2, y1: (qy[0] + qy[1]) / 2, x2: (qx[2] + qx[3]) / 2, y2: (qy[2] + qy[3]) / 2 }, w = r.x2 - r.x1, h = r.y2 - r.y1;
      if (snapOK('eq') && Math.abs(w - h) < 0.12 * Math.max(w, h)) { const d = (w + h) / 2, cx = (r.x1 + r.x2) / 2, cy = (r.y1 + r.y2) / 2; return { kind: 'rect', x1: cx - d / 2, y1: cy - d / 2, x2: cx + d / 2, y2: cy + d / 2 }; }
      return r;
    }
  }
  return { kind: 'poly', pts: C.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]) };
}

/* ---------------- Seiten im Editor ---------------- */
const wrap = $('#pagesWrap'), pagesHost = $('#pages');
const dpr = () => window.devicePixelRatio || 1;
function baseScale() {
  // Endlos-Papier zählt nur mit A4-quer-Breite: sonst würde alles winzig, sobald es breit wird
  const maxW = Math.max(...S.note.pages.map(p => p.endless ? Math.min(p.w, A4[1]) : p.w));
  return clamp((wrap.clientWidth - 32) / maxW, 0.2, 1.6);
}
const scale = () => baseScale() * S.zoom;
const ratio = p => Math.min(scale() * dpr(), Math.sqrt(6e6 / (p.w * p.h)));
function sizeCanvas(c, p, r) {
  const W = Math.round(p.w * r), H = Math.round(p.h * r);
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; return true; }
  return false;
}

const io = new IntersectionObserver(entries => {
  for (const en of entries) {
    const pe = elToPe.get(en.target); if (!pe) continue;
    pe.visible = en.isIntersecting;
    if (!pe.visible) freePage(pe);
  }
  scheduleRender();
}, { root: wrap, rootMargin: '700px 0px' });

function addPageEl(p, beforeEl = null) {
  const el = document.createElement('div');
  el.className = 'page'; el.dataset.id = p.id;
  el.innerHTML = '<canvas class="bg"></canvas><canvas class="ink"></canvas><canvas class="detail dbg"></canvas><canvas class="detail dink"></canvas><div class="text"></div><canvas class="live"></canvas><span class="pno"></span>';
  const pe = { el, bg: el.children[0], ink: el.children[1], dbg: el.children[2], dink: el.children[3], text: el.children[4], live: el.children[5], sc: null, visible: false, task: null, det: null };
  // Bei knappem Grafikspeicher verwirft Chrome Zeichenflächen (sie werden schwarz/leer): danach neu zeichnen
  for (const c of [pe.bg, pe.ink, pe.dbg, pe.dink, pe.live]) {
    c.addEventListener('contextlost', () => { pe.sc = null; });
    c.addEventListener('contextrestored', () => { pe.sc = null; scheduleRender(); });
  }
  pageEls.set(p.id, pe); elToPe.set(el, pe);
  pagesHost.insertBefore(el, beforeEl); io.observe(el);
  return pe;
}
function buildPages() {
  pageEls.forEach(pe => io.unobserve(pe.el)); pageEls.clear(); pagesHost.innerHTML = '';
  for (const p of S.note.pages) addPageEl(p);
  layout();
}
function freePage(pe) {
  if (pe.task) { pe.task.cancel(); pe.task = null; }
  for (const c of [pe.bg, pe.ink, pe.live]) { c.width = 0; c.height = 0; }
  hideDetail(pe);
  pe.sc = null;
}

/* ---------------- Detail-Ausschnitt beim Zoomen ----------------
   Die ganze Seite wird höchstens in ~6 Mio. Pixeln gezeichnet (Grafikspeicher). Ab etwa 100 % Zoom auf dem
   Tablet reicht das nicht mehr für volle Schärfe. Dann wird zusätzlich nur der sichtbare Ausschnitt (plus Rand)
   in Bildschirmauflösung gezeichnet und über die Seite gelegt: PDF/Papier in dbg, Schrift in dink. */
function hideDetail(pe) {
  if (pe.dtask) { pe.dtask.cancel(); pe.dtask = null; }
  for (const c of [pe.dbg, pe.dink]) { c.width = 0; c.height = 0; c.style.display = 'none'; }
  pe.det = null;
}
const needsDetail = p => scale() * dpr() > ratio(p) * 1.1;
async function renderDetail(pe, p) {
  if (!pe.visible || !needsDetail(p)) return hideDetail(pe);
  const sc = scale(), d = dpr();
  const pr = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  // sichtbarer Teil der Seite in CSS-Pixeln, mit etwas Rand zum Scrollen
  const mx = wr.width * 0.25, my = wr.height * 0.25;
  const vx0 = Math.max(0, wr.left - pr.left - mx), vy0 = Math.max(0, wr.top - pr.top - my);
  const vx1 = Math.min(pr.width, wr.right - pr.left + mx), vy1 = Math.min(pr.height, wr.bottom - pr.top + my);
  if (vx1 <= vx0 || vy1 <= vy0) return hideDetail(pe);
  const W = Math.round((vx1 - vx0) * d), H = Math.round((vy1 - vy0) * d);
  if (W * H > 12e6) return hideDetail(pe);
  const r = sc * d, x0 = vx0 / sc, y0 = vy0 / sc;
  if (pe.dtask) { pe.dtask.cancel(); pe.dtask = null; }
  const det = { x0, y0, r, sc };
  // Hintergrund erst in einen Zwischenpuffer, damit beim Neuzeichnen nichts aufblitzt
  const off = document.createElement('canvas'); off.width = W; off.height = H;
  const octx = off.getContext('2d');
  if (p.pdf != null && S.pdf) {
    octx.fillStyle = '#fff'; octx.fillRect(0, 0, W, H);
    const page = await S.pdf.getPage(p.pdf + 1);
    const task = page.render({ canvasContext: octx, viewport: page.getViewport({ scale: r, offsetX: -x0 * r, offsetY: -y0 * r }) });
    pe.dtask = task;
    try { await task.promise; } catch { return; }
    if (pe.dtask !== task) return;
    pe.dtask = null;
    if (p.noteW) { octx.setTransform(r, 0, 0, r, -x0 * r, -y0 * r); drawNoteArea(octx, p); }
  } else {
    octx.setTransform(r, 0, 0, r, -x0 * r, -y0 * r); drawPaper(octx, p);
  }
  if (!pe.visible || scale() !== sc) return;                 // inzwischen gezoomt: der nächste Durchgang zeichnet neu
  for (const c of [pe.dbg, pe.dink]) {
    c.width = W; c.height = H;
    Object.assign(c.style, { display: 'block', left: vx0 + 'px', top: vy0 + 'px', width: (vx1 - vx0) + 'px', height: (vy1 - vy0) + 'px', right: 'auto', bottom: 'auto' });
  }
  pe.dbg.getContext('2d').drawImage(off, 0, 0);
  pe.det = det;
  renderDetailInk(pe, p);
}
function detailCtx(pe) {
  const { x0, y0, r } = pe.det, ctx = pe.dink.getContext('2d');
  ctx.setTransform(r, 0, 0, r, -x0 * r, -y0 * r);
  return ctx;
}
/* Notizfläche rechts neben einer PDF-Seite (p.pw = Breite der PDF-Seite, p.noteW = zusätzliche Breite) */
function drawNoteArea(ctx, p) {
  if (!p.noteW) return;
  ctx.save();
  ctx.beginPath(); ctx.rect(p.pw, 0, p.noteW, p.h); ctx.clip();
  drawPaper(ctx, { ...p, bg: p.noteBg || 'grid', pdf: null });
  ctx.restore();
  ctx.save(); ctx.strokeStyle = '#9aa6a1'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(p.pw, 0); ctx.lineTo(p.pw, p.h); ctx.stroke(); ctx.restore();
}
function renderDetailInk(pe, p) {
  if (!pe.det) return;
  const ctx = pe.dink.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, pe.dink.width, pe.dink.height);
  drawItems(detailCtx(pe), p.items, () => renderDetailInk(pe, p));
}
let detailT = 0;
function scheduleDetail() {
  clearTimeout(detailT);
  detailT = setTimeout(() => {
    if (!S.note || act) return;
    for (const p of S.note.pages) { const pe = pageEls.get(p.id); if (pe && pe.visible) renderDetail(pe, p); }
  }, 160);
}
wrap.addEventListener('scroll', () => { if (S.note && S.note.pages.some(needsDetail)) scheduleDetail(); }, { passive: true });

function layout() {
  const sc = scale();
  S.note.pages.forEach((p, i) => {
    const pe = pageEls.get(p.id);
    if (pe.det && pe.det.sc !== sc) hideDetail(pe);          // Zoom geändert: alter Ausschnitt passt nicht mehr
    pe.el.style.width = p.w * sc + 'px'; pe.el.style.height = p.h * sc + 'px';
    pe.el.lastChild.textContent = `${i + 1} / ${S.note.pages.length}`;
    pe.el.classList.toggle('marked', !!p.mark);
    renderText(pe, p);
  });
  renderSel(); renderCompass(); scheduleRender();
  if (flowKnobs && !S.sel) { const fp = pageById(flowKnobs.pid); if (fp) showFlowKnobs(fp, flowKnobs.fg); }   // Griffe an neue Zoomstufe anpassen
}
let renderT;
function scheduleRender() { clearTimeout(renderT); renderT = setTimeout(renderVisible, 90); }
function renderVisible() {
  if (!S.note) return;
  const sc = scale();
  for (const p of S.note.pages) {
    const pe = pageEls.get(p.id);
    if (pe && pe.visible && pe.sc !== sc) { pe.sc = sc; renderBg(pe, p); renderInk(pe, p); }
  }
  scheduleDetail();
}
async function renderBg(pe, p) {
  const r = ratio(p);
  if (pe.task) { pe.task.cancel(); pe.task = null; }
  if (p.pdf == null || !S.pdf) {
    sizeCanvas(pe.bg, p, r);
    const ctx = pe.bg.getContext('2d'); ctx.setTransform(r, 0, 0, r, 0, 0); drawPaper(ctx, p);
    return;
  }
  const page = await S.pdf.getPage(p.pdf + 1);
  const vp = page.getViewport({ scale: r });
  const off = document.createElement('canvas');
  off.width = Math.round(p.w * r); off.height = Math.round(p.h * r);
  const octx = off.getContext('2d'); octx.fillStyle = '#fff'; octx.fillRect(0, 0, off.width, off.height);
  const task = page.render({ canvasContext: octx, viewport: vp });
  pe.task = task;
  try { await task.promise; } catch { return; }
  if (pe.task !== task) return;
  pe.task = null;
  if (!pe.visible) return;
  if (p.noteW) { octx.setTransform(r, 0, 0, r, 0, 0); drawNoteArea(octx, p); }
  sizeCanvas(pe.bg, p, r);
  pe.bg.getContext('2d').drawImage(off, 0, 0);
}
function renderInk(pe, p) {
  if (!pe.visible) return;
  if (pe.inkRaf) { cancelAnimationFrame(pe.inkRaf); pe.inkRaf = 0; }
  const r = ratio(p);
  sizeCanvas(pe.ink, p, r);
  const ctx = pe.ink.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, pe.ink.width, pe.ink.height);
  ctx.setTransform(r, 0, 0, r, 0, 0);
  drawItems(ctx, p.items, () => renderInk(pe, p));
  renderDetailInk(pe, p);
}
/* Höchstens einmal pro Bildschirmbild neu zeichnen (Radieren, Verschieben, Drehen) */
/* Nur einen Bereich neu zeichnen (Radieren, Verschieben): geänderte Rechtecke sammeln und einmal pro
   Bildschirmbild nur dort löschen und die Elemente zeichnen, die hineinragen. Viel schneller als die ganze Seite. */
function renderRegionSoon(pe, p, box) {
  if (!pe.visible || !box) return;
  pe.dirty = pe.dirty ? unionBox([pe.dirty, box]) : box;
  if (pe.regRaf || pe.inkRaf) return;                    // ein ganzes Neuzeichnen ist ohnehin geplant
  pe.regRaf = requestAnimationFrame(() => {
    pe.regRaf = 0;
    const b = pe.dirty; pe.dirty = null;
    if (b) renderRegion(pe, p, b);
  });
}
function renderRegion(pe, p, b) {
  const r = ratio(p);
  if (pe.ink.width !== Math.round(p.w * r) || pe.ink.height !== Math.round(p.h * r)) return renderInk(pe, p);
  const items = p.items.filter(it => overlaps(bbox(it), b));
  const paint = (ctx, scale, ox = 0, oy = 0) => {
    // auf ganze Pixel runden: halb gelöschte Randpixel würden sonst als feine Nahtlinie sichtbar
    const m = 2 / scale, x = Math.floor((b.x - m - ox) * scale) / scale + ox, y = Math.floor((b.y - m - oy) * scale) / scale + oy;
    const w = Math.ceil((b.x + b.w + m - ox) * scale) / scale + ox - x, h = Math.ceil((b.y + b.h + m - oy) * scale) / scale + oy - y;
    ctx.save();
    ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.clearRect(x, y, w, h);
    drawItems(ctx, items, () => renderInk(pe, p));
    ctx.restore();
  };
  const ctx = pe.ink.getContext('2d'); ctx.setTransform(r, 0, 0, r, 0, 0);
  paint(ctx, r);
  if (pe.det) paint(detailCtx(pe), pe.det.r, pe.det.x0, pe.det.y0);
}
/* Neue Elemente liegen ganz oben: nur sie dazuzeichnen statt die ganze Seite neu */
function drawAdded(pe, p, items) {
  if (!pe.visible) return;
  const r = ratio(p);
  if (pe.inkRaf || pe.ink.width !== Math.round(p.w * r) || pe.ink.height !== Math.round(p.h * r)) return renderInk(pe, p);
  const ctx = pe.ink.getContext('2d'); ctx.setTransform(r, 0, 0, r, 0, 0);
  drawItems(ctx, items, () => renderInk(pe, p));
  if (pe.det) drawItems(detailCtx(pe), items, () => renderDetailInk(pe, p));
}
function renderText(pe, p) {
  const sc = scale();
  const have = new Map([...pe.text.children].map(n => [n.dataset.id, n]));
  // Nur geänderte Textfelder anfassen und erst alle schreiben, dann alle messen:
  // sonst erzwingt jedes Feld eine eigene Layout-Berechnung (beim Verschieben ruckelte das spürbar).
  const measure = [];
  for (const it of p.items) {
    if (it.t !== 'text') continue;
    let n = have.get(it.id);
    if (n) have.delete(it.id);
    else { n = document.createElement('div'); n.className = 'tx'; n.dataset.id = it.id; pe.text.appendChild(n); }
    const ed = !!(S.editing && S.editing.it.id === it.id);
    const key = [sc, it.x, it.y, it.w, it.size, it.bold, it.font, it.color, ed, ed ? '' : it.text, it.auto].join('|');
    if (n._k === key && it.h) continue;
    n._k = key;
    // neues Textfeld beim Tippen: wächst mit dem Text bis zum Seitenrand (statt gleich sehr breit zu sein)
    const auto = ed && it.auto, maxW = Math.max(40, p.w - it.x - 6);
    Object.assign(n.style, {
      left: it.x * sc + 'px', top: it.y * sc + 'px',
      width: auto ? 'max-content' : it.w * sc + 'px', minWidth: auto ? Math.min(30, maxW) * sc + 'px' : '', maxWidth: auto ? maxW * sc + 'px' : '',
      // nur das Eingabefeld beim Tippen ist sichtbar; sonst zeichnet der Canvas den Text in der richtigen Ebene
      fontSize: it.size * sc + 'px', color: ed ? it.color : 'transparent', fontWeight: it.bold ? '700' : '400', fontFamily: fontOf(it)
    });
    if (!ed) n.textContent = it.text;
    measure.push([it, n]);
  }
  for (const [it, n] of measure) it.h = n.offsetHeight / sc || it.size * 1.35;
  have.forEach(n => n.remove());
}
function refreshPage(p) {
  const pe = pageEls.get(p.id); if (!pe) return;
  renderInk(pe, p); renderText(pe, p);
}
function currentPage() {
  const r = wrap.getBoundingClientRect(), cy = r.top + r.height / 2;
  let best = S.note.pages[0], bd = Infinity;
  for (const p of S.note.pages) {
    const b = pageEls.get(p.id).el.getBoundingClientRect();
    const d = cy < b.top ? b.top - cy : cy > b.bottom ? cy - b.bottom : 0;
    if (d < bd) { bd = d; best = p; }
  }
  return best;
}
/* Zoomen um einen Bildschirmpunkt. Gemerkt wird, welcher Punkt der Seite dort liegt (anchor); nach dem
   neuen Layout wird so gescrollt, dass genau dieser Seitenpunkt wieder unter (cx, cy) liegt. Das stimmt
   auch, wenn die Seite zentriert ist oder schmaler als der Bildschirm (die alte Rechnung ging von einer
   links beginnenden Fläche aus, dadurch rutschte das Bild beim Zoomen nach rechts). */
function zoomAnchor(cx, cy) {
  const p = pageAt(cx, cy) || currentPage();
  const [x, y] = toPage(p, cx, cy);
  return { p, x, y };
}
function setZoom(z, cx, cy, anchor = null) {
  const a = anchor || zoomAnchor(cx, cy);
  S.zoom = clamp(z, S.note.pages.some(p => p.endless) ? 0.1 : 0.5, 5);   // Endlos-Papier: weit herauszoomen für den Überblick
  layout();
  const r = pageEls.get(a.p.id).el.getBoundingClientRect(), k = r.width / a.p.w;
  wrap.scrollLeft += r.left + a.x * k - cx;
  wrap.scrollTop += r.top + a.y * k - cy;
}

/* ---------------- Verlauf & Speichern ---------------- */
/* Verlauf: gespeichert werden flache Kopien der Elementliste (keine Textkopien aller Striche).
   Dafür werden Elemente nie an Ort und Stelle verändert, sondern bei Änderungen ersetzt. */
const snap = p => p.items.slice();
function commit(p, before) {
  if (typeof before === 'string') before = JSON.parse(before);
  sysLinkFix(p, before);
  if (before.length === p.items.length && before.every((x, i) => x === p.items[i])) return;
  const after = snap(p);
  S.undo.push({ pid: p.id, before, after });
  if (S.undo.length > 60) S.undo.shift();
  S.redo.length = 0;
  updUndo(); markDirty(); queueThumb(p.id);
  growPage(p);
}
/* ---- Endlos-Papier: wächst, sobald Inhalt nahe an einen Rand kommt (in jede Richtung) ----
   Wächst es nach links/oben, rückt der ganze Inhalt (auch im Verlauf) nach rechts/unten; die Ansicht bleibt stehen. */
const GROW_M = 150, GROW_BY = 400, GROW_MAX = 20000;
function contentBox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of p.items) { const b = bbox(it); x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function shiftPage(p, dx, dy) {
  const done = new Map();
  const mv = it => { let n = done.get(it); if (!n) { n = xform(it, (x, y) => [x + dx, y + dy], 1); done.set(it, n); } return n; };
  p.items = p.items.map(mv);
  for (const h of [...S.undo, ...S.redo]) {
    for (const e of h.multi || [h]) if (e.pid === p.id && Array.isArray(e.before)) { e.before = e.before.map(mv); e.after = e.after.map(mv); }
  }
}
function growPage(p) {
  if (!p.endless) return false;
  const b = contentBox(p); if (!b) return false;
  const need = v => v > 0 ? Math.ceil(v / GROW_BY) * GROW_BY : 0;
  let dl = need(GROW_M - b.x), dt = need(GROW_M - b.y), dr = need(b.x + b.w - (p.w - GROW_M)), db = need(b.y + b.h - (p.h - GROW_M));
  dr = Math.min(dr, Math.max(0, GROW_MAX - p.w - dl)); dl = Math.min(dl, Math.max(0, GROW_MAX - p.w));
  db = Math.min(db, Math.max(0, GROW_MAX - p.h - dt)); dt = Math.min(dt, Math.max(0, GROW_MAX - p.h));
  if (!(dl || dt || dr || db)) return false;
  if (dl || dt) shiftPage(p, dl, dt);
  p.w += dl + dr; p.h += dt + db;
  const pe = pageEls.get(p.id), sc = scale();
  if (pe) { hideDetail(pe); pe.sc = null; }
  layout();
  wrap.scrollLeft += dl * sc; wrap.scrollTop += dt * sc;
  refreshPage(p); scheduleRender(); markDirty();
  return true;
}
/* Ein Verlaufsschritt über mehrere Seiten (z. B. Auswahl auf eine andere Seite gezogen) */
function commitMulti(befores) {
  const multi = [];
  for (const [pid, before] of befores) {
    const p = pageById(pid); if (!p) continue;
    if (before.length === p.items.length && before.every((x, i) => x === p.items[i])) continue;
    multi.push({ pid, before, after: snap(p) });
  }
  if (!multi.length) return;
  S.undo.push(multi.length === 1 ? multi[0] : { multi });
  if (S.undo.length > 60) S.undo.shift();
  S.redo.length = 0;
  updUndo(); markDirty(); multi.forEach(m => queueThumb(m.pid));
  multi.forEach(m => { const p = pageById(m.pid); if (p) growPage(p); });
}
function applyHist(from, to, key) {
  commitText();
  const h = from.pop(); if (!h) return;
  if (h.multi) {
    setSel(null);
    for (const m of h.multi) { const p = pageById(m.pid); if (p) { p.items = m[key].slice(); refreshPage(p); queueThumb(p.id); } }
    markDirty(); to.push(h); updUndo(); return;
  }
  if (h.pages) {
    // Seiten-Änderung (einfügen, löschen, verschieben …): ganze Seitenliste zurücksetzen
    const st = wrap.scrollTop;
    S.note.pages = JSON.parse(h[key]); setSel(null);
    buildPages(); buildPanel(); wrap.scrollTop = st; markDirty();
    to.push(h); updUndo(); return;
  }
  const p = pageById(h.pid);
  if (p) { p.items = h[key].slice(); setSel(null); refreshPage(p); markDirty(); queueThumb(p.id); }
  to.push(h); updUndo();
}
const undo = () => applyHist(S.undo, S.redo, 'before');
const redo = () => applyHist(S.redo, S.undo, 'after');
function updUndo() { $('#btnUndo').disabled = !S.undo.length; $('#btnRedo').disabled = !S.redo.length; }

function markDirty() {
  S.fileDirty = true; S.note.unsaved = true; updState();
  clearTimeout(S.saveT); S.saveT = setTimeout(saveLocal, 1500);
}
async function saveLocal() {
  clearTimeout(S.saveT);
  if (!S.note) return;
  // nicht mitten im Strich speichern: kurz warten, bis der Stift abgehoben ist
  if (act && !document.hidden) { S.saveT = setTimeout(saveLocal, 800); return; }
  S.note.updated = Date.now();
  try { await dbPut('notes', S.note); } catch (e) { toast('Lokales Speichern fehlgeschlagen: ' + e.message); }
}
function updState() {
  const el = $('#saveState');
  if (!S.note) return;
  if (S.handle) {
    el.textContent = S.fileDirty ? 'Änderungen noch nicht in der Datei' : 'Gespeichert in ' + S.handle.name;
    el.classList.toggle('dirty', S.fileDirty);
  } else {
    el.textContent = S.note.fileName ? 'Nur auf diesem Gerät · Original: ' + S.note.fileName : 'Nur auf diesem Gerät';
    el.classList.remove('dirty');
  }
  $('#btnSave').textContent = S.handle ? 'Speichern' : 'Als PDF speichern';
}

const pdfName = () => (S.note.title || 'Notiz').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, '-') + '.pdf';

/* ---------------- PDF-Export: Striche als echte Linien ----------------
   PdfCtx versteht den Teil der Canvas-Befehle, den drawPaper/drawStroke/drawShape benutzen, und schreibt
   daraus PDF-Zeichenbefehle. So bleibt Schrift in der gespeicherten PDF bei jedem Zoom scharf.
   Nur Bleistift-Körnung und Text werden weiterhin als Bild eingebettet. */
function parseColor(c) {
  if (typeof c !== 'string') return null;
  let m;
  if ((m = /^#([0-9a-f]{3})$/i.exec(c))) return [...m[1]].map(h => parseInt(h + h, 16) / 255).concat(1);
  if ((m = /^#([0-9a-f]{6})$/i.exec(c))) { const n = parseInt(m[1], 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, 1]; }
  if ((m = /^rgba?\(([^)]+)\)$/i.exec(c))) { const v = m[1].split(',').map(Number); return [v[0] / 255, v[1] / 255, v[2] / 255, v[3] ?? 1]; }
  return null;
}
class PdfCtx {
  constructor(doc, page) {
    this.doc = doc; this.page = page; this.ops = []; this.path = []; this.stack = []; this.gs = new Map(); this.cur = {};
    Object.assign(this, { fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', globalAlpha: 1, font: '', textBaseline: 'alphabetic', dash: [] });
  }
  save() { const { fillStyle, strokeStyle, lineWidth, lineCap, lineJoin, globalAlpha, font, textBaseline, dash } = this; this.stack.push({ fillStyle, strokeStyle, lineWidth, lineCap, lineJoin, globalAlpha, font, textBaseline, dash }); }
  restore() { Object.assign(this, this.stack.pop()); }
  setLineDash(d) { this.dash = d; }
  beginPath() { this.path = []; }
  moveTo(x, y) { this.path.push(PDFLib.moveTo(x, y)); this.px = x; this.py = y; }
  lineTo(x, y) { this.path.push(PDFLib.lineTo(x, y)); this.px = x; this.py = y; }
  closePath() { this.path.push(PDFLib.closePath()); }
  quadraticCurveTo(cx, cy, x, y) {
    const { px, py } = this;
    this.path.push(PDFLib.appendBezierCurve(px + 2 / 3 * (cx - px), py + 2 / 3 * (cy - py), x + 2 / 3 * (cx - x), y + 2 / 3 * (cy - y), x, y));
    this.px = x; this.py = y;
  }
  rect(x, y, w, h) { this.moveTo(x, y); this.lineTo(x + w, y); this.lineTo(x + w, y + h); this.lineTo(x, y + h); this.closePath(); }
  ellipse(cx, cy, rx, ry) {
    const k = 0.5522847498;
    this.moveTo(cx + rx, cy);
    this.path.push(PDFLib.appendBezierCurve(cx + rx, cy + ry * k, cx + rx * k, cy + ry, cx, cy + ry),
      PDFLib.appendBezierCurve(cx - rx * k, cy + ry, cx - rx, cy + ry * k, cx - rx, cy),
      PDFLib.appendBezierCurve(cx - rx, cy - ry * k, cx - rx * k, cy - ry, cx, cy - ry),
      PDFLib.appendBezierCurve(cx + rx * k, cy - ry, cx + rx, cy - ry * k, cx + rx, cy), PDFLib.closePath());
  }
  arc(cx, cy, r) { this.ellipse(cx, cy, r, r); }                // im Code kommen nur volle Kreise vor
  // Zustand nur schreiben, wenn er sich geändert hat (hält die Datei klein)
  set(key, val, op) { if (this.cur[key] !== val) { this.cur[key] = val; this.ops.push(op()); } }
  alpha(a, stroke) {
    a = Math.round(clamp(a, 0, 1) * 100) / 100;
    const id = (stroke ? 'S' : 'F') + a;
    if (!this.gs.has(id)) this.gs.set(id, this.page.node.newExtGState('GS', this.doc.context.obj(stroke ? { CA: a } : { ca: a })));
    this.set(stroke ? 'CA' : 'ca', a, () => PDFLib.setGraphicsState(this.gs.get(id)));
  }
  stroke() {
    const c = parseColor(this.strokeStyle); if (!c) throw new Error('Farbe nicht als Linie darstellbar');
    this.set('sc', c.slice(0, 3).join(), () => PDFLib.setStrokingRgbColor(c[0], c[1], c[2]));
    this.alpha(c[3] * this.globalAlpha, true);
    this.set('lw', this.lineWidth, () => PDFLib.setLineWidth(this.lineWidth));
    this.set('lc', this.lineCap, () => PDFLib.setLineCap({ butt: 0, round: 1, square: 2 }[this.lineCap] ?? 0));
    this.set('lj', this.lineJoin, () => PDFLib.setLineJoin({ miter: 0, round: 1, bevel: 2 }[this.lineJoin] ?? 0));
    this.set('d', this.dash.join(), () => PDFLib.setDashPattern(this.dash, 0));
    this.pushPath(); this.ops.push(PDFLib.stroke());
  }
  fill() {
    const c = parseColor(this.fillStyle); if (!c) throw new Error('Farbe nicht als Fläche darstellbar');
    this.set('fc', c.slice(0, 3).join(), () => PDFLib.setFillingRgbColor(c[0], c[1], c[2]));
    this.alpha(c[3] * this.globalAlpha, false);
    this.pushPath(); this.ops.push(PDFLib.fill());
  }
  pushPath() { for (const o of this.path) this.ops.push(o); }   // ohne „...“: große Pfade (Höhenlinien) sprengen sonst den Stapel
  fillRect(x, y, w, h) { const keep = this.path; this.path = []; this.rect(x, y, w, h); this.fill(); this.path = keep; }
  fillText(text, x, y) {
    const size = parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] || 11), c = parseColor(this.fillStyle) || [0, 0, 0, 1];
    this.set('fc', c.slice(0, 3).join(), () => PDFLib.setFillingRgbColor(c[0], c[1], c[2]));
    this.alpha(c[3] * this.globalAlpha, false);
    const dy = this.textBaseline === 'top' ? size * 0.8 : 0;
    // Die Seite ist für die Zeichenbefehle gespiegelt (y nach unten); Text dafür lokal zurückspiegeln
    this.ops.push(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(1, 0, 0, -1, x, y + dy), PDFLib.beginText(),
      PDFLib.setFontAndSize(this.fontKey, size), PDFLib.showText(this.fontObj.encodeText(text)), PDFLib.endText(), PDFLib.popGraphicsState());
  }
  drawXObject(ref, mats) {
    const key = this.page.node.newXObject('Img', ref);
    // Bilder (auch gerasterter Text) übernehmen im PDF die aktuelle Füll-Transparenz –
    // nach einer hellen Füllung oder Textmarker wären sie sonst fast unsichtbar. Darum vorher auf deckend stellen.
    this.alpha(1, false);
    this.ops.push(PDFLib.pushGraphicsState(), ...mats.map(m => PDFLib.concatTransformationMatrix(...m)), PDFLib.drawObject(key), PDFLib.popGraphicsState());
    this.cur = {};
  }
}
const needsRaster = it => it.t === 'text' || it.t === 'table' || (it.t === 'shape' && it.kind === 'dim') || (it.t === 'stroke' && it.tool === 'pen' && !!penStyle(it).grain);
function dataUrlBytes(url) { return b64decode(url.slice(url.indexOf(',') + 1)); }

/* ---- PDF: Text und Tabellen als echte Schrift (bleibt am PC beim Heranzoomen scharf) ----
   Zeilenumbrüche werden wie in der App berechnet; gezeichnet wird mit den PDF-Standardschriften
   (Standard → Helvetica, Serif → Times, Schreibmaschine → Courier). Schreibschrift und Zeichen,
   die diese Schriften nicht kennen, werden wie bisher als Bild gespeichert. */
const PDF_FONTS = { sans: ['Helvetica', 'HelveticaBold'], serif: ['TimesRoman', 'TimesRomanBold'], mono: ['Courier', 'CourierBold'] };
async function pdfFont(out, pg, fam, bold) {
  const names = PDF_FONTS[fam || 'sans']; if (!names) return null;
  const name = names[bold ? 1 : 0], fonts = (out._nbStd ||= new Map());
  if (!fonts.has(name)) fonts.set(name, await out.embedFont(PDFLib.StandardFonts[name]));
  const font = fonts.get(name), keys = (out._nbStdKeys ||= new Map()), k = name + '|' + pg.ref?.toString();
  if (!keys.has(k)) keys.set(k, pg.node.newFontDictionary('Ft', font.ref));
  return { font, key: keys.get(k) };
}
// Zeilen wie drawText/drawTable umbrechen (gemessen mit der App-Schrift, damit die Umbrüche gleich bleiben)
function wrapLines(text, size, bold, family, maxW) {
  const mc = (wrapLines.mc ||= document.createElement('canvas').getContext('2d'));
  mc.font = `${bold ? 700 : 400} ${size}px ${family}`;
  const out = [];
  for (const para of String(text).split(/\n/)) {
    let line = '';
    for (const w of para.split(/(\s+)/)) {
      const test = line + w;
      if (line.trim() && mc.measureText(test.trimEnd()).width > maxW) { out.push(line.trimEnd()); line = w.trimStart(); } else line = test;
    }
    out.push(line);
  }
  return out;
}
function pdfTextOps(v, f, size, color, lines) {
  const c = parseColor(color) || [0, 0, 0, 1];
  v.alpha(c[3] ?? 1, false);
  for (const { t, x, y } of lines) {
    if (!t) continue;
    v.ops.push(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(1, 0, 0, -1, x, y), PDFLib.setFillingRgbColor(c[0], c[1], c[2]),
      PDFLib.beginText(), PDFLib.setFontAndSize(f.key, size), PDFLib.showText(f.font.encodeText(t)), PDFLib.endText(), PDFLib.popGraphicsState());
  }
  v.cur = {};
}
const canEncode = (f, t) => { try { f.font.encodeText(t); return true; } catch { return false; } };
async function pdfTextItem(out, pg, v, it) {
  const f = await pdfFont(out, pg, it.font, it.bold); if (!f) return false;
  const lines = wrapLines(it.text, it.size, it.bold, fontOf(it), it.w);
  if (!lines.every(t => canEncode(f, t))) return false;
  const lh = it.size * 1.35; let y = it.y + (lh - it.size) / 2 + it.size * 0.86;
  pdfTextOps(v, f, it.size, it.color, lines.map(t => { const o = { t, x: it.x, y }; y += lh; return o; }));
  return true;
}
async function pdfTable(out, pg, v, it) {
  const fN = await pdfFont(out, pg, 'sans', false), fB = await pdfFont(out, pg, 'sans', true);
  const { x, y, w, h, rows, cols } = it, lw = it.lw || 1;
  const cw = it.cw || Array(cols).fill(1 / cols), rh = it.rh || Array(rows).fill(1 / rows);
  const xs = [x], ys = [y];
  cw.forEach(f => xs.push(xs[xs.length - 1] + f * w)); rh.forEach(f => ys.push(ys[ys.length - 1] + f * h));
  if (it.ftex && Object.keys(it.ftex).length) return false;            // Formeln in Zellen: als Bild (hoch aufgelöst)
  const cells = tableCells(it, xs, ys, (t, bold) => { const f = bold ? fB : fN; try { return f.font.widthOfTextAtSize(t, it.size); } catch { return 0; } });
  for (const c of cells) { c.f = c.bold ? fB : fN; if (!c.lines.every(l => canEncode(c.f, l.t))) return false; }
  // Rahmen und Kopfzeile als Vektor, dann die Schrift
  v.save();
  if (it.header && rows > 1) { v.fillStyle = fillFor(it.color, 1); v.fillRect(x, y, w, ys[1] - y); }
  for (const [k, F] of Object.entries(it.fmt || {})) {
    const [r, c] = k.split(',').map(Number); if (!F.bg || r >= rows || c >= cols) continue;
    v.fillStyle = F.bg; v.fillRect(xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r]);
  }
  v.strokeStyle = it.color; v.lineWidth = lw; v.lineCap = 'butt';
  v.beginPath();
  ys.forEach(yy => { v.moveTo(x, yy); v.lineTo(x + w, yy); });
  xs.forEach(xx => { v.moveTo(xx, y); v.lineTo(xx, y + h); });
  v.stroke(); v.restore();
  // wie in der App: Text, der nicht in die Zelle passt, wird an der Zelle abgeschnitten
  for (const c of cells) {
    v.ops.push(PDFLib.pushGraphicsState(), PDFLib.rectangle(...c.clip), PDFLib.clip(), PDFLib.endPath());
    pdfTextOps(v, c.f, it.size, c.color, c.lines);
    v.ops.push(PDFLib.popGraphicsState()); v.cur = {};
  }
  return true;
}
/* Ausschnitt mit den übergebenen Elementen als PNG rendern (für Bleistift und Text) */
async function rasterPatch(out, p, items, asText) {
  const b = unionBox(items.map(bbox)), m = 3;
  const x = Math.max(0, b.x - m), y = Math.max(0, b.y - m), w = Math.min(p.w, b.x + b.w + m) - x, h = Math.min(p.h, b.y + b.h + m) - y;
  if (w <= 0 || h <= 0) return null;
  const R = Math.min(3, Math.sqrt(12e6 / (w * h)));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * R)); c.height = Math.max(1, Math.round(h * R));
  const ctx = c.getContext('2d'); ctx.setTransform(R, 0, 0, R, -x * R, -y * R);
  if (asText) items.forEach(it => drawText(ctx, it)); else drawItems(ctx, items);
  const png = await new Promise(res => c.toBlob(bl => bl.arrayBuffer().then(res), 'image/png'));
  return { img: await out.embedPng(png), x, y, w, h };
}

async function exportOverlay(out, pg, p, withPaper) {
  const cb = pg.getCropBox(), W = cb.width, H = cb.height;
  const rot = ((pg.getRotation().angle % 360) + 360) % 360;
  // Anzeige-Koordinaten (Ursprung oben links, y nach unten) → PDF-Koordinaten der evtl. gedrehten Seite
  const base = rot === 90 ? [0, 1, 1, 0, cb.x, cb.y] : rot === 180 ? [-1, 0, 0, 1, cb.x + W, cb.y]
    : rot === 270 ? [0, -1, -1, 0, cb.x + W, cb.y + H] : [1, 0, 0, -1, cb.x, cb.y + H];
  try {
    const v = new PdfCtx(out, pg);
    if (withPaper) {
      if (p.bg === 'planner') {
        v.fontObj = out._nbFont ||= await out.embedFont(PDFLib.StandardFonts.HelveticaBold);
        v.fontKey = pg.node.newFontDictionary('F', v.fontObj.ref);
      }
      drawPaper(v, p);
    }
    if (p.noteW && p.pdf != null && !withPaper) {
      // Notizfläche: Papier nur rechts neben der PDF-Seite (abgeschnitten auf diesen Bereich)
      v.ops.push(PDFLib.pushGraphicsState()); v.beginPath(); v.rect(p.pw, 0, p.noteW, p.h); v.ops.push(...v.path, PDFLib.clip(), PDFLib.endPath()); v.cur = {};
      drawPaper(v, { ...p, bg: p.noteBg || 'grid', pdf: null });
      v.ops.push(PDFLib.popGraphicsState()); v.cur = {};
      v.save(); v.strokeStyle = '#9aa6a1'; v.lineWidth = 1; v.beginPath(); v.moveTo(p.pw, 0); v.lineTo(p.pw, p.h); v.stroke(); v.restore();
    }
    await loadImages(p.items);
    let batch = [];
    const flush = async asText => {
      if (!batch.length) return;
      const r = await rasterPatch(out, p, batch, asText); batch = [];
      if (r) v.drawXObject(r.img.ref, [[r.w, 0, 0, -r.h, r.x, r.y + r.h]]);
    };
    const embedded = out._nbImgs ||= new Map();
    for (const it of p.items) {
      if (it.t === 'shape' && it.kind === 'dim') { await flush(false); if (await pdfDim(out, pg, v, it)) continue; batch.push(it); continue; }
      if (it.t === 'text' && it.text) { await flush(false); if (await pdfTextItem(out, pg, v, it)) continue; batch.push(it); continue; }
      if (it.t === 'table') { await flush(false); if (await pdfTable(out, pg, v, it)) continue; batch.push(it); continue; }
      if (isExp(it)) {
        await flush(false);
        for (const q of expItems(it)) { if (q.t === 'text') { if (!(await pdfTextItem(out, pg, v, q))) { batch.push(q); await flush(false); } } else if (q.t === 'shape') drawShape(v, q); else drawStroke(v, q); }
        continue;
      }
      if (it.t === 'plot') { await flush(false); const f = await pdfFont(out, pg, 'sans', false); v.fontObj = f.font; v.fontKey = f.key; drawPlot(v, it); v.cur = {}; continue; }
      if (needsRaster(it)) { batch.push(it); continue; }
      await flush(false);
      if (it.t === 'img') {
        // Fotos unverändert einbetten statt neu zu rastern
        if (!embedded.has(it.src)) embedded.set(it.src, await (it.src.startsWith('data:image/svg') ? out.embedPng(await svgToPng(it.src, it.w, it.h))
          : it.src.startsWith('data:image/png') ? out.embedPng(dataUrlBytes(it.src)) : out.embedJpg(dataUrlBytes(it.src))));
        const c = Math.cos(it.rot || 0), s = Math.sin(it.rot || 0);
        v.drawXObject(embedded.get(it.src).ref, [[1, 0, 0, 1, it.x + it.w / 2, it.y + it.h / 2], [c, s, -s, c, 0, 0], [it.w, 0, 0, -it.h, -it.w / 2, it.h / 2]]);
      } else if (it.t === 'shape') drawShape(v, it);
      else drawStroke(v, it);
    }
    await flush(false);
    if (!v.ops.length) return;
    pg.node.normalize();
    pg.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(...base));
    for (let i = 0; i < v.ops.length; i += 4000) pg.pushOperators(...v.ops.slice(i, i + 4000));
    pg.pushOperators(PDFLib.popGraphicsState());
  } catch (err) {
    // Sicherheitsnetz: klappt die Linien-Ausgabe nicht, die Seite wie früher als Bild speichern
    console.warn('Vektor-Export fehlgeschlagen, nutze Bild:', err);
    const R = Math.min(2.6, Math.sqrt(14e6 / (p.w * p.h)));
    const c = document.createElement('canvas');
    c.width = Math.round(p.w * R); c.height = Math.round(p.h * R);
    const ctx = c.getContext('2d'); ctx.setTransform(R, 0, 0, R, 0, 0);
    await paintOverlay(ctx, p, withPaper);
    const png = await new Promise(res => c.toBlob(b => b.arrayBuffer().then(res), 'image/png'));
    const img = await out.embedPng(png), { degrees } = PDFLib;
    pg.drawImage(img, rot === 90 ? { x: cb.x + W, y: cb.y, width: H, height: W, rotate: degrees(90) }
      : rot === 180 ? { x: cb.x + W, y: cb.y + H, width: W, height: H, rotate: degrees(180) }
      : rot === 270 ? { x: cb.x, y: cb.y + H, width: H, height: W, rotate: degrees(270) }
      : { x: cb.x, y: cb.y, width: W, height: H });
  }
}
// Seitenfläche einer PDF-Seite um ext nach rechts (wie man sie liest) erweitern – auch bei gedrehten Seiten
function widenPdfPage(pg, ext) {
  const rot = ((pg.getRotation().angle % 360) + 360) % 360;
  const grow = b => rot === 90 ? [b.x, b.y, b.width, b.height + ext] : rot === 180 ? [b.x - ext, b.y, b.width + ext, b.height]
    : rot === 270 ? [b.x, b.y - ext, b.width, b.height + ext] : [b.x, b.y, b.width + ext, b.height];
  const mb = pg.getMediaBox(), cb = pg.getCropBox();
  pg.setMediaBox(...grow(mb)); pg.setCropBox(...grow(cb));
}
// Endlos-Papier: PDF-Seite auf den beschriebenen Bereich (+ Rand) zuschneiden, höchstens A0 (hoch oder quer)
function endlessCrop(p) {
  const b = contentBox(p), M = 28;
  if (!b) return { x: 0, y: 0, w: Math.min(p.w, A4[1]), h: Math.min(p.h, A4[0]) };
  let x = Math.max(0, b.x - M), y = Math.max(0, b.y - M), w = Math.min(p.w, b.x + b.w + M) - x, h = Math.min(p.h, b.y + b.h + M) - y;
  const [a, c] = PAPER.A0, [mw, mh] = w >= h ? [c, a] : [a, c];
  return { x, y, w: Math.min(w, mw), h: Math.min(h, mh), cut: w > mw || h > mh };
}
function cropEndless(pg, p) {
  const r = endlessCrop(p), H = pg.getHeight();
  pg.setMediaBox(r.x, H - r.y - r.h, r.w, r.h); pg.setCropBox(r.x, H - r.y - r.h, r.w, r.h);
}
async function buildPdf() {
  const { PDFDocument } = PDFLib;
  const out = await PDFDocument.create();
  const src = S.origBytes ? await PDFDocument.load(S.origBytes, { ignoreEncryption: true }) : null;
  for (const p of S.note.pages) {
    let pg;
    if (p.pdf != null && src) { [pg] = await out.copyPages(src, [p.pdf]); out.addPage(pg); if (p.noteW) widenPdfPage(pg, p.noteW); }
    else pg = out.addPage([p.w, p.h]);
    if (p.pdf != null && src && !p.items.length && !p.noteW) continue;
    await exportOverlay(out, pg, p, p.pdf == null || !src);
    if (p.endless) cropEndless(pg, p);
  }
  out.setTitle(S.note.title || 'Notiz');
  if (prefs.editable) {
    // Fingerabdruck der fertigen Seiten: verrät später, ob eine andere App die Datei verändert hat
    const sig = pdfSignature(await PDFDocument.load(await out.save()));
    const data = new TextEncoder().encode(JSON.stringify({ app: 'notizbuch', version: 1, sig, title: S.note.title, pages: S.note.pages }));
    await out.attach(data, DATA_NAME, { mimeType: 'application/json', description: 'Bearbeitbare Schrift (Notizbuch-App)' });
    if (S.origBytes) await out.attach(S.origBytes, ORIG_NAME, { mimeType: 'application/pdf', description: 'Original ohne Anmerkungen (Notizbuch-App)' });
  }
  return out.save();
}

/* Pro Seite: Prüfsumme der Seiteninhalte + Anzahl Anmerkungen */
function pdfSignature(doc) {
  const { PDFArray, PDFRef, PDFRawStream } = PDFLib;
  const fnv = (h, b) => { for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619) >>> 0; } return h; };
  return doc.getPages().map(pg => {
    let h = 2166136261;
    const c = pg.node.Contents();
    for (let part of c instanceof PDFArray ? c.asArray() : c ? [c] : []) {
      if (part instanceof PDFRef) part = doc.context.lookup(part);
      if (part instanceof PDFRawStream) h = fnv(h, part.contents);
      else if (part && part.getContents) h = fnv(h, part.getContents());
    }
    const an = pg.node.Annots();
    return h.toString(36) + '.' + (an ? an.size() : 0);
  }).join('|');
}

function downloadBytes(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function setFileClean() { S.fileDirty = false; S.note.unsaved = false; }

/* pickNew = „Speichern unter“: neue Datei wählen; die Notiz gehört danach zu dieser Datei. */
/* Fertige PDF-Bytes prüfen, bevor sie eine Datei überschreiben dürfen */
function checkPdf(bytes) {
  const head = new TextDecoder().decode(bytes.subarray(0, 5)), tail = new TextDecoder().decode(bytes.subarray(-32));
  if (bytes.length < 200 || head !== '%PDF-' || !tail.includes('%%EOF')) throw new Error('Die erzeugte PDF ist unvollständig. Die Datei wurde nicht verändert.');
  return bytes;
}

/* Hinweis, wenn der gewählte Dateiname keine Endung .pdf hat. Antwort: 'add' oder 'keep'. */
function askPdfExt(name, mode) {
  const dlg = $('#extDlg'), fixed = name.replace(/\.+$/, '') + '.pdf';
  $('#extMsg').textContent = `„${name}“ hat keine Endung .pdf. Ohne sie erkennen andere Apps (z. B. Nextcloud) die Datei eventuell nicht als PDF.` +
    (mode === 'save' ? ` Der Speicherdialog öffnet sich dann nochmal mit „${fixed}“ – dort nur noch auf Speichern tippen.`
      : ` Du kannst sie als „${fixed}“ neu speichern; die alte Datei ohne Endung kannst du danach in Nextcloud löschen.`);
  dlg.querySelector('[data-x="add"]').textContent = mode === 'save' ? '.pdf anfügen' : `Als „${fixed}“ speichern`;
  return new Promise(res => {
    const done = v => { dlg.removeEventListener('click', onClick); dlg.removeEventListener('cancel', onCancel); if (dlg.open) dlg.close(); res(v); };
    const onClick = e => { const b = e.target.closest('[data-x]'); if (b) done(b.dataset.x); };
    const onCancel = () => done('keep');
    dlg.addEventListener('click', onClick); dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

/* Es läuft immer nur ein Speichervorgang; ein zweiter wartet, bis der erste fertig ist. */
let saving = null;
function saveToFile(pickNew = false, suggest = null) {
  if (saving) return saving.then(() => pickNew ? saveToFile(true, suggest) : !S.fileDirty || saveToFile(false));
  saving = doSave(pickNew, suggest).finally(() => { saving = null; });
  return saving.then(r => r === 'perm' || r === 'stale' ? permFix(r) : r);
}
// Verknüpfung ungültig: der Speicherort kennt die Datei unter dieser Kennung nicht mehr
// (Nextcloud: „No file in database for documentId“ – z. B. nach Neuaufbau ihrer Dateiliste, Umbenennen oder Verschieben)
const isStaleErr = e => /no file in database|filenotfound|file not found|no such file|does not exist|existiert nicht|nicht gefunden|unknown document|missing file/i.test(String(e && e.message));
const isPermErr = e => e?.name === 'NotAllowedError' || /permission denial|securityexception|not exported|permission/i.test(String(e && e.message));
/* Dialog mit Knöpfen data-<key>="…" öffnen; liefert den Wert des gewählten Knopfs ('cancel' bei Zurück) */
function dialogChoice(dlg, key) {
  return new Promise(res => {
    const done = v => { dlg.removeEventListener('click', onClick); dlg.removeEventListener('cancel', onCancel); if (dlg.open) dlg.close(); res(v); };
    const onClick = e => { const b = e.target.closest(`[data-${key}]`); if (b) done(b.dataset[key]); };
    const onCancel = () => done('cancel');
    dlg.addEventListener('click', onClick); dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}
/* Originaldatei nicht mehr beschreibbar: dieselbe Datei über die Dateiauswahl neu wählen lassen.
   Über die Dateiauswahl bekommt die App eine dauerhafte Erlaubnis und überschreibt dann direkt das Original. */
/* Nextcloud/ownCloud: Dateien aus „Öffnen mit“ kommen als Zwischenkopie der Nextcloud-App (kein Dokument-Speicherort).
   Hineinschreiben ändert nur die Kopie auf dem Tablet – hochgeladen wird zuverlässig nur über die Nextcloud-Dateiauswahl. */
const isCloud = h => !!(h && h.native && /^content:\/\/[^/]*(nextcloud|owncloud)/i.test(h.uri || ''));
const cloudCopy = h => isCloud(h) && !/^content:\/\/[^/]+\/(document|tree)\//i.test(h.uri);
/* „PDF teilen“: geht über das Teilen-Menü an andere Apps – in Nextcloud „Hochladen“ wählen.
   Unabhängig von der Dateiauswahl (die bei manchen Nextcloud-Problemen scheitert). */
async function sharePdf() {
  commitText();
  if (!window.shareBytes) return toast('Teilen gibt es nur in der Android-App. Hier „Speichern unter …“ benutzen.', 5000);
  try {
    toast('PDF wird erstellt …', 1500);
    const bytes = await buildPdf().then(checkPdf);
    await window.shareBytes(pdfName(), bytes);
    if (!prefs.shareHint) { prefs.shareHint = true; savePrefs(); setTimeout(() => toast('Für Nextcloud im Teilen-Menü „Nextcloud“ bzw. „Hochladen“ antippen und den Ordner wählen.', 6000), 800); }
  } catch (e) { toast('Teilen fehlgeschlagen: ' + e.message, 6000); }
}
async function permFix(kind) {
  const name = S.handle?.name || pdfName();
  if (kind === 'stale') $('#permMsg').textContent = `Die Nextcloud-App kennt „${name}“ unter der gespeicherten Verknüpfung nicht mehr – sie hat ihre interne Dateiliste neu aufgebaut, oder die Datei wurde in Nextcloud umbenannt oder verschoben. Deine Notiz ist sicher in der App gespeichert. ` +
    `So geht's: Nextcloud-App öffnen, den Ordner mit der Datei öffnen und die Liste einmal nach unten ziehen (aktualisieren). Dann hier „Original auswählen …“ tippen und die Datei links über „Nextcloud“ wählen. Klappt das nicht: „Teilen …“ → „Nextcloud“ hochladen – das geht immer.`;
  else if (cloudCopy(S.handle)) $('#permMsg').textContent = `„${name}“ wurde über „Öffnen mit“ aus der Nextcloud-App geöffnet. Dabei landet eine Änderung nur in der Zwischenkopie der Nextcloud-App auf dem Tablet und wird nicht zuverlässig hochgeladen. Deine Notiz ist sicher in der App gespeichert. ` +
    `Tippe auf „Original auswählen …“, wähle in der Dateiauswahl links „Nextcloud“ und dort dieselbe Datei – danach speichert die App direkt in die Nextcloud.`;
  else $('#permMsg').textContent = `Die App darf „${name}“ gerade nicht mehr überschreiben. Das passiert bei Dateien, die über „Öffnen mit“ aus einer anderen App (z. B. Nextcloud) kamen, sobald die Notizbuch-App neu gestartet oder aktualisiert wurde. Deine Notiz ist sicher in der App gespeichert. ` +
    `Tippe auf „Original auswählen …“ und wähle dieselbe Datei noch einmal aus – danach speichert die App dauerhaft direkt hinein.`;
  $('#permShare').hidden = !window.shareBytes;
  const choice = await dialogChoice($('#permDlg'), 'p');
  if (choice === 'share') return sharePdf();
  if (choice === 'new') return saveToFile(true, name);
  if (choice !== 'pick') return false;
  let h;
  try { [h] = await window.showOpenFilePicker({ types: [{ description: 'PDF-Dokument', accept: { 'application/pdf': ['.pdf'], 'application/octet-stream': ['.pdf'] } }] }); }
  catch { return false; }
  if (cloudCopy(h)) { toast('Bitte die Datei in der Dateiauswahl über den Eintrag „Nextcloud“ wählen (nicht über „Zuletzt“ oder die Nextcloud-App).', 7000); return false; }
  if (h.name !== name && kind !== 'stale') { toast(`Du hast „${h.name}“ gewählt, nicht „${name}“. Zum Überschreiben bitte genau die Originaldatei wählen.`, 7000); return false; }
  if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted') { toast('Diese Datei darf die App nur lesen. Wähle „Als neue Datei …“.', 6000); return false; }
  S.handle = h; await dbPut('handles', { id: S.note.id, handle: h });
  return saveToFile(false);
}
async function doSave(pickNew, suggest) {
  commitText();
  const btn = $('#btnSave'); btn.disabled = true;
  let created = null, lock = null, h = null;
  // Die PDF schon erzeugen, während der Speicherdialog offen ist: so liegt keine halb angelegte Datei herum
  const bytesP = buildPdf().then(checkPdf);
  bytesP.catch(() => {});
  try {
    if (!FSA) {
      downloadBytes(await bytesP, pdfName());
      setFileClean();
      toast('PDF wurde heruntergeladen.');
      return true;
    }
    h = pickNew ? null : S.handle;
    if (h && cloudCopy(h)) return 'perm';                 // Zwischenkopie der Nextcloud-App: erst richtig auswählen lassen
    if (!h) {
      const name = suggest || (S.handle ? pdfName().replace(/\.pdf$/, ' (bearbeitet).pdf') : pdfName());
      h = created = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PDF-Dokument', accept: { 'application/pdf': ['.pdf'] } }] });
      // Endung .pdf im Speicherdialog gelöscht (Nextcloud hängt sie nicht selbst an)? Dann die eben angelegte,
      // noch leere Datei entfernen und den Dialog mit „Name.pdf“ erneut öffnen. Umbenennen wird bewusst nicht
      // benutzt: danach fehlt bei manchen Speicherorten die Schreiberlaubnis.
      for (let tries = 0; tries < 2 && !/\.pdf$/i.test(h.name); tries++) {
        if ((await askPdfExt(h.name, 'save')) !== 'add') break;
        const want = h.name.replace(/\.+$/, '') + '.pdf';
        try { await created.remove?.(); } catch {}
        created = null;
        h = created = await window.showSaveFilePicker({ suggestedName: want, types: [{ description: 'PDF-Dokument', accept: { 'application/pdf': ['.pdf'] } }] });
      }
    }
    // Bildschirm während des Speicherns wach halten (erst nach dem Dialog, der braucht den frischen Fingertipp)
    try { lock = await navigator.wakeLock?.request('screen'); } catch {}
    if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted')
      throw Object.assign(new Error('Die App darf die Datei nicht überschreiben.'), { name: 'NotAllowedError' });
    $('#saveState').textContent = 'Speichert … bitte die App nicht verlassen';
    const bytes = await bytesP;
    const w = await h.createWritable();
    try {
      await w.write(new Blob([bytes], { type: 'application/pdf' }));
      await w.close();
    } catch (err) {
      try { await w.abort(); } catch {}                    // Schreiben abbrechen: die alte Datei bleibt erhalten
      throw err;
    }
    // Gegenprobe: ist die Datei jetzt wirklich so groß wie die erzeugte PDF?
    try {
      // In der Android-App meldet Android die geschriebenen Bytes; die Größe beim Speicherort kann nachhinken (Upload)
      const size = h.native ? h.lastWritten : (await h.getFile()).size;
      if (size !== bytes.length) throw new Error(`Die Datei ist nur ${size} statt ${bytes.length} Bytes groß. Bitte nochmal speichern.`);
    } catch (err) { if (/Bytes groß/.test(err.message)) throw err; }
    created = null;
    if (h !== S.handle) { S.handle = h; await dbPut('handles', { id: S.note.id, handle: h }); }
    S.note.fileName = h.name;
    S.note.title = h.name; $('#noteTitle').value = h.name;   // Titelzeile zeigt den Dateinamen
    setFileClean();
    // FolderSync gleich anstoßen (lokale Datei in einem synchronisierten Ordner → sofort in die Cloud)
    if (prefs.folderSync && window.triggerFolderSync && !isCloud(h)) window.triggerFolderSync();
    const cut = S.note.pages.some(p => p.endless && endlessCrop(p).cut);
    if (cut) setTimeout(() => toast('Hinweis: Das Endlos-Papier ist größer als A0 – im PDF wurde es auf A0 abgeschnitten (oben links beginnend).', 7000), 3500);
    toast(isCloud(h) ? `In „${h.name}“ gespeichert. Die Nextcloud-App lädt die Datei jetzt hoch – bei schlechter Verbindung kann das dauern (Stand in der Nextcloud-App unter „Uploads“).` : `In „${h.name}“ gespeichert.`, isCloud(h) ? 6500 : undefined);
    return true;
  } catch (e) {
    // Eine gerade erst angelegte, leere Datei wieder entfernen
    if (created) { try { await created.remove?.(); } catch {} }
    // Schreiberlaubnis für die Originaldatei abgelaufen (typisch nach „Öffnen mit“ aus Nextcloud + App-Neustart):
    // nicht als Fehler melden, sondern anbieten, die Datei neu auszuwählen (siehe permFix)
    if (!created && h && h === S.handle && isStaleErr(e)) return 'stale';
    if (!created && h && h === S.handle && isPermErr(e)) return 'perm';
    if (e.name !== 'AbortError') toast('Speichern fehlgeschlagen: ' + e.message + (created ? ' Falls eine leere Datei entstanden ist, kannst du sie löschen.' : ''), 8000);
    return false;
  } finally {
    try { await lock?.release(); } catch {}
    btn.disabled = false; updState(); saveLocal();
  }
}

/* ---------------- Eingabe ---------------- */
const touches = new Map();
let gest = null, act = null;

wrap.addEventListener('pointerdown', onDown);
window.addEventListener('pointermove', onMove);
window.addEventListener('pointerup', onUp);
window.addEventListener('pointercancel', onUp);
window.addEventListener('pointerout', penBtnHandler);
wrap.addEventListener('contextmenu', e => e.preventDefault());
wrap.addEventListener('wheel', e => {
  if (!e.ctrlKey || !S.note) return;
  e.preventDefault(); setZoom(S.zoom * Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY);
}, { passive: false });

function pageAt(cx, cy) {
  const el = document.elementFromPoint(cx, cy)?.closest('.page');
  return el && pageById(el.dataset.id);
}
function toPageA(cx, cy) { return [(cx - act.rect.left) / act.k, (cy - act.rect.top) / act.k]; }
function toPage(p, cx, cy) {
  const r = pageEls.get(p.id).el.getBoundingClientRect(), k = r.width / p.w;
  return [(cx - r.left) / k, (cy - r.top) / k];
}
/* S-Pen-Seitentaste: Chrome meldet sie je nach Gerät als rechte Taste (2), als Radierer-Taste (5/32)
   oder sogar als Maus mit rechter Taste. Alles davon schaltet auf Radierer. */
const penButton = e => ((e.pointerType === 'pen' || e.pointerType === 'touch') && (e.button === 2 || e.button === 5 || (e.buttons & 2) || (e.buttons & 32)))
  || (e.pointerType === 'mouse' && (e.button === 2 || (e.buttons & 2)) && navigator.maxTouchPoints > 0);
/* Samsung-Tablets: Seitentaste über dem Display gedrückt → Chrome meldet „gedrückt“ mit Druck 0.
   Der Tastenzustand wird nur aus schwebenden Ereignissen (Druck 0) gelesen; jeder neue Druck schaltet
   zwischen Radierer und Stift um. Wird die Taste beim Aufsetzen noch gehalten, radiert der Stift ebenfalls. */
const hoverButton = e => e.pointerType === 'pen' && e.pressure === 0 && (e.buttons & 1) === 1;
let penBtn = false;

function penBtnHandler(e) {
  if (e.pointerType !== 'pen' || !S.note) return false;
  // Stift liegt gerade auf (eigene Aktion läuft): Druck 0 ist dann nur sehr leichtes Aufdrücken, keine Seitentaste
  if (act && act.pid === e.pointerId && act.tool !== 'btnErase' && e.type === 'pointermove') return false;
  if (e.type === 'pointerout') { if (!e.relatedTarget) penBtn = false; return false; }
  if (e.pressure === 0 && (e.type === 'pointermove' || e.type === 'pointerdown')) {
    const now = (e.buttons & 1) === 1;
    if (now && !penBtn) toggleEraser();
    penBtn = now;
  }
  const btnAct = act && act.tool === 'btnErase';
  if (e.type === 'pointerup' || e.type === 'pointercancel') {
    if (btnAct) { finishBtnPage(); act = null; return true; }
    return false;
  }
  if (btnAct) {
    if (e.pressure > 0) btnEraseMove(e);
    else { finishBtnPage(); act = null; }               // abgehoben: diese Radier-Berührung ist fertig
    return true;
  }
  if (hoverButton(e)) return true;                       // schwebt mit Taste: nichts zeichnen
  if (penBtn && e.pressure > 0 && !act && wrap.contains(e.target)) {
    act = { tool: 'btnErase', pid: e.pointerId, p: null };
    btnEraseMove(e);
    return true;
  }
  return false;
}
/* S-Pen-Taste: jeder Druck wechselt zwischen Radierer und vorherigem Werkzeug */
let toolBeforeEraser = 'pen', lastToggle = 0;
function toggleEraser() {
  const t = performance.now();
  if (t - lastToggle < 300) return;                      // Flackern der Tastenmeldung ignorieren
  lastToggle = t;
  if (prefs.tool === 'eraser') { setTool(toolBeforeEraser); toast('Stift aktiv', 1200); }
  else { toolBeforeEraser = prefs.tool; setTool('eraser'); toast('Radierer aktiv. Taste nochmal drücken für den Stift.', 1600); }
}
function btnEraseMove(e) {
  const erasing = e.pressure > 0;
  const p = pageAt(e.clientX, e.clientY);
  if (p && p !== act.p) {
    finishBtnPage();
    const pe = pageEls.get(p.id), rect = pe.el.getBoundingClientRect();
    Object.assign(act, { p, pe, rect, k: rect.width / p.w, before: snap(p), changed: false, ctx: prepLive(pe, p), ex: undefined, ey: undefined });
  }
  if (!act.p) return;
  const [x, y] = toPageA(e.clientX, e.clientY);
  if (erasing) {
    const mode = prefs.emode;
    if (mode === 'cover') prefs.emode = 'area';
    eraseAt(x, y);
    prefs.emode = mode;
  } else { act.ex = undefined; act.ey = undefined; }
  drawEraser(x, y);
}
function finishBtnPage() {
  if (!act.p) return;
  clearLive(act.pe);
  if (act.changed) commit(act.p, act.before);
}

/* Schwung beim Scrollen: nach schnellem Wischen läuft die Seite weiter und bremst sanft ab */
let fling = 0;
function stopFling() { if (fling) { cancelAnimationFrame(fling); fling = 0; } }
function startFling(vx, vy) {
  stopFling();
  let last = performance.now();
  const step = now => {
    const dt = Math.min(40, now - last); last = now;
    const sl = wrap.scrollLeft, st = wrap.scrollTop;
    wrap.scrollLeft -= vx * dt; wrap.scrollTop -= vy * dt;
    const f = Math.exp(-dt / 380);                      // Abbremsen (ähnlich wie bei Android-Listen)
    vx *= f; vy *= f;
    // am Rand angekommen: in der Richtung nicht weiterschieben
    if (wrap.scrollLeft === sl) vx = 0;
    if (wrap.scrollTop === st) vy = 0;
    fling = Math.hypot(vx, vy) > 0.03 ? requestAnimationFrame(step) : 0;
  };
  fling = requestAnimationFrame(step);
}
/* Geschwindigkeit (px/ms) aus den Fingerpositionen der letzten ~100 ms */
function panVelocity(g) {
  const s = g.samples, now = performance.now();
  while (s.length > 2 && now - s[0].t > 100) s.shift();
  if (s.length < 2 || now - s[s.length - 1].t > 60) return [0, 0];   // Finger stand vor dem Loslassen still
  const a = s[0], b = s[s.length - 1], dt = Math.max(1, b.t - a.t);
  return [(b.x - a.x) / dt, (b.y - a.y) / dt];
}

function onDown(e, viaSel) {
  stopFling();
  if (!viaSel && e.target.closest?.('.tx.editing, .selbox, .pastechip')) return;
  removePasteChip();
  if (S.editing) commitText();
  hidePops();
  // Ein neues Aufsetzen beendet eine hängengebliebene Stift-Aktion (fehlendes pointerup)
  if (act && act.ptype === 'touch' && e.pointerType === 'pen' && ['pen', 'marker', 'shape', 'lasso', 'stamp'].includes(act.tool)) {
    clearTimeout(act.hold?.t); clearTimeout(act.lpT); if (act.ctx) clearLive(act.pe); act = null;
  }
  if (act && act.tool !== 'btnErase' && act.tool !== 'move' && act.tool !== 'scale' && e.pointerType === 'pen') { try { endAct(e); } catch { act = null; } }
  if (penBtnHandler(e)) { e.preventDefault(); return; }
  if (e.pointerType === 'touch' && act && act.ptype === 'pen') return;      // Handballen beim Schreiben ignorieren
  if (e.pointerType === 'pen') { clearTimeout(gest?.lpT); gest = null; }     // Stift hat Vorrang vor einem aufliegenden Finger/Ballen
  if (e.pointerType === 'touch' && !prefs.finger && !penButton(e)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...touches.values()];
    if (pts.length === 1) {
      const g = gest = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), moved: false, samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }] };
      // Finger lange still halten → „Einfügen“ an dieser Stelle
      g.lpT = setTimeout(() => {
        if (gest !== g || !g.lpT || touches.size !== 1 || !hasClip()) return;
        const p = pageAt(g.sx, g.sy); if (!p) return;
        g.lp = true; navigator.vibrate?.(15);
        const [x, y] = toPage(p, g.sx, g.sy); showPasteChip(p, x, y);
      }, 1000);                                               // Finger 1 s still halten → „Einfügen“
    }
    else if (pts.length === 2) {
      stopFling();
      // der Seitenpunkt zwischen den Fingern bleibt beim Zoomen (und Verschieben mit zwei Fingern) unter den Fingern
      const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      gest = S.note ? { type: 'pinch', d0: dist(pts[0], pts[1]) || 1, z0: S.zoom, anchor: zoomAnchor(mx, my) } : null;
    }
    return;
  }
  if (act || (e.pointerType === 'mouse' && e.button !== 0 && !penButton(e))) return;
  const p = pageAt(e.clientX, e.clientY);
  const tool = penButton(e) ? 'eraser' : prefs.tool;
  if (!p) { if (tool === 'lasso' && lassoMode() !== 'add') setSel(null); return; }
  e.preventDefault();
  try { wrap.setPointerCapture(e.pointerId); } catch {}
  startAct(tool, p, e);
}
function onMove(e) {
  if (penBtnHandler(e)) return;
  if (touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gest?.type === 'pan' && gest.id === e.pointerId) {
      wrap.scrollLeft -= e.clientX - gest.x; wrap.scrollTop -= e.clientY - gest.y;
      gest.x = e.clientX; gest.y = e.clientY;
      gest.samples?.push({ x: e.clientX, y: e.clientY, t: performance.now() });
      if (gest.samples?.length > 30) gest.samples.shift();
      const dd = Math.hypot(e.clientX - gest.sx, e.clientY - gest.sy);
      if (dd > 10) gest.moved = true;
      if (dd > 18) { clearTimeout(gest.lpT); gest.lpT = 0; }       // erst bei deutlicher Bewegung kein „Einfügen“ mehr
    } else if (gest?.type === 'pinch' && touches.size >= 2) {
      const [a, b] = [...touches.values()];
      setZoom(gest.z0 * dist(a, b) / gest.d0, (a.x + b.x) / 2, (a.y + b.y) / 2, gest.anchor);
    }
    return;
  }
  if (act && e.pointerId === act.pid) {
    // Das Tablet hat das Abheben nicht gemeldet: der Stift schwebt schon wieder (keine Berührung).
    // Dann den Strich hier beenden – sonst würde neben der schwebenden Spitze weitergezeichnet.
    if (e.pointerType === 'pen' && e.buttons === 0 && act.tool !== 'btnErase') { try { endAct(e); } catch { act = null; } return; }
    // Abheben nicht gemeldet und der Stift setzt woanders neu auf: nach einer Pause springt die Position weit weg.
    // Dann ist das ein neuer Strich – sonst entstünde eine lange Verbindungslinie vom alten Strichende zur neuen Stelle.
    const now = performance.now();
    if (e.pointerType === 'pen' && (act.tool === 'pen' || act.tool === 'marker') && !act.recog
      && now - act.evT > 90 && Math.hypot(e.clientX - act.evX, e.clientY - act.evY) > 30) {
      try { endAct(); } catch {} act = null; onDown(e); return;
    }
    act.evT = now; act.evX = e.clientX; act.evY = e.clientY;
    moveAct(e);
  }
}
function onUp(e) {
  if (penBtnHandler(e)) return;
  if (touches.has(e.pointerId)) {
    touches.delete(e.pointerId);
    clearTimeout(gest?.lpT);
    if (gest?.lp) { gest = null; return; }                // nach langem Drücken: kein Tippen auslösen
    if (gest?.type === 'pan' && gest.id === e.pointerId && !gest.moved && e.type === 'pointerup' && performance.now() - gest.t < 450) tapAt(e.clientX, e.clientY);
    else if (gest?.type === 'pan' && gest.id === e.pointerId && gest.samples && e.type === 'pointerup' && touches.size === 0) {
      const [vx, vy] = panVelocity(gest);
      if (Math.hypot(vx, vy) > 0.25) startFling(vx * 1.15, vy * 1.15);   // nur nach schnellem Wischen
    }
    gest = null;
    if (touches.size === 1) { const [[id, pt]] = [...touches]; gest = { type: 'pan', id, x: pt.x, y: pt.y, sx: pt.x, sy: pt.y, t: 0, moved: true }; }
    return;
  }
  if (act && e.pointerId === act.pid) endAct(e);
}
function tapAt(cx, cy) {
  const p = pageAt(cx, cy);
  if (prefs.tool === 'lasso') { if (!p) return lassoMode() === 'add' ? null : setSel(null); const [x, y] = toPage(p, cx, cy); tapSelect(p, x, y, lassoMode() === 'add'); }
  else if (prefs.tool === 'text' && p) { const [x, y] = toPage(p, cx, cy); textTap(p, x, y); }
  else fingerSelect(p, cx, cy);
}
/* Mit dem Finger auf ein Bild tippen (in jedem Werkzeug außer Lasso/Text, auch wenn der Finger nicht zeichnet):
   es wird ausgewählt und lässt sich dann mit dem Finger verschieben, skalieren und drehen. */
function fingerSelect(p, cx, cy) {
  if (!p) return S.sel && setSel(null);
  const [x, y] = toPage(p, cx, cy), r = 10 / scale();
  // nur Bilder (auch Formeln): Text, Handschrift und Formen bleiben beim Antippen mit dem Finger unberührt
  const hit = [...p.items].reverse().find(it => it.t === 'img' && hitItem(it, x, y, r));
  if (!hit) return S.sel && setSel(null);
  setSel({ p, ids: new Set([hit.id]) });
}

/* Live-Ebene. Hinweis: den „desynchronized“-Modus von Chrome nicht verwenden. Auf Samsung-Tablets
   wird die durchsichtige Ebene damit beim Zoomen schwarz. */
const liveCtx = pe => pe.lctx ||= pe.live.getContext('2d');
/* Die Live-Ebene deckt nur den sichtbaren Teil der Seite ab, nicht die ganze Seite.
   So bleibt sie auch bei starkem Zoom klein und der Grafikspeicher reicht. */
function prepLive(pe, p) {
  const ctx = liveCtx(pe), sc = scale(), d = dpr();
  const pr = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  const x0 = Math.max(0, wr.left - pr.left), y0 = Math.max(0, wr.top - pr.top);
  const x1 = Math.min(pr.width, wr.right - pr.left), y1 = Math.min(pr.height, wr.bottom - pr.top);
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  const W = Math.round(w * d), H = Math.round(h * d);
  if (pe.live.width !== W || pe.live.height !== H) { pe.live.width = W; pe.live.height = H; }
  else { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, W, H); }
  Object.assign(pe.live.style, { left: x0 + 'px', top: y0 + 'px', width: w + 'px', height: h + 'px', right: 'auto', bottom: 'auto' });
  // Seitenkoordinaten → Pixel des Ausschnitts
  ctx.setTransform(sc * d, 0, 0, sc * d, -x0 * d, -y0 * d);
  return ctx;
}
function clearLive(pe) { const c = pe.live, ctx = liveCtx(pe); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height); }

function startAct(tool, p, e, extra = {}) {
  const pe = pageEls.get(p.id), rect = pe.el.getBoundingClientRect();
  act = { tool, p, pe, pid: e.pointerId, ptype: e.pointerType, rect, k: rect.width / p.w, before: snap(p), ...extra };
  const [x, y] = toPageA(e.clientX, e.clientY);
  Object.assign(act, { x0: x, y0: y, x, y, evT: performance.now(), evX: e.clientX, evY: e.clientY });
  if (tool !== 'move' && tool !== 'scale' && tool !== 'text') act.ctx = prepLive(pe, p);
  if ((tool === 'shape' && !['compass', 'polyline', 'spline'].includes(prefs.shape)) || tool === 'lasso' || tool === 'text') {
    // langes Drücken ohne Bewegung → „Einfügen“ (Stift/Marker: über die Halteerkennung in onHold)
    const a = act;
    a.lpT = setTimeout(() => { if (act === a && hasClip()) longPressPaste(a, a.x0, a.y0); }, a.ptype === 'touch' ? 1000 : 2000);
  }
  if (tool === 'shape' && prefs.shape === 'compass') { compassStart(act); return; }
  if (tool === 'shape' && (prefs.shape === 'polyline' || prefs.shape === 'spline')) { polyStart(act, x, y); return; }
  if (flowKnobs && tool !== 'stamp' && tool !== 'move' && tool !== 'scale' && tool !== 'rotate' && tool !== 'lineEnd' && tool !== 'ptMove') hideFlowKnobs();
  if (tool === 'stamp') { stampPreview(act); return; }
  if (tool === 'restyle') { act.done = new Set(); restyleAt(x, y); return; }
  if (tool === 'eraser' && prefs.emode === 'cover') {
    act.tool = 'cover';
    act.item = { t: 'stroke', id: uid(), tool: 'cover', color: coverColor(act.p), size: +(prefs.sizes.eraser / act.k).toFixed(2), pts: [] };
    addPts(e);
  } else if (tool === 'pen' || tool === 'marker') {
    if (tool === 'pen' && prefs.dim && S.dimPending) {
      // zweiter Zug nach dem Messen: die Maßlinie folgt seitlich dem Stift
      const pend = S.dimPending; S.dimPending = null;
      const d = pend.pid === p.id && p.items.find(i => i.id === pend.id);
      if (d) { Object.assign(act, { tool: 'dimOffset', dim: d, off0: d.off || 0 }); return; }
    }
    act.item = { t: 'stroke', id: uid(), tool, color: prefs.color, size: prefs.sizes[tool], pts: [] };
    if (tool === 'pen') { act.item.style = prefs.penStyle; if (prefs.penDash) act.item.dash = prefs.penDash; }
    else { act.item.alpha = prefs.markerAlpha ?? 0.4; if (tool === 'marker' && prefs.markerDash) act.item.dash = prefs.markerDash; }
    // Textmarker auf PDF-Seiten: Textzeilen laden, damit der Strich an ihnen einrasten kann
    if (tool === 'marker' && prefs.snapText !== false && p.pdf != null && S.pdf) {
      const a = act; pdfLines(p).then(l => { a.lines = l; }).catch(() => {});
    }
    addPts(e);
    // Bemaßung: der Strich wird von Anfang an als Gerade gezogen
    if (tool === 'pen' && (prefs.dim || prefs.bar)) {
      act.recog = { kind: 'markerLine', x1: x, y1: y, x2: x, y2: y };
      if (tool === 'pen' && prefs.dim) {
        act.dimMode = true;
        const [fx, fy, h] = fangAt(act, x, y); Object.assign(act.recog, { x1: fx, y1: fy, x2: fx, y2: fy }); act.fA = h;
        const hh = dimHoverAt(p, x, y, act.k); dimHover = null;
        act.hoverSeg = hh?.seg || null; act.hoverCirc = hh?.circ || null;   // Antippen: Linie bzw. Radius bemaßen
      } else {
        act.barMode = true;
        const [fx, fy, h] = barFang(act, x, y); Object.assign(act.recog, { x1: fx, y1: fy, x2: fx, y2: fy }); act.fA = h === true || h === 'fang';
      }
      const a = act;
      a.lpT = setTimeout(() => { if (act === a && hasClip()) longPressPaste(a, a.x0, a.y0); }, a.ptype === 'touch' ? 1000 : 2000);
    } else holdCheck(x, y);
  } else if (tool === 'eraser') {
    eraseAt(x, y); drawEraser(x, y);
  } else if (tool === 'lasso') {
    if (S.sel && S.sel.p !== p) setSel(null);
    act.poly = [[x, y]]; act.lm = lassoMode();
  }
}
/* Stift bleibt am Strichende ~0,6 s ruhig → Strich in Linie/Form umwandeln */
function holdCheck(x, y) {
  const h = act.hold;
  if (act.recog || (h && Math.hypot(x - h.x, y - h.y) * act.k < 6)) return;
  if (h) clearTimeout(h.t);
  const a = act;
  act.hold = { x, y, t: setTimeout(() => onHold(a), 600) };
}
/* Langes Drücken auf eine Stelle (ohne Bewegung): „Einfügen“ anbieten, wenn etwas in der Zwischenablage liegt.
   Der angefangene Punkt bzw. die Aktion wird dabei verworfen. */
function longPressPaste(a, x, y) {
  a.lp = true;
  clearTimeout(a.hold?.t); clearTimeout(a.lpT);
  if (a.item) a.item.pts = [];
  if (a.ctx) clearLive(a.pe);
  navigator.vibrate?.(15);
  showPasteChip(a.p, x, y);
}
function onHold(a) {
  if (act !== a || a.recog) return;
  const pts = a.item.pts;
  if (pts.length) {
    const p0 = pts[0];
    const still = () => a.item.pts.every(q => Math.hypot(q[0] - p0[0], q[1] - p0[1]) * a.k < 8);
    if (still()) {   // Stift steht still: „Einfügen“ erst nach insgesamt 2 s Halten
      clearTimeout(a.lpT);
      a.lpT = setTimeout(() => { if (act === a && !a.recog && still() && hasClip()) longPressPaste(a, p0[0], p0[1]); }, a.ptype === 'touch' ? 400 : 1400);
      return;
    }
  }
  if (a.tool === 'marker') {
    if (pts.length < 3) return;
    const [x2, y2] = snapLine(pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1]);
    a.recog = { kind: 'markerLine', x1: pts[0][0], y1: pts[0][1], x2, y2 };
  } else {
    const s = recognizeShape(pts);
    if (!s) return;
    a.recog = s.kind === 'arc' ? arcStroke(s, a.item.color, +(a.item.size * 0.85).toFixed(2))
      : { t: 'shape', id: uid(), ...s, color: a.item.color, size: +(a.item.size * 0.85).toFixed(2), ...(a.item.dash ? { dash: a.item.dash } : {}) };
  }
  navigator.vibrate?.(12);
  drawRecog(a);
}
function drawRecog(a) {
  const ctx = a.ctx, r = a.recog;
  ctx.clearRect(0, 0, a.p.w, a.p.h);
  if (r.kind === 'markerLine' && a.dimMode) { drawDim(ctx, dimFromRecog(a)); drawFang(ctx, a, [a.fA && [r.x1, r.y1], a.fB && [r.x2, r.y2]].filter(Boolean)); }
  else if (r.kind === 'markerLine' && a.barMode) { drawGrid(ctx, a, ...(a.gx || [r.x2, r.y2])); drawStroke(ctx, stampLine([[r.x1, r.y1], [r.x2, r.y2]], prefs.color, Math.max(1.6, (prefs.sizes.stamp || 32) * 0.08))); drawFang(ctx, a, [a.fA && [r.x1, r.y1], a.fB && [r.x2, r.y2]].filter(Boolean)); }
  else if (r.kind === 'markerLine') drawStroke(ctx, { ...a.item, pts: [[r.x1, r.y1, .5], [r.x2, r.y2, .5]] });
  else if (r.t === 'stroke') drawStroke(ctx, r);
  else drawShape(ctx, r);
  if (r.kind === 'markerLine' || r.kind === 'line') drawLineInfo(ctx, r.x1, r.y1, r.x2, r.y2, a.k);
}
/* Fangpunkte für die Bemaßung: Ecken von Formen, Linienenden, Knicke von Stempel-Linien, Ecken von Bildern/Tabellen */
function fangPoints(p, excl) {
  const out = [];
  for (const it of p.items) {
    if (excl && excl.has(it.id)) continue;
    if (it.t === 'shape') {
      if (it.kind === 'poly' || it.kind === 'path') out.push(...it.pts);
      else if (it.kind === 'ellipse') { const cx = (it.x1 + it.x2) / 2, cy = (it.y1 + it.y2) / 2; out.push([cx, cy], [it.x1, cy], [it.x2, cy], [cx, it.y1], [cx, it.y2]); }
      else if (it.kind === 'rect') out.push([it.x1, it.y1], [it.x2, it.y1], [it.x1, it.y2], [it.x2, it.y2]);
      else out.push([it.x1, it.y1], [it.x2, it.y2]);
    } else if (it.t === 'stroke') {
      if (it.style === 'shape' && it.pts.length <= 40) out.push(...it.pts);
      else if (it.pts.length) out.push(it.pts[0], it.pts[it.pts.length - 1]);
    } else if (it.t === 'img' || it.t === 'table') out.push([it.x, it.y], [it.x + it.w, it.y], [it.x, it.y + it.h], [it.x + it.w, it.y + it.h]);
    else if (it.t === 'sys') out.push(...it.nodes.map(n => [n.x, n.y]));
  }
  // Mitten von Linien/Kanten und Schnittpunkte zweier Linien
  const segs = dimSegments(excl ? { ...p, items: p.items.filter(i => !excl.has(i.id)) } : p).slice(0, 400);
  for (const [a, b] of segs) out.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
    const [[ax, ay], [bx, by]] = segs[i], [[cx, cy], [dx, dy]] = segs[j], d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
    if (Math.abs(d) < 1e-9) continue;
    const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d, u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
    if (t > 1e-6 && t < 1 - 1e-6 && u > -1e-9 && u < 1 + 1e-9 || u > 1e-6 && u < 1 - 1e-6 && t > -1e-9 && t < 1 + 1e-9) out.push([ax + t * (bx - ax), ay + t * (by - ay)]);
  }
  return out;
}
/* Karo-/Punktraster des Papiers (in pt); null = kein Raster an dieser Stelle */
function paperGrid(p, x) {
  let q = p;
  if (p.bg === 'pdf') { if (!p.noteW || x < p.pw) return null; q = { ...p, bg: p.noteBg || 'grid' }; }
  const A = paperArea(q), MM = 72 / 25.4;
  if (q.bg === 'grid') return A ? { ox: A.x0, oy: A.y0, s: 5 * MM } : { ox: 0, oy: 0, s: 14.17 };
  if (q.bg === 'mm') return A ? { ox: A.x0, oy: A.y0, s: 5 * MM } : null;
  if (q.bg === 'dots') return A ? { ox: A.x0, oy: A.y0, s: 17 } : { ox: 0, oy: 0, s: 17 };
  return null;
}
function paperSnap(p, x, y) {
  if (!snapOK('grid')) return null;
  const g = paperGrid(p, x); if (!g) return null;
  return [g.ox + Math.round((x - g.ox) / g.s) * g.s, g.oy + Math.round((y - g.oy) / g.s) * g.s];
}
/* Punkt für Formen: zuerst Fangpunkt (Ecke, Ende, Mitte, Schnittpunkt), sonst Karo; [x, y, eingerastet] */
function shapeSnap(a, x, y) {
  const f = fangAt(a, x, y); if (f[2]) return f;
  const g = paperSnap(a.p, x, y); return g ? [g[0], g[1], 'grid'] : [x, y, false];
}
function fangAt(a, x, y, excl) {
  if (!snapOK('fang')) return [x, y, false];
  const pts = (a.fp ||= fangPoints(a.p, excl)), thr = 8 / a.k;
  let best = null, bd = thr;
  for (const q of pts) { const d = Math.hypot(q[0] - x, q[1] - y); if (d < bd) { bd = d; best = q; } }
  return best ? [best[0], best[1], true] : [x, y, false];
}
function drawFang(ctx, a, pts) {
  ctx.save(); ctx.strokeStyle = '#e0337a'; ctx.lineWidth = 1.5 / a.k;
  for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x, y, 6 / a.k, 0, Math.PI * 2); ctx.stroke(); }
  ctx.restore();
}
/* Bemaßung: Stift schwebt über einer Linie/Kante → sie leuchtet auf (Ecken: Kreis); Antippen bemaßt sie direkt */
function dimSegments(p) {
  const out = [], add = (a, b) => { if (a && b && Math.hypot(b[0] - a[0], b[1] - a[1]) > 2) out.push([[a[0], a[1]], [b[0], b[1]]]); };
  const ring = (pts, closed) => { for (let i = 1; i < pts.length; i++) add(pts[i - 1], pts[i]); if (closed && pts.length > 2) add(pts[pts.length - 1], pts[0]); };
  for (const it of p.items) {
    if (it.t === 'shape') {
      if (hasRound(it)) roundInfo(it).edges.forEach(([a, b]) => add(a, b));
      else if (it.kind === 'poly') ring(it.pts, true);
      else if (it.kind === 'path') ring(it.pts, false);
      else if (it.kind === 'rect') ring([[it.x1, it.y1], [it.x2, it.y1], [it.x2, it.y2], [it.x1, it.y2]], true);
      else if (it.kind === 'line' || it.kind === 'arrow') add([it.x1, it.y1], [it.x2, it.y2]);
    } else if (it.t === 'stroke') {
      if (it.style === 'shape' && it.pts.length <= 40) ring(it.pts, false);
      else if (it.pts.length === 2) add(it.pts[0], it.pts[1]);
    } else if (it.t === 'sys') { for (const [a, b] of it.bars) { const A = sysNode(it, a), B = sysNode(it, b); if (A && B) add([A.x, A.y], [B.x, B.y]); } }
    else if ((it.t === 'img' && !it.rot) || it.t === 'table') ring([[it.x, it.y], [it.x + it.w, it.y], [it.x + it.w, it.y + it.h], [it.x, it.y + it.h]], true);
  }
  return out;
}
const dimGeoCache = new WeakMap();
function circleCands(p) {
  const out = [];
  for (const it of p.items) {
    if (it.t === 'shape' && it.kind === 'ellipse') {
      const rx = Math.abs(it.x2 - it.x1) / 2, ry = Math.abs(it.y2 - it.y1) / 2;
      if (rx > 2 && Math.abs(rx - ry) <= 0.03 * Math.max(rx, ry)) out.push({ cx: (it.x1 + it.x2) / 2, cy: (it.y1 + it.y2) / 2, r: (rx + ry) / 2, a0: 0, a1: Math.PI * 2, full: true });
    } else if (hasRound(it)) out.push(...roundInfo(it).arcs);
    else if (it.t === 'stroke' && it.style === 'shape' && it.pts.length >= 8) {
      const b = bbox(it), a = fitArc(it.pts, Math.max(b.w, b.h));
      if (a) out.push({ cx: a.cx, cy: a.cy, r: a.r, a0: a.a0, a1: a.a1 });
    }
  }
  return out;
}
function dimGeo(p) {
  const c = dimGeoCache.get(p), key = p.items.length + ':' + (p.items[p.items.length - 1]?.id || '');
  if (c && c.items === p.items && c.key === key) return c;
  const g = { items: p.items, key, pts: fangPoints(p), segs: dimSegments(p), circs: circleCands(p) };
  dimGeoCache.set(p, g); return g;
}
function dimHoverAt(p, x, y, k) {
  const g = dimGeo(p), angMode = prefs.dimOrtho === 'ang';
  // Mittelpunkt eines Kreises/Bogens/einer Eckrundung: Radius bemaßen
  let circ = null, ccd = 12 / k;
  for (const c of g.circs) { const d = Math.hypot(c.cx - x, c.cy - y); if (d < ccd) { ccd = d; circ = c; } }
  if (circ && !angMode) return { circ };
  let corner = null, cd = 11 / k;
  if (!angMode) for (const q of g.pts) { const d = Math.hypot(q[0] - x, q[1] - y); if (d < cd) { cd = d; corner = q; } }
  if (corner) return { corner: [corner[0], corner[1]] };
  let seg = null, sd = 10 / k;
  for (const s of g.segs) { const d = segDist(x, y, s[0][0], s[0][1], s[1][0], s[1][1]); if (d < sd) { sd = d; seg = s; } }
  return seg ? { seg } : null;
}
let dimHover = null;
function clearDimHover() {
  if (!dimHover) return;
  const pe = pageEls.get(dimHover.pid); dimHover = null;
  if (pe && !act) clearLive(pe);
}
function onDimHover(e) {
  if (e.pointerType !== 'pen' || e.buttons || act || prefs.tool !== 'pen' || !prefs.dim || S.dimPending || !S.note) return clearDimHover();
  const p = pageAt(e.clientX, e.clientY); if (!p) return clearDimHover();
  const pe = pageEls.get(p.id), k = pe.el.getBoundingClientRect().width / p.w;
  const [x, y] = toPage(p, e.clientX, e.clientY), h = dimHoverAt(p, x, y, k), key = h ? JSON.stringify(h) : '';
  if (dimHover && dimHover.pid === p.id && dimHover.key === key) return;
  clearDimHover(); if (!h) return;
  dimHover = { pid: p.id, key };
  const ctx = prepLive(pe, p);
  ctx.save(); ctx.strokeStyle = ctx.fillStyle = '#e0337a';
  if (h.circ) {
    const c = h.circ;
    ctx.globalAlpha = 0.35; ctx.lineWidth = 7 / k; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(c.cx, c.cy, c.r, Math.min(c.a0, c.a1), Math.max(c.a0, c.a1)); ctx.stroke();
    ctx.globalAlpha = 1; ctx.beginPath(); ctx.arc(c.cx, c.cy, 4 / k, 0, Math.PI * 2); ctx.fill();
    const fs = 12 / k, t = dimLabel({ x1: 0, y1: 0, x2: c.r, y2: 0, rad: true, scale: prefs.dimScale || 50, unit: prefs.dimUnit ?? 'm', dec: prefs.dimDec ?? 2 }) + ' – antippen';
    ctx.font = `600 ${fs}px ${FONT}`; ctx.textBaseline = 'bottom';
    const tw = ctx.measureText(t).width, mx = c.cx, my = c.cy - 10 / k;
    ctx.fillStyle = 'rgba(28,35,33,.85)'; ctx.fillRect(mx - tw / 2 - 5 / k, my - fs - 4 / k, tw + 10 / k, fs + 7 / k);
    ctx.fillStyle = '#fff'; ctx.fillText(t, mx - tw / 2, my);
  } else if (h.seg) {
    const [[x1, y1], [x2, y2]] = h.seg;
    ctx.globalAlpha = 0.35; ctx.lineWidth = 7 / k; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    ctx.globalAlpha = 1; ctx.lineWidth = 1.5 / k;
    for (const [px, py] of h.seg) { ctx.beginPath(); ctx.arc(px, py, 4 / k, 0, Math.PI * 2); ctx.stroke(); }
    const fs = 12 / k, t = prefs.dimOrtho === 'ang' ? (S.angFirst ? '2. Linie antippen' : '1. Linie für den Winkel antippen') : dimLabel({ x1, y1, x2, y2, ortho: prefs.dimOrtho || undefined, scale: prefs.dimScale || 50, unit: prefs.dimUnit ?? 'm', dec: prefs.dimDec ?? 2 }) + ' – antippen';
    ctx.font = `600 ${fs}px ${FONT}`; ctx.textBaseline = 'bottom';
    const tw = ctx.measureText(t).width, mx = (x1 + x2) / 2, my = (y1 + y2) / 2 - 10 / k;
    ctx.fillStyle = 'rgba(28,35,33,.85)'; ctx.fillRect(mx - tw / 2 - 5 / k, my - fs - 4 / k, tw + 10 / k, fs + 7 / k);
    ctx.fillStyle = '#fff'; ctx.fillText(t, mx - tw / 2, my);
  } else {
    ctx.lineWidth = 2 / k; ctx.beginPath(); ctx.arc(h.corner[0], h.corner[1], 7 / k, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.restore();
}
wrap.addEventListener('pointermove', onDimHover);
wrap.addEventListener('pointerleave', clearDimHover);
function dimFromRecog(a) {
  const r = a.recog, pen = prefs.sizes.pen || 1.5;
  return { t: 'shape', id: a.dimId ||= uid(), kind: 'dim', x1: +r.x1.toFixed(2), y1: +r.y1.toFixed(2), x2: +r.x2.toFixed(2), y2: +r.y2.toFixed(2),
    color: prefs.color, size: +Math.max(0.6, Math.min(pen, 2) * 0.6).toFixed(2), fs: +Math.max(8, prefs.textSize * 0.75).toFixed(1),
    scale: prefs.dimScale || 50, unit: prefs.dimUnit ?? 'm', dec: prefs.dimDec ?? 2, ...(a.radDim ? { rad: true } : prefs.dimOrtho === 'h' || prefs.dimOrtho === 'v' ? { ortho: prefs.dimOrtho } : {}) };
}
/* Beim Ziehen einer Geraden: Winkel zur Waagerechten und Länge neben dem Linienende anzeigen */
function drawLineInfo(ctx, x1, y1, x2, y2, k) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (len * k < 8) return;
  let deg = Math.round(Math.atan2(y1 - y2, x2 - x1) * 180 / Math.PI); if (deg < 0) deg += 360;
  const text = `${deg}°  ·  ${(len / 72 * 2.54).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} cm`;
  const fs = 13 / k, pad = 6 / k;
  ctx.save();
  ctx.font = `600 ${fs}px ${FONT}`; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 2 * pad, h = fs + 2 * pad;
  const [bx, by] = badgePos(ctx, x2, y2, w, h, k);
  ctx.fillStyle = 'rgba(28,35,33,.88)'; ctx.beginPath(); ctx.roundRect(bx, by, w, h, 6 / k); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.fillText(text, bx + pad, by + h / 2);
  ctx.restore();
}
/* Sichtbarer Bereich der Live-Ebene in Seitenkoordinaten (sie deckt nur den gerade sichtbaren Ausschnitt ab) */
function liveBounds(ctx) {
  const t = ctx.getTransform();
  return { x0: -t.e / t.a, y0: -t.f / t.d, x1: (ctx.canvas.width - t.e) / t.a, y1: (ctx.canvas.height - t.f) / t.d };
}
/* Schild (w×h) neben den Punkt (x, y) setzen: bevorzugt rechts oberhalb; ist dort kein Platz im sichtbaren
   Ausschnitt, auf die andere Seite wechseln und notfalls an den Rand des Ausschnitts schieben */
function badgePos(ctx, x, y, w, h, k) {
  const v = liveBounds(ctx), gap = 14 / k, m = 6 / k;
  let bx = x + gap, by = y - h - gap;
  if (bx + w > v.x1 - m) bx = x - gap - w;          // rechts kein Platz → links vom Punkt
  if (by < v.y0 + m) by = y + gap;                  // oben kein Platz → unterhalb
  return [clamp(bx, v.x0 + m, Math.max(v.x0 + m, v.x1 - w - m)), clamp(by, v.y0 + m, Math.max(v.y0 + m, v.y1 - h - m))];
}
function addPts(e) {
  const it = act.item, ctx = act.ctx, k = act.k;
  if (act.recog) {
    // Nach dem Erkennen folgt das Linienende weiter dem Stift
    const r = act.recog;
    if (r.kind === 'line' || r.kind === 'markerLine') {
      const [x, y] = toPageA(e.clientX, e.clientY);
      if (act.dimMode) { const [fx, fy, h] = fangAt(act, x, y); act.fB = h; [r.x2, r.y2] = h ? [fx, fy] : snapLine(r.x1, r.y1, x, y); }
      else if (act.barMode) {
        const [fx, fy, h] = barEnd(act, r.x1, r.y1, x, y); act.fB = h; act.gx = [x, y]; [r.x2, r.y2] = [fx, fy];
      }
      else [r.x2, r.y2] = snapLine(r.x1, r.y1, x, y);
      drawRecog(act);
    }
    return;
  }
  const evs = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
  const al = it.tool === 'cover' ? 1 : SMOOTH_ALPHA[prefs.smoothing] ?? 1;
  for (const ev of evs) {
    let [x, y] = toPageA(ev.clientX, ev.clientY);
    let pr = ev.pointerType === 'pen' ? (ev.pressure > 0 ? ev.pressure : (it.pts.length ? it.pts[it.pts.length - 1][2] : 0.15)) : 0.5;
    if (al < 1) {
      // Stabilisierung: die Strichspitze folgt dem Stift weich nach und filtert Zittern heraus
      act.raw = [x, y, pr];
      if (act.sm) {
        x = act.sm[0] + (x - act.sm[0]) * al; y = act.sm[1] + (y - act.sm[1]) * al;
        pr = act.sm[2] + (pr - act.sm[2]) * Math.min(1, al * 1.5);
      }
      act.sm = [x, y, pr];
    }
    const last = it.pts[it.pts.length - 1];
    if (last && Math.hypot(x - last[0], y - last[1]) < 0.7 / k) continue;
    it.pts.push([+x.toFixed(2), +y.toFixed(2), +pr.toFixed(2)]);
    if (it.tool === 'pen' && (penStyle(it).grain || it.dash)) {
      // Bleistift und gestrichelte Striche: einmal pro Bildschirmbild den ganzen Strich neu zeichnen (wie er am Ende aussieht)
      const a = act;
      if (!a.pencilRaf) a.pencilRaf = requestAnimationFrame(() => {
        a.pencilRaf = 0;
        if (a.recog || act !== a) return;            // Strich schon fertig oder in eine Form umgewandelt
        a.ctx.clearRect(0, 0, a.p.w, a.p.h); drawStroke(a.ctx, a.item);
      });
    } else if (it.tool === 'pen') {
      const st = penStyle(it), a = last ? Math.atan2(y - last[1], x - last[0]) : 0;
      ctx.strokeStyle = ctx.fillStyle = penPaint(ctx, it, st, pr); ctx.lineCap = 'round';
      if (last) { ctx.lineWidth = st.w(it.size, pr, a); ctx.beginPath(); ctx.moveTo(last[0], last[1]); ctx.lineTo(x, y); ctx.stroke(); }
      else { ctx.beginPath(); ctx.arc(x, y, st.w(it.size, pr, a) / 2, 0, 7); ctx.fill(); }
    }
  }
  if (it.tool === 'marker') {
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    const snap = snapRects(act);
    if (snap) snap.forEach(s => drawStroke(ctx, s)); else drawStroke(ctx, it);
  }
  const last = it.pts[it.pts.length - 1];
  if (it.tool === 'cover') {
    ctx.clearRect(0, 0, act.p.w, act.p.h); drawStroke(ctx, it);
    if (last) { ctx.save(); ctx.strokeStyle = '#2f5d50'; ctx.lineWidth = 1.2 / k; ctx.beginPath(); ctx.arc(last[0], last[1], it.size / 2, 0, 7); ctx.stroke(); ctx.restore(); }
    return;
  }
  if (last) holdCheck(last[0], last[1]);
}
/* ---------------- Textmarker an PDF-Text einrasten ----------------
   Die Textzeilen einer PDF-Seite kommen aus pdf.js (getTextContent). Ein Markerstrich, der auf Text beginnt,
   wird wie eine Textauswahl behandelt: vom Startzeichen bis zum Endzeichen, über mehrere Zeilen hinweg. */
function pdfLines(p) {
  const cache = S.pdf._lines ||= new Map();
  if (!cache.has(p.pdf)) cache.set(p.pdf, loadPdfLines(S.pdf, p.pdf));
  return cache.get(p.pdf);
}
async function loadPdfLines(doc, idx) {
  const page = await doc.getPage(idx + 1), vp = page.getViewport({ scale: 1 }), tc = await page.getTextContent();
  const boxes = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim() || !it.width) continue;
    const m = pdfjsLib.Util.transform(vp.transform, it.transform);
    if (Math.abs(m[1]) > 0.01 * Math.abs(m[0]) || Math.abs(m[2]) > 0.01 * Math.abs(m[3])) continue;   // nur waagerechter Text
    const h = Math.abs(m[3]); if (h < 2) continue;
    const xa = m[4], xb = m[4] + Math.sign(m[0]) * it.width, up = m[3] < 0;
    boxes.push({ left: Math.min(xa, xb), right: Math.max(xa, xb), top: m[5] - (up ? 0.82 : 0.22) * h, bottom: m[5] + (up ? 0.22 : 0.82) * h, h, n: it.str.length });
  }
  // zu Zeilen zusammenfassen: gleiche Höhe und nicht zu weit auseinander (zweispaltige Seiten bleiben getrennt)
  boxes.sort((a, b) => (a.top + a.bottom) - (b.top + b.bottom) || a.left - b.left);
  const lines = [];
  for (const b of boxes) {
    const l = lines.find(l => {
      const ov = Math.min(l.bottom, b.bottom) - Math.max(l.top, b.top);
      return ov > 0.5 * Math.min(l.bottom - l.top, b.bottom - b.top) && b.left - l.right < 3 * b.h && l.left - b.right < 3 * b.h;
    });
    if (l) { l.boxes.push(b); l.left = Math.min(l.left, b.left); l.right = Math.max(l.right, b.right); l.top = Math.min(l.top, b.top); l.bottom = Math.max(l.bottom, b.bottom); }
    else lines.push({ left: b.left, right: b.right, top: b.top, bottom: b.bottom, boxes: [b] });
  }
  lines.forEach(l => l.boxes.sort((a, b) => a.left - b.left));
  return lines.sort((a, b) => a.top - b.top || a.left - b.left);
}
function lineAt(lines, x, y) {
  let best = null, bd = Infinity;
  for (const l of lines) {
    const hh = l.bottom - l.top;
    if (x < l.left - hh || x > l.right + hh) continue;
    const d = y < l.top ? l.top - y : y > l.bottom ? y - l.bottom : 0;
    if (d < bd && d <= hh * 0.6) { bd = d; best = l; }
  }
  return best;
}
/* x auf eine Zeichengrenze der Zeile setzen; Zeichenbreite wird je Textstück gleichmäßig angenommen */
function snapX(l, x, end) {
  if (x <= l.left) return l.left;
  if (x >= l.right) return l.right;
  for (let i = 0; i < l.boxes.length; i++) {
    const b = l.boxes[i];
    if (x < b.left) return end ? l.boxes[i - 1].right : b.left;      // in einer Lücke zwischen Wörtern
    if (x <= b.right) {
      const cw = (b.right - b.left) / b.n, k = (x - b.left) / cw;
      return b.left + (end ? Math.ceil(k) : Math.floor(k)) * cw;
    }
  }
  return l.right;
}
function snapRects(a) {
  if (!a.lines || !a.item || a.item.pts.length < 2) return null;
  const P = a.item.pts, s = P[0], e = P[P.length - 1];
  let la = lineAt(a.lines, s[0], s[1]), lb = lineAt(a.lines, e[0], e[1]);
  if (!la || !lb) return null;
  let ia = a.lines.indexOf(la), ib = a.lines.indexOf(lb), xs = s[0], xe = e[0];
  if (ia > ib || (ia === ib && xs > xe)) { [ia, ib] = [ib, ia]; [la, lb] = [lb, la]; [xs, xe] = [xe, xs]; }
  const spanL = Math.min(la.left, lb.left), spanR = Math.max(la.right, lb.right), out = [];
  for (let i = ia; i <= ib; i++) {
    const l = a.lines[i];
    if (i !== ia && i !== ib && (l.right < spanL || l.left > spanR)) continue;   // Zeilen aus der Nachbarspalte überspringen
    const x0 = i === ia ? snapX(l, xs, false) : l.left, x1 = i === ib ? snapX(l, xe, true) : l.right;
    if (x1 - x0 < 1) continue;
    const yc = +((l.top + l.bottom) / 2).toFixed(2);
    out.push({ ...a.item, id: uid(), cap: 'butt', size: +(l.bottom - l.top).toFixed(2), pts: [[+x0.toFixed(2), yc, .5], [+x1.toFixed(2), yc, .5]] });
  }
  return out.length ? out : null;
}

/* Kritzeln zum Löschen: schnelles Hin-und-her über Geschriebenem löscht, was darunter liegt.
   Erkannt wird ein Zickzack mit mindestens vier langen Richtungswechseln; liegt nichts darunter, bleibt der Strich. */
function scribbleErase(a) {
  if (prefs.scribble === false) return false;
  const P = a.item.pts, n = P.length;
  if (n < 12) return false;
  const b = bbox(a.item);
  const zigzag = ax => {
    const span = ax ? b.h : b.w;
    if (span * a.k < 24) return 0;
    let runs = 0, start = P[0][ax], dir = 0, ext = P[0][ax];
    for (let i = 1; i < n; i++) {
      const v = P[i][ax];
      if (!dir) { if (Math.abs(v - start) > span * 0.15) { dir = Math.sign(v - start); ext = v; } continue; }
      if ((v - ext) * dir > 0) ext = v;
      else if ((ext - v) * dir > span * 0.3) {           // deutliche Umkehr: Lauf zählen, wenn er lang genug war
        if (Math.abs(ext - start) > span * 0.5) runs++;
        start = ext; ext = v; dir = -dir;
      }
    }
    if (Math.abs(ext - start) > span * 0.5) runs++;
    return runs;
  };
  if (Math.max(zigzag(0), zigzag(1)) < 5) return false;
  const p = a.p, pad = 2;
  const inside = (x, y) => x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
  // Kreuzt das Kritzeln ein Element mehrfach, ist es gemeint – auch wenn es weit über den Kritzelbereich hinausreicht
  // (z. B. eine lange gerade Linie, über deren Mitte gekritzelt wird)
  const cross = (a1, a2, b1, b2) => {
    const d = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    return d(a1, a2, b1) * d(a1, a2, b2) <= 0 && d(b1, b2, a1) * d(b1, b2, a2) <= 0;     // Berühren zählt mit
  };
  const crossings = line => {
    let k = 0;
    for (let i = 1; i < line.length; i++) for (let j = 1; j < n; j++) if (cross(line[i - 1], line[i], P[j - 1], P[j]) && ++k >= 3) return k;
    return k;
  };
  const hit = it => {
    if (it.t !== 'stroke' && it.t !== 'shape') return false;
    if (!overlaps(bbox(it), b)) return false;
    if (it.t === 'stroke') {
      const k = it.pts.filter(q => inside(q[0], q[1])).length;
      if (k >= Math.max(1, it.pts.length * 0.4)) return true;
      if (it.pts.length === 1) return false;
    } else {
      const s = bbox(it);
      if (inside(s.x + s.w / 2, s.y + s.h / 2) && s.w <= b.w * 1.3 && s.h <= b.h * 1.3) return true;
    }
    return crossings(it.t === 'stroke' ? it.pts : shapeOutline(it)) >= 3;
  };
  const keep = p.items.filter(it => !hit(it));
  if (keep.length === p.items.length) return false;
  p.items = keep;
  navigator.vibrate?.(10);
  return true;
}
/* Abdecken malt in der Papierfarbe der Seite (PDF-Seiten: weiß) */
const coverColor = p => (p.pdf == null && p.paper) || '#ffffff';
/* Glätten: 0 = aus, 1 = mittel, 2 = stark */
const SMOOTH_ALPHA = [1, 0.5, 0.22];
function smoothStroke(a) {
  const lvl = prefs.smoothing ?? 0, it = a.item;
  if (!lvl || it.tool === 'cover' || it.pts.length < 3) return;
  // bis zur echten Stiftposition nachziehen, dann mehrfach mitteln (Endpunkte bleiben fest)
  if (a.raw) {
    const l = it.pts[it.pts.length - 1];
    if (Math.hypot(a.raw[0] - l[0], a.raw[1] - l[1]) > 0.5) it.pts.push([+a.raw[0].toFixed(2), +a.raw[1].toFixed(2), +l[2].toFixed(2)]);
  }
  let P = it.pts;
  for (let k = 0; k < (lvl === 1 ? 2 : 7); k++) {
    P = P.map((p, i) => (i === 0 || i === P.length - 1) ? p
      : [0, 1, 2].map(j => +((P[i - 1][j] + 2 * p[j] + P[i + 1][j]) / 4).toFixed(2)));
  }
  it.pts = P;
}
function drawEraser(x, y) {
  const ctx = act.ctx; ctx.clearRect(0, 0, act.p.w, act.p.h);
  ctx.save(); ctx.strokeStyle = '#2f5d50'; ctx.lineWidth = 1.2 / act.k; ctx.fillStyle = 'rgba(47,93,80,.08)';
  ctx.beginPath(); ctx.arc(x, y, prefs.sizes.eraser / 2 / act.k, 0, 7); ctx.fill(); ctx.stroke(); ctx.restore();
}
/* ---------------- Zauberstift (Stil ändern durch Überfahren) ----------------
   Farbe und Strichstärke werden vorher eingestellt; alles, was der Stift berührt, übernimmt sie.
   Schalter „Farbe“ / „Stärke“ legen fest, was übertragen wird. Fotos und Abdecken bleiben unverändert. */
function restyleItem(it) {
  // Farbe und Stärke werden immer zusammen übertragen (Wunsch: ein Zug ändert beides)
  const col = prefs.color, w = prefs.sizes.restyle;
  if (it.t === 'img' && !isFormula(it)) return null;
  if (it.tool === 'cover') return null;
  const c = { ...it };
  if (c.t === 'table') {
    if (!col || c.color === col) return null;
    if (c.ftex) c.ftex = Object.fromEntries(Object.entries(c.ftex).map(([k, f]) => [k, cellFmt(c, ...k.split(',').map(Number)).fc ? f : { ...f, src: f.src.split(encodeURIComponent(`"${c.color}"`)).join(encodeURIComponent(`"${col}"`)) }]));
    c.color = col; return c;
  }
  if (col && c.color !== col) {
    if (isFormula(c)) {
      const i = c.src.indexOf(',') + 1, svg = decodeURIComponent(c.src.slice(i));
      c.src = c.src.slice(0, i) + encodeURIComponent(svg.split(`"${c.color}"`).join(`"${col}"`));
    }
    c.color = col;
    if (c.fill) c.fill = fillFor(col, c.fillMode || 2);
  }
  // Stärke nur bei Stiftstrichen und Formen (Marker und Text haben eigene Größen)
  if (w && ((c.t === 'stroke' && c.tool === 'pen') || c.t === 'shape') && c.size !== w) c.size = w;
  return c.color !== it.color || c.size !== it.size ? c : null;
}
function restyleAt(x, y) {
  const p = act.p, r = 3.5 / act.k;                       // feine Spitze (Radius 3,5 Bildschirm-Pixel)
  const lx = act.ex ?? x, ly = act.ey ?? y, steps = Math.max(1, Math.ceil(Math.hypot(x - lx, y - ly) / (r * 0.7)));
  act.ex = x; act.ey = y;
  // Spur des Zauberstifts andeuten
  const ctx = act.ctx;
  ctx.save(); ctx.strokeStyle = 'rgba(47,93,80,.35)'; ctx.lineWidth = 2 * r; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(x, y); ctx.stroke(); ctx.restore();
  let box = null;
  for (let s = 1; s <= steps; s++) {
    const ex = lx + (x - lx) * s / steps, ey = ly + (y - ly) * s / steps;
    p.items = p.items.map(it => {
      if (act.done.has(it.id) || !hitItem(it, ex, ey, r)) return it;
      act.done.add(it.id);
      const c = restyleItem(it); if (!c) return it;
      const b = unionBox([bbox(it), bbox(c)]);
      box = box ? unionBox([box, b]) : b;
      return c;
    });
  }
  if (box) { act.changed = true; renderRegionSoon(act.pe, p, box); if (p.items.some(i => i.t === 'text' && act.done.has(i.id))) renderText(act.pe, p); }
}
function eraseAt(x, y) {
  const p = act.p, r = prefs.sizes.eraser / 2 / act.k;
  // Zwischenpositionen ergänzen, damit schnelle Bewegungen nichts überspringen
  const lx = act.ex ?? x, ly = act.ey ?? y, steps = Math.max(1, Math.ceil(Math.hypot(x - lx, y - ly) / (r * 0.5)));
  act.ex = x; act.ey = y;
  let changed = false, box = null;
  for (let s = 1; s <= steps; s++) {
    const ex = lx + (x - lx) * s / steps, ey = ly + (y - ly) * s / steps;
    const out = [];
    for (const it of p.items) {
      if (isExp(it) && hitItem(it, ex, ey, r)) { changed = true; const hb = bbox(it); box = box ? unionBox([box, hb]) : hb; continue; }   // System wird als Ganzes radiert
      if (it.t !== 'stroke' && it.t !== 'shape') { out.push(it); continue; }
      // reine Füllflächen (Rand ohne Linie) bleiben beim Bereichsradierer stehen – löschen mit „Ganze Striche“ oder Lasso
      if (prefs.emode !== 'stroke' && it.t === 'shape' && it.noStroke && closedShape(it) && (it.fill || it.hatch)) { out.push(it); continue; }
      if (!hitItem(it, ex, ey, r)) { out.push(it); continue; }
      changed = true;
      // betroffener Bereich: beim ganzen Strich dessen Fläche, beim Bereichsradierer nur der Radierkreis
      const hb = (prefs.emode === 'stroke' || it.t === 'shape') ? bbox(it) : { x: ex - r - it.size * 2, y: ey - r - it.size * 2, w: 2 * r + it.size * 4, h: 2 * r + it.size * 4 };
      box = box ? unionBox([box, hb]) : hb;
      if (prefs.emode === 'stroke') continue;
      // Bereichsradierer: Formen werden zu Linienzügen, die Füllung verschwindet nur, wenn sie berührt wird
      const parts = it.t === 'shape' ? shapeToStrokes(it) : [it];
      for (const pa of parts) {
        if (pa.t === 'shape') { if (closedShape(it) || !hitItem(pa, ex, ey, r)) out.push(pa); continue; }   // Füllung behalten
        if (it.t === 'shape') box = unionBox([box, bbox(pa)]);
        if (!hitItem(pa, ex, ey, r)) { out.push(pa); continue; }
        // Strich an der Radierstelle auftrennen (weit auseinanderliegende Punkte vorher verfeinern)
        const rr = r + penMaxW(pa) / 2 * 0.5;
        const segs = []; let cur = [];
        const dp = densify(pa.pts, Math.max(0.5, r / 3));
        // Verlauf bzw. Strichelung verschiebt sich: ganz neu malen
        if (pa.dash || dp.length !== pa.pts.length) box = unionBox([box, bbox(pa)]);
        for (const pt of dp) {
          if (Math.hypot(pt[0] - ex, pt[1] - ey) < rr) { if (cur.length) segs.push(cur); cur = []; }
          else cur.push(pt);
        }
        if (cur.length) segs.push(cur);
        segs.forEach((pts, i) => out.push({ ...pa, id: i ? uid() : pa.id, pts }));
      }
    }
    p.items = out;
  }
  if (changed) { act.changed = true; renderRegionSoon(act.pe, p, box); }
}
function moveAct(e) {
  if (act.tool === 'btnErase') return btnEraseMove(e);
  const nr = act.pe.el.getBoundingClientRect();
  if (Math.abs(nr.left - act.rect.left) > 0.5 || Math.abs(nr.top - act.rect.top) > 0.5 || Math.abs(nr.width - act.rect.width) > 0.5) {
    act.rect = nr; act.k = nr.width / act.p.w;
    if (act.ctx) {
      act.ctx = prepLive(act.pe, act.p);
      if (act.item && act.item.pts?.length && !act.recog) { if (act.item.tool === 'pen' && penStyle(act.item).grain) drawPencil(act.ctx, act.item); else drawStroke(act.ctx, act.item); }
    }
  }
  const [x, y] = toPageA(e.clientX, e.clientY);
  if (act.lp) return;                                     // „Einfügen“ wird angeboten: Bewegung ignorieren
  if (act.lpT && Math.hypot(x - act.x0, y - act.y0) * act.k > 8) { clearTimeout(act.lpT); act.lpT = 0; }
  act.x = x; act.y = y;
  // Seitentaste erst während des Schreibens gedrückt → ab hier radieren
  if ((act.tool === 'pen' || act.tool === 'marker') && penButton(e)) {
    clearTimeout(act.hold?.t);
    if (act.item.pts.length && !act.recog) addStrokes(act.pe, act.p, [act.item]);
    act.tool = 'eraser'; act.recog = null;
    if (prefs.emode === 'cover') {
      act.tool = 'cover';
      act.item = { t: 'stroke', id: uid(), tool: 'cover', color: coverColor(act.p), size: +(prefs.sizes.eraser / act.k).toFixed(2), pts: [] };
    }
  }
  const t = act.tool, ctx = act.ctx;
  if (t === 'pen' || t === 'marker' || t === 'cover') addPts(e);
  else if (t === 'eraser') { eraseAt(x, y); drawEraser(x, y); }
  else if (t === 'restyle') restyleAt(x, y);
  else if (t === 'dimOffset') {
    const d = act.dim, { nx, ny } = dimPts(d), p = act.p;
    const sn = d.rad || d.ang ? { off: 0 } : snapDimOff(p, d, +(act.off0 + (x - act.x0) * nx + (y - act.y0) * ny).toFixed(2), act.k), off = sn.off;
    if (act.ctx) { act.ctx.clearRect(0, 0, p.w, p.h); if (sn.o) drawDimSnap(act.ctx, { ...d, off }, sn.o, act.k); }
    const rr = Math.hypot(d.x2 - d.x1, d.y2 - d.y1), an = Math.atan2(y - d.y1, x - d.x1);
    const nd = d.ang ? { ...d, x2: +x.toFixed(2), y2: +y.toFixed(2) } : d.rad ? { ...d, x2: +(d.x1 + rr * Math.cos(an)).toFixed(2), y2: +(d.y1 + rr * Math.sin(an)).toFixed(2) } : { ...d, off }, old = act.cur || d;
    p.items = p.items.map(i => i.id === d.id ? nd : i);
    act.cur = nd; renderRegionSoon(act.pe, p, unionBox([bbox(old), bbox(nd)]));
  }
  else if (t === 'lasso') {
    // Rechteck: nach rechts gezogen = nur vollständig Eingeschlossenes, nach links = alles Berührte (wie im CAD)
    if (act.lm === 'rect') { const { x0, y0 } = act; act.poly = [[x0, y0], [x, y0], [x, y], [x0, y]]; act.rtouch = x < x0; }
    else act.poly.push([x, y]);
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    const touch = act.lm === 'rect' ? act.rtouch : lassoTouch(act.poly);
    // violett = nur vollständig Umfahrenes (im Uhrzeigersinn), gelb = alles Berührte (gegen den Uhrzeigersinn)
    ctx.save(); ctx.setLineDash([6 / act.k, 4 / act.k]); ctx.strokeStyle = touch ? '#e0a800' : '#8a3ffc'; ctx.lineWidth = 2.5 / act.k;
    ctx.fillStyle = touch ? 'rgba(255,200,0,.16)' : 'rgba(138,63,252,.10)'; ctx.beginPath();
    act.poly.forEach(([a, b], i) => i ? ctx.lineTo(a, b) : ctx.moveTo(a, b));
    ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
  } else if (t === 'shape' && act.pl) {
    act.plCur = polyPoint(act, x, y); drawPolyLive(act, act.plCur);
  } else if (t === 'shape' && act.cmp) {
    compassMove(act);
  } else if (t === 'stamp') {
    stampPreview(act);
  } else if (t === 'shape') {
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    const sh = shapeFromAct(); drawShape(ctx, sh);
    if (sh.kind === 'line' || sh.kind === 'arrow') drawLineInfo(ctx, sh.x1, sh.y1, sh.x2, sh.y2, act.k);
    else if (sh.kind === 'rect' || sh.kind === 'ellipse') drawBoxInfo(ctx, sh, act.k);
  } else if (t === 'move') {
    act.lcx = e.clientX; act.lcy = e.clientY;
    // am oberen/unteren Rand automatisch weiterscrollen, damit man auch zu Seiten außerhalb des Bildes ziehen kann
    const wr = wrap.getBoundingClientRect(), edge = 70, cy = e.clientY;
    act.asv = cy < wr.top + edge ? -(wr.top + edge - cy) * 0.35 : cy > wr.bottom - edge ? (cy - (wr.bottom - edge)) * 0.35 : 0;
    if (act.asv && !asRaf) asRaf = requestAnimationFrame(autoScrollTick);
    moveSelTo(e.clientX, e.clientY);
  } else if (t === 'scale' && act.axis) {
    // Seitengriff (alle vier Seiten): nur Breite (x) bzw. nur Höhe (y), gegenüberliegende Kante bleibt stehen
    const { ax, ay } = act;
    // Nenner mit Vorzeichen (links/oben ist er negativ), aber nie fast 0
    const den = v => Math.sign(v || 1) * Math.max(1, Math.abs(v));
    const b0 = origBox(act), thr = 7 / act.k, gd = guidesOn() && getGuides(act);
    if (act.axis === 'x') {
      let f = Math.max(0.05, (x - ax) / den(act.x0 - ax));
      const e0 = Math.abs(b0.x - ax) < 1e-6 ? b0.x + b0.w : b0.x, g = gd && bestSnap([ax + (e0 - ax) * f], gd.xs, thr);
      if (g) f = Math.max(0.05, (g.t.v - ax) / den(e0 - ax));
      if (gd) { const l = Math.min(ax, ax + (e0 - ax) * f); drawGuides(act, { x: l, y: b0.y, w: Math.abs(e0 - ax) * f, h: b0.h }, g, null); }
      applySel((a, b) => [ax + (a - ax) * f, b], 1, 0, f, 1);
    } else {
      let f = Math.max(0.05, (y - ay) / den(act.y0 - ay));
      const e0 = Math.abs(b0.y - ay) < 1e-6 ? b0.y + b0.h : b0.y, g = gd && bestSnap([ay + (e0 - ay) * f], gd.ys, thr);
      if (g) f = Math.max(0.05, (g.t.v - ay) / den(e0 - ay));
      if (gd) { const t = Math.min(ay, ay + (e0 - ay) * f); drawGuides(act, { x: b0.x, y: t, w: b0.w, h: Math.abs(e0 - ay) * f }, null, g); }
      applySel((a, b) => [a, ay + (b - ay) * f], 1, 0, 1, f);
    }
  } else if (t === 'scale') {
    const { ax, ay } = act; let f = Math.max(0.08, Math.hypot(x - ax, y - ay) / act.d0);
    if (guidesOn()) {
      const b0 = origBox(act), gd = getGuides(act), thr = 7 / act.k;
      const ex0 = Math.abs(b0.x - ax) < 1e-6 ? b0.x + b0.w : b0.x, ey0 = Math.abs(b0.y - ay) < 1e-6 ? b0.y + b0.h : b0.y;
      const gx = bestSnap([ax + (ex0 - ax) * f], gd.xs, thr), gy = bestSnap([ay + (ey0 - ay) * f], gd.ys, thr);
      const use = gx && (!gy || Math.abs(gx.d) <= Math.abs(gy.d)) ? 'x' : gy ? 'y' : null;
      if (use === 'x' && Math.abs(ex0 - ax) > 1) f = Math.max(0.08, (gx.t.v - ax) / (ex0 - ax));
      if (use === 'y' && Math.abs(ey0 - ay) > 1) f = Math.max(0.08, (gy.t.v - ay) / (ey0 - ay));
      const nx = [ax, ax + (ex0 - ax) * f], ny = [ay, ay + (ey0 - ay) * f];
      drawGuides(act, { x: Math.min(...nx), y: Math.min(...ny), w: Math.abs(nx[1] - nx[0]), h: Math.abs(ny[1] - ny[0]) }, use === 'x' ? gx : null, use === 'y' ? gy : null);
    }
    applySel((a, b) => [ax + (a - ax) * f, ay + (b - ay) * f], f);
  } else if (t === 'loadEdit') {
    const src = [...act.orig.values()][0], i = act.end, g = loadGeom(src);
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    let it;
    if (i <= 2) {
      const o = 3 - i; let [nx, ny, hit] = fangAt(act, x, y, act.orig);
      if (!hit) [nx, ny] = snapLine(src['x' + o], src['y' + o], x, y);
      if (Math.hypot(nx - src['x' + o], ny - src['y' + o]) < 4) return;
      it = { ...src, ['x' + i]: +nx.toFixed(2), ['y' + i]: +ny.toFixed(2) };
      if (hit) drawFang(ctx, act, [[nx, ny]]);
    } else {
      const bx = i === 3 ? src.x1 : src.x2, by = i === 3 ? src.y1 : src.y2, other = i === 3 ? src.h2 : src.h1;
      let h = Math.max(0, (x - bx) * g.nx + (y - by) * g.ny);
      if (Math.abs(h - other) * act.k < 9) h = other; else if (h * act.k < 8) h = 0;          // gleiche Höhe / null einrasten
      it = { ...src, [i === 3 ? 'h1' : 'h2']: +h.toFixed(2) };
    }
    applySel(null, 1, 0, 1, 1, it);
  } else if (t === 'nodeMove') {
    // Knoten ziehen: Balken und Lager gehen mit, verknüpfte Maße wachsen mit; rastet wie der Linienzug ein
    if (!act.nmMoved && Math.hypot(x - act.x0, y - act.y0) * act.k < 6) return;
    act.nmMoved = true;
    const src = [...act.orig.values()][0], k0 = act.end, nbs = sysNbs(src, k0), nb = nbs[0] ? [nbs[0].x, nbs[0].y] : null;
    const own = src.nodes.find(n => n.k !== k0 && Math.hypot(n.x - x, n.y - y) * act.k < 11);
    let [nx, ny, hit] = own ? [own.x, own.y, true] : fangAt(act, x, y, act.orig);
    act.align = null;
    const gs = !hit && gridSnap(x, y); if (gs) [nx, ny] = gs;
    if (!hit && !gs && nb) {
      [nx, ny] = snapLine(nb[0], nb[1], x, y);
      const tr = alignTrack(act, nb, [nx, ny], (nx !== x || ny !== y) ? [nx, ny] : null, [...src.nodes.filter(n => n.k !== k0).map(n => [n.x, n.y]), ...(act.fp ||= fangPoints(act.p, act.orig))]);
      if (tr) { [nx, ny] = tr.pt; act.align = tr.guides; }
    }
    const ns = { ...src, nodes: src.nodes.map(n => n.k === k0 ? { ...n, x: +nx.toFixed(2), y: +ny.toFixed(2) } : n) }, p = act.p;
    const olds = p.items.filter(i => i.id === ns.id || dimLinked(i, ns.sk));
    p.items = p.items.map(i => i.id === ns.id ? ns : dimLinked(i, ns.sk) ? placeDim(i, ns) : i);
    const now = unionBox(p.items.filter(i => i.id === ns.id || dimLinked(i, ns.sk)).map(bbox));
    renderRegionSoon(act.pe, p, unionBox([now, ...(act.lastBox ? [act.lastBox] : []), ...olds.map(bbox)])); act.lastBox = now;
    const pe = act.pe; if (!pe.selRaf) pe.selRaf = requestAnimationFrame(() => { pe.selRaf = 0; renderSel(); });
    ctx.clearRect(0, 0, p.w, p.h);
    if (nb) drawLineInfo(ctx, nb[0], nb[1], nx, ny, act.k);
    if (gs) drawGrid(ctx, act, x, y);
    if (hit) drawFang(ctx, act, [[nx, ny]]); else drawAlign(ctx, act.align, [nx, ny], act.k);
  } else if (t === 'ptMove') {
    // Eckpunkt ziehen: rastet an Punkten ein, sonst waagerecht/45° oder parallel/rechtwinklig zum Nachbarpunkt
    const i = act.end, src = [...act.orig.values()][0], P = src.pts, n = P.length, closed = src.kind === 'poly';
    const nb = i > 0 ? P[i - 1] : closed ? P[n - 1] : P[1];
    let [nx, ny, hit] = fangAt(act, x, y, act.orig), hint = null;
    if (!hit && nb) {
      const own = []; for (let j = 1; j < n; j++) if (j !== i && j - 1 !== i) own.push([P[j - 1][0], P[j - 1][1], P[j][0], P[j][1]]);
      hint = dirSnap(act, nb, x, y, own, act.orig);
      [nx, ny] = hint ? hint.pt : snapLine(nb[0], nb[1], x, y);
      const tr = alignTrack(act, nb, [nx, ny], (hint || nx !== x || ny !== y) ? [nx, ny] : null, [...P.filter((q, j) => j !== i), ...(act.fp ||= fangPoints(act.p, act.orig))]);
      if (tr) { [nx, ny] = tr.pt; act.align = tr.guides; if (hint) hint = tr.keepDir ? { ...hint, pt: tr.pt } : null; } else act.align = null;
    }
    const pts = P.map((q, j) => j === i ? (q.length > 2 ? [+nx.toFixed(2), +ny.toFixed(2), q[2]] : [+nx.toFixed(2), +ny.toFixed(2)]) : q);
    applySel(null, 1, 0, 1, 1, { ...src, pts });
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    if (nb) drawLineInfo(ctx, nb[0], nb[1], nx, ny, act.k);
    if (hit) drawFang(ctx, act, [[nx, ny]]);
    drawDirHint(ctx, hint, act.k);
    if (!hit) drawAlign(ctx, act.align, [nx, ny], act.k);
  } else if (t === 'lineEnd') {
    // Linienende ziehen: das andere Ende bleibt stehen, rastet bei 0°/45°/90° ein
    const i = act.end, src = [...act.orig.values()][0];
    if (i === 3) {   // Maßlinie parallel verschieben
      const { nx: qx, ny: qy } = dimPts(src), sn = snapDimOff(act.p, src, +((x - src.x1) * qx + (y - src.y1) * qy).toFixed(2), act.k), off = sn.off;
      applySel(null, 1, 0, 1, 1, { ...src, off }); ctx.clearRect(0, 0, act.p.w, act.p.h);
      if (sn.o) drawDimSnap(ctx, { ...src, off }, sn.o, act.k);
      return;
    }
    const o = 3 - i;
    let [nx, ny] = snapLine(src['x' + o], src['y' + o], x, y);
    if (src.kind === 'dim') { const [fx, fy, h] = fangAt(act, x, y, act.orig); if (h) [nx, ny] = [fx, fy]; }
    const it = { ...src, ['x' + i]: +nx.toFixed(2), ['y' + i]: +ny.toFixed(2) };
    applySel(null, 1, 0, 1, 1, it);
    ctx.clearRect(0, 0, act.p.w, act.p.h);
    drawLineInfo(ctx, it.x1, it.y1, it.x2, it.y2, act.k);
  } else if (t === 'rotate') {
    const { cx, cy } = act;
    let da = Math.atan2(y - cy, x - cx) - act.a0;
    const q = Math.PI / 4, near = Math.round(da / q) * q;
    if (Math.abs(da - near) < 0.05) da = near;            // bei 45°-Schritten einrasten
    const c = Math.cos(da), s = Math.sin(da);
    applySel((a, b) => [cx + (a - cx) * c - (b - cy) * s, cy + (a - cx) * s + (b - cy) * c], 1, da);
  }
}
/* Füllung: 1 = heller Farbton, 2 = volle Farbe */
/* Füllung: 2 = volle Farbe, 1 = 20 % Farbe (durchscheinend, Schrift darunter bleibt sichtbar) */
function fillFor(color, mode) {
  if (mode === 2) return color;
  if (mode !== 1) return null;
  const c = parseColor(color || '');                       // auch Kurzform (#c00) und rgb()
  if (!c) return color;
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},0.2)`;
}
/* ---------------- Zirkel ----------------
   1) Spitze auf den Mittelpunkt setzen und nach außen ziehen: legt den Radius fest (in cm angezeigt).
   2) Danach irgendwo auf dem Kreis ansetzen und herumfahren: die Linie folgt genau dem Kreis.
      Bei Viertel-, Halb-, Dreiviertel- und Vollkreis rastet der Bogen ein.
   Erneut am Mittelpunkt (oder weit außerhalb) ansetzen = Zirkel neu einstellen.
   Ein Bogen wird als gleichmäßige Linie (Stil 'shape') gespeichert: radierbar, verschiebbar, scharf im PDF. */
S.compass = null;
const cmLen = v => (v / 72 * 2.54).toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' cm';
function drawBadge(ctx, x, y, text, k) {
  const fs = 13 / k, pad = 6 / k;
  ctx.save(); ctx.setLineDash([]);
  ctx.font = `600 ${fs}px ${FONT}`; ctx.textBaseline = 'middle';
  const w = ctx.measureText(text).width + 2 * pad, h = fs + 2 * pad;
  const [bx, by] = badgePos(ctx, x, y, w, h, k);
  ctx.fillStyle = 'rgba(28,35,33,.88)'; ctx.beginPath(); ctx.roundRect(bx, by, w, h, 6 / k); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.fillText(text, bx + pad, by + h / 2);
  ctx.restore();
}
function compassStart(a) {
  const c = S.compass, k = a.k;
  const d = c && c.pid === a.p.id ? Math.hypot(a.x0 - c.cx, a.y0 - c.cy) : Infinity;
  if (!c || c.pid !== a.p.id || d * k < 22 || d > c.r * 2 + 60 / k) {
    // neu einstellen: am alten Mittelpunkt angesetzt → nur den Radius ändern
    // Mittelpunkt rastet an Ecken von Linien, Rechtecken, Vielecken usw. ein
    const keep = c && c.pid === a.p.id && d * k < 22, [fx, fy, hit] = keep ? [c.cx, c.cy, false] : shapeSnap(a, a.x0, a.y0);
    a.cmp = { mode: 'radius', cx: fx, cy: fy, r: 0, chit: hit };
  } else {
    const t = compassFang(a, c, a.x0, a.y0), a0 = Math.atan2(t[1] - c.cy, t[0] - c.cx);
    a.cmp = { mode: 'arc', cx: c.cx, cy: c.cy, r: c.r, a0, last: a0, sweep: 0, shit: t[2] };
  }
  compassMove(a);
}
const COMPASS_SNAP = [0.5, 1, 1.5, 2].map(f => f * Math.PI);
/* Fangpunkt, der (fast) auf dem Zirkelkreis liegt: Bogen beginnt/endet genau dort */
function compassFang(a, m, x, y) {
  const f = fangAt(a, x, y);
  return f[2] && Math.abs(Math.hypot(f[0] - m.cx, f[1] - m.cy) - m.r) < 8 / a.k ? f : [x, y, false];
}
function compassSweep(m) {
  if (m.exact || !snapOK('angle')) return m.sweep;
  for (const t of COMPASS_SNAP) for (const s of [t, -t]) if (Math.abs(m.sweep - s) < 6 * Math.PI / 180) return s;
  return m.sweep;
}
function compassArc(m, color, size) {
  const sw = compassSweep(m), n = clamp(Math.ceil(Math.abs(sw) * m.r / 2), 8, 720), pts = [];
  for (let i = 0; i <= n; i++) {
    const t = m.a0 + sw * i / n;
    pts.push([+(m.cx + m.r * Math.cos(t)).toFixed(2), +(m.cy + m.r * Math.sin(t)).toFixed(2), 0.5]);
  }
  const it = { t: 'stroke', id: uid(), tool: 'pen', style: 'shape', color, size, pts };
  if (prefs.dash) it.dash = dashKind(prefs.dash);
  return it;
}
function compassGuide(ctx, m, k) {
  ctx.save();
  ctx.strokeStyle = 'rgba(47,93,80,.55)'; ctx.lineWidth = 1.2 / k; ctx.setLineDash([5 / k, 4 / k]);
  if (m.r > 0) { ctx.beginPath(); ctx.arc(m.cx, m.cy, m.r, 0, Math.PI * 2); ctx.stroke(); }
  ctx.setLineDash([]); ctx.beginPath();
  ctx.moveTo(m.cx - 6 / k, m.cy); ctx.lineTo(m.cx + 6 / k, m.cy); ctx.moveTo(m.cx, m.cy - 6 / k); ctx.lineTo(m.cx, m.cy + 6 / k);
  ctx.strokeStyle = '#2f5d50'; ctx.lineWidth = 1.6 / k; ctx.stroke();
  ctx.restore();
}
function compassMove(a) {
  const m = a.cmp, ctx = a.ctx, k = a.k;
  ctx.clearRect(0, 0, a.p.w, a.p.h);
  if (m.mode === 'radius') {
    // Radius rastet an Ecken ein (z. B. Kreis genau durch eine Rechteck-Ecke)
    const [ex, ey, hit] = shapeSnap(a, a.x, a.y);
    m.r = Math.hypot(ex - m.cx, ey - m.cy);
    compassGuide(ctx, m, k);
    const fp = []; if (m.chit === true) fp.push([m.cx, m.cy]); if (hit === true) fp.push([ex, ey]); if (fp.length) drawFang(ctx, a, fp);
    if (m.r * k > 4) {
      ctx.save(); ctx.strokeStyle = '#2f5d50'; ctx.lineWidth = 1.6 / k;
      ctx.beginPath(); ctx.moveTo(m.cx, m.cy); ctx.lineTo(ex, ey); ctx.stroke(); ctx.restore();
      drawBadge(ctx, ex, ey, 'Radius ' + cmLen(m.r), k);
    }
    return;
  }
  const t = compassFang(a, m, a.x, a.y), ang = Math.atan2(t[1] - m.cy, t[0] - m.cx);
  let d = ang - m.last;
  if (d > Math.PI) d -= 2 * Math.PI; else if (d < -Math.PI) d += 2 * Math.PI;
  m.sweep = clamp(m.sweep + d, -2 * Math.PI, 2 * Math.PI); m.last = ang; m.exact = t[2];
  compassGuide(ctx, m, k);
  { const fp = []; if (m.shit) fp.push([m.cx + m.r * Math.cos(m.a0), m.cy + m.r * Math.sin(m.a0)]); if (t[2]) fp.push([t[0], t[1]]); if (fp.length) drawFang(ctx, a, fp); }
  const sw = compassSweep(m);
  if (Math.abs(sw) * m.r * k > 2) {
    drawStroke(ctx, compassArc(m, prefs.color, prefs.sizes.shape));
    const end = m.a0 + sw;
    drawBadge(ctx, m.cx + m.r * Math.cos(end), m.cy + m.r * Math.sin(end), Math.round(Math.abs(sw) * 180 / Math.PI) + '°', k);
  }
}
function compassEnd(a) {
  const m = a.cmp;
  if (m.mode === 'radius') {
    if (m.r * a.k > 6) { S.compass = { pid: a.p.id, cx: m.cx, cy: m.cy, r: m.r }; navigator.vibrate?.(10); }
    renderCompass();
    return;
  }
  if (Math.abs(compassSweep(m)) * m.r * a.k < 3) return;
  const it = compassArc(m, prefs.color, prefs.sizes.shape);
  a.p.items.push(it); drawAdded(a.pe, a.p, [it]); commit(a.p, a.before);
}
/* Zirkel sichtbar lassen (gestrichelter Kreis + Mittelpunkt), solange das Zirkel-Werkzeug aktiv ist */
function renderCompass() {
  document.querySelectorAll('.compass-ov').forEach(n => n.remove());
  const c = S.compass;
  if (!c || !S.note || prefs.tool !== 'shape' || prefs.shape !== 'compass') return;
  const pe = pageEls.get(c.pid); if (!pe) return;
  const sc = scale(), el = document.createElement('div');
  el.className = 'compass-ov';
  Object.assign(el.style, { left: (c.cx - c.r) * sc + 'px', top: (c.cy - c.r) * sc + 'px', width: 2 * c.r * sc + 'px', height: 2 * c.r * sc + 'px' });
  el.innerHTML = '<i></i>';
  pe.el.appendChild(el);
}
/* ---- Linienzug: Punkte nacheinander antippen (oder ziehen); die Linien hängen zusammen.
   Fertig: letzten Punkt nochmal antippen. Geschlossen (Vieleck): auf den ersten Punkt tippen. S.poly = { pid, pts, fresh } */
function polyPoint(a, x, y) {
  const P = S.poly, [fx, fy, hit] = fangAt(a, x, y);
  if (P) { P.hint = null; P.align = null; }
  if (hit) return [fx, fy];
  if (P && P.pid === a.p.id) { const q = P.pts[P.pts.length - 1], first = P.pts[0];
    if (P.pts.length >= 3 && Math.hypot(x - first[0], y - first[1]) * a.k < 12) return [first[0], first[1]];
    const g = paperSnap(a.p, x, y); if (g) return g;
    if (P.spline) return [x, y];
    const own = P.pts.slice(1).map((r, i) => [P.pts[i][0], P.pts[i][1], r[0], r[1]]);
    const d = dirSnap(a, q, x, y, own);
    const pt = d ? d.pt : snapLine(q[0], q[1], x, y);
    // Spur: waagerecht/senkrecht auf Höhe früherer Punkte (eigene zuerst, z. B. Anfangspunkt) und anderer Objekte einrasten
    const tr = alignTrack(a, q, pt, (d || pt[0] !== x || pt[1] !== y) ? pt : null, [...P.pts.slice(0, -1), ...(a.fp ||= fangPoints(a.p))]);
    if (tr) { P.align = tr.guides; if (d && tr.keepDir) P.hint = { ...d, pt: tr.pt }; return tr.pt; }
    if (d) P.hint = d;
    return pt; }
  return paperSnap(a.p, x, y) || [x, y];
}
/* Objektfang-Spur: liegt der Punkt fast auf gleicher Höhe (y) oder in gleicher Flucht (x) wie ein anderer Punkt,
   rastet er dort ein – egal wie weit weg; gestrichelte Hilfslinie vom Bezugspunkt.
   dirPt: Punkt liegt schon auf einer eingerasteten Richtung ab q (0°/45°/90°, parallel, rechtwinklig) – dann wird
   entlang dieser Richtung bis zur Spur geschoben. */
function alignTrack(a, q, pt, dirPt, cands) {
  if (!snapOK('guides')) return null;
  const thr = 9 / a.k, same = c => q && Math.abs(c[0] - q[0]) < 0.01 && Math.abs(c[1] - q[1]) < 0.01;
  let bx = null, by = null;
  for (const c of cands) {
    if (same(c)) continue;
    const dx = Math.abs(c[0] - pt[0]), dy = Math.abs(c[1] - pt[1]);
    if (dx < (bx ? bx.d : thr) && Math.abs(c[1] - pt[1]) * a.k > 12) bx = { v: c[0], d: dx, from: c };
    if (dy < (by ? by.d : thr) && Math.abs(c[0] - pt[0]) * a.k > 12) by = { v: c[1], d: dy, from: c };
  }
  if (!bx && !by) return null;
  let x = pt[0], y = pt[1], keepDir = false;
  if (dirPt && q) {
    const L = Math.hypot(dirPt[0] - q[0], dirPt[1] - q[1]); if (L < 1e-6) return null;
    const ux = (dirPt[0] - q[0]) / L, uy = (dirPt[1] - q[1]) / L;
    if (bx && Math.abs(ux) > 0.2 && (!by || Math.abs(uy) <= 0.2 || bx.d <= by.d)) { const t = (bx.v - q[0]) / ux; x = bx.v; y = q[1] + t * uy; by = null; }
    else if (by && Math.abs(uy) > 0.2) { const t = (by.v - q[1]) / uy; y = by.v; x = q[0] + t * ux; bx = null; }
    else return null;
    keepDir = true;
  } else { if (bx) x = bx.v; if (by) y = by.v; }
  const guides = [];
  if (bx) guides.push({ from: bx.from, axis: 'x' }); if (by) guides.push({ from: by.from, axis: 'y' });
  return { pt: [x, y], guides, keepDir };
}
function drawAlign(ctx, guides, pt, k) {
  if (!guides || !pt) return;
  ctx.save(); ctx.strokeStyle = '#e0337a'; ctx.lineWidth = 1.2 / k; ctx.setLineDash([5 / k, 4 / k]); ctx.globalAlpha = 0.85;
  for (const g of guides) {
    ctx.beginPath(); ctx.moveTo(g.from[0], g.from[1]); ctx.lineTo(g.axis === 'x' ? g.from[0] : pt[0], g.axis === 'x' ? pt[1] : g.from[1]); ctx.stroke();
    ctx.setLineDash([]); ctx.beginPath(); ctx.arc(g.from[0], g.from[1], 4 / k, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([5 / k, 4 / k]);
  }
  ctx.restore();
}
/* Linien auf der Seite als Bezug (für parallel/rechtwinklig) – Kanten von Linien, Rechtecken, Vielecken, Linienzügen */
function refSegs(p, excl) {
  const out = [], add = (a, b) => { if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 6) out.push([a[0], a[1], b[0], b[1]]); };
  for (const it of p.items) {
    if (excl && excl.has(it.id)) continue;
    if (it.t === 'shape') {
      if (it.kind === 'line' || it.kind === 'arrow') add([it.x1, it.y1], [it.x2, it.y2]);
      else if (it.kind === 'rect') { const r = [[it.x1, it.y1], [it.x2, it.y1], [it.x2, it.y2], [it.x1, it.y2]]; r.forEach((q, i) => add(q, r[(i + 1) % 4])); }
      else if ((it.kind === 'poly' || it.kind === 'path') && it.pts.length <= 40) { it.pts.forEach((q, i) => { if (i) add(it.pts[i - 1], q); }); if (it.kind === 'poly') add(it.pts[it.pts.length - 1], it.pts[0]); }
    } else if (it.t === 'stroke' && it.style === 'shape' && it.pts.length <= 40) it.pts.forEach((q, i) => { if (i) add(it.pts[i - 1], q); });
  }
  return out;
}
/* Richtung des Zugs von q nach (x, y) an einer vorhandenen Linie ausrichten: parallel (∥) oder rechtwinklig (⊥).
   Waagerecht/senkrecht/45° übernimmt snapLine; hier nur „schräge“ Bezüge. own = eigene Kanten (haben Vorrang). */
function dirSnap(a, q, x, y, own = [], excl) {
  if (!snapOK('angle')) return null;
  const vx = x - q[0], vy = y - q[1], L = Math.hypot(vx, vy);
  if (L * a.k < 14) return null;
  const ang = Math.atan2(vy, vx), segs = [...own.map(s => [...s, 1]), ...(a.segs ||= refSegs(a.p, excl))];
  let best = null;
  for (const s of segs) {
    const th = Math.atan2(s[3] - s[1], s[2] - s[0]);
    for (const [kind, t] of [['par', th], ['perp', th + Math.PI / 2]]) {
      const q45 = Math.PI / 4; if (Math.abs(t / q45 - Math.round(t / q45)) < 0.015) continue;     // achsen-/45°-Richtung: macht snapLine
      let d = (ang - t) % Math.PI; if (d > Math.PI / 2) d -= Math.PI; else if (d < -Math.PI / 2) d += Math.PI;
      const score = Math.abs(d) - (s[4] ? 0.012 : 0);
      if (Math.abs(d) < 0.055 && (!best || score < best.score)) best = { kind, t, seg: s, score };
    }
  }
  if (!best) return null;
  const ux = Math.cos(best.t), uy = Math.sin(best.t), pr = vx * ux + vy * uy;
  return { kind: best.kind, seg: best.seg, pt: [q[0] + pr * ux, q[1] + pr * uy], from: q };
}
function drawDirHint(ctx, h, k) {
  if (!h) return;
  const [x1, y1, x2, y2] = h.seg, mx = (h.from[0] + h.pt[0]) / 2, my = (h.from[1] + h.pt[1]) / 2;
  ctx.save(); ctx.strokeStyle = '#e0337a'; ctx.lineWidth = 2.5 / k; ctx.globalAlpha = 0.55; ctx.setLineDash([]);
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); ctx.restore();
  drawBadge(ctx, mx, my, h.kind === 'par' ? '∥ parallel' : '⊥ rechtwinklig', k);
}
function polyStart(a, x, y) {
  if (S.poly && S.poly.pid !== a.p.id) finishPoly(false);
  a.pl = true;
  if (!S.poly) {
    const [px, py] = polyPoint(a, x, y);
    S.poly = { pid: a.p.id, pts: [[px, py]], fresh: true, spline: prefs.shape === 'spline' };
    if (S.poly.spline && (prefs.splHint || 0) < 2) { prefs.splHint = (prefs.splHint || 0) + 1; savePrefs(); toast('Spline: Punkte nacheinander antippen – die Kurve läuft weich durch alle Punkte. Fertig: letzten Punkt nochmal antippen. Geschlossen: auf den ersten Punkt tippen.', 7000); }
    else if (!S.poly.spline && (prefs.plHint || 0) < 2) { prefs.plHint = (prefs.plHint || 0) + 1; savePrefs(); toast('Linienzug: Punkte nacheinander antippen (oder ziehen). Fertig: letzten Punkt nochmal antippen. Geschlossen: auf den ersten Punkt tippen.', 7000); }
  }
  a.plCur = polyPoint(a, x, y); drawPolyLive(a, a.plCur);
}
function drawPolyLive(a, cur) {
  const P = S.poly, ctx = a.ctx; if (!P || !ctx) return;
  ctx.clearRect(0, 0, a.p.w, a.p.h);
  const pts = cur ? [...P.pts, cur] : P.pts, k = a.k;
  ctx.save(); ctx.strokeStyle = prefs.color; ctx.lineWidth = prefs.sizes.shape; ctx.lineCap = ctx.lineJoin = 'round';
  const dp = prefs.dash && dashPattern({ dash: prefs.dash, size: prefs.sizes.shape }); if (dp) ctx.setLineDash(dp);
  const path = P.spline ? splinePts(pts, false) : pts, ph = prefs.polyHead || 'none';
  if (ph !== 'none' && path.length >= 2) drawShape(ctx, { t: 'shape', kind: 'path', pts: path, color: prefs.color, size: prefs.sizes.shape, dash: prefs.dash ? dashKind(prefs.dash) : undefined, hf: ph, hs: prefs.headSize ?? 1 });
  else { ctx.beginPath(); path.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.stroke(); }
  ctx.setLineDash([]); ctx.strokeStyle = '#e0337a'; ctx.lineWidth = 1.5 / k;
  if (P.spline) { ctx.fillStyle = 'rgba(224,51,122,.55)'; for (const [x, y] of P.pts) { ctx.beginPath(); ctx.arc(x, y, 3 / k, 0, Math.PI * 2); ctx.fill(); } }
  ctx.beginPath(); ctx.arc(P.pts[0][0], P.pts[0][1], 6 / k, 0, Math.PI * 2); ctx.stroke();                // Startpunkt (hier tippen = schließen)
  const l = P.pts[P.pts.length - 1]; ctx.fillStyle = '#e0337a'; ctx.beginPath(); ctx.arc(l[0], l[1], 3.5 / k, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  if (cur && P.pts.length) { const q = P.pts[P.pts.length - 1]; drawLineInfo(ctx, q[0], q[1], cur[0], cur[1], k); }
  if (cur && P.hint) drawDirHint(ctx, P.hint, k);
  if (cur && P.align) drawAlign(ctx, P.align, cur, k);
}
function polyEnd(a) {
  const P = S.poly; if (!P) return;
  const moved = Math.hypot(a.x - a.x0, a.y - a.y0) * a.k > 6, cur = a.plCur || polyPoint(a, a.x0, a.y0);
  const near = q => Math.hypot(cur[0] - q[0], cur[1] - q[1]) * a.k < 12, first = P.pts[0], last = P.pts[P.pts.length - 1];
  if (P.fresh && !moved) { P.fresh = false; drawPolyLive(a); return; }       // erster Tipp: nur der Startpunkt
  P.fresh = false;
  if (P.pts.length >= 3 && near(first)) return finishPoly(true);             // auf den Start getippt: geschlossenes Vieleck
  if (!moved && P.pts.length >= 2 && near(last)) return finishPoly(false);   // letzten Punkt nochmal: fertig
  if (!near(last)) P.pts.push([+cur[0].toFixed(2), +cur[1].toFixed(2)]);
  drawPolyLive(a);
}
// Catmull-Rom-Spline: weiche Kurve genau durch alle Punkte (geschlossen: ohne Knick am Start)
function splinePts(P, closed) {
  const n = P.length; if (n < 3) return P.map(q => [q[0], q[1]]);
  const get = i => closed ? P[(i + n) % n] : P[Math.max(0, Math.min(n - 1, i))], out = [], last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2);
    const seg = clamp(Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 4), 6, 30);
    for (let s = 0; s < seg; s++) {
      const t = s / seg, t2 = t * t, t3 = t2 * t;
      const c = d => 0.5 * (2 * p1[d] + (-p0[d] + p2[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (-p0[d] + 3 * p1[d] - 3 * p2[d] + p3[d]) * t3);
      out.push([c(0), c(1)]);
    }
  }
  if (!closed) out.push([P[n - 1][0], P[n - 1][1]]);
  return out;
}
function finishPoly(closed) {
  const P = S.poly; S.poly = null; if (!P) return;
  const p = pageById(P.pid), pe = p && pageEls.get(p.id); if (!pe) return;
  clearLive(pe);
  let pts = P.pts.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]);
  if (pts.length < 2) return;
  if (P.spline) pts = splinePts(pts, closed && pts.length >= 3).map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]);
  const before = snap(p), base = { id: uid(), color: prefs.color, size: prefs.sizes.shape };
  if (prefs.dash) base.dash = dashKind(prefs.dash);
  let it;
  if (closed && pts.length >= 3) {
    it = { ...base, t: 'shape', kind: 'poly', pts };
    if (prefs.fill) { it.fillMode = prefs.fill; it.fill = fillFor(prefs.color, prefs.fill); }
    if (HATCHES[prefs.hatch]) it.hatch = prefs.hatch;
  } else if ((prefs.polyHead || 'none') !== 'none') it = { ...base, t: 'shape', kind: 'path', pts, hf: prefs.polyHead, hs: prefs.headSize ?? 1 };
  else it = { ...base, t: 'stroke', tool: 'pen', style: 'shape', pts: pts.map(([x, y]) => [x, y, 0.5]) };
  addStrokes(pe, p, [it]); commit(p, before);
}
function shapeFromAct(a0 = act) {
  const s0 = shapeSnap(a0, a0.x0, a0.y0), s1 = shapeSnap(a0, a0.x, a0.y), a = { ...a0, x0: s0[0], y0: s0[1], x: s1[0], y: s1[1] };
  const base = { t: 'shape', id: uid(), color: prefs.color, size: prefs.sizes.shape };
  if (prefs.dash) base.dash = dashKind(prefs.dash);
  if (prefs.fill && prefs.shape !== 'line' && prefs.shape !== 'arrow') { base.fillMode = prefs.fill; base.fill = fillFor(prefs.color, prefs.fill); }
  if (HATCHES[prefs.hatch] && prefs.shape !== 'line' && prefs.shape !== 'arrow') base.hatch = prefs.hatch;
  if (prefs.shape === 'line' || prefs.shape === 'arrow') {
    const [x2, y2] = s1[2] ? [a.x, a.y] : snapLine(a.x0, a.y0, a.x, a.y);
    if (prefs.shape === 'arrow') { base.hf = prefs.headForm || 'open'; base.hs = prefs.headSize ?? 1; }
    return { ...base, kind: prefs.shape, x1: a.x0, y1: a.y0, x2, y2 };
  }
  if (prefs.shape === 'triangle') {
    const y1 = Math.min(a.y0, a.y), y2 = Math.max(a.y0, a.y);
    return { ...base, kind: 'poly', pts: [[(a.x0 + a.x) / 2, y1], [Math.max(a.x0, a.x), y2], [Math.min(a.x0, a.x), y2]] };
  }
  const fx = shapeFix();
  if (fx) {
    const [w, h] = fx, [l, t] = fixOf().anc === 'tl' ? [a.x, a.y] : [a.x - w / 2, a.y - h / 2];
    return { ...base, kind: prefs.shape === 'square' ? 'rect' : prefs.shape === 'circle' ? 'ellipse' : prefs.shape, x1: l, y1: t, x2: l + w, y2: t + h };
  }
  if (prefs.shape === 'circle') { const r = Math.hypot(a.x - a.x0, a.y - a.y0); return { ...base, kind: 'ellipse', x1: a.x0 - r, y1: a.y0 - r, x2: a.x0 + r, y2: a.y0 + r }; }
  let dx = a.x - a.x0, dy = a.y - a.y0; const m = Math.max(Math.abs(dx), Math.abs(dy));
  // Quadrat-Werkzeug immer gleich; Rechteck/Ellipse rasten bei fast gleicher Breite und Höhe ein (Quadrat/Kreis)
  if (prefs.shape === 'square' || (m > 0 && snapOK('eq') && Math.abs(Math.abs(dx) - Math.abs(dy)) < 0.06 * m)) { dx = (Math.sign(dx) || 1) * m; dy = (Math.sign(dy) || 1) * m; }
  return { ...base, kind: prefs.shape === 'square' ? 'rect' : prefs.shape, x1: a.x0, y1: a.y0, x2: a.x0 + dx, y2: a.y0 + dy };
}
/* Beim Ziehen von Rechteck/Ellipse: Breite × Höhe (bzw. Radius) neben der Form */
function drawBoxInfo(ctx, sh, k) {
  const w = Math.abs(sh.x2 - sh.x1), h = Math.abs(sh.y2 - sh.y1); if (Math.max(w, h) * k < 8) return;
  const cm = v => (v / 72 * 2.54).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), eq = Math.abs(w - h) < 1e-6;
  const text = sh.kind === 'ellipse' ? (eq ? `Kreis  r = ${cm(w / 2)} cm  ·  d = ${cm(w)} cm` : `${cm(w)} × ${cm(h)} cm`) : (eq ? `Quadrat  ${cm(w)} cm` : `${cm(w)} × ${cm(h)} cm`);
  const fs = 13 / k, pad = 6 / k;
  ctx.save(); ctx.font = `600 ${fs}px ${FONT}`; ctx.textBaseline = 'middle';
  const bw = ctx.measureText(text).width + 2 * pad, bh = fs + 2 * pad, [bx, by] = badgePos(ctx, Math.max(sh.x1, sh.x2), Math.min(sh.y1, sh.y2), bw, bh, k);
  ctx.fillStyle = 'rgba(28,35,33,.88)'; ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 6 / k); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.fillText(text, bx + pad, by + bh / 2); ctx.restore();
}
/* Neue Striche einfügen. Textmarker landen (Einstellung „Hinter Schrift“, Standard an) unter der Schrift,
   die sie überdecken: direkt über dem obersten überlappenden Element, das keine Schrift ist
   (Foto, Abdecken, anderer Marker). So bleiben Fotos und Abdeck-Weiß weiterhin darunter. */
const isInk = it => it.t === 'text' || it.t === 'shape' || (it.t === 'stroke' && it.tool === 'pen');
/* Formen (Werkzeug „Formen“) kommen ebenfalls unter die Stift-Schrift und Text, die sie überdecken –
   aber über andere Formen, Fotos, Marker. So bleibt Geschriebenes immer im Vordergrund. */
const isPenInk = it => it.t === 'text' || (it.t === 'stroke' && it.tool === 'pen' && !penStyle(it).solid);
function addStrokes(pe, p, items) {
  if (!items.length) return;
  const marker = items[0].tool === 'marker' && prefs.markerBehind !== false, shape = items[0].t === 'shape';
  if (!marker && !shape) { p.items.push(...items); drawAdded(pe, p, items); return; }
  const ink = marker ? isInk : isPenInk;
  const b = unionBox(items.map(bbox));
  let i = p.items.length;
  while (i > 0) {
    const o = p.items[i - 1];
    if (!ink(o) && overlaps(bbox(o), b)) break;
    i--;
  }
  // dann direkt unter die erste überdeckte Schrift (nicht weiter nach unten als nötig)
  while (i < p.items.length && !(ink(p.items[i]) && overlaps(bbox(p.items[i]), b))) i++;
  if (i === p.items.length) { p.items.push(...items); drawAdded(pe, p, items); return; }
  p.items.splice(i, 0, ...items);
  if (pe.visible) renderRegion(pe, p, b);
}
function endAct(e) {
  if (act.tool === 'btnErase') { finishBtnPage(); act = null; return; }
  if (act.ghost) ghostFinish();
  if ((act.dimMode || act.barMode) && act.recog && e && e.clientX != null && e.type === 'pointerup') addPts(e);   // letzte Stiftposition (Fangpunkt) mitnehmen
  const a = act; act = null;
  const { p, pe, tool } = a;
  clearTimeout(a.hold?.t); clearTimeout(a.lpT);
  if (a.lp) { if (a.ctx) clearLive(pe); return; }       // langes Drücken: nur „Einfügen“ anbieten, nichts zeichnen
  if (tool === 'dimOffset') { if (a.ctx) clearLive(pe); if (a.cur) commit(p, a.before); return; }
  const snapped = tool === 'marker' && snapRects(a);
  if (snapped) {
    addStrokes(pe, p, snapped); clearLive(pe); commit(p, a.before);
  } else if ((tool === 'pen' || tool === 'marker') && a.recog && a.dimMode && prefs.dimOrtho === 'ang') {
    clearLive(pe);
    const r = a.recog;
    if (Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * a.k >= 4 || !a.hoverSeg) {
      S.angFirst = null;
      toast('Winkel bemaßen: zwei Linien nacheinander antippen (sie leuchten pink, wenn der Stift darüber schwebt).', 4500); return;
    }
    const f = S.angFirst;
    if (!f || f.pid !== p.id) { S.angFirst = { pid: p.id, seg: a.hoverSeg, x: a.x0, y: a.y0 }; toast('Erste Linie gewählt – jetzt die zweite antippen.', 2500); return; }
    S.angFirst = null;
    const [[ax, ay], [bx, by]] = f.seg, [[cx, cy], [dx, dy]] = a.hoverSeg;
    const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
    if (Math.abs(den) < 1e-6 * Math.hypot(bx - ax, by - ay) * Math.hypot(dx - cx, dy - cy)) { toast('Die beiden Linien sind parallel – da gibt es keinen Winkel.', 3500); return; }
    const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den, vx = ax + (bx - ax) * t, vy = ay + (by - ay) * t;
    const mx = (f.x + a.x0) / 2, my = (f.y + a.y0) / 2, phi = Math.atan2(my - vy, mx - vx);
    const r0 = Math.max(28, Math.min(Math.hypot(f.x - vx, f.y - vy), Math.hypot(a.x0 - vx, a.y0 - vy)) * 0.6);
    const it = { ...dimFromRecog(a), id: uid(), ang: true, x1: +vx.toFixed(2), y1: +vy.toFixed(2), x2: +(vx + r0 * Math.cos(phi)).toFixed(2), y2: +(vy + r0 * Math.sin(phi)).toFixed(2),
      t1: +Math.atan2(by - ay, bx - ax).toFixed(5), t2: +Math.atan2(dy - cy, dx - cx).toFixed(5) };
    delete it.ortho;
    addStrokes(pe, p, [it]); commit(p, a.before);
    S.dimPending = { pid: p.id, id: it.id };
    if (!prefs.angHint) { prefs.angHint = true; savePrefs(); toast('Winkel bemaßt. Jetzt aufsetzen und ziehen: der Bogen folgt dem Stift – so wählst du Radius und welchen der Winkel. Kurz tippen = so lassen.', 6000); }
  } else if (tool === 'pen' && a.recog && a.barMode) {
    clearLive(pe);
    const r = a.recog;
    if (Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * a.k >= 6 && sysAddBar(p, [r.x1, r.y1], [r.x2, r.y2])) commit(p, a.before);
  } else if ((tool === 'pen' || tool === 'marker') && a.recog) {
    const r = a.recog;
    // nur angetippt, aber auf einer Linie/Kante: genau diese Strecke bemaßen
    if (a.dimMode && Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * a.k < 4) {
      if (a.hoverCirc) {
        // Mittelpunkt angetippt: Radius zur Mitte des Bogens (Vollkreis: schräg nach rechts oben)
        const c = a.hoverCirc, m = c.full ? -Math.PI / 4 : (c.a0 + c.a1) / 2;
        Object.assign(r, { x1: c.cx, y1: c.cy, x2: c.cx + c.r * Math.cos(m), y2: c.cy + c.r * Math.sin(m) }); a.radDim = true;
      } else if (a.hoverSeg) { const [[x1, y1], [x2, y2]] = a.hoverSeg; Object.assign(r, { x1, y1, x2, y2 }); }
    }
    const tiny = r.kind === 'markerLine' && Math.hypot(r.x2 - r.x1, r.y2 - r.y1) * a.k < 4;
    const it = tiny ? null : a.dimMode ? dimFromRecog(a) : r.kind === 'markerLine' ? { ...a.item, pts: [[+r.x1.toFixed(2), +r.y1.toFixed(2), .5], [+r.x2.toFixed(2), +r.y2.toFixed(2), .5]] } : r;
    if (it) addStrokes(pe, p, [it]);
    clearLive(pe); commit(p, a.before);
    if (it && !a.dimMode && it.kind === 'line' && (prefs.lnHint || 0) < 2) { prefs.lnHint = (prefs.lnHint || 0) + 1; savePrefs(); toast('Genaue Länge: Linie markieren → „Maße …“ (z. B. 10 cm, 0°).', 4500); }
    if (it && a.dimMode) {
      S.dimPending = { pid: p.id, id: it.id };
      if ((prefs.dimOffHint || 0) < 3) { prefs.dimOffHint = (prefs.dimOffHint || 0) + 1; savePrefs(); toast('Jetzt irgendwo aufsetzen und seitlich ziehen: die Maßlinie wandert parallel mit. Kurz tippen = so lassen.', 5000); }
      if (it.rad && !prefs.radHint) { prefs.radHint = true; savePrefs(); toast('Radius bemaßt. Jetzt aufsetzen und ziehen: der Radius dreht sich um den Mittelpunkt. Kurz tippen = so lassen.', 5500); }
    }
  } else if (tool === 'pen' || tool === 'marker' || tool === 'cover') {
    smoothStroke(a);
    if (tool === 'pen' && scribbleErase(a)) renderInk(pe, p);      // Kritzeln hat gelöscht: Seite neu zeichnen
    else if (a.item.pts.length) addStrokes(pe, p, [a.item]);
    clearLive(pe); commit(p, a.before);
  } else if (tool === 'eraser' || tool === 'restyle') {
    clearLive(pe); if (a.changed) commit(p, a.before);
  } else if (tool === 'lasso') {
    clearLive(pe);
    let len = 0; for (let i = 1; i < a.poly.length; i++) len += Math.hypot(a.poly[i][0] - a.poly[i - 1][0], a.poly[i][1] - a.poly[i - 1][1]);
    const add = a.lm === 'add';
    if (len * a.k < 12) tapSelect(p, a.x0, a.y0, add); else selectPoly(p, a.poly, { add, touch: a.lm === 'rect' ? !!a.rtouch : undefined });
  } else if (tool === 'shape' && a.pl) {
    polyEnd(a);
  } else if (tool === 'shape' && a.cmp) {
    clearLive(pe); compassEnd(a);
  } else if (tool === 'stamp') {
    clearLive(pe); if (e.type === 'pointerup') placeStamp(a);
  } else if (tool === 'shape') {
    clearLive(pe);
    if (shapeFix() || Math.hypot(a.x - a.x0, a.y - a.y0) * a.k > 6) { addStrokes(pe, p, [shapeFromAct(a)]); commit(p, a.before); }
  } else if (tool === 'text') {
    if (e.type === 'pointerup') textTap(p, a.x0, a.y0);
  } else if (tool === 'move' || tool === 'scale' || tool === 'rotate' || tool === 'lineEnd' || tool === 'ptMove' || tool === 'nodeMove' || tool === 'loadEdit') {
    clearGuides();
    if (a.ctx) a.ctx.clearRect(0, 0, p.w, p.h);
    if (tool === 'nodeMove' && a.nmMoved && sysJoinAt(p, [...a.orig.keys()][0], a.end)) { refreshPage(p); toast('Knoten verbunden.', 1500); }
    if (a.befores) commitMulti(a.befores); else commit(p, a.before);
    renderSel();
    if (tool === 'nodeMove' && !a.nmMoved && e && e.type === 'pointerup') openSysNode(p, a.end);   // nur angetippt: Knoten-Menü
    // markiertes System: Balken nur angetippt (nicht verschoben) → Balken-Menü
    if (tool === 'move' && e && e.type === 'pointerup' && Math.hypot(a.x - a.x0, a.y - a.y0) * a.k < 6 && a.orig.size === 1) {
      const sy = p.items.find(i => a.orig.has(i.id) && i.t === 'sys'), hb = sy && sysBarAt(sy, a.x0, a.y0, 14 / a.k);
      if (hb) openSysBar(p, hb.j, hb.t, e.clientX, e.clientY);
    }
    if (tool === 'move' && e && e.type === 'pointerup' && Math.hypot(a.x - a.x0, a.y - a.y0) * a.k < 6) {
      const hr = [...p.items].reverse().find(i => i.rq && a.orig.has(i.id) && hitItem(i, a.x0, a.y0, 12 / a.k));
      if (hr) showResChip(p, hr, a.x0, a.y0);
    }
  }
}

/* ---------------- Auswahl ---------------- */
function tapSelect(p, x, y, add) {
  const r = 12 / scale();
  const hit = [...p.items].reverse().find(it => hitItem(it, x, y, r));
  const ids = hit ? (hit.fg ? groupItems(p, hit.fg).map(i => i.id) : [hit.id]) : [];
  // Mehrfach-Auswahl: Getipptes kommt dazu, schon Markiertes wird wieder herausgenommen; daneben tippen behält die Auswahl
  if (add && S.sel && S.sel.p === p) {
    if (!hit) return;
    const s = new Set(S.sel.ids), had = ids.every(i => s.has(i));
    ids.forEach(i => had ? s.delete(i) : s.add(i));
    return setSel(s.size ? { p, ids: s } : null);
  }
  setSel(hit ? { p, ids: new Set(ids) } : null);
  if (hit?.rq) showResChip(p, hit, x, y);
  // „Einfügen“ nicht mehr beim einfachen Antippen – nur nach 3 s Halten (Wunsch: nicht aus Versehen)
}

/* ---------------- Zwischenablage (auch zwischen Seiten und Notizen) ---------------- */
let clipMem = null;
function getClip() {
  if (clipMem) return clipMem;
  try { clipMem = JSON.parse(localStorage.getItem('notizbuch.clip')); } catch {}
  return clipMem && clipMem.length ? clipMem : null;
}
/* Verlauf der zuletzt in der App kopierten Inhalte (neueste zuerst, höchstens 8) */
const CLIP_HIST_MAX = 8;
function clipHist() { try { const h = JSON.parse(localStorage.getItem('notizbuch.clipHist')); return Array.isArray(h) ? h : []; } catch { return []; } }
function pushClipHist(items) {
  const js = JSON.stringify(items); if (js.length > 5e5) return;          // große Inhalte (Bilder) nicht im Verlauf
  let h = clipHist().filter(e => JSON.stringify(e.items) !== js);
  h.unshift({ t: Date.now(), items }); h = h.slice(0, CLIP_HIST_MAX);
  for (; h.length; h.pop()) { try { localStorage.setItem('notizbuch.clipHist', JSON.stringify(h)); return; } catch {} }
}
function setClip(items) {
  clipMem = structuredClone(items);
  try { localStorage.setItem('notizbuch.clipT', String(Date.now())); } catch {}
  try { localStorage.setItem('notizbuch.clip', JSON.stringify(clipMem)); } catch { try { localStorage.removeItem('notizbuch.clip'); } catch {} }
  pushClipHist(structuredClone(items));                // nach der Zwischenablage: der Verlauf darf ihr keinen Platz wegnehmen
}
function removePasteChip() { document.querySelectorAll('.pastechip').forEach(n => n.remove()); }
function showPasteChip(p, x, y) {
  removePasteChip();
  const sc = scale(), el = document.createElement('div');
  el.className = 'pastechip selbar';
  Object.assign(el.style, { left: x * sc + 'px', top: y * sc + 'px' });
  const sys = sysClipNewer(), hist = clipHist();
  el.innerHTML = `<button data-pc="now" title="${sys ? 'Aus der Android-Zwischenablage einfügen' : 'Zuletzt Kopiertes einfügen'}">Einfügen</button>`
    + (hist.length > (sys ? 0 : 1) ? '<span class="pc-hist" title="Zuletzt kopiert – antippen zum Einfügen">' + hist.map((h, i) => `<button data-pc="${i}" class="pc-th" title="Kopiert ${new Date(h.t).toLocaleString('de-DE', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}"><canvas></canvas></button>`).join('') + '</span>' : '');
  el.addEventListener('pointerdown', e => e.stopPropagation());
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-pc]'); if (!b) return;
    removePasteChip();
    if (b.dataset.pc === 'now') pasteClip(p, x, y); else pasteItems(p, x, y, hist[+b.dataset.pc].items);
  });
  pageEls.get(p.id).el.appendChild(el);
  el.querySelectorAll('.pc-th canvas').forEach((c, i) => clipThumb(c, hist[i].items));
}
/* Ergebnis-Verlauf angetippt: Wert an dieser Stelle (wie in Ftool); x lässt sich genau eingeben, „Hinschreiben“ setzt die Zahl dauerhaft an die Linie */
const RQ_I = { N: 0, V: 1, M: 2 };
function resValAt(p, it, xm) {
  const r0 = it.rq, xc = Math.max(0, Math.min(r0.Lb, xm));
  const seg = p.items.filter(i => i.rq && i.fg === it.fg && i.rq.bi === r0.bi && i.rq.q === r0.q).find(i => xc >= i.rq.x0 - 1e-9 && xc <= i.rq.x0 + i.rq.L + 1e-9) || it, r = seg.rq;
  const xl = Math.max(0, Math.min(r.L, xc - r.x0));
  return { x: r.x0 + xl, v: elForces({ N0: r.c[0], V0: r.c[1], M0: r.c[2], pl: r.pl, Lm: r.L }, xl)[RQ_I[r.q]] };
}
function showResChip(p, it, x, y) {
  removePasteChip();
  const P = it.pts, A = P[0], B = P[P.length - 1], dx = B[0] - A[0], dy = B[1] - A[1];
  const t = Math.max(0, Math.min(1, ((x - A[0]) * dx + (y - A[1]) * dy) / (dx * dx + dy * dy || 1))), r = it.rq;
  let xm = Math.round((r.x0 + t * r.L) * 100) / 100;   // angetippte Stelle auf cm gerundet
  const sc = scale(), el = document.createElement('div');
  el.className = 'pastechip selbar reschip';
  Object.assign(el.style, { left: x * sc + 'px', top: y * sc + 'px' });
  const fx = v => (+v.toFixed(3)).toLocaleString('de-DE');
  el.innerHTML = `<span class="rc-v" style="color:${r.col}"></span><span class="rc-x">x = <input inputmode="decimal" value="${fx(xm)}"> m ab ${escHtml(r.a)}</span><span class="rc-b">Stab ${escHtml(r.bn)}, L = ${fx(r.Lb)} m</span>`
    + '<button data-rc="pin" title="Den Wert an dieser Stelle dauerhaft an die Linie schreiben (bleibt beim Neuberechnen)">Hinschreiben</button><button data-rc="x" title="Schließen">✕</button>';
  const vEl = el.querySelector('.rc-v'), inp = el.querySelector('input');
  const upd = () => { const q = resValAt(p, it, xm); xm = q.x; vEl.textContent = `${r.q} = ${fmtKN(q.v)} ${r.u}`; };
  upd();
  inp.addEventListener('change', () => { const v = numIn(inp.value); if (v != null && !Number.isNaN(v)) { xm = v; upd(); inp.value = fx(xm); } });
  el.addEventListener('pointerdown', e => e.stopPropagation());
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-rc]'); if (!b) return;
    removePasteChip();
    if (b.dataset.rc !== 'pin') return;
    const sy = p.items.find(i => i.t === 'sys' && i.res === it.fg); if (!sy) return;
    sysEdit(p, sy.id, s => { s.pins = [...(s.pins || []).filter(q => !(q.q === r.q && q.bi === r.bi && Math.abs(q.x - xm) < 1e-6)), { q: r.q, bi: r.bi, x: +xm.toFixed(6) }]; });
    const ny = p.items.find(i => i.t === 'sys' && i.res === it.fg); if (ny) sysCalc(p, ny);
  });
  pageEls.get(p.id).el.appendChild(el);
}
/* kleines Vorschaubild eines Zwischenablage-Inhalts */
function clipThumb(c, items) {
  const W = 64, H = 44, d = Math.min(3, devicePixelRatio || 1);
  c.width = W * d; c.height = H * d; c.style.width = W + 'px'; c.style.height = H + 'px';
  const draw = () => {
    const ctx = c.getContext('2d'), b = unionBox(items.map(bbox)), m = 4, s = Math.min((W - 2 * m) / Math.max(b.w, 1), (H - 2 * m) / Math.max(b.h, 1), 1.5);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(d * s, 0, 0, d * s, d * (W / 2 - (b.x + b.w / 2) * s), d * (H / 2 - (b.y + b.h / 2) * s));
    try { drawItems(ctx, items, () => requestAnimationFrame(draw)); } catch {}
  };
  draw();
}
/* Android-Zwischenablage: ist dort etwas Neueres als das zuletzt in der App Kopierte? (Bild oder Text) */
function sysClipNewer() {
  const s = window.sysClipInfo?.(); if (!s || !s.kind) return null;
  let t0 = 0; try { t0 = +localStorage.getItem('notizbuch.clipT') || 0; } catch {}
  return !getClip() || !s.t || s.t > t0 ? s : null;
}
const hasClip = () => !!(getClip() || sysClipNewer());
async function pasteSystemClip(p, x, y) {
  let r, err = null;
  try { r = await window.readSysClip(); } catch (e) { err = e; r = {}; }
  if (r.kind === 'image') {
    const f = new File([r.blob], 'Zwischenablage.' + (r.blob.type.split('/')[1] || 'png'), { type: r.blob.type });
    try { await insertImage(f, { p, x, y }); } catch (e) { toast(e.message); }
    return;
  }
  if (r.kind === 'text' && r.text.trim()) return pasteText(p, x, y, r.text);
  // Android lieferte nichts (leer, nicht lesbar): dann das zuletzt in der App Kopierte einfügen
  const clip = getClip();
  if (clip) return pasteItems(p, x, y, clip);
  toast(err ? 'Zwischenablage konnte nicht gelesen werden: ' + err.message : 'Die Zwischenablage ist leer.', err ? 5000 : 2500);
}
function pasteText(p, x, y, text) {
  text = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  const size = prefs.textSize || 12, font = prefs.textFont || 'sans';
  const m = document.createElement('canvas').getContext('2d'); m.font = `${size}px ${font === 'serif' ? 'serif' : font === 'mono' ? 'monospace' : 'sans-serif'}`;
  const w = clamp(Math.max(...text.split('\n').map(l => m.measureText(l).width)) + 6, 20, p.w * 0.85);
  const lines = text.split('\n').length, h = lines * size * 1.3;
  x = clamp((x ?? p.w / 2) - w / 2, 6, Math.max(6, p.w - w - 6)); y = clamp((y ?? p.h / 3) - h / 2, 6, Math.max(6, p.h - h - 6));
  const it = { t: 'text', id: uid(), x, y, w, text, size, color: prefs.tool === 'text' ? prefs.color : (prefs.toolColors?.text || '#1b1f24'), bold: !!prefs.bold, font };
  const before = snap(p);
  p.items.push(it); setTool('lasso'); refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set([it.id]) });
}
function pasteClip(p = currentPage(), x, y) {
  if (sysClipNewer()) {
    if (x == null) {
      const r = pageEls.get(p.id).el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = r.width / p.w;
      x = clamp((wr.left + wr.width / 2 - r.left) / k, 0, p.w); y = clamp((wr.top + wr.height / 2 - r.top) / k, 0, p.h);
    }
    return pasteSystemClip(p, x, y);
  }
  const clip = getClip(); if (!clip) return toast('Die Zwischenablage ist leer.');
  pasteItems(p, x, y, clip);
}
function pasteItems(p, x, y, clip) {
  if (x == null) {
    // Mitte des sichtbaren Bereichs der Seite
    const r = pageEls.get(p.id).el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = r.width / p.w;
    x = clamp((wr.left + wr.width / 2 - r.left) / k, 0, p.w); y = clamp((wr.top + wr.height / 2 - r.top) / k, 0, p.h);
  }
  const b = unionBox(clip.map(bbox));
  const dx = clamp(x - b.w / 2, 4, Math.max(4, p.w - b.w - 4)) - b.x, dy = clamp(y - b.h / 2, 4, Math.max(4, p.h - b.h - 4)) - b.y;
  const before = snap(p);
  const items = regroup(clip.map(i => ({ ...xform(i, (a, c) => [a + dx, c + dy], 1), id: uid() })));
  p.items.push(...items);
  setTool('lasso'); refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set(items.map(i => i.id)) });
}
// Drehsinn des Lassos auf dem Bildschirm (y nach unten): > 0 = im Uhrzeigersinn
function polyTurn(poly) {
  let a = 0; for (let i = 0, n = poly.length; i < n; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % n]; a += x1 * y2 - x2 * y1; }
  return a;
}
const lassoTouch = poly => poly.length > 2 && polyTurn(poly) < 0;
function segsCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx); if (!d) return false;
  const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d, u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}
function selectPoly(p, poly, o = {}) {
  const ids = new Set(o.add && S.sel && S.sel.p === p ? S.sel.ids : []), touch = o.touch ?? lassoTouch(poly), pb = unionBox([{ x: Math.min(...poly.map(q => q[0])), y: Math.min(...poly.map(q => q[1])), w: 0, h: 0 }, { x: Math.max(...poly.map(q => q[0])), y: Math.max(...poly.map(q => q[1])), w: 0, h: 0 }]);
  for (const it of p.items) {
    let pts, closed = false;
    if (it.t === 'stroke') pts = it.pts;
    else if (it.t === 'shape' && ['rect', 'ellipse', 'poly', 'path', 'line', 'arrow', 'dim'].includes(it.kind)) pts = shapeOutline(it);
    else { const b = bbox(it); pts = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]]; closed = true; }
    if (!pts.length) continue;
    if (!touch) { if (pts.every(([x, y]) => inPoly(x, y, poly))) ids.add(it.id); continue; }
    // gegen den Uhrzeigersinn: alles, was das Lasso berührt (ein Punkt innen oder eine Linie kreuzt das Lasso)
    const b = bbox(it);
    if (b.x > pb.x + pb.w || b.y > pb.y + pb.h || b.x + b.w < pb.x || b.y + b.h < pb.y) continue;
    let hit = pts.some(([x, y]) => inPoly(x, y, poly));
    if (!hit && closed) hit = inPoly(poly[0][0], poly[0][1], pts);                     // Lasso ganz im Bild/Text
    if (!hit) {
      const segs = closed ? [...pts, pts[0]] : pts;
      outer: for (let i = 1; i < segs.length; i++) {
        const [ax, ay] = segs[i - 1], [bx, by] = segs[i];
        for (let j = 0, n = poly.length; j < n; j++) {
          const [cx, cy] = poly[j], [dx, dy] = poly[(j + 1) % n];
          if (segsCross(ax, ay, bx, by, cx, cy, dx, dy)) { hit = true; break outer; }
        }
      }
    }
    if (hit) ids.add(it.id);
  }
  setSel(ids.size ? { p, ids } : null);
}
function setSel(s) { S.sel = s; renderSel(); syncTextOpts(); }
/* markierte Textfelder: Größe, Schriftart und Fett lassen sich dann oben in der Leiste genau einstellen */
function selTexts() { return S.sel ? S.sel.p.items.filter(i => S.sel.ids.has(i.id) && i.t === 'text') : []; }
function syncTextOpts() {
  const tx = !S.editing && selTexts();
  $('#textOpts').hidden = prefs.tool !== 'text' && !(tx && tx.length);
  if (tx && tx.length) showTextStyle(tx[0]); else if (!S.editing) showTextStyle(null);
}
function showTextStyle(it) {
  showTextSize(it ? it.size : prefs.textSize);
  $('#textFont').value = (it ? it.font : prefs.textFont) || 'sans';
  $('#btnBold').classList.toggle('active', !!(it ? it.bold : prefs.bold));
}
function styleSelTexts(fn) {
  const tx = !S.editing && selTexts(); if (!tx || !tx.length) return false;
  const { p, ids } = S.sel, before = snap(p);
  p.items = p.items.map(i => ids.has(i.id) && i.t === 'text' ? fn({ ...i }) : i);
  refreshPage(p); commit(p, before); renderSel(); showTextStyle(selTexts()[0]);
  return true;
}
/* Stil, Ausrichten, Ebene, Als Stempel: bei einer Auswahl oben in der Werkzeugleiste (Symbole) */
function selToolAction(a, btn) {
  if (!S.sel) return;
  if (a === 'style') openStylePop(btn);
  else if (a === 'layer') showPop($('#layerPop'), btn);
  else if (a === 'stamp') saveSelAsStamp();
  else if (a === 'align') { $('#alignHint').textContent = alignUnits().length < 2 ? 'Nur ein Objekt markiert: es wird an der Seite ausgerichtet.' : 'Die markierten Objekte werden aneinander ausgerichtet.'; showPop($('#alignPop'), btn); }
}
function renderSel() {
  document.querySelectorAll('.selbox').forEach(n => n.remove());
  syncSysSide();
  $('#selTools').hidden = true;
  if (!S.sel && flowKnobs && prefs.tool !== 'stamp') hideFlowKnobs();
  if (!S.sel || !S.note) return;
  const { p, ids } = S.sel;
  const items = p.items.filter(i => ids.has(i.id));
  if (!items.length) { S.sel = null; return; }
  // Rahmen mit Abstand um die Auswahl (mehr Fläche zum Anfassen und Ziehen);
  // Ankerpunkte werden bei kleinen Auswahlen kleiner (--hs = Größe in px)
  const b = unionBox(items.map(bbox)), sc = scale(), pad = 18;
  const hs = clamp(Math.min(b.w, b.h) * sc * 0.16, 10, 18);
  const el = document.createElement('div');
  // Leiste unter die Auswahl legen, wenn oben kein Platz ist; rechts ausrichten, wenn sie sonst aus der Seite ragt
  el.className = 'selbox' + (b.y * sc < 110 ? ' below' : '') + (b.x > p.w * 0.45 ? ' right' : '');
  Object.assign(el.style, { left: b.x * sc - pad + 'px', top: b.y * sc - pad + 'px', width: b.w * sc + 2 * pad + 'px', height: b.h * sc + 2 * pad + 'px' });
  el.style.setProperty('--hs', hs.toFixed(1) + 'px');
  const oneFormula = items.length === 1 && isFormula(items[0]);
  if (S.vtx && !(items.length === 1 && items[0].id === S.vtx.id && canRound(items[0]))) S.vtx = null;
  const vtxOn = !!S.vtx;
  // Ecken-Modus: an jeder Ecke ein Punkt zum Antippen
  const vtxDots = vtxOn ? roundVerts(items[0]).map(([vx, vy], i) => `<div class="vtx${S.vtx.i === i ? ' on' : ''}${cornerAt(items[0], i) ? ' rnd' : ''}" data-v="${i}" title="Ecke ${i + 1} runden" style="left:${((vx - b.x) * sc + pad).toFixed(1)}px;top:${((vy - b.y) * sc + pad).toFixed(1)}px"></div>`).join('') : '';
  // Einzelne Linie/Pfeil: Griffe an beiden Enden; sonst Ecken (proportional) und Seiten (nur Breite/Höhe)
  const line = items.length === 1 && items[0].t === 'shape' && ['line', 'arrow', 'dim'].includes(items[0].kind) && !items[0].ang ? items[0] : null;
  const grips = line
    ? [1, 2].map(i => `<div class="lend" data-i="${i}" title="Ende ziehen" style="left:${((line['x' + i] - b.x) * sc + pad).toFixed(1)}px;top:${((line['y' + i] - b.y) * sc + pad).toFixed(1)}px"></div>`).join('')
      + (line.kind === 'dim' ? (d => `<div class="lend mid" data-i="3" title="Maßlinie parallel verschieben" style="left:${(((d.a[0] + d.b[0]) / 2 - b.x) * sc + pad).toFixed(1)}px;top:${(((d.a[1] + d.b[1]) / 2 - b.y) * sc + pad).toFixed(1)}px"></div>`)(dimPts(line)) : '')
    : ['nw', 'ne', 'sw', 'se'].map(d => `<div class="handle ${d}" data-d="${d}" title="Größe ändern (Seitenverhältnis bleibt)"></div>`).join('')
      + ['n', 's', 'w', 'e'].map(d => `<div class="edge ${d === 'n' || d === 's' ? 'eh' : 'ew'} ${d}" data-d="${d}" title="${d === 'n' || d === 's' ? 'Höhe' : 'Breite'} ändern"></div>`).join('');
  // einzelner Linienzug/Vieleck: Eckpunkte zum Ziehen
  const pl = !line && !vtxOn && items.length === 1 && ptsEditable(items[0]) ? items[0] : null;
  const ppts = pl ? pl.pts.map(([px, py], i) => `<div class="ppt" data-i="${i}" title="Eckpunkt ${i + 1} ziehen" style="left:${((px - b.x) * sc + pad).toFixed(1)}px;top:${((py - b.y) * sc + pad).toFixed(1)}px"></div>`).join('') : '';
  // statisches System: Knoten ziehen/antippen, „+“ auf dem Balken fügt einen Knoten ein
  const sy = items.length === 1 && items[0].t === 'sys' ? items[0] : null, at = (x, y) => `left:${((x - b.x) * sc + pad).toFixed(1)}px;top:${((y - b.y) * sc + pad).toFixed(1)}px`;
  const snds = sy ? sy.bars.map(([a2, b2], j) => { const A = sysNode(sy, a2), B = sysNode(sy, b2); return A && B && Math.hypot(B.x - A.x, B.y - A.y) * sc > 70 ? `<div class="sadd" data-b="${j}" title="Knoten einfügen (für Lager oder Gelenk)" style="${at((A.x + B.x) / 2, (A.y + B.y) / 2)}">+</div>` : ''; }).join('')
    + sy.nodes.map(n => `<div class="snd${n.sup ? ' sup' : ''}" data-i="${n.k}" title="Knoten: ziehen = verschieben, antippen = Lager, Kragarm …" style="${at(n.x, n.y)}"></div>`).join('') : '';
  const dimSel = items.find(i => i.t === 'shape' && i.kind === 'dim' && !i.ang);
  // Streckenlast: Enden (Quadrate) verschieben, Höhen (Punkte) links/rechts ziehen
  const ld = items.length === 1 && items[0].t === 'load' ? items[0] : null, fo = items.length === 1 && items[0].t === 'force' ? items[0] : null;
  const stSy = items.find(i => i.t === 'sys') || ((ld || fo) && (ld || fo).ln && S.sel.p.items.find(i => i.t === 'sys' && (ld || fo).ln.some(l => l && l[0] === i.sk))) || null;
  const lds = ld ? (g => [[1, 0, 0], [2, 1, 0]].map(([i, t]) => `<div class="lld" data-i="${i}" title="Lastende verschieben (rastet an Knoten ein)" style="${at(...loadPt(ld, g, t, 0))}"></div>`).join('')
    + [[3, 0, ld.h1], [4, 1, ld.h2]].map(([i, t, h]) => `<div class="lhh" data-i="${i}" title="Lasthöhe ziehen (gleiche Höhe rastet ein)" style="${at(...loadPt(ld, g, t, h))}"></div>`).join(''))(loadGeom(ld)) : '';
  el.innerHTML = `<div class="selbar"><span class="selgrip" title="Leiste verschieben (ziehen) · doppelt tippen: zurück">⠿</span>${oneFormula ? `<button data-a="formula">${items[0].matrix ? 'Matrix bearbeiten' : 'Formel bearbeiten'}</button>` : items.length === 1 && items[0].t === 'text' ? '<button data-a="edittext">Text bearbeiten</button>' : items.length === 1 && items[0].t === 'table' ? '<button data-a="edittable">Tabelle bearbeiten</button>' : items.length === 1 && items[0].t === 'plot' ? '<button data-a="editplot">Plot bearbeiten</button>' : items.length === 1 && items[0].kind === 'dim' ? '<button data-a="dimtext">Maßzahl ändern</button>' : items.length === 1 && items[0].t === 'img' ? '<button data-a="crop">Zuschneiden</button>' : items.length === 1 && canRound(items[0]) ? `<button data-a="vtx"${vtxOn ? ' class="active"' : ''}>Ecken runden</button>` : ''}${stSy ? '<button data-a="stwin" title="System, Lager und Lasten im großen Statik-Fenster bearbeiten">Statik-Fenster</button>' : ''}${ld ? '<button data-a="loadform">Lastform ▾</button>' : fo ? `<button data-a="loadform">${fo.kind === 'F' ? 'Kraft ▾' : 'Moment ▾'}</button>` : ''}${dimSel ? `<button data-a="dimscale" title="Maßstab, Einheit und Nachkommastellen der markierten Maße">1:${fmtScale(dimSel.scale || 1)} ▾</button>` : ''}${items.length === 1 && (linePts(items[0]) || isBox(items[0])) ? '<button data-a="lineexact" title="Länge und Winkel genau eingeben (z. B. 10 cm, 0°)">Maße …</button>' : ''}<button data-a="moveby" title="Um einen genauen Wert verschieben oder regelmäßig kopieren">Verschieben …</button><button data-a="copy">Kopieren</button><button data-a="cut">Ausschneiden</button><button data-a="dup">Duplizieren</button><button data-a="del" class="danger">Löschen</button></div><div class="rot" title="Drehen"></div>${grips}${vtxDots}${ppts}${snds}${lds}`;
  el.addEventListener('pointerdown', e => {
    e.stopPropagation();
    if (e.target.closest('.selbar')) return;
    if (act) {
      // hängengebliebene Stift-Aktion (fehlendes Loslassen) beenden, sonst reagiert die Auswahl nie wieder
      if (e.pointerType === 'pen' && act.ptype === 'pen' && act.tool !== 'btnErase') { try { endAct(e); } catch { act = null; } }
      return;
    }
    if (e.target.classList.contains('vtx')) { e.preventDefault(); openVtx(+e.target.dataset.v, e.target); return; }
    // Stift mit Zeichenwerkzeug (z. B. Bild vorher mit dem Finger angetippt): Auswahl aufheben und normal zeichnen
    if (e.pointerType === 'pen' && !['lasso', 'text'].includes(prefs.tool) && !penButton(e)) { setSel(null); onDown(e, true); return; }
    e.preventDefault(); hidePops();
    const cl = e.target.classList;
    if (cl.contains('sadd')) { sysInsertNode(p, +e.target.dataset.b, e.target); return; }
    const mode = cl.contains('lld') || cl.contains('lhh') ? 'loadEdit' : cl.contains('snd') ? 'nodeMove' : cl.contains('ppt') ? 'ptMove' : cl.contains('lend') ? 'lineEnd' : cl.contains('handle') || cl.contains('edge') ? 'scale' : cl.contains('rot') ? 'rotate' : 'move';
    // Mehrfach-Auswahl: mit dem Stift im Auswahlrahmen weiter umfahren/antippen (verschieben mit dem Finger oder über die Griffe)
    if (mode === 'move' && e.pointerType === 'pen' && prefs.tool === 'lasso' && lassoMode() === 'add') { onDown(e, true); return; }
    const orig = new Map(p.items.filter(i => ids.has(i.id)).map(i => [i.id, structuredClone(i)]));
    startAct(mode, p, e, { orig, axis: cl.contains('ew') ? 'x' : cl.contains('eh') ? 'y' : null, end: +e.target.dataset.i || 0 });
    if (mode === 'move') ghostStart();
    if (mode === 'scale') {
      // Fixpunkt = gegenüberliegende Ecke bzw. Seite
      const d = e.target.dataset.d || 'se';
      act.ax = d.includes('w') ? b.x + b.w : b.x; act.ay = d.includes('n') ? b.y + b.h : b.y;
      act.d0 = Math.max(1, Math.hypot(act.x0 - act.ax, act.y0 - act.ay));
    }
    if (mode === 'rotate') { act.cx = b.x + b.w / 2; act.cy = b.y + b.h / 2; act.a0 = Math.atan2(act.y0 - act.cy, act.x0 - act.cx); }
    try { el.setPointerCapture(e.pointerId); } catch {}
  });
  // Leiste mit Stift oder Finger an eine andere Stelle ziehen (gilt für diese Auswahl)
  const bar = el.querySelector('.selbar'), key = [...ids].sort().join(',');
  if (S.selbarOff && S.selbarOff.key !== key) S.selbarOff = null;
  if (S.selbarOff) bar.style.translate = `${S.selbarOff.dx}px ${S.selbarOff.dy}px`;
  const grip = bar.querySelector('.selgrip');
  let gd = null, lastGrip = 0;
  grip.addEventListener('pointerdown', e => {
    e.stopPropagation(); e.preventDefault();
    const t = performance.now();
    if (t - lastGrip < 350) { S.selbarOff = null; bar.style.translate = ''; lastGrip = 0; return; }
    lastGrip = t;
    const o = S.selbarOff || { dx: 0, dy: 0 };
    gd = { x: e.clientX, y: e.clientY, dx: o.dx, dy: o.dy, id: e.pointerId };
    try { grip.setPointerCapture(e.pointerId); } catch {}
  });
  grip.addEventListener('pointermove', e => {
    if (!gd || e.pointerId !== gd.id) return;
    e.stopPropagation();
    S.selbarOff = { key, dx: gd.dx + e.clientX - gd.x, dy: gd.dy + e.clientY - gd.y };
    bar.style.translate = `${S.selbarOff.dx}px ${S.selbarOff.dy}px`;
  });
  const endGrip = e => { if (gd && e.pointerId === gd.id) { e.stopPropagation(); gd = null; } };
  grip.addEventListener('pointerup', endGrip); grip.addEventListener('pointercancel', endGrip);
  el.querySelector('.selbar').addEventListener('click', e => {
    const btn = e.target.closest('button'), a = btn?.dataset.a; if (!a) return;
    if (a === 'formula') { if (items[0].matrix) openGrid('matrix', p, items[0]); else openFormula(p, items[0]); }
    else if (a === 'edittext') editTextItem(p, items[0]);
    else if (a === 'crop') openCrop(p, items[0]);
    else if (a === 'vtx') {
      S.vtx = S.vtx ? null : { id: items[0].id, i: null }; renderSel();
      if (S.vtx) toast('Tippe die Ecke an, die rund werden soll.', 3000);
    }
    else if (a === 'edittable') openGrid('table', p, items[0]);
    else if (a === 'editplot') openPlot(p, items[0]);
    else if (a === 'stwin') { const sy = items.find(i => i.t === 'sys') || p.items.find(i => i.t === 'sys' && (items[0].ln || []).some(l => l && l[0] === i.sk)); if (sy) openStatik(p, sy); }
    else if (a === 'dimscale') { syncScalePop(); showPop($('#scalePop'), btn); }
    else if (a === 'moveby') openMoveDlg();
    else if (a === 'lineexact') isBox(items[0]) ? openBoxDlg() : openLineDlg();
    else if (a === 'loadform') items[0].t === 'force' ? openForceForm(p, items[0], btn) : openLoadForm(p, items[0], btn);
    else if (a === 'dimtext') openDimTxt(p, items[0]);
    else if (a === 'stamp') saveSelAsStamp();
    else if (a === 'style') openStylePop(btn);
    else if (a === 'layer') showPop($('#layerPop'), btn);
    else if (a === 'align') { $('#alignHint').textContent = alignUnits().length < 2 ? 'Nur ein Objekt markiert: es wird an der Seite ausgerichtet.' : 'Die markierten Objekte werden aneinander ausgerichtet.'; showPop($('#alignPop'), btn); }
    else selAction(a);
  });
  pageEls.get(p.id).el.appendChild(el);
  $('#selTools').hidden = false;
  const fg = items[0].fg;
  if (fg && items[0].fk && items.every(i => i.fg === fg) && groupItems(p, fg).length === items.length) showFlowKnobs(p, fg);
  else if (flowKnobs) hideFlowKnobs();
}
/* ---- Smarte Hilfslinien: beim Verschieben/Skalieren an Kanten und Mitten anderer Objekte (und der Seitenmitte) einrasten ---- */
/* Einrasten (Magnet): ein Schalter für alles; einzelne Arten im Menü (Magnet-Knopf lang drücken) */
const SNAP_KINDS = ['fang', 'grid', 'angle', 'eq', 'guides'];
function snapOK(k) { return prefs.magnet !== false && (prefs.snapK || {})[k] !== false; }
const guidesOn = () => snapOK('guides');
function guideTargets(p, excl) {
  const boxes = p.items.filter(it => !excl.has(it.id) && (it.t !== 'stroke' || it.style === 'shape')).map(visBox);
  const xs = [], ys = [];
  for (const b of boxes) {
    xs.push({ v: b.x, b }, { v: b.x + b.w / 2, b }, { v: b.x + b.w, b });
    ys.push({ v: b.y, b }, { v: b.y + b.h / 2, b }, { v: b.y + b.h, b });
  }
  const pg = { x: 0, y: 0, w: p.w, h: p.h };
  xs.push({ v: p.w / 2, b: pg }); ys.push({ v: p.h / 2, b: pg });
  return { xs, ys };
}
function getGuides(a) {
  if (!a.gt || a.gtPage !== a.p.id) { a.gt = guideTargets(a.p, a.orig); a.gtPage = a.p.id; }
  return a.gt;
}
// beste Übereinstimmung: einer der Werte vals (Kanten/Mitte der Auswahl) nahe an einer Ziellinie
function bestSnap(vals, list, thr) {
  let best = null;
  for (const [i, v] of vals.entries()) for (const t of list) { const d = t.v - v; if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, i, t }; }
  return best;
}
function clearGuides(pe) { (pe?.el || document).querySelectorAll('.guide').forEach(n => n.remove()); }
function drawGuides(a, box, gx, gy) {
  clearGuides(a.pe); if (!gx && !gy) return;
  const sc = scale(), pad = 8;
  const mk = (cls, st) => { const d = document.createElement('div'); d.className = 'guide ' + cls; Object.assign(d.style, st); a.pe.el.appendChild(d); };
  if (gx) { const t = Math.min(box.y, gx.t.b.y) - pad, bt = Math.max(box.y + box.h, gx.t.b.y + gx.t.b.h) + pad; mk('v', { left: gx.t.v * sc + 'px', top: t * sc + 'px', height: (bt - t) * sc + 'px' }); }
  if (gy) { const l = Math.min(box.x, gy.t.b.x) - pad, r = Math.max(box.x + box.w, gy.t.b.x + gy.t.b.w) + pad; mk('h', { top: gy.t.v * sc + 'px', left: l * sc + 'px', width: (r - l) * sc + 'px' }); }
}
const origBox = a => (a.ob ||= unionBox([...a.orig.values()].map(bbox)));
/* ---- Auswahl verschieben, auch über Seitengrenzen ---- */
let asRaf = 0;
function autoScrollTick() {
  if (!act || act.tool !== 'move' || !act.asv) { asRaf = 0; return; }
  wrap.scrollTop += act.asv;
  moveSelTo(act.lcx, act.lcy);
  asRaf = requestAnimationFrame(autoScrollTick);
}
/* Seite, deren Fläche den Bildschirmpunkt enthält (nach Lage, nicht nach dem obersten Element:
   unter dem Finger liegt beim Ziehen ja die Auswahl selbst) */
function pageUnder(cx, cy) {
  for (const p of S.note.pages) {
    const r = pageEls.get(p.id)?.el.getBoundingClientRect();
    if (r && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) return p;
  }
  return null;
}
function ghostStart() {
  const a = act, pe = a.pe, p = a.p, sc = scale(), items = [...a.orig.values()];
  const b0 = unionBox(items.map(bbox)), pad = 4, b = { x: b0.x - pad, y: b0.y - pad, w: b0.w + 2 * pad, h: b0.h + 2 * pad };
  const R = Math.min(dpr() * sc, Math.sqrt(9e6 / Math.max(1, b.w * b.h)));
  const c = document.createElement('canvas'); c.className = 'sel-ghost';
  c.width = Math.max(1, Math.round(b.w * R)); c.height = Math.max(1, Math.round(b.h * R));
  Object.assign(c.style, { position: 'absolute', left: b.x * sc + 'px', top: b.y * sc + 'px', width: b.w * sc + 'px', height: b.h * sc + 'px', zIndex: 2, pointerEvents: 'none', willChange: 'transform' });
  const ctx = c.getContext('2d'); ctx.setTransform(R, 0, 0, R, -b.x * R, -b.y * R);
  drawItems(ctx, items, () => {});
  pe.el.appendChild(c);
  S.hideIds = new Set(a.orig.keys());
  renderRegion(pe, p, b0);
  Object.assign(a, { ghost: c, gdx: 0, gdy: 0 });
}
function ghostMove(dx, dy) {
  const a = act, sc = scale(), t = `translate(${(dx * sc).toFixed(1)}px, ${(dy * sc).toFixed(1)}px)`;
  a.gdx = dx; a.gdy = dy; a.ghost.style.transform = t;
  const sb = a.pe.el.querySelector('.selbox'); if (sb) sb.style.transform = t;
}
function ghostFinish() {
  const a = act; if (!a || !a.ghost) return;
  const { gdx, gdy } = a;
  a.ghost.remove(); a.ghost = null; S.hideIds = null;
  applySel((x, y) => [x + gdx, y + gdy], 1);
}
function moveSelTo(cx, cy) {
  const q = pageUnder(cx, cy);
  if (q && q !== act.p && act.ghost) ghostFinish();      // Seitenwechsel: wieder normal zeichnen
  if (q && q !== act.p) moveSelToPage(q);
  act.rect = act.pe.el.getBoundingClientRect(); act.k = act.rect.width / act.p.w;   // Lage ändert sich beim Scrollen
  const [x, y] = toPageA(cx, cy);
  let dx = x - act.x0, dy = y - act.y0;
  if (guidesOn()) {
    const g = getGuides(act), b = origBox(act), thr = 7 / act.k;
    const gx = bestSnap([b.x + dx, b.x + dx + b.w / 2, b.x + dx + b.w], g.xs, thr);
    const gy = bestSnap([b.y + dy, b.y + dy + b.h / 2, b.y + dy + b.h], g.ys, thr);
    if (gx) dx += gx.d; if (gy) dy += gy.d;
    drawGuides(act, { x: b.x + dx, y: b.y + dy, w: b.w, h: b.h }, gx, gy);
  }
  if (act.ghost) return ghostMove(dx, dy);
  applySel((a, b) => [a + dx, b + dy], 1);
}
/* Die gezogene Auswahl wechselt auf Seite q: Elemente umziehen, Koordinaten umrechnen, Verlauf beider Seiten merken */
function moveSelToPage(q) {
  const a = act, p = a.p, qe = pageEls.get(q.id);
  const rp = a.pe.el.getBoundingClientRect(), rq = qe.el.getBoundingClientRect(), k = rq.width / q.w;
  const ox = (rp.left - rq.left) / k, oy = (rp.top - rq.top) / k;
  const tr = it => ({ ...xform(it, (u, v) => [u + ox, v + oy], 1), id: it.id });
  a.befores ||= new Map([[p.id, a.before]]);
  if (!a.befores.has(q.id)) a.befores.set(q.id, snap(q));
  // Maße/Lasten, die nur an mitgezogenen Systemen hängen, ziehen mit um
  const sks = new Set(p.items.filter(i => a.orig.has(i.id) && i.t === 'sys').map(i => i.sk));
  if (sks.size) for (const i of p.items) if (!a.orig.has(i.id) && i.ln && i.ln.some(l => l) && i.ln.every(l => !l || sks.has(l[0]))) a.orig.set(i.id, i);
  const moving = p.items.filter(i => a.orig.has(i.id));
  p.items = p.items.filter(i => !a.orig.has(i.id));
  q.items = [...q.items, ...moving.map(tr)];
  a.orig = new Map([...a.orig].map(([id, it]) => [id, tr(it)]));
  a.x0 += ox; a.y0 += oy;
  Object.assign(a, { p: q, pe: qe, rect: rq, k, lastBox: null, ob: null });
  clearGuides();
  S.sel = { p: q, ids: S.sel.ids };
  refreshPage(p); refreshPage(q); renderSel();
}
function applySel(fn, k, da = 0, kx = k, ky = k, direct = null) {
  const { p } = act;
  p.items = p.items.map(it => act.orig.has(it.id) ? (direct || xform(act.orig.get(it.id), fn, k, da, kx, ky)) : it);
  // Nur den Bereich neu zeichnen, wo die Auswahl war und jetzt ist
  const pe = act.pe, now = unionBox(p.items.filter(it => act.orig.has(it.id)).map(bbox));
  renderRegionSoon(pe, p, act.lastBox ? unionBox([act.lastBox, now]) : unionBox([now, ...[...act.orig.values()].map(bbox)]));
  act.lastBox = now;
  if (!pe.selRaf) pe.selRaf = requestAnimationFrame(() => { pe.selRaf = 0; renderText(pe, p); renderSel(); });
}
/* ---- Ausrichten: markierte Objekte aneinander (oder an der Seite) ausrichten und verteilen ----
   Zusammengehöriges bleibt zusammen: Elemente, die sich berühren (z. B. Buchstaben eines Wortes, Teile eines Stempels),
   werden als eine Einheit bewegt – außer ein Element liegt ganz in einem anderen (z. B. Text in einem Kasten). */
// sichtbare Fläche: bei Text die tatsächliche Schriftbreite statt der Breite des Textfelds
function visBox(it) {
  const b = bbox(it); if (it.t !== 'text') return b;
  const mc = (visBox.mc ||= document.createElement('canvas').getContext('2d'));
  mc.font = `${it.bold ? 700 : 400} ${it.size}px ${fontOf(it)}`;
  const w = Math.max(...it.text.split(/\n/).map(l => mc.measureText(l).width), 1);
  return { ...b, w: Math.min(b.w, w + 2) };
}
function alignUnits() {
  if (!S.sel) return [];
  const items = S.sel.p.items.filter(i => S.sel.ids.has(i.id)), bx = items.map(visBox), n = items.length;
  const par = items.map((_, i) => i), find = i => par[i] === i ? i : (par[i] = find(par[i]));
  const m = 4, touch = (a, b) => a.x - m <= b.x + b.w && b.x - m <= a.x + a.w && a.y - m <= b.y + b.h && b.y - m <= a.y + a.h;
  const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++)
    if (touch(bx[i], bx[j]) && !inside(bx[i], bx[j]) && !inside(bx[j], bx[i])) par[find(i)] = find(j);
  const groups = new Map();
  items.forEach((it, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(it); });
  return [...groups.values()].map(g => ({ items: g, b: unionBox(g.map(visBox)) }));
}
function alignSel(mode) {
  const units = alignUnits(); if (!units.length) return;
  const { p } = S.sel, before = snap(p);
  const ref = units.length < 2 ? { x: 0, y: 0, w: p.w, h: p.h } : unionBox(units.map(u => u.b));
  const moves = new Map();
  if (mode === 'hdist' || mode === 'vdist') {
    if (units.length < 3) return toast('Zum Verteilen mindestens drei Objekte markieren.');
    const h = mode === 'hdist', key = u => h ? u.b.x + u.b.w / 2 : u.b.y + u.b.h / 2;
    const us = [...units].sort((a, b) => key(a) - key(b));
    const total = us.reduce((s, u) => s + (h ? u.b.w : u.b.h), 0), span = h ? ref.w : ref.h, gap = (span - total) / (us.length - 1);
    let pos = h ? ref.x : ref.y;
    for (const u of us) { moves.set(u, h ? [pos - u.b.x, 0] : [0, pos - u.b.y]); pos += (h ? u.b.w : u.b.h) + gap; }
  } else {
    for (const u of units) {
      const b = u.b;
      const d = { left: [ref.x - b.x, 0], right: [ref.x + ref.w - b.x - b.w, 0], hcenter: [ref.x + ref.w / 2 - b.x - b.w / 2, 0],
        top: [0, ref.y - b.y], bottom: [0, ref.y + ref.h - b.y - b.h], vcenter: [0, ref.y + ref.h / 2 - b.y - b.h / 2] }[mode];
      moves.set(u, d);
    }
  }
  const mv = new Map();
  for (const [u, [dx, dy]] of moves) for (const it of u.items) mv.set(it.id, [dx, dy]);
  p.items = p.items.map(it => { const d = mv.get(it.id); return d && (d[0] || d[1]) ? { ...xform(it, (a, b) => [a + d[0], b + d[1]], 1), id: it.id } : it; });
  refreshPage(p); commit(p, before); renderSel();
}
$('#alignPop').addEventListener('click', e => { const b = e.target.closest('[data-al]'); if (b) alignSel(b.dataset.al); });
function selAction(a) {
  if (!S.sel) return;
  const { p, ids } = S.sel, before = snap(p);
  if (a === 'copy' || a === 'cut') {
    setClip(p.items.filter(i => ids.has(i.id)));
    toast((a === 'copy' ? 'Kopiert.' : 'Ausgeschnitten.') + ' Zum Einfügen auf eine freie Stelle 2 Sekunden ruhig halten.', 3500);
    if (a === 'copy') return;
  }
  if (a === 'del' || a === 'cut') { p.items = p.items.filter(i => !ids.has(i.id)); setSel(null); }
  else if (a === 'dup') {
    const copies = regroup(p.items.filter(i => ids.has(i.id)).map(i => ({ ...xform(i, (x, y) => [x + 16, y + 16], 1), id: uid() })));
    p.items.push(...copies); setSel({ p, ids: new Set(copies.map(c => c.id)) });
  }
  refreshPage(p); commit(p, before);
}

/* ---------------- Verschieben um einen Wert / regelmäßig kopieren ----------------
   Δx nach rechts, Δy nach unten (negativ = links/oben); Einheit cm/mm auf dem Papier oder m im Maßstab der Bemaßung.
   „Kopieren“: das Original bleibt, n Kopien im gleichen Abstand hintereinander. */
let mvScale = 50;
function syncMoveDlg() {
  const copy = $('#mvCopy').checked;
  $('#mvN').disabled = !copy; $('#mvNL').style.opacity = $('#mvN').style.opacity = copy ? '' : '.4';
  $('#mvScale').hidden = $('#mvUnit').value !== 'm';
  $('#mvOk').textContent = copy ? 'Kopieren' : 'Verschieben';
}
/* ---- Linie genau: Länge und Winkel jeder Strecke eingeben; Anfangspunkt bleibt, Rest rückt mit.
   Waagrecht/senkrecht exakt (keine Rundung über sin/cos), Punkte ungerundet gespeichert → 10 cm = 10,0000 cm ---- */
let lnCtx = null;
/* ---- Rechteck/Ellipse genau: Breite, Höhe (Kreis auch Radius), Mitte oder Ecke bleibt; Werte ungerundet ---- */
const isBox = it => it && it.t === 'shape' && (it.kind === 'rect' || it.kind === 'ellipse');
let bxCtx = null;
/* ---- Zahlen-Tastatur in Mess-Dialogen (wie im Plot-Fenster): keine Samsung-Tastatur, die das Fenster verschiebt
   und deren „Öffnen“-Taste auf einen anderen Knopf springt. „ABC“ schaltet auf die normale Tastatur um. ---- */
const dlgIM = () => prefs.dlgSysKb ? 'decimal' : 'none';
const NUMPAD_KEYS = ['7', '8', '9', '⌫', '4', '5', '6', '◀', '1', '2', '3', '▶', '0', ',', '-', '°', 'ABC', 'm', 'cm', '✓'];
function attachNumPad(dlg, sel) {
  const pad = document.createElement('div'); pad.className = 'plot-keys numpad';
  pad.innerHTML = NUMPAD_KEYS.map(k => `<button type="button" data-k="${k}" class="${/^[0-9,]$/.test(k) ? 'num' : k === '✓' ? 'ok' : 'fn'}"${k === '✓' ? ' title="Übernehmen"' : ''}>${k === '-' ? '−' : k}</button>`).join('');
  dlg.querySelector('.dlg-actions').before(pad);
  let foc = null;
  const inputs = () => [...dlg.querySelectorAll(sel)];
  const apply = () => { inputs().forEach(i => i.setAttribute('inputmode', dlgIM())); pad.querySelector('[data-k="ABC"]').classList.toggle('on', !!prefs.dlgSysKb); };
  dlg.addEventListener('focusin', e => { if (e.target.matches?.(sel)) { foc = e.target; if (e.target.getAttribute('inputmode') !== dlgIM()) apply(); } });
  pad.addEventListener('pointerdown', e => e.preventDefault());             // Fokus bleibt im Eingabefeld
  pad.addEventListener('click', e => {
    const k = e.target.closest('[data-k]')?.dataset.k; if (!k) return;
    const i = foc && foc.isConnected ? foc : inputs()[0]; if (!i) return;
    if (k === 'ABC') { prefs.dlgSysKb = !prefs.dlgSysKb; savePrefs(); apply(); if (!prefs.dlgSysKb) window.AndroidBridge?.hideKeyboard?.(); i.blur(); i.focus(); return; }
    if (prefs.dlgSysKb) { prefs.dlgSysKb = false; savePrefs(); apply(); window.AndroidBridge?.hideKeyboard?.(); }   // Zahlen-Taste: zurück zur App-Tastatur
    if (k === '✓') { i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true })); return; }
    if (document.activeElement !== i) i.focus({ preventScroll: true });
    let a = i.selectionStart ?? i.value.length, b = i.selectionEnd ?? a;
    if (k === '◀') { a = Math.max(0, a - 1); i.setSelectionRange(a, a); return; }
    if (k === '▶') { a = Math.min(i.value.length, b + 1); i.setSelectionRange(a, a); return; }
    if (k === '⌫') { if (a === b && a > 0) a--; i.setRangeText('', a, b, 'end'); }
    else i.setRangeText(k === 'm' || k === 'cm' ? ' ' + k : k, a, b, 'end');
    i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  apply();
  return { apply: () => { prefs.dlgSysKb = false; apply(); } };   // beim Öffnen immer mit der Zahlen-Tastatur
}
/* ---- Maßzahl ändern: Objekt anpassen / nur Maßzahl überschreiben / automatisch ---- */
let dtCtx = null;
function openDimTxt(p, it) {
  const sy = it.ang ? angSys(p, it) : dimSys(p, it); dtCtx = { p, id: it.id };
  $('#dtVal').value = it.text ?? dimLabel(it);
  $('#dtObj').hidden = !sy;
  $('#dtInfo').textContent = (sy ? it.ang ? '„Objekt anpassen“: der zweite Stab dreht sich samt allem, was an ihm hängt, um den Eckknoten. ' : '„Objekt anpassen“: der Knoten verschiebt sich, Balken und Lager wachsen mit. ' : '')
    + '„Nur Maßzahl überschreiben“: es ändert sich nur die Beschriftung, das Objekt bleibt (auch bei einer Zahl). „Automatisch“: wieder messen.';
  $('#dimTxtDlg').showModal();
  dtPad.apply();
  requestAnimationFrame(() => { const i = $('#dtVal'); i.focus(); i.select(); });
}
function applyDimTxt(mode) {
  const c = dtCtx; if (!c) return true;
  const p = c.p, it = p.items.find(i => i.id === c.id); if (!it) return true;
  const v = $('#dtVal').value.trim();
  if (mode === 'obj' && it.ang) {
    const r = setDimAngle(p, it, v); if (r) return true;
    toast('Bitte einen Winkel eingeben, z. B. 90 oder 45°.'); return false;
  }
  if (mode === 'obj') {
    const sy = dimSys(p, it);
    if (sy && setDimLength(p, it, sy, v)) return true;
    toast('Bitte eine Zahl eingeben, z. B. 4,5 oder 450 cm.'); return false;
  }
  const before = snap(p), auto = mode === 'auto' || !v;
  const tv = it.ang && /^[-+]?\d+([.,]\d+)?$/.test(v) ? v + '°' : v;          // Winkel: „90“ → „90°“
  p.items = p.items.map(x => x.id === it.id ? (auto ? (({ text, ...r }) => r)(x) : { ...x, text: tv }) : x);
  refreshPage(p); commit(p, before); renderSel();
  return true;
}
$('#dimTxtDlg').addEventListener('click', e => {
  const b = e.target.closest('[data-dt]'); if (!b) return;
  if (b.dataset.dt !== 'cancel' && !applyDimTxt(b.dataset.dt)) return;
  $('#dimTxtDlg').close();
});
/* Enter/„Öffnen“: Samsung-Tastatur hält das Getippte oft noch als Vorschlag zurück (Komposition) –
   erst durch Wegnehmen des Fokus übernehmen, dann den Wert lesen. Sonst bliebe die alte Maßzahl stehen.
   Die Taste „Öffnen“/„Weiter“ springt außerdem gern zuerst auf den nächsten Knopf („Automatisch“) – ein Enter dort
   würde wieder messen. Darum gilt Enter im ganzen Dialog als „übernehmen“ (außer auf Abbrechen). */
$('#dimTxtDlg').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.keyCode !== 13) return;
  if (e.target.closest?.('[data-dt="cancel"]')) return;
  e.preventDefault(); e.stopPropagation(); e.target.blur?.();
  setTimeout(() => { if (applyDimTxt($('#dtObj').hidden ? 'text' : 'obj')) $('#dimTxtDlg').close(); }, 30);
});
const dtPad = attachNumPad($('#dimTxtDlg'), '#dtVal');
const BOX_TOOLS = ['rect', 'ellipse', 'square', 'circle'];
/* feste Größe des Formen-Werkzeugs [Breite, Höhe] in pt, sonst null (frei ziehen) */
const fixOf = () => (prefs.shapeFixes || {})[prefs.shape];
function shapeFix() {
  const f = fixOf(); if (!f || !f.on || !BOX_TOOLS.includes(prefs.shape)) return null;
  return prefs.shape === 'square' || prefs.shape === 'circle' ? [f.w, f.w] : [f.w, f.h];
}
function sizeLabel() {
  const f = fixOf(); if (!f || !f.on) return 'Größe';
  const c = v => String(+(v / 72 * 2.54).toFixed(2)).replace('.', ',');
  return prefs.shape === 'circle' ? `⌀ ${c(f.w)} cm` : prefs.shape === 'square' ? `${c(f.w)} cm` : `${c(f.w)} × ${c(f.h)} cm`;
}
function openSizeDlg() {
  const el = prefs.shape === 'ellipse' || prefs.shape === 'circle', fixEq = prefs.shape === 'square' || prefs.shape === 'circle';
  const f = fixOf() || { w: 5 * 72 / 2.54, h: 3 * 72 / 2.54, anc: 'c' };
  bxCtx = { preset: true, scale: prefs.dimScale || 50, el, w: f.w, h: fixEq ? f.w : f.h };
  $('#bxTitle').textContent = 'Feste Größe für ' + { rect: 'Rechtecke', ellipse: 'Ellipsen', square: 'Quadrate', circle: 'Kreise' }[prefs.shape];
  $('#bxEqL').textContent = el ? 'Kreis' : 'Quadrat';
  $('#bxUnit').value = prefs.lnUnit || 'cm'; $('#bxScale').textContent = '1:' + fmtScale(bxCtx.scale);
  $('#bxAncL').textContent = 'Finger setzt'; $('#bxAnc').value = f.anc || 'c'; $('#bxFree').hidden = false;
  $('#bxEq').checked = fixEq || Math.abs(bxCtx.w - bxCtx.h) < 1e-6; $('#bxEq').disabled = fixEq;
  fillBoxDlg(); $('#boxDlg').showModal();
  bxPad.apply();
  requestAnimationFrame(() => { const i = el && $('#bxEq').checked ? $('#bxR') : $('#bxW'); i.focus(); i.select(); });
}
function bxFactor() { const u = $('#bxUnit').value; return u === 'mm' ? 72 / 25.4 : u === 'cm' ? 72 / 2.54 : 1000 / bxCtx.scale * 72 / 25.4; }
function openBoxDlg() {
  if (!S.sel) return;
  const { p, ids } = S.sel, it = p.items.find(i => ids.has(i.id)); if (!isBox(it)) return;
  const d = p.items.find(i => i.kind === 'dim' && !i.ang), el = it.kind === 'ellipse';
  bxCtx = { p, id: it.id, scale: d ? d.scale || 1 : prefs.dimScale || 50, el };
  $('#bxAncL').textContent = 'fest bleibt'; $('#bxFree').hidden = true; $('#bxEq').disabled = false;
  $('#bxTitle').textContent = el ? 'Ellipse / Kreis genau' : 'Rechteck / Quadrat genau'; $('#bxEqL').textContent = el ? 'Kreis' : 'Quadrat';
  $('#bxUnit').value = prefs.lnUnit || 'cm'; $('#bxScale').textContent = '1:' + fmtScale(bxCtx.scale);
  $('#bxAnc').value = prefs.bxAnc || 'c';
  const w = Math.abs(it.x2 - it.x1), h = Math.abs(it.y2 - it.y1); $('#bxEq').checked = Math.abs(w - h) < 1e-6;
  fillBoxDlg(); $('#boxDlg').showModal();
  requestAnimationFrame(() => { const i = $('#bxW'); i.focus(); i.select(); });
}
function fillBoxDlg() {
  const it = bxCtx.preset ? { x1: 0, y1: 0, x2: bxCtx.w, y2: bxCtx.h } : bxCtx.p.items.find(i => i.id === bxCtx.id), f = bxFactor(), w = Math.abs(it.x2 - it.x1) / f, h = Math.abs(it.y2 - it.y1) / f;
  $('#bxW').value = lnFmt(w, 4); $('#bxH').value = lnFmt(h, 4); $('#bxR').value = lnFmt(w / 2, 4);
  syncBoxDlg();
}
function syncBoxDlg() { const eq = $('#bxEq').checked; $('#bxRRow').hidden = !(bxCtx.el && eq); $('#bxH').disabled = eq; if (eq) $('#bxH').value = $('#bxW').value; }
$('#bxUnit').addEventListener('change', () => { prefs.lnUnit = $('#bxUnit').value; savePrefs(); fillBoxDlg(); });
$('#bxEq').addEventListener('change', () => { syncBoxDlg(); if ($('#bxEq').checked) $('#bxR').value = lnFmt((plotNum($('#bxW').value.trim(), 0) || 0) / 2, 4); });
$('#bxW').addEventListener('input', () => { if ($('#bxEq').checked) { $('#bxH').value = $('#bxW').value; $('#bxR').value = lnFmt((plotNum($('#bxW').value.trim(), 0) || 0) / 2, 4); } });
$('#bxR').addEventListener('input', () => { const r = plotNum($('#bxR').value.trim(), NaN); if (r > 0) $('#bxW').value = $('#bxH').value = lnFmt(2 * r, 6); });
$('#boxDlg').addEventListener('click', e => {
  const b = e.target.closest('[data-bx]'); if (!b) return;
  if (b.dataset.bx === 'ok' && !applyBoxDlg()) return;
  if (b.dataset.bx === 'free') { if (fixOf()) fixOf().on = false; savePrefs(); updToolbar(); toast('Formen wieder frei ziehen.'); }
  $('#boxDlg').close();
});
$('#boxDlg').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.keyCode === 13) && e.target.matches('input')) { e.preventDefault(); e.target.blur(); setTimeout(() => { if (applyBoxDlg()) $('#boxDlg').close(); }, 30); } });   // blur: Samsung-Tastatur übergibt erst dann das Getippte
function applyBoxDlg() {
  const c = bxCtx; if (!c) return true;
  const it = c.preset ? null : c.p.items.find(i => i.id === c.id); if (!c.preset && !it) return true;
  const f = bxFactor(), eq = $('#bxEq').checked, rIn = c.el && eq && document.activeElement === $('#bxR');
  let W = plotNum($('#bxW').value.trim(), NaN), H = eq ? W : plotNum($('#bxH').value.trim(), NaN);
  if (rIn) { const r = plotNum($('#bxR').value.trim(), NaN); W = H = 2 * r; }
  if (!(W > 0) || !(H > 0)) { toast('Bitte Breite und Höhe größer 0 eingeben.'); return false; }
  if (c.preset) {
    (prefs.shapeFixes ??= {})[prefs.shape] = { on: true, w: W * f, h: H * f, anc: $('#bxAnc').value }; savePrefs(); updToolbar();
    toast('Jetzt auf die Seite tippen – die Form bekommt genau diese Größe. „Frei ziehen“ schaltet es wieder aus.', 4000);
    return true;
  }
  prefs.bxAnc = $('#bxAnc').value; savePrefs();
  const w = W * f, h = H * f, x0 = Math.min(it.x1, it.x2), y0 = Math.min(it.y1, it.y2);
  const [l, t] = prefs.bxAnc === 'tl' ? [x0, y0] : [(it.x1 + it.x2) / 2 - w / 2, (it.y1 + it.y2) / 2 - h / 2];
  const before = snap(c.p), ns = { ...structuredClone(it), x1: l, y1: t, x2: l + w, y2: t + h };
  c.p.items = c.p.items.map(i => i === it ? ns : i); refreshPage(c.p); commit(c.p, before); renderSel();
  const u = $('#bxUnit').value, f4 = v => v.toFixed(4).replace('.', ',');
  toast(c.el && eq ? `Kreis: r = ${f4(W / 2)} ${u}, d = ${f4(W)} ${u}` : eq ? `Quadrat: ${f4(W)} ${u}` : `${f4(W)} × ${f4(H)} ${u}`, 2500);
  return true;
}
const lnFmt = (v, d) => String(+v.toFixed(d)).replace('.', ',');
function lnFactor() { const u = $('#lnUnit').value; return u === 'mm' ? 72 / 25.4 : u === 'cm' ? 72 / 2.54 : 1000 / lnCtx.scale * 72 / 25.4; }
function openLineDlg() {
  if (!S.sel) return;
  const { p, ids } = S.sel, it = p.items.find(i => ids.has(i.id)), L = it && linePts(it); if (!L) return;
  const d = p.items.find(i => i.kind === 'dim' && !i.ang);
  lnCtx = { p, id: it.id, L, scale: d ? d.scale || 1 : prefs.dimScale || 50 };
  $('#lnUnit').value = prefs.lnUnit || 'cm'; $('#lnScale').textContent = '1:' + fmtScale(lnCtx.scale);
  fillLineDlg(); $('#lineDlg').showModal();
  lnPad.apply();
  requestAnimationFrame(() => { const i = $('#lnRows input'); i?.focus(); i?.select(); });
}
function fillLineDlg() {
  const { pts, closed } = lnCtx.L, f = lnFactor(), n = pts.length - 1 + (closed ? 1 : 0), rows = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]) / f;
    let deg = Math.atan2(a[1] - b[1], b[0] - a[0]) * 180 / Math.PI; if (deg < 0) deg += 360; if (deg >= 359.99995) deg = 0;
    const lv = lnFmt(len, 4), dv = lnFmt(deg, 4), lab = n === 1 ? 'Linie' : 'Strecke ' + (i + 1);
    rows.push(closed && i === n - 1 ? `<div class="ln-row"><span>${lab}</span><span class="ln-fix">schließt das Vieleck: ${lv} · ${dv}°</span></div>`
      : `<div class="ln-row"><span>${lab}</span><input data-l="${i}" inputmode="${dlgIM()}" autocomplete="off" value="${lv}" data-o="${lv}"><input data-w="${i}" inputmode="${dlgIM()}" autocomplete="off" value="${dv}" data-o="${dv}"></div>`);
  }
  $('#lnRows').innerHTML = rows.join('');
}
$('#lnUnit').addEventListener('change', () => { prefs.lnUnit = $('#lnUnit').value; savePrefs(); fillLineDlg(); });
$('#lineDlg').addEventListener('click', e => {
  const b = e.target.closest('[data-ln]'); if (!b) return;
  if (b.dataset.ln === 'ok' && !applyLineDlg()) return;
  $('#lineDlg').close();
});
const bxPad = attachNumPad($('#boxDlg'), '#bxW, #bxH, #bxR'), lnPad = attachNumPad($('#lineDlg'), '#lnRows input');
$('#lineDlg').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.keyCode === 13) && e.target.matches('#lnRows input')) { e.preventDefault(); e.target.blur(); setTimeout(() => { if (applyLineDlg()) $('#lineDlg').close(); }, 30); } });
function applyLineDlg() {
  const c = lnCtx; if (!c) return true;
  const it = c.p.items.find(i => i.id === c.id); if (!it) return true;
  const { pts, closed } = c.L, f = lnFactor(), n = pts.length - 1, out = [pts[0].slice()];
  for (let i = 0; i < n; i++) {
    const li = $(`#lnRows [data-l="${i}"]`), wi = $(`#lnRows [data-w="${i}"]`), a = pts[i], b = pts[i + 1];
    let dx = b[0] - a[0], dy = b[1] - a[1];                       // unverändert: genau der alte Abstand
    if (li.value.trim() !== li.dataset.o || wi.value.trim() !== wi.dataset.o) {
      const len = plotNum(li.value.trim(), NaN), deg = plotNum(wi.value.trim(), NaN);
      if (!(len > 0) || !Number.isFinite(deg)) { toast('Bitte eine Länge größer 0 und einen Winkel in Grad eingeben.'); li.focus(); return false; }
      const r = ((deg % 360) + 360) % 360, q = r / 90, L = len * f;
      // waagrecht/senkrecht exakt, sonst über cos/sin (Bildschirm: y nach unten)
      [dx, dy] = Number.isInteger(q) ? [[L, 0], [0, -L], [-L, 0], [0, L]][q] : [L * Math.cos(r * Math.PI / 180), -L * Math.sin(r * Math.PI / 180)];
    }
    const pv = out[i]; out.push([pv[0] + dx, pv[1] + dy]);
  }
  const before = snap(c.p), ns = setLinePts(it, out);
  c.p.items = c.p.items.map(i => i === it ? ns : i); refreshPage(c.p); commit(c.p, before); renderSel();
  const tot = out.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - out[i][0], q[1] - out[i][1]), 0) / f;
  const t4 = tot.toFixed(4).replace('.', ','); toast(n === 1 && !closed ? `Linie: ${t4} ${$('#lnUnit').value}` : `Gesamtlänge: ${t4} ${$('#lnUnit').value}`, 2500);
  return true;
}
function openMoveDlg() {
  if (!S.sel) return;
  const m = prefs.moveBy || {}, p = S.sel.p;
  $('#mvX').value = m.x ?? ''; $('#mvY').value = m.y ?? ''; $('#mvUnit').value = m.u || 'cm';
  $('#mvCopy').checked = !!m.copy; $('#mvN').value = m.n || 1;
  const d = p.items.find(i => S.sel.ids.has(i.id) && i.kind === 'dim' && !i.ang) || p.items.find(i => i.kind === 'dim' && !i.ang);
  mvScale = d ? d.scale || 1 : prefs.dimScale || 50;
  $('#mvScale').textContent = '1:' + fmtScale(mvScale);
  syncMoveDlg(); $('#shiftDlg').showModal();
}
$('#mvCopy').addEventListener('change', syncMoveDlg);
$('#mvUnit').addEventListener('change', syncMoveDlg);
$('#shiftDlg').addEventListener('click', e => {
  const ng = e.target.closest('[data-neg]');
  if (ng) { const i = $('#' + ng.dataset.neg), v = i.value.trim(); i.value = v.startsWith('-') ? v.slice(1) : '-' + (v || ''); return; }
  const b = e.target.closest('[data-mv]'); if (!b) return;
  if (b.dataset.mv === 'ok' && !moveByValues()) return;
  $('#shiftDlg').close();
});
function moveByValues() {
  if (!S.sel) return true;
  const num = v => { const s = String(v).trim(); return s === '' || s === '-' ? 0 : plotNum(s, NaN); };
  const vx = num($('#mvX').value), vy = num($('#mvY').value);
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) { toast('Bitte Zahlen eingeben (z. B. 2,5 oder -3).'); return false; }
  const u = $('#mvUnit').value, f = u === 'mm' ? 72 / 25.4 : u === 'cm' ? 72 / 2.54 : 1000 / mvScale * 72 / 25.4;
  const dx = vx * f, dy = vy * f;
  if (!dx && !dy) { toast('Bitte einen Abstand eingeben.'); return false; }
  const copy = $('#mvCopy').checked, n = clamp(Math.round(+$('#mvN').value || 1), 1, 100);
  prefs.moveBy = { x: $('#mvX').value.trim(), y: $('#mvY').value.trim(), u, copy, n }; savePrefs();
  const { p, ids } = S.sel, before = snap(p), src = p.items.filter(i => ids.has(i.id));
  if (copy) {
    const all = [];
    for (let k = 1; k <= n; k++) all.push(...regroup(src.map(i => ({ ...xform(i, (x, y) => [x + dx * k, y + dy * k], 1), id: uid() }))));
    p.items.push(...all); refreshPage(p); commit(p, before);
    setSel({ p, ids: new Set(all.map(c => c.id)) });
    toast(n === 1 ? '1 Kopie eingefügt.' : `${n} Kopien eingefügt.`, 2000);
  } else {
    p.items = p.items.map(i => ids.has(i.id) ? xform(i, (x, y) => [x + dx, y + dy], 1) : i);
    refreshPage(p); commit(p, before); renderSel();
  }
  return true;
}

/* ---------------- Ebenen: Reihenfolge der Elemente auf der Seite ----------------
   Was später in p.items steht, liegt weiter vorne. Die ausgewählten Elemente behalten
   untereinander ihre Reihenfolge. „Eine Ebene“ springt am nächsten Element vorbei, das die
   Auswahl tatsächlich überlappt; sonst würde sich sichtbar nichts ändern. */
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
function moveLayer(dir) {
  if (!S.sel) return;
  const { p, ids } = S.sel, before = snap(p);
  const sel = p.items.filter(i => ids.has(i.id)), rest = p.items.filter(i => !ids.has(i.id));
  const box = unionBox(sel.map(bbox));
  const first = p.items.findIndex(i => ids.has(i.id)), last = p.items.length - 1 - [...p.items].reverse().findIndex(i => ids.has(i.id));
  let at;                                                  // Einfügestelle in „rest“
  if (dir === 'top') at = rest.length;
  else if (dir === 'bottom') at = 0;
  else if (dir === 'up') {
    const next = p.items.findIndex((it, i) => i > last && !ids.has(it.id) && overlaps(bbox(it), box));
    if (next < 0) return toast('Liegt schon ganz vorne.', 1800);
    at = rest.indexOf(p.items[next]) + 1;
  } else {
    let prev = -1;
    for (let i = first - 1; i >= 0; i--) if (!ids.has(p.items[i].id) && overlaps(bbox(p.items[i]), box)) { prev = i; break; }
    if (prev < 0) return toast('Liegt schon ganz hinten.', 1800);
    at = rest.indexOf(p.items[prev]);
  }
  rest.splice(at, 0, ...sel);
  p.items = rest;
  if (p.items.every((x, i) => x === before[i])) return toast(dir === 'top' || dir === 'up' ? 'Liegt schon ganz vorne.' : 'Liegt schon ganz hinten.', 1800);
  refreshPage(p); renderSel(); commit(p, before);
}
$('#layerPop').addEventListener('click', e => {
  const d = e.target.closest('[data-l]')?.dataset.l; if (!d) return;
  hidePops(); moveLayer(d);
});

/* ---------------- Stil der Auswahl ändern (Farbe + Strichstärke) ---------------- */
let styleBefore = null;
const selItems = () => S.sel ? S.sel.p.items.filter(i => S.sel.ids.has(i.id)) : [];
const hasSize = it => (it.t === 'stroke' && it.tool !== 'cover') || it.t === 'shape';
function openStylePop(anchor) {
  const items = selItems(), sized = items.filter(hasSize);
  const box = $('#styleSwatches'); box.innerHTML = '';
  const cur = items.find(i => i.color && i.tool !== 'cover')?.color;
  for (const c of favColors()) {
    const b = document.createElement('button');
    b.className = 'swatch' + (c === cur ? ' active' : ''); b.style.background = c; b.dataset.color = c; b.setAttribute('aria-label', 'Farbe ' + c);
    box.appendChild(b);
  }
  $('#styleSizeRow').hidden = !sized.length;
  const roundable = items.filter(canRound);
  $('#styleCornerRow').hidden = !roundable.length;
  if (roundable.length) {
    const c0 = roundable[0].corner, same = roundable.every(i => (i.corner?.t || '') === (c0?.t || ''));
    document.querySelectorAll('#styleCorner [data-corner]').forEach(b => b.classList.toggle('active', same && b.dataset.corner === (c0?.t || '')));
    $('#styleCornerR').value = c0 ? +(c0.r * 25.4 / 72).toFixed(1) : prefs.corner.r;
  }
  const closed = items.filter(i => i.t === 'shape' && closedShape(i));
  $('#styleHatchRow').hidden = !closed.length;
  $('#styleFillRow').hidden = !closed.length; if (closed.length) syncStyleFill(closed);
  const hl = items.filter(headable);
  $('#styleHeadRow').hidden = !hl.length;
  if (hl.length) {
    const h0 = headOf(hl[0]), sameF = hl.every(i => headOf(i) === h0), wh = hl.filter(i => headOf(i) !== 'none'), s0 = wh[0]?.hs ?? 1;
    document.querySelectorAll('#styleHeadRow [data-shf]').forEach(b => b.classList.toggle('active', sameF && b.dataset.shf === h0));
    document.querySelectorAll('#styleHeadRow [data-shs]').forEach(b => b.classList.toggle('active', !!wh.length && wh.every(i => (i.hs ?? 1) === s0) && +b.dataset.shs === s0));
  }
  const dl = items.filter(dashable);
  $('#styleDashRow').hidden = !dl.length;
  const curD = dl.length && dl.every(i => dashKind(i.dash) === dashKind(dl[0].dash)) ? dashKind(dl[0].dash) : null;
  document.querySelectorAll('#styleDash [data-dash]').forEach(b => b.classList.toggle('active', b.dataset.dash === curD));
  const curH = closed.length && closed.every(i => (i.hatch || '') === (closed[0].hatch || '')) ? (closed[0].hatch || '') : null;
  document.querySelectorAll('#styleHatch [data-hatch]').forEach(b => b.classList.toggle('active', b.dataset.hatch === curH));
  if (sized.length) {
    const avg = sized.reduce((s, i) => s + i.size, 0) / sized.length;
    $('#styleSize').max = Math.max(20, Math.ceil(avg));
    $('#styleSize').value = avg; $('#styleSizeVal').textContent = (+avg.toFixed(1)).toLocaleString('de-DE');
  }
  styleBefore = null;
  showPop($('#stylePop'), anchor);
}
// Linienart: Auswahl in der Werkzeugleiste (neue Formen) und im Stil-Menü (markierte Formen)
const DASH_HTML = DASHES.map(([k, l]) => `<button data-dash="${k}" title="${l}">${dashIcon(k)}<span>${l}</span></button>`).join('');
$('#dashKinds').innerHTML = $('#styleDash').innerHTML = DASH_HTML;
function syncDashPop() { document.querySelectorAll('#dashKinds [data-dash]').forEach(b => b.classList.toggle('active', b.dataset.dash === dashKind(prefs.dash))); }
$('#dashKinds').addEventListener('click', e => {
  const b = e.target.closest('[data-dash]'); if (!b) return;
  prefs.dash = b.dataset.dash || false; savePrefs(); syncDashPop(); updToolbar(); hidePops();
});
const dashable = it => it.t === 'shape' ? it.kind !== 'dim' : it.t === 'stroke' && it.tool === 'pen';
$('#styleDash').addEventListener('click', e => {
  const b = e.target.closest('[data-dash]'); if (!b) return;
  const k = b.dataset.dash;
  applyStyle(it => { if (dashable(it)) { if (k) it.dash = k; else delete it.dash; } }, true);
  document.querySelectorAll('#styleDash [data-dash]').forEach(x => x.classList.toggle('active', x === b));
});
$('#styleHeadRow').addEventListener('click', e => {
  const b = e.target.closest('[data-shf],[data-shs]'); if (!b) return;
  if (b.dataset.shf) { const hf = b.dataset.shf; applyStyle(it => { if (headable(it)) setHead(it, hf, it.hs ?? prefs.headSize ?? 1); }, true); }
  else { const hs = +b.dataset.shs; applyStyle(it => { if (headOf(it) !== 'none') it.hs = hs; }, true); }
  const items = selItems().filter(headable), h0 = items[0] ? headOf(items[0]) : null;
  document.querySelectorAll('#styleHeadRow [data-shf]').forEach(x => x.classList.toggle('active', items.every(i => headOf(i) === h0) && x.dataset.shf === h0));
  if (b.dataset.shs) document.querySelectorAll('#styleHeadRow [data-shs]').forEach(x => x.classList.toggle('active', x === b));
});
function applyStyle(fn, done) {
  if (!S.sel) return;
  const { p } = S.sel;
  styleBefore ??= snap(p);
  // ausgewählte Elemente durch geänderte Kopien ersetzen (der Verlauf behält die Originale)
  p.items = p.items.map(it => { if (!S.sel.ids.has(it.id)) return it; const c = { ...it }; fn(c); return c; });
  refreshPage(p); renderSel();
  if (done) { commit(p, styleBefore); styleBefore = null; }
}
const setSelColor = c => applyStyle(it => {
  if (isFormula(it) && it.color) {
    // Formel umfärben: die Farbe steht als Attribut im SVG
    const i = it.src.indexOf(',') + 1, svg = decodeURIComponent(it.src.slice(i));
    it.src = it.src.slice(0, i) + encodeURIComponent(svg.split(`"${it.color}"`).join(`"${c}"`)); it.color = c;
    return;
  }
  if (it.t === 'img' || it.tool === 'cover') return;
  it.color = c; if (it.fill && !it.fc) it.fill = fillFor(c, it.fillMode || 2);     // eigene Füllfarbe (fc) bleibt
}, true);
// Füllung und Rand markierter Flächen
function syncStyleFill(closed) {
  const f0 = closed[0], mode = f0 ? (f0.fill ? f0.fillMode || 2 : 0) : 0, fc = f0?.fc || '';
  document.querySelectorAll('#styleFillRow [data-sfm]').forEach(b => b.classList.toggle('active', closed.every(i => (i.fill ? i.fillMode || 2 : 0) === +b.dataset.sfm)));
  $('#styleFillSw').innerHTML = favColors().map(c => `<button data-sfc="${c}" style="background:${c}" title="Füllfarbe ${c}"></button>`).join('');
  document.querySelectorAll('#styleFillRow [data-sfc]').forEach(b => b.classList.toggle('active', !!mode && closed.every(i => (i.fc || '') === b.dataset.sfc)));
  document.querySelectorAll('#styleFillRow [data-sst]').forEach(b => b.classList.toggle('active', closed.every(i => !i.noStroke === (b.dataset.sst === '1'))));
}
$('#styleFillRow').addEventListener('click', e => {
  const b = e.target.closest('[data-sfm],[data-sfc],[data-sst]'); if (!b) return;
  const fillable = it => it.t === 'shape' && closedShape(it);
  if (b.dataset.sfm != null) {
    const m = +b.dataset.sfm;
    applyStyle(it => { if (!fillable(it)) return; if (!m) { delete it.fill; delete it.fillMode; delete it.fc; if (it.noStroke && !it.hatch) delete it.noStroke; } else { it.fillMode = m; it.fill = fillFor(it.fc || it.color, m); } }, true);
  } else if (b.dataset.sfc != null) {
    const c = b.dataset.sfc;
    applyStyle(it => { if (!fillable(it)) return; if (c) it.fc = c; else delete it.fc; const m = it.fill ? it.fillMode || 2 : 2; it.fillMode = m; it.fill = fillFor(it.fc || it.color, m); }, true);
  } else {
    const on = b.dataset.sst === '1';
    applyStyle(it => { if (!fillable(it)) return; if (on) delete it.noStroke; else if (it.fill || it.hatch) it.noStroke = true; }, true);
    if (!on && selItems().some(i => fillable(i) && !i.fill && !i.hatch)) toast('Ohne Rand geht nur bei Flächen mit Füllung oder Schraffur.', 3500);
  }
  syncStyleFill(selItems().filter(fillable));
});
$('#styleSwatches').addEventListener('click', e => {
  const c = e.target.closest('[data-color]')?.dataset.color; if (!c) return;
  setSelColor(c);
  document.querySelectorAll('#styleSwatches .swatch').forEach(b => b.classList.toggle('active', b.dataset.color === c));
});
$('#styleColor').addEventListener('change', e => setSelColor(e.target.value));
$('#styleHatch').addEventListener('click', e => {
  const b = e.target.closest('[data-hatch]'); if (!b) return;
  const h = b.dataset.hatch;
  applyStyle(it => { if (it.t === 'shape' && closedShape(it)) { if (h) it.hatch = h; else delete it.hatch; } }, true);
  document.querySelectorAll('#styleHatch [data-hatch]').forEach(x => x.classList.toggle('active', x === b));
});
$('#styleSize').addEventListener('input', e => {
  const v = +e.target.value; $('#styleSizeVal').textContent = v.toLocaleString('de-DE');
  applyStyle(it => { if (hasSize(it)) it.size = v; }, false);
});
$('#styleSize').addEventListener('change', () => applyStyle(() => {}, true));

/* ---------------- Text ---------------- */
function textTap(p, x, y) {
  // Formel antippen: im Formel-Dialog bearbeiten
  const fm = [...p.items].reverse().find(it => isFormula(it) && inBox(bbox(it), x, y, 4));
  if (fm) return openFormula(p, fm);
  const hit =[...p.items].reverse().find(it => it.t === 'text' && inBox(bbox(it), x, y, 4));
  const before = snap(p);
  let it = hit;
  if (it) { it = { ...hit }; p.items[p.items.indexOf(hit)] = it; }   // bearbeitet wird eine Kopie
  else {
    // klein anfangen und beim Tippen mitwachsen (bis zum Seitenrand, dann Umbruch)
    it = { t: 'text', id: uid(), x, y: y - prefs.textSize * 0.68, w: 30, auto: true, text: '', size: prefs.textSize, color: prefs.color, bold: prefs.bold, font: prefs.textFont || 'sans' };
    if (p.w - x - 6 < 100) it.x = Math.max(8, p.w - 106);
    p.items.push(it);
  }
  S.editing = { p, it, before };
  if (hit) showTextStyle(it);
  const pe = pageEls.get(p.id);
  renderText(pe, p); renderInk(pe, p);
  const n = pe.text.querySelector(`[data-id="${it.id}"]`);
  n.classList.add('editing');
  n.contentEditable = 'plaintext-only';
  if (n.contentEditable !== 'plaintext-only') n.contentEditable = 'true';
  n.addEventListener('blur', commitText, { once: true });
  n.focus();
  const sel = getSelection(), range = document.createRange();
  range.selectNodeContents(n); range.collapse(false); sel.removeAllRanges(); sel.addRange(range);
}
/* Schriftgröße eines vorhandenen Textes in der Auswahl zeigen (auch krumme Größen, z. B. von Stempeln) */
function showTextSize(sz) {
  const sel = $('#textSize'), v = String(+(+sz).toFixed(1));
  sel.querySelector('.cur')?.remove();
  if (![...sel.options].some(o => o.value === v)) {
    const o = new Option(v, v); o.className = 'cur';
    const after = [...sel.options].find(x => +x.value > +v); sel.insertBefore(o, after || null);
  }
  sel.value = v;
}
/* Markierten Text (auch aus Stempeln) wieder bearbeiten */
function editTextItem(p, it) {
  setSel(null); setTool('text');
  const b = bbox(it); textTap(p, b.x + b.w / 2, b.y + b.h / 2);
}
function commitText() {
  const ed = S.editing; if (!ed) return;
  S.editing = null;
  const { p, it, before } = ed;
  const pe = pageEls.get(p.id);
  const n = pe && pe.text.querySelector(`[data-id="${it.id}"]`);
  if (n) {
    it.text = n.innerText.replace(/\n$/, '');
    // mitwachsendes Feld: Breite auf den geschriebenen Text setzen (ragt so nicht mehr übers Blatt hinaus)
    if (it.auto) { const sc = scale(); it.w = clamp(n.getBoundingClientRect().width / sc + 3, 12, Math.max(12, p.w - it.x - 4)); }
    n.contentEditable = 'false'; n.classList.remove('editing');
  }
  if (!it.text.trim()) p.items = p.items.filter(i => i !== it);
  syncTextOpts();
  if (pe) { renderText(pe, p); renderInk(pe, p); }
  commit(p, before);
}
function styleEditing(what) {
  if (!S.editing) return;
  const { it, p } = S.editing;
  if (what === 'color') it.color = prefs.color;
  else if (what === 'size') it.size = prefs.textSize;
  else if (what === 'bold') it.bold = prefs.bold;
  else if (what === 'font') it.font = prefs.textFont;
  renderText(pageEls.get(p.id), p);
}

/* ---------------- Bilder ---------------- */
async function insertImage(file, at = null) {
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
  const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Bild konnte nicht gelesen werden')); i.src = url; });
  const max = 1600, f = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
  const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * f); c.height = Math.round(im.naturalHeight * f);
  c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
  const src = file.type === 'image/png' ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.86);
  const p = at?.p || currentPage(), pe = pageEls.get(p.id);
  let w = Math.min(p.w * 0.6, c.width), h = w * c.height / c.width;
  if (h > p.h * 0.6) { h = p.h * 0.6; w = h * c.width / c.height; }
  const r = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = r.width / p.w;
  const cy = clamp(at?.y ?? ((wr.top + wr.height / 2) - r.top) / k, h / 2, p.h - h / 2);
  const cx = clamp(at?.x ?? p.w / 2, w / 2, p.w - w / 2);
  const it = { t: 'img', id: uid(), x: cx - w / 2, y: cy - h / 2, w, h, src };
  const before = snap(p);
  p.items.push(it);
  setTool('lasso');
  refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set([it.id]) });
}

/* ---------------- Formeln (LaTeX) ----------------
   MathJax (vendor/mathjax, offline in der App) setzt die Formel als SVG. Auf der Seite ist sie ein Bild
   (t:'img') mit zusätzlich tex (Quelltext), color, mh (Höhe in em) – so funktionieren Verschieben, Größe,
   Drehen, Ebenen und Kopieren wie bei Fotos. Beim PDF-Speichern wird das SVG in hoher Auflösung eingebettet. */
let mjReady = null;
function loadMathJax() {
  return mjReady ||= new Promise((res, rej) => {
    window.MathJax = {
      startup: { typeset: false, ready() { MathJax.startup.defaultReady(); MathJax.startup.promise.then(res, rej); } },
      tex: { formatError: (jax, err) => { throw err; } },     // Fehler anzeigen statt rot ins Bild setzen
      svg: { fontCache: 'none' }                                // jedes SVG enthält seine Zeichen selbst
    };
    const s = document.createElement('script');
    s.src = 'vendor/mathjax/tex-svg-full.js';
    s.onerror = () => { mjReady = null; rej(new Error('Das Formel-Modul konnte nicht geladen werden.')); };
    document.head.appendChild(s);
  });
}
function texToSvg(tex, color) {
  if (MathJax.texReset) MathJax.texReset();
  const svg = MathJax.tex2svg(tex, { display: true }).querySelector('svg');
  if (!svg) throw new Error('Formel konnte nicht gesetzt werden');
  const vb = svg.getAttribute('viewBox').split(/[\s,]+/).map(Number);   // Einheiten: 1/1000 em
  const ew = vb[2] / 1000, eh = vb[3] / 1000;
  svg.removeAttribute('style'); svg.removeAttribute('role'); svg.removeAttribute('focusable');
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', (ew * 40).toFixed(2)); svg.setAttribute('height', (eh * 40).toFixed(2));
  const str = new XMLSerializer().serializeToString(svg).replace(/currentColor/g, color);
  return { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(str), ew, eh };
}
const isFormula = it => it.t === 'img' && typeof it.tex === 'string';
// Linienzüge/Vielecke mit wenigen Punkten (nicht Splines, nicht Freihand) – Eckpunkte lassen sich ziehen
const ptsEditable = it => !hasRound(it) && it.pts && it.pts.length >= 2 && it.pts.length <= 40 && ((it.t === 'shape' && (it.kind === 'poly' || it.kind === 'path')) || (it.t === 'stroke' && it.style === 'shape'));

/* ---------------- Bild zuschneiden ----------------
   Rahmen im Dialog ziehen (Ecken/Seiten = Größe, innen = verschieben, außerhalb = neu aufziehen).
   Das Bild wird wirklich beschnitten (kleinere Datei, PDF unverändert); Rückgängig stellt es wieder her. */
let cropCtx = null;
function layoutCrop() {
  const { r } = cropCtx, b = $('#cropBox');
  const css = { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' };
  Object.assign(b.style, css); Object.assign($('#cropShade').style, css);
  const nw = cropCtx.im.naturalWidth, nh = cropCtx.im.naturalHeight;
  $('#cropInfo').textContent = `${Math.round(r.w * nw)} × ${Math.round(r.h * nh)} Pixel`;
}
function openCrop(p, it) {
  const im = getImg(it.src); if (!im) { toast('Bild wird noch geladen – bitte gleich noch einmal.'); return; }
  cropCtx = { p, it, im, r: { x: 0, y: 0, w: 1, h: 1 } };
  const nw = im.naturalWidth, nh = im.naturalHeight;
  const k = Math.min((Math.min(900, innerWidth - 32) - 80) / nw, (innerHeight * 0.58) / nh);
  const st = $('#cropStage');
  st.style.width = Math.round(nw * k) + 'px'; st.style.height = Math.round(nh * k) + 'px';
  $('#cropImg').src = it.src;
  $('#cropRotHint').hidden = !it.rot;
  layoutCrop(); $('#cropDlg').showModal();
}
(() => {
  const st = $('#cropStage'), MIN = 0.03;
  let drag = null;
  st.addEventListener('pointerdown', e => {
    if (!cropCtx) return;
    e.preventDefault();
    const R = st.getBoundingClientRect(), px = (e.clientX - R.left) / R.width, py = (e.clientY - R.top) / R.height;
    let d = e.target.dataset.d || (e.target.id === 'cropBox' ? 'move' : null);
    if (!d) { cropCtx.r = { x: clamp(px, 0, 1), y: clamp(py, 0, 1), w: 0, h: 0 }; d = 'se'; }   // außerhalb: neu aufziehen
    drag = { d, R, px, py, r0: { ...cropCtx.r } };
    try { st.setPointerCapture(e.pointerId); } catch {}
  });
  st.addEventListener('pointermove', e => {
    if (!drag) return;
    const { d, R, r0 } = drag, dx = (e.clientX - R.left) / R.width - drag.px, dy = (e.clientY - R.top) / R.height - drag.py;
    let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
    if (d === 'move') { const mx = clamp(dx, -x0, 1 - x1), my = clamp(dy, -y0, 1 - y1); x0 += mx; x1 += mx; y0 += my; y1 += my; }
    else {
      if (d.includes('w')) x0 = clamp(x0 + dx, 0, x1 - MIN);
      if (d.includes('e')) x1 = clamp(x1 + dx, x0 + MIN, 1);
      if (d.includes('n')) y0 = clamp(y0 + dy, 0, y1 - MIN);
      if (d.includes('s')) y1 = clamp(y1 + dy, y0 + MIN, 1);
    }
    cropCtx.r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; layoutCrop();
  });
  const end = () => {
    // zu kleiner neu aufgezogener Rahmen (nur angetippt): wieder ganzes Bild
    if (drag && cropCtx && (cropCtx.r.w < 0.03 || cropCtx.r.h < 0.03)) { cropCtx.r = drag.r0.w >= 0.03 && drag.r0.h >= 0.03 ? drag.r0 : { x: 0, y: 0, w: 1, h: 1 }; layoutCrop(); }
    drag = null;
  };
  st.addEventListener('pointerup', end); st.addEventListener('pointercancel', end);
  $('#cropDlg').addEventListener('click', e => {
    const a = e.target.closest('[data-c]')?.dataset.c; if (!a) return;
    if (a === 'reset') { cropCtx.r = { x: 0, y: 0, w: 1, h: 1 }; layoutCrop(); return; }
    if (a === 'ok') applyCrop();
    $('#cropDlg').close();
  });
  $('#cropDlg').addEventListener('close', () => { cropCtx = null; drag = null; });
})();
function applyCrop() {
  const { p, it, im, r } = cropCtx;
  if (r.x < 0.001 && r.y < 0.001 && r.w > 0.999 && r.h > 0.999) return;      // nichts beschnitten
  const nw = im.naturalWidth, nh = im.naturalHeight;
  const sx = Math.round(r.x * nw), sy = Math.round(r.y * nh), sw = Math.max(1, Math.round(r.w * nw)), sh = Math.max(1, Math.round(r.h * nh));
  const c = document.createElement('canvas'); c.width = sw; c.height = sh;
  const png = !it.src.startsWith('data:image/jpeg');
  const g = c.getContext('2d');
  if (!png) { g.fillStyle = '#fff'; g.fillRect(0, 0, sw, sh); }
  g.drawImage(im, sx, sy, sw, sh, 0, 0, sw, sh);
  const src = png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.92);
  // neue Lage: Mittelpunkt des Ausschnitts (bei gedrehten Bildern mitgedreht), Größe anteilig
  const fx = (sx + sw / 2) / nw - 0.5, fy = (sy + sh / 2) / nh - 0.5, cs = Math.cos(it.rot || 0), sn = Math.sin(it.rot || 0);
  const ox = fx * it.w, oy = fy * it.h, cx = it.x + it.w / 2 + ox * cs - oy * sn, cy = it.y + it.h / 2 + ox * sn + oy * cs;
  const w = it.w * sw / nw, h = it.h * sh / nh;
  const before = snap(p), { tex, color, mh, matrix, ...base } = it;
  const nit = { ...base, src, x: cx - w / 2, y: cy - h / 2, w, h };
  p.items = p.items.map(x => x.id === it.id ? nit : x);
  refreshPage(p); commit(p, before);
  if (S.sel && S.sel.p === p) renderSel();
  toast('Bild zugeschnitten – mit Rückgängig wieder herstellbar.');
}

const MATH_KEYS = [
  ['a⁄b', '\\frac{|}{}', 'Bruch'], ['√', '\\sqrt{|}', 'Wurzel'], ['ⁿ√', '\\sqrt[|]{}', 'n-te Wurzel'],
  ['x<sup>2</sup>', '^{|}', 'Hochgestellt'], ['x<sub>1</sub>', '_{|}', 'Tiefgestellt'], ['( )', '\\left( | \\right)', 'Klammern, wachsen mit'],
  ['∑', '\\sum_{|}^{}', 'Summe'], ['∫', '\\int_{|}^{}', 'Integral'], ['lim', '\\lim_{| \\to }', 'Grenzwert'],
  ['·', '\\cdot ', 'Mal-Punkt'], ['×', '\\times ', 'Kreuz'], ['±', '\\pm ', 'Plus-minus'],
  ['≤', '\\le ', 'kleiner gleich'], ['≥', '\\ge ', 'größer gleich'], ['≠', '\\neq ', 'ungleich'], ['≈', '\\approx ', 'ungefähr'],
  ['→', '\\to ', 'Pfeil'], ['⇒', '\\Rightarrow ', 'Folgepfeil'], ['∞', '\\infty ', 'Unendlich'],
  ['π', '\\pi ', 'Pi'], ['α', '\\alpha ', 'Alpha'], ['β', '\\beta ', 'Beta'], ['λ', '\\lambda ', 'Lambda'], ['Δ', '\\Delta ', 'Delta'],
  ['<small>Vektor</small>', '\\vec{|}', 'Vektor'], ['<small>Matrix</small>', '\\begin{pmatrix} | & \\\\  & \\end{pmatrix}', 'Matrix 2×2'],
  ['<small>Text</small>', '\\text{|}', 'Normaler Text in der Formel']
];
let mathCtx = null;          // { p, it } beim Bearbeiten, sonst { p } beim Neu-Einfügen
let mathTimer = 0;
function buildMathKeys() {
  const box = $('#mathKeys');
  for (const [label, ins, title] of MATH_KEYS) {
    const b = document.createElement('button');
    b.type = 'button'; b.innerHTML = label; b.title = title; b.dataset.ins = ins;
    box.appendChild(b);
  }
  // Tasten nehmen dem Eingabefeld nicht den Fokus (Tastatur bleibt offen)
  box.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
  box.addEventListener('click', e => {
    const b = e.target.closest('[data-ins]'); if (!b) return;
    const ta = $('#mathSrc'), s = ta.selectionStart, en = ta.selectionEnd, sel = ta.value.slice(s, en);
    let ins = b.dataset.ins, caret = ins.indexOf('|');
    // markierter Text wandert an die Cursorstelle der Vorlage (z. B. markiertes x → \sqrt{x})
    ins = ins.replace('|', sel); if (caret < 0) caret = ins.length; else if (sel) caret += sel.length;
    ta.setRangeText(ins, s, en, 'end');
    ta.selectionStart = ta.selectionEnd = s + caret;
    ta.focus(); mathPreview();
  });
}
function mathPreview() {
  clearTimeout(mathTimer);
  mathTimer = setTimeout(() => {
    const tex = $('#mathSrc').value.trim(), prev = $('#mathPrev'), err = $('#mathErr');
    if (!tex) { prev.innerHTML = '<span class="hint">Hier erscheint die Vorschau</span>'; err.textContent = ''; $('#mathOk').disabled = true; return; }
    try {
      const r = texToSvg(tex, mathColor());
      prev.innerHTML = ''; const im = new Image(); im.src = r.src; im.style.height = (r.eh * 28).toFixed(1) + 'px'; prev.appendChild(im);
      err.textContent = ''; $('#mathOk').disabled = false;
    } catch (e) { err.textContent = 'Fehler: ' + (e.message || e); $('#mathOk').disabled = true; }
  }, 150);
}
const mathColor = () => mathCtx?.it?.color || prefs.color;
async function openFormula(p, it = null) {
  commitText();
  mathCtx = { p, it };
  const dlg = $('#mathDlg');
  $('#mathTitle').textContent = it ? 'Formel bearbeiten' : 'Formel einfügen';
  $('#mathOk').textContent = it ? 'Übernehmen' : 'Einfügen';
  $('#mathSrc').value = it ? it.tex : '';
  $('#mathPrev').innerHTML = '<span class="hint">Formel-Modul wird geladen …</span>'; $('#mathErr').textContent = '';
  $('#mathOk').disabled = true;
  dlg.showModal();
  try { await loadMathJax(); mathPreview(); }
  catch (e) { $('#mathErr').textContent = e.message; }
  miReset();
  if (prefs.mathInk) mathInkShow(true); else setTimeout(() => $('#mathSrc').focus(), 50);
}
/* ---- Formel mit dem Stift schreiben (Erkennung offline in mathink.js) ---- */
const mi = { on: false, strokes: [], cur: null, pre: '', post: '', res: null, timer: 0, pen: false, sel: -1 };
function miReset() { clearTimeout(mi.timer); Object.assign(mi, { strokes: [], cur: null, res: null, sel: -1 }); $('#mathAlt').hidden = true; if (mi.on) { miDraw(); miSyms(); } }
function mathInkShow(on) {
  mi.on = on; $('#mathInk').hidden = !on; $('#mathInkBtn').classList.toggle('active', on);
  $('#mathInkBtn').textContent = on ? '⌨ Tastatur statt Stift' : '✍ Mit Stift schreiben';
  prefs.mathInk = on; savePrefs();
  if (!on) { miReset(); setTimeout(() => $('#mathSrc').focus(), 50); return; }
  $('#mathSrc').blur(); miReset();
  const c = $('#mathPad'), d = devicePixelRatio || 1; c.width = Math.round(c.clientWidth * d); c.height = Math.round(c.clientHeight * d); miDraw();
  setTimeout(() => { try { MathInk.warm(); } catch {} }, 30);
}
function miDraw(live) {
  const c = $('#mathPad'), g = c.getContext('2d'), d = devicePixelRatio || 1;
  g.setTransform(d, 0, 0, d, 0, 0);
  if (!live) g.clearRect(0, 0, c.width, c.height);
  g.lineCap = g.lineJoin = 'round';
  if (!live && !mi.strokes.length) {
    g.fillStyle = '#9aa5a1'; g.font = '13px system-ui, sans-serif'; g.textAlign = 'center';
    g.fillText('Formel so schreiben wie auf Papier – Bruchstrich, Wurzel, Hochzahl –, nicht den LaTeX-Code.', c.clientWidth / 2, c.clientHeight / 2 - 11);
    g.fillText('Zeichen einzeln schreiben (nicht verbunden). Falsches unten antippen – die App lernt deine Schrift.', c.clientWidth / 2, c.clientHeight / 2 + 13);
  }
  if (!live && mi.res) mi.res.syms.forEach((s, i) => {
    const hl = i === mi.sel; g.lineWidth = hl ? 2 : 1; g.strokeStyle = hl ? '#e67e22' : 'rgba(47,93,80,.25)';
    g.strokeRect(s.x0 - 3, s.y0 - 3, s.x1 - s.x0 + 6, s.y1 - s.y0 + 6);
    g.fillStyle = hl ? '#e67e22' : '#2f7d5a'; g.font = '13px serif'; g.textAlign = 'left'; g.fillText(s.key, s.x0 - 2, s.y0 - 6);
  });
  g.strokeStyle = '#111'; g.lineWidth = 2.6;
  for (const s of live ? [mi.cur] : mi.strokes) {
    if (!s) continue; g.beginPath(); g.moveTo(s[0][0], s[0][1]); for (const p of s) g.lineTo(p[0], p[1]); if (s.length === 1) g.lineTo(s[0][0] + 0.1, s[0][1]); g.stroke();
  }
}
function miRun() {
  if (!mi.strokes.length) { mi.res = null; miApply(''); }
  else { try { mi.res = MathInk.recognize(mi.strokes); miApply(mi.res.tex); } catch (e) { toast('Erkennung: ' + e.message); } }
  mi.sel = -1; $('#mathAlt').hidden = true; miDraw(); miSyms();
}
function miApply(tex) {
  const ta = $('#mathSrc'); ta.value = mi.pre + tex + mi.post;
  ta.selectionStart = ta.selectionEnd = mi.pre.length + tex.length; mathPreview();
}
function miSyms() {
  const box = $('#mathSyms'), syms = mi.res ? mi.res.syms : [];
  box.innerHTML = syms.map((s, i) => [i, s]).sort((a, b) => a[1].x0 - b[1].x0).map(([i, s]) => `<button type="button" data-ms="${i}" class="${i === mi.sel ? 'sel' : ''}">${escHtml(s.key)}</button>`).join('');
}
function miAlt(i) {
  const s = mi.res.syms[i], box = $('#mathAlt'); mi.sel = i;
  const ks = [...new Set([...s.cands.map(c => c[0]), ...MathInk.SIMILAR.filter(g => g.includes(s.key)).join('')].filter(k => k !== s.key))].slice(0, 14);
  box.innerHTML = `<span class="mi-t">„${escHtml(s.key)}“ ist falsch? Richtiges Zeichen antippen – die App lernt es:</span>`
    + ks.map(k => `<button type="button" data-ma="${escHtml(k)}">${escHtml(k)}</button>`).join('')
    + '<input id="miOwn" placeholder="anderes, z. B. \\nabla" autocapitalize="off" autocomplete="off" spellcheck="false"><button type="button" data-ma="#own">OK</button>';
  box.hidden = false; miDraw(); miSyms();
}
function miFix(k) {
  const s = mi.res.syms[mi.sel]; if (!s || !k) return;
  const tex = MathInk.SYM.has(k) ? null : k;
  s.key = k; s.fixed = true;
  if (s.cloud) MathInk.learn(s.cloud, k, tex);
  mi.res.tex = MathInk.layout(mi.res.syms, mi.res.H); miApply(mi.res.tex);
  mi.sel = -1; $('#mathAlt').hidden = true; miDraw(); miSyms();
}
function finishFormula() {
  const ctx = mathCtx, tex = $('#mathSrc').value.trim();
  $('#mathDlg').close(); mathCtx = null;
  if (!ctx || !tex || (ctx.it && ctx.it.tex === tex)) return;
  const { p } = ctx, pe = pageEls.get(p.id), before = snap(p);
  let r;
  try { r = texToSvg(tex, ctx.it ? ctx.it.color : prefs.color); } catch (e) { toast('Fehler in der Formel: ' + e.message); return; }
  let it;
  if (ctx.it) {
    // bisherige Größe (auch nach Vergrößern mit dem Lasso) beibehalten, Mittelpunkt bleibt stehen
    const old = ctx.it, fs = old.h / old.mh, w = r.ew * fs, h = r.eh * fs;
    it = { ...old, id: old.id, src: r.src, tex, mh: r.eh, x: old.x + old.w / 2 - w / 2, y: old.y + old.h / 2 - h / 2, w, h };
    const i = p.items.findIndex(o => o.id === old.id); if (i < 0) return;
    p.items[i] = it;
  } else {
    const fs = prefs.textSize * 1.25;
    let w = r.ew * fs, h = r.eh * fs;
    if (w > p.w * 0.9) { const k = p.w * 0.9 / w; w *= k; h *= k; }
    const rr = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = rr.width / p.w;
    const cy = clamp(((wr.top + wr.height / 2) - rr.top) / k, h / 2, p.h - h / 2);
    it = { t: 'img', id: uid(), x: (p.w - w) / 2, y: cy - h / 2, w, h, src: r.src, tex, color: prefs.color, mh: r.eh };
    p.items.push(it);
  }
  setTool('lasso');
  refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set([it.id]) });
}
/* ---------------- Bemaßung: Maßstab, Einheit, Nachkommastellen ---------------- */
const SCALES = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
function fmtScale(v) { return (+v).toLocaleString('de-DE', { maximumFractionDigits: 3 }); }
$('#scaleList').innerHTML = SCALES.map(v => `<button data-scale="${v}">1:${v}</button>`).join('');
function syncScalePop() {
  const d = S.sel ? S.sel.p.items.find(i => S.sel.ids.has(i.id) && i.t === 'shape' && i.kind === 'dim' && !i.ang) : null;
  const sc = d ? d.scale || 1 : prefs.dimScale || 50, un = d ? d.unit ?? 'm' : prefs.dimUnit ?? 'm', dc = d ? d.dec ?? 2 : prefs.dimDec ?? 2;
  document.querySelectorAll('#scaleList [data-scale]').forEach(b => b.classList.toggle('active', +b.dataset.scale === sc));
  $('#scaleOwn').value = SCALES.includes(sc) ? '' : sc;
  document.querySelectorAll('#unitList [data-unit]').forEach(b => b.classList.toggle('active', b.dataset.unit === un));
  document.querySelectorAll('#decList [data-dec]').forEach(b => b.classList.toggle('active', +b.dataset.dec === dc));
}
// Bemaßungsart direkt in der Leiste: ↔ waagrecht, ↕ senkrecht, ∠ Winkel (nochmal antippen = normal)
function syncDimKinds() { document.querySelectorAll('#dimKinds [data-ortho]').forEach(b => b.classList.toggle('active', b.dataset.ortho === (prefs.dimOrtho || ''))); }
$('#dimKinds').addEventListener('click', e => {
  const b = e.target.closest('[data-ortho]'); if (!b) return;
  S.angFirst = null;
  const v = prefs.dimOrtho === b.dataset.ortho ? '' : b.dataset.ortho;
  setDimPref('dimOrtho', v);
  if (v === 'ang') toast('Winkel: zwei Linien nacheinander antippen.', 2500);
});
// Änderung gilt für neue Maße und für markierte Maße
function setDimPref(key, val) {
  prefs[key] = val; savePrefs(); syncScalePop(); updToolbar();
  if (!S.sel || (key === 'dimOrtho' && val === 'ang')) return;
  const { p, ids } = S.sel, prop = { dimScale: 'scale', dimUnit: 'unit', dimDec: 'dec', dimOrtho: 'ortho' }[key];
  const ok = i => ids.has(i.id) && i.kind === 'dim' && !i.ang && (!i.rad || prop !== 'ortho');   // Maßstab/Einheit auch für Radien
  if (!p.items.some(ok)) return;
  const before = snap(p);
  p.items = p.items.map(i => ok(i) ? (prop === 'ortho' && !val ? (({ ortho, ...r }) => r)(i) : { ...i, [prop]: val }) : i);
  refreshPage(p); commit(p, before); renderSel(); syncScalePop();
}
$('#scalePop').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.scale) setDimPref('dimScale', +b.dataset.scale);
  else if (b.dataset.unit != null) setDimPref('dimUnit', b.dataset.unit);
  else if (b.dataset.dec != null) setDimPref('dimDec', +b.dataset.dec);
});
$('#scaleOwn').addEventListener('change', e => { const v = parseFloat(String(e.target.value).replace(',', '.')); if (v > 0) setDimPref('dimScale', v); });
/* ================= Funktionsplotter: 2D (f(x) und Kurven x(t), y(t)) und 3D (Fläche z = f(x,y), Raumkurve) =================
   Plot-Objekt: { t: 'plot', x, y, w, h, spec } – wird als Vektorzeichnung gezeichnet (auch im PDF) und bleibt änderbar. */

// ---- Sicherer Formel-Parser (kein eval): + - * / ^, Klammern, |…|, Funktionen, pi, e, Variablen, Parameter; „2x“, „3(x+1)“, „sin x“ ----
const PLOT_FN = {
  arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, sin: Math.sin, cos: Math.cos, tan: Math.tan, cot: v => 1 / Math.tan(v),
  sqrt: Math.sqrt, wurzel: Math.sqrt, abs: Math.abs, betrag: Math.abs, ln: Math.log, log: Math.log10, lg: Math.log10,
  exp: Math.exp, floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign, sgn: Math.sign
};
const PLOT_FN_NAMES = Object.keys(PLOT_FN).sort((a, b) => b.length - a.length);
const PLOT_FN_SHOW = { log: 'log₁₀', lg: 'log₁₀', sqrt: '√', wurzel: '√', asin: 'arcsin', acos: 'arccos', atan: 'arctan', sgn: 'sign' };
const PLOT_VARS = 'xyztuvφ';                       // Variablennamen – werden nie zu Parametern
/* Zehnerpotenz nur mit großem E (2E-3); kleines e ist immer die Eulersche Zahl: 2e-3x = 2e − 3x */
function plotPrepSrc(src) {
  return String(src ?? '').replace(/(\d)E([+-]?\d)/g, '$1ᴇ$2').toLowerCase().replace(/\s+/g, '').replace(/,/g, '.')
    .replace(/[·×]/g, '*').replace(/[−–]/g, '-').replace(/÷/g, '/').replace(/π/g, 'pi').replace(/²/g, '^2').replace(/³/g, '^3')
    .replace(/√/g, 'sqrt').replace(/phi|ϕ/g, 'φ').replace(/lambda/g, 'λ');
}
/* Liefert eine Funktion f(e) mit f.txt = „so wurde die Formel verstanden“.
   opt.coll (Set): unbekannte Einzelbuchstaben werden Parameter (Wert aus opt.pv, sonst 1). */
function compileExpr(src, vars, opt = {}) {
  const s = plotPrepSrc(src), pv = opt.pv, coll = opt.coll;
  if (!s) throw new Error('Bitte eine Formel eingeben.');
  let i = 0, abs = 0;
  const err = m => { throw new Error(m + (i < s.length ? ` (bei „${s.slice(i, i + 6)}“)` : '')); };
  const startsAtom = () => i < s.length && (/[0-9.(a-zφλ]/.test(s[i]) || (s[i] === '|' && !abs));
  const W = (n, p) => n.p < p ? `(${n.s})` : n.s;
  const Lf = n => n.div ? `(${n.s})` : W(n, 1);
  function expr() {
    let a = term();
    while (s[i] === '+' || s[i] === '-') {
      const op = s[i++], b = term(), l = a.f, r = b.f;
      a = { f: op === '+' ? e => l(e) + r(e) : e => l(e) - r(e), s: `${a.s} ${op === '+' ? '+' : '−'} ${b.s}`, p: 0 };
    }
    return a;
  }
  function term() {
    let a = unary();
    for (;;) {
      if (s[i] === '*' || s[i] === '/') {
        const op = s[i++], b = unary(), l = a.f, r = b.f;
        a = op === '*' ? { f: e => l(e) * r(e), s: `${Lf(a)}·${W(b, 3)}`, p: 1 } : { f: e => l(e) / r(e), s: `${W(a, 1)}/${W(b, 3)}`, p: 1, div: true };
      } else if (startsAtom()) { const b = power(), l = a.f, r = b.f; a = { f: e => l(e) * r(e), s: `${Lf(a)}·${W(b, 3)}`, p: 1 }; }      // „2x“, „x sin(x)“
      else return a;
    }
  }
  function unary() {
    if (s[i] === '-') { i++; const a = unary(), f = a.f; return { f: e => -f(e), s: '−' + W(a, 2), p: 2 }; }
    if (s[i] === '+') { i++; return unary(); }
    return power();
  }
  function power() {
    const a = atom();
    if (s[i] === '^') { i++; const b = unary(), l = a.f, r = b.f; return { f: e => Math.pow(l(e), r(e)), s: `${W(a, 4)}^${b.p >= 4 ? b.s : '(' + b.s + ')'}`, p: 3 }; }
    return a;
  }
  function atom() {
    const m = /^(\d+\.?\d*|\.\d+)(ᴇ[+-]?\d+)?/.exec(s.slice(i));
    if (m) { i += m[0].length; const v = +m[0].replace('ᴇ', 'e'); return { f: () => v, s: m[1].replace('.', ',') + (m[2] ? '·10^' + m[2].slice(1).replace('+', '') : ''), p: m[2] ? 1 : 4 }; }
    if (s[i] === '(') { i++; const k = abs; abs = 0; const a = expr(); abs = k; if (s[i] !== ')') err('Klammer „)“ fehlt'); i++; return a; }
    if (s[i] === '|' && !abs) { i++; abs++; const a = expr(); abs--; if (s[i] !== '|') err('Betragsstrich „|“ fehlt'); i++; const f = a.f; return { f: e => Math.abs(f(e)), s: `|${a.s}|`, p: 4 }; }
    for (const n of PLOT_FN_NAMES) if (s.startsWith(n, i)) {
      i += n.length; const fn = PLOT_FN[n];
      const a = s[i] === '(' ? atom() : power(), f = a.f;
      return { f: e => fn(f(e)), s: n === 'abs' || n === 'betrag' ? `|${a.s}|` : `${PLOT_FN_SHOW[n] || n}(${a.s})`, p: 4 };
    }
    if (s.startsWith('pi', i)) { i += 2; return { f: () => Math.PI, s: 'π', p: 4 }; }
    const c = s[i];
    if (c && vars.includes(c)) { i++; return { f: e => e[c], s: c, p: 4 }; }
    if (c === 'e') { i++; return { f: () => Math.E, s: 'e', p: 4 }; }
    if (c && coll && /[a-zλ]/.test(c) && !PLOT_VARS.includes(c)) { i++; coll.add(c); const v = pv?.[c] ?? 1; return { f: () => v, s: c, p: 4 }; }
    if (i >= s.length) err('Formel endet zu früh');
    if (c === ')') err('Klammer „(“ fehlt oder Klammer ist leer');
    err(`Unbekanntes Zeichen „${c}“ – erlaubt ${vars.length ? 'sind ' + vars.join(', ') : 'ist hier nur eine Zahl'}`);
  }
  const r = expr();
  if (i < s.length) err(s[i] === ')' ? 'Klammer „(“ fehlt' : s[i] === '|' ? 'Betragsstrich „|“ zu viel' : 'Unerwartetes Zeichen');
  const f = r.f; f.txt = r.s; return f;
}
const plotNum = (v, d) => {
  if (v === '' || v == null) return d;
  const n = /e/.test(String(v)) ? NaN : +String(v).replace(',', '.'); if (Number.isFinite(n)) return n;     // kleines e = Eulersche Zahl
  try { const r = compileExpr(String(v), [])({}); return Number.isFinite(r) ? r : d; } catch { return d; }   // z. B. −pi, 2pi, 1/2
};
const fmtN = v => Number.isFinite(v) ? (+v.toPrecision(4)).toLocaleString('de-DE', { maximumFractionDigits: 6 }) : '–';
// an „;“ trennen, aber nicht in Klammern
function splitTop(str, sep) {
  const out = []; let d = 0, cur = '';
  for (const ch of String(str ?? '')) {
    if (ch === '(') d++; else if (ch === ')') d--;
    if (ch === sep && d <= 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map(t => t.trim()).filter(Boolean);
}
// Zahl aus einem Feld (auch 2pi, 40/3, Parameter); leer → d
function numField(v, d, opt) {
  if (String(v ?? '').trim() === '') { if (Number.isFinite(d)) return d; throw new Error('Bitte eine Zahl eingeben'); }
  const r = compileExpr(v, [], opt)({}); if (!Number.isFinite(r)) throw new Error(`„${v}“ ergibt keine Zahl`); return r;
}
/* Punkte „(4, 18) Max; (-4, -18)“ – n Koordinaten, danach optional eine Beschriftung */
function parsePts(str, n, opt) {
  return splitTop(str, ';').map(part => {
    if (part[0] !== '(') throw new Error(`„${part}“: Punkt bitte in Klammern schreiben, z. B. ${n === 2 ? '(4, 18)' : '(1, 1, 2)'}`);
    let d = 0, k = 0;
    for (; k < part.length; k++) { if (part[k] === '(') d++; else if (part[k] === ')' && !--d) break; }
    if (d) throw new Error(`„${part}“: Klammer „)“ fehlt`);
    let co = splitTop(part.slice(1, k), ',');
    if (co.length === 2 * n && co.every(t => /^-?\d+$/.test(t))) co = Array.from({ length: n }, (_, j) => co[2 * j] + '.' + co[2 * j + 1]);   // (4,5, 18,2)
    if (co.length !== n) throw new Error(`„${part.slice(0, k + 1)}“: ${n} Koordinaten erwartet, z. B. ${n === 2 ? '(4, 18)' : '(1, 1, 2)'} – Kommazahlen mit Punkt schreiben (2.5)`);
    const c = co.map(t => { try { return numField(t, NaN, opt); } catch (e) { throw new Error(`Punkt ${part.slice(0, k + 1)}, „${t}“: ${e.message}`); } });
    return { c, lab: part.slice(k + 1).trim().replace(/^["„“']|["“”']$/g, ''), src: part };
  });
}
/* Bedingung → „Abstand“ m(x,y): m ≥ 0 ⇔ erfüllt (für Füllung und Randlinie). und/and, oder/or, nicht/not, Klammern, Ketten a < b <= c */
function compileCond(src, vars, opt = {}) {
  const s0 = String(src ?? '').replace(/≤|=</g, '<=').replace(/≥|=>/g, '>=').replace(/&&?/g, ' and ').toLowerCase().trim();
  if (!s0) throw new Error('Bitte eine Bedingung eingeben, z. B. x^2 + y^2 <= 4');
  const kwAt = (s, j, kws) => { for (const k of kws) if (s.startsWith(k, j) && !/[a-z]/.test(s[j - 1] || '') && !/[a-z]/.test(s[j + k.length] || '')) return k; return null; };
  const split = (s, kws) => {
    const out = []; let d = 0, last = 0;
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]; if (ch === '(') d++; else if (ch === ')') d--;
      else if (!d) { const k = kwAt(s, j, kws); if (k) { out.push(s.slice(last, j)); j += k.length - 1; last = j + 1; } }
    }
    out.push(s.slice(last)); return out.map(t => t.trim());
  };
  const hasCond = s => /[<>]/.test(s) || /(^|[^a-z])(and|und|or|oder|not|nicht)([^a-z]|$)/.test(s);
  function cond(s) {
    if (!s) throw new Error('Bedingung unvollständig (leerer Teil bei und/oder/nicht)');
    let p = split(s, ['or', 'oder']);
    if (p.length > 1) { const fs = p.map(cond); return { f: e => { let m = -Infinity; for (const g of fs) { const v = g.f(e); if (!(v <= m)) m = v; } return m; }, s: fs.map(g => g.s).join(' oder '), p: 0 }; }
    p = split(s, ['and', 'und']);
    if (p.length > 1) { const fs = p.map(cond); return { f: e => { let m = Infinity; for (const g of fs) { const v = g.f(e); if (v !== v) return NaN; if (v < m) m = v; } return m; }, s: fs.map(g => g.p < 1 ? `(${g.s})` : g.s).join(' und '), p: 1 }; }
    const nk = kwAt(s, 0, ['not', 'nicht']);
    if (nk || s[0] === '!') { const g = cond(s.slice(nk ? nk.length : 1).trim()); return { f: e => -g.f(e), s: 'nicht ' + (g.p < 2 || !g.leaf ? `(${g.s})` : g.s), p: 2 }; }
    if (s[0] === '(') {
      let d = 0, k = 0; for (; k < s.length; k++) { if (s[k] === '(') d++; else if (s[k] === ')' && !--d) break; }
      if (k === s.length - 1 && hasCond(s.slice(1, -1))) return cond(s.slice(1, -1).trim());
    }
    const parts = [], ops = []; let d = 0, last = 0;
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]; if (ch === '(') d++; else if (ch === ')') d--;
      else if (!d && (ch === '<' || ch === '>')) { parts.push(s.slice(last, j)); const eq = s[j + 1] === '='; ops.push(ch + (eq ? '=' : '')); if (eq) j++; last = j + 1; }
    }
    parts.push(s.slice(last));
    if (!ops.length) throw new Error(`„${s}“ ist keine Bedingung – es fehlt <, <=, > oder >=`);
    const fs = parts.map(t => { if (!t.trim()) throw new Error('Vergleich unvollständig – links oder rechts von < bzw. > fehlt etwas'); return compileExpr(t, vars, opt); });
    const n = ops.length;
    const f = e => { let m = Infinity; for (let k = 0; k < n; k++) { const a = fs[k](e), b = fs[k + 1](e), v = ops[k][0] === '<' ? b - a : a - b; if (v !== v) return NaN; if (v < m) m = v; } return m; };
    return { f, s: fs.map((g, k) => g.txt + (k < n ? ' ' + { '<': '<', '>': '>', '<=': '≤', '>=': '≥' }[ops[k]] + ' ' : '')).join(''), p: 2, leaf: true };
  }
  const r = cond(s0), f = r.f; f.txt = r.s; return f;
}
function niceStep(range, n) {
  const raw = range / Math.max(1, n), p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}
function fmtPlot(v, step) {
  const dec = Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9)));
  const r = Math.abs(v) < step * 1e-6 ? 0 : v;
  return r.toLocaleString('de-DE', { minimumFractionDigits: dec, maximumFractionDigits: dec }).replace('−', '-');
}
// robuste Wertespanne: Ausreißer (Polstellen) am Rand ignorieren
function robustRange(vals) {
  const a = vals.filter(Number.isFinite).sort((p, q) => p - q);
  if (!a.length) return [-1, 1];
  let lo = a[Math.floor(a.length * 0.02)], hi = a[Math.ceil(a.length * 0.98) - 1];
  if (a.length < 20) { lo = a[0]; hi = a[a.length - 1]; }
  if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08; return [lo - pad, hi + pad];
}
// Text: links ausgerichtet an (x, y = Grundlinie); im PDF ohne Zeichen außerhalb der Standardschrift
const PLOT_PDF_CH = { '−': '-', 'π': 'pi', '√': 'sqrt', '–': '-', '≤': '<=', '≥': '>=', 'φ': 'phi', '₀': '0', '₁': '1', '₂': '2', '₃': '3', '…': '...', '∈': 'in' };
function plotText(ctx, txt, x, y, size, color, align = 'left') {
  const pdf = typeof PdfCtx !== 'undefined' && ctx instanceof PdfCtx;
  if (pdf) txt = String(txt).replace(/[^\x20-\x7e\xa0-\xff]/g, ch => PLOT_PDF_CH[ch] || '?');
  ctx.font = `${size}px ${FONT}`; ctx.fillStyle = color; ctx.textBaseline = 'alphabetic';
  let w;
  try { w = pdf ? ctx.fontObj.widthOfTextAtSize(txt, size) : ctx.measureText(txt).width; } catch { w = txt.length * size * 0.55; }
  if (!pdf) ctx.textAlign = 'left';
  ctx.fillText(txt, align === 'center' ? x - w / 2 : align === 'right' ? x - w : x, y);
  return w;
}
// Text auf weißem Kästchen
function plotLabel(ctx, txt, x, y, size, col, align = 'left') {
  const w = String(txt).length * size * 0.56 + size * 0.4, x0 = align === 'center' ? x - w / 2 : align === 'right' ? x - w + size * 0.2 : x - size * 0.2;
  ctx.fillStyle = 'rgba(255,255,255,0.88)'; ctx.fillRect(x0, y - size * 0.85, w, size * 1.15);
  plotText(ctx, txt, x, y, size, col, align);
}
// Strecke an einem Rechteck abschneiden (Liang-Barsky); null = ganz außerhalb
function clipSegRect(x0, y0, x1, y1, L, T, R, B) {
  let t0 = 0, t1 = 1; const dx = x1 - x0, dy = y1 - y0;
  for (const [p, q] of [[-dx, x0 - L], [dx, R - x0], [-dy, y0 - T], [dy, B - y0]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p; if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}
// Vieleck an einem Rechteck abschneiden (Sutherland-Hodgman)
function clipPoly(P, L, T, R, B) {
  const cx = (a, b, x) => [x, a[1] + (x - a[0]) / (b[0] - a[0]) * (b[1] - a[1])], cy = (a, b, y) => [a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), y];
  for (const [ins, cut] of [[q => q[0] >= L, (a, b) => cx(a, b, L)], [q => q[0] <= R, (a, b) => cx(a, b, R)], [q => q[1] >= T, (a, b) => cy(a, b, T)], [q => q[1] <= B, (a, b) => cy(a, b, B)]]) {
    const out = [];
    for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length], ia = ins(a), ib = ins(b); if (ia) out.push(a); if (ia !== ib) out.push(cut(a, b)); }
    P = out; if (!P.length) break;
  }
  return P;
}
// Datenpunkte als Linienzug (an Polstellen getrennt, am Rahmen abgeschnitten)
function strokeData(ctx, P, PX, PY, L, T, R, B, jump) {
  ctx.beginPath(); let last = null;
  for (let i = 1; i < P.length; i++) {
    const [x0, y0] = P[i - 1], [x1, y1] = P[i];
    if (![x0, y0, x1, y1].every(Number.isFinite)) { last = null; continue; }
    if (jump && Math.abs(y1 - y0) > jump) { last = null; continue; }
    const cl = clipSegRect(PX(x0), PY(y0), PX(x1), PY(y1), L, T, R, B);
    if (!cl) { last = null; continue; }
    if (!last || Math.abs(last[0] - cl[0]) > 0.01 || Math.abs(last[1] - cl[1]) > 0.01) ctx.moveTo(cl[0], cl[1]);
    ctx.lineTo(cl[2], cl[3]); last = [cl[2], cl[3]];
  }
  ctx.stroke();
}
function plotArrow(ctx, x0, y0, x1, y1, col, lw, hs) {
  const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy); if (!(len > 0.4)) return;
  const h = Math.min(hs, len * 0.45), ux = dx / len, uy = dy / len, bx = x1 - ux * h, by = y1 - uy * h;
  ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(bx, by); ctx.stroke();
  ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(bx - uy * h * 0.42, by + ux * h * 0.42); ctx.lineTo(bx + uy * h * 0.42, by - ux * h * 0.42); ctx.closePath(); ctx.fill();
}
function plotDot(ctx, x, y, r, col) {
  ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(x, y, r * 1.45, 0, 2 * Math.PI); ctx.fill();
  ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.fill();
}
const hexRgb = h => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); const n = m ? parseInt(m[1], 16) : 0x1f4fd1; return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const rgbaOf = (h, a) => `rgba(${hexRgb(h).join(',')},${a})`;
const mixWhite = (h, t) => '#' + hexRgb(h).map(c => Math.round(c + (255 - c) * t).toString(16).padStart(2, '0')).join('');
const PLOT_COLORS = ['#1f4fd1', '#d0312d', '#1e8e4f', '#ef8a00', '#8a3fc2'];
const PLOT_NAMES = 'fghpqrsw';
function defaultPlotSpec(mode) {
  return mode === '3d'
    ? { mode: '3d', surf: 'sin(x)*cos(y)', cx: '', cy: '', cz: '', xmin: -3, xmax: 3, ymin: -3, ymax: 3, tmin: 0, tmax: 12.57, n: 26, az: 35, el: 28, color: true, ccol: '#d0312d' }
    : { mode: '2d', fns: [{ kind: 'fx', f: 'x^2', color: PLOT_COLORS[0] }], xmin: -5, xmax: 5, ymin: '', ymax: '', tmin: 0, tmax: 6.2832, grid: true, eq: false };
}
// Parameterwerte (Schieberegler) eines Plots
function plotPV(sp) { const o = {}; for (const [k, p] of Object.entries(sp.params || {})) o[k] = plotNum(p?.v, 1); return o; }
function drawPlot(ctx, it) {
  ctx.save();
  try { (it.spec.mode === '3d' ? drawPlot3D : drawPlot2D)(ctx, it); }
  catch (e) { plotText(ctx, 'Plot-Fehler: ' + e.message, it.x + 6, it.y + 16, 10, '#d0312d'); }
  ctx.restore();
}
/* Zeilen des 2D-Plots übersetzen. Fehler mit Zeile und Feld (auf Deutsch); fehlerhafte Zeilen werden nicht gezeichnet. */
/* ---- Analyse von f(x,y): numerische Ableitungen und kritische Punkte (grad f = 0) ---- */
function numGrad(f, x, y, h = 1e-5 * (1 + Math.abs(x) + Math.abs(y))) {
  return [(f({ x: x + h, y }) - f({ x: x - h, y })) / (2 * h), (f({ x, y: y + h }) - f({ x, y: y - h })) / (2 * h)];
}
function numHess(f, x, y, h) {
  const f0 = f({ x, y });
  return [(f({ x: x + h, y }) - 2 * f0 + f({ x: x - h, y })) / (h * h),
    (f({ x: x + h, y: y + h }) - f({ x: x + h, y: y - h }) - f({ x: x - h, y: y + h }) + f({ x: x - h, y: y - h })) / (4 * h * h),
    (f({ x, y: y + h }) - 2 * f0 + f({ x, y: y - h })) / (h * h)];
}
/* Newton-Verfahren für grad f = 0 von einem Startraster aus; Einordnung über die Hesse-Matrix.
   Ergebnis: [{ x, y, z, typ: 'Max' | 'Min' | 'Sattel' | '?' }], many = mehr gefunden als gezeigt (z. B. eine ganze Linie) */
function critPoints(f, x0, x1, y0, y1) {
  const sc = Math.max(x1 - x0, y1 - y0), hh = sc * 2e-4, N = 14, out = [];
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) { const v = f({ x: x0 + (x1 - x0) * i / N, y: y0 + (y1 - y0) * j / N }); if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
  const tolG = 1e-6 * Math.max(hi - lo, 1e-9) / sc + 1e-12;
  let many = false;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    let x = x0 + (x1 - x0) * (i + 0.5) / N, y = y0 + (y1 - y0) * (j + 0.5) / N, g = [NaN, NaN];
    for (let it = 0; it < 120; it++) {
      g = numGrad(f, x, y);
      if (!g.every(Number.isFinite) || Math.hypot(...g) === 0) break;
      const [a, b, c] = numHess(f, x, y, hh), det = a * c - b * b, hs = Math.abs(a) + Math.abs(b) + Math.abs(c);
      if (![a, b, c].every(Number.isFinite)) break;
      let dx, dy;
      if (Math.abs(det) > 1e-9 * hs * hs) { dx = (c * g[0] - b * g[1]) / det; dy = (a * g[1] - b * g[0]) / det; }
      else {                                                  // Hesse-Matrix (fast) singulär: Newton-Schritt längs des Gradienten
        const gHg = g[0] * (a * g[0] + b * g[1]) + g[1] * (b * g[0] + c * g[1]), gg = g[0] * g[0] + g[1] * g[1];
        if (!(Math.abs(gHg) > 0)) break;
        dx = g[0] * gg / gHg; dy = g[1] * gg / gHg;
      }
      const st = Math.hypot(dx, dy), mx = sc * 0.2; if (st > mx) { dx *= mx / st; dy *= mx / st; }
      x -= dx; y -= dy;
      if (x < x0 - sc || x > x1 + sc || y < y0 - sc || y > y1 + sc) break;
      if (Math.hypot(dx, dy) < sc * 1e-12) { g = numGrad(f, x, y); break; }
    }
    if (!(Math.hypot(...g) < tolG)) continue;
    // bei flachen Stellen (z. B. x^4) bleibt Newton etwas daneben: auf „schöne“ Werte (0, 1/3, π/2 …) ziehen, wenn dort auch grad f = 0
    const sx = snapNice(x, sc * 1e-3), sy = snapNice(y, sc * 1e-3);
    if ((sx !== x || sy !== y) && Math.hypot(...numGrad(f, sx, sy)) < tolG) { x = sx; y = sy; }
    const e = sc * 1e-9;
    if (x < x0 - e || x > x1 + e || y < y0 - e || y > y1 + e) continue;
    if (out.some(q => Math.hypot(q.x - x, q.y - y) < sc * 2e-3)) continue;
    if (out.length >= 12) { many = true; continue; }
    const [a, b, c] = numHess(f, x, y, hh), det = a * c - b * b, hs = Math.abs(a) + Math.abs(b) + Math.abs(c);
    let typ = !(hs > 0) || Math.abs(det) < 1e-5 * hs * hs ? '?' : det < 0 ? 'Sattel' : a < 0 ? 'Max' : 'Min';
    if (typ === '?') {                                        // Hesse-Test unentschieden: Werte auf einem kleinen Kreis vergleichen
      const f0 = f({ x, y }), r = sc * 2e-3; let up = 0, dn = 0;
      for (let q = 0; q < 16; q++) { const d = f({ x: x + r * Math.cos(q * Math.PI / 8), y: y + r * Math.sin(q * Math.PI / 8) }) - f0; if (d > 0) up++; else if (d < 0) dn++; }
      typ = up === 16 ? 'Min' : dn === 16 ? 'Max' : up && dn ? 'Sattel' : '?';
    }
    out.push({ x, y, z: f({ x, y }), typ });
  }
  return { pts: out.sort((p, q) => p.x - q.x || p.y - q.y), many };
}
function snapNice(v, tol) {
  let best = v, bd = tol;
  for (let d = 1; d <= 12; d++) { const w = Math.round(v * d) / d; if (Math.abs(w - v) < bd) { best = w; bd = Math.abs(w - v); } }
  for (let d = 1; d <= 6; d++) { const w = Math.round(v / Math.PI * d) * Math.PI / d; if (Math.abs(w - v) < bd) { best = w; bd = Math.abs(w - v); } }
  return best;
}
// Zahl schön: ganze Zahlen und einfache Brüche erkennen (1/3, -5/2), sonst 4 gültige Stellen
function fmtNice(v) {
  if (!Number.isFinite(v)) return '–';
  if (Math.abs(v) < 1e-7) return '0';
  for (let d = 1; d <= 12; d++) { const n = Math.round(v * d); if (Math.abs(v - n / d) < 1e-7 * Math.max(1, Math.abs(v))) return d === 1 ? String(n).replace('-', '−') : `${n < 0 ? '−' : ''}${Math.abs(n)}/${d}`; }
  for (let d = 1; d <= 6; d++) { const n = Math.round(v / Math.PI * d); if (n && Math.abs(v - n * Math.PI / d) < 1e-6 * Math.max(1, Math.abs(v))) return `${n < 0 ? '−' : ''}${Math.abs(n) === 1 ? '' : Math.abs(n)}π${d === 1 ? '' : '/' + d}`; }
  return fmtN(v).replace('-', '−');
}
const critLabel = q => `${q.typ === '?' ? 'krit. Punkt' : q.typ} (${fmtNice(q.x)} | ${fmtNice(q.y)})`;
function plotPrep2D(sp, pv) {
  const coll = new Set(), opt = { pv, coll }, items = [], errs = [];
  let nf = 0;
  (sp.fns || []).forEach((fn, k) => {
    const kind = fn.kind || 'fx', name = kind === 'fx' || kind === 'fxy' ? PLOT_NAMES[nf++] || 'f' : '';
    if (kind === 'fx' && !String(fn.f ?? '').trim()) return;                 // leere f(x)-Zeile: einfach nichts zeichnen
    const c = { fn, k, kind, name, color: fn.color || PLOT_COLORS[k % PLOT_COLORS.length] };
    const row = `Zeile ${k + 1}` + (name ? ` (${name})` : '');
    const F = (lbl, fnc) => { try { return fnc(); } catch (e) { throw new Error(`${row}, ${lbl}: ${e.message}`); } };
    const X = (field, lbl, vars) => F(`Feld „${lbl}“`, () => compileExpr(fn[field], vars, opt));
    try {
      if (kind === 'fx') c.f = X('f', name + '(x)', ['x']);
      else if (kind === 'param') {
        const px = X('x', 'x(t)', ['t']), py = X('y', 'y(t)', ['t']);
        c.at = t => [px({ t }), py({ t })]; c.t0 = plotNum(sp.tmin, 0); c.t1 = plotNum(sp.tmax, 2 * Math.PI);
      } else if (kind === 'polar') {
        const r = X('r', 'r(φ)', ['φ', 't']);
        c.at = t => { const v = r({ φ: t, t }); return [v * Math.cos(t), v * Math.sin(t)]; };
        c.t0 = F('Feld „φ von“', () => numField(fn.pmin, 0, opt)); c.t1 = F('Feld „φ bis“', () => numField(fn.pmax, 2 * Math.PI, opt));
      } else if (kind === 'fxy') {
        c.fxy = X('f', name + '(x,y)', ['x', 'y']);
        c.levels = []; c.extra = [];
        for (const part of splitTop(fn.c, ';')) {
          let cf = null; try { cf = compileExpr(part, [], opt); } catch {}
          if (cf) {
            const v = cf({}); if (!Number.isFinite(v)) throw new Error(`${row}, rechts vom „=“: „${part}“ ergibt keine Zahl`);
            c.levels.push({ v, lab: /^[a-z]$/i.test(part) ? `${part} = ${fmtN(v)}` : part }); continue;
          }
          const r = F(`rechts vom „=“ („${part}“)`, () => compileExpr(part, ['x', 'y'], opt)), f0 = c.fxy;
          c.extra.push({ g: e => f0(e) - r(e), lab: part });
        }
        if (String(fn.grad || '').trim()) c.grad = F('Feld „grad an“', () => parsePts(fn.grad, 2, opt));
      } else if (kind === 'pts') c.pts = F('Feld „Punkte“', () => parsePts(fn.p, 2, opt));
      else if (kind === 'vec') { c.v1 = X('v1', 'v₁(x,y)', ['x', 'y']); c.v2 = X('v2', 'v₂(x,y)', ['x', 'y']); }
      else if (kind === 'ineq') c.cond = F('Feld „Bereich“', () => compileCond(fn.f, ['x', 'y'], opt));
      else if (kind === 'area') {
        const v = c.dir = fn.dir === 'y' ? 'y' : 'x', w = v === 'x' ? 'y' : 'x';
        c.a = F(`Feld „${v} von“`, () => numField(fn.a, NaN, opt)); c.b = F(`Feld „${v} bis“`, () => numField(fn.b, NaN, opt));
        if (!(c.b > c.a)) throw new Error(`${row}: bei „${v} von … bis …“ muss der zweite Wert größer sein`);
        c.lo = X('lo', `untere Grenze für ${w}`, [v]); c.hi = X('hi', `obere Grenze für ${w}`, [v]);
      }
      items.push(c);
    } catch (e) { errs.push(e.message); }
  });
  return { items, errs, params: [...coll].sort() };
}
function drawPlot2D(ctx, it) {
  const s = it.spec, { x: X0, y: Y0, w: W, h: H } = it, fs = clamp(Math.min(W, H) * 0.04, 6, 14), lw0 = it.lw || 1.6;
  const pv = plotPV(s), { items, params } = plotPrep2D(s, pv);
  // Kurven mit Parameter (x(t), y(t) und r(φ)) und Flächen zwischen Graphen vorab abtasten (für automatische Bereiche)
  const NP = 900;
  for (const c of items) if (c.at) { c.P = []; for (let i = 0; i <= NP; i++) c.P.push(c.at(c.t0 + (c.t1 - c.t0) * i / NP)); }
  for (const c of items) if (c.kind === 'area') {
    const lo = [], hi = [], N = 300;
    for (let i = 0; i <= N; i++) {
      const v = c.a + (c.b - c.a) * i / N, e = { [c.dir]: v }, l = c.lo(e), h = c.hi(e);
      lo.push(c.dir === 'y' ? [l, v] : [v, l]); hi.push(c.dir === 'y' ? [h, v] : [v, h]);
    }
    c.poly = [...lo, ...hi.reverse()].filter(q => q.every(Number.isFinite));
  }
  let xmin = plotNum(s.xmin, NaN), xmax = plotNum(s.xmax, NaN);
  if (!Number.isFinite(xmin) || !Number.isFinite(xmax) || xmax <= xmin) {
    const xs = [];
    for (const c of items) { c.P?.forEach(q => xs.push(q[0])); c.pts?.forEach(p => xs.push(p.c[0])); c.poly?.forEach(q => xs.push(q[0])); }
    [xmin, xmax] = xs.length ? robustRange(xs) : [-5, 5];
  }
  const NF = Math.max(300, Math.round(W * 2));
  for (const c of items) if (c.f) { c.P = []; for (let i = 0; i <= NF; i++) { const x = xmin + (xmax - xmin) * i / NF; c.P.push([x, c.f({ x })]); } }
  let ymin = plotNum(s.ymin, NaN), ymax = plotNum(s.ymax, NaN);
  if (!Number.isFinite(ymin) || !Number.isFinite(ymax) || ymax <= ymin) {
    const ys = [];
    for (const c of items) { c.P?.forEach(q => { if (q[0] >= xmin && q[0] <= xmax) ys.push(q[1]); }); c.pts?.forEach(p => ys.push(p.c[1])); c.poly?.forEach(q => ys.push(q[1])); }
    if (!ys.length && items.length) { ymin = Number.isFinite(ymin) ? ymin : xmin; ymax = ymin + (xmax - xmin); }    // nur Felder: y-Bereich wie x
    else {
      const [a, b] = robustRange(ys);
      if (!Number.isFinite(ymin)) ymin = a; if (!Number.isFinite(ymax) || ymax <= ymin) ymax = Math.max(b, ymin + 1e-6);
    }
  }
  const mL = fs * 3.6, mB = fs * 2.2, mT = fs * 0.8, mR = fs * 1.2;
  let L = X0 + mL, T = Y0 + mT, R = X0 + W - mR, B = Y0 + H - mB;
  if (s.eq) {                                                         // gleiche Einheiten: Spanne der kürzeren Achse vergrößern
    const sx = (R - L) / (xmax - xmin), sy = (B - T) / (ymax - ymin);
    if (sx > sy) { const c = (xmin + xmax) / 2, r = (R - L) / sy / 2; xmin = c - r; xmax = c + r; }
    else { const c = (ymin + ymax) / 2, r = (B - T) / sx / 2; ymin = c - r; ymax = c + r; }
  }
  const PX = x => L + (x - xmin) / (xmax - xmin) * (R - L), PY = y => B - (y - ymin) / (ymax - ymin) * (B - T);
  const sxp = (R - L) / (xmax - xmin), syp = (B - T) / (ymax - ymin);
  // Abtastraster für f(x,y) und Bereiche: an die Größe gekoppelt, mit „Raster fein“ feiner
  const res = clamp(plotNum(s.res, 1), 1, 4), GN = clamp(Math.round((R - L) / 2.5 * res), 90, 480), GM = clamp(Math.round((B - T) / 2.5 * res), 90, 480);
  const grid = fz => contourGrid(fz, xmin, xmax, ymin, ymax, PX, PY, GN, GM);
  // weißer Hintergrund
  ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.rect(X0, Y0, W, H); ctx.fill();
  ctx.lineCap = 'butt'; ctx.setLineDash([]);
  // Flächen (unter dem Gitter)
  for (const c of items) {
    if (c.fxy) {
      const g = c.g = grid(c.fxy);
      if (c.levels.length || c.extra.length) c.lines = c.levels.map(l => ({ v: l.v, lab: l.lab, w: 1.2 }));
      else {
        const nl = clamp(Math.round(plotNum(c.fn.levels, 10)), 2, 40), st = niceStep(g.zmax - g.zmin, nl); c.lines = [];
        for (let v = Math.ceil(g.zmin / st) * st; v <= g.zmax + 1e-9 && c.lines.length < 60; v += st) { const lv = +v.toPrecision(12); c.lines.push({ v: lv, lab: fmtPlot(lv, st), w: Math.abs(lv) < st * 1e-6 ? 1.1 : 0.7 }); }
      }
      c.extraG = c.extra.map(x => grid(x.g));
      if (c.fn.fill !== false) contourFill(ctx, g);
    } else if (c.kind === 'vec' && (c.fn.bg === 'div' || c.fn.bg === 'rot')) vecBackground(ctx, c, L, T, R, B, xmin, ymax, sxp, syp);
    else if (c.cond) { c.g = grid(c.cond); regionFill(ctx, c.g, rgbaOf(c.color, 0.22)); }
    else if (c.poly?.length > 2) {
      const P = clipPoly(c.poly.map(([x, y]) => [PX(x), PY(y)]), L, T, R, B);
      if (P.length > 2) { ctx.fillStyle = rgbaOf(c.color, 0.22); ctx.beginPath(); P.forEach(([a, b], r) => r ? ctx.lineTo(a, b) : ctx.moveTo(a, b)); ctx.closePath(); ctx.fill(); }
    }
  }
  // Gitter, Achsen
  const stx = niceStep(xmax - xmin, (R - L) / (fs * 5)), sty = niceStep(ymax - ymin, (B - T) / (fs * 3.2));
  if (s.grid !== false) {
    ctx.strokeStyle = '#dfe3e8'; ctx.lineWidth = 0.5; ctx.beginPath();
    for (let v = Math.ceil(xmin / stx) * stx; v <= xmax + 1e-9; v += stx) { ctx.moveTo(PX(v), T); ctx.lineTo(PX(v), B); }
    for (let v = Math.ceil(ymin / sty) * sty; v <= ymax + 1e-9; v += sty) { ctx.moveTo(L, PY(v)); ctx.lineTo(R, PY(v)); }
    ctx.stroke();
  }
  ctx.strokeStyle = '#9aa1a8'; ctx.lineWidth = 0.6; ctx.beginPath(); ctx.rect(L, T, R - L, B - T); ctx.stroke();
  ctx.strokeStyle = '#2b2f34'; ctx.lineWidth = 0.9; ctx.beginPath();
  if (ymin <= 0 && ymax >= 0) { ctx.moveTo(L, PY(0)); ctx.lineTo(R, PY(0)); }
  if (xmin <= 0 && xmax >= 0) { ctx.moveTo(PX(0), T); ctx.lineTo(PX(0), B); }
  ctx.stroke();
  const lab = fs * 0.85;
  ctx.strokeStyle = '#2b2f34'; ctx.lineWidth = 0.6; ctx.beginPath();
  for (let v = Math.ceil(xmin / stx) * stx; v <= xmax + 1e-9; v += stx) { ctx.moveTo(PX(v), B); ctx.lineTo(PX(v), B + fs * 0.3); }
  for (let v = Math.ceil(ymin / sty) * sty; v <= ymax + 1e-9; v += sty) { ctx.moveTo(L, PY(v)); ctx.lineTo(L - fs * 0.3, PY(v)); }
  ctx.stroke();
  for (let v = Math.ceil(xmin / stx) * stx; v <= xmax + 1e-9; v += stx) plotText(ctx, fmtPlot(v, stx), PX(v), B + fs * 1.25, lab, '#3a3f45', 'center');
  for (let v = Math.ceil(ymin / sty) * sty; v <= ymax + 1e-9; v += sty) plotText(ctx, fmtPlot(v, sty), L - fs * 0.45, PY(v) + lab * 0.35, lab, '#3a3f45', 'right');
  plotText(ctx, 'x', R, B + fs * 2.05, fs * 0.9, '#2b2f34', 'right');
  plotText(ctx, 'y', L - fs * 0.45, T + fs * 0.2, fs * 0.9, '#2b2f34', 'right');
  // Linien: Höhenlinien, Bereichsränder, Ränder der Flächen
  for (const c of items) {
    if (c.fxy) {
      const expl = c.lines.length && c.lines[0].w === 1.2 && (c.levels.length || c.extra.length);
      contourLines(ctx, c.g, c.lines, c.color, lw0, fs, !!expl);
      c.extraG.forEach(g => contourLines(ctx, g, [{ v: 0, lab: null, w: 1.2 }], c.color, lw0, fs, true));
    } else if (c.cond) contourLines(ctx, c.g, [{ v: 0, lab: null, w: 0.6 }], c.color, lw0, fs, true);
    else if (c.poly?.length > 2) { ctx.strokeStyle = c.color; ctx.lineWidth = lw0 * 0.6; ctx.lineJoin = 'round'; strokeData(ctx, [...c.poly, c.poly[0]], PX, PY, L, T, R, B, 0); }
  }
  // Kurven
  const yr = ymax - ymin;
  for (const c of items) if (c.P) {
    ctx.strokeStyle = c.color; ctx.lineWidth = lw0; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    strokeData(ctx, c.P, PX, PY, L, T, R, B, c.f ? yr * 4 : 0);
  }
  // Vektorfeld: Pfeile auf einem Raster. Länge relativ zu einem „typischen“ großen Pfeil (90 %-Wert);
  // noch längere (z. B. nahe einer Polstelle wie 1/r) werden auf diese Länge gekürzt, sonst wären alle anderen nur Punkte.
  for (const c of items) if (c.kind === 'vec') {
    const n = clamp(Math.round(plotNum(c.fn.n, 15)), 4, 40), cw = (R - L) / n, nr = Math.max(2, Math.round((B - T) / cw)), ch = (B - T) / nr;
    const A = []; let mx = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < nr; j++) {
      const px = L + cw * (i + 0.5), py = T + ch * (j + 0.5), e = { x: xmin + (px - L) / sxp, y: ymax - (py - T) / syp };
      const a = c.v1(e) * sxp, b = -c.v2(e) * syp;
      if (Number.isFinite(a) && Number.isFinite(b)) { A.push([px, py, a, b]); mx = Math.max(mx, Math.hypot(a, b)); }
    }
    const ref = vecRef(A.map(v => Math.hypot(v[2], v[3]))), Lm = 0.85 * Math.min(cw, ch);
    for (const [px, py, a, b] of A) {
      const m = Math.hypot(a, b); if (!(m > 0)) continue;
      const k = (c.fn.norm ? Lm : Lm * Math.min(m, ref) / ref) / m;
      plotArrow(ctx, px - a * k / 2, py - b * k / 2, px + a * k / 2, py + b * k / 2, c.color, Math.max(0.6, lw0 * 0.55), Math.min(cw, ch) * 0.32);
    }
  }
  // Gradientenpfeile (zentraler Differenzenquotient); längere zuerst, damit kürzere sichtbar bleiben
  const GA = [], GV = [];
  for (const c of items) if (c.grad) {
    const V = c.grad.map(p => {
      const [x, y] = p.c, hx = 1e-5 * (1 + Math.abs(x)), hy = 1e-5 * (1 + Math.abs(y));
      const gx = (c.fxy({ x: x + hx, y }) - c.fxy({ x: x - hx, y })) / (2 * hx), gy = (c.fxy({ x, y: y + hy }) - c.fxy({ x, y: y - hy })) / (2 * hy);
      return [x, y, gx * sxp, -gy * syp];
    }).filter(v => v.every(Number.isFinite));
    GV.push([c, V]);
  }
  // gemeinsamer Maßstab für alle nicht normierten Pfeile (Längen vergleichbar)
  const mg = Math.max(0, ...GV.flatMap(([c, V]) => c.fn.gradNorm ? [] : V.map(v => Math.hypot(v[2], v[3])))), glen = Math.min(R - L, B - T) * 0.18;
  for (const [c, V] of GV) for (const [x, y, a, b] of V) {
    const m = Math.hypot(a, b); if (!(m > 0)) continue;
    const k = c.fn.gradNorm ? glen / m : glen / mg;
    GA.push({ c, px: PX(x), py: PY(y), a: a * k, b: b * k });
  }
  GA.sort((p, q) => Math.hypot(q.a, q.b) - Math.hypot(p.a, p.b));
  for (const { c, px, py, a, b } of GA) {
    const qx = px + a, qy = py + b;
    plotArrow(ctx, px, py, qx, qy, c.color, lw0 * 0.9, fs * 0.75);
    plotDot(ctx, px, py, fs * 0.18, c.color);
    const lx = clamp(qx + (a > 0 ? fs * 0.3 : -fs * 0.3), L + fs * 2.5, R - fs * 2.5), ly = clamp(qy + (b > 0 ? fs * 0.9 : -fs * 0.25), T + fs, B - fs * 0.3);
    plotLabel(ctx, 'grad ' + c.name, lx, ly, fs * 0.75, c.color, a > 0 ? 'left' : 'right');
  }
  // kritische Punkte von f(x,y) (Max, Min, Sattel) im sichtbaren Bereich
  for (const c of items) if (c.fxy && c.fn.crit) {
    const { pts, many } = critPoints(c.fxy, xmin, xmax, ymin, ymax);
    for (const q of pts) {
      const px = PX(q.x), py = PY(q.y);
      plotDot(ctx, px, py, fs * 0.28, c.color);
      plotLabel(ctx, critLabel(q), clamp(px + fs * 0.45, L + fs * 0.3, R - fs * 6), clamp(py - fs * 0.45, T + fs, B - fs * 0.3), fs * 0.78, c.color);
    }
    if (many) plotLabel(ctx, 'Sehr viele kritische Punkte (z. B. eine ganze Linie) – nur einige gezeigt', L + fs * 0.5, B - fs * 0.5, fs * 0.72, c.color);
  }
  // Punkte
  for (const c of items) if (c.pts) for (const p of c.pts) {
    const px = PX(p.c[0]), py = PY(p.c[1]);
    if (px < L - 1 || px > R + 1 || py < T - 1 || py > B + 1) continue;
    plotDot(ctx, px, py, fs * 0.26, c.color);
    if (p.lab) plotLabel(ctx, p.lab, px + fs * 0.45, py - fs * 0.4, fs * 0.8, c.color);
  }
  // Legende oben links
  let ly = T + fs * 1.1;
  const leg = (txt, col) => {
    const w = txt.length * fs * 0.5 + fs * 0.8;
    ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.beginPath(); ctx.rect(L + fs * 0.3, ly - fs * 0.95, w, fs * 1.25); ctx.fill();
    plotText(ctx, txt, L + fs * 0.6, ly, fs * 0.9, col); ly += fs * 1.3;
  };
  for (const c of items) {
    const f = c.fn;
    if (c.kind === 'fx') leg(`${c.name}(x) = ${f.f}`, c.color);
    else if (c.kind === 'param') leg(`r(t) = (${f.x}, ${f.y})`, c.color);
    else if (c.kind === 'polar') leg(`r(φ) = ${f.r}`, c.color);
    else if (c.kind === 'fxy') leg(String(f.c ?? '').trim() ? `${f.f} = ${String(f.c).trim()}` : `${c.name}(x,y) = ${f.f}`, c.color);
    else if (c.kind === 'vec') { leg(`v(x,y) = (${f.v1}, ${f.v2})`, c.color); if (c.bgInfo) leg(c.bgInfo, '#3a3f45'); }
    else if (c.kind === 'ineq') leg(String(f.f).trim(), c.color);
    else if (c.kind === 'area') { const v = c.dir, w = v === 'x' ? 'y' : 'x'; leg(`${f.lo} ≤ ${w} ≤ ${f.hi},  ${f.a} ≤ ${v} ≤ ${f.b}`, c.color); }
  }
  for (const k of params) leg(`${k} = ${fmtN(pv[k] ?? 1)}`, '#2b2f34');
}
/* f(x,y) auf einem Raster abtasten */
function contourGrid(fz, xmin, xmax, ymin, ymax, PX, PY, N = 90, M = 90) {
  const Z = [], dx = (xmax - xmin) / N, dy = (ymax - ymin) / M;
  for (let i = 0; i <= N; i++) { const r = []; Z.push(r); for (let j = 0; j <= M; j++) { const v = fz({ x: xmin + dx * i, y: ymin + dy * j }); r.push(Number.isFinite(v) ? v : NaN); } }
  const vals = []; for (const r of Z) for (const v of r) if (Number.isFinite(v)) vals.push(v);
  const [zmin, zmax] = vals.length ? robustRange(vals) : [0, 1];
  return { Z, N, M, zmin, zmax, fz, X: i => xmin + dx * i, Y: j => ymin + dy * j, gx: i => PX(xmin + dx * i), gy: j => PY(ymin + dy * j) };
}
function contourFill(ctx, g) {
  const { Z, N, M, zmin, zmax, gx, gy } = g, st = Math.max(1, Math.round(Math.max(N, M) / 120));
  for (let i = 0; i < N; i += st) for (let j = 0; j < M; j += st) {
    const i1 = Math.min(N, i + st), j1 = Math.min(M, j + st), z = (Z[i][j] + Z[i1][j] + Z[i][j1] + Z[i1][j1]) / 4; if (!Number.isFinite(z)) continue;
    ctx.fillStyle = hexOfHsl(240 - 240 * clamp((z - zmin) / (zmax - zmin || 1), 0, 1), 70, 86);
    const x0 = gx(i), x1 = gx(i1), y0 = gy(j), y1 = gy(j1);
    ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0) + 0.4, Math.abs(y1 - y0) + 0.4);
  }
}
// Marching Squares; refine: Zellen mit Linie 4×4 nachtasten (glatte Niveaulinien, auch bei kleinen Kurven)
function contourSegs(g, lv, refine) {
  const { Z, N, M, gx, gy } = g, segs = [], r = refine ? 4 : 1;
  const cell = (a, b, c, d, i0, j0, s) => {
    const e = [], P = (u0, v0, u1, v1, za, zb) => { const t = (lv - za) / (zb - za); return [gx(i0 + (u0 + (u1 - u0) * t) * s), gy(j0 + (v0 + (v1 - v0) * t) * s)]; };
    if ((a < lv) !== (b < lv)) e.push(P(0, 0, 1, 0, a, b));
    if ((b < lv) !== (c < lv)) e.push(P(1, 0, 1, 1, b, c));
    if ((c < lv) !== (d < lv)) e.push(P(1, 1, 0, 1, c, d));
    if ((d < lv) !== (a < lv)) e.push(P(0, 1, 0, 0, d, a));
    if (e.length >= 2) segs.push([e[0], e[1]]);
    if (e.length === 4) segs.push([e[2], e[3]]);
  };
  for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) {
    const a = Z[i][j], b = Z[i + 1][j], c = Z[i + 1][j + 1], d = Z[i][j + 1];
    if (!(Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d))) continue;
    const la = a < lv; if (la === (b < lv) && la === (c < lv) && la === (d < lv)) continue;
    if (r === 1) { cell(a, b, c, d, i, j, 1); continue; }
    const z = [];
    for (let p = 0; p <= r; p++) { z.push([]); for (let q = 0; q <= r; q++) z[p].push(p === 0 && q === 0 ? a : p === r && q === 0 ? b : p === r && q === r ? c : p === 0 && q === r ? d : g.fz({ x: g.X(i + p / r), y: g.Y(j + q / r) })); }
    for (let p = 0; p < r; p++) for (let q = 0; q < r; q++) {
      const A = z[p][q], Bv = z[p + 1][q], C = z[p + 1][q + 1], D = z[p][q + 1];
      if (Number.isFinite(A) && Number.isFinite(Bv) && Number.isFinite(C) && Number.isFinite(D)) cell(A, Bv, C, D, i + p / r, j + q / r, 1 / r);
    }
  }
  return segs;
}
function contourLines(ctx, g, lines, col, lw, fs, refine) {
  const { N, M, gx, gy } = g, labels = [];
  ctx.strokeStyle = col; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  lines.forEach((ln, li) => {
    const segs = contourSegs(g, ln.v, refine);
    if (!segs.length) return;
    ctx.lineWidth = lw * ln.w; ctx.beginPath();
    for (const [p, q] of segs) { ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
    ctx.stroke();
    if (ln.lab == null || ln.lab === '') return;
    // Beschriftung: ein Segment etwa entlang der Diagonale, gestaffelt je Stufe
    const f = (li + 1) / (lines.length + 1), tx = gx(0) + (gx(N) - gx(0)) * f, ty = gy(M) + (gy(0) - gy(M)) * (1 - f);
    let best = null, bd = Infinity;
    for (const [p, q] of segs) { const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2, dd = Math.hypot(mx - tx, my - ty); if (dd < bd) { bd = dd; best = [mx, my]; } }
    if (best) labels.push([String(ln.lab), best]);
  });
  const ls = fs * 0.72;
  for (const [t, [x, y]] of labels) plotLabel(ctx, t, x, y + ls * 0.35, ls, col, 'center');
}
// Bereich {m ≥ 0} füllen: volle Zellen als Streifen, Randzellen als Vieleck; alles in einem Pfad (keine Nahtlinien)
function regionFill(ctx, g, fill) {
  const { Z, N, M, gx, gy } = g;
  ctx.fillStyle = fill; ctx.beginPath();
  for (let i = 0; i < N; i++) {
    let run = -1;
    const flush = j => { if (run >= 0) { ctx.rect(gx(i), gy(j), gx(i + 1) - gx(i), gy(run) - gy(j)); run = -1; } };
    for (let j = 0; j < M; j++) {
      const c = [[i, j + 1], [i + 1, j + 1], [i + 1, j], [i, j]], z = c.map(([a, b]) => Z[a][b]), ins = z.map(v => v >= 0);
      if (ins[0] && ins[1] && ins[2] && ins[3]) { if (run < 0) run = j; continue; }
      flush(j);
      if (!ins.some(Boolean)) continue;
      const P = [];
      for (let k = 0; k < 4; k++) {
        const k2 = (k + 1) % 4; if (ins[k]) P.push([gx(c[k][0]), gy(c[k][1])]);
        if (ins[k] !== ins[k2] && Number.isFinite(z[k]) && Number.isFinite(z[k2])) { const t = z[k] / (z[k] - z[k2]); P.push([gx(c[k][0] + (c[k2][0] - c[k][0]) * t), gy(c[k][1] + (c[k2][1] - c[k][1]) * t)]); }
      }
      if (P.length >= 3) { ctx.moveTo(P[0][0], P[0][1]); for (let k = 1; k < P.length; k++) ctx.lineTo(P[k][0], P[k][1]); ctx.closePath(); }
    }
    flush(M);
  }
  ctx.fill();
}
// Hintergrund eines Vektorfelds nach div v oder rot v (rötlich > 0, bläulich < 0)
function vecBackground(ctx, c, L, T, R, B, xmin, ymax, sxp, syp) {
  const rot = c.fn.bg === 'rot', nb = clamp(Math.round((R - L) / 5), 24, 90), mb = Math.max(8, Math.round(nb * (B - T) / (R - L)));
  const cw = (R - L) / nb, ch = (B - T) / mb, V = []; let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < nb; i++) for (let j = 0; j < mb; j++) {
    const x = xmin + (cw * (i + 0.5)) / sxp, y = ymax - (ch * (j + 0.5)) / syp, hx = 1e-5 * (1 + Math.abs(x)), hy = 1e-5 * (1 + Math.abs(y));
    const v = rot ? (c.v2({ x: x + hx, y }) - c.v2({ x: x - hx, y })) / (2 * hx) - (c.v1({ x, y: y + hy }) - c.v1({ x, y: y - hy })) / (2 * hy)
      : (c.v1({ x: x + hx, y }) - c.v1({ x: x - hx, y })) / (2 * hx) + (c.v2({ x, y: y + hy }) - c.v2({ x, y: y - hy })) / (2 * hy);
    V.push(v); if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  }
  const nm = rot ? 'rot v' : 'div v';
  if (!(hi >= lo)) { c.bgInfo = `${nm}: nicht berechenbar`; return; }
  const am = Math.max(Math.abs(lo), Math.abs(hi)), snap = v => Math.abs(v) < 1e-6 * (1 + am) ? 0 : +v.toPrecision(6);
  const konst = hi - lo <= 1e-5 * (1 + am);
  c.bgInfo = konst ? `${nm} = ${fmtN(snap((lo + hi) / 2))} überall` : `${nm} von ${fmtN(snap(lo))} bis ${fmtN(snap(hi))} (rötlich > 0, bläulich < 0)`;
  if (am < 1e-9) return;
  const col = v => { const t = clamp(v / am, -1, 1); return mixWhite(t >= 0 ? '#d9443a' : '#2f63d6', 1 - Math.abs(t) * 0.3); };
  if (konst) { ctx.fillStyle = col((lo + hi) / 2); ctx.fillRect(L, T, R - L, B - T); return; }
  V.forEach((v, k) => { if (!Number.isFinite(v)) return; const i = Math.floor(k / mb), j = k % mb; ctx.fillStyle = col(v); ctx.fillRect(L + cw * i, T + ch * j, cw + 0.4, ch + 0.4); });
}
function hexOfHsl(h, s, l) {
  s /= 100; l /= 100;
  const f = n => { const k = (n + h / 30) % 12, a = s * Math.min(l, 1 - l), c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return Math.round(c * 255).toString(16).padStart(2, '0'); };
  return '#' + f(0) + f(8) + f(4);
}
/* 3D: Flächen z = f(x,y) (mehrere mit ;), Raumkurve, Parameterfläche, Punkte, Vektorfeld */
function plotPrep3D(sp, pv) {
  const coll = new Set(), opt = { pv, coll }, errs = [], r = { surfs: [], cur: null, ps: null, pts: [], vf: null };
  const T = (lbl, fnc) => { try { return fnc(); } catch (e) { errs.push(`${lbl}: ${e.message}`); return null; } };
  const parts = splitTop(sp.surf, ';');
  parts.forEach((src, k) => { const f = T(parts.length > 1 ? `Fläche ${k + 1} (z = ${src})` : 'Fläche z = …', () => compileExpr(src, ['x', 'y'], opt)); if (f) r.surfs.push({ f, src }); });
  const three = (keys, vars, name, lbls) => {
    const v = keys.map(k => String(sp[k] ?? '').trim());
    if (v.every(Boolean)) { const fs = v.map((src, j) => T(`${name}, Feld „${lbls[j]}“`, () => compileExpr(src, vars, opt))); return fs.every(Boolean) ? fs : null; }
    if (v.some(Boolean)) errs.push(`${name}: bitte alle drei Felder ausfüllen (${lbls.join(', ')})`);
    return null;
  };
  r.cur = three(['cx', 'cy', 'cz'], ['t'], 'Raumkurve', ['x(t)', 'y(t)', 'z(t)']);
  r.ps = three(['psx', 'psy', 'psz'], ['u', 'v'], 'Parameterfläche', ['x(u,v)', 'y(u,v)', 'z(u,v)']);
  r.vf = three(['vfx', 'vfy', 'vfz'], ['x', 'y', 'z'], 'Vektorfeld', ['v₁', 'v₂', 'v₃']);
  if (String(sp.pts || '').trim()) r.pts = T('Punkte', () => parsePts(sp.pts, 3, opt)) || [];
  // implizite Flächen „links = rechts“ (optional „Name: …“), z. B. x^2+y^2+z^2 = 1
  r.imp = [];
  splitTop(sp.imp, ';').forEach((part, k) => {
    let src = part, name = PLOT_NAMES[k] || 'f';
    const nm = /^([a-zA-Z][a-zA-Z0-9]{0,2})\s*:\s*(.+)$/.exec(part); if (nm) { name = nm[1]; src = nm[2]; }
    const f = T(`Fläche ${name} („${src}“)`, () => {
      const eq = src.split(/(?<![<>=!])=(?!=)/);
      if (eq.length > 2) throw new Error('bitte nur ein „=“');
      const L = compileExpr(eq[0], ['x', 'y', 'z'], opt), R = eq.length > 1 ? compileExpr(eq[1], ['x', 'y', 'z'], opt) : null;
      return R ? e => L(e) - R(e) : L;
    });
    if (f) r.imp.push({ f, src, name, color: PLOT_COLORS[(k + 1) % PLOT_COLORS.length] });
  });
  r.grad = String(sp.grad || '').trim() ? T('grad an', () => parsePts(sp.grad, 3, opt)) || [] : [];
  // Analyse der ersten Fläche: Punkt P, Richtung v
  if (String(sp.tp || '').trim()) { const q = T('Punkt P', () => parsePts(sp.tp, 2, opt)); r.tp = q?.[0]?.c || null; }
  if (String(sp.tdir || '').trim()) {
    const q = T('Richtung v', () => parsePts(sp.tdir, 2, opt)), v = q?.[0]?.c;
    if (v && Math.hypot(...v) > 0) r.tdir = v; else if (v) errs.push('Richtung v: der Vektor darf nicht (0, 0) sein');
  }
  if ((r.tp || sp.crit) && !r.surfs.length) errs.push('Analyse: bitte oben eine Fläche z = f(x,y) eingeben');
  if ((r.tdir || sp.tan || sp.tgrad) && !r.tp && r.surfs.length) errs.push('Analyse: bitte einen Punkt P = (x₀, y₀) eingeben');
  if (r.ps) {
    r.u0 = T('Parameterfläche, „u von“', () => numField(sp.umin, 0, opt)) ?? 0; r.u1 = T('Parameterfläche, „u bis“', () => numField(sp.umax, Math.PI, opt)) ?? Math.PI;
    r.v0 = T('Parameterfläche, „v von“', () => numField(sp.vmin, 0, opt)) ?? 0; r.v1 = T('Parameterfläche, „v bis“', () => numField(sp.vmax, 2 * Math.PI, opt)) ?? 2 * Math.PI;
  }
  return { ...r, errs, params: [...coll].sort() };
}
function drawPlot3D(ctx, it) {
  const s = it.spec, { x: X0, y: Y0, w: W, h: H } = it, fs = clamp(Math.min(W, H) * 0.04, 6, 14);
  const pv = plotPV(s), D = plotPrep3D(s, pv), surfs = D.surfs;
  if (!surfs.length && !D.cur && !D.ps && !D.pts.length && !D.vf && !D.imp.length) throw new Error(D.errs[0] || 'Fläche oder Raumkurve eingeben');
  const n = clamp(Math.round(plotNum(s.n, 26)), 6, 60);
  let xmin = plotNum(s.xmin, -3), xmax = plotNum(s.xmax, 3), ymin = plotNum(s.ymin, -3), ymax = plotNum(s.ymax, 3);
  const tmin = plotNum(s.tmin, 0), tmax = plotNum(s.tmax, 2 * Math.PI);
  const CP = []; if (D.cur) for (let i = 0; i <= 400; i++) { const t = tmin + (tmax - tmin) * i / 400; CP.push(D.cur.map(f => f({ t }))); }
  const PS = []; if (D.ps) for (let i = 0; i <= n; i++) { PS.push([]); for (let j = 0; j <= n; j++) { const e = { u: D.u0 + (D.u1 - D.u0) * i / n, v: D.v0 + (D.v1 - D.v0) * j / n }; PS[i].push(D.ps.map(f => f(e))); } }
  const PT = D.pts.map(p => p.c);
  if (!surfs.length && !D.vf && !D.imp.length) {                    // ohne z = f(x,y): Achsen aus den Daten
    const all = [...CP, ...PS.flat(), ...PT].filter(q => q.every(Number.isFinite));
    if (all.length) { [xmin, xmax] = robustRange(all.map(q => q[0])); [ymin, ymax] = robustRange(all.map(q => q[1])); }
  }
  const vz0 = plotNum(s.vzmin, xmin), vz1 = plotNum(s.vzmax, xmax);
  const Zs = surfs.map(sf => { const Z = []; for (let i = 0; i <= n; i++) { Z.push([]); for (let j = 0; j <= n; j++) Z[i].push(sf.f({ x: xmin + (xmax - xmin) * i / n, y: ymin + (ymax - ymin) * j / n })); } return Z; });
  const zs = [...Zs.flat(2), ...CP.map(q => q[2]), ...PS.flat().map(q => q[2]), ...PT.map(q => q[2])];
  if (D.vf) zs.push(vz0, vz1);
  const iz0 = plotNum(s.zmin, xmin), iz1 = plotNum(s.zmax, xmax);
  if (D.imp.length) zs.push(iz0, iz1);
  const [zmin, zmax] = robustRange(zs);
  const xc = (xmin + xmax) / 2, yc = (ymin + ymax) / 2, zc = (zmin + zmax) / 2;
  let Rx = (xmax - xmin) / 2, Ry = (ymax - ymin) / 2, Rz = (zmax - zmin) / 2 / 0.75, hu = 1, hv = 1, hw = 0.75;
  if ((D.ps || D.vf || D.imp.length) && !surfs.length) { const Rm = Math.max(Rx, Ry, Rz); hu = Rx / Rm; hv = Ry / Rm; hw = (zmax - zmin) / 2 / Rm; Rx = Ry = Rz = Rm; }   // gleiche Einheiten (Kugel bleibt rund)
  const U = x => (x - xc) / Rx, V = y => (y - yc) / Ry, Wz = z => (z - zc) / Rz;
  const az = plotNum(s.az, 35) * Math.PI / 180, el = plotNum(s.el, 28) * Math.PI / 180, ca = Math.cos(az), sa = Math.sin(az), ce = Math.cos(el), se = Math.sin(el);
  const proj = (u, v, w) => { const x1 = u * ca - v * sa, y1 = u * sa + v * ca; return [x1, -(w * ce + y1 * se), -y1 * ce + w * se]; };
  const C = (a, b, c) => [a * hu, b * hv, c * hw];
  const corners = []; for (const a of [-1, 1]) for (const b of [-1, 1]) for (const c of [-1, 1]) corners.push(proj(...C(a, b, c)));
  const cxs = corners.map(c => c[0]), cys = corners.map(c => c[1]);
  const m = fs * 2.2, bw = Math.max(...cxs) - Math.min(...cxs), bh = Math.max(...cys) - Math.min(...cys);
  const k = Math.min((W - 2 * m) / bw, (H - 2 * m - fs * 1.4) / bh), ox = X0 + W / 2 - (Math.min(...cxs) + bw / 2) * k, oy = Y0 + fs * 1.4 + (H - fs * 1.4) / 2 - (Math.min(...cys) + bh / 2) * k;
  const S2 = (u, v, w) => { const [a, b, d] = proj(u, v, w); return [ox + a * k, oy + b * k, d]; };
  ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.rect(X0, Y0, W, H); ctx.fill();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.setLineDash([]);
  // Quader und Achsen
  const E = []; for (const a of [-1, 1]) for (const b of [-1, 1]) E.push([C(-1, a, b), C(1, a, b)], [C(a, -1, b), C(a, 1, b)], [C(a, b, -1), C(a, b, 1)]);
  ctx.strokeStyle = '#c3c8ce'; ctx.lineWidth = 0.5; ctx.beginPath();
  for (const [a, b] of E) { const p = S2(...a), q = S2(...b); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); }
  ctx.stroke();
  const lab = fs * 0.8, col = '#3a3f45';
  const pick = cands => cands.map(c => [c, S2(...c[0])[1] + S2(...c[1])[1]]).sort((p, q) => q[1] - p[1])[0][0];
  const ex = pick([[C(-1, -1, -1), C(1, -1, -1)], [C(-1, 1, -1), C(1, 1, -1)]]), ey = pick([[C(-1, -1, -1), C(-1, 1, -1)], [C(1, -1, -1), C(1, 1, -1)]]);
  const lbl = (edge, a, b, name) => {
    const p = S2(...edge[0]), q = S2(...edge[1]), mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
    plotText(ctx, fmtPlot(a, Math.abs(b - a) / 10), p[0], p[1] + fs * 1.1, lab, col, 'center');
    plotText(ctx, fmtPlot(b, Math.abs(b - a) / 10), q[0], q[1] + fs * 1.1, lab, col, 'center');
    plotText(ctx, name, mx, my + fs * 1.9, fs * 0.95, '#2b2f34', 'center');
  };
  lbl(ex, xmin, xmax, 'x'); lbl(ey, ymin, ymax, 'y');
  const zpick = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([u, v]) => [u * hu, v * hv, S2(u * hu, v * hv, 0)[0]]).sort((p, q) => p[2] - q[2])[0];
  const z0 = S2(zpick[0], zpick[1], -hw), z1 = S2(zpick[0], zpick[1], hw);
  plotText(ctx, fmtPlot(zmin, (zmax - zmin) / 10), z0[0] - fs * 0.4, z0[1], lab, col, 'right');
  plotText(ctx, fmtPlot(zmax, (zmax - zmin) / 10), z1[0] - fs * 0.4, z1[1] + lab * 0.3, lab, col, 'right');
  plotText(ctx, 'z', z1[0] - fs * 0.4, z1[1] - fs * 0.9, fs * 0.95, '#2b2f34', 'right');
  // Flächen: alle Vierecke gemeinsam von hinten nach vorne
  const Q = [], hue = t => hexOfHsl(240 - 240 * clamp(t, 0, 1), 70, 72);
  const quad = (P3, fill, stroke) => { const P = P3.map(([x, y, z]) => S2(U(x), V(y), clamp(Wz(z), -hw, hw))); Q.push([P, P.reduce((a, p) => a + p[2], 0) / P.length, fill, stroke]); };
  surfs.forEach((sf, si) => {
    const Z = Zs[si], tint = mixWhite(PLOT_COLORS[si % PLOT_COLORS.length], 0.5);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const zz = [Z[i][j], Z[i + 1][j], Z[i + 1][j + 1], Z[i][j + 1]]; if (!zz.every(Number.isFinite)) continue;
      const xs = [i, i + 1, i + 1, i].map(a => xmin + (xmax - xmin) * a / n), ys = [j, j, j + 1, j + 1].map(b => ymin + (ymax - ymin) * b / n);
      const zm = (zz[0] + zz[1] + zz[2] + zz[3]) / 4;
      quad(zz.map((z, r) => [xs[r], ys[r], z]), si ? tint : s.color === false ? '#ffffff' : hue((zm - zmin) / (zmax - zmin)));
    }
  });
  if (PS.length) {
    const tint = mixWhite(PLOT_COLORS[(surfs.length + 3) % PLOT_COLORS.length], 0.5);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const P3 = [PS[i][j], PS[i + 1][j], PS[i + 1][j + 1], PS[i][j + 1]]; if (!P3.every(q => q.every(Number.isFinite))) continue;
      const zm = P3.reduce((a, q) => a + q[2], 0) / 4;
      quad(P3, !surfs.length && s.color !== false ? hue((zm - zmin) / (zmax - zmin)) : tint);
    }
  }
  // implizite Flächen g(x,y,z) = c: Marching Tetrahedra, schattiert
  const LT = [0.35, -0.45, 0.82].map(v => v / Math.hypot(0.35, 0.45, 0.82));
  const TETS = [[0, 1, 3, 7], [0, 1, 5, 7], [0, 2, 3, 7], [0, 2, 6, 7], [0, 4, 5, 7], [0, 4, 6, 7]];
  D.imp.forEach(im => {
    const G = clamp(Math.round(n * 0.85), 10, 36), G1 = G + 1, VA = new Float64Array(G1 * G1 * G1);
    const gx = i => xmin + (xmax - xmin) * i / G, gy = j => ymin + (ymax - ymin) * j / G, gz = q => iz0 + (iz1 - iz0) * q / G, id = (i, j, q) => (i * G1 + j) * G1 + q;
    for (let i = 0; i <= G; i++) for (let j = 0; j <= G; j++) for (let q = 0; q <= G; q++) VA[id(i, j, q)] = im.f({ x: gx(i), y: gy(j), z: gz(q) });
    const base = hexRgb(mixWhite(im.color, 0.3));
    const poly = P3 => {
      const a = P3.map(([x, y, z]) => [U(x), V(y), Wz(z)]), u = a[1].map((v, r) => v - a[0][r]), w = a[2].map((v, r) => v - a[0][r]);
      const nx = u[1] * w[2] - u[2] * w[1], ny = u[2] * w[0] - u[0] * w[2], nz = u[0] * w[1] - u[1] * w[0], m = Math.hypot(nx, ny, nz);
      const f = 0.58 + 0.42 * (m > 0 ? Math.abs(nx * LT[0] + ny * LT[1] + nz * LT[2]) / m : 0.5);
      const col = '#' + base.map(c => Math.round(c * f).toString(16).padStart(2, '0')).join('');
      quad(P3, col, col);
    };
    const cv = new Array(8), cp = new Array(8);
    for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) for (let q = 0; q < G; q++) {
      let neg = 0, bad = false;
      for (let c = 0; c < 8; c++) {
        const di = c & 1, dj = c >> 1 & 1, dq = c >> 2 & 1, v = VA[id(i + di, j + dj, q + dq)];
        if (!Number.isFinite(v)) { bad = true; break; }
        cv[c] = v; cp[c] = [gx(i + di), gy(j + dj), gz(q + dq)]; if (v < 0) neg++;
      }
      if (bad || neg === 0 || neg === 8) continue;
      const L = (a, b) => { const t = cv[a] / (cv[a] - cv[b]); return cp[a].map((v, r) => v + (cp[b][r] - v) * t); };
      for (const T4 of TETS) {
        const ins = T4.filter(c => cv[c] < 0), out = T4.filter(c => cv[c] >= 0);
        if (ins.length === 1 || ins.length === 3) { const [lone, others] = ins.length === 1 ? [ins[0], out] : [out[0], ins]; poly(others.map(o => L(lone, o))); }
        else if (ins.length === 2) { const [a, b] = ins, [c, d] = out; poly([L(a, c), L(a, d), L(b, d), L(b, c)]); }
      }
    }
  });
  // Analyse der ersten Fläche in P: Wert, Gradient, Tangentialebene
  const AF = surfs[0]?.f, P0 = AF && D.tp ? (() => { const [x, y] = D.tp, z = AF({ x, y }), g = numGrad(AF, x, y); return [x, y, z, g].flat().every(Number.isFinite) ? { x, y, z, g } : null; })() : null;
  const TQ = [];                                     // Tangentialebene: halbdurchsichtig über die Fläche gelegt
  if (P0 && s.tan) {
    const hs = 0.22 * Math.min(xmax - xmin, ymax - ymin), G = 8, Tz = (x, y) => P0.z + P0.g[0] * (x - P0.x) + P0.g[1] * (y - P0.y);
    for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) {
      const xs = [i, i + 1, i + 1, i].map(a => P0.x - hs + 2 * hs * a / G), ys = [j, j, j + 1, j + 1].map(b => P0.y - hs + 2 * hs * b / G);
      const P3 = xs.map((x, r) => [x, ys[r], Tz(x, ys[r])]);
      if (P3.some(([x, y, z]) => x < xmin || x > xmax || y < ymin || y > ymax || z < zmin || z > zmax)) continue;
      TQ.push(P3.map(([x, y, z]) => S2(U(x), V(y), Wz(z))));
    }
  }
  if (Q.length) {
    Q.sort((a, b) => a[1] - b[1]);
    const lw = Math.max(0.3, 0.45 * Math.min(1, k / 120));
    for (const [P, , fill, stroke] of Q) {
      ctx.strokeStyle = stroke || 'rgba(40,44,48,0.55)'; ctx.lineWidth = stroke ? 0.35 : lw;
      ctx.fillStyle = fill;
      ctx.beginPath(); P.forEach(([a, b], r) => r ? ctx.lineTo(a, b) : ctx.moveTo(a, b)); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
  }
  if (TQ.length) {
    ctx.fillStyle = 'rgba(239,138,0,0.42)'; ctx.beginPath();
    for (const P of TQ) { P.forEach(([a, b], r) => r ? ctx.lineTo(a, b) : ctx.moveTo(a, b)); ctx.closePath(); }
    ctx.fill();
    ctx.strokeStyle = 'rgba(170,90,0,0.55)'; ctx.lineWidth = 0.4; ctx.stroke();
  }
  // Raumkurve obendrauf
  if (CP.length) {
    ctx.strokeStyle = s.ccol || '#d0312d'; ctx.lineWidth = it.lw || 1.8; ctx.beginPath(); let pen = false;
    for (const [x, y, z] of CP) {
      if (![x, y, z].every(Number.isFinite)) { pen = false; continue; }
      const [a, b] = S2(clamp(U(x), -1.05 * hu, 1.05 * hu), clamp(V(y), -1.05 * hv, 1.05 * hv), clamp(Wz(z), -1.07 * hw, 1.07 * hw));
      pen ? ctx.lineTo(a, b) : ctx.moveTo(a, b); pen = true;
    }
    ctx.stroke();
  }
  // Vektorfeld: Pfeile auf grobem Raster (hinten zuerst)
  if (D.vf) {
    const kk = clamp(Math.round(plotNum(s.vn, 5)), 2, 15), A = []; let mx = 0;
    for (let a = 0; a < kk; a++) for (let b = 0; b < kk; b++) for (let c = 0; c < kk; c++) {
      const e = { x: xmin + (xmax - xmin) * (a + 0.5) / kk, y: ymin + (ymax - ymin) * (b + 0.5) / kk, z: vz0 + (vz1 - vz0) * (c + 0.5) / kk };
      const v = [D.vf[0](e) / Rx, D.vf[1](e) / Ry, D.vf[2](e) / Rz];
      if (!v.every(Number.isFinite)) continue;
      A.push([U(e.x), V(e.y), Wz(e.z), v]); mx = Math.max(mx, Math.hypot(...v));
    }
    const cell = Math.min(2 * hu, 2 * hv, 2 * hw) / kk * 0.85, col3 = PLOT_COLORS[4];
    const ref = vecRef(A.map(a => Math.hypot(...a[3])));
    A.filter(a => Math.hypot(...a[3]) > 0).map(([u, v, w, d]) => { const m = Math.hypot(...d), f = (s.vnorm ? cell : cell * Math.min(m, ref) / ref) / m / 2, p = S2(u - d[0] * f, v - d[1] * f, w - d[2] * f), q = S2(u + d[0] * f, v + d[1] * f, w + d[2] * f); return [p, q, (p[2] + q[2]) / 2]; })
      .sort((a, b) => a[2] - b[2]).forEach(([p, q]) => plotArrow(ctx, p[0], p[1], q[0], q[1], col3, Math.max(0.6, (it.lw || 1.6) * 0.55), fs * 0.6));
  }
  // Gradientenpfeile der Flächen g(x,y,z) an den Punkten (zentraler Differenzenquotient)
  if (D.grad.length && D.imp.length) {
    const A = [];
    for (const im of D.imp) for (const p of D.grad) {
      const [x, y, z] = p.c, h = c => 1e-5 * (1 + Math.abs(c)), f = im.f;
      const g = [(f({ x: x + h(x), y, z }) - f({ x: x - h(x), y, z })) / (2 * h(x)), (f({ x, y: y + h(y), z }) - f({ x, y: y - h(y), z })) / (2 * h(y)), (f({ x, y, z: z + h(z) }) - f({ x, y, z: z - h(z) })) / (2 * h(z))];
      const nv = [g[0] / Rx, g[1] / Ry, g[2] / Rz], m = Math.hypot(...nv);
      if (Number.isFinite(m) && m > 0) A.push({ im, p: [U(x), V(y), Wz(z)], nv, m });
    }
    const mx = Math.max(0, ...A.map(a => a.m)), len = 0.4 * Math.max(hu, hv, hw);
    A.sort((a, b) => b.m - a.m).forEach(({ im, p, nv, m }, ai) => {
      const kk = s.gradNorm ? len / m : len / mx, a = S2(...p), b = S2(p[0] + nv[0] * kk, p[1] + nv[1] * kk, p[2] + nv[2] * kk);
      plotArrow(ctx, a[0], a[1], b[0], b[1], im.color, (it.lw || 1.6) * 0.9, fs * 0.75);
      plotDot(ctx, a[0], a[1], fs * 0.2, '#2b2f34');
      plotLabel(ctx, 'grad ' + im.name, b[0] + (b[0] >= a[0] ? fs * 0.3 : -fs * 0.3), b[1] - fs * 0.3 - ai * fs * 0.85, fs * 0.75, im.color, b[0] >= a[0] ? 'left' : 'right');
    });
  }
  // kritische Punkte der ersten Fläche
  let critMany = false;
  if (AF && s.crit) {
    const { pts, many } = critPoints(AF, xmin, xmax, ymin, ymax); critMany = many;
    for (const q of pts) {
      if (q.z < zmin || q.z > zmax) continue;
      const a = S2(U(q.x), V(q.y), Wz(q.z)), b = S2(U(q.x), V(q.y), -hw);
      ctx.strokeStyle = '#6b7178'; ctx.lineWidth = 0.6; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
      const col = q.typ === 'Max' ? '#d0312d' : q.typ === 'Min' ? '#1f4fd1' : '#1e8e4f';
      plotDot(ctx, a[0], a[1], fs * 0.28, col);
      plotLabel(ctx, critLabel(q), a[0] + fs * 0.45, a[1] - fs * 0.45, fs * 0.75, col);
    }
  }
  // Punkt P mit Gradient (unten in der x-y-Ebene) und Richtungsableitung (Schnittkurve über der Geraden durch P in Richtung v)
  let Dv = NaN;
  if (P0) {
    const inBox = (x, y) => x >= xmin && x <= xmax && y >= ymin && y <= ymax, fl = (x, y) => S2(U(x), V(y), -hw), Lr = 0.28 * Math.min(xmax - xmin, ymax - ymin);
    const a = S2(U(P0.x), V(P0.y), clamp(Wz(P0.z), -hw, hw)), b = fl(P0.x, P0.y);
    ctx.strokeStyle = '#6b7178'; ctx.lineWidth = 0.6; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
    if (D.tdir) {
      const m = Math.hypot(...D.tdir), ux = D.tdir[0] / m, uy = D.tdir[1] / m, col = PLOT_COLORS[4], tl = 2 * Math.hypot(xmax - xmin, ymax - ymin);
      Dv = P0.g[0] * ux + P0.g[1] * uy;
      // Gerade durch P am Boden (gestrichelt) und Schnittkurve auf der Fläche
      ctx.strokeStyle = col; ctx.lineWidth = 0.8; ctx.setLineDash([4, 3]); ctx.beginPath(); let pen = false;
      for (let i = 0; i <= 200; i++) { const t = -tl + 2 * tl * i / 200, x = P0.x + t * ux, y = P0.y + t * uy; if (!inBox(x, y)) { pen = false; continue; } const q = fl(x, y); pen ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); pen = true; }
      ctx.stroke(); ctx.setLineDash([]);
      ctx.lineWidth = (it.lw || 1.6) * 1.4; ctx.beginPath(); pen = false;
      for (let i = 0; i <= 400; i++) {
        const t = -tl + 2 * tl * i / 400, x = P0.x + t * ux, y = P0.y + t * uy, z = AF({ x, y });
        if (!inBox(x, y) || !Number.isFinite(z) || z < zmin || z > zmax) { pen = false; continue; }
        const q = S2(U(x), V(y), Wz(z)); pen ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); pen = true;
      }
      ctx.stroke();
      // Tangente in Richtung v (Steigung D_v f)
      const t0 = S2(U(P0.x - Lr * ux), V(P0.y - Lr * uy), clamp(Wz(P0.z - Lr * Dv), -hw, hw)), t1 = S2(U(P0.x + Lr * ux), V(P0.y + Lr * uy), clamp(Wz(P0.z + Lr * Dv), -hw, hw));
      ctx.strokeStyle = '#2b2f34'; ctx.lineWidth = (it.lw || 1.6) * 0.9; ctx.beginPath(); ctx.moveTo(t0[0], t0[1]); ctx.lineTo(t1[0], t1[1]); ctx.stroke();
      // Richtungspfeil v am Boden
      const v1 = fl(P0.x + Lr * ux, P0.y + Lr * uy);
      plotArrow(ctx, b[0], b[1], v1[0], v1[1], col, (it.lw || 1.6) * 0.9, fs * 0.7);
      plotLabel(ctx, 'v', v1[0] + fs * 0.3, v1[1] + fs * 0.3, fs * 0.8, col);
    }
    if (s.tgrad) {
      const gm = Math.hypot(...P0.g);
      if (gm > 0) {
        const q = fl(P0.x + Lr * P0.g[0] / gm, P0.y + Lr * P0.g[1] / gm);
        plotArrow(ctx, b[0], b[1], q[0], q[1], '#d0312d', (it.lw || 1.6) * 0.9, fs * 0.7);
        plotLabel(ctx, 'grad f', q[0] + fs * 0.3, q[1] - fs * 0.2, fs * 0.8, '#d0312d');
      }
    }
    plotDot(ctx, b[0], b[1], fs * 0.18, '#6b7178');
    plotDot(ctx, a[0], a[1], fs * 0.28, '#2b2f34');
    plotLabel(ctx, 'P', a[0] + fs * 0.45, a[1] - fs * 0.45, fs * 0.85, '#2b2f34');
  }
  // Punkte (mit gestrichelter Lotlinie zum Boden)
  D.pts.forEach(p => {
    const [x, y, z] = p.c, a = S2(U(x), V(y), Wz(z)), b = S2(U(x), V(y), -hw);
    ctx.strokeStyle = '#6b7178'; ctx.lineWidth = 0.6; ctx.setLineDash([2, 2]); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); ctx.setLineDash([]);
    plotDot(ctx, a[0], a[1], fs * 0.26, '#2b2f34');
    if (p.lab) plotLabel(ctx, p.lab, a[0] + fs * 0.45, a[1] - fs * 0.4, fs * 0.8, '#2b2f34');
  });
  // Legende
  let ly = Y0 + fs * 1.2;
  const leg = (t, c) => { plotText(ctx, t, X0 + fs * 0.6, ly, fs * 0.9, c); ly += fs * 1.3; };
  surfs.forEach((sf, si) => leg('z = ' + sf.src, si ? PLOT_COLORS[si % PLOT_COLORS.length] : '#2b2f34'));
  if (CP.length) leg(`r(t) = (${s.cx}, ${s.cy}, ${s.cz})`, s.ccol || '#d0312d');
  if (D.ps) leg(`(x, y, z) = (${s.psx}, ${s.psy}, ${s.psz})`, surfs.length ? PLOT_COLORS[(surfs.length + 3) % PLOT_COLORS.length] : '#2b2f34');
  if (D.vf) leg(`v = (${s.vfx}, ${s.vfy}, ${s.vfz})`, PLOT_COLORS[4]);
  D.imp.forEach(im => leg(`${im.name}: ${im.src}`, im.color));
  if (P0) {
    const [gx, gy] = P0.g, F = fmtNice, lin = (c, v, v0) => { if (Math.abs(c) < 1e-9) return ''; const t = v0 === 0 ? v : `(${v} − ${F(v0)})`.replace('− −', '+ '); return ` ${c < 0 ? '−' : '+'} ${Math.abs(Math.abs(c) - 1) < 1e-9 ? '' : F(Math.abs(c)) + '·'}${t}`; };
    leg(`P = (${F(P0.x)} | ${F(P0.y)} | ${F(P0.z)})`, '#2b2f34');
    if (s.tgrad || s.tan || D.tdir) leg(`grad f(P) = (${F(gx)} | ${F(gy)})`, '#d0312d');
    if (s.tan) leg(`Tangentialebene: z = ${F(P0.z)}${lin(gx, 'x', P0.x)}${lin(gy, 'y', P0.y)}`, '#b86a00');
    if (D.tdir) leg(`Richtungsableitung: D_v f(P) = grad f · v/|v| = ${F(Dv)}`, PLOT_COLORS[4]);
  }
  if (AF && D.tp && !P0) leg('Punkt P: dort ist f nicht definiert oder nicht differenzierbar', '#d0312d');
  if (critMany) leg('Sehr viele kritische Punkte (z. B. eine Linie) – nur einige gezeigt', '#1e8e4f');
  for (const kp of D.params) leg(`${kp} = ${fmtN(pv[kp] ?? 1)}`, '#2b2f34');
}

// ---- Plot-Fenster ----
let plotCtx = null;          // { p, it (beim Bearbeiten), spec }
const PLOT_MAX_ROWS = 8;
/* Arten von Zeilen: Titel, kurzes Beispiel (Menü) und Hilfe (unter der Zeile, solange man darin tippt) */
const PLOT_KINDS = {
  fx: ['Graph y = f(x)', 'z. B. x^2 − 3x + 1', 'Graph einer Funktion von x. Beispiele: x^2 − 3x + 1 · sin(x)/x · e^(−x^2)'],
  fxy: ['Höhenlinien / Kurve f(x,y)', 'z. B. x^2 + y^2 = 4 → Kreis', 'Rechts vom „=“: eine Zahl → diese eine Linie · mehrere Zahlen mit ; (40; −40) · ein Term mit x, y → Kurve „links = rechts“ · leer lassen → viele Höhenlinien'],
  param: ['Kurve x(t), y(t)', 'z. B. (cos t, sin t) → Kreis', 'Kurve mit Parameter t – den Bereich für t stellst du unten ein. Beispiel: x = cos(t), y = sin(t) ergibt einen Kreis'],
  polar: ['Polarkurve r(φ)', 'z. B. r = 1 + cos(phi)', 'Abstand r vom Ursprung abhängig vom Winkel φ (schreib phi oder t). Beispiel: 1 + cos(phi)'],
  pts: ['Punkte', 'z. B. (4, 18) Max', 'Punkte in Klammern, mit ; trennen, Name dahinter: (4, 18) Max; (0, 0) Sattel. Auch Rechnungen wie (40/3, 25/3)'],
  vec: ['Vektorfeld v(x,y)', 'z. B. (−y, x) → Wirbel', 'An jeder Stelle ein Pfeil v = (v₁, v₂). Beispiel: v₁ = −y, v₂ = x ergibt einen Wirbel. „Hintergrund“ färbt nach div v oder rot v'],
  ineq: ['Bereich aus Ungleichungen', 'z. B. x^2 + y^2 <= 4 und y >= 0', 'Alles, was die Bedingung erfüllt, wird eingefärbt. Erlaubt: <, <=, >, >=, und, oder, nicht, Klammern. Beispiel: x^2 + y^2 <= 4 und y >= 0'],
  area: ['Fläche zwischen Graphen', 'z. B. x^2 ≤ y ≤ x', 'Fläche zwischen unterer und oberer Grenze. Beispiel: x von 0 bis 1, unten x^2, oben x']
};
function plotFnRow(fn, k, name) {
  const kind = fn.kind || 'fx', color = fn.color || PLOT_COLORS[k % PLOT_COLORS.length];
  const I = (f, ph = '', cls = '') => `<input data-f="${f}" value="${escHtml(fn[f] ?? '')}"${ph ? ` placeholder="${escHtml(ph)}"` : ''}${cls ? ` class="${cls}"` : ''} autocomplete="off">`;
  const sub = h => `<div class="plot-sub">${h}</div>`;
  let h = '', r = '';
  if (kind === 'param') { h = `<label>x(t) = ${I('x')}</label>`; r = `<label class="plot-y">y(t) = ${I('y')}</label>`; }
  else if (kind === 'fx') h = `<label>${name}(x) = ${I('f')}</label>`;
  else if (kind === 'fxy') {
    h = `<label>${name}(x,y) = ${I('f')}</label>`;
    const open = String(fn.grad || '').trim() || fn.crit || plotCtx?.open?.has(k);
    r = `<label class="plot-lv plot-cl">= ${I('c', 'leer = viele Höhenlinien', 'plot-c')}</label>`
    + `<details class="plot-x"${open ? ' open' : ''}><summary>Mehr: Anzahl Linien, Farbe, Gradient, Extrema</summary><div class="plot-sub"><label class="plot-lv plot-nl" title="Ungefähre Anzahl der Höhenlinien (wenn rechts vom = nichts steht)">Linien <input type="text" inputmode="numeric" data-num="1" class="plot-num" data-f="levels" title="2 bis 40" value="${plotNum(fn.levels, 10)}"></label>`
    + `<label class="plot-lv" title="Fläche nach Höhe einfärben"><input type="checkbox" data-f="fill"${fn.fill !== false ? ' checked' : ''}> farbig</label>`
    + `<label class="plot-lv" title="Punkte mit grad f = 0 suchen (im sichtbaren Bereich) und mit der Hesse-Matrix einordnen: Max, Min oder Sattel"><input type="checkbox" data-f="crit"${fn.crit ? ' checked' : ''}> Extrema/Sattelpunkte</label>`
    + sub(`<label title="Gradientenpfeil an diesen Punkten, z. B. (4, 18); (0, 1)">grad ${name} an ${I('grad', '(x₀, y₀); …')}</label><label class="plot-lv" title="Alle Pfeile gleich lang (sonst Länge ∝ |grad|)"><input type="checkbox" data-f="gradNorm"${fn.gradNorm ? ' checked' : ''}> gleich lang</label>`) + '</div></details>';
  } else if (kind === 'polar') { h = `<label>r(φ) = ${I('r')}</label>`; r = sub(`<label class="plot-lv">φ von ${I('pmin', '0', 'plot-s')}</label><label class="plot-lv">bis ${I('pmax', '2pi', 'plot-s')}</label>`); }
  else if (kind === 'pts') h = `<label title="Punkte (x, y) mit ; trennen, dahinter optional eine Beschriftung">Punkte ${I('p', '(4, 18) Max; (-4, -18)')}</label>`;
  else if (kind === 'vec') {
    h = `<label>v(x,y) = (${I('v1', 'v₁')}</label>`; r = `<label class="plot-y">, ${I('v2', 'v₂')})</label>` + sub(`<label class="plot-lv" title="Anzahl Pfeile pro Zeile">Pfeile <input type="text" inputmode="numeric" data-num="1" class="plot-num" data-f="n" title="4 bis 40" value="${plotNum(fn.n, 15)}"></label>`
      + `<label class="plot-lv" title="Alle Pfeile gleich lang – zeigt nur die Richtung (sonst Länge ∝ Stärke, sehr lange werden gekürzt)"><input type="checkbox" data-f="norm"${fn.norm ? ' checked' : ''}> gleich lang</label>`
      + `<label class="plot-lv">Hintergrund <select data-f="bg">${[['', 'keiner'], ['div', 'div v'], ['rot', 'rot v']].map(([v, t]) => `<option value="${v}"${(fn.bg || '') === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`); }
  else if (kind === 'ineq') h = `<label title="Bedingung mit <, <=, >, >=, und, oder, nicht und Klammern">Bereich ${I('f', '9 <= x^2+y^2 <= 36 und y >= |x|')}</label>`;
  else if (kind === 'area') {
    const v = fn.dir === 'y' ? 'y' : 'x', w = v === 'x' ? 'y' : 'x';
    h = `<label class="plot-lv plot-grow">Fläche <select data-f="dir"><option value="x"${v === 'x' ? ' selected' : ''}>x von … bis …</option><option value="y"${v === 'y' ? ' selected' : ''}>y von … bis …</option></select></label>`;
    r = `<label class="plot-lv">${v} von ${I('a', '', 'plot-s')}</label><label class="plot-lv">bis ${I('b', '', 'plot-s')}</label>`
      + sub(`<label>${I('lo', `unten, z. B. ${v}^2`)} ≤ ${w} ≤ ${I('hi', `oben, z. B. ${v}`)}</label>`);
  }
  const meta = PLOT_KINDS[kind] || PLOT_KINDS.fx;
  r += `<div class="plot-rowhint">${escHtml(meta[2])}</div>`;
  return `<div class="plot-fn" data-k="${k}" data-kind="${kind}"><div class="plot-kind">${escHtml(meta[0])}</div><button type="button" class="plot-col" data-act="col" style="background:${color}" title="Farbe wechseln"></button>${h}<button type="button" class="plot-del" data-act="del" title="Entfernen">×</button>${r}</div>`;
}
function escHtml(v) { return String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
function plotFormToSpec() {
  const sp = plotCtx.spec;
  if (sp.mode === '2d') {
    sp.fns = [...document.querySelectorAll('#plotFns .plot-fn')].map((row, k) => {
      const o = { ...(sp.fns[k] || {}) };
      row.querySelectorAll('[data-f]').forEach(el => { o[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.dataset.num ? (+el.value.replace(',', '.') || '') : el.value.trim(); });
      return o;
    });
    for (const id of ['xmin', 'xmax', 'ymin', 'ymax', 'tmin', 'tmax']) sp[id] = $('#p2' + id).value.trim();
    sp.grid = $('#p2grid').checked; sp.eq = $('#p2eq').checked; sp.res = +$('#p2res').value || 1;
  } else {
    for (const id of PLOT3D_IDS) sp[id] = $('#p3' + id).value.trim();
    sp.n = +$('#p3n').value; sp.color = $('#p3color').checked; sp.vn = +$('#p3vn').value.replace(',', '.') || 5; sp.vnorm = $('#p3vnorm').checked; sp.gradNorm = $('#p3gradNorm').checked; sp.crit = $('#p3crit').checked; sp.tan = $('#p3tan').checked; sp.tgrad = $('#p3tgrad').checked;
  }
  sp.params ||= {};
  document.querySelectorAll('#plotParams .plot-par').forEach(r => {
    const p = sp.params[r.dataset.p] ||= {}, g = f => r.querySelector(`[data-pf="${f}"]`).value;
    p.min = plotNum(g('min'), -10); p.max = plotNum(g('max'), 10); p.step = Math.abs(plotNum(g('step'), 0.1)) || 0.1;
    if (p.max <= p.min) p.max = p.min + p.step;
    p.v = clamp(plotNum(g('v'), 1), p.min, p.max);
  });
}
const PLOT3D_IDS = ['tp', 'tdir', 'imp', 'zmin', 'zmax', 'grad', 'surf', 'cx', 'cy', 'cz', 'xmin', 'xmax', 'ymin', 'ymax', 'tmin', 'tmax', 'pts', 'psx', 'psy', 'psz', 'umin', 'umax', 'vmin', 'vmax', 'vfx', 'vfy', 'vfz', 'vzmin', 'vzmax'];
function plotSpecToForm() {
  const sp = plotCtx.spec;
  document.querySelectorAll('#plotMode [data-pm]').forEach(b => b.classList.toggle('active', b.dataset.pm === sp.mode));
  $('#plot2d').hidden = sp.mode !== '2d'; $('#plot3d').hidden = sp.mode !== '3d';
  if (sp.mode === '2d') {
    let nf = 0;
    $('#plotFns').innerHTML = sp.fns.map((f, k) => plotFnRow(f, k, (f.kind || 'fx') === 'fx' || f.kind === 'fxy' ? PLOT_NAMES[nf++] || 'f' : '')).join('');
    for (const id of ['xmin', 'xmax', 'ymin', 'ymax', 'tmin', 'tmax']) $('#p2' + id).value = sp[id] ?? '';
    $('#p2trow').hidden = !sp.fns.some(f => f.kind === 'param');
    $('#p2grid').checked = sp.grid !== false; $('#p2eq').checked = !!sp.eq; $('#p2res').value = String(sp.res || 1);
    document.querySelectorAll('.plot-add [data-add]').forEach(b => b.disabled = sp.fns.length >= PLOT_MAX_ROWS);
  } else {
    for (const id of PLOT3D_IDS) $('#p3' + id).value = sp[id] ?? '';
    $('#p3n').value = sp.n || 26; $('#p3color').checked = sp.color !== false; $('#p3vn').value = sp.vn || 5; $('#p3vnorm').checked = !!sp.vnorm;
    $('#p3psBox').open = ['psx', 'psy', 'psz'].some(k => String(sp[k] || '').trim());
    $('#p3vfBox').open = ['vfx', 'vfy', 'vfz'].some(k => String(sp[k] || '').trim());
    $('#p3impBox').open = !!String(sp.imp || '').trim(); $('#p3gradNorm').checked = !!sp.gradNorm;
    $('#p3crit').checked = !!sp.crit; $('#p3tan').checked = !!sp.tan; $('#p3tgrad').checked = !!sp.tgrad;
    $('#p3anBox').open = !!(sp.crit || sp.tan || sp.tgrad || String(sp.tp || '').trim() || String(sp.tdir || '').trim());
  }
  $('#plotParams').dataset.names = '\u0000';                                  // neu aufbauen
  if ($('#plotDlg').open) applyPlotKb();
}
// Schieberegler für Parameter (a, c, k …), die in den Formeln vorkommen
function renderPlotParams(names) {
  const sp = plotCtx.spec, box = $('#plotParams'); sp.params ||= {};
  box.dataset.names = names.join(); box.hidden = !names.length;
  box.innerHTML = names.length ? '<div class="style-title">Parameter</div>' + names.map(n => {
    const p = sp.params[n] ||= { v: 1, min: -10, max: 10, step: 0.1 };
    return `<div class="plot-par" data-p="${n}"><b>${n}</b><input type="range" data-pf="v" min="${p.min}" max="${p.max}" step="${p.step}" value="${p.v}"><output>${fmtN(p.v)}</output>`
      + `<span class="plot-parr"><input data-pf="min" value="${fmtPlain(p.min)}" title="kleinster Wert"> bis <input data-pf="max" value="${fmtPlain(p.max)}" title="größter Wert"> Schritt <input data-pf="step" value="${fmtPlain(p.step)}"></span></div>`;
  }).join('') : '';
  if ($('#plotDlg').open) applyPlotKb();
}
const fmtPlain = v => String(+(+v).toPrecision(10));
// Regler an geänderte Grenzen anpassen (ohne neu aufzubauen – Fokus bleibt)
function syncPlotParams() {
  document.querySelectorAll('#plotParams .plot-par').forEach(r => {
    const p = plotCtx.spec.params[r.dataset.p], rg = r.querySelector('[data-pf="v"]'); if (!p) return;
    rg.min = p.min; rg.max = p.max; rg.step = p.step; rg.value = p.v; r.querySelector('output').textContent = fmtN(+rg.value);
  });
}
// „Verstanden als …“ für das gerade bearbeitete Feld
function plotInterp(v, f, kind, id) {
  const opt = { coll: new Set() }, all = [...PLOT_VARS];
  if (kind === 'ineq' && f === 'f') return compileCond(v, all, opt).txt;
  if (id === 'p3imp') return splitTop(v, ';').map(t => t.replace(/^[a-zA-Z][a-zA-Z0-9]{0,2}\s*:\s*/, '').split(/(?<![<>=!])=(?!=)/).map(q => compileExpr(q, all, opt).txt).join(' = ')).join(';   ');
  if (f === 'p' || f === 'grad' || id === 'p3pts' || id === 'p3grad' || id === 'p3tp' || id === 'p3tdir') return parsePts(v, id === 'p3pts' || id === 'p3grad' ? 3 : 2, opt).map(p => `(${p.c.map(fmtN).join(' | ')})${p.lab ? ' „' + p.lab + '“' : ''}`).join(';  ');
  return splitTop(v, ';').map(t => compileExpr(t, all, opt).txt).join(';   ');
}
function showPlotInterp() {
  const el = $('#plotInterp'), i = plotFocus; let t = '';
  if (i && i.isConnected && i.value.trim() && !i.closest('#plotParams') && !i.dataset.num) {
    const row = i.closest('.plot-fn');
    try { t = plotInterp(i.value, i.dataset.f, row?.dataset.kind || '', i.id); } catch { t = ''; }
  }
  el.textContent = t ? 'Verstanden als: ' + t : '';
}
function drawPlotPreview() {
  const c = $('#plotPrev'), r = c.getBoundingClientRect(), d = dpr(), W = Math.max(200, r.width), H = Math.max(160, r.height);
  if (c.width !== Math.round(W * d) || c.height !== Math.round(H * d)) { c.width = Math.round(W * d); c.height = Math.round(H * d); }
  const ctx = c.getContext('2d'); ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, W, H);
  const sp = plotCtx.spec;
  let P; try { P = (sp.mode === '3d' ? plotPrep3D : plotPrep2D)(sp, plotPV(sp)); } catch (e) { P = { errs: [e.message], params: [] }; }
  if ($('#plotParams').dataset.names !== P.params.join()) renderPlotParams(P.params);
  $('#plotErr').textContent = P.errs.slice(0, 3).join('\n') + (P.errs.length > 3 ? `\n… und ${P.errs.length - 3} weitere` : '');
  showPlotInterp();
  drawPlot(ctx, { t: 'plot', x: 0, y: 0, w: W, h: H, spec: sp });
}
/* Rechen-Tastatur im Plot-Fenster (die Samsung-Zahlentastatur hat kein Minus). „ABC“ schaltet auf die normale Tastatur um. */
const PLOT_KEYS = [
  ['7', '8', '9', '/', '(', ')', '^'],
  ['4', '5', '6', '*', 'x', 'y', 't'],
  ['1', '2', '3', '-', 'π', 'e', '√'],
  ['0', ',', 'x²', '+', 'sin', 'cos', 'tan'],
  ['<', '>', '≤', '≥', 'und', '|', ';'],
  ['a', 'b', 'c', 'k', 'λ', 'φ', 'z'],
  ['ln', 'exp', 'abs', 'ABC', '◀', '▶', '⌫']];
const PLOT_INS = { '√': 'sqrt(', 'x²': '^2', sin: 'sin(', cos: 'cos(', tan: 'tan(', ln: 'ln(', exp: 'exp(', abs: 'abs(', '≤': '<=', '≥': '>=', und: ' und ', ';': '; ' };
$('#plotKeys').innerHTML = PLOT_KEYS.flat().map(k => `<button type="button" data-k="${k}" class="${/^[0-9,]$/.test(k) ? 'num' : k.length > 2 ? 'fn' : ''}"${k === 'ABC' ? ' title="Normale Tastatur ein/aus"' : k === '⌫' ? ' title="Löschen"' : k === '|' ? ' title="Betrag |x|"' : ''}>${k}</button>`).join('');
let plotFocus = null;
/* Bezugslänge für Vektorpfeile: 90 %-Wert der Beträge (robust gegen einzelne riesige Werte) */
function vecRef(ms) { const a = ms.filter(m => m > 0).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * 0.9))] : 1; }
const plotTextInputs = () => [...$('#plotForm').querySelectorAll('input:not([type=checkbox]):not([type=range])')];
function applyPlotKb() {
  const sys = !!prefs.plotSysKb;
  plotTextInputs().forEach(i => i.setAttribute('inputmode', sys ? 'text' : 'none'));
  $('#plotKeys [data-k="ABC"]').classList.toggle('on', sys);
  if (!plotFocus || !plotFocus.isConnected || plotFocus.closest('[hidden]')) setPlotFocus(plotTextInputs().find(i => !i.closest('[hidden]')) || null);
}
function setPlotFocus(i) { plotFocus?.classList.remove('kfocus'); plotFocus = i; i?.classList.add('kfocus'); showPlotInterp(); }
$('#plotForm').addEventListener('focusin', e => { if (plotTextInputs().includes(e.target)) setPlotFocus(e.target); });
$('#plotForm').addEventListener('pointerdown', e => { if (plotTextInputs().includes(e.target)) setPlotFocus(e.target); });
$('#plotKeys').addEventListener('pointerdown', e => e.preventDefault());       // Fokus bleibt im Eingabefeld
$('#plotKeys').addEventListener('click', e => {
  const k = e.target.closest('[data-k]')?.dataset.k; if (!k) return;
  if (k === 'ABC') { prefs.plotSysKb = !prefs.plotSysKb; savePrefs(); applyPlotKb(); if (!prefs.plotSysKb) window.AndroidBridge?.hideKeyboard?.(); plotFocus?.blur(); plotFocus?.focus(); return; }
  const i = plotFocus; if (!i || !i.isConnected) return;
  // Taste der Rechen-Tastatur gedrückt, obwohl „ABC“ an ist: zurück zur Rechen-Tastatur (Samsung-Tastatur geht zu)
  if (prefs.plotSysKb) { prefs.plotSysKb = false; savePrefs(); applyPlotKb(); window.AndroidBridge?.hideKeyboard?.(); }
  if (document.activeElement !== i) i.focus({ preventScroll: true });
  let a = i.selectionStart ?? i.value.length, b = i.selectionEnd ?? a;
  if (k === '◀') { a = Math.max(0, a - 1); i.setSelectionRange(a, a); return; }
  if (k === '▶') { a = Math.min(i.value.length, b + 1); i.setSelectionRange(a, a); return; }
  if (k === '⌫') { if (a === b && a > 0) a--; i.setRangeText('', a, b, 'end'); }
  else i.setRangeText(PLOT_INS[k] || k, a, b, 'end');
  i.dispatchEvent(new Event('input', { bubbles: true }));
});
function openPlot(p = currentPage(), it = null, mode = '2d') {
  commitText();
  plotCtx = { p, it, spec: it ? structuredClone(it.spec) : structuredClone(prefs.lastPlot?.[mode] || defaultPlotSpec(mode)) };
  $('#plotOk').textContent = it ? 'Übernehmen' : 'Einfügen';
  plotSpecToForm(); applyPlotLW();
  $('#plotDlg').showModal();
  prefs.plotSysKb = false;                       // jedes Mal mit der Rechen-Tastatur starten
  setPlotFocus(null); applyPlotKb();
  requestAnimationFrame(drawPlotPreview);
}
let plotPrevT = 0;
const plotChanged = () => { plotFormToSpec(); syncPlotParams(); clearTimeout(plotPrevT); plotPrevT = setTimeout(drawPlotPreview, 120); };
$('#plotDlg').addEventListener('input', e => { if (e.target.closest('#plotForm')) plotChanged(); });
$('#plotDlg').addEventListener('change', e => {
  if (!e.target.closest('#plotForm')) return;
  if (e.target.dataset.f === 'dir') { plotFormToSpec(); plotSpecToForm(); drawPlotPreview(); return; }        // Beschriftung „x von“ ↔ „y von“
  plotChanged();
});
$('#plotMode').addEventListener('click', e => {
  const b = e.target.closest('[data-pm]'); if (!b || !plotCtx || b.dataset.pm === plotCtx.spec.mode) return;
  plotFormToSpec();
  (prefs.lastPlot ||= {})[plotCtx.spec.mode] = plotCtx.spec;
  plotCtx.spec = structuredClone(prefs.lastPlot?.[b.dataset.pm] || defaultPlotSpec(b.dataset.pm));
  plotSpecToForm(); drawPlotPreview();
});
$('#plotFns').addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  plotFormToSpec();
  const k = +b.closest('.plot-fn').dataset.k, fns = plotCtx.spec.fns;
  if (b.dataset.act === 'del') { fns.splice(k, 1); if (!fns.length) fns.push({ kind: 'fx', f: '', color: PLOT_COLORS[0] }); }
  else { const i = PLOT_COLORS.indexOf(fns[k].color); fns[k].color = PLOT_COLORS[(i + 1) % PLOT_COLORS.length]; }
  plotSpecToForm(); drawPlotPreview();
});
const PLOT_NEW = {
  fx: { f: '' }, param: { x: 'cos(t)', y: 'sin(t)' }, fxy: { f: 'x^2 + y^2', c: '4', levels: 10, fill: false },
  pts: { p: '(0, 0) P' }, vec: { v1: '-y', v2: 'x', n: 15, bg: '' }, ineq: { f: 'x^2 + y^2 <= 4' },
  polar: { r: '2', pmin: '0', pmax: '2pi' }, area: { dir: 'x', a: '0', b: '1', lo: 'x^2', hi: 'x' }
};
$('#plotAddMenu').innerHTML = Object.entries(PLOT_KINDS).map(([k, m]) => `<button type="button" data-add="${k}"><b>${escHtml(m[0])}</b><small>${escHtml(m[1])}</small></button>`).join('');
$('#plotFns').addEventListener('toggle', e => { const k = +e.target.closest('.plot-fn')?.dataset.k; if (!plotCtx || !Number.isFinite(k)) return; plotCtx.open ||= new Set(); e.target.open ? plotCtx.open.add(k) : plotCtx.open.delete(k); }, true);
const hidePlotMenus = () => { $('#plotAddMenu').hidden = true; $('#plotExMenu').hidden = true; };
$('#plotDlg').addEventListener('click', e => { if (!e.target.closest('.plot-menu, #plotAddBtn, #plotExBtn')) hidePlotMenus(); });
$('#plotAddBtn').addEventListener('click', () => { const m = $('#plotAddMenu'), h = m.hidden; hidePlotMenus(); m.hidden = !h; });
$('#plotExBtn').addEventListener('click', () => { const m = $('#plotExMenu'), h = m.hidden; hidePlotMenus(); m.hidden = !h; });
$('#plot2d').querySelector('.plot-add').addEventListener('click', e => {
  const kind = e.target.closest('[data-add]')?.dataset.add; if (!kind) return;
  hidePlotMenus();
  plotFormToSpec(); const f = plotCtx.spec.fns;
  if (f.length < PLOT_MAX_ROWS) f.push({ kind, ...structuredClone(PLOT_NEW[kind]), color: PLOT_COLORS[f.length % PLOT_COLORS.length] });
  plotSpecToForm(); drawPlotPreview();
  const inp = $('#plotFns').lastElementChild?.querySelector('input:not([type=checkbox])'); if (inp) { inp.focus(); setPlotFocus(inp); }
});
/* Fertige Beispiele zum Antippen (zum Ausprobieren und Abwandeln) */
/* Vorlagen im Menü „Funktionen und Anwendung“: [Gruppe, was man damit machen kann, kurze Erklärung, Plot] */
const PLOT_EXAMPLES = [
  ['Kurven', 'Graphen vergleichen', 'x² und 2x + 1', { mode: '2d', fns: [{ kind: 'fx', f: 'x^2' }, { kind: 'fx', f: '2x + 1' }], xmin: -4, xmax: 4 }],
  ['Kurven', 'Kurve aus Gleichung', 'Kreis x² + y² = 4', { mode: '2d', fns: [{ kind: 'fxy', f: 'x^2 + y^2', c: '4', fill: false }], xmin: -3, xmax: 3, eq: true }],
  ['Kurven', 'Kurve mit Spitze', 'y² = x³/3', { mode: '2d', fns: [{ kind: 'fxy', f: 'y^2', c: 'x^3/3', fill: false }], xmin: -2, xmax: 5, ymin: -5, ymax: 5 }],
  ['Kurven', 'Polarkurve', 'r = 1 + cos φ', { mode: '2d', fns: [{ kind: 'polar', r: '1 + cos(phi)', pmin: '0', pmax: '2pi' }], xmin: -1, xmax: 2.5, eq: true }],
  ['Funktionen f(x,y)', 'Höhenlinien', 'x² − y², farbig', { mode: '2d', fns: [{ kind: 'fxy', f: 'x^2 - y^2', c: '', levels: 12, fill: true }], xmin: -3, xmax: 3, eq: true }],
  ['Funktionen f(x,y)', 'Fläche z = f(x,y)', 'sin x · cos y', { mode: '3d', surf: 'sin(x)*cos(y)', xmin: -3, xmax: 3, ymin: -3, ymax: 3 }],
  ['Funktionen f(x,y)', 'Parameterfläche', 'Kugel', { mode: '3d', surf: '', psx: 'sin(u)cos(v)', psy: 'sin(u)sin(v)', psz: 'cos(u)', umin: '0', umax: 'pi', vmin: '0', vmax: '2pi', n: 22 }],
  ['Ableiten', 'Gradient', 'senkrecht zur Höhenlinie', { mode: '2d', fns: [{ kind: 'fxy', f: 'x^2/4 + y^2/9', c: '40', fill: false, grad: '(4, 18); (-12, 6)' }], xmin: -20, xmax: 20, ymin: -25, ymax: 25, eq: true }],
  ['Ableiten', 'Tangentialebene', 'mit Gleichung und grad f', { mode: '3d', surf: '4 - x^2/2 - y^2', tp: '(1, 0.5)', tan: true, tgrad: true, xmin: -2, xmax: 2, ymin: -2, ymax: 2 }],
  ['Ableiten', 'Richtungsableitung', 'D_v f mit Schnittkurve', { mode: '3d', surf: '4 - x^2/2 - y^2', tp: '(1, 0.5)', tdir: '(1, 1)', tgrad: true, xmin: -2, xmax: 2, ymin: -2, ymax: 2 }],
  ['Ableiten', 'Taylor-Näherung', '2. Ordnung im Punkt P', { mode: '3d', surf: '2*exp(2x+2y^2-4); 2+4(x-1)+8(y-1)+4(x-1)^2+16(x-1)(y-1)+20(y-1)^2', pts: '(1, 1, 2) P', xmin: 0.5, xmax: 1.5, ymin: 0.5, ymax: 1.5 }],
  ['Extrema', 'Extrema und Sattelpunkte', 'im Höhenlinienbild', { mode: '2d', fns: [{ kind: 'fxy', f: 'x^3 - 3x + y^2', c: '', levels: 12, fill: true, crit: true }], xmin: -2.5, xmax: 2.5, ymin: -2, ymax: 2 }],
  ['Extrema', 'Extrema auf der Fläche', 'Max, Min, Sattel', { mode: '3d', surf: 'x^3 - 3x + y^2', crit: true, xmin: -2, xmax: 2, ymin: -2, ymax: 2 }],
  ['Extrema', 'Lagrange', 'f = c berührt g = 40', { mode: '2d', fns: [{ kind: 'fxy', f: 'x + 2y', c: '40; -40', fill: false }, { kind: 'fxy', f: 'x^2/4 + y^2/9', c: '40', fill: false }, { kind: 'pts', p: '(4, 18); (-4, -18)' }], xmin: -20, xmax: 20, ymin: -25, ymax: 25, eq: true }],
  ['Extrema', 'Lagrange mit Regler', 'c schieben bis zur Berührung', { mode: '2d', fns: [{ kind: 'fxy', f: 'x + 2y', c: 'c', fill: false, grad: '(4, 18)' }, { kind: 'fxy', f: 'x^2/4 + y^2/9', c: '40', fill: false, grad: '(4, 18)' }, { kind: 'pts', p: '(4, 18) Max; (-4, -18) Min' }], params: { c: { v: 20, min: -60, max: 60, step: 1 } }, xmin: -20, xmax: 20, ymin: -25, ymax: 25, eq: true }],
  ['Extrema', 'Lagrange im Raum', 'Ebene berührt Kugel', { mode: '3d', surf: '', imp: 'f: x + y + z = c; g: x^2 + y^2 + z^2 = 1', grad: '(1/sqrt(3), 1/sqrt(3), 1/sqrt(3))', pts: '(1/sqrt(3), 1/sqrt(3), 1/sqrt(3)) Max', params: { c: { v: 1, min: -2, max: 2, step: 0.01 } }, xmin: -1.5, xmax: 1.5, ymin: -1.5, ymax: 1.5, zmin: -1.5, zmax: 1.5, n: 30 }],
  ['Vektorfelder', 'Vektorfeld, div und rot', 'Wirbel (−y, x)', { mode: '2d', fns: [{ kind: 'vec', v1: '-y', v2: 'x', n: 13, bg: 'div' }], xmin: -3, xmax: 3, eq: true }],
  ['Vektorfelder', 'Magnetfeld eines Leiters', '(−y, x) / (x² + y²)', { mode: '2d', fns: [{ kind: 'vec', v1: '-y/(x^2+y^2)', v2: 'x/(x^2+y^2)', n: 15, norm: true }], xmin: -2, xmax: 2, eq: true }],
  ['Vektorfelder', 'Vektorfeld im Raum', 'Wirbel um die z-Achse', { mode: '3d', surf: '', vfx: '-y', vfy: 'x', vfz: '0', xmin: -2, xmax: 2, ymin: -2, ymax: 2, vzmin: -1, vzmax: 1, vn: 5 }],
  ['Integrale', 'Normalbereich', 'x² ≤ y ≤ x', { mode: '2d', fns: [{ kind: 'area', dir: 'x', a: '0', b: '1', lo: 'x^2', hi: 'x' }, { kind: 'fx', f: 'x^2' }, { kind: 'fx', f: 'x' }], xmin: -0.5, xmax: 1.5, eq: true }],
  ['Integrale', 'Bereich aus Ungleichungen', 'Ringsektor', { mode: '2d', fns: [{ kind: 'ineq', f: '9 <= x^2 + y^2 <= 36 und y >= |x|' }], xmin: -7, xmax: 7, ymin: -1, ymax: 7, eq: true }]
];
$('#plotExMenu').innerHTML = '<div class="plot-menu-t">Antippen lädt die Vorlage – dann Formeln anpassen.</div>'
  + PLOT_EXAMPLES.map(([g, t, sub, sp], i) => (i === 0 || PLOT_EXAMPLES[i - 1][0] !== g ? `<div class="plot-menu-g">${escHtml(g)}</div>` : '')
    + `<button type="button" data-ex="${i}"><b>${escHtml(t)}${sp.mode === '3d' ? ' <span class="plot-3d">3D</span>' : ''}</b><small>${escHtml(sub)}</small></button>`).join('');
$('#plotExMenu').addEventListener('click', e => {
  const i = e.target.closest('[data-ex]')?.dataset.ex; if (i == null || !plotCtx) return;
  plotFormToSpec(); (prefs.lastPlot ||= {})[plotCtx.spec.mode] = plotCtx.spec;
  const ex = structuredClone(PLOT_EXAMPLES[+i][3]), sp = { ...defaultPlotSpec(ex.mode), ymin: '', ymax: '', ...ex };
  if (sp.fns) sp.fns.forEach((f, k) => f.color ||= PLOT_COLORS[k % PLOT_COLORS.length]);
  plotCtx.spec = sp; plotCtx.open = new Set();
  hidePlotMenus(); plotSpecToForm(); drawPlotPreview();
});
// Trennbalken zwischen Eingaben und Vorschau: ziehen = Vorschau kleiner/größer, doppelt tippen = Standard
function applyPlotLW() { $('#plotForm').style.setProperty('--plot-lw', prefs.plotLeftW ? prefs.plotLeftW + 'px' : ''); }
let plotSplitDrag = null;
$('#plotSplit').addEventListener('pointerdown', e => {
  e.preventDefault(); plotSplitDrag = { x: e.clientX, w: $('#plotForm .plot-left').getBoundingClientRect().width };
  try { e.target.setPointerCapture(e.pointerId); } catch {}
});
$('#plotSplit').addEventListener('pointermove', e => {
  if (!plotSplitDrag) return;
  const bw = $('#plotForm .plot-body').getBoundingClientRect().width;
  prefs.plotLeftW = Math.round(clamp(plotSplitDrag.w + e.clientX - plotSplitDrag.x, 300, bw - 240)); applyPlotLW(); drawPlotPreview();
});
for (const t of ['pointerup', 'pointercancel']) $('#plotSplit').addEventListener(t, () => { if (plotSplitDrag) { plotSplitDrag = null; savePrefs(); } });
$('#plotSplit').addEventListener('dblclick', () => { prefs.plotLeftW = 0; savePrefs(); applyPlotLW(); drawPlotPreview(); });
// 3D-Vorschau mit Stift oder Finger drehen
let plotDrag = null;
$('#plotPrev').addEventListener('pointerdown', e => {
  if (!plotCtx || plotCtx.spec.mode !== '3d') return;
  e.preventDefault(); plotDrag = { x: e.clientX, y: e.clientY, az: plotNum(plotCtx.spec.az, 35), el: plotNum(plotCtx.spec.el, 28) };
  try { e.target.setPointerCapture(e.pointerId); } catch {}
});
$('#plotPrev').addEventListener('pointermove', e => {
  if (!plotDrag) return;
  plotCtx.spec.az = Math.round(plotDrag.az - (e.clientX - plotDrag.x) * 0.5);
  plotCtx.spec.el = Math.round(clamp(plotDrag.el + (e.clientY - plotDrag.y) * 0.4, -5, 89));
  drawPlotPreview();
});
for (const t of ['pointerup', 'pointercancel']) $('#plotPrev').addEventListener(t, () => { plotDrag = null; });
$('#plotDlg').addEventListener('close', () => {
  const ctx = plotCtx; plotCtx = null;
  if (!ctx || $('#plotDlg').returnValue !== 'ok' || !S.note) return;
  const sp = ctx.spec, p = ctx.p;
  // nur benutzte Parameter mitspeichern (mit dem gewählten Wert)
  try { const used = (sp.mode === '3d' ? plotPrep3D : plotPrep2D)(sp, plotPV(sp)).params; for (const k of Object.keys(sp.params || {})) if (!used.includes(k)) delete sp.params[k]; } catch {}
  (prefs.lastPlot ||= {})[sp.mode] = structuredClone(sp); savePrefs();
  const before = snap(p);
  if (ctx.it) {
    p.items = p.items.map(i => i.id === ctx.it.id ? { ...i, spec: sp } : i);
  } else {
    const r = pageEls.get(p.id).el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = r.width / p.w;
    const w = Math.min(p.w * 0.8, sp.mode === '3d' ? 340 : 360), h = sp.mode === '3d' ? 280 : 240;
    const cx = clamp((wr.left + wr.width / 2 - r.left) / k, w / 2, p.w - w / 2), cy = clamp((wr.top + wr.height / 2 - r.top) / k, h / 2, p.h - h / 2);
    const it = { t: 'plot', id: uid(), x: +(cx - w / 2).toFixed(2), y: +(cy - h / 2).toFixed(2), w, h, spec: sp };
    p.items.push(it);
    setTool('lasso'); setSel({ p, ids: new Set([it.id]) });
  }
  refreshPage(p); commit(p, before); renderSel();
});

/* ---------------- Tabellen und Matrizen: gemeinsames Eingabefenster ---------------- */
let gridCtx = null;
/* Standard-Variable der Matrix-Einträge (a → a₁₁, b → b₁₁ …); auch LaTeX wie \lambda erlaubt */
function matVar() { return ($('#gridVar').value || '').trim() || 'a'; }
/* Index eines leeren Eintrags: eine Spalte = Vektor → nur ein Index (a₁, a₂ …) */
function matIdx(v, r, c, R, C, one = true) {
  if (C === 1 && one) return `{${v}}_{${r + 1}}`;
  return `{${v}}_{${r + 1}${R > 9 || C > 9 ? ',' : ''}${c + 1}}`;
}
/* Tabellen-Format im Dialog: Zelle antippen, dann Ausrichtung/Farben wählen (Zelle, Zeile, Spalte oder alle) */
const GRID_BG = ['', '#fff3b0', '#d9f2d0', '#d6e8ff', '#ffd9d9', '#eadcff', '#e6e8eb'];
const GRID_FC = ['', '#1b1f24', '#d0312d', '#1f4fd1', '#1e8e4f', '#ef8a00', '#8a3fc2'];
let gridFmt = {}, gridCur = [0, 0], gridScope = 'cell';
$('#gridBg').innerHTML = GRID_BG.map(c => `<button type="button" data-gbg="${c}" class="${c ? '' : 'none'}" style="${c ? 'background:' + c : ''}" title="${c ? 'Füllung' : 'Keine Füllung'}"></button>`).join('');
$('#gridFc').innerHTML = GRID_FC.map(c => `<button type="button" data-gfc="${c}" class="${c ? '' : 'none'}" style="${c ? 'background:' + c : ''}" title="${c ? 'Schriftfarbe' : 'Farbe der Tabelle'}"></button>`).join('');
function gridSelKeys() {
  const R = +$('#gridRows').value || 1, C = +$('#gridCols').value || 1, [r0, c0] = gridCur, keys = [];
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++)
    if (gridScope === 'all' || (gridScope === 'row' && r === r0) || (gridScope === 'col' && c === c0) || (gridScope === 'cell' && r === r0 && c === c0)) keys.push(r + ',' + c);
  return keys;
}
function syncGridFmt() {
  if (gridCtx?.kind !== 'table') return;
  const head = $('#gridHead').checked, sel = new Set(gridSelKeys());
  $('#gridCells').querySelectorAll('input').forEach(inp => {
    const k = inp.dataset.r + ',' + inp.dataset.c, F = gridFmt[k] || {};
    Object.assign(inp.style, { textAlign: { l: 'left', c: 'center', r: 'right' }[F.a || 'l'], background: F.bg || '', color: F.fc || '', fontWeight: (F.b ?? (head && inp.dataset.r === '0')) ? 700 : 400 });
    inp.classList.toggle('gsel', sel.has(k));
  });
  const F = gridFmt[gridCur.join(',')] || {};
  document.querySelectorAll('#gridFmt [data-gs]').forEach(b => b.classList.toggle('active', b.dataset.gs === gridScope));
  document.querySelectorAll('#gridFmt [data-ga]').forEach(b => b.classList.toggle('active', b.dataset.ga === (F.a || 'l')));
  document.querySelectorAll('#gridFmt [data-gv]').forEach(b => b.classList.toggle('active', b.dataset.gv === (F.v || 'm')));
  $('#gridFmt [data-gb]').classList.toggle('active', !!(F.b ?? (head && gridCur[0] === 0)));
  document.querySelectorAll('#gridFmt [data-gbg]').forEach(b => b.classList.toggle('active', b.dataset.gbg === (F.bg || '')));
  document.querySelectorAll('#gridFmt [data-gfc]').forEach(b => b.classList.toggle('active', b.dataset.gfc === (F.fc || '')));
}
$('#gridFmt').addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
$('#gridFmt').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.gs) { gridScope = b.dataset.gs; return syncGridFmt(); }
  const keys = gridSelKeys(), head = $('#gridHead').checked;
  let set;
  if (b.dataset.ga) set = F => { F.a = b.dataset.ga === 'l' ? undefined : b.dataset.ga; };
  else if (b.dataset.gv) set = F => { F.v = b.dataset.gv === 'm' ? undefined : b.dataset.gv; };
  else if (b.dataset.gbg != null) set = F => { F.bg = b.dataset.gbg || undefined; };
  else if (b.dataset.gfc != null) set = F => { F.fc = b.dataset.gfc || undefined; };
  else if (b.dataset.gb != null) {
    const allBold = keys.every(k => (gridFmt[k]?.b ?? (head && k.startsWith('0,'))));
    set = (F, k) => { const def = head && k.startsWith('0,'); F.b = !allBold === def ? undefined : !allBold; };
  }
  if (!set) return;
  for (const k of keys) {
    const F = { ...(gridFmt[k] || {}) }; set(F, k);
    Object.keys(F).forEach(n => F[n] === undefined && delete F[n]);
    if (Object.keys(F).length) gridFmt[k] = F; else delete gridFmt[k];
  }
  syncGridFmt();
});
$('#gridCells').addEventListener('focusin', e => { const i = e.target.closest('input'); if (i) { gridCur = [+i.dataset.r, +i.dataset.c]; syncGridFmt(); } });
function gridValues() { return [...$('#gridCells').querySelectorAll('input')].reduce((a, inp) => { (a[+inp.dataset.r] ||= [])[+inp.dataset.c] = inp.value; return a; }, []); }
function buildGridInputs(keep) {
  const R = clamp(+$('#gridRows').value || 1, 1, gridCtx.kind === 'table' ? 30 : 8), C = clamp(+$('#gridCols').value || 1, 1, gridCtx.kind === 'table' ? 12 : 8);
  const box = $('#gridCells'); box.innerHTML = '';
  $('#gridVecWrap').hidden = gridCtx.kind !== 'matrix' || C !== 1;
  box.style.gridTemplateColumns = `repeat(${C}, minmax(${gridCtx.kind === 'table' ? 90 : 70}px, 1fr))`;
  const head = gridCtx.kind === 'table' && $('#gridHead').checked;
  for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
    const inp = document.createElement('input'); inp.dataset.r = r; inp.dataset.c = c;
    inp.value = keep?.[r]?.[c] ?? '';
    if (gridCtx.kind === 'matrix') inp.placeholder = matIdx(matVar(), r, c, R, C, $('#gridVec1').checked).replace(/^\{(.*)\}_/, '$1_');
    else if (head && r === 0) { inp.placeholder = `Spalte ${c + 1}`; inp.classList.add('head'); }
    box.appendChild(inp);
  }
  syncGridFmt();
}
function openGrid(kind, p, it = null) {
  if (!p) return;
  commitText();
  gridCtx = { kind, p, it };
  const mx = kind === 'matrix', src = mx ? it?.matrix : it;
  $('#gridTitle').textContent = (it ? (mx ? 'Matrix bearbeiten' : 'Tabelle bearbeiten') : (mx ? 'Matrix einfügen' : 'Tabelle einfügen'));
  $('#gridOk').textContent = it ? 'Übernehmen' : 'Einfügen';
  $('#gridRows').max = mx ? 8 : 30; $('#gridCols').max = mx ? 8 : 12;
  $('#gridRows').value = src?.rows || 3; $('#gridCols').value = src?.cols || 3;
  $('#gridHeadWrap').hidden = mx; $('#gridBrWrap').hidden = !mx; $('#gridVarWrap').hidden = !mx; $('#gridFmt').hidden = mx;
  gridFmt = structuredClone((!mx && it?.fmt) || {}); gridCur = [0, 0]; gridScope = 'cell';
  if (mx) $('#gridVar').value = src?.v || prefs.matVar || 'a';
  if (mx) $('#gridVec1').checked = src ? src.vi !== 2 : prefs.matVec1 !== false;
  if (!mx) $('#gridHead').checked = it ? !!it.header : true;
  if (mx) $('#gridBr').value = src?.kind || 'pmatrix';
  $('#gridHint').textContent = mx
    ? 'Einträge in LaTeX möglich, z. B. x^2, \\frac{1}{2}, \\alpha. Leere Felder bekommen die Variable mit Index (a₁₁, a₁₂ …; bei nur einer Spalte als Vektor a₁, a₂ … – oder mit dem Haken „nur ein Index“ aus: a₁₁, a₂₁ …). Den Buchstaben änderst du oben unter „Variable“, z. B. b, A, \\lambda.'
    : 'Zelle antippen, dann oben Ausrichtung, Fett, Füllung und Schriftfarbe wählen – für die Zelle, die ganze Zeile, Spalte oder alle. Formel in einer Zelle: zwischen $ … $ schreiben, z. B. $\\frac{a}{b}$ oder $x^2$. Größe und Spaltenbreite danach mit dem Lasso ziehen.';
  buildGridInputs(src?.cells);
  $('#gridDlg').showModal();
  setTimeout(() => $('#gridCells input')?.focus(), 50);
}
['gridRows', 'gridCols', 'gridHead', 'gridVec1'].forEach(id => $('#' + id).addEventListener('change', () => buildGridInputs(gridValues())));
$('#gridVar').addEventListener('input', () => { if (gridCtx?.kind === 'matrix') buildGridInputs(gridValues()); });
$('#gridDlg').addEventListener('click', async e => {
  const a = e.target.closest('[data-g]')?.dataset.g; if (!a) return;
  if (a === 'cancel') { $('#gridDlg').close(); gridCtx = null; return; }
  const ctx = gridCtx; $('#gridDlg').close(); gridCtx = null; if (!ctx) return;
  const R = clamp(+$('#gridRows').value || 1, 1, ctx.kind === 'table' ? 30 : 8), C = clamp(+$('#gridCols').value || 1, 1, ctx.kind === 'table' ? 12 : 8);
  const vals = gridValues(), cells = Array.from({ length: R }, (_, r) => Array.from({ length: C }, (_, c) => (vals[r]?.[c] ?? '').trim()));
  if (ctx.kind === 'table') {
    const fmt = Object.fromEntries(Object.entries(gridFmt).filter(([k]) => { const [r, c] = k.split(',').map(Number); return r < R && c < C; }));
    await finishTable(ctx, R, C, cells, $('#gridHead').checked, fmt);
  }
  else {
    const v = matVar(), one = $('#gridVec1').checked; prefs.matVar = v;
    if (C === 1) prefs.matVec1 = one;
    savePrefs(); await finishMatrix(ctx, R, C, cells, $('#gridBr').value, v, one);
  }
});
async function finishTable(ctx, R, C, cells, header, fmt = {}) {
  const { p } = ctx, pe = pageEls.get(p.id), before = snap(p);
  // Formel-Zellen ($…$) mit MathJax setzen
  const color = ctx.it ? ctx.it.color : prefs.color, ftex = {};
  const fcells = []; cells.forEach((row, r) => row.forEach((v, c) => { const m = /^\$([\s\S]+)\$$/.exec(v); if (m) fcells.push([r, c, m[1]]); }));
  if (fcells.length) {
    try { await loadMathJax(); } catch (e) { toast(e.message); }
    for (const [r, c, tex] of fcells) {
      try { const t = texToSvg(tex, fmt[r + ',' + c]?.fc || color); ftex[r + ',' + c] = { src: t.src, ew: t.ew, eh: t.eh }; }
      catch (e) { toast(`Formel in Zeile ${r + 1}, Spalte ${c + 1}: ${e.message}`, 5000); }
    }
    await loadImages([{ t: 'table', ftex }]);
  }
  const extra = { fmt: Object.keys(fmt).length ? fmt : undefined, ftex: Object.keys(ftex).length ? ftex : undefined };
  let it;
  if (ctx.it) {
    const o = ctx.it, rowH = o.h / o.rows;
    it = { ...o, rows: R, cols: C, cells, header, ...extra, h: rowH * R, cw: o.cols === C ? o.cw : null, rh: o.rows === R ? o.rh : null };
    if (!it.fmt) delete it.fmt; if (!it.ftex) delete it.ftex;
    if (o.cols !== C) it.w = o.w / o.cols * C;
    const i = p.items.findIndex(x => x.id === o.id); if (i < 0) return;
    p.items[i] = it;
  } else {
    const size = prefs.textSize, colW = Math.min(110, p.w * 0.9 / C), rowH = Math.round(size * 2);
    const w = colW * C, h = rowH * R;
    const rr = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = rr.width / p.w;
    const cy = clamp(((wr.top + wr.height / 2) - rr.top) / k, h / 2, p.h - h / 2);
    it = { t: 'table', id: uid(), x: (p.w - w) / 2, y: cy - h / 2, w, h, rows: R, cols: C, cells, header, size, color: prefs.color, lw: 1 };
    if (extra.fmt) it.fmt = extra.fmt; if (extra.ftex) it.ftex = extra.ftex;
    p.items.push(it);
  }
  setTool('lasso'); refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set([it.id]) });
}
async function finishMatrix(ctx, R, C, cells, kind, mv = 'a', one = true) {
  const filled = cells.map((row, r) => row.map((v, c) => v || matIdx(mv, r, c, R, C, one)));
  const tex = `\\begin{${kind}} ${filled.map(row => row.join(' & ')).join(' \\\\ ')} \\end{${kind}}`;
  try { await loadMathJax(); } catch (e) { return toast(e.message); }
  const { p } = ctx, pe = pageEls.get(p.id), before = snap(p);
  let r;
  try { r = texToSvg(tex, ctx.it ? ctx.it.color : prefs.color); } catch (e) { return toast('Fehler in der Matrix: ' + e.message); }
  const matrix = { rows: R, cols: C, kind, cells, v: mv, vi: C === 1 && !one ? 2 : 1 };
  let it;
  if (ctx.it) {
    const old = ctx.it, fs = old.h / old.mh, w = r.ew * fs, h = r.eh * fs;
    it = { ...old, src: r.src, tex, mh: r.eh, matrix, x: old.x + old.w / 2 - w / 2, y: old.y + old.h / 2 - h / 2, w, h };
    const i = p.items.findIndex(o => o.id === old.id); if (i < 0) return;
    p.items[i] = it;
  } else {
    const fs = prefs.textSize * 1.25; let w = r.ew * fs, h = r.eh * fs;
    if (w > p.w * 0.9) { const k = p.w * 0.9 / w; w *= k; h *= k; }
    const rr = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = rr.width / p.w;
    const cy = clamp(((wr.top + wr.height / 2) - rr.top) / k, h / 2, p.h - h / 2);
    it = { t: 'img', id: uid(), x: (p.w - w) / 2, y: cy - h / 2, w, h, src: r.src, tex, color: prefs.color, mh: r.eh, matrix };
    p.items.push(it);
  }
  setTool('lasso'); refreshPage(p); commit(p, before);
  setSel({ p, ids: new Set([it.id]) });
}
$('#btnMatrix').addEventListener('click', () => { hidePops(); if (S.note) openGrid('matrix', currentPage()); });
/* SVG-Formel für die PDF als PNG in hoher Auflösung (ca. 450 dpi) */
async function svgToPng(src, w, h) {
  const im = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Formel-Bild')); i.src = src; });
  const k = Math.min(12.5, 6000 / Math.max(w, h, 1));                 // ca. 900 dpi: auch stark vergrößert scharf
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
  return dataUrlBytes(c.toDataURL('image/png'));
}
buildMathKeys();
$('#mathSrc').addEventListener('input', mathPreview);
$('#mathDlg').addEventListener('click', e => {
  const m = e.target.closest('[data-m]')?.dataset.m;
  if (m === 'ok') finishFormula();
  else if (m === 'cancel') { $('#mathDlg').close(); mathCtx = null; }
});
$('#mathDlg').addEventListener('cancel', () => { mathCtx = null; });
$('#mathInkBtn').addEventListener('click', () => mathInkShow(!mi.on));
{
  const pad = $('#mathPad');
  const pt = e => { const r = pad.getBoundingClientRect(); return [+(e.clientX - r.left).toFixed(1), +(e.clientY - r.top).toFixed(1)]; };
  pad.addEventListener('pointerdown', e => {
    if (e.pointerType === 'pen') mi.pen = true; else if (e.pointerType === 'touch' && mi.pen) return;    // mit Stift: Handballen ignorieren
    e.preventDefault(); pad.setPointerCapture(e.pointerId); clearTimeout(mi.timer);
    if (!mi.strokes.length) { const ta = $('#mathSrc'); mi.pre = ta.value.slice(0, ta.selectionStart); mi.post = ta.value.slice(ta.selectionEnd); }
    mi.cur = [pt(e)]; mi.strokes.push(mi.cur); mi.sel = -1; $('#mathAlt').hidden = true;
  });
  pad.addEventListener('pointermove', e => {
    if (!mi.cur) return;
    for (const ev of e.getCoalescedEvents?.() || [e]) mi.cur.push(pt(ev));
    if (mi.strokes.length === 1 && mi.cur.length < 4) miDraw(); else miDraw(true);
  });
  const up = () => { if (!mi.cur) return; mi.cur = null; miDraw(); clearTimeout(mi.timer); mi.timer = setTimeout(miRun, 450); };
  pad.addEventListener('pointerup', up); pad.addEventListener('pointercancel', up);
  $('#mathInk').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.mi === 'undo') { mi.strokes.pop(); miRun(); }
    else if (b.dataset.mi === 'clear') { mi.strokes = []; miRun(); }
    else if (b.dataset.ms != null) { const i = +b.dataset.ms; if (mi.sel === i) { mi.sel = -1; $('#mathAlt').hidden = true; miDraw(); miSyms(); } else miAlt(i); }
    else if (b.dataset.ma === '#own') miFix($('#miOwn').value.trim());
    else if (b.dataset.ma) miFix(b.dataset.ma);
  });
  $('#mathInk').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 'miOwn') { e.preventDefault(); miFix(e.target.value.trim()); } });
  // selbst getippt oder Taste benutzt: das Geschriebene ist übernommen, neu Geschriebenes kommt an die Cursorstelle
  $('#mathSrc').addEventListener('input', () => { if (mi.strokes.length) miReset(); });
  $('#mathKeys').addEventListener('click', () => { if (mi.strokes.length) miReset(); }, true);
}

/* ---------------- Stempel ----------------
   Werkzeug „Stempel“: auf die Seite tippen (oder ziehen und loslassen) setzt den gewählten Stempel.
   Eingebaute Stempel werden aus normalen Elementen gebaut (Linien, Formen, Text) – sie lassen sich danach
   wie alles andere radieren, verschieben, umfärben. Eigene Stempel: Lasso-Auswahl → „Als Stempel“. */
const STAMPS = [
  { id: 'check', label: '✓', title: 'Häkchen' }, { id: 'cross', label: '✗', title: 'Kreuz' },
  { id: 'star', label: '★', title: 'Stern' }, { id: 'smile', label: '☺', title: 'Lächeln' },
  { id: 'sad', label: '☹', title: 'Traurig' }, { id: 'date', label: 'Datum', title: 'Heutiges Datum' },
  { id: 'done', label: 'Erledigt', title: 'Erledigt-Stempel' }
];
/* Statik (wie in den Bautabellen): Auflager und typische statische Systeme, aus Linien gezeichnet.
   Einheit = Stempelgröße s; Auflager haben ihren Anschlusspunkt bei (0|0). */
const STATIK_SUPPORTS = [
  { id: 'fest', title: 'Festlager' }, { id: 'los', title: 'Loslager' },
  { id: 'einspL', title: 'Einspannung links' }, { id: 'einspR', title: 'Einspannung rechts' }, { id: 'gelenk', title: 'Gelenk' },
  { id: 'ngelenk', title: 'Normalkraftgelenk' }, { id: 'qgelenk', title: 'Querkraftgelenk' }
];
const STATIK_SYSTEMS = [
  { id: 'einfeld', title: 'Einfeldträger' }, { id: 'krag', title: 'Kragarm' }, { id: 'ueberstand', title: 'Einfeldträger mit Kragarm' },
  { id: 'zweifeld', title: 'Zweifeldträger' }, { id: 'einsplos', title: 'Einseitig eingespannt' }, { id: 'beids', title: 'Beidseitig eingespannt' },
  { id: 'gerber', title: 'Gelenkträger (Gerber)' }, { id: 'zweigelenk', title: 'Zweigelenkrahmen' }, { id: 'dreigelenk', title: 'Dreigelenkrahmen' }
];
const STATIK_LOADS = [
  { id: 'F', title: 'Einzellast' }, { id: 'Fh', title: 'Horizontallast →' }, { id: 'FhL', title: 'Horizontallast ←' }, { id: 'q', title: 'Streckenlast' },
  { id: 'dreieck', title: 'Dreieckslast (rechts hoch)' }, { id: 'dreieckL', title: 'Dreieckslast (links hoch)' },
  { id: 'trapez', title: 'Trapezlast (rechts hoch)' }, { id: 'trapezL', title: 'Trapezlast (links hoch)' },
  { id: 'Mr', title: 'Moment rechtsdrehend' }, { id: 'Ml', title: 'Moment linksdrehend' }
];
// Durchlaufträger: Feldanzahl und Feldlänge (cm auf dem Papier) frei wählbar
// Feldlänge (cm auf dem Papier) gilt für alle Balkensysteme, den Durchlaufträger und die Streckenlasten; null = wächst mit der Stempelgröße
if (prefs.span === undefined) prefs.span = prefs.durch?.L || 3;
const durchCfg = () => { const d = prefs.durch || {}; return { n: clamp(Math.round(+d.n || 3), 1, 10), L: prefs.span ? clamp(+prefs.span, 0.5, 50) : null }; };
const spanUnits = s => prefs.span ? Math.max(1.2, clamp(+prefs.span, 0.5, 50) * 72 / 2.54 / s) : null;
function statikItems(id, s, color, opt = {}) {
  const thin = Math.max(1, s * 0.04), thick = Math.max(1.6, s * 0.08), out = [], late = [];
  // Bei Balkensystemen sitzt das Lager direkt am Balken – ein Kreis dort sähe aus wie ein Momentengelenk im Balken
  // (beim Durchlaufträger wäre das System dann kinematisch). Kreise nur bei einzelnen Auflagern und an Rahmenfüßen.
  const pins = opt.pins ?? !['einfeld', 'krag', 'ueberstand', 'zweifeld', 'einsplos', 'beids', 'gerber', 'durch'].includes(id), q = opt.k || 1;
  const L = (pts, w = thin) => out.push(stampLine(pts.map(([x, y]) => [x * s, y * s]), color, w));
  const hinge = (x, y, r) => late.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: (x - r) * s, y1: (y - r) * s, x2: (x + r) * s, y2: (y + r) * s, color, size: thin, fill: '#ffffff', fillMode: 2 });
  const hatch = (x1, x2, y, k) => { for (let x = x1 + 0.12 * k; x <= x2 + 1e-6; x += 0.2 * k) L([[x, y], [x - 0.15 * k, y + 0.17 * k]]); };
  const tri = (x, y, k, roller) => {
    L([[x, y], [x - 0.3 * k, y + 0.5 * k], [x + 0.3 * k, y + 0.5 * k], [x, y]]);
    L([[x - 0.45 * k, y + 0.5 * k], [x + 0.45 * k, y + 0.5 * k]]);
    let g = y + 0.5 * k;
    if (roller) { g = y + 0.63 * k; L([[x - 0.45 * k, g], [x + 0.45 * k, g]]); }
    hatch(x - 0.45 * k, x + 0.45 * k, g, k);
    if (pins) hinge(x, y, 0.07 * k);
  };
  // Einspannung: Wand senkrecht, Schraffur auf der Wandseite (dir -1 = links, +1 = rechts)
  const wall = (x, y, k, dir) => {
    L([[x, y - 0.5 * k], [x, y + 0.5 * k]], thick);
    for (let yy = y - 0.45 * k; yy <= y + 0.5 * k + 1e-6; yy += 0.19 * k) L([[x, yy], [x + dir * 0.17 * k, yy - 0.15 * k]]);
  };
  const beam = (x1, x2, y = 0) => L([[x1, y], [x2, y]], thick);
  // Lastpfeil von (x1|y1) nach (x2|y2), Spitze gefüllt
  const arr = (x1, y1, x2, y2, w = thin, hs = 0) => out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: x1 * s, y1: y1 * s, x2: x2 * s, y2: y2 * s, color, size: w, hf: 'fill', hs });
  // verteilte Last von xa bis xb, Höhe h(x) über dem Balken (Pfeilspitzen auf y = 0)
  const dist = (xa, xb, h) => {
    L([[xa, -h(xa)], [xb, -h(xb)]]);
    if (h(xa) > 0.05) L([[xa, -h(xa)], [xa, 0]]);
    const n = Math.max(8, Math.round((xb - xa) / 0.5));
    for (let i = 0; i <= n; i++) { const x = xa + (xb - xa) * i / n, hh = h(x); if (hh > 0.2) arr(x, -hh, x, 0); }
  };
  const moment = cw => {
    const r = 0.55, a0 = 0.75 * Math.PI, a1 = 2.25 * Math.PI, P = a => [r * Math.cos(a), r * Math.sin(a)];
    const pts = arcPts(0, 0, r, a0, a1, 32);
    L(cw ? pts : pts.reverse());
    const [e, b] = cw ? [a1, a1 - 0.35] : [a0, a0 + 0.35];
    arr(...P(b), ...P(e), thin, 1);
    late.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: -0.05 * s, y1: -0.05 * s, x2: 0.05 * s, y2: 0.05 * s, color, size: thin, fill: color, fillMode: 2 });
  };
  const k = 0.75;
  // Streckung: das Referenzfeld (ref Einheiten) wird genau so lang wie die eingestellte Feldlänge; Auflager behalten ihre Größe
  const Lu = opt.thumb ? null : spanUnits(s), F = ref => Lu ? Lu / ref : 1;
  switch (id) {
    case 'fest': tri(0, 0, q, false); break;
    case 'los': tri(0, 0, q, true); break;
    case 'einspL': wall(0, 0, q, -1); break;
    case 'einspR': wall(0, 0, q, 1); break;
    // Einspannung am Stützenfuß (Wand unten) bzw. am Stützenkopf (Wand oben)
    case 'einspU': L([[-0.5 * q, 0], [0.5 * q, 0]], thick); hatch(-0.5 * q, 0.5 * q, 0, q); break;
    case 'einspO': L([[-0.5 * q, 0], [0.5 * q, 0]], thick); for (let x = -0.38 * q; x <= 0.5 * q + 1e-6; x += 0.2 * q) L([[x, 0], [x - 0.15 * q, -0.17 * q]]); break;
    case 'gelenk': hinge(0, 0, 0.12 * q); break;
    // Wegfeder: Zickzack zum Boden
    case 'feder': {
      const z = [[0, 0], [0, 0.15 * q]];
      for (let i = 0; i < 6; i++) z.push([(i % 2 ? -1 : 1) * 0.16 * q, (0.22 + i * 0.1) * q]);
      z.push([0, 0.8 * q], [0, 0.95 * q]); L(z);
      L([[-0.4 * q, 0.95 * q], [0.4 * q, 0.95 * q]]); hatch(-0.4 * q, 0.4 * q, 0.95 * q, q);
      if (pins) hinge(0, 0, 0.07 * q); break;
    }
    // Drehfeder: Spirale um den Knoten, außen am Boden befestigt
    case 'dfeder': {
      const a1 = Math.PI / 2, a0 = a1 - 3 * Math.PI;
      L(Array.from({ length: 49 }, (_, i) => { const t = i / 48, a = a0 + (a1 - a0) * t, r = (0.07 + 0.3 * t) * q; return [r * Math.cos(a), r * Math.sin(a)]; }).concat([[0, 0.6 * q]]));
      L([[-0.4 * q, 0.6 * q], [0.4 * q, 0.6 * q]]); hatch(-0.4 * q, 0.4 * q, 0.6 * q, q); break;
    }
    // Parallelführung (verschiebliche Einspannung): Platte auf zwei Rollen – im System quer zum Balken gestellt
    case 'fuehr':
      L([[-0.45 * q, 0], [0.45 * q, 0]], thick);
      hinge(-0.25 * q, 0.09 * q, 0.08 * q); hinge(0.25 * q, 0.09 * q, 0.08 * q);
      L([[-0.5 * q, 0.17 * q], [0.5 * q, 0.17 * q]]); hatch(-0.5 * q, 0.5 * q, 0.17 * q, q); break;
    // Normalkraftgelenk (N = 0): Balkenenden zwischen zwei Linien parallel zur Achse – verschieblich in Längsrichtung
    case 'ngelenk': beam(-0.9, -0.06); beam(0.06, 0.9); L([[-0.35, -0.22], [0.35, -0.22]], thick); L([[-0.35, 0.22], [0.35, 0.22]], thick); break;
    // Querkraftgelenk (V = 0): zwei Linien quer zur Achse – Parallelführung, verschieblich quer zum Balken
    case 'qgelenk': beam(-0.9, -0.09); beam(0.09, 0.9); L([[-0.09, -0.3], [-0.09, 0.3]], thick); L([[0.09, -0.3], [0.09, 0.3]], thick); break;
    case 'einfeld': { const f = F(4); beam(-2 * f, 2 * f); tri(-2 * f, 0, k); tri(2 * f, 0, k, true); break; }
    case 'krag': { const f = F(4); wall(-2 * f, 0, k, -1); beam(-2 * f, 2 * f); break; }
    case 'ueberstand': { const f = F(3.2); beam(-2 * f, 2.6 * f); tri(-2 * f, 0, k); tri(1.2 * f, 0, k, true); break; }
    case 'zweifeld': { const f = F(2.5); beam(-2.5 * f, 2.5 * f); tri(-2.5 * f, 0, k); tri(0, 0, k, true); tri(2.5 * f, 0, k, true); break; }
    case 'einsplos': { const f = F(4); wall(-2 * f, 0, k, -1); beam(-2 * f, 2 * f); tri(2 * f, 0, k, true); break; }
    case 'beids': { const f = F(4); wall(-2 * f, 0, k, -1); wall(2 * f, 0, k, 1); beam(-2 * f, 2 * f); break; }
    case 'gerber': { const f = F(4); beam(-3 * f, 3 * f); tri(-3 * f, 0, k); tri(-1 * f, 0, k, true); tri(3 * f, 0, k, true); hinge(0.8 * f, 0, 0.09); break; }
    case 'F': arr(0, -1.4, 0, 0, thick, 1); break;
    case 'Fh': arr(-1.4, 0, 0, 0, thick, 1); break;
    case 'FhL': arr(1.4, 0, 0, 0, thick, 1); break;
    // Streckenlasten: so lang wie ein Feld (Feldlänge)
    case 'q': case 'dreieck': case 'trapez': case 'dreieckL': case 'trapezL': {
      const a = 2 * F(4), t = x => (x + a) / (2 * a);
      const h = { q: () => 0.7, dreieck: x => 0.05 + 0.95 * t(x), trapez: x => 0.45 + 0.5 * t(x), dreieckL: x => 0.05 + 0.95 * (1 - t(x)), trapezL: x => 0.45 + 0.5 * (1 - t(x)) }[id];
      dist(-a, a, h); break;
    }
    case 'durch': {
      // alle Auflager als Festlager; Feldlänge in Stempel-Einheiten
      const { n } = durchCfg(), fl = opt.fl ?? Lu ?? 4, x0 = -n * fl / 2;
      beam(x0, x0 + n * fl); tri(x0, 0, k);
      for (let i = 1; i <= n; i++) tri(x0 + i * fl, 0, k);
      break;
    }
    case 'Mr': moment(true); break;
    case 'Ml': moment(false); break;
    case 'zweigelenk': case 'dreigelenk': {
      // Rahmen: Breite = Feldlänge, Höhe wächst im gleichen Verhältnis mit
      const f = F(3.6), top = -1.1 * f, bot = 0.9 * f, w = 1.8 * f;
      L([[-w, bot], [-w, top], [w, top], [w, bot]], thick);
      tri(-w, bot, k); tri(w, bot, k);
      if (id === 'dreigelenk') hinge(0, top, 0.09);
      break;
    }
  }
  return [...out, ...late];
}
/* ---- Statisches System aus Knoten ----
   { t: 'sys', sk, s, color, nodes: [{ k, x, y, sup }], bars: [[k1, k2]] }
   sup: 'fest' | 'los' | 'einsp' (Richtung automatisch vom Balken) | 'gelenk' | null.
   Gezeichnet wird es aus normalen Linien (statikItems); Knoten lassen sich ziehen, Lager tauschen, Kragarme/Felder anfügen.
   Bemaßungen, deren Enden auf Knoten liegen, sind mit ihnen verknüpft (ln: [[sk, k], [sk, k]]) und wandern mit. */
function sysModel(id, s) {
  const Lu = spanUnits(s), F = ref => Lu ? Lu / ref : 1;
  let pts;
  switch (id) {
    case 'einfeld': { const f = F(4); pts = [[-2 * f, 0, 'fest'], [2 * f, 0, 'los']]; break; }
    case 'krag': { const f = F(4); pts = [[-2 * f, 0, 'einsp'], [2 * f, 0]]; break; }
    case 'ueberstand': { const f = F(3.2); pts = [[-2 * f, 0, 'fest'], [1.2 * f, 0, 'los'], [2.6 * f, 0]]; break; }
    case 'zweifeld': { const f = F(2.5); pts = [[-2.5 * f, 0, 'fest'], [0, 0, 'los'], [2.5 * f, 0, 'los']]; break; }
    case 'einsplos': { const f = F(4); pts = [[-2 * f, 0, 'einsp'], [2 * f, 0, 'los']]; break; }
    case 'beids': { const f = F(4); pts = [[-2 * f, 0, 'einsp'], [2 * f, 0, 'einsp']]; break; }
    case 'gerber': { const f = F(4); pts = [[-3 * f, 0, 'fest'], [-1 * f, 0, 'los'], [0.8 * f, 0, 'gelenk'], [3 * f, 0, 'los']]; break; }
    case 'durch': { const { n } = durchCfg(), fl = Lu ?? 4, x0 = -n * fl / 2; pts = Array.from({ length: n + 1 }, (_, i) => [x0 + i * fl, 0, 'fest']); break; }
    case 'zweigelenk': case 'dreigelenk': {
      const f = F(3.6), top = -1.1 * f, bot = 0.9 * f, w = 1.8 * f;
      pts = id === 'dreigelenk' ? [[-w, bot, 'fest'], [-w, top], [0, top, 'gelenk'], [w, top], [w, bot, 'fest']] : [[-w, bot, 'fest'], [-w, top], [w, top], [w, bot, 'fest']];
      break;
    }
    default: return null;
  }
  const nodes = pts.map(([x, y, sup], i) => ({ k: i + 1, x: +(x * s).toFixed(2), y: +(y * s).toFixed(2), sup: sup || null }));
  return { nodes, bars: nodes.slice(1).map((n, i) => [nodes[i].k, n.k]) };
}
function sysFromStamp(id, s, color) {
  const m = sysModel(id, s); if (!m) return null;
  return { t: 'sys', id: uid(), sk: uid(), s, color, ...m };
}
/* Streckenlast: { t: 'load', x1, y1, x2, y2 (Linie der Pfeilspitzen, meist der Balken), h1, h2 (Höhe am Anfang/Ende), s, color, ln }
   Die Last steht links der Richtung 1 → 2 (bei einem Balken von links nach rechts: oben). Dreieck/Trapez = verschiedene Höhen. */
function loadFromStamp(id, s, color) {
  const H = { q: [0.7, 0.7], dreieck: [0, 1], dreieckL: [1, 0], trapez: [0.45, 0.95], trapezL: [0.95, 0.45] }[id]; if (!H) return null;
  const Lu = spanUnits(s), a = (Lu ? Lu / 2 : 2) * s;
  return { t: 'load', id: uid(), x1: -a, y1: 0, x2: a, y2: 0, h1: +(H[0] * s).toFixed(2), h2: +(H[1] * s).toFixed(2), s, color };
}
function loadGeom(it) { const dx = it.x2 - it.x1, dy = it.y2 - it.y1, L = Math.hypot(dx, dy) || 1; return { dx, dy, L, nx: dy / L, ny: -dx / L }; }
const loadPt = (it, g, t, h) => [it.x1 + g.dx * t + g.nx * h, it.y1 + g.dy * t + g.ny * h];
const loadCache = new WeakMap();
function loadItems(it) {
  let r = loadCache.get(it); if (r) return r;
  const s = it.s, thin = Math.max(1, s * 0.04), g = loadGeom(it), out = [], P = (t, h) => loadPt(it, g, t, h);
  if (it.h1 > 0.5 || it.h2 > 0.5) out.push(stampLine([P(0, it.h1), P(1, it.h2)], it.color, thin));
  if (it.h1 > 2) out.push(stampLine([P(0, it.h1), P(0, 0)], it.color, thin));
  if (it.h2 > 2) out.push(stampLine([P(1, it.h2), P(1, 0)], it.color, thin));
  const n = Math.max(4, Math.round(g.L / (0.5 * s)));
  for (let i = 0; i <= n; i++) {
    const t = i / n, h = it.h1 + (it.h2 - it.h1) * t; if (h <= 0.2 * s) continue;
    const [a1, b1] = P(t, h), [a2, b2] = P(t, 0);
    out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: a1, y1: b1, x2: a2, y2: b2, color: it.color, size: thin, hf: 'fill', hs: 0 });
  }
  if (!out.length) out.push(stampLine([P(0, 0), P(1, 0)], it.color, thin));
  if (it.lbl) out.push(...labelItems(...P(0.5, Math.max(it.h1, it.h2) + 0.35 * s), it.lbl, Math.max(8, s * 0.4), it.color));
  loadCache.set(it, out); return out;
}
/* Einzellast/Moment: { t: 'force', kind: 'F' | 'Mr' | 'Ml', x1, y1 (Angriffspunkt = Pfeilspitze bzw. Mitte), ang (Richtung in Grad,
   0 = nach rechts, 90 = nach unten), L (Pfeillänge), s, color, lbl, ln: [Knoten/Balkenpunkt, null] } */
const FORCE_STAMPS = { F: ['F', 90], Fh: ['F', 0], FhL: ['F', 180], Mr: ['Mr'], Ml: ['Ml'] };
function forceFromStamp(id, s, color) {
  const f = FORCE_STAMPS[id]; if (!f) return null;
  return { t: 'force', id: uid(), kind: f[0], x1: 0, y1: 0, ...(f[0] === 'F' ? { ang: f[1], L: +(1.4 * s).toFixed(2) } : {}), s, color };
}
const forceCache = new WeakMap();
function forceItems(it) {
  let r = forceCache.get(it); if (r) return r;
  const s = it.s, out = [], fs = Math.max(8, s * 0.4);
  if (it.kind === 'F') {
    const a = (it.ang ?? 90) * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a), L = it.L || 1.4 * s;
    out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: +(it.x1 - dx * L).toFixed(2), y1: +(it.y1 - dy * L).toFixed(2), x2: it.x1, y2: it.y1, color: it.color, size: Math.max(1.6, s * 0.08), hf: 'fill', hs: 1 });
    // Beschriftung hinter dem Pfeilende, so verschoben, dass sie den Pfeil nicht überdeckt
    if (it.lbl) { const w = textW(it.lbl.replace('_', ''), fs); out.push(...labelItems(it.x1 - dx * (L + 0.3 * s + w / 2), it.y1 - dy * (L + 0.3 * s + fs * 0.6), it.lbl, fs, it.color)); }
  } else {
    out.push(...statikItems(it.kind, s, it.color).map(i => ({ ...xform(i, (a, b) => [a + it.x1, b + it.y1], 1), id: i.id })));
    if (it.lbl) out.push(...labelItems(it.x1 + 0.7 * s + textW(it.lbl.replace('_', ''), fs) / 2, it.y1 - 0.75 * s, it.lbl, fs, it.color));
  }
  forceCache.set(it, out); return out;
}
/* Beschriftung als Textelement, (cx|cy) = Mitte; „A_V“ → A mit tiefgestelltem V */
const measCtx = document.createElement('canvas').getContext('2d');
function textW(t, size) { measCtx.font = `400 ${size}px ${FONT}`; return measCtx.measureText(t).width; }
function labelItems(cx, cy, t, size, color) {
  // nur das Wort direkt hinter „_“ wird tiefgestellt: „q_d = 5 kN/m“ → q, d (klein), „ = 5 kN/m“
  const mt = String(t).match(/^([^_]*)_([^\s=]+)(.*)$/), [m, sub, rest] = mt ? [mt[1], mt[2], mt[3]] : [String(t), '', ''];
  const wm = textW(m, size), ws = sub ? textW(sub, size * 0.7) + 1 : 0, wr = rest ? textW(rest, size) : 0, x0 = cx - (wm + ws + wr) / 2, y0 = cy - size * 0.68;
  const T = (x, y, tx, sz) => ({ t: 'text', id: uid(), x: +x.toFixed(2), y: +y.toFixed(2), w: +(textW(tx, sz) + 3).toFixed(2), text: tx, size: +sz.toFixed(2), color, font: 'sans' });
  const out = [T(x0, y0, m, size)];
  if (sub) out.push(T(x0 + wm + 0.5, y0 + size * 0.42, sub, size * 0.7));
  if (rest.trim()) out.push(T(x0 + wm + ws, y0, rest.replace(/^ /, ' '), size));
  return out;
}
const expItems = it => it.t === 'sys' ? sysItems(it) : it.t === 'force' ? forceItems(it) : loadItems(it);
const expBoxCache = new WeakMap();
const isExp = it => it.t === 'sys' || it.t === 'load' || it.t === 'force';
const sysCache = new WeakMap();
const sysNode = (sy, k) => sy.nodes.find(n => n.k === k);
const sysNbs = (sy, k) => sy.bars.filter(b => b.includes(k)).map(b => sysNode(sy, b[0] === k ? b[1] : b[0])).filter(Boolean);
function sysItems(sy) {
  let r = sysCache.get(sy); if (r) return r;
  const s = sy.s, thick = Math.max(1.6, s * 0.08), out = [];
  const gaps = [], jout = [];
  for (const n of sy.nodes) {
    if (!n.sup) continue;
    const nbs = sysNbs(sy, n.k), horiz = nbs.length > 0 && nbs.every(o => Math.abs(o.y - n.y) <= Math.abs(o.x - n.x) * 0.3);
    let id = n.sup;
    if (id === 'einsp') {
      const o = nbs[0];
      id = !o ? 'einspL' : Math.abs(o.x - n.x) >= Math.abs(o.y - n.y) ? (o.x > n.x ? 'einspL' : 'einspR') : (o.y < n.y ? 'einspU' : 'einspO');
    }
    // Gelenkkreis am Lager nur am Stützenfuß – im durchlaufenden Balken sähe er aus wie ein Momentengelenk
    const parts = statikItems(id, s, sy.color, { k: 0.75 * (n.ss || 1), pins: !horiz && nbs.length > 0 });
    // Drehung (Grad, im Uhrzeigersinn); die Führung steht von selbst quer zum Balken (wie die Einspannung)
    let th = (n.rot || 0) * Math.PI / 180;
    if (id === 'fuehr' && nbs[0]) th += Math.atan2(nbs[0].x - n.x, -(nbs[0].y - n.y));
    const c = Math.cos(th), si = Math.sin(th);
    if (n.settle && n.sup !== 'gelenk') {
      // Lagersenkung: Pfeil neben dem Lager in Richtung „vom Tragwerk weg“, δ daneben
      const q = 0.75 * (n.ss || 1) * s, th2 = settleTheta(sy, n), c2 = Math.cos(th2), s2 = Math.sin(th2), M = (a, b) => [n.x + (a * c2 - b * s2) * q, n.y + (a * s2 + b * c2) * q];
      const [ax, ay] = M(0.95, -0.15), [bx, by] = M(0.95, 0.75);
      out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: +ax.toFixed(2), y1: +ay.toFixed(2), x2: +bx.toFixed(2), y2: +by.toFixed(2), color: sy.color, size: Math.max(1, s * 0.04), hf: 'fill', hs: 0 });
      const dt = n.sv ? `δ = ${String(n.sv).replace('.', ',')} mm` : 'δ', [lx, ly] = M(1.3, dt.length > 1 ? 1.05 : 0.3), lw = textW(dt, Math.max(8, s * 0.4));
      out.push(...labelItems(lx + (dt.length > 1 ? lw / 2 : 0), ly, dt, Math.max(8, s * 0.4), sy.color));
    }
    if (n.srot && SUP_FIX[n.sup]?.[2]) {
      // eingeprägte Verdrehung: φ = … ↻ schräg oberhalb des Lagers
      const f2 = Math.max(8, s * 0.4), t = n.sp ? `φ = ${String(n.sp).replace('.', ',')} rad ↻` : 'φ ↻', w = textW(t, f2);
      out.push(...labelItems(n.x - 0.9 * s - w / 2, n.y - 0.9 * s, t, f2, sy.color));
    }
    out.push(...parts.map(i => ({ ...xform(i, (a, b) => [a * c - b * si + n.x, a * si + b * c + n.y], 1, th), id: i.id })));
  }
  // Gelenke im Balken zusätzlich zum Lager: Moment (○), Normalkraft (═), Querkraft (‖).
  // Mitten im Balken sitzt das erste genau am Knoten; am Balkenende (z. B. Einspannung) direkt davor im Balken.
  for (const n of sy.nodes) {
    const js = [n.hinge && n.sup !== 'gelenk' && 'm', n.nj && 'n', n.qj && 'q'].filter(Boolean); if (!js.length) continue;
    const nbs = sysNbs(sy, n.k), o = nbs[0]; if (!o) continue;
    const L = Math.hypot(o.x - n.x, o.y - n.y) || 1, ux = (o.x - n.x) / L, uy = (o.y - n.y) / L, end = nbs.length === 1, sj = s * (n.ss || 1), q = 0.75 * sj;
    // Plätze: am Ende hintereinander vor dem Lager; mitten im Balken neben Lager/Momentengelenk (die sitzen am Knoten)
    const slots = end ? [0.75, 1.4, 2.05] : (n.sup || js.includes('m')) ? [0.8, -0.8] : [0, 0.8, -0.8];
    let si = 0;
    js.forEach(j => {
      let d = !end && j === 'm' ? 0 : (slots[si++] ?? 0) * q;
      if (end) d = Math.min(d, L * 0.45); else d = Math.sign(d) * Math.min(Math.abs(d), L * 0.4);
      jout.push(...jointItems(j, n.x + ux * d, n.y + uy * d, ux, uy, sj, sy.color));
      if (j !== 'm') gaps.push([n.x + ux * d, n.y + uy * d, (j === 'n' ? 0.07 : 0.1) * 0.75 * sj]);
    });
  }
  // Balken (Strichart je Stab), an Normal-/Querkraftgelenken unterbrochen
  const bars = [];
  for (const b of sy.bars) {
    const A = sysNode(sy, b[0]), B = sysNode(sy, b[1]); if (!A || !B) continue;
    const L = Math.hypot(B.x - A.x, B.y - A.y) || 1, ux = (B.x - A.x) / L, uy = (B.y - A.y) / L, cut = [];
    for (const [gx, gy, hw] of gaps) { const t = (gx - A.x) * ux + (gy - A.y) * uy; if (Math.abs((gx - A.x) * uy - (gy - A.y) * ux) < 1 && t > -hw && t < L + hw) cut.push([t - hw, t + hw]); }
    cut.sort((a, c) => a[0] - c[0]);
    const st = b[3], w = st === 'thin' ? Math.max(1, s * 0.04) : st === 'thick' ? thick * 1.9 : thick;
    const bcol = (b[4] && b[4].col) || sy.color;
    let t0 = 0; const seg = t1 => { if (t1 - t0 > 0.3) { const it = stampLine([[A.x + ux * t0, A.y + uy * t0], [A.x + ux * t1, A.y + uy * t1]], bcol, w); if (st === 'dash') it.dash = true; bars.push(it); } };
    for (const [c0, c1] of cut) { seg(Math.min(L, c0)); t0 = Math.max(t0, c1); }
    seg(L);
  }
  // Knotenfedern: Zickzack waagrecht/lotrecht bzw. Spirale, zur freien Seite hin
  for (const n of sy.nodes) {
    if (!(n.cx || n.cz || n.cp)) continue;
    const nbs = sysNbs(sy, n.k), free = (dx, dy) => !nbs.some(o => (o.x - n.x) * dx + (o.y - n.y) * dy > 0.5 * Math.hypot(o.x - n.x, o.y - n.y));
    const put = (id, th) => { const c = Math.cos(th), si = Math.sin(th); out.push(...statikItems(id, s, sy.color, { k: 0.75 * (n.ss || 1) }).map(i => ({ ...xform(i, (a, b) => [a * c - b * si + n.x, a * si + b * c + n.y], 1, th), id: i.id }))); };
    if (n.cx) put('feder', free(1, 0) ? -Math.PI / 2 : Math.PI / 2);
    if (n.cz) put('feder', free(0, 1) && !n.sup ? 0 : Math.PI);
    if (n.cp) put('dfeder', free(0, -1) ? Math.PI : free(-1, 0) ? Math.PI / 2 : -Math.PI / 2);
  }
  for (const b of sy.bars) {
    const bp = b[4]; if (!bp || !(bp.gA || bp.gE)) continue;
    const A = sysNode(sy, b[0]), B = sysNode(sy, b[1]); if (!A || !B) continue;
    const L = Math.hypot(B.x - A.x, B.y - A.y) || 1, ux = (B.x - A.x) / L, uy = (B.y - A.y) / L, d = Math.min(0.3 * s, 0.3 * L), r = 0.09 * s;
    for (const [P, sg, on] of [[A, 1, bp.gA], [B, -1, bp.gE]]) if (on) { const cx = P.x + sg * ux * d, cy = P.y + sg * uy * d; jout.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r, color: (bp.col) || sy.color, size: Math.max(1, s * 0.04), fill: '#ffffff', fillMode: 2 }); }
  }
  if (sy.fas) for (const b of sy.bars) {
    const A = sysNode(sy, b[0]), B = sysNode(sy, b[1]); if (!A || !B) continue;
    const L = Math.hypot(B.x - A.x, B.y - A.y) || 1, ux = (B.x - A.x) / L, uy = (B.y - A.y) / L, o = 0.3 * s, e = Math.min(0.15 * L, 0.6 * s);
    const it = stampLine([[A.x + ux * e - uy * o, A.y + uy * e + ux * o], [B.x - ux * e - uy * o, B.y - uy * e + ux * o]], (b[4] && b[4].col) || sy.color, Math.max(0.8, s * 0.035)); it.dash = true; bars.push(it);
  }
  out.unshift(...bars); out.push(...jout);
  out.push(...sysAnnot(sy));
  sysCache.set(sy, out);
  return out;
}
// Richtung des Lagers (Bogenmaß): 0 = Lager unten, Tragwerk oben; Einspannung/Führung zeigen vom Balken weg
// Richtung der Lagersenkung δ: lotrecht nach unten im (gedrehten) Lager; Einspannung/Führung nur mit eigener Drehung
const settleTheta = (sy, n) => n.sup === 'einsp' || n.sup === 'fuehr' ? (n.rot || 0) * Math.PI / 180 : supTheta(sy, n);
function supTheta(sy, n) {
  let th = (n.rot || 0) * Math.PI / 180;
  if (n.sup === 'einsp' || n.sup === 'fuehr') { const o = sysNbs(sy, n.k)[0]; th += o ? Math.atan2(o.x - n.x, -(o.y - n.y)) : Math.PI / 2; }
  return th;
}
// Knotennamen: eigener Name oder A, B, C … von links nach rechts (bei gleicher Lage von oben nach unten)
function sysNames(sy) {
  const m = new Map(), L = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  [...sy.nodes].sort((a, b) => a.x - b.x || a.y - b.y).forEach((n, i) => m.set(n.k, n.name ?? (i < 26 ? L[i] : L[Math.floor(i / 26) - 1] + L[i % 26])));
  return m;
}
function sysAnnot(sy) {
  const s = sy.s, out = [], fs = Math.max(8, s * 0.4), thin = Math.max(1, s * 0.04), col = sy.color, names = sysNames(sy);
  const arrow = (a, b, hs = 0) => out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: +a[0].toFixed(2), y1: +a[1].toFixed(2), x2: +b[0].toFixed(2), y2: +b[1].toFixed(2), color: col, size: thin, hf: 'fill', hs });
  if (sy.names) for (const n of sy.nodes) {
    const nm = names.get(n.k); if (!nm) continue;
    // frei liegende Seite: weg von Balken und Lager
    let vx = 0, vy = 0;
    for (const o of sysNbs(sy, n.k)) { const l = Math.hypot(o.x - n.x, o.y - n.y) || 1; vx += (o.x - n.x) / l; vy += (o.y - n.y) / l; }
    if (n.sup && n.sup !== 'gelenk') { const th = supTheta(sy, n); vx += -Math.sin(th) * 1.2; vy += Math.cos(th) * 1.2; }
    let l = Math.hypot(vx, vy); if (l < 0.2) { vx = 0.7; vy = 0.7; l = 1; }
    out.push(...labelItems(n.x - vx / l * 0.8 * s, n.y - vy / l * 0.8 * s, nm, fs, col));
  }
  sy.bars.forEach((b, j) => {
    const A = sysNode(sy, b[0]), B = sysNode(sy, b[1]); if (!A || !B || (!sy.nums && !b[2])) return;
    const L = Math.hypot(B.x - A.x, B.y - A.y) || 1, mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
    let nx = (B.y - A.y) / L, ny = -(B.x - A.x) / L; if (ny > 1e-6 || (Math.abs(ny) <= 1e-6 && nx > 0)) { nx = -nx; ny = -ny; }   // nach oben bzw. links
    if (sy.nums) {
      const cx = mx + nx * 0.55 * s, cy = my + ny * 0.55 * s, r = 0.28 * s;
      out.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r, color: col, size: thin, fill: '#ffffff', fillMode: 2 });
      out.push(...labelItems(cx, cy, String(j + 1), fs * 0.8, col));
    }
    if (b[2]) out.push(...labelItems(mx - nx * 0.6 * s, my - ny * 0.6 * s, b[2], fs, col));
  });
  if (sy.reac) for (const n of sy.nodes) {
    if (!n.sup || n.sup === 'gelenk') continue;
    const th = supTheta(sy, n), c = Math.cos(th), si = Math.sin(th), q = 0.75 * (n.ss || 1) * s, M = (a, b) => [n.x + (a * c - b * si) * q, n.y + (a * si + b * c) * q];
    const dep = { fest: 0.75, los: 0.85, feder: 1.2, dfeder: 0.85, einsp: 0.3, fuehr: 0.4 }[n.sup] ?? 0.8, nm = names.get(n.k) || '';
    arrow(M(0, dep + 1.1), M(0, dep + 0.1)); out.push(...labelItems(...M(0.55, dep + 0.75), nm + '_V', fs, col));
    if (['fest', 'einsp', 'dfeder'].includes(n.sup)) { const y = n.sup === 'einsp' ? 0.1 : 0.3; arrow(M(-1.75, y), M(-0.6, y)); out.push(...labelItems(...M(-1.3, y - 0.45), nm + '_H', fs, col)); }
    if (['einsp', 'fuehr', 'dfeder'].includes(n.sup)) {
      const pts = Array.from({ length: 21 }, (_, i) => { const a = (-70 + 120 * i / 20) * Math.PI / 180; return M(0.9 * Math.cos(a), 0.9 * Math.sin(a)); });
      out.push(stampLine(pts.slice(0, -2), col, thin)); arrow(pts[18], pts[20], 1);
      out.push(...labelItems(...M(1.45, -0.75), 'M_' + nm, fs, col));
    }
  }
  if (sy.xz && sy.nodes.length) {
    const x0 = Math.min(...sy.nodes.map(n => n.x)) - 1.6 * s, y0 = Math.min(...sy.nodes.map(n => n.y)) - 1.4 * s;
    arrow([x0, y0], [x0 + 1.1 * s, y0]); arrow([x0, y0], [x0, y0 + 1.1 * s]);
    out.push(...labelItems(x0 + 1.35 * s, y0, 'x', fs, col), ...labelItems(x0, y0 + 1.4 * s, 'z', fs, col));
  }
  return out;
}
// Kettenmaß für das ganze System: waagerecht unter dem System, senkrecht rechts daneben (an den Knoten verknüpft)
function sysChainDims(p, sy) {
  const s = sy.s, pen = prefs.sizes.pen || 1.5, base = { t: 'shape', kind: 'dim', color: prefs.toolColors?.pen || '#1b1f24', size: +Math.max(0.6, Math.min(pen, 2) * 0.6).toFixed(2), fs: +Math.max(8, prefs.textSize * 0.75).toFixed(1), scale: sysScale(p, sy), unit: prefs.dimUnit ?? 'm', dec: prefs.dimDec ?? 2 };
  const uniq = (vals) => vals.sort((a, b) => a - b).filter((v, i, a) => i === 0 || v - a[i - 1] > 0.6);
  const out = [], yMax = Math.max(...sy.nodes.map(n => n.y)), xMax = Math.max(...sy.nodes.map(n => n.x));
  const xs = uniq(sy.nodes.map(n => n.x)), ys = uniq(sy.nodes.map(n => n.y));
  const atX = x => sy.nodes.filter(n => Math.abs(n.x - x) <= 0.6).sort((a, b) => b.y - a.y)[0], atY = y => sy.nodes.filter(n => Math.abs(n.y - y) <= 0.6).sort((a, b) => b.x - a.x)[0];
  const H = (A, B, row) => out.push({ ...base, id: uid(), ortho: 'h', x1: A.x, y1: A.y, x2: B.x, y2: B.y, off: +(yMax + (2 + row) * s - A.y).toFixed(2) });
  const V = (A, B, row) => out.push({ ...base, id: uid(), ortho: 'v', x1: A.x, y1: A.y, x2: B.x, y2: B.y, off: -(xMax + (1.8 + row) * s - A.x) });
  for (let i = 1; i < xs.length; i++) H(atX(xs[i - 1]), atX(xs[i]), 0);
  if (xs.length > 2) H(atX(xs[0]), atX(xs[xs.length - 1]), 1.1);
  for (let i = 1; i < ys.length; i++) V(atY(ys[i - 1]), atY(ys[i]), 0);
  if (ys.length > 2) V(atY(ys[0]), atY(ys[ys.length - 1]), 1.1);
  return out;
}
function jointItems(j, cx, cy, ux, uy, s, color) {
  const thick = Math.max(1.6, s * 0.08), thin = Math.max(1, s * 0.04), k = 0.75 * s, nx = -uy, ny = ux;
  const P = (a, b) => [cx + ux * a * k + nx * b * k, cy + uy * a * k + ny * b * k];
  const L = (a, b) => stampLine([P(...a), P(...b)], color, thick);
  // (die Lücke im Balken entsteht beim Zeichnen der Balken – sie ist echt frei, nicht weiß abgedeckt)
  if (j === 'm') { const r = 0.12 * k; return [{ t: 'shape', id: uid(), kind: 'ellipse', x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r, color, size: thin, fill: '#ffffff', fillMode: 2 }]; }
  if (j === 'n') return [L([-0.35, -0.22], [0.35, -0.22]), L([-0.35, 0.22], [0.35, 0.22])];
  return [L([-0.1, -0.3], [-0.1, 0.3]), L([0.1, -0.3], [0.1, 0.3])];
}
// ---- Bemaßung ↔ Knoten ----
const linkable = d => (d.t === 'shape' && d.kind === 'dim') || d.t === 'load' || d.t === 'force';
// Verknüpfter Punkt: [sk, k] = Knoten, [sk, k1, k2, t] = Stelle t (0…1) auf dem Balken k1→k2
function linkPt(sy, l) {
  const A = sysNode(sy, l[1]); if (!A) return null;
  if (l.length < 4) return [A.x, A.y];
  const B = sysNode(sy, l[2]); if (!B) return null;
  return [+(A.x + (B.x - A.x) * l[3]).toFixed(2), +(A.y + (B.y - A.y) * l[3]).toFixed(2)];
}
const dimLinked = (d, sk) => linkable(d) && !!d.ln && d.ln.some(l => l && l[0] === sk);
function placeDim(d, sy) {
  const c = [d.x1, d.y1, d.x2, d.y2], ln = d.ln.slice();
  for (let i = 0; i < 2; i++) {
    const l = ln[i]; if (!l || l[0] !== sy.sk) continue;
    const q = linkPt(sy, l); if (!q) { ln[i] = null; continue; }
    c[2 * i] = q[0]; c[2 * i + 1] = q[1];
  }
  if (c[0] === d.x1 && c[1] === d.y1 && c[2] === d.x2 && c[3] === d.y2 && ln.every((l, i) => l === d.ln[i])) return d;
  const r = d.t === 'force' ? { ...d, x1: c[0], y1: c[1], ln } : { ...d, x1: c[0], y1: c[1], x2: c[2], y2: c[3], ln };
  if (!ln[0] && !ln[1]) delete r.ln;
  return r;
}
function relinkDim(d, syss) {
  if (d.t === 'shape' && (d.ang || d.rad)) return d;
  const f = (x, y) => {
    for (const s of syss) for (const n of s.nodes) if (Math.abs(n.x - x) < 0.6 && Math.abs(n.y - y) < 0.6) return [s.sk, n.k];
    if (d.kind === 'dim') return null;                                  // Maße nur an Knoten
    for (const s of syss) { const h = sysBarAt(s, x, y, 0.6); if (h && h.t > 0.001 && h.t < 0.999) return [s.sk, s.bars[h.j][0], s.bars[h.j][1], +h.t.toFixed(5)]; }
    return null;
  };
  const ln = [f(d.x1, d.y1), d.t === 'force' ? null : f(d.x2, d.y2)];
  if (!ln[0] && !ln[1]) { if (!d.ln) return d; const { ln: _, ...r } = d; return r; }
  if (d.ln && JSON.stringify(d.ln) === JSON.stringify(ln)) return d;
  return { ...d, ln };
}
// beim Speichern eines Schritts: geänderte Systeme ziehen ihre Maße mit; geänderte Maße werden neu verknüpft
function sysLinkFix(p, before) {
  if (!p.items.some(i => i.t === 'sys' || i.ln)) return;
  const old = new Set(before), syss = p.items.filter(i => i.t === 'sys');
  let items = p.items, ch = false;
  for (const s of syss) if (!old.has(s)) items = items.map(d => { if (!dimLinked(d, s.sk)) return d; const n = placeDim(d, s); if (n !== d) ch = true; return n; });
  items = items.map(d => { if (!linkable(d) || old.has(d)) return d; const n = relinkDim(d, syss); if (n !== d) ch = true; return n; });
  if (ch) { p.items = items; refreshPage(p); }
}
function dimSys(p, d) {
  const l = d.ln; if (!l || !l[0] || !l[1] || l[0][0] !== l[1][0] || d.ang || d.rad) return null;
  return p.items.find(i => i.t === 'sys' && i.sk === l[0][0]) || null;
}
/* Winkelmaß an einem Statik-Knoten: Scheitel liegt auf einem Knoten, beide Schenkel auf Stäben dieses Knotens */
function angBars(p, d) {
  const same = (a, t) => { const x = normA(a - t) % Math.PI; return Math.min(x, Math.PI - x) < 0.012; };
  for (const sy of p.items) if (sy.t === 'sys') {
    const v = sy.nodes.find(n => Math.hypot(n.x - d.x1, n.y - d.y1) < 1.5); if (!v) continue;
    const far = sysNbs(sy, v.k), f1 = far.find(n => same(Math.atan2(n.y - v.y, n.x - v.x), d.t1)), f2 = far.find(n => n !== f1 && same(Math.atan2(n.y - v.y, n.x - v.x), d.t2));
    if (f1 && f2) return { sy, v, f1, f2 };
  }
  return null;
}
const angSys = (p, d) => angBars(p, d)?.sy || null;
function setDimAngle(p, d, val) {
  const m = String(val).trim().replace(',', '.').replace(/\s*°$/, '').match(/^\d+(?:\.\d+)?$/); if (!m) return false;
  const want = +m[0] * Math.PI / 180; if (!(want > 0 && want < Math.PI)) return false;
  const g = angBars(p, d); if (!g) return false;
  const { sy, v, f1, f2 } = g, cur = angGeom(d).sw;
  // was sich mitdreht: alles, was vom zweiten Stab aus erreichbar ist, ohne über den Eckknoten zu gehen
  const mv = new Set([f2.k]), st = [f2.k];
  while (st.length) { const k = st.pop(); for (const n of sysNbs(sy, k)) if (n.k !== v.k && !mv.has(n.k)) { mv.add(n.k); st.push(n.k); } }
  if (mv.has(f1.k)) { mv.clear(); mv.add(f2.k); }          // geschlossener Rahmen: nur den Endknoten drehen
  const pick = [1, -1].map(sg => { const da = sg * (want - cur); return { da, sw: angGeom({ ...d, t2: d.t2 + da }).sw }; }).sort((a, b) => Math.abs(a.sw - want) - Math.abs(b.sw - want))[0];
  const c = Math.cos(pick.da), s = Math.sin(pick.da), rot = n => ({ ...n, x: +(v.x + (n.x - v.x) * c - (n.y - v.y) * s).toFixed(2), y: +(v.y + (n.x - v.x) * s + (n.y - v.y) * c).toFixed(2) });
  const before = snap(p), ns = { ...sy, nodes: sy.nodes.map(n => mv.has(n.k) ? rot(n) : n) };
  p.items = p.items.map(i => i === sy ? ns : i.id === d.id ? (({ text, ...r }) => ({ ...r, t2: +(d.t2 + pick.da).toFixed(5) }))(i) : i);
  refreshPage(p); commit(p, before); renderSel();
  return true;
}
// Maßzahl als Zahl eingegeben: Knoten am Ende (und alles dahinter) verschiebt sich, Balken und Lager wachsen mit
function setDimLength(p, d, sy, v) {
  const m = String(v).trim().replace(',', '.').match(/^(\d+(?:\.\d+)?)\s*(mm|cm|m)?$/); if (!m) return false;
  const u = m[2] ?? d.unit ?? 'm', mm = +m[1] * (u === 'm' ? 1000 : u === 'cm' ? 10 : 1), L = mm / (d.scale || 1) / 25.4 * 72;
  const A = sysNode(sy, d.ln[0][1]), B = sysNode(sy, d.ln[1][1]); if (!A || !B) return false;
  if (!(L > 2)) { toast('Das Maß ist zu klein.'); return true; }
  const [ux, uy, cur] = dimDir(d), pr = n => (n.x - A.x) * ux + (n.y - A.y) * uy, pB = pr(B), dl = L - cur;
  if (pB <= 0.5) return false;
  const before = snap(p);
  const ns = { ...sy, nodes: sy.nodes.map(n => pr(n) >= pB - 0.5 ? { ...n, x: +(n.x + ux * dl).toFixed(2), y: +(n.y + uy * dl).toFixed(2) } : n) };
  p.items = p.items.map(i => i === sy ? ns : i.id === d.id ? (({ text, ...r }) => r)(i) : i);
  refreshPage(p); commit(p, before); renderSel();
  return true;
}
// ---- Bearbeiten über das Knoten-Menü ----
function sysEdit(p, id, fn) {
  const old = p.items.find(i => i.id === id); if (!old) return;
  const before = snap(p), ns = structuredClone(old); if (fn(ns) === false) return;
  p.items = p.items.map(i => i === old ? ns : i); refreshPage(p); commit(p, before); renderSel();
}
const sysNewK = sy => Math.max(0, ...sy.nodes.map(n => n.k)) + 1;
// Balken j an den Stellen ts (0…1, aufsteigend) teilen; neue Knoten ohne Lager
function sysSplitBar(p, id, j, ts) {
  const ks = [];
  sysEdit(p, id, s => {
    const [a, b] = s.bars[j] || [], A = sysNode(s, a), B = sysNode(s, b); if (!A || !B) return false;
    let prev = a; const nb = [];
    for (const t of ts) {
      const nk = sysNewK(s); ks.push(nk);
      s.nodes.push({ k: nk, x: A.x + (B.x - A.x) * t, y: A.y + (B.y - A.y) * t, sup: null });   // ungerundet: Knoten liegt genau auf dem Stab
      nb.push([prev, nk]); prev = nk;
    }
    nb.push([prev, b]); if (s.bars[j][2]) nb[0][2] = s.bars[j][2];
    const st = s.bars[j][3], bp = s.bars[j][4];
    if (st || bp) nb.forEach((x, i) => { x[2] ??= null; x[3] = st ?? null; if (bp) { x[4] = { ...bp }; if (i > 0) delete x[4].gA; if (i < nb.length - 1) delete x[4].gE; } barTrim(x); });
    s.bars.splice(j, 1, ...nb);
  });
  return ks;
}
// Balken [k1, k2, Beschriftung, Strichart, {col, EI, EA, Ts, dT, h, aT}]: leere Felder hinten abschneiden
function barTrim(bb) {
  if (bb[4] && !Object.keys(bb[4]).length) bb[4] = null;
  while (bb.length > 2 && (bb[bb.length - 1] == null || bb[bb.length - 1] === '')) bb.length--;
  for (let i = 2; i < bb.length; i++) bb[i] ??= null;
  return bb;
}
const BAR_COLS = ['', '#d0312d', '#1f4fd1', '#1e8e4f', '#ef8a00', '#8a3fc2', '#7a7f87'];
const numIn = v => { const t = String(v ?? '').trim().replace(/−/g, '-').replace(',', '.').replace(/\s*[·x*]\s*10\^?\s*(-?\d+)/, 'e$1'); if (!t) return null; const n = +t; return Number.isFinite(n) ? n : NaN; };
// Balken, der bei (x, y) liegt: Index und Lage t (0…1)
function sysBarAt(sy, x, y, r) {
  let best = null;
  sy.bars.forEach(([a, b], j) => {
    const A = sysNode(sy, a), B = sysNode(sy, b); if (!A || !B) return;
    const dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy || 1, t = clamp(((x - A.x) * dx + (y - A.y) * dy) / L2, 0, 1);
    const d = Math.hypot(A.x + dx * t - x, A.y + dy * t - y);
    if (d < r && (!best || d < best.d)) best = { j, t, d };
  });
  return best;
}
// Balken-Menü: Knoten an der getippten Stelle einfügen oder den Balken gleichmäßig teilen
function openSysBar(p, j, t, cx, cy) {
  const sy = S.sel && S.sel.p === p ? p.items.find(i => S.sel.ids.has(i.id) && i.t === 'sys') : null; if (!sy) return;
  const [a, b] = sy.bars[j] || [], A = sysNode(sy, a), B = sysNode(sy, b); if (!A || !B) return;
  t = clamp(t, 0.03, 0.97);
  sysCtx = { p, id: sy.id, bar: j, t };
  const pop = $('#sysPop'), R = sy.res ? sysRun(p, sy) : null, bv = R && !R.err ? sysBarVals(R, j) : null, nmA = sysNames(sy).get(a) || 'Anfang';
  if (bv) Object.assign(sysCtx, { bv, R });
  pop.innerHTML = (bv ? `<div class="style-title">Schnittgrößen an der Stelle x</div><div class="sys-sz">x = <input id="sysQX" inputmode="decimal" value="${fmtM(t * bv.L)}"> m ab ${escHtml(nmA)} (L = ${fmtM(bv.L)} m)</div><div id="sysQV" class="sys-qv">${sysQHtml(bv, t * bv.L, R)}</div>` : '')
    + `<div class="sys-sz">Einflusslinie <button data-il="M" title="Einflusslinie für das Moment an dieser Stelle">M hier</button><button data-il="V" title="Einflusslinie für die Querkraft an dieser Stelle">V hier</button><button data-il="N" title="Einflusslinie für die Normalkraft an dieser Stelle">N hier</button></div>`
    + `<div class="style-title">Balken</div><div class="sys-acts"><button data-ins="1">Knoten hier einfügen</button><span class="sys-insx">bei x = <input id="sysInsX" inputmode="decimal" placeholder="m"> m ab ${escHtml(nmA)} <small>(L = ${fmtM(sysBarLenM(p, sy, j))} m)</small> <button data-insx="1">einfügen</button></span><button data-bflip="1" title="Die gestrichelte Faser (Bezugsseite für M und ΔT) auf die andere Seite legen">Faser wechseln</button></div>`
    + `<div class="sys-div">Gleichmäßig teilen in ${[2, 3, 4, 5, 6, 8, 10].map(n => `<button data-div="${n}" title="${n} gleich lange Abschnitte">${n}</button>`).join('')} Felder</div>`
    + `<div class="sys-divn">oder in <input id="sysDivN" type="number" min="2" max="100" placeholder="n" value="${prefs.sysDivN || ''}"> Felder <button data-divn="1">Teilen</button></div>`
    + `<div class="sys-sz">Beschriftung <input id="sysBarLbl" class="wide" value="${escHtml(sy.bars[j][2] || '')}" placeholder="z. B. EI = konst."><span class="gap"></span>`
    + ['EI = konst.', 'EA → ∞', 'EI → ∞', 'ΔT = '].map(v => `<button data-bl="${v}">${v.trim()}</button>`).join('') + '</div>'
    + '<div class="sys-sz">Strich ' + [['', 'normal'], ['thin', 'dünn'], ['thick', 'dick'], ['dash', '- - -']].map(([v, l]) => `<button data-bst="${v}" class="${(sy.bars[j][3] || '') === v ? 'active' : ''}">${l}</button>`).join('') + '</div>'
    + (nm => `<div class="sys-sz">Stabendgelenk <button data-bh="gA" class="${(sy.bars[j][4] || {}).gA ? 'active' : ''}" title="Biegemoment am Stabanfang gelöst (nur dieser Stab)">○ bei ${escHtml(nm.get(a) || 'Anfang')}</button><button data-bh="gE" class="${(sy.bars[j][4] || {}).gE ? 'active' : ''}" title="Biegemoment am Stabende gelöst (nur dieser Stab)">○ bei ${escHtml(nm.get(b) || 'Ende')}</button></div>`)(sysNames(sy))
    + '<div class="sys-sz">Farbe ' + BAR_COLS.map(c => `<button class="sw ${((sy.bars[j][4] || {}).col || '') === c ? 'active' : ''}" data-bcol="${c}" style="background:${c || sy.color}" title="${c ? c : 'wie das System'}"></button>`).join('') + '</div>'
    + (bp => '<div class="style-title">Rechenwerte</div><div class="sys-calc">'
      + [['EI', 'EI', 'kNm²', 'Biegesteifigkeit (leer: 1 bzw. aus der Beschriftung, z. B. „2EI“)'], ['EA', 'EA', 'kN', 'Dehnsteifigkeit (leer: dehnstarr)'],
         ['Ts', 'T<sub>s</sub>', 'K', 'gleichmäßige Erwärmung der Stabachse (Abkühlung negativ)'], ['dT', 'ΔT', 'K', 'Temperaturunterschied T unten − T oben (unten = rechts von der Zeichenrichtung des Stabs, bei waagrechten Stäben unten)'],
         ['h', 'h', 'm', 'Querschnittshöhe (für ΔT)'], ['aT', 'α<sub>T</sub>', '1/K', 'Wärmedehnzahl (leer: 1,2·10^-5)']]
        .map(([f, l, u, t]) => `<span title="${t}">${l}</span><input data-bp="${f}" inputmode="decimal" title="${t}" value="${bp[f] ?? ''}" placeholder="${f === 'aT' ? '1,2e-5' : f === 'EA' ? '∞' : ''}"><span>${u}</span>`).join('') + '</div>')(sy.bars[j][4] || {});
  sysCtx.cx = cx; sysCtx.cy = cy;
  let an = document.getElementById('sysAnchor');
  if (!an) { an = document.createElement('div'); an.id = 'sysAnchor'; an.style.cssText = 'position:fixed;width:1px;height:1px;pointer-events:none'; document.body.appendChild(an); }
  an.style.left = cx + 'px'; an.style.top = cy + 'px';
  showPop(pop, an);
}
// Stablänge in m (Maßstab der Bemaßung)
function sysBarLenM(p, sy, j) {
  const A = sysNode(sy, sy.bars[j][0]), B = sysNode(sy, sy.bars[j][1]);
  return Math.hypot(B.x - A.x, B.y - A.y) / 72 * 25.4 * sysScale(p, sy) / 1000;
}
function sysInsertNode(p, j, el) {
  const r = el.getBoundingClientRect();
  openSysBar(p, j, 0.5, r.left + r.width / 2, r.top + r.height / 2);
}
let sysCtx = null;
function openLoadForm(p, it, anchor) {
  sysCtx = { p, id: it.id, load: true };
  const pop = $('#sysPop');
  pop.innerHTML = '<div class="style-title">Streckenlast</div><div class="load-forms">'
    + [['q', 'Gleichlast ▭'], ['dr', 'Dreieck ◢'], ['dl', 'Dreieck ◣'], ['tr', 'Trapez ⊿'], ['tl', 'Trapez ◺'], ['flip', 'Spiegeln ⇄'], ['side', 'Andere Seite ⇅']]
      .map(([k, l]) => `<button data-lf="${k}">${l}</button>`).join('') + '</div>'
    + `<div class="sys-sz">Beschriftung <input id="sysLbl" class="wide" value="${escHtml(it.lbl || '')}" placeholder="z. B. q_d = 5 kN/m"></div>`;
  showPop(pop, anchor);
}
// Einzellast/Moment: Richtung, Länge, Drehsinn, Beschriftung
function openForceForm(p, it, anchor) {
  if (!anchor) return;
  sysCtx = { p, id: it.id, force: true };
  const pop = $('#sysPop'), a = it.ang ?? 90;
  pop.innerHTML = it.kind === 'F'
    ? '<div class="style-title">Einzellast</div><div class="sys-dirs">' + [[90, '↓'], [270, '↑'], [0, '→'], [180, '←'], [45, '↘'], [135, '↙'], [315, '↗'], [225, '↖']].map(([d, l]) => `<button data-fd="${d}" class="${Math.abs(a - d) < 0.01 ? 'active' : ''}">${l}</button>`).join('') + '</div>'
      + `<div class="sys-sz">Winkel <input id="sysAng" type="number" step="5" value="${+a.toFixed(1)}" title="Richtung in Grad: 0 = nach rechts, 90 = nach unten, 45 = schräg nach rechts unten"> °<span class="gap"></span>Länge <button data-fl="0.8">−</button><button data-fl="1.25">+</button></div>`
    : `<div class="style-title">Moment</div><div class="sys-sz"><button data-fm="Mr" class="${it.kind === 'Mr' ? 'active' : ''}">↻ rechtsdrehend</button><button data-fm="Ml" class="${it.kind === 'Ml' ? 'active' : ''}">↺ linksdrehend</button></div>`;
  pop.innerHTML += `<div class="sys-sz">Beschriftung <input id="sysLbl" class="wide" value="${escHtml(it.lbl || '')}" placeholder="${it.kind === 'F' ? 'z. B. F = 10 kN' : 'z. B. M = 20 kNm'}"></div>`;
  showPop(pop, anchor);
}
$('#sysGridSel').addEventListener('change', e => { prefs.sysGrid = +e.target.value || 0.25; savePrefs(); });
$('#sysGridBtn').addEventListener('click', () => {
  prefs.sysGridOn = !prefs.sysGridOn; if (!(prefs.sysGrid > 0)) prefs.sysGrid = 0.25; savePrefs();
  $('#sysGridBtn').classList.toggle('active', prefs.sysGridOn); $('#sysGridSel').hidden = !prefs.sysGridOn; $('#sysGridSel').value = String(prefs.sysGrid);
  toast(prefs.sysGridOn ? `Rastpunkte alle ${String(prefs.sysGrid).replace('.', ',')} m – Abstand daneben wählen.` : 'Rastpunkte aus – Stäbe rasten bei 0°, 45° und 90° und an Knoten ein.', 3000);
});
/* Statik-Seitenleiste: erscheint, solange genau ein System markiert ist */
/* Statik-Leiste rechts: erscheint, solange ein System (oder eine Last daran) markiert ist.
   Knoten- und Stab-Menü (#sysPop) sitzen in der Leiste statt als kleines Popup. */
function sideSys() {
  const sel = S.note && S.sel, one = sel && sel.ids.size === 1 ? sel.p.items.find(i => sel.ids.has(i.id)) : null; if (!one) return null;
  if (one.t === 'sys') return { sy: one, one };
  if ((one.t === 'force' || one.t === 'load')) return { sy: one.ln ? sel.p.items.find(i => i.t === 'sys' && one.ln.some(l => l && l[0] === i.sk)) || null : null, one };
  return null;
}
function syncSysSide() {
  const el = $('#sysSide'), ss = sideSys();
  el.hidden = !ss; if (!ss) { $('#sysPop').hidden = true; return; }
  el.style.top = Math.round(Math.max(0, ...['#toolbar', '#toolbar2'].map(q => document.querySelector(q)?.getBoundingClientRect().bottom || 0)) + 6) + 'px';
  const { sy, one } = ss;
  if (!sy) { $('#ssTop').innerHTML = '<div class="ss-head"><b>Last</b><span class="ss-n">nicht mit einem System verbunden</span><button data-ss="close" title="Schließen">✕</button></div>'; $('#ssFoot').innerHTML = ''; return; }
  const n = sysDeterminacy(sy), T = (f, l, t) => `<button data-ss="${f}" class="${sy[f] ? 'active' : ''}" title="${t}">${l}</button>`, p = S.sel.p;
  const lfs = sysLFs(p, sy), cf = new Map(sy.comb || []);
  const comb = ssComb === sy.id ? '<div class="ss-comb"><b>Lastfälle überlagern</b>' + (lfs.length < 2 && !sy.comb ? '<div class="ss-note">Dafür braucht es mindestens zwei gleiche Systeme mit verschiedenen Lasten: erst „Kopie daneben“, dann in der Kopie andere Lasten setzen.</div>'
      : '<div class="ss-note">Faktor je Lastfall (leer oder 0 = nicht dabei). Gerechnet wird mit Lasten, Temperatur und Senkungen der Lastfälle.</div>'
        + lfs.map((s, i) => `<div class="ss-cf"><span>LF ${i + 1}${s === sy ? ' (dieses)' : ''}</span><input data-cf="${s.sk}" inputmode="decimal" value="${String(sy.comb ? cf.get(s.sk) ?? '' : 1).replace('.', ',')}"></div>`).join('')
        + `<button data-ss="combgo" class="primary">${sy.comb ? 'Übernehmen und rechnen' : 'Kombination erstellen'}</button>`) + '</div>' : '';
  const ico = { F: '<path d="M12 3v15"/><path d="M7 13l5 6 5-6"/>', Fh: '<path d="M3 12h15"/><path d="M13 7l6 5-6 5"/>', FhL: '<path d="M21 12H6"/><path d="M11 7l-6 5 6 5"/>', Mr: '<path d="M5 15A7 7 0 1 1 19 15"/><path d="M15.5 13.5L19 15l1.4-3.6"/><circle cx="12" cy="14" r="1.2"/>', Ml: '<path d="M19 15A7 7 0 1 0 5 15"/><path d="M8.5 13.5L5 15l-1.4-3.6"/><circle cx="12" cy="14" r="1.2"/>', q: '<path d="M3 5h18"/><path d="M6 5v12M12 5v12M18 5v12M4 14l2 3 2-3M10 14l2 3 2-3M16 14l2 3 2-3"/>' };
  $('#ssTop').innerHTML = `<div class="ss-head"><b>Statik</b><span class="ss-n">${n < 0 ? `verschieblich (n = ${n})` : n === 0 ? 'statisch bestimmt' : `${n}-fach statisch unbestimmt`}</span><button data-ss="close" title="Leiste schließen (Auswahl aufheben)">✕</button></div>`
    + (one !== sy ? '<button data-ss="selsys" title="Das ganze System markieren">← zum System</button>' : '')
    + (sy.comb ? `<div class="ss-note"><b>Kombination:</b> ${escHtml(sy.combT || '')}<br>Eigene Lasten dieses Systems zählen nicht – Faktoren unter „Lastfälle überlagern“ ändern.</div>`
      : '<div class="ss-sec">Last einfügen</div>'
      + `<div class="ss-val"><input id="ssVal" inputmode="decimal" placeholder="Wert, z. B. 10" value="${escHtml(prefs.ssVal || '')}" title="Wert für die nächste Last – leer: danach eingeben"><span>kN · kNm · kN/m</span></div><div class="ss-g3">`
      + [['F', 'F ↓', 'Einzelkraft lotrecht'], ['Fh', 'F →', 'Einzelkraft waagrecht'], ['FhL', 'F ←', 'Einzelkraft waagrecht'], ['Mr', 'M ↻', 'Moment rechtsdrehend'], ['Ml', 'M ↺', 'Moment linksdrehend'], ['q', 'q', 'Streckenlast']]
      .map(([id, l, t]) => `<button data-sl="${id}" title="${t}: danach auf Knoten oder Stab tippen"><svg viewBox="0 0 24 24">${ico[id]}</svg><span>${l}</span></button>`).join('') + '</div>')
    + '<div class="ss-sec">Anzeige</div><div class="ss-g2">'
    + T('names', 'Knotennamen', 'Knoten mit A, B, C … beschriften') + T('nums', 'Stabnummern', 'Stäbe nummerieren')
    + T('reac', 'Lagerkräfte', 'Auflagerkräfte als Pfeile (A_V, A_H, M_A)') + T('xz', 'x/z-Achsen', 'Koordinatensystem: x nach rechts, z nach unten')
    + T('fas', 'Gestr. Faser', 'Bezugsfaser je Stab: M positiv bei Zug auf dieser Seite') + '<button data-ss="chain" title="Kettenmaß unter und neben dem System, an die Knoten gebunden">Bemaßen</button></div>'
    + '<div class="ss-sec">Bearbeiten</div><div class="ss-g2"><button data-ss="bar" title="Weitere Stäbe zeichnen (Stab-Werkzeug)">Stab zeichnen</button><button data-ss="dup" title="System mit Lasten kopieren (z. B. für einen zweiten Lastfall)">Kopie daneben</button></div>'
    + '<div class="ss-sec">Ergebnisse</div><div class="ss-g5">'
    + [['R', 'Lager', 'Auflagerkräfte als Liste'], ['M', 'M', 'Momentenlinie'], ['V', 'V', 'Querkraftlinie'], ['N', 'N', 'Normalkraftlinie'], ['w', 'w', 'Biegelinie']]
      .map(([k, l, t]) => `<button data-ssv="${k}" class="${(sy.show || {})[k] !== false ? 'active' : ''}" title="${t} anzeigen – an/aus">${l}</button>`).join('') + '</div>'
    + (sy.res || sy.resR ? '<div class="ss-g2"><button data-ss="resstack" title="Verläufe wieder direkt unter das System und die Auflagerkräfte daneben legen">Ergebnisse zurück ans System</button></div>' : '')
    + ((sy.pins || []).length ? `<div class="ss-g2"><button data-ss="pinclr" title="Die per Antippen hingeschriebenen Werte wieder entfernen">Hingeschriebene Werte löschen (${sy.pins.length})</button></div>` : '')
    + '<div class="ss-g2">'
    + `<button data-ss="wk-" title="Biegelinie flacher zeichnen">Biegelinie −</button><button data-ss="wk+" title="Biegelinie stärker überhöhen">Biegelinie +</button>`
    + '<button data-ss="proto" title="Rechenweg Schritt für Schritt: Steifigkeiten, Volleinspannkräfte, Gleichungssystem, Verschiebungen, Schnittgrößen, Kontrolle">Rechenweg</button>'
    + `<button data-ss="comb" class="${ssComb === sy.id ? 'active' : ''}" title="Lastfälle mit Faktoren überlagern, z. B. 1,35·LF 1 + 1,5·LF 2">Lastfälle überlagern</button></div>` + comb
    + '<div class="ss-note">Werte an jeder Stelle und Einflusslinien: Stab oder Lager im System antippen.</div>';
  $('#ssFoot').innerHTML = '<button data-ss="calc" class="primary" title="Auflagerkräfte, M-, V-, N-Linie und Biegelinie nach dem Weggrößenverfahren">Berechnen</button>'
    + (sy.res || sy.resR ? '<button data-ss="hide" title="Ergebnisse ausblenden – Lage und Auswahl bleiben gemerkt">Ergebnisse aus</button>' : sy.resHide ? '<button data-ss="calc" title="Ergebnisse wieder einblenden (neu gerechnet, am gemerkten Platz)">Ergebnisse an</button>' : '')
    + (sy.il ? '<button data-ss="clear" title="Einflusslinie dieses Systems entfernen">Einflusslinie weg</button>' : '');
}
$('#sysSide').addEventListener('pointerdown', e => e.stopPropagation());
$('#sysSide').addEventListener('change', e => { if (e.target.id === 'ssVal') { prefs.ssVal = e.target.value.trim(); savePrefs(); } });
let ssComb = null;                                                 // System, bei dem „Lastfälle überlagern“ aufgeklappt ist
$('#sysSide').addEventListener('click', e => {
  const sv = e.target.closest('[data-ssv]');
  if (sv && S.sel) {
    const p = S.sel.p, sy = sideSys()?.sy; if (!sy) return;
    const k = sv.dataset.ssv;
    sysEdit(p, sy.id, s => { const o = { ...(s.show || {}) }; if (o[k] === false) delete o[k]; else o[k] = false; if (Object.keys(o).length) s.show = o; else delete s.show; });
    const ns = p.items.find(i => i.id === sy.id); if (ns && (ns.res || ns.resR || ns.resHide)) sysCalc(p, ns); else syncSysSide();
    return;
  }
  const sl = e.target.closest('[data-sl]');
  if (sl) { prefs.stamp = 's:' + sl.dataset.sl; savePrefs(); sysLoadPick = true; setTool('stamp'); toast('Auf Knoten oder Stab tippen – danach den Wert eingeben (z. B. F = 10 kN).', 3500); return; }
  const b = e.target.closest('[data-ss]'), sel = S.sel; if (!b || !sel) return;
  const f = b.dataset.ss; if (f === 'close') { hidePops(); setSel(null); return; }
  if (f === 'back') { hidePops(); $('#sysSide .ss-scroll').scrollTop = 0; return; }
  const p = sel.p, sy = sideSys()?.sy; if (!sy) return;
  if (f === 'wk-' || f === 'wk+') {
    sysEdit(p, sy.id, s => { s.wk = clamp((s.wk || 1) * (f === 'wk+' ? 2 : 0.5), 1 / 16, 64); if (s.wk === 1) delete s.wk; });
    const ns = p.items.find(i => i.id === sy.id); if (ns && ns.res) sysCalc(p, ns); else toast('Gilt beim nächsten „Berechnen“.');
    return;
  }
  if (f === 'proto') { sysProto(p, sy); return; }
  if (f === 'comb') { ssComb = ssComb === sy.id ? null : sy.id; syncSysSide(); return; }
  if (f === 'combgo') { sysCombGo(p, sy); return; }
  if (f === 'selsys') { setSel({ p, ids: new Set([sy.id]) }); return; }
  if (f === 'bar') { setSel(null); if (!prefs.bar || prefs.tool !== 'pen') $('#btnBar').click(); return; }
  if (f === 'dup') {
    // System samt verknüpften Maßen/Lasten rechts daneben kopieren (neue Kennung, Verknüpfungen umgehängt)
    const its = p.items.filter(i => i === sy || (i.ln && i.ln.some(l => l && l[0] === sy.sk))), bx = unionBox([...its, ...p.items.filter(i => isResOf(i, sy) || (i.fg && i.fg === sy.il))].map(bbox)), [dx, dy] = sysPlaceNext(p, sy, bx);
    const before = snap(p), sk = uid(), cp = its.map(i => { const c = { ...xform(i, (x, y) => [x + dx, y + dy], 1), id: uid() }; if (i === sy) { c.sk = sk; delete c.res; delete c.resR; delete c.resAt; delete c.resOff; delete c.resHide; } if (c.ln) c.ln = c.ln.map(l => l && l[0] === sy.sk ? [sk, ...l.slice(1)] : l); return c; });
    p.items.push(...cp); refreshPage(p); commit(p, before); setSel({ p, ids: new Set([cp[0].id]) }); toast(`Kopie ${dy ? 'darunter' : 'rechts daneben'} – z. B. für einen zweiten Lastfall.`, 2500);
    return;
  }
  if (f === 'chain') {
    if (sy.nodes.length < 2) return;
    const before = snap(p), ds = sysChainDims(p, sy); if (!ds.length) return;
    p.items.push(...ds); refreshPage(p); commit(p, before); renderSel(); toast(`${ds.length} Maße eingefügt – sie wandern mit den Knoten.`, 2500);
  } else if (f === 'calc') sysCalc(p, sy);
  else if (f === 'hide') {
    const before = snap(p), offs = sysResOffsets(p, sy), gs = resGroups(sy);
    p.items = p.items.filter(i => !(i.fg && gs.includes(i.fg))).map(i => i === sy ? { ...(({ res, resR, ...r }) => r)(i), resOff: offs, resHide: true } : i);
    refreshPage(p); commit(p, before); renderSel();
  } else if (f === 'pinclr') {
    sysEdit(p, sy.id, s => { delete s.pins; });
    const ns = p.items.find(i => i.id === sy.id); if (ns && (ns.res || ns.resR)) sysCalc(p, ns);
  } else if (f === 'resstack') {
    sysEdit(p, sy.id, s => { delete s.resOff; delete s.resAt; });
    const ns = p.items.find(i => i.id === sy.id); if (ns) sysCalc(p, ns);
  } else if (f === 'clear') {
    const before = snap(p);
    p.items = p.items.filter(i => !(sy.il && i.fg === sy.il)).map(i => i === sy ? (({ il, ilq, ...r }) => r)(i) : i); refreshPage(p); commit(p, before); renderSel();
  } else sysEdit(p, sy.id, s => { if (s[f]) delete s[f]; else s[f] = true; });
});
const SYS_SUPS = [['', 'frei'], ['fest', 'Festlager'], ['los', 'Loslager'], ['einsp', 'Einspannung'], ['gelenk', 'Gelenk'], ['feder', 'Wegfeder'], ['dfeder', 'Drehfeder'], ['fuehr', 'Führung', 'Parallelführung (verschiebliche Einspannung)']];
function openSysNode(p, k) {
  const sy = S.sel && S.sel.p === p && S.sel.ids.size === 1 ? p.items.find(i => S.sel.ids.has(i.id) && i.t === 'sys') : null;
  const n = sy && sysNode(sy, k), anchor = document.querySelector(`.selbox .snd[data-i="${k}"]`);
  if (!n || !anchor) return;
  sysCtx = { p, id: sy.id, k };
  const end = sysNbs(sy, k).length === 1, pop = $('#sysPop');
  pop.innerHTML = `<div class="style-title">Knoten</div><div class="sys-sups"></div>`
    + (n.sup ? `<div class="sys-sz">Lagergröße <button data-act="ssm" title="kleiner">−</button><b>${Math.round((n.ss || 1) * 100)} %</b><button data-act="ssp" title="größer">+</button>`
      + (n.sup !== 'gelenk' ? `<span class="gap"></span>Drehen <button data-act="rotl" title="90° gegen den Uhrzeigersinn">↺</button><button data-act="rotr" title="90° im Uhrzeigersinn">↻</button><input id="sysRot" type="number" step="5" value="${+(n.rot || 0).toFixed(1)}" title="Winkel in Grad (im Uhrzeigersinn)"> °` : '') + '</div>' : '')
    + `<div class="sys-sz">Name <input id="sysName" class="wide" value="${escHtml(n.name ?? sysNames(sy).get(k))}" placeholder="kein Name" title="Knotenname (leer = keiner); sichtbar über System ▾ → Knotennamen">`
      + (n.sup && n.sup !== 'gelenk' ? `<button data-act="settle" class="${n.settle ? 'active' : ''}" title="Lagersenkung δ einzeichnen">δ Senkung</button>` : '')
      + (SUP_FIX[n.sup]?.[2] ? `<button data-act="srot" class="${n.srot ? 'active' : ''}" title="Eingeprägte Lagerverdrehung φ (Einspannverdrehung)">φ Verdrehung</button>` : '') + '</div>'
    + (n.srot && SUP_FIX[n.sup]?.[2] ? `<div class="sys-sz">Verdrehung φ <input id="sysSP" inputmode="decimal" value="${n.sp ?? ''}" placeholder="rad"> rad (im Uhrzeigersinn +, z. B. 0,002)</div>` : '')
    + (SUP_FIX[n.sup] ? '<div class="sys-sz">Einflusslinie ' + [['V', 1], ['H', 0], ['M', 2]].filter(([, d]) => SUP_FIX[n.sup][d] || (n.sup === 'feder' && d === 1) || (n.sup === 'dfeder' && d === 2))
        .map(([c]) => `<button data-il="${c}" title="Einflusslinie für ${c === 'M' ? 'M_' + escHtml(sysNames(sy).get(k)) : escHtml(sysNames(sy).get(k)) + '_' + c} (F = 1 wandert über die Balken)">${c === 'M' ? 'M' : escHtml(sysNames(sy).get(k)) + '<sub>' + c + '</sub>'}</button>`).join('') + '</div>' : '')
    + (n.settle && n.sup && n.sup !== 'gelenk' ? `<div class="sys-sz">Senkung δ <input id="sysSV" inputmode="decimal" value="${n.sv ?? ''}" placeholder="mm"> mm (in Pfeilrichtung)</div>` : '')
    + (n.sup === 'feder' || n.sup === 'dfeder' ? `<div class="sys-sz">Federsteifigkeit c <input id="sysC" class="wide" inputmode="decimal" value="${n.c ?? ''}" placeholder="${n.sup === 'feder' ? 'kN/m' : 'kNm/rad'}"> ${n.sup === 'feder' ? 'kN/m' : 'kNm/rad'}</div>` : '')
    + `<div class="style-title">Last an diesem ${n.sup && n.sup !== 'gelenk' ? 'Lager' : 'Knoten'}</div><div class="sys-sz sys-nf">Wert <input id="sysFV" inputmode="decimal" value="${escHtml(prefs.nfVal ?? '10')}" title="Betrag in kN bzw. kNm"> kN / kNm `
      + [['d', '↓', 'Kraft nach unten'], ['u', '↑', 'Kraft nach oben'], ['r', '→', 'Kraft nach rechts'], ['l', '←', 'Kraft nach links'], ['cw', '↻', 'Moment im Uhrzeigersinn'], ['ccw', '↺', 'Moment gegen den Uhrzeigersinn']]
        .map(([f, l, t]) => `<button data-nf="${f}" title="${t} genau an diesem Knoten">${l}</button>`).join('') + '</div>'
    + `<div class="style-title">Knotenfedern (zusätzlich zum Lager)</div><div class="sys-calc">`
      + [['cx', 'c<sub>x</sub>', 'kN/m', 'Wegfeder waagrecht'], ['cz', 'c<sub>z</sub>', 'kN/m', 'Wegfeder lotrecht'], ['cp', 'c<sub>φ</sub>', 'kNm/rad', 'Drehfeder']]
        .map(([f, l, u, t]) => `<span title="${t}">${l}</span><input data-nc="${f}" inputmode="decimal" title="${t}" value="${n[f] ?? ''}"><span>${u}</span>`).join('') + '</div>'
    + `<div class="sys-acts"><button data-act="coord" title="Position genau in m eingeben">Position …</button>`
    + (n.sup !== 'gelenk' && (!end || n.sup) ? [['hinge', '○ Momentengelenk', 'M = 0'], ['nj', '═ Normalkraftgelenk', 'N = 0'], ['qj', '‖ Querkraftgelenk', 'V = 0']]
        .map(([a, l, t]) => `<button data-act="${a}" class="${n[a] ? 'active' : ''}" title="${t} – im Balken an diesem Knoten${end ? ' (direkt vor dem Lager)' : ''}, mit dem Lager kombinierbar">${l}${n[a] ? ' ✓' : ''}</button>`).join('') : '')
    + (end ? '<button data-act="krag" title="Freies Balkenende in Verlängerung anfügen">+ Kragarm</button><button data-act="feld" title="Weiteres Feld mit Loslager anfügen">+ Feld</button>' : '')
    + (sy.nodes.length > 2 ? '<button data-act="del" class="danger">Knoten löschen</button>' : '') + '</div>';
  const box = pop.querySelector('.sys-sups');
  for (const [id, label, tip] of SYS_SUPS) {
    const b = document.createElement('button'); b.dataset.sup = id; b.title = tip || label; b.classList.toggle('active', (n.sup || '') === id);
    if (id) b.appendChild(statikThumb(statikItems(id === 'einsp' ? 'einspL' : id, 20, '#1b1f24'), 40, 30));
    else { const c = document.createElement('span'); c.style.cssText = 'height:30px;display:grid;place-items:center;font-size:1.1rem'; c.textContent = '○'; b.appendChild(c); }
    const l = document.createElement('span'); l.textContent = label; b.appendChild(l);
    box.appendChild(b);
  }
  showPop(pop, anchor);
}
$('#sysPop').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !sysCtx || b.dataset.ss) return;
  if (b.dataset.il) { const c = sysCtx; sysCtx = null; hidePops(); sysIL(c.p, c.id, c.k != null ? { k: c.k, c: b.dataset.il } : { bar: c.bar, t: c.t, c: b.dataset.il }); return; }
  if (b.dataset.divn) {
    const v = Math.round(+$('#sysDivN').value);
    if (!(v >= 2 && v <= 100)) { toast('Bitte eine Anzahl von 2 bis 100 eingeben.'); return; }
    prefs.sysDivN = v; savePrefs();
  }
  if (document.activeElement?.id === 'sysDivN') document.activeElement.blur();
  if (b.dataset.insx) {
    const c = sysCtx, sy = c.p.items.find(i => i.id === c.id), x = numIn($('#sysInsX').value), L = sy ? sysBarLenM(c.p, sy, c.bar) : 0;
    if (!(x > 0) || !(x < L)) { toast(`Bitte einen Abstand zwischen 0 und ${fmtM(L)} m eingeben.`); return; }
    sysCtx = null; hidePops();
    const ks = sysSplitBar(c.p, c.id, c.bar, [x / L]);
    if (ks.length === 1) requestAnimationFrame(() => openSysNode(c.p, ks[0]));
    return;
  }
  if (b.dataset.nf) {
    const c = sysCtx, sy = c.p.items.find(i => i.id === c.id), n = sy && sysNode(sy, c.k), v = numIn($('#sysFV').value);
    if (!n) return;
    if (!(v > 0)) { toast('Bitte einen Betrag größer 0 eingeben (die Richtung wählst du mit den Pfeilen).'); return; }
    prefs.nfVal = $('#sysFV').value.trim(); savePrefs();
    sysCtx = null; hidePops();
    const f = b.dataset.nf, F = !['cw', 'ccw'].includes(f), vs = String(+v.toFixed(4)).replace('.', ',');
    const it = { t: 'force', id: uid(), kind: F ? 'F' : f === 'cw' ? 'Mr' : 'Ml', x1: n.x, y1: n.y, ...(F ? { ang: { d: 90, u: 270, r: 0, l: 180 }[f], L: +(1.4 * sy.s).toFixed(2) } : {}),
      s: sy.s, color: sy.color, lbl: F ? `F = ${vs} kN` : `M = ${vs} kNm`, ln: [[sy.sk, n.k], null] };
    const before = snap(c.p); c.p.items.push(it); refreshPage(c.p); commit(c.p, before);
    toast(`${F ? 'Kraft' : 'Moment'} ${it.lbl} ${b.textContent} an ${sysNames(sy).get(n.k) || 'Knoten'} gesetzt.`, 2500);
    return;
  }
  const { p, id, k } = sysCtx, bc = sysCtx; sysCtx = null; hidePops();
  if (b.dataset.act === 'coord') return openNodeDlg(p, id, k);
  if (bc.force) {
    sysEdit(p, id, s => {
      if (b.dataset.fd) s.ang = +b.dataset.fd;
      else if (b.dataset.fl) s.L = clamp(+((s.L || 1.4 * s.s) * +b.dataset.fl).toFixed(2), 0.4 * s.s, 8 * s.s);
      else if (b.dataset.fm) s.kind = b.dataset.fm;
      else return false;
    });
    requestAnimationFrame(() => { const it = p.items.find(i => i.id === id); if (it) openForceForm(p, it, document.querySelector('.selbar [data-a="loadform"]')); });
    return;
  }
  if (bc.bar != null && b.dataset.bst != null) {
    const v = b.dataset.bst;
    sysEdit(p, id, s => { const bb = s.bars[bc.bar]; if (!bb) return false; while (bb.length < 4) bb.push(null); bb[3] = v || null; barTrim(bb); });
    return;
  }
  if (bc.bar != null && b.dataset.bflip) {
    const old = p.items.find(i => i.id === id); if (!old || !old.bars[bc.bar]) return;
    const before = snap(p), ns = structuredClone(old), bb = ns.bars[bc.bar], [a, c] = bb; bb[0] = c; bb[1] = a;
    if (bb[4]) { const { gA, gE, ...o } = bb[4]; if (gE) o.gA = true; if (gA) o.gE = true; bb[4] = o; }
    const hit = l => l && l.length === 4 && l[0] === ns.sk && l[1] === a && l[2] === c;
    p.items = p.items.map(i => i === old ? ns : i.ln && i.ln.some(hit) ? { ...i, ln: i.ln.map(l => hit(l) ? [l[0], c, a, +(1 - l[3]).toFixed(5)] : l) } : i);
    refreshPage(p); commit(p, before); renderSel();
    return;
  }
  if (bc.bar != null && b.dataset.bh) {
    const f = b.dataset.bh;
    sysEdit(p, id, s => { const bb = s.bars[bc.bar]; if (!bb) return false; while (bb.length < 5) bb.push(null); const o = { ...(bb[4] || {}) }; if (o[f]) delete o[f]; else o[f] = true; bb[4] = o; barTrim(bb); });
    requestAnimationFrame(() => openSysBar(p, bc.bar, bc.t, bc.cx, bc.cy));
    return;
  }
  if (bc.bar != null && b.dataset.bcol != null) {
    const v = b.dataset.bcol;
    sysEdit(p, id, s => { const bb = s.bars[bc.bar]; if (!bb) return false; while (bb.length < 5) bb.push(null); const o = { ...(bb[4] || {}) }; if (v) o.col = v; else delete o.col; bb[4] = o; barTrim(bb); });
    requestAnimationFrame(() => openSysBar(p, bc.bar, bc.t, bc.cx, bc.cy));
    return;
  }
  if (bc.bar != null && b.dataset.bl) {
    const v = b.dataset.bl;
    sysEdit(p, id, s => { if (!s.bars[bc.bar]) return false; s.bars[bc.bar][2] = v.trim(); });
    if (v.endsWith('= ')) requestAnimationFrame(() => { openSysBar(p, bc.bar, bc.t, bc.cx, bc.cy); const i = $('#sysBarLbl'); i?.focus(); i?.setSelectionRange(i.value.length, i.value.length); });
    return;
  }
  if (b.dataset.act === 'settle' || b.dataset.act === 'srot') { const f = b.dataset.act; sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; if (n[f]) delete n[f]; else n[f] = true; }); requestAnimationFrame(() => openSysNode(p, k)); return; }
  if (['ssm', 'ssp', 'rotl', 'rotr'].includes(b.dataset.act)) {
    const a = b.dataset.act;
    sysEdit(p, id, s => {
      const n = sysNode(s, k); if (!n) return false;
      if (a === 'ssm' || a === 'ssp') { n.ss = clamp(+((n.ss || 1) * (a === 'ssp' ? 1.25 : 0.8)).toFixed(3), 0.3, 4); if (Math.abs(n.ss - 1) < 0.01) delete n.ss; }
      else { n.rot = (((n.rot || 0) + (a === 'rotr' ? 90 : -90)) % 360 + 360) % 360; if (!n.rot) delete n.rot; }
    });
    requestAnimationFrame(() => openSysNode(p, k));                   // Menü bleibt offen: mehrmals tippen
    return;
  }
  if (bc.load) {
    const f = b.dataset.lf; if (!f) return;
    sysEdit(p, id, s => {
      const H = Math.max(s.h1, s.h2) || s.s * 0.7;
      if (f === 'q') s.h1 = s.h2 = H;
      else if (f === 'dr') { s.h1 = 0; s.h2 = H; } else if (f === 'dl') { s.h1 = H; s.h2 = 0; }
      else if (f === 'tr') { s.h1 = +(H * 0.5).toFixed(2); s.h2 = H; } else if (f === 'tl') { s.h1 = H; s.h2 = +(H * 0.5).toFixed(2); }
      else if (f === 'flip') [s.h1, s.h2] = [s.h2, s.h1];
      else if (f === 'side') { [s.x1, s.y1, s.x2, s.y2, s.h1, s.h2] = [s.x2, s.y2, s.x1, s.y1, s.h2, s.h1]; if (s.ln) s.ln = [s.ln[1], s.ln[0]]; }
    });
    return;
  }
  if (bc.bar != null) {
    const n = b.dataset.divn ? prefs.sysDivN : +b.dataset.div;
    const ks = b.dataset.ins ? sysSplitBar(p, id, bc.bar, [bc.t]) : n > 1 ? sysSplitBar(p, id, bc.bar, Array.from({ length: n - 1 }, (_, i) => (i + 1) / n)) : [];
    if (ks.length === 1) requestAnimationFrame(() => openSysNode(p, ks[0]));          // einzelner Knoten: gleich Lager/Gelenk wählen
    return;
  }
  sysEdit(p, id, s => {
    const n = sysNode(s, k); if (!n) return false;
    if (b.dataset.sup != null) { n.sup = b.dataset.sup || null; if (n.sup === 'gelenk') delete n.hinge; return; }
    if (['hinge', 'nj', 'qj'].includes(b.dataset.act)) { const a = b.dataset.act; if (n[a]) delete n[a]; else n[a] = true; return; }
    const act = b.dataset.act, nbs = sysNbs(s, k);
    if (act === 'krag' || act === 'feld') {
      const o = nbs[0]; if (!o) return false;
      const len = Math.hypot(n.x - o.x, n.y - o.y) || s.s * 3, ux = (n.x - o.x) / len, uy = (n.y - o.y) / len;
      const L = act === 'krag' ? Math.max(len * 0.35, s.s * 1.2) : len, nk = sysNewK(s);
      s.nodes.push({ k: nk, x: +(n.x + ux * L).toFixed(2), y: +(n.y + uy * L).toFixed(2), sup: act === 'feld' ? 'los' : null });
      s.bars.push([k, nk]);
    } else if (act === 'del') {
      s.bars = s.bars.filter(bb => !bb.includes(k));
      if (nbs.length === 2 && !s.bars.some(bb => bb.includes(nbs[0].k) && bb.includes(nbs[1].k))) s.bars.push([nbs[0].k, nbs[1].k]);   // Balken läuft durch
      if (!s.bars.length) { toast('Ein System braucht mindestens einen Balken.'); return false; }
      s.nodes = s.nodes.filter(q => q.k !== k && s.bars.some(bb => bb.includes(q.k)));   // verwaiste Knoten mit entfernen
    }
  });
});
$('#sysPop').addEventListener('change', e => {
  const tid = e.target.id; if (!sysCtx) return;
  if (e.target.dataset.bp) {
    const { p, id, bar } = sysCtx, f = e.target.dataset.bp, v = numIn(e.target.value);
    if (Number.isNaN(v)) { toast('Bitte eine Zahl eingeben (z. B. 5000 oder 1,2e-5).'); return; }
    sysEdit(p, id, s => { const bb = s.bars[bar]; if (!bb) return false; while (bb.length < 5) bb.push(null); const o = { ...(bb[4] || {}) }; if (v == null) delete o[f]; else o[f] = v; bb[4] = o; barTrim(bb); });
    return;
  }
  if (e.target.dataset.nc) {
    const { p, id, k } = sysCtx, f = e.target.dataset.nc, v = numIn(e.target.value);
    if (Number.isNaN(v)) { toast('Bitte eine Zahl eingeben.'); return; }
    sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; if (v > 0) n[f] = v; else delete n[f]; });
    return;
  }
  if (tid === 'sysSP') {
    const { p, id, k } = sysCtx, v = numIn(e.target.value);
    if (Number.isNaN(v)) { toast('Bitte eine Zahl in rad eingeben (z. B. 0,002).'); return; }
    sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; if (v) n.sp = v; else delete n.sp; });
    return;
  }
  if (tid === 'sysQX') {
    const c = sysCtx, v = numIn(e.target.value); if (!c.bv || !Number.isFinite(v)) { toast('Bitte eine Stelle x in m eingeben.'); return; }
    const x = clamp(v, 0, c.bv.L); c.t = x / c.bv.L; $('#sysQV').innerHTML = sysQHtml(c.bv, x, c.R);
    return;
  }
  if (tid === 'sysSV') {
    const { p, id, k } = sysCtx, v = numIn(e.target.value);
    if (Number.isNaN(v)) { toast('Bitte eine Zahl in mm eingeben.'); return; }
    sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; if (v) n.sv = v; else delete n.sv; });
    return;
  }
  if (tid === 'sysC') {
    const { p, id, k } = sysCtx, v = plotNum(e.target.value.trim(), NaN);
    sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; if (Number.isFinite(v) && v > 0) n.c = v; else delete n.c; });
    return;
  }
  if (tid === 'sysLbl' || tid === 'sysBarLbl' || tid === 'sysName' || tid === 'sysAng') {
    const { p, id, k, bar } = sysCtx, v = e.target.value.trim();
    sysEdit(p, id, s => {
      if (tid === 'sysLbl') { if (v) s.lbl = v; else delete s.lbl; }
      else if (tid === 'sysBarLbl') { const bb = s.bars[bar]; if (!bb) return false; while (bb.length < 3) bb.push(null); bb[2] = v || null; barTrim(bb); }
      else if (tid === 'sysAng') { const a = plotNum(v, NaN); if (!Number.isFinite(a)) return false; s.ang = +(((a % 360) + 360) % 360).toFixed(2); }
      else { const n = sysNode(s, k); if (!n) return false; const auto = sysNames({ ...s, nodes: s.nodes.map(o => o.k === k ? { ...o, name: undefined } : o) }).get(k); if (v === auto) delete n.name; else n.name = v; }
    });
    return;
  }
  if (tid !== 'sysRot' || sysCtx.k == null) return;
  const v = plotNum(String(e.target.value), NaN); if (!Number.isFinite(v)) return;
  const { p, id, k } = sysCtx;
  sysEdit(p, id, s => { const n = sysNode(s, k); if (!n) return false; n.rot = +(((v % 360) + 360) % 360).toFixed(2); if (!n.rot) delete n.rot; });
  requestAnimationFrame(() => openSysNode(p, k));
});
/* ---------------- Statik: Berechnung nach dem Weggrößenverfahren (ebene Stabwerke, Theorie I. Ordnung) ----------------
   Längen in m (Maßstab der Bemaßung), Lasten in kN aus den Beschriftungen („F = 10 kN“, „q = 5 kN/m“, „M = 20 kNm“).
   Biegesteifigkeit EI = 1 bzw. aus der Stab-Beschriftung („2EI“, „EI = 5000“, „EI → ∞“), dehnstarr (EA sehr groß).
   Koordinaten wie auf dem Papier: x nach rechts, z nach unten, Drehung positiv im Uhrzeigersinn.
   Gelenke werden je Stabende statisch kondensiert; Lager wirken im gedrehten Lager-Koordinatensystem. */
const SUP_FIX = { fest: [1, 1, 0], los: [0, 1, 0], einsp: [1, 1, 1], fuehr: [0, 1, 1], feder: [0, 0, 0], dfeder: [1, 1, 0] };
const SUP_MOM = new Set(['einsp', 'fuehr', 'dfeder']);
function lblVal(t) {
  const s = String(t || '').replace(/−/g, '-'), m = s.match(/=\s*(-?\d+(?:[.,]\d+)?)/) || s.match(/(-?\d+(?:[.,]\d+)?)/);
  return m ? +m[1].replace(',', '.') : null;
}
// Abzählkriterium: n = a + 3·s − 3·k − r (a Lagerreaktionen, s Stäbe, k Knoten, r gelöste Schnittgrößen)
function sysDeterminacy(sy) {
  const SUPR = { fest: 2, los: 1, einsp: 3, fuehr: 2, feder: 1, dfeder: 3 };
  let a = 0, r = 0;
  for (const n of sy.nodes) {
    const m = sysNbs(sy, n.k).length; a += (SUPR[n.sup] || 0) + (n.cx > 0) + (n.cz > 0) + (n.cp > 0);
    // gelöste Biegemomente: Vollgelenk (alle Stäbe) bzw. einzelne Stabendgelenke
    const h = n.sup === 'gelenk' || n.hinge ? m : sy.bars.filter(b => (b[0] === n.k && b[4]?.gA) || (b[1] === n.k && b[4]?.gE)).length;
    r += SUP_MOM.has(n.sup) ? h : Math.max(0, Math.min(h, m - 1));
    if (n.nj) r++; if (n.qj) r++;
  }
  return a + 3 * sy.bars.length - 3 * sy.nodes.length - r;
}
// Normal-/Querkraftgelenk: an welchem Stab (Nachbarknoten) sitzt es? (wie beim Zeichnen)
function jointBars(sy, n) {
  const nbs = sysNbs(sy, n.k), end = nbs.length === 1, js = [n.nj && 'n', n.qj && 'q'].filter(Boolean);
  const slots = end ? [1, 1, 1] : (n.sup || (n.hinge && n.sup !== 'gelenk')) ? [1, -1] : [0, 1, -1];
  return js.map((j, i) => { const o = (slots[i] ?? 1) < 0 ? (nbs[1] || nbs[0]) : nbs[0]; return o ? [o.k, j] : null; }).filter(Boolean);
}
function gaussSolve(A, b, n) {
  A = A.slice(); b = b.slice();
  let mx = 0; for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(A[i * n + i]));
  for (let c = 0; c < n; c++) {
    let pr = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r * n + c]) > Math.abs(A[pr * n + c])) pr = r;
    if (!(Math.abs(A[pr * n + c]) > 1e-11 * (mx || 1))) return null;
    if (pr !== c) { for (let k = 0; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[pr * n + k]; A[pr * n + k] = t; } const t = b[c]; b[c] = b[pr]; b[pr] = t; }
    const d = A[c * n + c];
    for (let r = c + 1; r < n; r++) { const f = A[r * n + c] / d; if (!f) continue; for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k]; b[r] -= f * b[c]; }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < n; k++) s -= A[r * n + k] * x[k]; x[r] = s / A[r * n + r]; }
  return x;
}
function beamK(EA, EI, L) {
  const a = EA / L, b = 12 * EI / L ** 3, c = 6 * EI / L ** 2, d = 4 * EI / L, e = 2 * EI / L;
  return [a, 0, 0, -a, 0, 0, 0, b, c, 0, -b, c, 0, c, d, 0, -c, e, -a, 0, 0, a, 0, 0, 0, -b, -c, 0, b, -c, 0, c, e, 0, -c, d];
}
// gelöste Freiheitsgrade r herausrechnen: K_kk − K_kr K_rr⁻¹ K_rk, f_k − K_kr K_rr⁻¹ f_r
function condense(K, f, r) {
  if (!r.length) return { K, f };
  const m = r.length, Krr = new Float64Array(m * m); r.forEach((i, a) => r.forEach((j, b) => { Krr[a * m + b] = K[i * 6 + j]; }));
  const X = []; for (let j = 0; j < 6; j++) X.push(gaussSolve(Krr, Float64Array.from(r.map(i => K[i * 6 + j])), m) || new Float64Array(m));
  const xf = gaussSolve(Krr, Float64Array.from(r.map(i => f[i])), m) || new Float64Array(m), Kc = K.slice(), fc = f.slice();
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) { let s = 0; r.forEach((ri, a) => { s += K[i * 6 + ri] * X[j][a]; }); Kc[i * 6 + j] = K[i * 6 + j] - s; }
    let s = 0; r.forEach((ri, a) => { s += K[i * 6 + ri] * xf[a]; }); fc[i] = f[i] - s;
  }
  for (const i of r) { for (let j = 0; j < 6; j++) { Kc[i * 6 + j] = 0; Kc[j * 6 + i] = 0; } fc[i] = 0; }
  return { K: Kc, f: fc };
}
function sysSolve(p, sy, opt = {}) {
  const fm = 1000 / sysScale(p, sy) * 72 / 25.4, warn = new Set();
  if (sy.bars.length < 1) return { err: 'Das System hat keinen Stab.' };
  const nodes = sy.nodes.map(n => ({ x: n.x, y: n.y, n })), ix = new Map(sy.nodes.map((n, i) => [n.k, i]));
  const atNode = (x, y) => sy.nodes.findIndex(n => Math.hypot(n.x - x, n.y - y) < 1);
  const val = it => { if (it._v != null) return it._v; let v = lblVal(it.lbl); if (v == null) { v = 1; warn.add('Last ohne Wert – mit 1 gerechnet (Beschriftung z. B. „F = 10 kN“)'); } return v * (it._f ?? 1); };
  const forces = [], loads = [];
  for (const it of opt.items || p.items) {
    if (it.t === 'force') { const i = atNode(it.x1, it.y1); if (i >= 0 || sysBarAt(sy, it.x1, it.y1, 1)) forces.push({ it, v: val(it), node: i >= 0 ? i : null }); }
    else if (it.t === 'load' && sysBarAt(sy, it.x1, it.y1, 1) && sysBarAt(sy, it.x2, it.y2, 1)) {
      if (it._v == null && it.q1 != null) { const f = it._f ?? 1; loads.push({ it, g: loadGeom(it), qa: it.q1 * f, qb: (it.q2 ?? it.q1) * f }); continue; }   // Statik-Fenster: q links/rechts
      const v = val(it), hm = Math.max(it.h1, it.h2) || 1;
      loads.push({ it, g: loadGeom(it), qa: v * it.h1 / hm, qb: v * it.h2 / hm });
    }
  }
  const onLoad = (l, [x, y]) => { const s = (x - l.it.x1) * l.g.dx / l.g.L + (y - l.it.y1) * l.g.dy / l.g.L; return Math.abs((x - l.it.x1) * l.g.nx + (y - l.it.y1) * l.g.ny) < 1 && s > -0.5 && s < l.g.L + 0.5 ? s / l.g.L : null; };
  const barEI = b => { const t = String(b[2] || '').replace(',', '.'); if (/EI\s*(→|=)\s*∞/.test(t)) return 1e4; let m = t.match(/EI\s*=\s*(\d+(?:\.\d+)?)/); if (m) return +m[1]; m = t.match(/(\d+(?:\.\d+)?)\s*EI/); return m ? +m[1] : 1; };
  const els = []; let temp0 = false;
  for (const [bi, b] of sy.bars.entries()) {
    const A = sysNode(sy, b[0]), B = sysNode(sy, b[1]); if (!A || !B) continue;
    const Lp = Math.hypot(B.x - A.x, B.y - A.y); if (Lp < 0.5) continue;
    const ux = (B.x - A.x) / Lp, uy = (B.y - A.y) / Lp, bp = b[4] || {}, EI = bp.EI > 0 ? bp.EI : barEI(b);
    const EAl = (String(b[2] || '').replace(',', '.').match(/EA\s*=\s*(\d+(?:\.\d+)?(?:e\d+)?)/i) || [])[1];
    const EA = bp.EA > 0 ? bp.EA : EAl > 0 ? +EAl : 1e6 * Math.max(1, EI), aT = bp.aT > 0 ? bp.aT : 1.2e-5, Ts = opt.unit ? 0 : bp.Ts || 0;
    let dT = opt.unit || bp.kap != null ? 0 : bp.dT || 0; if (dT && !(bp.h > 0)) { warn.add('ΔT ohne Querschnittshöhe h – nicht berücksichtigt (Balken-Menü: h eingeben)'); dT = 0; }
    if ((Ts || dT || (!opt.unit && (bp.kap || bp.eps))) && !(bp.EI > 0) && !/EI\s*=\s*\d/.test(String(b[2] || ''))) temp0 = true;
    const tOn = (x, y) => { const t = ((x - A.x) * ux + (y - A.y) * uy) / Lp; return Math.abs((x - A.x) * uy - (y - A.y) * ux) < 1 && t > 1e-4 && t < 1 - 1e-4 ? t : null; };
    const ts = [];
    for (const f of forces) if (f.node == null && f.t == null) { const t = tOn(f.it.x1, f.it.y1); if (t != null) { f.t = t; f.bar = b; ts.push(t); } }
    for (const l of loads) for (const q of [[l.it.x1, l.it.y1], [l.it.x2, l.it.y2]]) { const t = tOn(...q); if (t != null) ts.push(t); }
    ts.sort((x, y) => x - y);
    const pts = [0, ...ts.filter((t, i) => i === 0 || t - ts[i - 1] > 1e-4), 1];
    const P = t => [A.x + ux * Lp * t, A.y + uy * Lp * t];
    const ids = pts.map((t, i) => i === 0 ? ix.get(b[0]) : i === pts.length - 1 ? ix.get(b[1]) : (nodes.push({ x: P(t)[0], y: P(t)[1] }), nodes.length - 1));
    for (const f of forces) if (f.bar === b && f.node == null) { let bi = 0; pts.forEach((t, i) => { if (Math.abs(t - f.t) < Math.abs(pts[bi] - f.t)) bi = i; }); f.node = ids[bi]; }
    for (let q = 1; q < pts.length; q++) {
      const t0 = pts[q - 1], t1 = pts[q], ld = loads.filter(l => onLoad(l, P(t0)) != null && onLoad(l, P(t1)) != null), ns = ld.length || dT || (!opt.unit && bp.kap) ? 6 : 1;
      let prev = ids[q - 1];
      for (let m = 1; m <= ns; m++) {
        const ta = t0 + (t1 - t0) * (m - 1) / ns, tb = t0 + (t1 - t0) * m / ns;
        const id = m === ns ? ids[q] : (nodes.push({ x: P(tb)[0], y: P(tb)[1], div: true }), nodes.length - 1);
        // Streckenlast in lokalen Richtungen (x' längs, z' quer) am Anfang und Ende des Elements
        const pl = [0, 0, 0, 0];
        for (const l of ld) [ta, tb].forEach((t, e) => { const s = onLoad(l, P(t)), q2 = l.qa + (l.qb - l.qa) * s, wx = -l.g.nx * q2, wy = -l.g.ny * q2; pl[e * 2] += wx * ux + wy * uy; pl[e * 2 + 1] += -wx * uy + wy * ux; });
        els.push({ i: prev, j: id, b, bi, ux, uy, Lm: Lp * (tb - ta) / fm, EI, EA, pl, eT: opt.unit ? 0 : EA * (bp.eps ?? aT * Ts), kT: opt.unit ? 0 : bp.kap != null ? EI * bp.kap : dT ? EI * aT * dT / bp.h : 0, ends: [m === 1 && q === 1 ? b[1] : null, m === ns && q === pts.length - 1 ? b[0] : null] });
        prev = id;
      }
    }
  }
  if (!els.length) return { err: 'Keine Stäbe zum Rechnen gefunden.' };
  // Knotensysteme: Lagerknoten im gedrehten Lager-Koordinatensystem
  for (const nd of nodes) nd.phi = nd.n && SUP_FIX[nd.n.sup] ? supTheta(sy, nd.n) : 0;
  const nn = nodes.length, nd3 = 3 * nn, K = new Float64Array(nd3 * nd3), F = new Float64Array(nd3), Pd = new Float64Array(nd3);
  const toNode = (nd, fx, fy) => [fx * Math.cos(nd.phi) + fy * Math.sin(nd.phi), -fx * Math.sin(nd.phi) + fy * Math.cos(nd.phi)];
  for (const f of forces) {
    if (f.node == null) continue; const nd = nodes[f.node], it = f.it;
    if (it.kind === 'F') { const a = (it.ang ?? 90) * Math.PI / 180, [u, v] = toNode(nd, f.v * Math.cos(a), f.v * Math.sin(a)); Pd[3 * f.node] += u; Pd[3 * f.node + 1] += v; }
    else Pd[3 * f.node + 2] += it.kind === 'Mr' ? f.v : -f.v;
  }
  F.set(Pd);
  const cutNode = forces.find(f => f.it._cut)?.node;               // Schnittstelle für eine Einflusslinie (Satz von Land)
  const Tm = (el) => {           // lokal ← Knotensystem, je Ende
    const T = new Float64Array(36);
    [el.i, el.j].forEach((ni, e) => { const a = Math.atan2(el.uy, el.ux) - nodes[ni].phi, c = Math.cos(a), s = Math.sin(a), o = e * 3; T[o * 6 + o] = c; T[o * 6 + o + 1] = s; T[(o + 1) * 6 + o] = -s; T[(o + 1) * 6 + o + 1] = c; T[(o + 2) * 6 + o + 2] = 1; });
    return T;
  };
  for (const el of els) {
    const L = el.Lm, [px1, py1, px2, py2] = el.pl, w = py1, dw = py2 - py1;
    // Lasten + Temperatur (Volleinspannkräfte: N = −EA·αT·Ts, M = −EI·αT·ΔT/h)
    el.feq = [L * (2 * px1 + px2) / 6 - el.eT, w * L / 2 + 3 * dw * L / 20, w * L * L / 12 + dw * L * L / 30 + el.kT, L * (px1 + 2 * px2) / 6 + el.eT, w * L / 2 + 7 * dw * L / 20, -w * L * L / 12 - dw * L * L / 20 - el.kT];
    el.K = beamK(el.EA, el.EI, L);
    // Einheitsverformung an der Schnittstelle: das rechte Element beginnt um Δ versetzt (Knick Δφ, Versatz Δw bzw. Δu)
    // → Volleinspannkräfte s⁰ − k·Δ; seine Endverschiebungen sind Knotenverschiebung + Δ
    if (opt.disl && opt.disl.bar != null && el.bi === opt.disl.bar && el.i === cutNode) {
      el.d0 = [0, 0, 0, 0, 0, 0]; el.d0[opt.disl.dof] = opt.disl.val;
      for (let a = 0; a < 6; a++) el.feq[a] -= el.K[a * 6 + opt.disl.dof] * opt.disl.val;
    }
    // Gelenke an den Stabenden (nur an Knoten des Systems)
    el.rel = [];
    [[el.i, el.ends[0], 0], [el.j, el.ends[1], 3]].forEach(([ni, other, o]) => {
      const n = nodes[ni].n; if (!n || other == null) return;
      const bp = el.b[4] || {};
      if (n.hinge || n.sup === 'gelenk' || (o ? bp.gE : bp.gA)) el.rel.push(o + 2);
      for (const [ok, j] of jointBars(sy, n)) if (ok === other) el.rel.push(o + (j === 'n' ? 0 : 1));
    });
    const c = condense(el.K, el.feq, el.rel), T = el.T = Tm(el), dofs = [3 * el.i, 3 * el.i + 1, 3 * el.i + 2, 3 * el.j, 3 * el.j + 1, 3 * el.j + 2];
    for (let a = 0; a < 6; a++) {
      let fa = 0; for (let m = 0; m < 6; m++) fa += T[m * 6 + a] * c.f[m]; F[dofs[a]] += fa;
      for (let b = 0; b < 6; b++) { let s = 0; for (let m = 0; m < 6; m++) { const tm = T[m * 6 + a]; if (!tm) continue; for (let q = 0; q < 6; q++) s += tm * c.K[m * 6 + q] * T[q * 6 + b]; } K[dofs[a] * nd3 + dofs[b]] += s; }
    }
  }
  // Lager und Federn
  const fixed = new Uint8Array(nd3);
  nodes.forEach((nd, i) => {
    const n = nd.n; if (!n || !SUP_FIX[n.sup]) return;
    SUP_FIX[n.sup].forEach((f, d) => { if (f) fixed[3 * i + d] = 1; });
    if (n.sup === 'feder' || n.sup === 'dfeder') {
      const d = n.sup === 'feder' ? 1 : 2;
      if (n.c > 0) K[(3 * i + d) * nd3 + 3 * i + d] += n.c; else { fixed[3 * i + d] = 1; warn.add('Feder ohne Steifigkeit – als starr gerechnet (Knoten-Menü: c eingeben)'); }
      if (n.c > 0 && els.every(e => e.EI === 1)) warn.add('Mit Federn hängen die Ergebnisse von EI ab – gerechnet mit EI = 1 kNm² (Stab-Beschriftung z. B. „EI = 5000“)');
    }
  });
  nodes.forEach((nd, i) => {
    const n = nd.n; if (!n || !(n.cx || n.cz || n.cp)) return;
    const c = Math.cos(nd.phi), s = Math.sin(nd.phi), add = (a, b, v) => { K[(3 * i + a) * nd3 + 3 * i + b] += v; };
    for (const [cv, gx, gz] of [[n.cx, 1, 0], [n.cz, 0, 1]]) {
      if (!(cv > 0)) continue; const t = [gx * c + gz * s, -gx * s + gz * c];
      for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) add(a, b, cv * t[a] * t[b]);
    }
    if (n.cp > 0) add(2, 2, n.cp);
  });
  let mx = 0; for (let i = 0; i < nd3; i++) mx = Math.max(mx, Math.abs(K[i * nd3 + i]));
  for (let i = 0; i < nd3; i++) if (!fixed[i] && Math.abs(K[i * nd3 + i]) <= 1e-12 * mx) {
    if (i % 3 === 2) { fixed[i] = 1; if (Math.abs(F[i]) > 1e-12) warn.add('Ein Moment greift an einem Gelenk an – es wird nicht übertragen'); }
    else return { err: 'Das System ist verschieblich (kinematisch) – es fehlen Lager oder es sind zu viele Gelenke.' };
  }
  // Lagersenkungen: vorgegebene Verschiebung in Pfeilrichtung (Lager-Koordinatensystem, mm → m)
  const D = new Float64Array(nd3); let settle = false;
  nodes.forEach((nd, i) => {
    const n = nd.n; if (!n || !SUP_FIX[n.sup] || opt.unit) return;
    if (n.srot && n.sp && fixed[3 * i + 2]) { D[3 * i + 2] = n.sp; settle = true; }      // eingeprägte Verdrehung (im Uhrzeigersinn +)
    if (!n.settle || !n.sv) return;
    const r = settleTheta(sy, n), gx = -Math.sin(r), gy = Math.cos(r), d = n.sv / 1000, c = Math.cos(nd.phi), s = Math.sin(nd.phi);
    const u = gx * c + gy * s, v = -gx * s + gy * c;
    if (fixed[3 * i] && Math.abs(u) > 1e-9) { D[3 * i] = d * u; settle = true; }
    if (fixed[3 * i + 1] && Math.abs(v) > 1e-9) { D[3 * i + 1] = d * v; settle = true; }
  });
  if (opt.disl && opt.disl.node != null) opt.disl.vec.forEach((v, d) => { const g = 3 * ix.get(opt.disl.node) + d; if (v && fixed[g]) { D[g] = v; settle = true; } });   // Einheitsverschiebung am Lager
  if ((settle || temp0) && els.every(e => e.EI === 1)) warn.add('Senkung/Temperatur: die Schnittgrößen hängen von EI ab – gerechnet mit EI = 1 kNm² (Balken-Menü: EI eingeben)');
  const free = []; for (let i = 0; i < nd3; i++) if (!fixed[i]) free.push(i);
  const nf = free.length, Kr = new Float64Array(nf * nf), Fr = new Float64Array(nf);
  free.forEach((gi, a) => { let f = F[gi]; if (settle) for (let j = 0; j < nd3; j++) if (D[j]) f -= K[gi * nd3 + j] * D[j]; Fr[a] = f; free.forEach((gj, b) => { Kr[a * nf + b] = K[gi * nd3 + gj]; }); });
  const dr = nf ? gaussSolve(Kr, Fr, nf) : new Float64Array(0), Kr0 = nf <= 12 ? Kr : null;
  if (!dr) return { err: 'Das System ist verschieblich (kinematisch) – es fehlen Lager oder es sind zu viele Gelenke.' };
  free.forEach((gi, a) => { D[gi] = dr[a]; });
  // Stabendkräfte und Schnittgrößen
  const Rn = nodes.map(() => [0, 0, 0]);
  for (const el of els) {
    const dofs = [3 * el.i, 3 * el.i + 1, 3 * el.i + 2, 3 * el.j, 3 * el.j + 1, 3 * el.j + 2], d = new Float64Array(6);
    for (let m = 0; m < 6; m++) { let s = 0; for (let a = 0; a < 6; a++) s += el.T[m * 6 + a] * D[dofs[a]]; d[m] = s; }
    if (el.rel.length) {
      const r = el.rel, m = r.length, Krr = new Float64Array(m * m); r.forEach((i, a) => r.forEach((j, b) => { Krr[a * m + b] = el.K[i * 6 + j]; }));
      r.forEach(i => { d[i] = 0; });
      const rhs = Float64Array.from(r.map(i => { let s = el.feq[i]; for (let k = 0; k < 6; k++) if (!r.includes(k)) s -= el.K[i * 6 + k] * d[k]; return s; }));
      const x = gaussSolve(Krr, rhs, m); if (x) r.forEach((i, a) => { d[i] = x[a]; });
    }
    const Fe = new Float64Array(6); for (let a = 0; a < 6; a++) { let s = -el.feq[a]; for (let b = 0; b < 6; b++) s += el.K[a * 6 + b] * d[b]; Fe[a] = s; }
    el.d = d; el.N0 = -Fe[0]; el.V0 = -Fe[1]; el.M0 = Fe[2];
    for (let a = 0; a < 6; a++) { let s = 0; for (let m = 0; m < 6; m++) s += el.T[m * 6 + a] * Fe[m]; Rn[a < 3 ? el.i : el.j][a % 3] += s; }
  }
  const names = sysNames(sy), reac = [];
  nodes.forEach((nd, i) => {
    const n = nd.n; if (!n || !SUP_FIX[n.sup]) return;
    const R = [0, 1, 2].map(d => Rn[i][d] - Pd[3 * i + d]), fx = SUP_FIX[n.sup], spr = n.sup === 'feder' ? 1 : n.sup === 'dfeder' ? 2 : -1;
    // zurück ins globale x/z: V nach oben positiv, H nach rechts positiv
    const c = Math.cos(nd.phi), s = Math.sin(nd.phi), gx = R[0] * c - R[1] * s, gz = R[0] * s + R[1] * c, nt = fx[0] + fx[1] + (spr === 1 ? 1 : 0);
    const one = nt === 1 ? (Math.abs(s) < 0.02 ? 'V' : Math.abs(c) < 0.02 ? 'H' : '') : '', tiny = v => Math.abs(v) < 1e-9 ? 0 : v;
    reac.push({ k: n.k, name: names.get(n.k) || '?', H: nt && one !== 'V' ? tiny(gx) : null, V: nt && one !== 'H' ? tiny(-gz) : null, M: fx[2] || spr === 2 ? R[2] : null });
  });
  // Federkräfte der Knotenfedern (Kraft auf das Tragwerk: F_x nach rechts, F_z nach oben, M_φ im Uhrzeigersinn positiv)
  const springs = [];
  nodes.forEach((nd, i) => {
    const n = nd.n; if (!n || !(n.cx || n.cz || n.cp)) return;
    const c = Math.cos(nd.phi), s = Math.sin(nd.phi), u = D[3 * i] * c - D[3 * i + 1] * s, w = D[3 * i] * s + D[3 * i + 1] * c, nm = names.get(n.k) || '?';
    if (n.cx > 0) springs.push({ name: nm, k: 'x', F: -n.cx * u, u });
    if (n.cz > 0) springs.push({ name: nm, k: 'z', F: n.cz * w, u: w });
    if (n.cp > 0) springs.push({ name: nm, k: 'φ', F: -n.cp * D[3 * i + 2], u: D[3 * i + 2] });
  });
  // Summe der eingeprägten Lasten (global: x nach rechts, z nach unten) für die Gleichgewichtskontrolle
  const sumF = [0, 0];
  for (const f of forces) if (f.node != null && f.it.kind === 'F') { const a = (f.it.ang ?? 90) * Math.PI / 180; sumF[0] += f.v * Math.cos(a); sumF[1] += f.v * Math.sin(a); }
  for (const el of els) { const [a1, t1, a2, t2] = el.pl, Pa = el.Lm * (a1 + a2) / 2, Pt = el.Lm * (t1 + t2) / 2; sumF[0] += Pa * el.ux - Pt * el.uy; sumF[1] += Pa * el.uy + Pt * el.ux; }
  const realEI = sy.bars.some(b => (b[4] || {}).EI > 0 || /EI\s*=\s*\d/.test(String(b[2] || '')));
  return { els, nodes, reac, springs, D, n: sysDeterminacy(sy), warn, fm, free, Kr0, Fr, sumF, realEI };
}
// Schnittgrößen im Element an der Stelle x (m): N, V, M (Vorzeichen: Zug +, M + = Zug auf der Seite z' > 0)
function elForces(el, x) {
  const [p1x, p1y, p2x, p2y] = el.pl, L = el.Lm;
  return [el.N0 - (p1x * x + (p2x - p1x) * x * x / (2 * L)), el.V0 - (p1y * x + (p2y - p1y) * x * x / (2 * L)),
    el.M0 + el.V0 * x - p1y * x * x / 2 - (p2y - p1y) * x ** 3 / (6 * L)];
}
const fmtKN = v => Math.abs(v) < 0.005 ? '0' : v.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function sysResultItems(p, sy, R) {
  const s = sy.s, fs = Math.max(8, s * 0.36), thin = Math.max(0.8, s * 0.03), out = [], A = 1.4 * s;
  const xs = sy.nodes.map(n => n.x), ys = sy.nodes.map(n => n.y), minX = Math.min(...xs), minY = Math.min(...ys), H = Math.max(...ys) - minY;
  const linked = p.items.filter(i => i === sy || dimLinked(i, sy.sk)), bottom = unionBox(linked.map(bbox)), y0 = bottom.y + bottom.h;
  const line = (pts, col, w = thin, dash) => { const it = stampLine(pts, col, w); if (dash) it.dash = true; out.push(it); };
  const txt = (x, y, t, col, size = fs) => { const w = textW(t.replace('_', ''), size); out.push(...labelItems(x + w / 2, y, t, size, col)); };
  const show = sy.show || {}, nms = sysNames(sy), run = new Map(), x0s = new Map();
  for (const el of R.els) { const v = run.get(el.bi) || 0; x0s.set(el, v); run.set(el.bi, v + el.Lm); }   // Lage jedes Teilelements ab Stabanfang (m)
  // Auflagerkräfte als Liste rechts neben dem System
  const rx = Math.max(...xs) + 2.6 * s; let ry = minY - 0.4 * s;
  if (R.combT || R.lfT) { txt(rx, ry, R.combT ? 'Kombination: ' + R.combT : R.lfT, sy.color, fs * 1.05); ry += fs * 1.6; }
  txt(rx, ry, R.n < 0 ? `verschieblich (n = ${R.n})` : R.n === 0 ? 'statisch bestimmt' : `${R.n}-fach statisch unbestimmt`, '#555555', fs * 0.9); ry += fs * 1.6;
  for (const f of R.springs) { txt(rx, ry, (f.k === 'φ' ? 'M_F,' : 'F_F,') + f.name + ` = ${fmtKN(f.F)} ${f.k === 'φ' ? 'kNm' : 'kN'}`, sy.color); ry += fs * 1.5; }
  for (const r of R.reac) for (const [k, v, u] of [['_V', r.V, 'kN'], ['_H', r.H, 'kN'], ['M_' + r.name, r.M, 'kNm']]) {
    if (v == null) continue; txt(rx, ry, (k.startsWith('M') ? k : r.name + k) + ` = ${fmtKN(v)} ${u}`, sy.color); ry += fs * 1.5;
  }
  const outR = out.splice(0); if (show.R === false) outR.length = 0;
  const panels = [['M', 'kNm', 2, 1, '#c0392b'], ['V', 'kN', 1, -1, '#2563eb'], ['N', 'kN', 0, -1, '#15803d'], ['w', '', -1, 1, '#7c3aed']].filter(([nm]) => show[nm] !== false);
  panels.forEach(([nm, unit, qi, side, col], pi) => {
    const dy = y0 + 1.2 * s + A + pi * (H + 2 * A + 2.2 * s) - minY;
    txt(minX - 2.6 * s, minY + dy - A * 0.7, nm === 'w' ? (R.realEI ? 'Biegelinie' : 'Biegelinie (qualitativ)') : `${nm} in ${unit}`, col, fs * 1.05);
    for (const el of R.els) { const a = R.nodes[el.i], b = R.nodes[el.j]; line([[a.x, a.y + dy], [b.x, b.y + dy]], '#777777', thin * 0.8); }
    if (qi < 0) {
      // Biegelinie: Hermite-Ansatz je Element, größte Verschiebung = 0,8·A
      const sm = el => Array.from({ length: 9 }, (_, i) => { const t = i / 8, L = el.Lm, [u1, v1, r1, u2, v2, r2] = el.d, v = (1 - 3 * t * t + 2 * t ** 3) * v1 + L * (t - 2 * t * t + t ** 3) * r1 + (3 * t * t - 2 * t ** 3) * v2 + L * (-t * t + t ** 3) * r2, u = u1 * (1 - t) + u2 * t; return [t, u * el.ux - v * el.uy, u * el.uy + v * el.ux]; });
      let dm = 0; for (const el of R.els) for (const [, dx, dz] of sm(el)) dm = Math.max(dm, Math.hypot(dx, dz));
      const k = dm > 1e-12 ? 0.8 * A / dm * (sy.wk || 1) : 0;
      if (R.realEI && dm > 1e-12) txt(minX - 2.6 * s, minY + dy - A * 0.7 + fs * 1.3, `max. ${fmtKN(dm * 1000)} mm, ${k / R.fm >= 1 ? `${(+(k / R.fm).toPrecision(2)).toLocaleString('de-DE')}-fach überhöht` : 'verkleinert'}`, col, fs * 0.8);
      for (const el of R.els) { const a = R.nodes[el.i], b = R.nodes[el.j]; line(sm(el).map(([t, dx, dz]) => [a.x + (b.x - a.x) * t + dx * k, a.y + (b.y - a.y) * t + dy + dz * k]), col, thin * 1.6, true); }
      return;
    }
    let vm = 0; const smp = el => Array.from({ length: 13 }, (_, i) => { const x = el.Lm * i / 12; return [i / 12, elForces(el, x)[qi]]; });
    for (const el of R.els) for (const [, v] of smp(el)) vm = Math.max(vm, Math.abs(v));
    if (vm < 1e-6) { txt(minX - 2.6 * s, minY + dy + fs, 'überall 0', col, fs * 0.9); return; }
    const done = [];
    const label = (x, y, v, nx, ny) => { if (Math.abs(v) < 0.005 && nm !== 'M') return; if (done.some(([qx, qy, qv]) => Math.hypot(qx - x, qy - y) < 0.8 * s && Math.abs(qv - v) < 0.01)) return; done.push([x, y, v]); const t = fmtKN(v), w = textW(t, fs * 0.85); out.push(...labelItems(x + nx * (0.3 * s + w / 2), y + ny * 0.45 * s, t, fs * 0.85, col)); };
    for (const el of R.els) {
      const a = R.nodes[el.i], b = R.nodes[el.j], zx = -el.uy * side, zy = el.ux * side, pts = smp(el);
      const P = ([t, v]) => [a.x + (b.x - a.x) * t + zx * v / vm * A, a.y + (b.y - a.y) * t + dy + zy * v / vm * A];
      const poly = [[a.x, a.y + dy], ...pts.map(P), [b.x, b.y + dy]];
      const na = nms.get(el.b[0]) || 'Anfang', nb = nms.get(el.b[1]) || 'Ende';
      out.push({ t: 'shape', id: uid(), kind: 'poly', pts: poly.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]), color: col, size: thin, fill: fillFor(col, 1), fillMode: 1,
        rq: { q: nm, u: unit, col, bi: el.bi, a: na, bn: na + '–' + nb, x0: x0s.get(el), L: el.Lm, Lb: run.get(el.bi), c: [el.N0, el.V0, el.M0], pl: [...el.pl] } });
      const sg = v => Math.sign(v) || 1;
      for (const [t, v] of [pts[0], pts[12]]) { const nd = R.nodes[t ? el.j : el.i]; if (nd.div) continue; const [x, y] = P([t, v]); label(x, y, v, zx * sg(v), zy * sg(v)); }
    }
    // angetippte und „hingeschriebene“ Werte: Strich vom Stab zur Linie und Zahl
    for (const pn of sy.pins || []) {
      if (pn.q !== nm) continue;
      const el = R.els.find(e => e.bi === pn.bi && pn.x >= x0s.get(e) - 1e-9 && pn.x <= x0s.get(e) + e.Lm + 1e-9); if (!el) continue;
      const a = R.nodes[el.i], b = R.nodes[el.j], t = (pn.x - x0s.get(el)) / el.Lm, v = elForces(el, pn.x - x0s.get(el))[qi], zx = -el.uy * side, zy = el.ux * side;
      const bx = a.x + (b.x - a.x) * t, by = a.y + (b.y - a.y) * t + dy, tx = bx + zx * v / vm * A, ty = by + zy * v / vm * A, sg = Math.sign(v) || 1;
      line([[bx, by], [tx, ty]], col, thin * 1.6);
      const tt = fmtKN(v), w = textW(tt, fs * 0.85); done.push([tx, ty, v]);
      out.push(...labelItems(tx + zx * sg * (0.3 * s + w / 2), ty + zy * sg * 0.45 * s, tt, fs * 0.85, col));
    }
    // Feldmomente: Extremwerte je Stab (über alle Teilelemente), wenn sie nicht am Stabende liegen
    if (nm === 'M') for (const b of new Set(R.els.map(e => e.b))) {
      const es = R.els.filter(e => e.b === b), smpl = [];
      es.forEach((el, ei) => smp(el).forEach(([t, v], i) => { if ((i > 0 || ei === 0)) smpl.push({ el, t, v, end: (ei === 0 && i === 0) || (ei === es.length - 1 && i === 12) }); }));
      for (const pick of [(a, c) => c.v > a.v, (a, c) => c.v < a.v]) {
        const m = smpl.reduce((a, c) => pick(a, c) ? c : a); if (m.end || Math.abs(m.v) < 0.01) continue;
        const ends = smpl.filter(q => q.end); if (ends.some(q => Math.abs(q.v - m.v) < 0.01)) continue;
        const a = R.nodes[m.el.i], c = R.nodes[m.el.j], zx = -m.el.uy, zy = m.el.ux, sgn = Math.sign(m.v) || 1;
        label(a.x + (c.x - a.x) * m.t + zx * m.v / vm * A, a.y + (c.y - a.y) * m.t + dy + zy * m.v / vm * A, m.v, zx * sgn, zy * sgn);
      }
    }
  });
  return { D: out, R: outR };
}
/* Ergebnisse eines Systems: zwei Gruppen – Verläufe (sy.res, untereinander) und Auflagerkräfte (sy.resR).
   Wurden sie verschoben, bleiben sie beim Neuberechnen an ihrem Platz (Versatz zur Standardlage in sy.resOff). */
const resGroups = s => [s.res, s.resR].filter(Boolean);
const isResOf = (i, s) => !!i.fg && (i.fg === s.res || i.fg === s.resR);
function sysResOffsets(p, sy) {
  const offs = { ...(sy.resOff || {}) };
  for (const [g, fg] of [['D', sy.res], ['R', sy.resR]]) {
    const oi = fg ? p.items.filter(i => i.fg === fg) : [];
    if (oi.length && sy.resAt?.[g]) { const b = unionBox(oi.map(bbox)); offs[g] = [b.x - sy.resAt[g][0], b.y - sy.resAt[g][1]]; }
  }
  return offs;
}
function sysCalc(p, sy) {
  const R = sysRun(p, sy); if (R.err) { toast(R.err, 5000); return; }
  if (!sy.comb) { const lfs = sysLFs(p, sy); if (lfs.length > 1) R.lfT = 'LF ' + (lfs.indexOf(sy) + 1); }
  const before = snap(p), parts = sysResultItems(p, sy, R), offs = sysResOffsets(p, sy), at = {}, ids = {}, items = [];
  for (const g of ['D', 'R']) {
    if (!parts[g].length) continue;
    const b = unionBox(parts[g].map(bbox)), [dx, dy] = offs[g] || [0, 0], fg = ids[g] = uid(); at[g] = [b.x, b.y];
    items.push(...parts[g].map(i => ({ ...(dx || dy ? xform(i, (x, y) => [x + dx, y + dy], 1) : i), id: i.id, fg })));
  }
  const old = resGroups(sy), first = !sy.res && !sy.resR && !sy.resHide;
  p.items = p.items.filter(i => !(i.fg && old.includes(i.fg))).map(i => {
    if (i !== sy) return i;
    const { res, resR, resHide, ...r } = i;
    return { ...r, ...(ids.D ? { res: ids.D } : {}), ...(ids.R ? { resR: ids.R } : {}), resAt: at, resOff: offs, ...(first ? { fas: true } : {}) };
  });
  p.items.push(...items); refreshPage(p); commit(p, before); renderSel();
  toast(R.warn.size ? [...R.warn].join(' · ') : items.length ? 'Berechnet. Verläufe und Auflagerkräfte lassen sich mit dem Lasso verschieben – sie bleiben beim Neuberechnen dort.' : 'Berechnet – alle Ergebnisse sind ausgeblendet (Statik-Leiste → Ergebnisse).', R.warn.size ? 8000 : 4000);
  if (sy.ilq) sysIL(p, sy.id, sy.ilq, true);                     // Einflusslinie unter die neuen Ergebnisse schieben
}
/* ---- Lastfälle: gleiche Systeme (gleiche Knoten und Stäbe, nur verschoben) ---- */
function sysSame(a, b) {
  if (a.nodes.length !== b.nodes.length || a.bars.length !== b.bars.length) return null;
  const n0 = a.nodes[0], m0 = n0 && sysNode(b, n0.k); if (!m0) return null;
  const dx = m0.x - n0.x, dy = m0.y - n0.y;
  for (const n of a.nodes) { const m = sysNode(b, n.k); if (!m || Math.abs(m.x - n.x - dx) > 2 || Math.abs(m.y - n.y - dy) > 2) return null; }
  const key = bb => Math.min(bb[0], bb[1]) + '-' + Math.max(bb[0], bb[1]), ks = new Set(a.bars.map(key));
  return b.bars.every(bb => ks.has(key(bb))) ? [dx, dy] : null;
}
// Lastfälle zu einem System: alle gleichen Systeme ohne Kombination, sortiert nach Lage (links → rechts, oben → unten)
function sysLFs(p, sy) {
  return p.items.filter(i => i.t === 'sys' && !i.comb && sysSame(sy, i)).sort((a, b) => (a.nodes[0].y - b.nodes[0].y) / 40 | 0 || a.nodes[0].x - b.nodes[0].x);
}
// Kombination: Lasten der Lastfälle (verschoben auf dieses System, mal Faktor), Temperatur und Senkungen aufsummiert
function sysCombInput(p, sy) {
  const eff = structuredClone(sy), items = [];
  eff.bars.forEach(b => { while (b.length < 5) b.push(null); const o = { ...(b[4] || {}) }; delete o.Ts; delete o.dT; o.eps = 0; o.kap = 0; b[4] = o; });
  eff.nodes.forEach(n => { delete n.sv; delete n.sp; delete n.settle; delete n.srot; });
  for (const [sk, f] of sy.comb) {
    const s = p.items.find(i => i.t === 'sys' && i.sk === sk); if (!s) return { err: 'Ein Lastfall der Kombination fehlt (System gelöscht?). Bitte neu überlagern.' };
    const o = sysSame(sy, s); if (!o) return { err: 'Ein Lastfall hat jetzt eine andere Geometrie als die Kombination – bitte neu überlagern.' };
    for (const sb of s.bars) {
      const eb = eff.bars.find(b => (b[0] === sb[0] && b[1] === sb[1]) || (b[0] === sb[1] && b[1] === sb[0])), bp = sb[4] || {}; if (!eb) continue;
      const aT = bp.aT > 0 ? bp.aT : 1.2e-5, sg = eb[0] === sb[0] ? 1 : -1;
      if (bp.Ts) eb[4].eps += f * aT * bp.Ts;
      if (bp.dT && bp.h > 0) eb[4].kap += sg * f * aT * bp.dT / bp.h;
    }
    for (const m of s.nodes) {
      const n = sysNode(eff, m.k); if (!n) continue;
      if (m.settle && m.sv) { n.sv = (n.sv || 0) + f * m.sv; n.settle = true; }
      if (m.srot && m.sp) { n.sp = (n.sp || 0) + f * m.sp; n.srot = true; }
    }
    const atN = (x, y) => s.nodes.some(n => Math.hypot(n.x - x, n.y - y) < 1);
    for (const it of p.items) {
      const on = it.t === 'force' ? atN(it.x1, it.y1) || sysBarAt(s, it.x1, it.y1, 1) : it.t === 'load' ? sysBarAt(s, it.x1, it.y1, 1) && sysBarAt(s, it.x2, it.y2, 1) : false;
      if (on) items.push({ ...it, x1: it.x1 - o[0], y1: it.y1 - o[1], ...(it.x2 != null ? { x2: it.x2 - o[0], y2: it.y2 - o[1] } : {}), _f: f * (it._f ?? 1) });
    }
  }
  return { sy: eff, items };
}
function sysRun(p, sy, opt = {}) {
  if (!sy.comb) return sysSolve(p, sy, opt);
  const c = sysCombInput(p, sy); if (c.err) return c;
  const R = sysSolve(p, c.sy, opt.unit ? opt : { ...opt, items: c.items }); R.combT = sy.combT; return R;
}
const fmtF = v => String(+(+v).toFixed(3)).replace('.', ',');
function sysCombGo(p, sy) {
  const ins = [...document.querySelectorAll('#sysSide [data-cf]')], comb = [];
  for (const i of ins) { const v = numIn(i.value); if (Number.isNaN(v)) { toast('Bitte Zahlen als Faktoren eingeben (z. B. 1,35).'); return; } if (v) comb.push([i.dataset.cf, v]); }
  if (!comb.length) { toast('Mindestens einen Faktor eingeben.'); return; }
  const lfs = sysLFs(p, sy), combT = comb.map(([sk, f], i) => (f < 0 ? (i ? ' − ' : '−') : i ? ' + ' : '') + fmtF(Math.abs(f)) + ' · LF ' + (lfs.findIndex(s => s.sk === sk) + 1)).join('');
  ssComb = null;
  if (sy.comb) { sysEdit(p, sy.id, s => { s.comb = comb; s.combT = combT; }); const ns = p.items.find(i => i.id === sy.id); if (ns) sysCalc(p, ns); return; }
  // neues System rechts neben allen Lastfällen (ohne Lasten), rechnet mit den Lasten der Lastfälle
  const grp = s => p.items.filter(i => i === s || (i.ln && i.ln.some(l => l && l[0] === s.sk)) || isResOf(i, s) || (s.il && i.fg === s.il));
  const [dx, dy] = sysPlaceNext(p, sy, unionBox(lfs.flatMap(s => grp(s).map(bbox))));
  const before = snap(p), c = { ...xform(sy, (x, y) => [x + dx, y + dy], 1), id: uid(), sk: uid(), comb, combT };
  delete c.res; delete c.resR; delete c.resAt; delete c.resOff; delete c.resHide; delete c.il; delete c.ilq;
  p.items.push(c); refreshPage(p); commit(p, before); setSel({ p, ids: new Set([c.id]) });
  sysCalc(p, p.items.find(i => i.id === c.id));
}
// Platz für eine Kopie: rechts neben dem belegten Bereich, sonst (Seite zu schmal) darunter
function sysPlaceNext(p, sy, bx) {
  const sb = bbox(sy), W = p.w || 595, dx = bx.x + bx.w + 3 * sy.s - sb.x;
  return sb.x + sb.w + dx <= W - 10 ? [dx, 0] : [bx.x - sb.x, bx.y + bx.h + 3 * sy.s - sb.y];
}
/* ---- Werte entlang eines Stabs (x ab dem Anfangsknoten, in m) ---- */
function sysBarVals(R, j) {
  let x0 = 0; const segs = R.els.filter(e => e.bi === j).map(e => { const s = { e, x0 }; x0 += e.Lm; return s; }), L = x0;
  const at = x => {
    const s = segs.find(q => x <= q.x0 + q.e.Lm + 1e-9) || segs[segs.length - 1], e = s.e, xl = clamp(x - s.x0, 0, e.Lm), t = xl / e.Lm, Le = e.Lm, [, v1, r1, , v2, r2] = e.d;
    const [N, V, M] = elForces(e, xl), w = (1 - 3 * t * t + 2 * t ** 3) * v1 + Le * (t - 2 * t * t + t ** 3) * r1 + (3 * t * t - 2 * t ** 3) * v2 + Le * (-t * t + t ** 3) * r2;
    return { N, V, M, w };
  };
  const ext = {}; for (const c of ['M', 'V', 'N']) ext[c] = { max: -Infinity, min: Infinity, xmax: 0, xmin: 0 };
  for (const s of segs) for (let i = 0; i <= 40; i++) {
    const xl = s.e.Lm * i / 40, f = elForces(s.e, xl), v = { N: f[0], V: f[1], M: f[2] };
    for (const c of ['M', 'V', 'N']) { const q = ext[c]; if (v[c] > q.max) { q.max = v[c]; q.xmax = s.x0 + xl; } if (v[c] < q.min) { q.min = v[c]; q.xmin = s.x0 + xl; } }
  }
  return { L, at, ext, segs };
}
function sysQHtml(bv, x, R) {
  const v = bv.at(x), E = bv.ext;
  return `M = <b>${fmtKN(v.M)}</b> kNm · V = <b>${fmtKN(v.V)}</b> kN · N = <b>${fmtKN(v.N)}</b> kN${R.realEI ? ` · w = <b>${fmtKN(v.w * 1000)}</b> mm` : ''}<br>`
    + [['M', 'kNm'], ['V', 'kN'], ['N', 'kN']].filter(([c]) => Math.abs(E[c].max) >= 0.005 || Math.abs(E[c].min) >= 0.005).map(([c, u]) => `${c}: max ${fmtKN(E[c].max)} ${u} (x = ${fmtM(E[c].xmax.toFixed(2))}) · min ${fmtKN(E[c].min)} ${u} (x = ${fmtM(E[c].xmin.toFixed(2))})`).join('<br>');
}
/* ---- Einflusslinien nach dem Satz von Land: an der Stelle der gesuchten Größe wird die zugehörige Einheitsverformung
   eingeprägt (Lager: Verschiebung/Verdrehung −1 entgegen der positiven Wirkungsrichtung; Schnitt: Knick Δφ = −1 für M,
   Versatz Δw = 1 für V, Klaffung Δu = 1 für N). Die lotrechte Biegelinie dieser einen WGV-Rechnung ist die Einflusslinie
   für eine lotrecht wandernde Last F = 1 (positiv nach unten). Gedrehte Lager und Federlager: Rückfall auf Wanderlast. ---- */
function sysILRows(p, sy, q, xq, land = true) {
  const bars = [...sy.bars.entries()].map(([j, b]) => ({ j, A: sysNode(sy, b[0]), B: sysNode(sy, b[1]) })).filter(({ A, B }) => {
    if (!A || !B) return false; const L = Math.hypot(B.x - A.x, B.y - A.y); return L >= 0.5 && Math.abs(B.x - A.x) / L >= 0.2;
  });
  let disl = null, items = [];
  if (land && q.k != null) {
    // Verschiebung „− 1“ entgegen der positiven Lagerkraft (V nach oben, H nach rechts, M im Uhrzeigersinn), im Lager-Koordinatensystem
    const n = sysNode(sy, q.k), th = n && SUP_FIX[n.sup] ? supTheta(sy, n) : 0, c = Math.cos(th), si = Math.sin(th);
    const g = q.c === 'V' ? [0, 1] : [-1, 0], vec = q.c === 'M' ? [0, 0, -1] : [g[0] * c + g[1] * si, -g[0] * si + g[1] * c, 0].map(v => Math.abs(v) < 1e-9 ? 0 : v);
    if (n && SUP_FIX[n.sup] && n.sup !== 'feder' && n.sup !== 'dfeder' && vec.every((v, d) => !v || SUP_FIX[n.sup][d])) disl = { node: q.k, vec };
  } else if (land) {
    const b = sy.bars[q.bar], A = sysNode(sy, b[0]), B = sysNode(sy, b[1]);
    disl = { bar: q.bar, dof: q.c === 'M' ? 2 : q.c === 'V' ? 1 : 0, val: q.c === 'M' ? -1 : 1 };
    items = [{ t: 'force', kind: 'F', id: '_cut', _cut: true, x1: A.x + (B.x - A.x) * q.t, y1: A.y + (B.y - A.y) * q.t, ang: 90, _v: 0 }];
  }
  if (disl) {
    const R = sysSolve(p, sy, { unit: true, items, disl }); if (R.err) return R;
    return { land: true, rows: bars.map(({ j, A, B }) => {
      const L2 = (B.x - A.x) ** 2 + (B.y - A.y) ** 2, r = [];
      for (const el of R.els.filter(e => e.bi === j)) {
        const a = R.nodes[el.i], c = R.nodes[el.j], d = el.d.map((v, m) => v + (el.d0 ? el.d0[m] : 0)), Le = el.Lm;
        for (let m = 0; m <= 10; m++) {
          const t = m / 10, u = d[0] * (1 - t) + d[3] * t, v = (1 - 3 * t * t + 2 * t ** 3) * d[1] + Le * (t - 2 * t * t + t ** 3) * d[2] + (3 * t * t - 2 * t ** 3) * d[4] + Le * (-t * t + t ** 3) * d[5];
          const x = a.x + (c.x - a.x) * t, y = a.y + (c.y - a.y) * t, tb = ((x - A.x) * (B.x - A.x) + (y - A.y) * (B.y - A.y)) / L2, w = u * el.uy + v * el.ux;
          const last = r[r.length - 1]; if (m === 0 && last && Math.abs(last[0] - tb) < 1e-9 && Math.abs(last[1] - w) < 1e-12) continue;
          r.push([tb, w]);
        }
      }
      return { A, B, r };
    }) };
  }
  // Rückfall: Wanderlast – je Laststellung eine Rechnung
  const get = R => {
    if (q.k != null) { const r = R.reac.find(r => r.k === q.k); return r ? (q.c === 'V' ? r.V : q.c === 'H' ? r.H : r.M) ?? 0 : 0; }
    const v = sysBarVals(R, q.bar).at(xq); return q.c === 'M' ? v.M : q.c === 'V' ? v.V : v.N;
  };
  const rows = [];
  for (const { j, A, B } of bars) {
    const ts = Array.from({ length: 41 }, (_, i) => i / 40); if (j === q.bar) ts.push(clamp(q.t - 1e-4, 0, 1), clamp(q.t + 1e-4, 0, 1)); ts.sort((u, v) => u - v);
    const r = [];
    for (const t of ts) {
      const R = sysSolve(p, sy, { unit: true, items: [{ t: 'force', kind: 'F', id: '_il', x1: A.x + (B.x - A.x) * t, y1: A.y + (B.y - A.y) * t, ang: 90, _v: 1 }] });
      if (R.err) return R;
      r.push([t, get(R)]);
    }
    rows.push({ A, B, r });
  }
  return { land: false, rows };
}
function sysIL(p, id, q, quiet) {
  const sy = p.items.find(i => i.id === id); if (!sy) return;
  const R0 = sysSolve(p, sy, { unit: true, items: [] }); if (R0.err) { toast(R0.err, 5000); return; }
  const nm = sysNames(sy), xq = q.bar != null ? q.t * sysBarVals(R0, q.bar).L : 0;
  const name = q.k != null ? (q.c === 'M' ? 'M_' + nm.get(q.k) : nm.get(q.k) + '_' + q.c) : `${q.c} in Stab ${q.bar + 1} bei x = ${fmtM(xq.toFixed(2))} m`;
  const IL = sysILRows(p, sy, q, xq); if (IL.err) { toast(IL.err, 5000); return; }
  const rows = IL.rows;
  if (!rows.length) { toast('Keine waagrechten oder schrägen Balken, über die die Last wandern kann.'); return; }
  let vm = 0; for (const w of rows) for (const [, v] of w.r) vm = Math.max(vm, Math.abs(v));
  // Zeichnen unter System und Ergebnissen; positive Ordinaten nach unten (in Lastrichtung)
  const s = sy.s, fs = Math.max(8, s * 0.36), thin = Math.max(0.8, s * 0.03), Ah = 1.4 * s, col = '#b45309', out = [], fg = uid();
  const grp = p.items.filter(i => (i === sy || dimLinked(i, sy.sk) || isResOf(i, sy)) && !(sy.il && i.fg === sy.il)), bx = unionBox(grp.map(bbox));
  const minX = Math.min(...sy.nodes.map(n => n.x)), minY = Math.min(...sy.nodes.map(n => n.y)), dy = bx.y + bx.h + 1.6 * s + Ah - minY;
  const txt = (x, y, t, c, size = fs) => { const w = textW(t.replace('_', ''), size); out.push(...labelItems(x + w / 2, y, t, size, c)); };
  txt(minX - 2.6 * s, minY + dy - Ah - 0.9 * s, 'Einflusslinie ' + name, col, fs * 1.05);
  txt(minX - 2.6 * s, minY + dy - Ah - 0.9 * s + fs * 1.3, IL.land ? 'Satz von Land: Biegelinie aus Einheitsverformung, F = 1 lotrecht ↓, positiv nach unten' : 'F = 1 wandert lotrecht ↓, positive Werte nach unten', '#555555', fs * 0.8);
  const done = [];
  const lab = (x, y, v, up) => { if (done.some(([qx, qy]) => Math.hypot(qx - x, qy - y) < 0.9 * s)) return; done.push([x, y]); const t = fmtKN(v); out.push(...labelItems(x, y + (up ? -0.45 : 0.55) * s, t, fs * 0.85, col)); };
  for (const { A, B, r } of rows) {
    out.push(stampLine([[A.x, A.y + dy], [B.x, B.y + dy]], '#777777', thin * 0.8));
    if (vm < 1e-9) continue;
    const P = ([t, v]) => [A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t + dy + v / vm * Ah];
    const poly = [[A.x, A.y + dy], ...r.map(P), [B.x, B.y + dy]];
    out.push({ t: 'shape', id: uid(), kind: 'poly', pts: poly.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]), color: col, size: thin, fill: fillFor(col, 1), fillMode: 1 });
    const mx = r.reduce((a, c) => c[1] > a[1] ? c : a), mn = r.reduce((a, c) => c[1] < a[1] ? c : a);
    for (const pt of [r[0], r[r.length - 1], mx, mn]) if (Math.abs(pt[1]) > 1e-6) { const [x, y] = P(pt); lab(x, y, pt[1], pt[1] < 0); }
  }
  if (vm < 1e-9) txt(minX - 2.6 * s, minY + dy + fs, 'überall 0', col, fs * 0.9);
  const before = snap(p), old = sy.il, items = out.map(i => ({ ...i, fg }));
  p.items = p.items.filter(i => !(old && i.fg === old)).map(i => i === sy ? { ...i, il: fg, ilq: q } : i);
  p.items.push(...items); refreshPage(p); commit(p, before); renderSel();
  if (!quiet) toast('Einflusslinie ' + name.replace('_', '') + ' steht unter dem System.', 3000);
}
/* ---- Rechenweg: alle Zwischenschritte der Rechnung als Tabelle ---- */
function sysProto(p, sy) {
  const R = sysRun(p, sy); if (R.err) { toast(R.err, 5000); return; }
  const nm = sysNames(sy), N = i => R.nodes[i].n ? nm.get(R.nodes[i].n.k) || '?' : 'z' + i;
  const f4 = v => Math.abs(v) < 5e-12 ? '0' : (Math.abs(v) >= 1e5 || Math.abs(v) < 1e-3 ? v.toExponential(3) : String(+v.toPrecision(5))).replace('.', ',');
  const tbl = (head, rows) => `<div class="pw"><table><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>`;
  const dofN = g => N(g / 3 | 0) + ',' + ['u', 'w', 'φ'][g % 3];
  let h = '<p>Weggrößenverfahren (direkte Steifigkeitsmethode, Krätzig Kap. 3.4). Einheiten kN, m, rad; x nach rechts, z nach unten, Drehungen im Uhrzeigersinn positiv. Schnittgrößen nach Konvention I: M positiv bei Zug auf der gestrichelten Faser.</p>';
  if (R.combT) h += `<p><b>Kombination:</b> ${escHtml(R.combT)}</p>`;
  h += `<h3>1. Abzählkriterium</h3><p>n = a + 3·s − 3·k − r = ${R.n} → ${R.n < 0 ? 'verschieblich' : R.n === 0 ? 'statisch bestimmt' : R.n + '-fach statisch unbestimmt'}</p>`;
  const sysN = R.nodes.filter(n => n.n).length, aux = R.nodes.length - sysN;
  h += `<h3>2. Diskretisierung</h3><p>${sysN} Systemknoten${aux ? ` und ${aux} Zwischenknoten (an Einzellasten, Lastgrenzen und zur genauen Darstellung von Streckenlasten)` : ''}, ${R.els.length} Elemente, ${R.free.length} unbekannte Knotenverschiebungen.</p>`;
  const bars = sy.bars.map((b, j) => ({ b, j, es: R.els.filter(e => e.bi === j) })).filter(x => x.es.length);
  h += '<h3>3. Stäbe</h3>' + tbl(['Stab', 'von – bis', 'L in m', 'EI in kNm²', 'EA in kN', 'Elemente'], bars.map(({ b, j, es }) => [j + 1, `${nm.get(b[0])} – ${nm.get(b[1])}`, fmtM(es.reduce((a, e) => a + e.Lm, 0).toFixed(3)), f4(es[0].EI), es[0].EA >= 1e6 * Math.max(1, es[0].EI) ? 'dehnstarr' : f4(es[0].EA), es.length]));
  h += '<h3>4. Elementsteifigkeitsmatrix (lokal)</h3><p>Freiheitsgrade u<sub>a</sub>, w<sub>a</sub>, φ<sub>a</sub>, u<sub>b</sub>, w<sub>b</sub>, φ<sub>b</sub>; EA/L, 12EI/L³, 6EI/L², 4EI/L, 2EI/L. Je Stab das erste Element:</p>'
    + bars.map(({ j, es }) => `<p>Stab ${j + 1}, L = ${fmtM(es[0].Lm.toFixed(3))} m</p>` + tbl(['', 'u_a', 'w_a', 'φ_a', 'u_b', 'w_b', 'φ_b'], [0, 1, 2, 3, 4, 5].map(a => [['u_a', 'w_a', 'φ_a', 'u_b', 'w_b', 'φ_b'][a], ...[0, 1, 2, 3, 4, 5].map(c => f4(es[0].K[a * 6 + c]))]))).join('');
  const lo = R.els.filter(e => e.feq.some(v => Math.abs(v) > 1e-9));
  h += '<h3>5. Volleinspannkräfte (Lasten, Temperatur)</h3>' + (lo.length ? tbl(['Stab', 'Element', 'N_a', 'V_a', 'M_a', 'N_b', 'V_b', 'M_b'], lo.map(e => [e.bi + 1, `${N(e.i)} – ${N(e.j)}`, ...[...e.feq].map(f4)])) : '<p>keine</p>');
  h += '<h3>6. Gleichungssystem K · V = P</h3>' + (R.Kr0 ? tbl(['', ...R.free.map(dofN), 'P'], R.free.map((g, a) => [dofN(g), ...R.free.map((_, c) => f4(R.Kr0[a * R.free.length + c])), f4(R.Fr[a])]))
    : `<p>${R.free.length} Unbekannte – das Gleichungssystem ist zu groß für die Anzeige.</p>`);
  h += `<h3>7. Knotenverschiebungen${R.realEI ? '' : ' (mit EI = 1 – nur relativ)'}</h3>` + tbl(['Knoten', 'u in mm', 'w in mm', 'φ in rad'], R.nodes.map((nd, i) => [nd, i]).filter(([nd]) => nd.n).map(([nd, i]) => {
    const c = Math.cos(nd.phi), s = Math.sin(nd.phi), u = R.D[3 * i] * c - R.D[3 * i + 1] * s, w = R.D[3 * i] * s + R.D[3 * i + 1] * c;
    return [N(i), f4(u * 1000), f4(w * 1000), f4(R.D[3 * i + 2])];
  }));
  h += '<h3>8. Stabendschnittgrößen</h3>' + tbl(['Stab', 'N_a', 'V_a', 'M_a', 'N_b', 'V_b', 'M_b'], bars.map(({ j }) => { const bv = sysBarVals(R, j), a = bv.at(0), b = bv.at(bv.L); return [j + 1, ...[a.N, a.V, a.M, b.N, b.V, b.M].map(fmtKN)]; }));
  const rr = []; for (const r of R.reac) { if (r.V != null) rr.push([r.name + '_V', fmtKN(r.V) + ' kN']); if (r.H != null) rr.push([r.name + '_H', fmtKN(r.H) + ' kN']); if (r.M != null) rr.push(['M_' + r.name, fmtKN(r.M) + ' kNm']); }
  for (const f of R.springs) rr.push([(f.k === 'φ' ? 'M_F,' : 'F_F,') + f.name, fmtKN(f.F) + (f.k === 'φ' ? ' kNm' : ' kN')]);
  h += '<h3>9. Auflager- und Federkräfte</h3><p>V nach oben, H nach rechts positiv.</p>' + tbl(['Größe', 'Wert'], rr);
  let sH = R.sumF[0], sV = -R.sumF[1];
  for (const r of R.reac) { sH += r.H || 0; sV += r.V || 0; }
  for (const f of R.springs) { if (f.k === 'x') sH += f.F; if (f.k === 'z') sV += f.F; }
  const ok = v => Math.abs(v) < 1e-6 * Math.max(1, Math.abs(R.sumF[0]) + Math.abs(R.sumF[1])) ? ' ✓' : ' ✗';
  h += `<h3>10. Kontrolle</h3><p>ΣH = ${fmtKN(sH)} kN${ok(sH)} · ΣV = ${fmtKN(sV)} kN${ok(sV)}</p>`;
  if (R.warn.size) h += `<p class="warn">${[...R.warn].map(escHtml).join('<br>')}</p>`;
  $('#protoBody').innerHTML = h; $('#protoDlg').showModal();
}
$('#protoDlg').addEventListener('click', e => {
  const n = e.target.closest('[data-n]')?.dataset.n;
  if (n === 'close') $('#protoDlg').close();
  else if (n === 'copy') navigator.clipboard?.writeText($('#protoBody').innerText).then(() => toast('Rechenweg kopiert.'), () => toast('Kopieren ging nicht.'));
});
/* ---- Knoten genau positionieren (x/z in m im Maßstab der Bemaßung, bezogen auf einen anderen Knoten) ---- */
let ndCtx = null;
function sysScale(p, sy) {
  const d = p.items.find(i => i.kind === 'dim' && !i.ang && !i.rad && i.ln && i.ln.some(l => l && l[0] === sy.sk)) || p.items.find(i => i.kind === 'dim' && !i.ang && !i.rad);
  return d ? d.scale || 1 : prefs.dimScale || 50;
}
const fmtM = v => String(+(+v).toFixed(3)).replace('.', ',');
function dirWord(dx, dy) {
  const h = Math.abs(dx) > 1 ? (dx > 0 ? 'rechts' : 'links') : '', v = Math.abs(dy) > 1 ? (dy > 0 ? 'unten' : 'oben') : '';
  return [v, h].filter(Boolean).join(' ') || 'an gleicher Stelle';
}
function openNodeDlg(p, id, k) {
  const sy = p.items.find(i => i.id === id), n = sy && sysNode(sy, k); if (!n) return;
  if (sy.nodes.length < 2) return;
  const sc = sysScale(p, sy), f = 1000 / sc * 72 / 25.4, nbk = new Set(sysNbs(sy, k).map(o => o.k)), D = o => Math.hypot(o.x - n.x, o.y - n.y);
  const others = sy.nodes.filter(o => o.k !== k).sort((a, b) => (nbk.has(b.k) - nbk.has(a.k)) || D(a) - D(b));
  ndCtx = { p, id, k, f };
  $('#ndRef').innerHTML = others.map(o => `<option value="${o.k}">${nbk.has(o.k) ? 'Nachbarknoten' : 'Knoten'} ${dirWord(o.x - n.x, o.y - n.y)} (${fmtM(D(o) / f)} m)</option>`).join('');
  $('#ndScale').textContent = '1:' + fmtScale(sc);
  syncNodeDlg(); $('#nodeDlg').showModal();
}
function syncNodeDlg() {
  const c = ndCtx, sy = c && c.p.items.find(i => i.id === c.id), n = sy && sysNode(sy, c.k), r = sy && sysNode(sy, +$('#ndRef').value);
  if (!n || !r) return;
  $('#ndX').value = fmtM((n.x - r.x) / c.f); $('#ndZ').value = fmtM((n.y - r.y) / c.f);
}
$('#ndRef').addEventListener('change', syncNodeDlg);
$('#nodeDlg').addEventListener('click', e => {
  const b = e.target.closest('[data-nd]'); if (!b) return;
  if (b.dataset.nd === 'ok') {
    const c = ndCtx, vx = plotNum($('#ndX').value.trim() || '0', NaN), vz = plotNum($('#ndZ').value.trim() || '0', NaN);
    if (!Number.isFinite(vx) || !Number.isFinite(vz)) { toast('Bitte Zahlen eingeben (z. B. 2,5 oder -3).'); return; }
    const rk = +$('#ndRef').value;
    if (c) sysEdit(c.p, c.id, s => {
      const n = sysNode(s, c.k), r = sysNode(s, rk); if (!n || !r) return false;
      n.x = +(r.x + vx * c.f).toFixed(2); n.y = +(r.y + vz * c.f).toFixed(2);
    });
  }
  ndCtx = null; $('#nodeDlg').close();
});
/* ---- Systeme verbinden ----
   Knoten auf Knoten gezogen: beide werden einer (Lager/Gelenke bleiben erhalten); liegt der andere Knoten in einem anderen
   System, wird dieses übernommen. Verknüpfte Maße und Lasten wandern mit. */
function remapLn(i, fromSk, toSk, fk) {
  if (!linkable(i) || !i.ln || !i.ln.some(l => l && l[0] === fromSk)) return i;
  return { ...i, ln: i.ln.map(l => l && l[0] === fromSk ? (l.length > 3 ? [toSk, fk(l[1]), fk(l[2]), l[3]] : [toSk, fk(l[1])]) : l) };
}
function sysAbsorb(items, A, B) {
  const off = Math.max(0, ...A.nodes.map(n => n.k)), ns = structuredClone(A);
  ns.nodes.push(...B.nodes.map(n => ({ ...structuredClone(n), k: n.k + off })));
  ns.bars.push(...B.bars.map(([a, b, ...r]) => [a + off, b + off, ...r]));
  return { items: items.filter(i => i !== B).map(i => i === A ? ns : remapLn(i, B.sk, A.sk, k => k + off)), sy: ns, off };
}
function sysFuse(items, sy, k1, k2) {
  const ns = structuredClone(sy), a = sysNode(ns, k1), b = sysNode(ns, k2); if (!a || !b) return items;
  b.sup = b.sup || a.sup || null;
  for (const f of ['hinge', 'nj', 'qj', 'ss', 'rot']) if (a[f] != null && b[f] == null) b[f] = a[f];
  const seen = new Set();
  ns.bars = ns.bars.map(([x, y, ...r]) => [x === k1 ? k2 : x, y === k1 ? k2 : y, ...r]).filter(([x, y]) => {
    const key = Math.min(x, y) + '_' + Math.max(x, y); if (x === y || seen.has(key)) return false; seen.add(key); return true;
  });
  ns.nodes = ns.nodes.filter(o => o.k !== k1);
  return items.map(i => i === sy ? ns : remapLn(i, sy.sk, sy.sk, k => k === k1 ? k2 : k));
}
function sysJoinAt(p, id, k) {
  const sy = p.items.find(i => i.id === id), n = sy && sysNode(sy, k); if (!n) return false;
  const near = o => Math.abs(o.x - n.x) < 0.6 && Math.abs(o.y - n.y) < 0.6;
  const twin = sy.nodes.find(o => o.k !== k && near(o));
  if (twin) { p.items = sysFuse(p.items, sy, k, twin.k); return true; }
  const other = p.items.find(i => i.t === 'sys' && i !== sy && i.nodes.some(near)); if (!other) return false;
  const r = sysAbsorb(p.items, sy, other), t2 = r.sy.nodes.find(o => o.k !== k && near(o));
  p.items = t2 ? sysFuse(r.items, r.sy, k, t2.k) : r.items;
  return true;
}
/* ---- Stab-Werkzeug: frei von Punkt zu Punkt; Enden rasten an Knoten oder auf Balken ein und verbinden sich ---- */
// Raster (prefs.sysGrid in m, im Maßstab der Bemaßung); 0 = aus
const sysGridPt = () => prefs.sysGridOn ? (prefs.sysGrid || 0.25) * 1000 / (prefs.dimScale || 50) * 72 / 25.4 : 0;
function gridSnap(x, y) {
  const g = sysGridPt(); if (!(g > 1)) return null;
  return [+(Math.round(x / g) * g).toFixed(2), +(Math.round(y / g) * g).toFixed(2)];
}
function drawGrid(ctx, a, x, y) {
  const g = sysGridPt(); if (!(g > 1) || g * a.k < 4) return;
  const R = Math.min(12, Math.ceil(120 / (g * a.k))) * g, x0 = Math.round((x - R) / g) * g, y0 = Math.round((y - R) / g) * g;
  ctx.save(); ctx.fillStyle = 'rgba(37,99,235,.45)';
  for (let gx = x0; gx <= x + R; gx += g) for (let gy = y0; gy <= y + R; gy += g) ctx.fillRect(gx - 1 / a.k, gy - 1 / a.k, 2 / a.k, 2 / a.k);
  ctx.restore();
}
function barFang(a, x, y) {
  let best = null, bd = 14 / a.k;
  for (const it of a.p.items) if (it.t === 'sys') for (const n of it.nodes) { const d = Math.hypot(n.x - x, n.y - y); if (d < bd) { bd = d; best = [n.x, n.y, true]; } }
  if (best) return best;
  for (const it of a.p.items) if (it.t === 'sys') {
    const h = sysBarAt(it, x, y, 10 / a.k); if (!h || h.t < 0.001 || h.t > 0.999) continue;
    const [k1, k2] = it.bars[h.j], A = sysNode(it, k1), B = sysNode(it, k2);
    return [A.x + (B.x - A.x) * h.t, A.y + (B.y - A.y) * h.t, true];
  }
  const f = fangAt(a, x, y); if (f[2]) return [f[0], f[1], 'fang'];
  const g = gridSnap(x, y); return g ? [g[0], g[1], 'grid'] : f;
}
/* Stabende: 1. vorhandener Knoten/Stab, 2. Richtung 0°/45°/90° (Länge in Rastpunkt-Schritten bzw. bis zur Höhe/Weite
   eines Fangpunkts), 3. Rastpunkt, 4. Fangpunkt, sonst frei. Rückgabe [x, y, eingerastet an Punkt] */
function barEnd(a, x1, y1, x, y) {
  const f0 = barFang(a, x, y); if (f0[2] === true) return [f0[0], f0[1], true];
  const g = sysGridPt(), an = Math.atan2(y - y1, x - x1), st = Math.PI / 4, r = Math.round(an / st) * st;
  if (snapOK('angle') && Math.hypot(x - x1, y - y1) * a.k > 8 && Math.abs(an - r) < 0.1) {
    const c = Math.cos(r), s = Math.sin(r); let t = (x - x1) * c + (y - y1) * s;
    if (g > 1) t = Math.round(t / g) * g;
    else { const f = fangAt(a, x, y); if (f[2]) { const fa = Math.atan2(f[1] - y1, f[0] - x1); if (Math.abs(fa - r) < 1e-4) return [f[0], f[1], true]; const o = orthoFix(x1, y1, f[0], f[1]); if (o) return [o[0], o[1], false]; } }
    return [x1 + t * c, y1 + t * s, false];
  }
  if (g > 1) { const q = gridSnap(x, y); return [q[0], q[1], false]; }
  return f0[2] ? [f0[0], f0[1], true] : [x, y, false];
}
/* Stab fast senkrecht/waagrecht/45° zu einem Fang- oder Rasterpunkt: Richtung exakt halten,
   vom Fangpunkt nur die Höhe (senkrecht) bzw. die Weite (waagrecht) übernehmen – wie die Ortho-Sperre im CAD */
function orthoFix(x1, y1, fx, fy) {
  if (!snapOK('angle')) return null;
  const a = Math.atan2(fy - y1, fx - x1), s = Math.PI / 4, r = Math.round(a / s) * s, da = Math.abs(a - r);
  if (da < 1e-6 || da > 0.07) return null;
  const c = Math.cos(r), sn = Math.sin(r);
  if (Math.abs(sn) < 1e-9) return [fx, y1];
  if (Math.abs(c) < 1e-9) return [x1, fy];
  const t = (fx - x1) * c + (fy - y1) * sn; return [x1 + t * c, y1 + t * sn];
}
function sysAddBar(p, P1, P2) {
  let items = p.items;
  const cur = id => items.find(i => i.id === id), R = v => +v.toFixed(2);
  const find = pt => {
    for (const sy of items) if (sy.t === 'sys') { const n = sy.nodes.find(o => Math.abs(o.x - pt[0]) < 0.6 && Math.abs(o.y - pt[1]) < 0.6); if (n) return { id: sy.id, k: n.k }; }
    for (const sy of items) if (sy.t === 'sys') {
      const h = sysBarAt(sy, pt[0], pt[1], 0.8); if (!h || h.t < 0.001 || h.t > 0.999) continue;
      const ns = structuredClone(sy), [a, b] = ns.bars[h.j], nk = sysNewK(ns);
      ns.nodes.push({ k: nk, x: R(pt[0]), y: R(pt[1]), sup: null }); ns.bars.splice(h.j, 1, [a, nk, ...ns.bars[h.j].slice(2)], [nk, b]);
      items = items.map(i => i === sy ? ns : i); return { id: ns.id, k: nk };
    }
    return null;
  };
  let e1 = find(P1), e2 = find(P2);
  if (e1 && e2 && e1.id !== e2.id) { const r = sysAbsorb(items, cur(e1.id), cur(e2.id)); items = r.items; e2 = { id: r.sy.id, k: e2.k + r.off }; }
  const sy = cur((e1 || e2)?.id);
  if (!sy) {
    const s = prefs.sizes.stamp || 32;
    items = [...items, { t: 'sys', id: uid(), sk: uid(), s, color: prefs.color, nodes: [{ k: 1, x: R(P1[0]), y: R(P1[1]), sup: null }, { k: 2, x: R(P2[0]), y: R(P2[1]), sup: null }], bars: [[1, 2]] }];
  } else {
    const ns = structuredClone(sy), add = pt => { const nk = sysNewK(ns); ns.nodes.push({ k: nk, x: R(pt[0]), y: R(pt[1]), sup: null }); return nk; };
    const k1 = e1 ? e1.k : add(P1), k2 = e2 ? e2.k : add(P2);
    if (k1 === k2 || ns.bars.some(([a, b]) => (a === k1 && b === k2) || (a === k2 && b === k1))) return false;
    ns.bars.push([k1, k2]); items = items.map(i => i === sy ? ns : i);
  }
  p.items = items; refreshPage(p);
  return true;
}
/* Stahlbauprofile: Querschnitte, Mitte bei (0|0), Einheit = Stempelgröße s (Proportionen typischer Walzprofile) */
const STAHL_PROFILES = [
  { id: 'ipe', title: 'IPE' }, { id: 'hea', title: 'HEA' }, { id: 'heb', title: 'HEB' }, { id: 'upn', title: 'U (UPN)' },
  { id: 'l', title: 'L gleichschenklig' }, { id: 'lu', title: 'L ungleichschenklig' }, { id: 't', title: 'T' }, { id: 'z', title: 'Z' },
  { id: 'rhs', title: 'Rechteckrohr' }, { id: 'shs', title: 'Quadratrohr' }, { id: 'chs', title: 'Rundrohr' },
  { id: 'rd', title: 'Rundstahl' }, { id: 'fl', title: 'Flachstahl' }
];
function profileItems(id, s, color) {
  const thin = Math.max(1, s * 0.035), out = [];
  const P = pts => out.push({ t: 'shape', id: uid(), kind: 'poly', pts: pts.map(([x, y]) => [+(x * s).toFixed(2), +(y * s).toFixed(2)]), color, size: thin, fill: fillFor(color, 1), fillMode: 1 });
  const E = (r, white) => out.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: -r * s, y1: -r * s, x2: r * s, y2: r * s, color, size: thin, fill: white ? '#ffffff' : fillFor(color, 1), fillMode: white ? 2 : 1 });
  const R = (w, h, white) => out.push({ t: 'shape', id: uid(), kind: 'rect', x1: -w / 2 * s, y1: -h / 2 * s, x2: w / 2 * s, y2: h / 2 * s, color, size: thin, fill: white ? '#ffffff' : fillFor(color, 1), fillMode: white ? 2 : 1 });
  // Doppel-T: Höhe h, Breite b, Stegdicke tw, Flanschdicke tf
  const I = (h, b, tw, tf) => { const H = h / 2, B = b / 2, W = tw / 2;
    P([[-B, -H], [B, -H], [B, -H + tf], [W, -H + tf], [W, H - tf], [B, H - tf], [B, H], [-B, H], [-B, H - tf], [-W, H - tf], [-W, -H + tf], [-B, -H + tf]]); };
  switch (id) {
    case 'ipe': I(1.4, 0.7, 0.07, 0.11); break;
    case 'hea': I(1.15, 1.2, 0.09, 0.14); break;
    case 'heb': I(1.2, 1.2, 0.11, 0.18); break;
    case 'upn': { const H = 0.7, b = 0.55, tw = 0.1, tf = 0.14, x0 = -b / 2;
      P([[x0, -H], [x0 + b, -H], [x0 + b, -H + tf * 0.8], [x0 + tw, -H + tf * 1.15], [x0 + tw, H - tf * 1.15], [x0 + b, H - tf * 0.8], [x0 + b, H], [x0, H]]); break; }
    case 'l': { const a = 1, t = 0.13, o = -a / 2; P([[o, o], [o + t, o], [o + t, o + a - t], [o + a, o + a - t], [o + a, o + a], [o, o + a]]); break; }
    case 'lu': { const a = 1.2, c = 0.8, t = 0.12, ox = -c / 2, oy = -a / 2; P([[ox, oy], [ox + t, oy], [ox + t, oy + a - t], [ox + c, oy + a - t], [ox + c, oy + a], [ox, oy + a]]); break; }
    case 't': { const b = 1, h = 1, t = 0.13, B = b / 2, H = h / 2, W = t / 2; P([[-B, -H], [B, -H], [B, -H + t], [W, -H + t], [W, H], [-W, H], [-W, -H + t], [-B, -H + t]]); break; }
    case 'z': { const H = 0.7, b = 0.5, t = 0.11, W = t / 2;
      P([[-b, -H], [W, -H], [W, H - t], [b, H - t], [b, H], [-W, H], [-W, -H + t], [-b, -H + t]]); break; }
    case 'rhs': R(1.4, 0.85); R(1.4 - 0.2, 0.85 - 0.2, true); break;
    case 'shs': R(1, 1); R(0.8, 0.8, true); break;
    case 'chs': E(0.6); E(0.5, true); break;
    case 'rd': E(0.45); break;
    case 'fl': R(1.3, 0.22); break;
  }
  return out;
}
/* Mathe: Koordinatensysteme. Ursprung bzw. Mittelpunkt bei (0|0), Einheit = Stempelgröße s */
const MATHE_STAMPS = [
  { id: 'k2', title: '2D-Koordinatensystem' }, { id: 'k2q', title: '2D, 1. Quadrant' }, { id: 'k2g', title: '2D mit Gitter' },
  { id: 'k3', title: '3D-Koordinatensystem' }, { id: 'k3r', title: '3D (rechtwinklig, Raum)' },
  { id: 'pol', title: 'Polarkoordinaten' }, { id: 'polp', title: 'Polar mit Punkt (r, φ)' }
];
function matheItems(id, s, color) {
  const thin = Math.max(0.8, s * 0.025), mid = Math.max(1.1, s * 0.04), out = [], fs = Math.max(8, s * 0.32);
  const L = (pts, w = thin, dash) => { const it = stampLine(pts.map(([x, y]) => [x * s, y * s]), color, w); if (dash) it.dash = true; out.push(it); };
  const A = (x1, y1, x2, y2) => out.push({ t: 'shape', id: uid(), kind: 'arrow', x1: x1 * s, y1: y1 * s, x2: x2 * s, y2: y2 * s, color, size: mid, hf: 'fill', hs: 0 });
  const T = (text, x, y, italic = true) => { const w = text.length * fs * 0.62 + fs * 0.4; out.push({ t: 'text', id: uid(), x: x * s - w / 2, y: y * s - fs * 0.68, w, text, size: +fs.toFixed(1), color, bold: false, font: italic ? 'serif' : 'sans' }); };
  const C = (r, dash) => out.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: -r * s, y1: -r * s, x2: r * s, y2: r * s, color, size: thin, ...(dash ? { dash: true } : {}) });
  const ticksX = (a, b, step = 0.5, t = 0.06) => { for (let x = a; x <= b + 1e-6; x += step) if (Math.abs(x) > 1e-6) L([[x, -t], [x, t]]); };
  const ticksY = (a, b, step = 0.5, t = 0.06) => { for (let y = a; y <= b + 1e-6; y += step) if (Math.abs(y) > 1e-6) L([[-t, y], [t, y]]); };
  switch (id) {
    case 'k2': case 'k2g': {
      if (id === 'k2g') { for (let v = -2; v <= 2 + 1e-6; v += 0.5) if (Math.abs(v) > 1e-6) { L([[v, -2], [v, 2]], thin * 0.7, true); L([[-2, v], [2, v]], thin * 0.7, true); } }
      A(-2.2, 0, 2.3, 0); A(0, 2.2, 0, -2.3); ticksX(-2, 2); ticksY(-2, 2);
      T('x', 2.3, 0.3); T('y', 0.28, -2.3); T('0', -0.2, 0.25, false); T('1', 1, 0.28, false); T('1', -0.22, -1, false);
      break;
    }
    case 'k2q': A(-0.15, 0, 3.2, 0); A(0, 0.15, 0, -3.2); ticksX(0.5, 3); ticksY(-3, -0.5);
      T('x', 3.2, 0.3); T('y', 0.28, -3.2); T('0', -0.2, 0.25, false); T('1', 1, 0.28, false); T('1', -0.22, -1, false); break;
    case 'k3': {
      // Schrägbild: x schräg nach vorn-unten (45°, verkürzt), y nach rechts, z nach oben
      A(0, 0, 2.4, 0); A(0, 0, 0, -2.4); A(0, 0, -1.3, 1.3);
      L([[0, 0], [-1.6, 0]], thin, true); L([[0, 0], [0, 1.4]], thin, true); L([[0, 0], [0.9, -0.9]], thin, true);
      for (let k = 0.5; k <= 2 + 1e-6; k += 0.5) { L([[k, -0.06], [k, 0.06]]); L([[-0.06, -k], [0.06, -k]]); }
      for (let k = 0.5; k <= 1.75; k += 0.5) { const d = k * 0.71 * 0.71; L([[-d - 0.05, d - 0.05], [-d + 0.05, d + 0.05]]); }
      T('x', -1.45, 1.6); T('y', 2.45, 0.3); T('z', 0.28, -2.4); T('0', 0.2, 0.25, false);
      break;
    }
    case 'k3r': {
      // Raumecke: z oben, y rechts, x nach vorn-links (wie in vielen Schulbüchern)
      A(0, 0, 2.3, 0.55); A(0, 0, 0, -2.4); A(0, 0, -1.9, 0.75);
      T('x', -2.05, 1.05); T('y', 2.45, 0.85); T('z', 0.28, -2.4); T('0', 0.2, -0.25, false);
      break;
    }
    case 'pol': case 'polp': {
      for (const r of [0.5, 1, 1.5, 2]) C(r, r !== 2);
      for (let a = 0; a < 360; a += 30) { const t = a * Math.PI / 180; L([[0, 0], [2 * Math.cos(t), -2 * Math.sin(t)]], thin * 0.8, a % 90 !== 0); }
      A(0, 0, 2.35, 0);
      for (const [a, lab] of [[0, '0°'], [90, '90°'], [180, '180°'], [270, '270°']]) {
        const t = a * Math.PI / 180, r = 2.35; T(lab, r * Math.cos(t) + (a === 0 ? 0.15 : 0), -r * Math.sin(t) + (a === 0 ? -0.25 : 0), false);
      }
      for (const r of [1, 2]) T(String(r), r - 0.12, 0.22, false);
      if (id === 'polp') {
        const t = 50 * Math.PI / 180, r = 1.6, px = r * Math.cos(t), py = -r * Math.sin(t);
        L([[0, 0], [px, py]], mid);
        out.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: (px - 0.07) * s, y1: (py - 0.07) * s, x2: (px + 0.07) * s, y2: (py + 0.07) * s, color, size: thin, fill: color, fillMode: 2 });
        L(arcPts(0, 0, 0.6, 0, -t, 16), mid);
        T('r', px / 2 - 0.15, py / 2 - 0.12); T('φ', 0.75, -0.3); T('P', px + 0.2, py - 0.15);
      }
      break;
    }
  }
  return out;
}
/* Flussdiagramm-Symbole nach der yEd-Palette „Flowchart“. Mitte bei (0|0), Breite 2s, Höhe s */
const FLUSS_SHAPES = [
  { id: 'process', title: 'Prozess' }, { id: 'decision', title: 'Entscheidung' }, { id: 'terminator', title: 'Start / Ende' },
  { id: 'data', title: 'Daten (Ein-/Ausgabe)' }, { id: 'predefined', title: 'Unterprogramm' }, { id: 'document', title: 'Dokument' },
  { id: 'multidoc', title: 'Mehrere Dokumente' }, { id: 'manualInput', title: 'Manuelle Eingabe' }, { id: 'manualOp', title: 'Manuelle Tätigkeit' },
  { id: 'preparation', title: 'Vorbereitung' }, { id: 'display', title: 'Anzeige' }, { id: 'delay', title: 'Verzögerung' },
  { id: 'loopLimit', title: 'Schleifengrenze' }, { id: 'connector', title: 'Verbinder' }, { id: 'offPage', title: 'Seitenverweis' },
  { id: 'database', title: 'Datenbank' }, { id: 'storedData', title: 'Gespeicherte Daten' }, { id: 'internal', title: 'Interner Speicher' },
  { id: 'card', title: 'Karte' }, { id: 'tape', title: 'Lochstreifen' }, { id: 'merge', title: 'Zusammenführen' },
  { id: 'extract', title: 'Extrahieren' }, { id: 'sort', title: 'Sortieren' }, { id: 'collate', title: 'Zusammenstellen' },
  { id: 'sum', title: 'Summierung' }, { id: 'or', title: 'Oder' }, { id: 'annotation', title: 'Anmerkung' }
];
function flussItems(id, s, color) {
  const lw = Math.max(1.1, s * 0.045), out = [];
  const sc = pts => pts.map(([x, y]) => [+(x * s).toFixed(2), +(y * s).toFixed(2)]);
  const P = (pts, white) => out.push({ t: 'shape', id: uid(), kind: 'poly', pts: sc(pts), color, size: lw, ...(white ? { fill: '#ffffff', fillMode: 2 } : {}) });
  const L = pts => out.push(stampLine(sc(pts), color, lw));
  const E = (cx, cy, rx, ry) => out.push({ t: 'shape', id: uid(), kind: 'ellipse', x1: (cx - rx) * s, y1: (cy - ry) * s, x2: (cx + rx) * s, y2: (cy + ry) * s, color, size: lw });
  const arc = (cx, cy, rx, ry, a0, a1, n = 18) => Array.from({ length: n + 1 }, (_, i) => { const t = (a0 + (a1 - a0) * i / n) * Math.PI / 180; return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)]; });
  const wave = (x0, x1, y, amp, n = 24) => Array.from({ length: n + 1 }, (_, i) => { const x = x0 + (x1 - x0) * i / n; return [x, y + amp * Math.sin(Math.PI * x)]; });
  const doc = (dx, dy, white) => P([[-1 + dx, -0.5 + dy], [1 + dx, -0.5 + dy], ...wave(1, -1, 0.36, 0.12).map(([x, y]) => [x + dx, y + dy])], white);
  switch (id) {
    case 'process': P([[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]]); break;
    case 'decision': P([[0, -0.6], [1, 0], [0, 0.6], [-1, 0]]); break;
    case 'terminator': P([...arc(0.5, 0, 0.5, 0.5, -90, 90), ...arc(-0.5, 0, 0.5, 0.5, 90, 270)]); break;
    case 'data': P([[-0.75, -0.5], [1, -0.5], [0.75, 0.5], [-1, 0.5]]); break;
    case 'predefined': P([[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]]); L([[-0.85, -0.5], [-0.85, 0.5]]); L([[0.85, -0.5], [0.85, 0.5]]); break;
    case 'document': doc(0, 0); break;
    case 'multidoc': doc(0.16, -0.16, true); doc(0.08, -0.08, true); doc(0, 0, true); break;
    case 'manualInput': P([[-1, -0.2], [1, -0.5], [1, 0.5], [-1, 0.5]]); break;
    case 'manualOp': P([[-1, -0.5], [1, -0.5], [0.75, 0.5], [-0.75, 0.5]]); break;
    case 'preparation': P([[-1, 0], [-0.75, -0.5], [0.75, -0.5], [1, 0], [0.75, 0.5], [-0.75, 0.5]]); break;
    case 'display': P([[-1, 0], [-0.7, -0.5], [0.6, -0.5], ...arc(0.6, 0, 0.4, 0.5, -90, 90).slice(1, -1), [0.6, 0.5], [-0.7, 0.5]]); break;
    case 'delay': P([[-1, -0.5], [0.5, -0.5], ...arc(0.5, 0, 0.5, 0.5, -90, 90).slice(1, -1), [0.5, 0.5], [-1, 0.5]]); break;
    case 'loopLimit': P([[-0.8, -0.5], [0.8, -0.5], [1, -0.3], [1, 0.5], [-1, 0.5], [-1, -0.3]]); break;
    case 'connector': E(0, 0, 0.4, 0.4); break;
    case 'offPage': P([[-0.6, -0.5], [0.6, -0.5], [0.6, 0.15], [0, 0.6], [-0.6, 0.15]]); break;
    case 'database': P([...arc(0, -0.4, 0.7, 0.15, 180, 360), [0.7, 0.4], ...arc(0, 0.4, 0.7, 0.15, 0, 180).slice(1), [-0.7, -0.4]]); L(arc(0, -0.4, 0.7, 0.15, 0, 180)); break;
    case 'storedData': P([[-0.8, -0.5], ...arc(1, 0, -0.2, 0.5, -90, 90), [-0.8, 0.5], ...arc(-0.8, 0, 0.2, 0.5, 90, 270).slice(1, -1)]); break;
    case 'internal': P([[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]]); L([[-0.78, -0.5], [-0.78, 0.5]]); L([[-1, -0.28], [1, -0.28]]); break;
    case 'card': P([[-0.75, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5], [-1, -0.25]]); break;
    case 'tape': P([...wave(-1, 1, -0.4, -0.1), ...wave(1, -1, 0.4, -0.1)]); break;
    case 'merge': P([[-0.7, -0.5], [0.7, -0.5], [0, 0.5]]); break;
    case 'extract': P([[0, -0.5], [0.7, 0.5], [-0.7, 0.5]]); break;
    case 'sort': P([[0, -0.6], [0.6, 0], [0, 0.6], [-0.6, 0]]); L([[-0.6, 0], [0.6, 0]]); break;
    case 'collate': P([[-0.5, -0.5], [0.5, -0.5], [0, 0], [0.5, 0.5], [-0.5, 0.5], [0, 0]]); break;
    case 'sum': { E(0, 0, 0.45, 0.45); const d = 0.45 * Math.SQRT1_2; L([[-d, -d], [d, d]]); L([[d, -d], [-d, d]]); break; }
    case 'or': E(0, 0, 0.45, 0.45); L([[-0.45, 0], [0.45, 0]]); L([[0, -0.45], [0, 0.45]]); break;
    case 'annotation': L([[-0.6, -0.5], [-1, -0.5], [-1, 0.5], [-0.6, 0.5]]); break;
  }
  return out;
}
const stampLine = (pts, color, size) => ({ t: 'stroke', id: uid(), tool: 'pen', style: 'shape', color, size, pts: pts.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2), 0.5]) });
const arcPts = (cx, cy, r, a0, a1, n = 24) => Array.from({ length: n + 1 }, (_, i) => { const t = a0 + (a1 - a0) * i / n; return [cx + r * Math.cos(t), cy + r * Math.sin(t)]; });
/* Elemente eines Stempels, Mitte bei (0,0), Höhe etwa s */
function stampItems(id, s, color) {
  const lw = Math.max(1.2, s * 0.09), sc = pts => pts.map(([x, y]) => [x * s, y * s]);
  const deg = Math.PI / 180;
  if (id === 'check') return [stampLine(sc([[-0.42, 0.02], [-0.12, 0.32], [0.45, -0.38]]), color, lw)];
  if (id === 'cross') return [stampLine(sc([[-0.35, -0.35], [0.35, 0.35]]), color, lw), stampLine(sc([[0.35, -0.35], [-0.35, 0.35]]), color, lw)];
  if (id === 'star') {
    const pts = []; for (let i = 0; i < 10; i++) { const r = i % 2 ? 0.21 : 0.52, a = -Math.PI / 2 + i * Math.PI / 5; pts.push([+(r * s * Math.cos(a)).toFixed(2), +(r * s * Math.sin(a) + s * 0.04).toFixed(2)]); }
    return [{ t: 'shape', id: uid(), kind: 'poly', pts, color, size: Math.max(1, s * 0.04), fill: fillFor(color, 2), fillMode: 2 }];
  }
  if (id === 'smile' || id === 'sad') {
    const face = { t: 'shape', id: uid(), kind: 'ellipse', x1: -s / 2, y1: -s / 2, x2: s / 2, y2: s / 2, color, size: Math.max(1, s * 0.06) };
    const eye = x => stampLine([[x * s, -0.13 * s]], color, s * 0.12);
    const mouth = id === 'smile' ? arcPts(0, 0.0 * s, 0.27 * s, 25 * deg, 155 * deg) : arcPts(0, 0.4 * s, 0.27 * s, 205 * deg, 335 * deg);
    return [face, eye(-0.17), eye(0.17), stampLine(mouth, color, Math.max(1, s * 0.07))];
  }
  const fs = s * 0.55, text = id === 'date' ? new Date().toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'Erledigt';
  // Textbreite genau messen, damit Rahmen und Mitte stimmen
  const mc = (stampItems.mc ||= document.createElement('canvas').getContext('2d'));
  mc.font = `700 ${fs}px ${FONT}`;
  const tw = mc.measureText(text).width, h = fs * 1.35;
  const t = { t: 'text', id: uid(), x: -tw / 2, y: -h / 2, w: tw + fs * 0.3, text, size: +fs.toFixed(1), color, bold: true };
  if (id === 'date') return [t];
  const bw = tw / 2 + fs * 0.4;
  return [{ t: 'shape', id: uid(), kind: 'rect', x1: -bw, y1: -h / 2 - fs * 0.1, x2: bw, y2: h / 2 + fs * 0.1, color, size: Math.max(1, fs * 0.1) }, t];
}
const customStamps = () => { try { return JSON.parse(localStorage.getItem('notizbuch.stamps')) || []; } catch { return []; } };
function saveCustomStamps(list) {
  try { localStorage.setItem('notizbuch.stamps', JSON.stringify(list)); return true; }
  catch { toast('Zu wenig Platz für weitere eigene Stempel. Lösche einen alten Stempel (×).'); return false; }
}
// Kopierte Fluss-Objekte bekommen eine neue Gruppen-Kennung (sonst würden Original und Kopie zusammen markiert)
function regroup(items) {
  const m = new Map(), sk = new Map(items.filter(i => i.t === 'sys').map(i => [i.sk, uid()]));
  return items.map(i => {
    if (i.fg) i = { ...i, fg: m.get(i.fg) || (m.set(i.fg, uid()), m.get(i.fg)) };
    if (i.t === 'sys') i = { ...i, sk: sk.get(i.sk) };
    if (i.ln) { const ln = i.ln.map(l => l && sk.has(l[0]) ? [sk.get(l[0]), ...l.slice(1)] : null); i = { ...i, ln }; if (!ln[0] && !ln[1]) delete i.ln; }
    return i;
  });
}
/* Stempel an (x, y) als neue Elemente */
function stampAt(x, y) {
  const sel = prefs.stamp || 'check';
  let items;
  if (sel.startsWith('c:')) {
    const cs = customStamps().find(c => c.id === sel.slice(2)); if (!cs) return [];
    items = regroup(cs.items.map(i => ({ ...i, id: uid() })));
  } else if (sel.startsWith('f:')) {
    const g = uid(), s = prefs.sizes.stamp || 32, k = sel.slice(2);
    items = flussItems(k, s, prefs.color).map(i => ({ ...i, fg: g, fk: k, fs: s }));   // ein Fluss-Objekt = eine Gruppe
  }
  else if (sel.startsWith('m:')) items = matheItems(sel.slice(2), prefs.sizes.stamp || 32, prefs.color);
  else if (sel.startsWith('p:')) items = profileItems(sel.slice(2), prefs.sizes.stamp || 32, prefs.color);
  else if (sel.startsWith('s:')) { const sy = sysFromStamp(sel.slice(2), prefs.sizes.stamp || 32, prefs.color) || loadFromStamp(sel.slice(2), prefs.sizes.stamp || 32, prefs.color); items = sy ? [sy] : statikItems(sel.slice(2), prefs.sizes.stamp || 32, prefs.color); if (!sy) { const f = forceFromStamp(sel.slice(2), prefs.sizes.stamp || 32, prefs.color); if (f) items = [f]; } }
  else items = stampItems(sel, prefs.sizes.stamp || 32, prefs.color);
  return items.map(i => ({ ...xform(i, (a, b) => [a + x, b + y], 1), id: i.id }));
}
// Streckenlast auf einen Balken getippt: spannt genau zwischen dessen Knoten und hängt an ihnen
function stampItemsAt(a) { return stampAt(a.x, a.y).map(i => i.t === 'load' ? loadSnap(a, i) : i.t === 'force' ? forceSnap(a, i) : i); }
// Einzellast/Moment: Spitze rastet an Knoten (bevorzugt) oder auf einem Balken ein
function forceSnap(a, it) {
  let best = null, bd = 22 / a.k;
  for (const sy of a.p.items) if (sy.t === 'sys') for (const n of sy.nodes) { const d = Math.hypot(n.x - it.x1, n.y - it.y1); if (d < bd) { bd = d; best = [n.x, n.y]; } }
  if (!best) for (const sy of a.p.items) if (sy.t === 'sys') {
    const h = sysBarAt(sy, it.x1, it.y1, 22 / a.k); if (!h) continue;
    const A = sysNode(sy, sy.bars[h.j][0]), B = sysNode(sy, sy.bars[h.j][1]); best = [+(A.x + (B.x - A.x) * h.t).toFixed(2), +(A.y + (B.y - A.y) * h.t).toFixed(2)]; break;
  }
  return best ? { ...it, x1: best[0], y1: best[1] } : it;
}
function loadSnap(a, it) {
  for (const sy of [...a.p.items].reverse()) {
    if (sy.t !== 'sys') continue;
    const hb = sysBarAt(sy, a.x, a.y, 22 / a.k); if (!hb) continue;
    let A = sysNode(sy, sy.bars[hb.j][0]), B = sysNode(sy, sy.bars[hb.j][1]);
    if (B.x < A.x - 0.5 || (Math.abs(B.x - A.x) <= 0.5 && B.y < A.y)) [A, B] = [B, A];
    return { ...it, x1: A.x, y1: A.y, x2: B.x, y2: B.y, ln: [[sy.sk, A.k], [sy.sk, B.k]] };
  }
  return it;
}
function stampPreview(a) {
  const ctx = a.ctx; ctx.clearRect(0, 0, a.p.w, a.p.h);
  ctx.save(); ctx.globalAlpha = 0.55; drawItems(ctx, stampItemsAt(a)); ctx.restore();
}
let sysLoadPick = false;                                           // Last aus der Statik-Seitenleiste: danach Wert abfragen
function placeStamp(a) {
  const items = stampItemsAt(a); if (!items.length) return;
  const pv = sysLoadPick && items.length === 1 && (items[0].t === 'force' || items[0].t === 'load') ? numIn(prefs.ssVal) : null;
  if (Number.isFinite(pv)) { const v = String(pv).replace('.', ','), it = items[0]; it.lbl = it.t === 'load' ? `q = ${v} kN/m` : it.kind === 'F' ? `F = ${v} kN` : `M = ${v} kNm`; }
  a.p.items.push(...items);
  if (items.some(i => i.t === 'text')) refreshPage(a.p); else drawAdded(a.pe, a.p, items);
  commit(a.p, a.before);
  const it0 = items.length === 1 ? a.p.items.find(i => i.id === items[0].id) : null, ld = it0 && (it0.t === 'force' || it0.t === 'load') && it0.ln ? it0 : null;
  if (sysLoadPick && ld) {
    sysLoadPick = false; const p = a.p, id = ld.id;
    setTool('lasso'); setSel({ p, ids: new Set([id]) });
    if (Number.isFinite(pv)) { toast(`${ld.lbl} eingefügt – Richtung/Form ändern: Last antippen → „Kraft ▾“.`, 3000); return; }
    requestAnimationFrame(() => { const it = p.items.find(i => i.id === id), btn = document.querySelector('.selbar [data-a="loadform"]'); if (!it || !btn) return; it.t === 'force' ? openForceForm(p, it, btn) : openLoadForm(p, it, btn); const inp = $('#sysLbl'); if (inp) { inp.focus(); inp.select(); } });
    return;
  }
  navigator.vibrate?.(8);
  if (items[0].fg) showFlowKnobs(a.p, items[0].fg);             // Fluss-Objekt: Pfeil-Griffe zum Weiterziehen
}
/* ---- Flussdiagramm: an einem Objekt einen Pfeil herausziehen → neues Objekt am Pfeilende ----
   Die Griffe erscheinen nach dem Stempeln und wenn ein Fluss-Objekt markiert ist. Antippen = Objekt in diese Richtung. */
let flowKnobs = null;                                              // { pid, fg }
const groupItems = (p, fg) => p.items.filter(i => i.fg === fg);
function hideFlowKnobs() { document.querySelectorAll('.flowknobs').forEach(n => n.remove()); flowKnobs = null; }
function showFlowKnobs(p, fg) {
  document.querySelectorAll('.flowknobs').forEach(n => n.remove());
  const its = groupItems(p, fg); if (!its.length) { flowKnobs = null; return; }
  flowKnobs = { pid: p.id, fg };
  const b = unionBox(its.map(bbox)), sc = scale(), off = S.sel ? 40 : 22, el = document.createElement('div');
  el.className = 'flowknobs';
  const pos = { r: [b.x + b.w, b.y + b.h / 2, off, 0], l: [b.x, b.y + b.h / 2, -off, 0], b: [b.x + b.w / 2, b.y + b.h, 0, off], t: [b.x + b.w / 2, b.y, 0, -off] };
  const ARR = { r: 'M5 12h12M13 7l5 5-5 5', l: 'M19 12H7M11 7l-5 5 5 5', b: 'M12 5v12M7 13l5 5 5-5', t: 'M12 19V7M7 11l5-5 5 5' };
  el.innerHTML = Object.entries(pos).map(([d, [x, y, dx, dy]]) => `<div class="fk" data-dir="${d}" title="Pfeil ziehen oder antippen: nächstes Objekt" style="left:${(x * sc + dx).toFixed(1)}px;top:${(y * sc + dy).toFixed(1)}px"><svg viewBox="0 0 24 24"><path d="${ARR[d]}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`).join('');
  pageEls.get(p.id).el.appendChild(el);
  let drag = null;
  el.addEventListener('pointerdown', e => {
    const k = e.target.closest('.fk'); if (!k) return;
    e.stopPropagation(); e.preventDefault();
    const pe = pageEls.get(p.id), r = pe.el.getBoundingClientRect(), kk = r.width / p.w, d = k.dataset.dir;
    const src = { r: [b.x + b.w, b.y + b.h / 2], l: [b.x, b.y + b.h / 2], b: [b.x + b.w / 2, b.y + b.h], t: [b.x + b.w / 2, b.y] }[d];
    drag = { d, src, r, k: kk, pe, ctx: prepLive(pe, p), x0: e.clientX, y0: e.clientY, end: null, id: e.pointerId };
    try { k.setPointerCapture(e.pointerId); } catch {}
  });
  el.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = (e.clientX - drag.r.left) / drag.k, y = (e.clientY - drag.r.top) / drag.k;
    const [ex, ey] = snapLine(drag.src[0], drag.src[1], x, y); drag.end = [ex, ey];
    const ctx = drag.ctx; ctx.clearRect(0, 0, p.w, p.h);
    drawShape(ctx, { t: 'shape', kind: 'arrow', x1: drag.src[0], y1: drag.src[1], x2: ex, y2: ey, color: '#e0337a', size: 1.6, hf: flowHf(), hs: flowHs() });
  });
  const end = e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dd = drag; drag = null; clearLive(dd.pe);
    const s = its[0].fs || prefs.sizes.stamp || 32, gap = s * 1.3, dir = { r: [1, 0], l: [-1, 0], b: [0, 1], t: [0, -1] }[dd.d];
    const moved = Math.hypot(e.clientX - dd.x0, e.clientY - dd.y0) > 12;
    const endPt = moved && dd.end ? dd.end : [dd.src[0] + dir[0] * gap, dd.src[1] + dir[1] * gap];
    if (e.type === 'pointercancel') return;
    openFlowPop(p, fg, dd.src, endPt, e.clientX, e.clientY);
  };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
}
let flowCtx = null;
function syncFlowHead() {
  document.querySelectorAll('#flowHead [data-ffh]').forEach(b => b.classList.toggle('active', b.dataset.ffh === flowHf()));
  document.querySelectorAll('#flowHead [data-ffs]').forEach(b => b.classList.toggle('active', +b.dataset.ffs === flowHs()));
}
$('#flowHead').addEventListener('click', e => {
  const b = e.target.closest('[data-ffh],[data-ffs]'); if (!b) return;
  if (b.dataset.ffh) prefs.flowHf = b.dataset.ffh; else prefs.flowHs = +b.dataset.ffs;
  savePrefs(); syncFlowHead();
});
function openFlowPop(p, fg, src, endPt, cx, cy) {
  flowCtx = { p, fg, src, endPt };
  const box = $('#flowGrid');
  if (!box.childElementCount) {
    box.innerHTML = '<button data-fn="" title="Nur den Pfeil"><svg viewBox="0 0 40 24" width="56" height="30"><path d="M4 12h28M26 6l7 6-7 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Nur Pfeil</span></button>';
    for (const st of FLUSS_SHAPES) {
      const b = document.createElement('button'); b.dataset.fn = st.id; b.title = st.title;
      b.appendChild(statikThumb(flussItems(st.id, 20, '#1b1f24'), 56, 32));
      const l = document.createElement('span'); l.textContent = st.title; b.appendChild(l);
      box.appendChild(b);
    }
  }
  let a = document.getElementById('flowAnchor');
  if (!a) { a = document.createElement('div'); a.id = 'flowAnchor'; a.style.cssText = 'position:fixed;width:1px;height:1px;pointer-events:none'; document.body.appendChild(a); }
  a.style.left = cx + 'px'; a.style.top = cy + 'px';
  syncFlowHead();
  showPop($('#flowPop'), a);
}
$('#flowPop').addEventListener('click', e => {
  const b = e.target.closest('[data-fn]'); if (!b || !flowCtx) return;
  hidePops();
  const { p, fg, src, endPt } = flowCtx; flowCtx = null;
  const old = groupItems(p, fg), s = old[0]?.fs || prefs.sizes.stamp || 32, color = old[0]?.color || prefs.color;
  const before = snap(p), lw = Math.max(1.1, s * 0.045), dx = endPt[0] - src[0], dy = endPt[1] - src[1];
  const arrow = { t: 'shape', id: uid(), kind: 'arrow', x1: +src[0].toFixed(2), y1: +src[1].toFixed(2), x2: +endPt[0].toFixed(2), y2: +endPt[1].toFixed(2), color, size: lw, hf: flowHf(), hs: flowHs() };
  const add = [arrow];
  let newFg = null;
  if (b.dataset.fn) {
    // neues Objekt so setzen, dass die Pfeilspitze genau an seiner Kante endet
    const k = b.dataset.fn, g = uid(), raw = flussItems(k, s, color), bb = unionBox(raw.map(bbox));
    const hw = bb.w / 2, hh = bb.h / 2, horiz = Math.abs(dx) >= Math.abs(dy);
    const cx = horiz ? endPt[0] + Math.sign(dx || 1) * hw : endPt[0], cy = horiz ? endPt[1] : endPt[1] + Math.sign(dy || 1) * hh;
    const ox = cx - (bb.x + hw), oy = cy - (bb.y + hh);
    add.push(...raw.map(i => ({ ...xform(i, (x, y) => [x + ox, y + oy], 1), id: i.id, fg: g, fk: k, fs: s })));
    newFg = g;
  }
  p.items.push(...add); refreshPage(p); commit(p, before);
  if (S.sel) setSel(null);
  if (newFg) showFlowKnobs(p, newFg); else hideFlowKnobs();
});
/* Lasso-Auswahl als eigenen Stempel speichern (Mitte = Mitte der Auswahl) */
function saveSelAsStamp() {
  if (!S.sel) return;
  const items = S.sel.p.items.filter(i => S.sel.ids.has(i.id)); if (!items.length) return;
  const b = unionBox(items.map(bbox)), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const list = customStamps();
  if (list.length >= 12) return toast('Es gibt schon 12 eigene Stempel. Lösche zuerst einen (×).');
  const id = uid();
  list.push({ id, items: items.map(i => xform(i, (a, c) => [a - cx, c - cy], 1)) });
  if (!saveCustomStamps(list)) return;
  prefs.stamp = 'c:' + id; savePrefs();
  toast('Als Stempel gespeichert. Zu finden beim Stempel-Werkzeug.');
}
function stampThumb(items) {
  const c = document.createElement('canvas'); c.width = 64; c.height = 48;
  const b = unionBox(items.map(bbox)), k = Math.min(56 / Math.max(1, b.w), 40 / Math.max(1, b.h));
  const ctx = c.getContext('2d'); ctx.setTransform(k, 0, 0, k, 32 - (b.x + b.w / 2) * k, 24 - (b.y + b.h / 2) * k);
  drawItems(ctx, items, () => {});
  return c;
}
function buildStampPop() {
  const box = $('#stampGrid'); box.innerHTML = '';
  for (const s of STAMPS) {
    const b = document.createElement('button');
    b.dataset.stamp = s.id; b.title = s.title; b.textContent = s.label;
    if (s.label.length > 1) b.classList.add('word');
    box.appendChild(b);
  }
  for (const cs of customStamps()) {
    const b = document.createElement('button');
    b.dataset.stamp = 'c:' + cs.id; b.title = 'Eigener Stempel'; b.className = 'custom';
    b.appendChild(stampThumb(cs.items));
    const x = document.createElement('span'); x.className = 'del'; x.textContent = '×'; x.title = 'Stempel löschen'; x.dataset.del = cs.id;
    b.appendChild(x); box.appendChild(b);
  }
  box.querySelectorAll('[data-stamp]').forEach(b => b.classList.toggle('active', b.dataset.stamp === (prefs.stamp || 'check')));
  $('#stampHint').hidden = customStamps().length > 0;
}
function stampLabel() {
  const sel = prefs.stamp || 'check';
  if (sel.startsWith('c:')) return 'Eigener ▾';
  if (/^[spmf]:/.test(sel)) return 'Stempel ▾';
  return (STAMPS.find(s => s.id === sel)?.label || '✓') + ' ▾';
}
function statikThumb(items, w, h) {
  const R = 2, c = document.createElement('canvas'); c.width = w * R; c.height = h * R; c.style.width = w + 'px'; c.style.height = h + 'px';
  const b = unionBox(items.map(bbox)), k = Math.min((w - 8) / Math.max(1, b.w), (h - 8) / Math.max(1, b.h), 2.6) * R;   // kleine Symbole (Gelenk) nicht riesig aufblasen
  const ctx = c.getContext('2d'); ctx.setTransform(k, 0, 0, k, w * R / 2 - (b.x + b.w / 2) * k, h * R / 2 - (b.y + b.h / 2) * k);
  drawItems(ctx, items, () => {});
  return c;
}
function buildStatikPop() {
  const fill = (box, list, w, h) => {
    box.innerHTML = '';
    for (const st of list) {
      const b = document.createElement('button'); b.dataset.stamp = 's:' + st.id; b.title = st.title;
      b.appendChild(statikThumb(statikItems(st.id, 20, '#1b1f24', { thumb: true }), w, h));
      const l = document.createElement('span'); l.textContent = st.title; b.appendChild(l);
      b.classList.toggle('active', prefs.stamp === 's:' + st.id);
      box.appendChild(b);
    }
  };
  fill($('#statikSupports'), STATIK_SUPPORTS, 58, 40);
  fill($('#statikSystems'), STATIK_SYSTEMS, 110, 46);
  fill($('#statikLoads'), STATIK_LOADS, 80, 44);
  buildDurch();
}
function buildDurch() {
  const { n, L } = durchCfg(), box = $('#statikDurch'); box.innerHTML = '';
  const b = document.createElement('button'); b.dataset.stamp = 's:durch'; b.title = `Durchlaufträger, ${n} ${n === 1 ? 'Feld' : 'Felder'}`;
  b.appendChild(statikThumb(statikItems('durch', 20, '#1b1f24', { fl: 2, thumb: true }), 150, 40));
  const l = document.createElement('span'); l.textContent = `${n} ${n === 1 ? 'Feld' : 'Felder'}` + (L ? ` à ${String(L).replace('.', ',')} cm` : ''); b.appendChild(l);
  b.classList.toggle('active', prefs.stamp === 's:durch');
  box.appendChild(b);
  $('#durchN').value = n; $('#spanL').value = L ?? '';
}
$('#durchN').addEventListener('change', () => {
  prefs.durch = { n: +$('#durchN').value }; prefs.durch = { n: durchCfg().n };
  prefs.stamp = 's:durch'; savePrefs(); buildDurch(); updToolbar();
});
$('#spanL').addEventListener('change', () => {
  const v = +String($('#spanL').value).replace(',', '.');
  prefs.span = v > 0 ? clamp(v, 0.5, 50) : null; savePrefs(); buildDurch();
});
function buildStahlPop() {
  const box = $('#stahlGrid'); box.innerHTML = '';
  for (const st of STAHL_PROFILES) {
    const b = document.createElement('button'); b.dataset.stamp = 'p:' + st.id; b.title = st.title;
    b.appendChild(statikThumb(profileItems(st.id, 20, '#1b1f24'), 60, 46));
    const l = document.createElement('span'); l.textContent = st.title; b.appendChild(l);
    b.classList.toggle('active', prefs.stamp === 'p:' + st.id);
    box.appendChild(b);
  }
}
function buildMathePop() {
  const box = $('#matheGrid'); box.innerHTML = '';
  for (const st of MATHE_STAMPS) {
    const b = document.createElement('button'); b.dataset.stamp = 'm:' + st.id; b.title = st.title;
    b.appendChild(statikThumb(matheItems(st.id, 20, '#1b1f24'), 60, 50));
    const l = document.createElement('span'); l.textContent = st.title; b.appendChild(l);
    b.classList.toggle('active', prefs.stamp === 'm:' + st.id);
    box.appendChild(b);
  }
}
function buildFlussPop() {
  const box = $('#flussGrid'); box.innerHTML = '';
  for (const st of FLUSS_SHAPES) {
    const b = document.createElement('button'); b.dataset.stamp = 'f:' + st.id; b.title = st.title;
    b.appendChild(statikThumb(flussItems(st.id, 20, '#1b1f24'), 64, 38));
    const l = document.createElement('span'); l.textContent = st.title; b.appendChild(l);
    b.classList.toggle('active', prefs.stamp === 'f:' + st.id);
    box.appendChild(b);
  }
}
$('#flussPop').addEventListener('click', e => {
  const b = e.target.closest('[data-stamp]'); if (!b) return;
  prefs.stamp = b.dataset.stamp; savePrefs(); hidePops(); updToolbar();
});
$('#mathePop').addEventListener('click', e => {
  const b = e.target.closest('[data-stamp]'); if (!b) return;
  prefs.stamp = b.dataset.stamp; savePrefs(); hidePops(); updToolbar();
});
$('#stahlPop').addEventListener('click', e => {
  const b = e.target.closest('[data-stamp]'); if (!b) return;
  prefs.stamp = b.dataset.stamp; savePrefs(); hidePops(); updToolbar();
});
$('#statikPop').addEventListener('click', e => {
  const b = e.target.closest('[data-stamp]'); if (!b) return;
  prefs.stamp = b.dataset.stamp; savePrefs(); hidePops();
  if (prefs.tool !== 'stamp') setTool('stamp'); else updToolbar();      // aus der Fachleiste: gleich zum Stempeln
});
$('#stampPop').addEventListener('click', e => {
  const del = e.target.closest('[data-del]');
  if (del) {
    saveCustomStamps(customStamps().filter(c => c.id !== del.dataset.del));
    if (prefs.stamp === 'c:' + del.dataset.del) prefs.stamp = 'check';
    savePrefs(); buildStampPop(); updToolbar(); return;
  }
  const b = e.target.closest('[data-stamp]'); if (!b) return;
  prefs.stamp = b.dataset.stamp; savePrefs(); hidePops(); updToolbar();
});

/* ---------------- Werkzeugleiste ---------------- */
function buildSwatches() {
  const box = $('#swatches'); box.innerHTML = '';
  favColors().forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'swatch'; b.style.background = c; b.dataset.color = c; b.dataset.fav = i; b.title = c + ' (doppelt tippen: andere Farbe auf diesen Knopf legen)'; b.setAttribute('aria-label', 'Farbe ' + c);
    box.appendChild(b);
  });
}
/* Lieblingsfarbe ersetzen: doppelt (oder lange) auf eine Farbe tippen → Palette; die neue Farbe belegt diesen Knopf */
let favTimer = 0, favIdx = -1, favLong = false, lastSwatch = { i: null, t: 0 };
const FAV_PALETTE = (() => {
  const out = ['#000000', '#1b1f24', '#3a3f45', '#6b7280', '#9ca3af', '#d1d5db', '#ffffff', '#8b5a2b'];
  const hues = [0, 25, 45, 60, 95, 140, 170, 195, 215, 240, 270, 300, 330];
  for (const l of [30, 45, 58, 72]) for (const h of hues) out.push(`hsl(${h} ${l > 65 ? 80 : 75}% ${l}%)`);
  return out;
})();
const toHex = c => { const x = document.createElement('canvas').getContext('2d'); x.fillStyle = c; return x.fillStyle; };
$('#favGrid').innerHTML = FAV_PALETTE.map(c => `<button data-fc="${toHex(c)}" style="background:${c}" title="${toHex(c)}"></button>`).join('');
function openFavPop(i, anchor) {
  favIdx = i; const cur = favColors()[i];
  document.querySelectorAll('#favGrid [data-fc]').forEach(b => b.classList.toggle('active', b.dataset.fc.toLowerCase() === String(cur).toLowerCase()));
  $('#favOwn').value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : '#000000';
  showPop($('#favPop'), anchor);
}
function setFav(c) {
  if (favIdx < 0) return;
  const list = [...favColors()]; list[favIdx] = c; prefs.favColors = list;
  savePrefs(); buildSwatches(); setColor(c);
  document.querySelectorAll('#favGrid [data-fc]').forEach(b => b.classList.toggle('active', b.dataset.fc === c));
}
$('#favGrid').addEventListener('click', e => { const b = e.target.closest('[data-fc]'); if (b) { setFav(b.dataset.fc); hidePops(); } });
$('#favOwn').addEventListener('change', e => { setFav(e.target.value); hidePops(); });
$('#swatches').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-fav]'); if (!b) return;
  favLong = false; clearTimeout(favTimer);
  favTimer = setTimeout(() => {
    favLong = true; navigator.vibrate?.(15); openFavPop(+b.dataset.fav, b);
  }, 550);
});
for (const t of ['pointerup', 'pointerleave', 'pointercancel']) $('#swatches').addEventListener(t, () => clearTimeout(favTimer));
$('#swatches').addEventListener('contextmenu', e => e.preventDefault());
const dotPx = (t, v) => clamp(v * (t === 'eraser' ? 0.4 : t === 'marker' ? 0.6 : t === 'stamp' ? 0.35 : 2), 3, 24);
/* Drei Schnellwahl-Stärken pro Werkzeug; langes Drücken speichert die aktuelle Stärke */
const PRESETS = { pen: [1, 2.5, 5], marker: [8, 16, 28], eraser: [10, 24, 48], shape: [1, 2.5, 5], stamp: [20, 32, 52], restyle: [1, 2.5, 5] };
const presetsFor = t => (prefs.presets && prefs.presets[t]) || PRESETS[t];
const lassoMode = () => ['rect', 'add'].includes(prefs.lassoMode) ? prefs.lassoMode : 'free';
function syncLassoPop() { document.querySelectorAll('#lassoPop [data-lm]').forEach(b => b.classList.toggle('active', b.dataset.lm === lassoMode())); }
$('#lassoPop').addEventListener('click', e => {
  const b = e.target.closest('[data-lm]'); if (!b) return;
  prefs.lassoMode = b.dataset.lm; savePrefs(); hidePops(); updToolbar();
});
function updToolbar() {
  document.querySelectorAll('.tool[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === prefs.tool));
  { const lb = document.querySelector('.tool[data-tool="lasso"]'), ic = document.querySelector(`#lassoPop [data-lm="${lassoMode()}"] svg`);
    if (lb && ic && lb.dataset.lm !== lassoMode()) { lb.dataset.lm = lassoMode(); lb.querySelector('svg').replaceWith(ic.cloneNode(true)); } }
  // Stift, Textmarker und Zauberstift zeigen ihre aktuelle Farbe
  for (const t of ['pen', 'marker', 'restyle']) {
    const b = document.querySelector(`.tool[data-tool="${t}"]`), c = (prefs.tool === t ? prefs.color : prefs.toolColors?.[t]) || (t === 'marker' ? COLORS[6] : prefs.color);
    if (b) { b.classList.add('colored'); b.style.setProperty('--tc', c); }
  }
  document.querySelectorAll('.swatch').forEach(b => b.classList.toggle('active', b.dataset.color === prefs.color));
  const t = prefs.tool, sizeTool = SIZE_RANGE[t] ? t : null;
  $('#sizeBox').hidden = !sizeTool;
  if (sizeTool) {
    const [mn, mx, st] = SIZE_RANGE[t], r = $('#sizeRange');
    r.min = mn; r.max = mx; r.step = st; r.value = prefs.sizes[t];
    $('#sizeDot').style.setProperty('--d', dotPx(t, prefs.sizes[t]) + 'px');
    const pre = presetsFor(t);
    document.querySelectorAll('[data-preset]').forEach(b => {
      const v = pre[+b.dataset.preset];
      b.querySelector('i').style.setProperty('--d', clamp(dotPx(t, v), 3, 20) + 'px');
      b.classList.toggle('active', v === prefs.sizes[t]);
      b.dataset.value = v;
    });
  }
  $('#penKind').textContent = PEN_LABELS[prefs.penStyle] || '';
  document.querySelectorAll('[data-pstyle]').forEach(b => b.classList.toggle('active', b.dataset.pstyle === prefs.penStyle));
  $('#optSmooth').value = String(prefs.smoothing ?? 0);
  $('#eraserModes').hidden = t !== 'eraser';
  $('#shapeKinds').hidden = t !== 'shape';
  $('#btnFill').hidden = ['compass', 'line', 'arrow'].includes(prefs.shape);
  $('#btnHatch').hidden = $('#btnFill').hidden;
  $('#btnSize').hidden = !BOX_TOOLS.includes(prefs.shape); $('#btnSize').textContent = sizeLabel(); $('#btnSize').classList.toggle('active', !!fixOf()?.on);
  $('#btnHatch').innerHTML = hatchIcon(HATCHES[prefs.hatch] ? prefs.hatch : 'rc');
  $('#btnHatch').title = 'Schraffur: ' + (HATCHES[prefs.hatch]?.label || 'aus');
  $('#btnHatch').classList.toggle('active', !!HATCHES[prefs.hatch]);
  $('#btnHead').hidden = prefs.shape !== 'arrow' && !polyTool();
  $('#btnHead').innerHTML = `<svg viewBox="0 0 24 24">${HEAD_ICONS[polyTool() ? prefs.polyHead || 'none' : prefs.headForm || 'open']}</svg>`;
  $('#stampBox').hidden = t !== 'stamp';
  $('#btnStamp').textContent = stampLabel();
  $('#btnStatik').hidden = !addonOn('statik');
  $('#btnStahl').hidden = !addonOn('stahl');
  $('#btnMathe').hidden = !addonOn('mathe');
  $('#btnFluss').hidden = !addonOn('fluss');
  $('#btnFluss').classList.toggle('active', (prefs.stamp || '').startsWith('f:'));
  $('#btnMathe').classList.toggle('active', (prefs.stamp || '').startsWith('m:'));
  $('#btnStahl').classList.toggle('active', (prefs.stamp || '').startsWith('p:'));
  $('#btnStatik').classList.toggle('active', t === 'stamp' && (prefs.stamp || '').startsWith('s:'));
  if (S.note) renderCompass();
  $('#btnDim').classList.toggle('active', t === 'pen' && !!prefs.dim);
  $('#btnBar').classList.toggle('active', t === 'pen' && !!prefs.bar && !prefs.dim);
  const gOn = t === 'pen' && prefs.bar && !prefs.dim; $('#sysGridBtn').hidden = !gOn; $('#sysGridBtn').classList.toggle('active', !!prefs.sysGridOn);
  $('#sysGridSel').hidden = !gOn || !prefs.sysGridOn; $('#sysGridSel').value = String(prefs.sysGrid || 0.25);
  $('#btnScale').hidden = t !== 'pen' || !prefs.dim; $('#btnScale').textContent = '1:' + fmtScale(prefs.dimScale || 50) + ' ▾';
  $('#dimKinds').hidden = $('#btnScale').hidden; syncDimKinds();
  $('#btnSnap').hidden = t !== 'marker'; $('#snapBox').hidden = t !== 'marker';
  $('#btnSnap').classList.toggle('active', prefs.snapText !== false);
  $('#markerBox').hidden = t !== 'marker';
  $('#btnBehind').classList.toggle('active', prefs.markerBehind !== false);
  const tr = Math.round((1 - (prefs.markerAlpha ?? 0.4)) * 100);
  $('#alphaRange').value = tr; $('#alphaVal').textContent = '◐ ' + tr + ' %'; $('#alphaPopVal').textContent = tr + ' %';
  Object.assign($('#alphaDemo').style, { background: prefs.color, opacity: prefs.markerAlpha ?? 0.4 });
  const fm = prefs.fill || 0;
  $('#btnFill').innerHTML = `<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="2" fill="currentColor" fill-opacity="${[0, 0.2, 1][fm]}" stroke="currentColor" stroke-width="2"/></svg>`;
  $('#btnFill').title = 'Füllung: ' + ['aus', 'hell', 'voll'][fm] + ' (tippen zum Wechseln)';
  $('#btnFill').classList.toggle('active', !!prefs.fill);
  $('#btnDash').classList.toggle('active', !!prefs.dash);
  $('#btnDash').innerHTML = dashIcon(dashKind(prefs.dash) || 'dash') + '<small>▾</small>';
  $('#btnDash').title = 'Linienart: ' + DASHES.find(d => d[0] === dashKind(prefs.dash))[1];
  $('#optScribble').checked = prefs.scribble !== false;
  $('#optGuides').checked = prefs.magnet !== false;
  $('#btnMagnet').classList.toggle('active', prefs.magnet !== false);
  $('#textOpts').hidden = t !== 'text' && !selTexts().length;
  document.querySelectorAll('[data-emode]').forEach(b => b.classList.toggle('active', b.dataset.emode === prefs.emode));
  document.querySelectorAll('[data-shape]').forEach(b => b.classList.toggle('active', b.dataset.shape === prefs.shape));
  if (!S.editing && !selTexts().length) showTextStyle(null);
  $('#customColor').value = /^#[0-9a-f]{6}$/i.test(prefs.color) ? prefs.color : '#000000';
  $('#optFinger').checked = prefs.finger;
  $('#optEditable').checked = prefs.editable;
  $('#optFolderSyncRow').hidden = !window.triggerFolderSync;
  $('#optFolderSync').checked = !!prefs.folderSync;
}
/* Jedes farbige Werkzeug merkt sich seine zuletzt gewählte Farbe (z. B. Stift schwarz, Marker rot:
   beim Zurückwechseln zum Stift ist er wieder schwarz). Der Marker startet in Gelb. */
const COLOR_TOOLS = ['pen', 'marker', 'shape', 'text', 'stamp', 'restyle'];
prefs.toolColors ||= { marker: COLORS[6] };
function setTool(t) {
  commitText(); S.dimPending = null; S.angFirst = null;
  if (flowKnobs && t !== 'stamp' && t !== 'lasso') hideFlowKnobs();
  if (S.poly) finishPoly(false);
  prefs.tool = t;
  if (t === 'pen' || t === 'marker') prefs.lastDraw = t;
  if (COLOR_TOOLS.includes(t)) {
    if (prefs.toolColors[t]) prefs.color = prefs.toolColors[t];
    else prefs.toolColors[t] = prefs.color;
  }
  savePrefs();
  if (t !== 'lasso') setSel(null);
  updToolbar();
}
function setColor(c) {
  // Lasso mit Auswahl: die Auswahl umfärben. Radierer oder Lasso ohne Auswahl: zurück zum zuletzt
  // benutzten Stift (Stift oder Marker) – in der neu gewählten Farbe.
  if (prefs.tool === 'lasso' && S.sel) { prefs.color = c; savePrefs(); setSelColor(c); updToolbar(); return; }
  if (prefs.tool === 'eraser' || prefs.tool === 'lasso') setTool(prefs.lastDraw || 'pen');
  prefs.color = c;
  if (COLOR_TOOLS.includes(prefs.tool)) prefs.toolColors[prefs.tool] = c;
  savePrefs(); updToolbar(); styleEditing('color');
}

const PEN_ART = {
  fountain: { label: 'Füller', svg: `<path d="M20 4 C27 18 30 30 29 44 H11 C10 30 13 18 20 4z" fill="url(#pgMetal)" stroke="#6b7177" stroke-width=".8"/> <path d="M20 4 L20 30" stroke="currentColor" stroke-width="1.6"/><circle cx="20" cy="32" r="2.2" fill="currentColor"/> <path d="M20 4 C21.5 7 22 9 20 12 C18 9 18.5 7 20 4z" fill="currentColor"/> <rect x="10" y="44" width="20" height="10" fill="url(#pgBody)"/><rect x="9" y="54" width="22" height="66" rx="2" fill="url(#pgBody)"/> <rect x="9" y="58" width="22" height="3" fill="url(#pgMetal)"/>` },
  ball: { label: 'Kuli', svg: `<path d="M20 6 L27 40 H13z" fill="url(#pgMetal)" stroke="#6b7177" stroke-width=".8"/> <circle cx="20" cy="7" r="2" fill="currentColor"/> <rect x="11" y="40" width="18" height="16" rx="2" fill="#2b2f34"/><path d="M12 43h16M12 47h16M12 51h16" stroke="#555b62" stroke-width="1.2"/> <rect x="10" y="56" width="20" height="64" rx="2" fill="currentColor"/><rect x="10" y="56" width="20" height="64" rx="2" fill="#fff" opacity=".18"/> <rect x="17" y="64" width="6" height="40" rx="1.5" fill="url(#pgMetal)"/>` },
  pencil: { label: 'Blei', svg: `<path d="M20 4 L30 38 H10z" fill="url(#pgWood)"/><path d="M20 4 L23.6 16 H16.4z" fill="currentColor"/> <path d="M10 38 Q15 34 20 38 Q25 34 30 38" fill="url(#pgWood)"/> <rect x="10" y="38" width="20" height="82" fill="url(#pgYellow)"/><path d="M16.5 38v82M23.5 38v82" stroke="#a87500" stroke-width=".8" opacity=".6"/>` },
  brush: { label: 'Pinsel', svg: `<path d="M20 2 C28 14 30 26 28 40 H12 C10 26 12 14 20 2z" fill="currentColor"/> <path d="M20 6 C23 16 24 26 23 38" stroke="#fff" stroke-width="1.4" opacity=".35" fill="none"/> <rect x="11" y="40" width="18" height="18" rx="2" fill="url(#pgMetal)"/><path d="M11 45h18M11 52h18" stroke="#8d949b" stroke-width="1"/> <path d="M12 58 H28 L27 120 H13z" fill="#c8a06a"/><path d="M12 58 H28 L27 120 H13z" fill="url(#pgWood)" opacity=".7"/>` },
  calligraphy: { label: 'Kalli', svg: `<path d="M13 6 H27 L29 44 H11z" fill="url(#pgMetal)" stroke="#6b7177" stroke-width=".8"/> <rect x="13" y="4" width="14" height="4" fill="currentColor"/><path d="M20 8 V30" stroke="currentColor" stroke-width="1.4"/> <circle cx="20" cy="32" r="2" fill="currentColor"/> <rect x="10" y="44" width="20" height="10" fill="#7a2e2e"/><rect x="9" y="54" width="22" height="66" rx="2" fill="#8d3434"/> <rect x="9" y="54" width="22" height="66" rx="2" fill="url(#pgBody)" opacity=".35"/>` },
};
const PEN_DEFS = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="pgMetal" x1="0" x2="1"><stop offset="0" stop-color="#9aa1a8"/><stop offset=".45" stop-color="#f4f6f8"/><stop offset="1" stop-color="#7d848b"/></linearGradient> <linearGradient id="pgBody" x1="0" x2="1"><stop offset="0" stop-color="#1c1f23"/><stop offset=".45" stop-color="#4a5058"/><stop offset="1" stop-color="#15181b"/></linearGradient> <linearGradient id="pgWood" x1="0" x2="1"><stop offset="0" stop-color="#d9b483"/><stop offset=".5" stop-color="#f3dcb6"/><stop offset="1" stop-color="#c9a06c"/></linearGradient> <linearGradient id="pgYellow" x1="0" x2="1"><stop offset="0" stop-color="#c98f00"/><stop offset=".5" stop-color="#ffd23c"/><stop offset="1" stop-color="#b98200"/></linearGradient></defs></svg>`;
const PEN_LABELS = { fountain: 'Füller', ball: 'Kuli', pencil: 'Blei', brush: 'Pinsel', calligraphy: 'Kalli' };
/* Stift-Menü (Doppeltippen auf den Stift): Stiftart + Farbband mit 10 Farben und eigener Farbe */
const PEN_COLORS = ['#1b1f24', '#6b7280', '#8b5a2b', '#d0312d', '#ef8a00', '#ffd21f', '#1e8e4f', '#1fa5d6', '#1f4fd1', '#8a3fc2'];
$('#penColors').innerHTML = PEN_COLORS.map(c => `<button data-pcolor="${c}" style="background:${c}" title="${c}"></button>`).join('')
  + '<label class="custom-color" title="Eigene Farbe"><input type="color" id="penColor"><span>+</span></label>'
  + '<button type="button" class="pipette-btn" data-pipette title="Pipette"><svg viewBox="0 0 24 24"><path d="M14.5 4.5l5 5M17 2.5a2.1 2.1 0 0 1 3 3l-2.5 2.5-3-3zM14.5 5.5l-9 9-1 4.5 4.5-1 9-9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>';
// Stift-Menü: gezeichnete Stifte (Spitze in der aktuellen Farbe), der gewählte steht etwas höher
$('#penRack').innerHTML = PEN_DEFS + Object.entries(PEN_ART).map(([k, p]) => `<button data-pstyle="${k}" title="${PEN_LABELS[k] || p.label}"><svg viewBox="0 0 40 120">${p.svg}</svg><span>${p.label}</span></button>`).join('');
$('#penDash').innerHTML = DASHES.map(([k, l]) => `<button data-pdash="${k}" title="${l}">${dashIcon(k)}</button>`).join('');
$('#penDash').addEventListener('click', e => {
  const b = e.target.closest('[data-pdash]'); if (!b) return;
  e.stopPropagation(); prefs.penDash = b.dataset.pdash || ''; savePrefs(); setTool('pen'); syncPenPop();
});
function syncPenPop() {
  document.querySelectorAll('#penDash [data-pdash]').forEach(b => b.classList.toggle('active', b.dataset.pdash === (prefs.penDash || '')));
  document.querySelectorAll('#penPop [data-pstyle]').forEach(b => { b.classList.toggle('active', b.dataset.pstyle === (prefs.penStyle || 'fountain')); b.style.color = prefs.toolColors?.pen || prefs.color; });
  const [mn, mx, st] = SIZE_RANGE.pen, r = $('#penSize'); r.min = mn; r.max = mx; r.step = st; r.value = prefs.sizes.pen;
  $('#penSizeVal').textContent = String(prefs.sizes.pen).replace('.', ',');
  document.querySelectorAll('#penColors [data-pcolor]').forEach(b => b.classList.toggle('active', b.dataset.pcolor.toLowerCase() === String(prefs.color).toLowerCase()));
  $('#penColor').value = /^#[0-9a-f]{6}$/i.test(prefs.color) ? prefs.color : '#000000';
}
$('#penColor').addEventListener('input', e => { setColor(e.target.value); syncPenPop(); });
$('#penPop').addEventListener('click', e => {
  const c = e.target.closest('[data-pcolor]');
  if (c) { setColor(c.dataset.pcolor); syncPenPop(); return; }
  const b = e.target.closest('[data-pstyle]'); if (!b) return;
  prefs.penStyle = b.dataset.pstyle; savePrefs(); setTool('pen'); syncPenPop();
});
const setPenSize = v => { const [mn, mx] = SIZE_RANGE.pen; prefs.sizes.pen = clamp(+(+v).toFixed(1), mn, mx); savePrefs(); updToolbar(); syncPenPop(); };
$('#penSize').addEventListener('input', e => setPenSize(e.target.value));
$('#penSizeMinus').addEventListener('click', e => { e.stopPropagation(); setPenSize(prefs.sizes.pen - SIZE_RANGE.pen[2]); });
$('#penSizePlus').addEventListener('click', e => { e.stopPropagation(); setPenSize(prefs.sizes.pen + SIZE_RANGE.pen[2]); });
/* Textmarker-Menü (Marker schon gewählt, nochmal tippen): Breite, Transparenz, Strichart, Farbe */
const MK_COLORS = ['#ffd21f', '#ffa600', '#ff7eb6', '#ff5a5a', '#7ee081', '#4fd1e0', '#7aa7ff', '#c58cff'];
$('#mkColors').innerHTML = MK_COLORS.map(c => `<button data-mcolor="${c}" style="background:${c}" title="${c}"></button>`).join('')
  + '<label class="custom-color" title="Eigene Farbe"><input type="color" id="mkColor"><span>+</span></label>';
$('#mkDash').innerHTML = DASHES.map(([k, l]) => `<button data-mdash="${k}" title="${l}">${dashIcon(k)}</button>`).join('');
function syncMarkerPop() {
  const a = prefs.markerAlpha ?? 0.4, tr = Math.round((1 - a) * 100), sz = prefs.sizes.marker;
  document.querySelectorAll('#mkDash [data-mdash]').forEach(b => b.classList.toggle('active', b.dataset.mdash === (prefs.markerDash || '')));
  $('#mkSize').value = sz; $('#mkSizeVal').textContent = sz;
  $('#mkAlpha').value = tr; $('#mkAlphaVal').textContent = tr + ' %';
  $('#mkBehind').checked = prefs.markerBehind !== false; $('#mkSnap').checked = prefs.snapText !== false;
  document.querySelectorAll('#mkColors [data-mcolor]').forEach(b => b.classList.toggle('active', b.dataset.mcolor.toLowerCase() === String(prefs.color).toLowerCase()));
  $('#mkColor').value = /^#[0-9a-f]{6}$/i.test(prefs.color) ? prefs.color : '#ffd21f';
  Object.assign($('#mkDemo').style, { background: prefs.color, opacity: a, height: clamp(sz * 0.9, 6, 30) + 'px' });
}
$('#markerPop').addEventListener('click', e => {
  const c = e.target.closest('[data-mcolor]'); if (c) { setColor(c.dataset.mcolor); syncMarkerPop(); return; }
  const d = e.target.closest('[data-mdash]'); if (d) { prefs.markerDash = d.dataset.mdash || ''; savePrefs(); syncMarkerPop(); }
});
$('#mkColor').addEventListener('input', e => { setColor(e.target.value); syncMarkerPop(); });
const setMkSize = v => { const [mn, mx] = SIZE_RANGE.marker; prefs.sizes.marker = clamp(Math.round(+v), mn, mx); savePrefs(); updToolbar(); syncMarkerPop(); };
$('#mkSize').addEventListener('input', e => setMkSize(e.target.value));
$('#mkSizeMinus').addEventListener('click', e => { e.stopPropagation(); setMkSize(prefs.sizes.marker - 1); });
$('#mkSizePlus').addEventListener('click', e => { e.stopPropagation(); setMkSize(prefs.sizes.marker + 1); });
$('#mkAlpha').addEventListener('input', e => { prefs.markerAlpha = +(1 - e.target.value / 100).toFixed(2); savePrefs(); updToolbar(); syncMarkerPop(); });
$('#mkBehind').addEventListener('change', e => { prefs.markerBehind = e.target.checked; savePrefs(); updToolbar(); });
$('#mkSnap').addEventListener('change', e => { prefs.snapText = e.target.checked; savePrefs(); updToolbar(); });

/* Stift schwebt ≥ 1 s über einem Knopf: dessen Name/Funktion als kleines Schild anzeigen */
{
  const tip = $('#hoverTip'), SEL = 'button, [role=button], label, select, input, a, .handle, .edge, .rot, .lend, .vtx, .selgrip, .fk';
  let tipEl = null, tipT = 0;
  const hideTip = () => { clearTimeout(tipT); tipEl = null; tip.hidden = true; };
  const tipText = el => (el.getAttribute('title') || el.getAttribute('aria-label') || el.closest('[title]')?.getAttribute('title') || '').trim();
  const showTip = el => {
    const t = tipText(el); if (!t || !el.isConnected) return;
    tip.textContent = t; tip.hidden = false;
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = clamp(r.left + r.width / 2 - w / 2, 6, innerWidth - w - 6) + 'px';
    tip.style.top = (r.bottom + 8 + h < innerHeight ? r.bottom + 8 : Math.max(6, r.top - h - 8)) + 'px';
  };
  document.addEventListener('pointermove', e => {
    if (e.pointerType !== 'pen' || e.buttons) { if (tipEl) hideTip(); return; }
    const el = e.target.closest?.(SEL) || null;
    if (el === tipEl) return;
    hideTip();
    if (el && tipText(el)) { tipEl = el; tipT = setTimeout(() => showTip(el), 1000); }
  }, true);
  for (const ev of ['pointerdown', 'pointercancel', 'keydown', 'wheel']) document.addEventListener(ev, hideTip, true);
  document.addEventListener('scroll', hideTip, true);
  document.addEventListener('pointerout', e => { if (e.pointerType === 'pen' && !e.relatedTarget) hideTip(); }, true);
}
function syncHeadPop() {
  const cur = polyTool() ? prefs.polyHead || 'none' : prefs.headForm || 'open';
  $('#headNone').hidden = !polyTool();
  document.querySelectorAll('#headPop [data-hf]').forEach(b => b.classList.toggle('active', b.dataset.hf === cur));
  document.querySelectorAll('#headPop [data-hs]').forEach(b => b.classList.toggle('active', +b.dataset.hs === (prefs.headSize ?? 1)));
}
$('#headPop').addEventListener('click', e => {
  const b = e.target.closest('[data-hf],[data-hs]'); if (!b) return;
  if (b.dataset.hf) { if (polyTool()) prefs.polyHead = b.dataset.hf; else prefs.headForm = b.dataset.hf; } else prefs.headSize = +b.dataset.hs;
  savePrefs(); syncHeadPop(); updToolbar();
  // markierte Pfeile gleich mit ändern
  if (S.sel) {
    const { p, ids } = S.sel, before = snap(p);
    let ch = false;
    const hf = polyTool() ? prefs.polyHead || 'none' : prefs.headForm || 'open', hs = prefs.headSize ?? 1;
    p.items = p.items.map(it => ids.has(it.id) && it.t === 'shape' && (it.kind === 'arrow' || it.kind === 'path') ? (ch = true, setHead({ ...it }, hf, hs)) : it);
    if (ch) { renderRegion(pageEls.get(p.id), p, { x: 0, y: 0, w: p.w, h: p.h }); commit(p, before); renderSel(); }
  }
});
/* Schraffur-Auswahl (Formen) */
$('#hatchGrid').innerHTML = $('#styleHatch').innerHTML = [['', 'Keine', 'Keine Schraffur'], ...Object.entries(HATCHES).map(([k, v]) => [k, v.label, v.title])]
  .map(([k, l, t]) => `<button data-hatch="${k}" title="${t}">${hatchIcon(k)}<span>${l}</span></button>`).join('');
/* Ecken: spitz / außen rund / innen rund, Radius in mm (auf dem Papier) */
var CORNER_ICONS = {
  '': '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  out: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="5" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  in: '<svg viewBox="0 0 24 24"><path d="M9 5h6a5 5 0 0 0 5 5v4a5 5 0 0 0-5 5H9a5 5 0 0 0-5-5v-4a5 5 0 0 0 5-5z" fill="none" stroke="currentColor" stroke-width="2"/></svg>'
};
const CORNER_HTML = [['', 'Spitz'], ['out', 'Außen rund'], ['in', 'Innen rund']].map(([k, l]) => `<button data-corner="${k}" title="${l}">${CORNER_ICONS[k]}<span>${l}</span></button>`).join('');
$('#cornerKinds').innerHTML = $('#styleCorner').innerHTML = CORNER_HTML;
prefs.corner ||= { t: '', r: 5 };
/* Ecken runden: markierte Form → „Ecken runden“ → Ecke antippen → Art und Radius wählen.
   Nur diese Ecke ändert sich (wie das Abrunden in CAD-Programmen). S.vtx = { id, i } */
function vtxItem() { const v = S.vtx, sel = S.sel; return v && sel && sel.ids.has(v.id) ? sel.p.items.find(x => x.id === v.id) : null; }
function openVtx(i, anchor) {
  const it = vtxItem(); if (!it) return;
  S.vtx.i = i; renderSel();
  const c = cornerAt(it, i);
  document.querySelectorAll('#cornerKinds [data-corner]').forEach(b => b.classList.toggle('active', b.dataset.corner === (c?.t || '')));
  $('#cornerR').value = c ? +(c.r * 25.4 / 72).toFixed(1) : prefs.corner.r;
  $('#cornerTitle').textContent = `Ecke ${i + 1} von ${roundVerts(it).length}`;
  showPop($('#cornerPop'), document.querySelector(`.selbox .vtx[data-v="${i}"]`) || anchor);
}
function setVtx(t, all) {
  const it = vtxItem(); if (!it || S.vtx.i == null) return;
  const mm = clamp(+$('#cornerR').value || prefs.corner.r || 5, 0.5, 500);
  prefs.corner.r = mm; savePrefs();
  const r = +(mm * 72 / 25.4).toFixed(2), val = t ? { t, r } : null, n = roundVerts(it).length, i = S.vtx.i;
  const p = S.sel.p, before = snap(p);
  const nc = Array.from({ length: n }, (_, j) => all || j === i ? val : cornerAt(it, j));
  const ni = { ...it }; delete ni.corner;
  if (nc.some(Boolean)) ni.corners = nc; else delete ni.corners;
  p.items = p.items.map(x => x.id === it.id ? ni : x);
  refreshPage(p); commit(p, before); renderSel();
  document.querySelectorAll('#cornerKinds [data-corner]').forEach(b => b.classList.toggle('active', b.dataset.corner === (t || '')));
}
$('#cornerKinds').addEventListener('click', e => { const b = e.target.closest('[data-corner]'); if (b) setVtx(b.dataset.corner, false); });
$('#cornerAll').addEventListener('click', () => { const b = document.querySelector('#cornerKinds .active'); setVtx(b ? b.dataset.corner : 'out', true); });
$('#cornerR').addEventListener('change', () => {
  const it = vtxItem(), c = it && S.vtx.i != null && cornerAt(it, S.vtx.i);
  if (c) setVtx(c.t, false); else { prefs.corner.r = clamp(+$('#cornerR').value || 5, 0.5, 500); savePrefs(); }
});
// Stil-Menü: Ecken bereits gezeichneter Rechtecke/Vielecke ändern
$('#styleCorner').addEventListener('click', e => {
  const b = e.target.closest('[data-corner]'); if (!b) return;
  const t = b.dataset.corner, r = +((clamp(+$('#styleCornerR').value || 5, 0.5, 500)) * 72 / 25.4).toFixed(2);
  applyStyle(it => { if (canRound(it)) { delete it.corners; if (t) it.corner = { t, r }; else delete it.corner; } }, true);
  document.querySelectorAll('#styleCorner [data-corner]').forEach(x => x.classList.toggle('active', x === b));
});
$('#styleCornerR').addEventListener('change', e => {
  const r = +((clamp(+e.target.value || 5, 0.5, 500)) * 72 / 25.4).toFixed(2);
  applyStyle(it => { if (canRound(it) && it.corner) it.corner = { ...it.corner, r }; if (canRound(it) && it.corners) it.corners = it.corners.map(c => c ? { ...c, r } : null); }, true);
});
function syncHatchPop() {
  document.querySelectorAll('#hatchPop [data-hatch]').forEach(b => b.classList.toggle('active', b.dataset.hatch === (HATCHES[prefs.hatch] ? prefs.hatch : '')));
}
$('#hatchPop').addEventListener('click', e => {
  const b = e.target.closest('[data-hatch]'); if (!b) return;
  prefs.hatch = b.dataset.hatch; savePrefs(); syncHatchPop(); updToolbar(); hidePops();
});
$('#optSmooth').addEventListener('change', e => { prefs.smoothing = +e.target.value; savePrefs(); });
$('#optScribble').addEventListener('change', e => { prefs.scribble = e.target.checked; savePrefs(); });
$('#optGuides').addEventListener('change', e => { prefs.magnet = e.target.checked; savePrefs(); updToolbar(); });
// welches Menü war beim Antippen offen? (das Antippen schließt es schon vor dem „click“)
let popAtDown = null;
$('#toolbar').addEventListener('pointerdown', e => { popAtDown = [...document.querySelectorAll('.popover')].find(p => !p.hidden)?.id || null; if (S.editing && e.target.closest('button,select,input')) e.preventDefault(); }, true);
$('#toolbar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tool === 'pen' && prefs.tool === 'pen') {
    // Stift schon gewählt: einmal tippen öffnet die Auswahl der Stiftart (nochmal tippen schließt)
    if (popAtDown !== 'penPop') { syncPenPop(); showPop($('#penPop'), b); } else hidePops();
  }
  else if (b.dataset.tool === 'marker' && prefs.tool === 'marker') {
    if (popAtDown !== 'markerPop') { syncMarkerPop(); showPop($('#markerPop'), b); } else hidePops();
  }
  else if (b.dataset.tool === 'lasso' && prefs.tool === 'lasso') { if (popAtDown !== 'lassoPop') { syncLassoPop(); showPop($('#lassoPop'), b); } else hidePops(); }
  else if (b.dataset.tool) {
    setTool(b.dataset.tool);
    if (b.dataset.tool === 'restyle' && !prefs.rsHint) { prefs.rsHint = true; savePrefs(); toast('Zauberstift: Farbe und Stärke wählen, dann über Striche, Formen oder Text fahren – sie übernehmen den Stil.', 5500); }
  }
  else if (b.dataset.color) {
    if (favLong) { favLong = false; return; }
    const t = performance.now(), i = b.dataset.fav;
    if (i != null && lastSwatch.i === i && t - lastSwatch.t < 400) { lastSwatch = { i: null, t: 0 }; openFavPop(+i, b); return; }
    lastSwatch = { i, t }; setColor(b.dataset.color);
  }
  else if (b.dataset.sa) selToolAction(b.dataset.sa, b);
  else if (b.id === 'btnSnap') { prefs.snapText = prefs.snapText === false; savePrefs(); updToolbar(); }
  else if (b.id === 'btnAlpha') showPop($('#alphaPop'), b);
  else if (b.id === 'btnBehind') { prefs.markerBehind = prefs.markerBehind === false; savePrefs(); updToolbar(); }
  else if (b.id === 'btnSize') openSizeDlg();
  else if (b.id === 'btnFill') { prefs.fill = ((prefs.fill || 0) + 1) % 3; savePrefs(); updToolbar(); }
  else if (b.id === 'btnHead') { syncHeadPop(); showPop($('#headPop'), b); }
  else if (b.id === 'btnHatch') { syncHatchPop(); showPop($('#hatchPop'), b); }
  else if (b.id === 'btnDash') { syncDashPop(); showPop($('#dashPop'), b); }
  else if (b.dataset.shape) {
    if (S.poly) finishPoly(false);
    prefs.shape = b.dataset.shape; savePrefs(); updToolbar();
    if (prefs.shape === 'circle') toast('Kreis: im Mittelpunkt ansetzen und den Radius ziehen. Oder über „Größe“ einen festen Durchmesser einstellen und tippen.', 4000);
    if (prefs.shape === 'compass' && !S.compass) toast('Zirkel: Spitze auf den Mittelpunkt setzen und nach außen ziehen. Danach am Kreis ansetzen und herumfahren.', 5000);
  }
  else if (b.dataset.emode) { prefs.emode = b.dataset.emode; savePrefs(); updToolbar(); }
  else if (b.dataset.preset) {
    if (presetSaved) { presetSaved = false; return; }
    prefs.sizes[prefs.tool] = +b.dataset.value; savePrefs(); updToolbar();
  }
  else if (b.id === 'btnBold') { const tx = selTexts(); if (!S.editing && tx.length) { const v = !tx[0].bold; styleSelTexts(i => (i.bold = v, i)); } else { prefs.bold = !prefs.bold; savePrefs(); updToolbar(); styleEditing('bold'); } }
  else if (b.id === 'btnImage') { commitText(); showPop($('#imgPop'), b); }
  else if (b.id === 'btnStamp') { buildStampPop(); showPop($('#stampPop'), b); }
  else if (b.id === 'btnStahl') { buildStahlPop(); showPop($('#stahlPop'), b); }
  else if (b.id === 'btnMathe') { buildMathePop(); showPop($('#mathePop'), b); }
  else if (b.id === 'btnFluss') { buildFlussPop(); showPop($('#flussPop'), b); }
});
let presetTimer = 0, presetSaved = false;
$('#sizePresets').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-preset]'); if (!b) return;
  clearTimeout(presetTimer);
  presetTimer = setTimeout(() => {
    const t = prefs.tool, list = [...presetsFor(t)];
    list[+b.dataset.preset] = prefs.sizes[t];
    prefs.presets = { ...(prefs.presets || {}), [t]: list };
    presetSaved = true; savePrefs(); updToolbar();
    navigator.vibrate?.(15);
    toast(`Stärke ${prefs.sizes[t]} auf ${['Fein', 'Mittel', 'Dick'][+b.dataset.preset]} gespeichert.`, 2000);
  }, 550);
});
for (const t of ['pointerup', 'pointerleave', 'pointercancel']) $('#sizePresets').addEventListener(t, () => clearTimeout(presetTimer));
$('#sizePresets').addEventListener('contextmenu', e => e.preventDefault());
$('#customColor').addEventListener('input', e => setColor(e.target.value));
$('#sizeRange').addEventListener('input', e => { prefs.sizes[prefs.tool] = +e.target.value; savePrefs(); updToolbar(); });
$('#alphaRange').addEventListener('input', e => { prefs.markerAlpha = +(1 - e.target.value / 100).toFixed(2); savePrefs(); updToolbar(); });
$('#textSize').addEventListener('change', e => {
  const v = +e.target.value;
  if (styleSelTexts(i => (i.size = v, i.h = 0, i))) return;   // markierter Text: nur dieser ändert sich
  prefs.textSize = v; savePrefs(); styleEditing('size');
});
$('#textFont').addEventListener('change', e => {
  const v = e.target.value;
  if (styleSelTexts(i => (i.font = v, i))) return;
  prefs.textFont = v; savePrefs(); styleEditing('font');
});
$('#fileImg').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) try { await insertImage(f); } catch (err) { toast(err.message); }
});

/* ---------------- Menüs ---------------- */
function showPop(pop, anchor) {
  hidePops();
  pop.hidden = false;
  if (pop.closest('.sys-side')) { if (!pop.querySelector('.ss-back')) pop.insertAdjacentHTML('afterbegin', '<button class="ss-back" data-ss="back">← zurück zur Statik-Leiste</button>'); pop.style.left = pop.style.top = pop.style.maxHeight = ''; requestAnimationFrame(() => pop.scrollIntoView({ block: 'nearest', behavior: 'smooth' })); return; }
  pop.style.maxHeight = '';
  const r = anchor.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = clamp(r.right - pw, 8, innerWidth - pw - 8) + 'px';
  // passt das Menü weder unter noch über den Knopf, wird es auf den freien Platz begrenzt und scrollt
  const below = innerHeight - r.bottom - 14, above = r.top - 14;
  if (ph <= below) pop.style.top = r.bottom + 6 + 'px';
  else if (ph <= above) pop.style.top = r.top - ph - 6 + 'px';
  else if (below >= above) { pop.style.maxHeight = below + 'px'; pop.style.top = r.bottom + 6 + 'px'; }
  else { pop.style.maxHeight = above + 'px'; pop.style.top = r.top - above - 6 + 'px'; }
}
/* ---- Pipette: über die Seite fahren, die Lupe zeigt die Pixel unter dem Finger/Stift, loslassen übernimmt
   die Farbe genau (Papier, PDF, Bilder und Schrift werden wie auf dem Bildschirm übereinandergelegt). ---- */
const PIP_N = 11;                                    // Lupe: 11 × 11 Pixel
function pipSample(cx, cy) {
  const el = document.elementsFromPoint(cx, cy).find(e => e.classList?.contains('page')); if (!el) return null;
  const pe = elToPe.get(el); if (!pe) return null;
  const h = PIP_N >> 1, out = new Float32Array(PIP_N * PIP_N * 3).fill(255);
  let any = false;
  for (const c of [pe.bg, pe.dbg, pe.ink, pe.dink]) {
    if (!c.width || !c.height || c.style.display === 'none') continue;
    const r = c.getBoundingClientRect(); if (!r.width) continue;
    const px = Math.floor((cx - r.left) * c.width / r.width), py = Math.floor((cy - r.top) * c.height / r.height);
    if (px < -h || py < -h || px > c.width + h || py > c.height + h) continue;
    let d; try { d = c.getContext('2d').getImageData(px - h, py - h, PIP_N, PIP_N).data; } catch { continue; }
    any = true;
    for (let i = 0; i < PIP_N * PIP_N; i++) {
      const a = d[i * 4 + 3] / 255; if (!a) continue;
      for (let k = 0; k < 3; k++) out[i * 3 + k] = d[i * 4 + k] * a + out[i * 3 + k] * (1 - a);
    }
  }
  return any ? out : null;
}
const pipHex = (o, i) => '#' + [0, 1, 2].map(k => Math.round(o[i * 3 + k]).toString(16).padStart(2, '0')).join('');
let pipCol = null;
function pipShow(cx, cy) {
  const o = pipSample(cx, cy), L = $('#pipetteLoupe'), cv = L.querySelector('canvas'), ctx = cv.getContext('2d'), q = cv.width / PIP_N;
  L.hidden = false;
  L.style.left = clamp(cx - 66, 4, innerWidth - 140) + 'px';
  L.style.top = (cy - 230 > 4 ? cy - 230 : cy + 60) + 'px';
  ctx.clearRect(0, 0, cv.width, cv.height);
  if (!o) { pipCol = null; L.querySelector('.pl-hex').textContent = '–'; return; }
  for (let i = 0; i < PIP_N * PIP_N; i++) { ctx.fillStyle = pipHex(o, i); ctx.fillRect((i % PIP_N) * q, Math.floor(i / PIP_N) * q, q + .5, q + .5); }
  const m = PIP_N >> 1; ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.strokeRect(m * q, m * q, q, q); ctx.lineWidth = 1; ctx.strokeStyle = '#000'; ctx.strokeRect(m * q - 1.5, m * q - 1.5, q + 3, q + 3);
  pipCol = pipHex(o, m * PIP_N + m);
  L.querySelector('.pl-sw').style.background = pipCol; L.querySelector('.pl-hex').textContent = pipCol;
}
function startPipette() {
  if (!S.note) return;
  hidePops(); pipCol = null;
  const lay = $('#pipetteLayer'); lay.hidden = false; $('#pipetteLoupe').hidden = true;
}
const endPipette = () => { $('#pipetteLayer').hidden = true; };
document.addEventListener('click', e => { if (e.target.closest('[data-pipette]')) { e.preventDefault(); startPipette(); } });
{
  const lay = $('#pipetteLayer'); let pid = null;
  lay.addEventListener('pointerdown', e => {
    if (e.target.closest('.pl-x')) return;
    pid = e.pointerId; lay.setPointerCapture(pid); pipShow(e.clientX, e.clientY); e.preventDefault();
  });
  lay.addEventListener('pointermove', e => { if (e.pointerId === pid) pipShow(e.clientX, e.clientY); });
  lay.addEventListener('pointerup', e => {
    if (e.pointerId !== pid) return; pid = null;
    pipShow(e.clientX, e.clientY);
    if (!pipCol) { toast('Dort ist keine Seite – über die Seite fahren.'); $('#pipetteLoupe').hidden = true; return; }
    endPipette(); setColor(pipCol); syncPenPop();
    toast(`Farbe ${pipCol} übernommen`, 2200);
  });
  lay.addEventListener('pointercancel', () => { pid = null; });
  lay.querySelector('.pl-x').addEventListener('click', endPipette);
}
function hidePops() { document.querySelectorAll('.popover').forEach(p => p.hidden = true); }
document.addEventListener('pointerdown', e => { if (!e.target.closest('.popover, #btnMenu, #btnBackup, #btnSettings, .card-menu, .thumb-menu')) hidePops(); });

$('#imgPop').addEventListener('click', e => {
  const i = e.target.closest('button')?.dataset.i; if (!i) return;
  hidePops();
  if (i === 'file') $('#fileImg').click(); else pasteClip();
});
$('#btnMenu').addEventListener('click', e => { commitText(); $('#menuPop').hidden ? showPop($('#menuPop'), e.currentTarget) : hidePops(); });
$('#menuPop').addEventListener('click', async e => {
  const m = e.target.closest('button')?.dataset.m; if (!m) return;
  hidePops();
  if (m === 'addPage') addPage();
  else if (m === 'dupPage') duplicatePage();
  else if (m === 'bgPage') openBgDlg();
  else if (m === 'table') openGrid('table', currentPage());
  else if (m === 'plot') openPlot(currentPage());
  else if (m === 'paste') pasteClip();
  else if (m === 'insPdf') pickInsertPdf();
  else if (m === 'noteArea') toggleNoteArea();
  else if (m === 'mark') toggleMark();
  else if (m === 'delPage') deletePage();
  else if (m === 'saveAs') saveToFile(true);
  else if (m === 'favReset') { delete prefs.favColors; savePrefs(); buildSwatches(); updToolbar(); toast('Standardfarben wiederhergestellt.'); }
  else if (m === 'share') sharePdf();
  else if (m === 'zoomReset') { S.zoom = 1; layout(); }
  else if (m === 'penTest') { penLog.length = 0; $('#penLog').textContent = 'Warte auf Stift …'; $('#penTest').hidden = false; penTestOn = true; }
});

/* Stift-Test: zeigt, wie Chrome die S-Pen-Tasten meldet (zur Fehlersuche) */
const penLog = [];
let lastButtons = -1;
function logPen(e) {
  if (!penTestOn) return;
  if (e.type === 'pointermove' && e.buttons === lastButtons) return;
  lastButtons = e.buttons ?? -1;
  penLog.unshift(`${e.type.replace('pointer', '')}  typ=${e.pointerType ?? '-'}  taste=${e.button ?? '-'}  tasten=${e.buttons ?? '-'}  druck=${(e.pressure ?? 0).toFixed(2)}  → ${penButton(e) || hoverButton(e) || (penBtn && e.pressure > 0) ? 'RADIERER' : 'normal'}  merkt=${penBtn ? 'Taste' : '-'}`);
  penLog.length = Math.min(penLog.length, 12);
  $('#penLog').textContent = penLog.join('\n');
}
for (const t of ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'contextmenu', 'auxclick'])
  window.addEventListener(t, logPen, true);
let penTestOn = false;
$('#penTestClose').addEventListener('click', () => { $('#penTest').hidden = true; penTestOn = false; });
$('#optFinger').addEventListener('change', e => { prefs.finger = e.target.checked; savePrefs(); toast(prefs.finger ? 'Finger zeichnet jetzt. Scrollen mit zwei Fingern.' : 'Finger scrollt, nur der Stift zeichnet.'); });
$('#optEditable').addEventListener('change', e => { prefs.editable = e.target.checked; savePrefs(); });
$('#optFolderSync').addEventListener('change', e => {
  prefs.folderSync = e.target.checked; savePrefs();
  if (prefs.folderSync && window.triggerFolderSync && !window.triggerFolderSync()) toast('FolderSync ist auf diesem Tablet nicht installiert.', 4000);
  else if (prefs.folderSync) toast('Nach jedem Speichern startet FolderSync jetzt den Abgleich aller Ordnerpaare.', 4500);
});

/* ---------------- Seiten: einfügen, duplizieren, verschieben, löschen ---------------- */
function pagesChanged() { layout(); buildPanel(); markDirty(); }
/* Seiten-Änderungen lassen sich als Ganzes rückgängig machen */
const pagesSnap = () => JSON.stringify(S.note.pages);
function pushPagesHist(before) {
  S.undo.push({ pages: true, before, after: pagesSnap() });
  if (S.undo.length > 60) S.undo.shift();
  S.redo.length = 0; updUndo();
}
function insertPages(i, list) {
  S.note.pages.splice(i, 0, ...list);
  const next = S.note.pages[i + list.length];
  for (const p of list) addPageEl(p, next ? pageEls.get(next.id).el : null);
  pagesChanged();
  requestAnimationFrame(() => pageEls.get(list[0].id)?.el.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function addPage(after = currentPage()) {
  commitText();
  const before = pagesSnap(), i = S.note.pages.indexOf(after);
  const tpl = after.pdf == null ? after : [...S.note.pages].reverse().find(p => p.pdf == null);
  insertPages(i + 1, [after.endless ? { id: uid(), w: A4[1], h: A4[0], bg: after.bg, paper: after.paper, pdf: null, items: [], endless: true }
    : { id: uid(), w: after.w, h: after.h, bg: tpl ? tpl.bg : 'blank', paper: tpl?.paper, pdf: null, items: [], ...(tpl?.mg ? { mg: tpl.mg } : {}) }]);
  pushPagesHist(before);
  toast(`Seite ${i + 2} eingefügt.`);
}
function duplicatePage(p = currentPage()) {
  commitText();
  const before = pagesSnap(), i = S.note.pages.indexOf(p), c = structuredClone(p);
  c.id = uid(); c.mark = false; c.items.forEach(it => { it.id = uid(); });
  insertPages(i + 1, [c]);
  pushPagesHist(before);
  toast(`Seite ${i + 1} dupliziert.`);
}
/* Seite vor die Seite mit beforeId setzen (ohne beforeId: ans Ende) */
function movePageTo(p, beforeId) {
  commitText();
  const before = pagesSnap(), a = S.note.pages, i = a.indexOf(p);
  a.splice(i, 1);
  const j = beforeId ? a.findIndex(x => x.id === beforeId) : a.length;
  a.splice(j < 0 ? a.length : j, 0, p);
  if (a.indexOf(p) === i) return;
  const next = a[a.indexOf(p) + 1];
  pagesHost.insertBefore(pageEls.get(p.id).el, next ? pageEls.get(next.id).el : null);
  pagesChanged(); pushPagesHist(before);
}
function movePage(p, d) {
  const a = S.note.pages, j = a.indexOf(p) + d;
  if (j < 0 || j >= a.length) return;
  movePageTo(p, d < 0 ? a[j].id : a[j + 1]?.id);
}
function deletePage(p = currentPage()) {
  if (S.note.pages.length < 2) return toast('Die letzte Seite kann nicht gelöscht werden.');
  commitText();
  const before = pagesSnap(), i = S.note.pages.indexOf(p);
  S.note.pages.splice(i, 1);
  const pe = pageEls.get(p.id); io.unobserve(pe.el); pe.el.remove(); pageEls.delete(p.id);
  if (S.sel?.p === p) setSel(null);
  pagesChanged(); pushPagesHist(before);
  toast(`Seite ${i + 1} gelöscht. „Rückgängig“ holt sie zurück.`, 4000);
}
function toggleMark(p = currentPage()) {
  p.mark = !p.mark;
  pageEls.get(p.id)?.el.classList.toggle('marked', !!p.mark);
  buildPanel(); markDirty();
  toast(p.mark ? 'Lesezeichen gesetzt.' : 'Lesezeichen entfernt.', 1500);
}

/* PDF-Seiten aus einer anderen Datei hinter einer Seite einfügen.
   Die Notiz hat genau eine Grund-PDF; neue Seiten werden an diese angehängt. */
async function insertPdfPages(file, after = currentPage()) {
  commitText();
  const add = new Uint8Array(await file.arrayBuffer());
  let merged, offset = 0, sizes = [];
  try {
    const { PDFDocument } = PDFLib;
    const src = await PDFDocument.load(add, { ignoreEncryption: true });
    if (S.origBytes) {
      const base = await PDFDocument.load(S.origBytes, { ignoreEncryption: true });
      offset = base.getPageCount();
      (await base.copyPages(src, src.getPageIndices())).forEach(pg => base.addPage(pg));
      merged = await base.save();
    } else merged = add;
    const doc = await pdfjsLib.getDocument({ data: merged.slice() }).promise;
    for (let i = offset; i < doc.numPages; i++) { const vp = (await doc.getPage(i + 1)).getViewport({ scale: 1 }); sizes.push([vp.width, vp.height]); }
    const old = S.pdf;
    S.pdf = doc; S.origBytes = new Uint8Array(merged);
    await dbPut('blobs', { id: S.note.id, bytes: S.origBytes.slice().buffer });
    old?.destroy();
  } catch (e) { return toast('Diese PDF konnte nicht eingefügt werden: ' + e.message, 6000); }
  const before = pagesSnap(), i = S.note.pages.indexOf(after);
  const withNote = S.note.pages.some(p => p.noteW);
  insertPages(i + 1, sizes.map(([w, h], k) => withNote ? { id: uid(), w: w + Math.round(w * 0.5), h, pw: w, noteW: Math.round(w * 0.5), noteBg: 'grid', bg: 'pdf', pdf: offset + k, items: [] } : { id: uid(), w, h, bg: 'pdf', pdf: offset + k, items: [] }));
  pushPagesHist(before);
  pageEls.forEach(pe => { pe.sc = null; }); scheduleRender();
  toast(`${sizes.length} PDF-Seite(n) aus „${file.name}“ eingefügt.`, 4000);
}
/* Notizfläche rechts neben allen PDF-Seiten an- oder ausschalten */
function toggleNoteArea() {
  commitText();
  const pdfPages = S.note.pages.filter(p => p.pdf != null);
  if (!pdfPages.length) return toast('Diese Notiz hat keine PDF-Seiten. Die Notizfläche gibt es für geöffnete oder eingefügte PDFs.', 5000);
  const on = pdfPages.some(p => !p.noteW);
  if (!on) {
    const used = pdfPages.find(p => p.items.some(it => { const b = bbox(it); return b.x + b.w > p.pw + 2; }));
    if (used) return toast('Auf der Notizfläche steht noch etwas. Bitte zuerst dort löschen oder verschieben.', 5000);
  }
  const before = pagesSnap();
  for (const p of pdfPages) {
    if (on && !p.noteW) { p.pw = p.w; p.noteW = Math.round(p.w * 0.5); p.noteBg = 'grid'; p.w = p.pw + p.noteW; }
    else if (!on && p.noteW) { p.w = p.pw; delete p.pw; delete p.noteW; delete p.noteBg; }
  }
  if (S.pdf) S.pdf._thumbBg = null;
  pageEls.forEach(pe => { pe.sc = null; hideDetail(pe); });
  pagesChanged(); pushPagesHist(before); scheduleRender();
  toast(on ? 'Notizfläche rechts neben den PDF-Seiten eingefügt. Beim Speichern wird sie Teil der PDF.' : 'Notizfläche entfernt.', 4500);
}
let insertAfter = null;
async function pickInsertPdf(after = currentPage()) {
  insertAfter = after;
  if (!FSA) return $('#fileInsert').click();
  try {
    const [h] = await window.showOpenFilePicker({ types: [{ description: 'PDF-Dokument', accept: { 'application/pdf': ['.pdf'], 'application/octet-stream': [] } }] });
    await insertPdfPages(await h.getFile(), after);
  } catch (e) { if (e.name !== 'AbortError') toast('Öffnen fehlgeschlagen: ' + e.message, 6000); }
}
$('#fileInsert').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f && insertAfter) insertPdfPages(f, insertAfter); });

/* ---------------- Seitenübersicht (Vorschaubilder am Rand) ---------------- */
const panel = $('#pagePanel'), thumbList = $('#thumbList');
const thumbEls = new Map(), thumbQueue = new Set();
let thumbT = 0, pageTarget = null;
let onlyMarks = false;
const RIBBON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v18l-5-4-5 4z" fill="var(--rf, none)" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
function buildPanel() {
  thumbList.innerHTML = ''; thumbEls.clear(); thumbQueue.clear();
  if (!S.note || panel.hidden) return;
  if (onlyMarks && !S.note.pages.some(p => p.mark)) onlyMarks = false;
  $('#btnMarks').classList.toggle('on', onlyMarks);
  S.note.pages.forEach((p, i) => {
    if (onlyMarks && !p.mark) return;
    const el = document.createElement('div');
    el.className = 'thumb-item' + (p.mark ? ' marked' : '') + (pageSel?.has(p.id) ? ' picked' : ''); el.dataset.id = p.id;
    el.innerHTML = `<button class="thumb-open" aria-label="Zu Seite ${i + 1}"><canvas width="10" height="10"></canvas>${pageSel ? '<span class="thumb-check" aria-hidden="true"></span>' : ''}</button>
      <div class="thumb-row"><span class="thumb-grip" title="Ziehen zum Verschieben (oder die Seite 1 s gedrückt halten)"${onlyMarks ? ' hidden' : ''}>⠿</span><span class="thumb-no">${i + 1}</span>
      <button class="thumb-mark" aria-label="Lesezeichen für Seite ${i + 1}" title="Lesezeichen">${RIBBON}</button>
      <button class="thumb-menu" aria-label="Optionen für Seite ${i + 1}">⋯</button></div>`;
    el.querySelector('canvas').style.aspectRatio = `${p.w} / ${p.h}`;
    thumbList.appendChild(el); thumbEls.set(p.id, el); queueThumb(p.id);
  });
  thumbList.classList.toggle('selecting', !!pageSel);
  syncPageSelBar();
  markCurrentThumb();
}
/* ---- Mehrere Seiten auswählen: kopieren, duplizieren, ausschneiden, in neue Notiz ---- */
let pageSel = null, pageClip = null;
function syncPageSelBar() {
  $('#pageSelBar').hidden = !pageSel;
  $('#btnPageSel').classList.toggle('on', !!pageSel);
  if (!pageSel) return;
  const n = pageSel.size;
  $('#pageSelCount').textContent = n === 1 ? '1 Seite' : `${n} Seiten`;
  document.querySelectorAll('#pageSelBar [data-ps]').forEach(b => { if (b.dataset.ps !== 'done') b.disabled = !n; });
}
function setPageSel(on) { pageSel = on ? new Set() : null; buildPanel(); }
$('#btnPageSel').addEventListener('click', () => { commitText(); if (panel.hidden) togglePanel(true); setPageSel(!pageSel); });
$('#pageSelAll').addEventListener('click', () => { pageSel = new Set(pageSel && pageSel.size === S.note.pages.length ? [] : S.note.pages.map(p => p.id)); buildPanel(); });
const selPages = () => S.note.pages.filter(p => pageSel?.has(p.id));
// Seiten in die Seiten-Zwischenablage: PDF-Hintergründe werden als eigene kleine PDF mitgenommen
async function clipPages(pages) {
  const used = [...new Set(pages.filter(p => p.pdf != null).map(p => p.pdf))];
  let pdf = null; const map = new Map();
  if (used.length && S.origBytes) {
    const { PDFDocument } = PDFLib, base = await PDFDocument.load(S.origBytes, { ignoreEncryption: true }), out = await PDFDocument.create();
    (await out.copyPages(base, used)).forEach(pg => out.addPage(pg));
    pdf = await out.save(); used.forEach((v, k) => map.set(v, k));
  }
  return { pdf, pages: pages.map(p => { const c = structuredClone(p); if (c.pdf != null) c.pdf = map.has(c.pdf) ? map.get(c.pdf) : null; delete c.mark; return c; }) };
}
// Kopien mit neuen Kennungen; PDF-Hintergründe an die Grund-PDF dieser Notiz anhängen
async function materializeClip(clip) {
  let offset = 0;
  if (clip.pdf) {
    const { PDFDocument } = PDFLib;
    let merged;
    if (S.origBytes) {
      const base = await PDFDocument.load(S.origBytes, { ignoreEncryption: true }), src = await PDFDocument.load(clip.pdf);
      offset = base.getPageCount();
      (await base.copyPages(src, src.getPageIndices())).forEach(pg => base.addPage(pg));
      merged = await base.save();
    } else merged = clip.pdf;
    const old = S.pdf;
    S.pdf = await pdfjsLib.getDocument({ data: merged.slice() }).promise; S.origBytes = new Uint8Array(merged);
    await dbPut('blobs', { id: S.note.id, bytes: S.origBytes.slice().buffer });
    old?.destroy();
  }
  return clip.pages.map(p => { const c = structuredClone(p); c.id = uid(); c.items.forEach(it => { it.id = uid(); }); if (c.pdf != null) c.pdf += offset; return c; });
}
async function pasteClipPages(after = currentPage()) {
  if (!pageClip) return toast('Es sind keine Seiten kopiert.');
  commitText();
  let pages;
  try { pages = await materializeClip(pageClip); } catch (e) { return toast('Einfügen fehlgeschlagen: ' + e.message, 6000); }
  const before = pagesSnap(), i = S.note.pages.indexOf(after);
  insertPages(i + 1, pages); pushPagesHist(before);
  pageEls.forEach(pe => { pe.sc = null; }); scheduleRender();
  toast(`${pages.length} Seite(n) eingefügt.`);
}
function removePages(pages) {
  const before = pagesSnap();
  for (const p of pages) {
    S.note.pages.splice(S.note.pages.indexOf(p), 1);
    const pe = pageEls.get(p.id); if (pe) { io.unobserve(pe.el); pe.el.remove(); pageEls.delete(p.id); }
    if (S.sel?.p === p) setSel(null);
  }
  pagesChanged(); pushPagesHist(before);
  return before;
}
async function pageSelAction(a) {
  const pages = selPages(); if (!pages.length && a !== 'done') return;
  if (a === 'done') return setPageSel(false);
  commitText();
  if (a === 'dup') {
    const before = pagesSnap(), last = S.note.pages.indexOf(pages[pages.length - 1]);
    const copies = pages.map(p => { const c = structuredClone(p); c.id = uid(); c.mark = false; c.items.forEach(it => { it.id = uid(); }); return c; });
    insertPages(last + 1, copies); pushPagesHist(before);
    return toast(`${copies.length} Seite(n) dupliziert.`);
  }
  if ((a === 'cut' || a === 'newnote') && pages.length >= S.note.pages.length) return toast('Mindestens eine Seite muss in der Notiz bleiben. Für eine Kopie der ganzen Notiz „Kopieren“ nehmen.', 5000);
  try { pageClip = await clipPages(pages); } catch (e) { return toast('Kopieren fehlgeschlagen: ' + e.message, 6000); }
  if (a === 'copy') { setPageSel(false); return toast(`${pages.length} Seite(n) kopiert. Einfügen: in der Seitenübersicht bei einer Seite „⋯“ → „Kopierte Seiten danach einfügen“ – auch in einer anderen Notiz.`, 6000); }
  if (a === 'cut') { removePages(pages); setPageSel(false); return toast(`${pages.length} Seite(n) ausgeschnitten. Einfügen über „⋯“ an einer Seite. „Rückgängig“ holt sie zurück.`, 6000); }
  if (a === 'newnote') {
    const old = S.note, before = removePages(pages); pageSel = null;
    await closeEditor();                                     // fragt, ob die alte Notiz gespeichert werden soll
    if (S.note === old) {                                    // abgebrochen: Seiten wieder zurück
      S.note.pages = JSON.parse(before); S.undo.pop(); updUndo(); buildPages(); buildPanel(); scheduleRender();
      return;
    }
    const now = Date.now(), note = { id: uid(), title: (old.title || 'Notiz').replace(/\.pdf$/i, '') + ' – Auszug', folder: old.folder || '', created: now, updated: now, unsaved: true, pages: [] };
    let offset = 0;
    if (pageClip.pdf) await dbPut('blobs', { id: note.id, bytes: pageClip.pdf.slice().buffer });
    note.pages = pageClip.pages.map(p => { const c = structuredClone(p); c.id = uid(); c.items.forEach(it => { it.id = uid(); }); if (c.pdf != null) c.pdf += offset; return c; });
    await dbPut('notes', note);
    await openNote(note);
    toast(`Neue Notiz „${note.title}“ mit ${note.pages.length} Seite(n). Titel oben antippen zum Umbenennen.`, 5000);
  }
}
$('#pageSelBar').addEventListener('click', e => { const b = e.target.closest('[data-ps]'); if (b && !b.disabled) pageSelAction(b.dataset.ps); });
$('#btnMarks').addEventListener('click', () => {
  if (!onlyMarks && !S.note.pages.some(p => p.mark)) return toast('Noch keine Lesezeichen. Tippe unter einer Seite auf das Fähnchen.', 3500);
  onlyMarks = !onlyMarks; buildPanel();
});

/* Seiten in der Übersicht am Griff ⠿ ziehen */
let drag = null;
thumbList.addEventListener('pointerdown', e => {
  const g = e.target.closest('.thumb-grip'); if (!g || drag) return;
  e.preventDefault();
  const el = g.closest('.thumb-item');
  drag = { el, pid: e.pointerId, y0: e.clientY, s0: thumbList.scrollTop, before: undefined };
  el.classList.add('dragging');
  try { g.setPointerCapture(e.pointerId); } catch {}
});
thumbList.addEventListener('pointermove', e => {
  if (!drag || e.pointerId !== drag.pid) return;
  const lr = thumbList.getBoundingClientRect();
  if (e.clientY < lr.top + 44) thumbList.scrollTop -= 14; else if (e.clientY > lr.bottom - 44) thumbList.scrollTop += 14;
  drag.el.style.transform = `translateY(${e.clientY - drag.y0 + thumbList.scrollTop - drag.s0}px)`;
  const others = [...thumbList.children].filter(n => n !== drag.el);
  let idx = others.length;
  for (let i = 0; i < others.length; i++) { const r = others[i].getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { idx = i; break; } }
  others.forEach((n, i) => { n.classList.toggle('drop-before', i === idx); n.classList.toggle('drop-after', idx === others.length && i === others.length - 1); });
  drag.before = others[idx]?.dataset.id || null;
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.pid) return;
  const d = drag; drag = null;
  d.el.classList.remove('dragging'); d.el.style.transform = '';
  thumbList.querySelectorAll('.drop-before, .drop-after').forEach(n => n.classList.remove('drop-before', 'drop-after'));
  const p = pageById(d.el.dataset.id);
  if (e.type === 'pointerup' && p && d.before !== undefined) movePageTo(p, d.before);
}
thumbList.addEventListener('pointerup', endDrag);
thumbList.addEventListener('pointercancel', endDrag);
/* Seite 1 s lang gedrückt halten (Finger oder Stift) → sie hängt am Finger und lässt sich verschieben */
let thumbLP = null, thumbNoClick = 0;
thumbList.addEventListener('pointerdown', e => {
  const el = e.target.closest('.thumb-item'); if (!el || drag || e.target.closest('.thumb-row')) return;
  clearTimeout(thumbLP?.t);
  const lp = thumbLP = { pid: e.pointerId, x: e.clientX, y: e.clientY };
  lp.t = setTimeout(() => {
    if (thumbLP !== lp || drag) return;
    thumbLP = null;
    drag = { el, pid: lp.pid, y0: lp.cy ?? lp.y, s0: thumbList.scrollTop, before: undefined };
    drag.el.style.transform = `translateY(${(lp.cy ?? lp.y) - drag.y0}px)`;
    el.classList.add('dragging'); thumbNoClick = performance.now();
    try { thumbList.setPointerCapture(lp.pid); } catch {}
    try { navigator.vibrate?.(25); } catch {}
  }, 1000);
});
thumbList.addEventListener('pointermove', e => {
  const lp = thumbLP; if (!lp || e.pointerId !== lp.pid) return;
  lp.cy = e.clientY;
  if (Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) { clearTimeout(lp.t); thumbLP = null; }   // bewegt = scrollen
});
for (const ev of ['pointerup', 'pointercancel']) thumbList.addEventListener(ev, e => { if (thumbLP && e.pointerId === thumbLP.pid) { clearTimeout(thumbLP.t); thumbLP = null; } });
// während des Ziehens nicht scrollen lassen (sonst bricht der Browser das Ziehen ab)
thumbList.addEventListener('touchmove', e => { if (drag) e.preventDefault(); }, { passive: false });
thumbList.addEventListener('contextmenu', e => e.preventDefault());
function queueThumb(id) {
  if (panel.hidden) return;
  thumbQueue.add(id); clearTimeout(thumbT); thumbT = setTimeout(flushThumbs, 1200);
}
async function flushThumbs() {
  // Vorschaubilder erst in einer Schreibpause erneuern
  if (act) { thumbT = setTimeout(flushThumbs, 800); return; }
  const ids = [...thumbQueue]; thumbQueue.clear();
  for (const id of ids) {
    const p = S.note && pageById(id), el = thumbEls.get(id);
    if (!p || !el) continue;
    try {
      const c = await pageThumb(p, 240), t = el.querySelector('canvas');
      if (!thumbEls.has(id)) continue;
      t.width = c.width; t.height = c.height; t.getContext('2d').drawImage(c, 0, 0);
    } catch {}
  }
}
function markCurrentThumb() {
  if (panel.hidden || !S.note) return;
  const cur = currentPage();
  thumbEls.forEach((el, id) => el.classList.toggle('current', id === cur.id));
}
let scrollT = 0;
wrap.addEventListener('scroll', () => { if (!scrollT) scrollT = setTimeout(() => { scrollT = 0; markCurrentThumb(); }, 150); }, { passive: true });

function togglePanel(show = panel.hidden) {
  panel.hidden = !show; prefs.panel = show; savePrefs();
  $('#btnPages').classList.toggle('on', show);
  if (S.note) { layout(); buildPanel(); }
}
$('#btnPages').addEventListener('click', () => { commitText(); togglePanel(); });
$('#btnPanelAdd').addEventListener('click', () => addPage(S.note.pages[S.note.pages.length - 1]));
thumbList.addEventListener('click', e => {
  const item = e.target.closest('.thumb-item'); if (!item) return;
  if (thumbNoClick && performance.now() - thumbNoClick < 30000) { thumbNoClick = 0; return; }   // Loslassen nach dem Ziehen öffnet die Seite nicht
  const p = pageById(item.dataset.id); if (!p) return;
  if (e.target.closest('.thumb-mark')) return toggleMark(p);
  if (e.target.closest('.thumb-grip')) return;
  if (pageSel && !e.target.closest('.thumb-menu')) {             // Auswahl-Modus: antippen = an/abwählen
    pageSel.has(p.id) ? pageSel.delete(p.id) : pageSel.add(p.id);
    item.classList.toggle('picked', pageSel.has(p.id)); syncPageSelBar(); return;
  }
  const menu = e.target.closest('.thumb-menu');
  if (menu) {
    pageTarget = p;
    const i = S.note.pages.indexOf(p), pop = $('#pagePop');
    pop.querySelector('[data-p="mark"]').textContent = p.mark ? 'Lesezeichen entfernen' : 'Lesezeichen setzen';
    pop.querySelector('[data-p="up"]').disabled = i === 0;
    pop.querySelector('[data-p="down"]').disabled = i === S.note.pages.length - 1;
    pop.querySelector('[data-p="del"]').disabled = S.note.pages.length < 2;
    $('#pagePaste').hidden = !pageClip;
    if (pageClip) $('#pagePaste').textContent = `${pageClip.pages.length} kopierte Seite(n) danach einfügen`;
    showPop(pop, menu);
  } else showWholePage(p);
});
/* Ganze Seite zeigen: so weit zoomen, dass die Seite vollständig auf den Bildschirm passt, und dorthin springen */
function showWholePage(p) {
  const b = baseScale(), z = Math.min((wrap.clientHeight - 24) / (p.h * b), (wrap.clientWidth - 32) / (p.w * b));
  S.zoom = clamp(z, S.note.pages.some(q => q.endless) ? 0.1 : 0.2, 5); layout();
  const r = pageEls.get(p.id).el.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
  wrap.scrollTop += r.top - wr.top - 12;
  wrap.scrollLeft += (r.left + r.width / 2) - (wr.left + wr.width / 2);
  scheduleRender(); markCurrentThumb();
}
$('#pagePop').addEventListener('click', e => {
  const a = e.target.closest('button')?.dataset.p, p = pageTarget; if (!a || !p) return;
  hidePops();
  if (a === 'dup') duplicatePage(p);
  else if (a === 'add') addPage(p);
  else if (a === 'bg') openBgDlg(p);
  else if (a === 'mark') toggleMark(p);
  else if (a === 'pdf') pickInsertPdf(p);
  else if (a === 'paste') pasteClipPages(p);
  else if (a === 'up') movePage(p, -1);
  else if (a === 'down') movePage(p, 1);
  else if (a === 'del') deletePage(p);
});

/* ---------------- Seitenhintergrund ---------------- */
let bgTarget = null;
function openBgDlg(p = currentPage()) {
  const free = S.note.pages.filter(x => x.pdf == null);
  if (!free.length) return toast('PDF-Seiten haben einen festen Hintergrund. Füge eine leere Seite ein, um ein Muster zu wählen.', 5000);
  bgTarget = p;
  const f = $('#bgForm'), ref = p.pdf == null ? p : free[0];
  f.elements.bgPattern.value = ref.bg === 'pdf' ? 'blank' : ref.bg;
  f.elements.bgColor.value = ref.paper || '#ffffff';
  f.elements.bgScope.value = p.pdf == null ? 'one' : 'all';
  f.querySelector('[name="bgScope"][value="one"]').disabled = p.pdf != null;
  $('#bgScopeOne').textContent = `Seite ${S.note.pages.indexOf(p) + 1}`;
  $('#bgNote').hidden = free.length === S.note.pages.length;
  const mg = ref.mg || defMargin();
  $('#mgOn').checked = !!ref.mg;
  [['mgT', 't'], ['mgB', 'b'], ['mgL', 'l'], ['mgR', 'r']].forEach(([id, k]) => $('#' + id).value = mg[k]);
  $('#mgVals').classList.toggle('off', !ref.mg);
  $('#bgDlg').showModal();
}
$('#mgOn').addEventListener('change', () => $('#mgVals').classList.toggle('off', !$('#mgOn').checked));
$('#bgDlg').addEventListener('close', () => {
  if ($('#bgDlg').returnValue !== 'ok' || !S.note || !bgTarget) return;
  const f = new FormData($('#bgForm'));
  const before = pagesSnap();
  const targets = (f.get('bgScope') === 'all' ? S.note.pages : [S.note.pages.find(p => p.id === bgTarget.id)]).filter(p => p && p.pdf == null);
  for (const p of targets) {
    p.bg = f.get('bgPattern') || 'blank'; p.paper = f.get('bgColor') || '#ffffff';
  }
  // Druckbereich gilt für alle eigenen Seiten der Notiz
  const v = id => clamp(+$('#' + id).value || 0, 0, 60);
  const mg = $('#mgOn').checked ? { t: v('mgT'), b: v('mgB'), l: v('mgL'), r: v('mgR') } : null;
  if (mg) prefs.margin = mg;
  prefs.marginOff = !mg; savePrefs();
  for (const p of S.note.pages) {
    if (p.pdf != null) continue;
    if (mg) p.mg = mg; else delete p.mg;
    const pe = pageEls.get(p.id); if (pe) pe.sc = null;
    queueThumb(p.id);
  }
  scheduleRender(); markDirty(); pushPagesHist(before);
  toast(targets.length > 1 ? `Hintergrund für ${targets.length} Seiten geändert.` : 'Hintergrund geändert.');
});

/* ---------------- Notizen öffnen/anlegen ---------------- */
async function openNote(note) {
  Object.assign(S, { note, undo: [], redo: [], sel: null, editing: null, zoom: 1, fileDirty: !!note.unsaved, pdf: null, origBytes: null,
    snapshot: { pages: JSON.stringify(note.pages), unsaved: !!note.unsaved } });
  S.handle = revive((await dbGet('handles', note.id))?.handle) || null;
  if (S.handle?.name) note.title = S.handle.name;            // verknüpfte PDF: Titel = Dateiname
  const b = await dbGet('blobs', note.id);
  if (b) {
    S.origBytes = new Uint8Array(b.bytes);
    try { S.pdf = await pdfjsLib.getDocument({ data: S.origBytes.slice() }).promise; }
    catch (e) { toast('PDF konnte nicht gelesen werden: ' + e.message); }
  }
  $('#library').hidden = true; $('#editor').hidden = false;
  $('#noteTitle').value = note.title;
  updState(); updUndo(); updToolbar();
  panel.hidden = !prefs.panel; $('#btnPages').classList.toggle('on', !!prefs.panel);
  buildPages(); buildPanel(); wrap.scrollTop = 0; wrap.scrollLeft = 0;
  if (sharedImgs.length) setTimeout(flushSharedImgs, 300);
}
/* Beim Schließen nie still überschreiben: fragen, was mit den Änderungen passieren soll */
function askClose() {
  const dlg = $('#closeDlg');
  $('#closeMsg').textContent = S.handle
    ? `„${S.handle.name}“ hat Änderungen, die noch nicht in der Datei sind.`
    : 'Diese Notiz ist noch nicht als PDF-Datei gespeichert.';
  dlg.querySelector('[data-choice="save"]').hidden = !S.handle;
  $('#closeSaveLabel').textContent = S.handle ? `In „${S.handle.name}“ speichern` : '';
  dlg.querySelector('[data-choice="saveAs"] b').textContent = S.handle ? 'Als neue Datei speichern …' : 'Als PDF-Datei speichern …';
  dlg.querySelector('[data-choice="saveAs"] span').textContent = S.handle ? 'Das Original bleibt unverändert' : 'Du wählst den Speicherort, z. B. Nextcloud';
  return new Promise(res => {
    const onClick = e => {
      const b = e.target.closest('[data-choice]'); if (!b) return;
      dlg.removeEventListener('click', onClick); dlg.removeEventListener('cancel', onCancel);
      dlg.close(); res(b.dataset.choice);
    };
    const onCancel = () => { dlg.removeEventListener('click', onClick); dlg.removeEventListener('cancel', onCancel); res('cancel'); };
    dlg.addEventListener('click', onClick); dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}
async function closeEditor() {
  commitText();
  if (saving) await saving;                            // laufendes Speichern erst abschließen
  if (S.fileDirty) {
    const choice = await askClose();
    if (choice === 'cancel') return;
    if (choice === 'save' && !(await saveToFile(false))) return;
    if (choice === 'saveAs' && !(await saveToFile(true))) return;
    if (choice === 'discard') {
      S.note.pages = JSON.parse(S.snapshot.pages); S.note.unsaved = S.snapshot.unsaved;
    }
  }
  try { S.note.thumb = await Promise.race([makeThumb(), new Promise((_, rej) => setTimeout(rej, 4000))]); } catch {}
  await saveLocal();
  const pdf = S.pdf;
  S.note = null; S.pdf = null; S.origBytes = null; S.handle = null; setSel(null);
  pageEls.forEach(pe => { io.unobserve(pe.el); freePage(pe); }); pageEls.clear(); pagesHost.innerHTML = '';
  thumbList.innerHTML = ''; thumbEls.clear();
  pdf?.destroy();
  $('#editor').hidden = true; $('#library').hidden = false;
  renderLibrary();
}
/* Kleine Vorschau einer Seite (Bibliothek, Seitenübersicht) */
async function pageThumb(p, W) {
  const r = W / p.w, pdf = S.pdf;
  const c = document.createElement('canvas'); c.width = W; c.height = Math.round(p.h * r);
  const ctx = c.getContext('2d');
  if (p.pdf != null && pdf) {
    // PDF-Hintergrund der Vorschau nur einmal rendern und dann wiederverwenden
    const cache = pdf._thumbBg ||= new Map(), key = p.pdf + ':' + W + ':' + (p.noteW || 0);
    let bg = cache.get(key);
    if (!bg) {
      bg = document.createElement('canvas'); bg.width = c.width; bg.height = c.height;
      const bx = bg.getContext('2d'); bx.fillStyle = '#fff'; bx.fillRect(0, 0, bg.width, bg.height);
      const pg = await pdf.getPage(p.pdf + 1);
      await pg.render({ canvasContext: bx, viewport: pg.getViewport({ scale: r }) }).promise;
      if (p.noteW) { bx.setTransform(r, 0, 0, r, 0, 0); drawNoteArea(bx, p); }
      cache.set(key, bg);
    }
    ctx.drawImage(bg, 0, 0);
    ctx.setTransform(r, 0, 0, r, 0, 0); await paintOverlay(ctx, p, false);
  } else { ctx.setTransform(r, 0, 0, r, 0, 0); await paintOverlay(ctx, p, true); }
  return c;
}
const makeThumb = async () => (await pageThumb(S.note.pages[0], 300)).toDataURL('image/jpeg', 0.75);

// Standard-Rand für neue Notizen: 10 mm rundum (anpassbar im Hintergrund-Dialog)
function defMargin() { return prefs.margin || { t: 10, b: 10, l: 10, r: 10 }; }
async function newNote(paper, orient, size = 'A4') {
  const f = PAPER[size] || A4, endless = size === 'E', [w, h] = endless ? [A4[1], A4[0]] : orient === 'l' ? [f[1], f[0]] : f;
  const now = Date.now();
  const note = {
    id: uid(), title: 'Notiz vom ' + new Date().toLocaleDateString('de-DE', { day: 'numeric', month: 'long' }),
    folder: S.folder, created: now, updated: now, pages: [{ id: uid(), w, h, bg: paper, pdf: null, items: [], ...(endless ? { endless: true } : prefs.marginOff ? {} : { mg: { ...defMargin() } }) }]
  };
  await dbPut('notes', note);
  if (endless && !prefs.endlessHint) { prefs.endlessHint = true; savePrefs(); setTimeout(() => toast('Endlos-Papier: Es wächst automatisch, sobald du nahe am Rand schreibst – in jede Richtung. Gespeichert wird der beschriebene Bereich (höchstens A0).', 7500), 600); }
  openNote(note);
}

async function importPdf(file, handle) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let doc;
  try { doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise; }
  catch (e) { return toast('Diese Datei ist keine lesbare PDF: ' + e.message, 6000); }
  // Bearbeitbare Ebene aus einer früher gespeicherten Datei wiederherstellen
  let restored = null, orig = bytes, foreign = false;
  try {
    const att = Object.values((await doc.getAttachments()) || {});
    const j = att.find(a => a.filename === DATA_NAME), o = att.find(a => a.filename === ORIG_NAME);
    if (j) {
      const data = JSON.parse(new TextDecoder().decode(j.content));
      if (data.app === 'notizbuch' && Array.isArray(data.pages)) {
        // Wurde die Datei inzwischen in einer anderen App verändert? Dann gilt der aktuelle Dateiinhalt.
        if (data.sig && pdfSignature(await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true })) !== data.sig) foreign = true;
        else { restored = data; orig = o ? new Uint8Array(o.content) : null; }
      }
    }
  } catch {}
  let pages;
  if (restored) pages = restored.pages;
  else {
    pages = [];
    for (let i = 0; i < doc.numPages; i++) {
      const vp = (await doc.getPage(i + 1)).getViewport({ scale: 1 });
      pages.push({ id: uid(), w: vp.width, h: vp.height, bg: 'pdf', pdf: i, items: [] });
    }
  }
  doc.destroy();
  // Gleiche Datei schon einmal geöffnet? Dann dieselbe Notiz weiterverwenden.
  let existing = null;
  if (handle) {
    for (const row of await dbAll('handles')) {
      try { if (await revive(row.handle).isSameEntry(handle)) { existing = await dbGet('notes', row.id); break; } } catch {}
    }
  }
  // Ungespeicherte Änderungen aus der App nicht stillschweigend durch den Dateiinhalt ersetzen
  if (existing?.unsaved) {
    await openNote(existing);
    toast('Diese Datei hat noch Änderungen, die nur in der App liegen. Du siehst den Stand aus der App.', 6000);
    return;
  }
  const now = Date.now();
  const note = {
    id: existing?.id || uid(), title: file.name, fileName: file.name,
    folder: existing ? existing.folder : S.folder, created: existing?.created || now, updated: now, pages
  };
  if (orig) await dbPut('blobs', { id: note.id, bytes: orig.slice().buffer }); else await dbDel('blobs', note.id);
  if (handle) await dbPut('handles', { id: note.id, handle });
  await dbPut('notes', note);
  await openNote(note);
  // Datei ohne Endung .pdf geöffnet (z. B. in Nextcloud ohne Endung gespeichert): anbieten, sie als „Name.pdf“ neu zu speichern
  if (handle && !/\.pdf$/i.test(handle.name) && (await askPdfExt(handle.name, 'open')) === 'add') {
    await saveToFile(true, handle.name.replace(/\.+$/, '') + '.pdf');
    return;
  }
  if (!restored && !prefs.noteAreaHint) {
    prefs.noteAreaHint = true; savePrefs();
    setTimeout(() => toast('Tipp: Menü ⋮ → „Notizfläche neben PDF an/aus“ setzt rechts neben jede Seite eine karierte Fläche für Notizen.', 7000), 5500);
  }
  if (restored) toast('Deine Schrift ist wieder bearbeitbar.');
  else if (foreign) toast('Diese PDF wurde in einer anderen App verändert. Du siehst den aktuellen Stand. Ältere Schrift lässt sich nur noch mit „Abdecken“ entfernen.', 8000);
  else if (!handle) toast('Die Datei ist nur als Kopie geöffnet. „Speichern“ fragt nach einem Speicherort.', 5000);
}
async function openPdfFlow() {
  if (!FSA) return $('#filePdf').click();
  try {
    const [h] = await window.showOpenFilePicker({ types: [{ description: 'PDF-Dokument', accept: { 'application/pdf': ['.pdf'], 'application/octet-stream': [] } }], multiple: false });
    await importPdf(await h.getFile(), h);
  } catch (e) { if (e.name !== 'AbortError') toast('Öffnen fehlgeschlagen: ' + e.message, 6000); }
}
$('#filePdf').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importPdf(f, null); });

/* ---------------- Bibliothek ---------------- */
/* Ordner sind Pfade wie „Uni/Mathe/Analysis/Kapitel 1“ – beliebig tief verschachtelt */
const parentOf = f => f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
const leafOf = f => f.slice(f.lastIndexOf('/') + 1);
const inFolder = (nf, f) => !f || nf === f || (nf || '').startsWith(f + '/');
const cleanName = n => (n || '').replace(/\//g, '-').replace(/\s+/g, ' ').trim();
function allFolders(notes) {
  const set = new Set();
  for (const f of [...prefs.folders, ...notes.map(n => n.folder)]) {
    if (!f) continue;
    const parts = f.split('/'); for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('/'));
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'de'));
}
async function newFolderIn(parent) {
  const n = cleanName(prompt(parent ? `Neuer Unterordner in „${leafOf(parent)}“:` : 'Name des neuen Ordners:'));
  if (!n) return null;
  const f = parent ? parent + '/' + n : n;
  prefs.folders = [...new Set([...prefs.folders, f])]; savePrefs();
  return f;
}
/* Ordner umbenennen/verschieben: alle Pfade mit diesem Anfang anpassen (Notizen und leere Ordner) */
async function remapFolder(from, to) {
  const map = f => f === from ? to : f && f.startsWith(from + '/') ? (to ? to + f.slice(from.length) : f.slice(from.length + 1)) : f;
  prefs.folders = [...new Set(prefs.folders.map(map).filter(Boolean))]; savePrefs();
  for (const n of await dbAll('notes')) if (inFolder(n.folder, from) && n.folder) { n.folder = map(n.folder); await dbPut('notes', n); }
}
async function renderLibrary() {
  const notes = (await dbAll('notes')).sort((a, b) => b.updated - a.updated);
  const folders = allFolders(notes);
  if (S.folder && !folders.includes(S.folder)) S.folder = '';
  // Pfad: Notizbuch › Uni › Mathe  (antippen = dorthin springen, ⋯ = Ordner bearbeiten)
  const cb = $('#crumbs'); cb.innerHTML = '';
  const crumb = (label, val) => {
    const b = document.createElement('button'); b.textContent = label;
    if (S.folder === val) b.classList.add('cur');
    b.onclick = () => { S.folder = val; renderLibrary(); };
    cb.appendChild(b);
  };
  crumb('Notizbuch', '');
  if (S.folder) {
    const parts = S.folder.split('/');
    parts.forEach((p, i) => { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '›'; cb.appendChild(s); crumb(p, parts.slice(0, i + 1).join('/')); });
    const m = document.createElement('button'); m.className = 'fmenu'; m.textContent = '⋯'; m.title = 'Ordner bearbeiten';
    m.onclick = e => showPop($('#folderPop'), e.currentTarget);
    cb.appendChild(m);
  }
  // wie im Explorer: Unterordner als Kacheln vorne in der Liste, darunter nur die Notizen, die direkt in diesem Ordner liegen
  const fbox = $('#folders'); fbox.innerHTML = '';
  const subs = folders.filter(f => parentOf(f) === S.folder);
  const add = document.createElement('button'); add.className = 'chip add'; add.textContent = S.folder ? '+ Unterordner' : '+ Ordner';
  add.onclick = async () => { const f = await newFolderIn(S.folder); if (f) { S.folder = f; renderLibrary(); } };
  fbox.appendChild(add);

  const q = S.search.trim().toLowerCase();
  // ohne Suche: nur Notizen direkt in diesem Ordner. Mit Suche: auch in allen Unterordnern (mit Ordnerpfad)
  const list = q ? notes.filter(n => inFolder(n.folder, S.folder) && n.title.toLowerCase().includes(q))
    : notes.filter(n => (n.folder || '') === S.folder);
  const grid = $('#noteGrid'); grid.innerHTML = '';
  if (!q) for (const f of subs) {
    const nN = notes.filter(n => n.folder === f).length, nF = folders.filter(x => parentOf(x) === f).length;
    const card = document.createElement('article'); card.className = 'card folder-card';
    card.innerHTML = `<button class="card-open"><div class="thumb folder-thumb"><svg viewBox="0 0 64 52" aria-hidden="true"><path d="M4 10a4 4 0 0 1 4-4h16l6 6h26a4 4 0 0 1 4 4v28a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z"/></svg></div></button>
      <div class="card-meta"><div class="card-text"><div class="card-title"></div><div class="card-sub"></div></div></div>`;
    card.querySelector('.card-title').textContent = leafOf(f);
    card.querySelector('.card-sub').textContent = [nN ? `${nN} ${nN === 1 ? 'Notiz' : 'Notizen'}` : '', nF ? `${nF} ${nF === 1 ? 'Ordner' : 'Ordner'}` : ''].filter(Boolean).join(' · ') || 'leer';
    card.querySelector('.card-open').onclick = () => { S.folder = f; renderLibrary(); };
    grid.appendChild(card);
  }
  for (const n of list) {
    const card = document.createElement('article'); card.className = 'card'; card.dataset.id = n.id;
    card.innerHTML = `<button class="card-open"><div class="thumb"></div></button>
      <div class="card-meta"><div class="card-text"><div class="card-title"></div><div class="card-sub"></div></div>
      <button class="card-menu" aria-label="Optionen">⋯</button></div>`;
    if (n.thumb) { const img = new Image(); img.src = n.thumb; img.alt = ''; card.querySelector('.thumb').appendChild(img); }
    card.querySelector('.card-title').textContent = n.title;
    const sub = card.querySelector('.card-sub');
    const rel = n.folder && n.folder !== S.folder ? (S.folder ? n.folder.slice(S.folder.length + 1) : n.folder) : '';
    sub.textContent = fmtDate(n.updated) + (rel ? ' · ' + rel.replace(/\//g, ' › ') : '');
    if (n.fileName) { const bd = document.createElement('span'); bd.className = 'badge'; bd.textContent = 'PDF'; sub.prepend(bd); }
    if (n.unsaved && n.fileName) { const u = document.createElement('span'); u.className = 'badge unsaved'; u.textContent = 'nicht gespeichert'; u.title = 'Änderungen liegen nur in der App, nicht in der Datei'; sub.append(u); }
    card.querySelector('.card-open').onclick = () => openNote(n);
    card.querySelector('.card-menu').onclick = e => { cardTarget = n; showPop($('#cardPop'), e.currentTarget); };
    grid.appendChild(card);
  }
  $('#emptyLib').hidden = list.length > 0 || subs.length > 0 || !!q || !!S.folder;
}
let cardTarget = null;
$('#cardPop').addEventListener('click', async e => {
  const c = e.target.closest('button')?.dataset.c; if (!c || !cardTarget) return;
  hidePops();
  const n = cardTarget;
  if (c === 'rename') { const t = prompt('Neuer Titel:', n.title); if (t && t.trim()) { n.title = t.trim(); await dbPut('notes', n); } }
  else if (c === 'move') { const f = await pickFolder(`„${n.title}“`, n.folder || ''); if (f !== null) { n.folder = f; await dbPut('notes', n); } }
  else if (c === 'copy') {
    // Kopie mit allem Geschriebenen (und dem Original-PDF); sie ist nicht mit der Datei in Nextcloud verknüpft
    const f = await pickFolder(`„${n.title}“`, n.folder || '', null, 'kopieren');
    if (f === null) return;
    const now = Date.now(), cp = structuredClone(n);
    Object.assign(cp, { id: uid(), title: n.title.replace(/\.pdf$/i, '') + ' (Kopie)', folder: f, created: now, updated: now });
    delete cp.unsaved;
    const bl = await dbGet('blobs', n.id);
    await dbPut('notes', cp);
    if (bl) await dbPut('blobs', { ...bl, id: cp.id });
    toast('Kopie erstellt' + (f ? ` in „${leafOf(f)}“` : '') + '.');
  }
  else if (c === 'delete') {
    if (!confirm(`„${n.title}“ aus dem Notizbuch löschen?${n.fileName ? ' Die Datei in Nextcloud bleibt erhalten.' : ''}`)) return;
    await dbDel('notes', n.id); await dbDel('blobs', n.id); await dbDel('handles', n.id);
  }
  renderLibrary();
});
/* Ordner auswählen (eingerückte Liste aller Ordner); null = abgebrochen, '' = ohne Ordner */
async function pickFolder(what, cur, exclude = null, verb = 'verschieben') {
  const dlg = $('#moveDlg'), box = $('#moveList');
  $('#moveMsg').textContent = `${what} ${verb} nach:`;
  dlg.querySelector('h2').textContent = verb === 'kopieren' ? 'In Ordner kopieren' : 'In Ordner verschieben';
  const folders = allFolders(await dbAll('notes')).filter(f => !exclude || !inFolder(f, exclude));
  box.innerHTML = '';
  const row = (label, val, depth) => {
    const b = document.createElement('button'); b.dataset.mv = 'f:' + val; b.textContent = label;
    b.style.paddingLeft = 10 + depth * 22 + 'px';
    if (val === cur) b.classList.add('cur');
    box.appendChild(b);
  };
  row('Ohne Ordner (oberste Ebene)', '', 0);
  folders.forEach(f => row('📁 ' + leafOf(f), f, f.split('/').length));
  const r = await dialogChoice(dlg, 'mv');
  if (r === 'cancel') return null;
  if (r === 'new') { const f = await newFolderIn(S.folder); return f; }
  return r.slice(2);
}
$('#folderPop').addEventListener('click', async e => {
  const c = e.target.closest('button')?.dataset.f; if (!c || !S.folder) return;
  hidePops();
  const f = S.folder, parent = parentOf(f);
  if (c === 'new') { const nf = await newFolderIn(f); if (nf) S.folder = nf; }
  else if (c === 'rename') {
    const n = cleanName(prompt('Neuer Name des Ordners:', leafOf(f))); if (!n || n === leafOf(f)) return;
    const to = parent ? parent + '/' + n : n;
    await remapFolder(f, to); S.folder = to;
  } else if (c === 'move') {
    const dest = await pickFolder(`Ordner „${leafOf(f)}“`, parent, f);
    if (dest === null || dest === parent || inFolder(dest, f)) return;
    const to = dest ? dest + '/' + leafOf(f) : leafOf(f);
    await remapFolder(f, to); S.folder = to;
  } else if (c === 'delete') {
    const where = parent ? `„${leafOf(parent)}“` : 'die oberste Ebene';
    if (!confirm(`Ordner „${leafOf(f)}“ löschen?\nDie Notizen und Unterordner darin werden nicht gelöscht, sondern nach ${where} verschoben.`)) return;
    // Inhalt eine Ebene nach oben
    const map = x => x === f ? parent : x.startsWith(f + '/') ? (parent ? parent + '/' : '') + x.slice(f.length + 1) : x;
    prefs.folders = [...new Set(prefs.folders.map(map).filter(Boolean))]; savePrefs();
    for (const n of await dbAll('notes')) if (n.folder && inFolder(n.folder, f)) { n.folder = map(n.folder); await dbPut('notes', n); }
    S.folder = parent;
  }
  renderLibrary();
});
$('#search').addEventListener('input', e => { S.search = e.target.value; renderLibrary(); });
$('#btnOpenPdf').addEventListener('click', openPdfFlow);

/* ---------------- Sicherung aller Notizen (eine Datei, z. B. in Nextcloud) ---------------- */
function b64encode(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64decode(str) {
  const s = atob(str), u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}
async function createBackup() {
  const notes = await dbAll('notes'), blobs = await dbAll('blobs');
  if (!notes.length) return toast('Es gibt noch keine Notizen zum Sichern.');
  // stückweise zusammensetzen, damit auch große PDFs nicht den Speicher sprengen
  const parts = [`{"app":"notizbuch-backup","version":1,"created":${Date.now()},"folders":${JSON.stringify(prefs.folders)},"notes":${JSON.stringify(notes)},"blobs":[`];
  blobs.forEach((b, i) => parts.push(`${i ? ',' : ''}{"id":${JSON.stringify(b.id)},"b64":"`, b64encode(new Uint8Array(b.bytes)), '"}'));
  parts.push(']}');
  const blob = new Blob(parts, { type: 'application/json' });
  const name = `Notizbuch-Sicherung-${new Date().toISOString().slice(0, 10)}.json`;
  try {
    if (FSA) {
      const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'Notizbuch-Sicherung', accept: { 'application/json': ['.json'] } }] });
      const w = await h.createWritable(); await w.write(blob); await w.close();
      toast(`${notes.length} Notizen in „${h.name}“ gesichert.`, 4500);
    } else {
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`Sicherung mit ${notes.length} Notizen heruntergeladen.`, 4500);
    }
    prefs.lastBackup = Date.now(); savePrefs();
  } catch (e) { if (e.name !== 'AbortError') toast('Sicherung fehlgeschlagen: ' + e.message, 6000); }
}
async function restoreBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { return toast('Diese Datei ist keine lesbare Sicherung.', 5000); }
  if (data.app !== 'notizbuch-backup' || !Array.isArray(data.notes)) return toast('Diese Datei ist keine Notizbuch-Sicherung.', 5000);
  const local = new Map((await dbAll('notes')).map(n => [n.id, n]));
  // Nur übernehmen, was hier fehlt oder in der Sicherung neuer ist
  const take = data.notes.filter(n => !local.has(n.id) || (n.updated || 0) > (local.get(n.id).updated || 0));
  const skipped = data.notes.length - take.length;
  if (!take.length) return toast('Alle Notizen aus der Sicherung sind hier schon aktuell.', 4500);
  if (!confirm(`${take.length} Notiz(en) aus der Sicherung übernehmen?${skipped ? ` ${skipped} sind hier schon gleich oder neuer und bleiben unverändert.` : ''}`)) return;
  const blobs = new Map((data.blobs || []).map(b => [b.id, b.b64]));
  for (const n of take) {
    if (blobs.has(n.id)) await dbPut('blobs', { id: n.id, bytes: b64decode(blobs.get(n.id)).buffer });
    await dbPut('notes', n);
  }
  prefs.folders = [...new Set([...prefs.folders, ...(data.folders || [])])]; savePrefs();
  await renderLibrary();
  toast(`${take.length} Notiz(en) wiederhergestellt.`, 4500);
}
$('#btnBackup').addEventListener('click', e => $('#backupPop').hidden ? showPop($('#backupPop'), e.currentTarget) : hidePops());
$('#backupPop').addEventListener('click', async e => {
  const b = e.target.closest('button')?.dataset.b; if (!b) return;
  hidePops();
  if (b === 'save') return createBackup();
  if (!FSA) return $('#fileBackup').click();
  try {
    const [h] = await window.showOpenFilePicker({ types: [{ description: 'Notizbuch-Sicherung', accept: { 'application/json': ['.json'] } }] });
    await restoreBackup(await h.getFile());
  } catch (err) { if (err.name !== 'AbortError') toast('Öffnen fehlgeschlagen: ' + err.message, 6000); }
});
$('#fileBackup').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) restoreBackup(f); });
$('#btnNewNote').addEventListener('click', () => {
  const f = $('#newForm');
  f.elements.size.value = prefs.newSize || 'A4';
  f.querySelector(`[name="orient"][value="${prefs.newOrient === 'l' ? 'l' : 'p'}"]`).checked = true;
  $('#newDlg').showModal();
});
$('#newDlg').addEventListener('close', () => {
  if ($('#newDlg').returnValue !== 'ok') return;
  const f = new FormData($('#newForm'));
  prefs.newSize = f.get('size') || 'A4'; prefs.newOrient = f.get('orient'); savePrefs();
  newNote(f.get('paper'), f.get('orient'), prefs.newSize);
});

/* ---------------- Editor-Kopf ---------------- */
$('#btnBack').addEventListener('click', closeEditor);
$('#btnSave').addEventListener('click', () => saveToFile(false));
$('#btnUndo').addEventListener('click', undo);
$('#btnRedo').addEventListener('click', redo);
$('#noteTitle').addEventListener('input', e => { S.note.title = e.target.value; clearTimeout(S.saveT); S.saveT = setTimeout(saveLocal, 700); });
$('#noteTitle').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

document.addEventListener('keydown', e => {
  if (!S.note || S.editing || e.target.matches('input, select, textarea')) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveToFile(false); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel) { e.preventDefault(); selAction('del'); }
});
let resizeT;
window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => S.note && layout(), 120); });
document.addEventListener('visibilitychange', () => { if (document.hidden && S.note) { commitText(); saveLocal(); } });

/* ---------------- Start ---------------- */
buildSwatches(); updToolbar();
$('#fsaWarn').hidden = FSA;
renderLibrary();
if ('launchQueue' in window) {
  // Als installierte App mit einer PDF geöffnet („Öffnen mit …“)
  window.launchQueue.setConsumer(async params => {
    const h = params.files && params.files[0];
    if (h) { if (S.note) await closeEditor(); importPdf(await h.getFile(), h); }
  });
}
/* Updates: Die neue Version wird im Hintergrund geladen. Sobald sie bereit ist, lädt die App neu.
   In der Übersicht passiert das sofort, im Editor erst nach dem Schließen der Notiz (nichts geht verloren). */
$('#toolbar2').addEventListener('pointerdown', e => { if (S.editing && e.target.closest('button')) e.preventDefault(); });
$('#toolbar2').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !S.note) return;
  if (b.id === 'btnFormula') openFormula(currentPage());
  else if (b.id === 'btnTable') openGrid('table', currentPage());
  else if (b.id === 'btnPlot') openPlot(currentPage());
  else if (b.id === 'btnStatik') { buildStatikPop(); showPop($('#statikPop'), b); }
  else if (b.id === 'btnBar') {
    // Stab zeichnen arbeitet mit dem Stift (wie die Bemaßung)
    if (prefs.tool !== 'pen') { prefs.bar = true; prefs.dim = false; setTool('pen'); } else { prefs.bar = !prefs.bar; if (prefs.bar) prefs.dim = false; updToolbar(); }
    savePrefs();
    if (prefs.bar && !prefs.barHint) { prefs.barHint = true; savePrefs(); toast('Stab: von Punkt zu Punkt ziehen. An Knoten und auf Balken rastet er ein und verbindet sich mit dem System. Lager: System markieren und Knoten antippen.', 7000); }
  }
  else if (b.id === 'btnDim') {
    // Bemaßung arbeitet mit dem Stift: aus einem anderen Werkzeug heraus gleich Stift + Bemaßung
    if (prefs.tool !== 'pen') { prefs.dim = true; prefs.bar = false; setTool('pen'); } else { prefs.dim = !prefs.dim; if (prefs.dim) prefs.bar = false; savePrefs(); updToolbar(); }
    savePrefs();
    if (prefs.dim && !prefs.dimHint) { prefs.dimHint = true; savePrefs(); toast('Bemaßung: von Punkt zu Punkt ziehen – oder mit dem Stift über eine Linie schweben und sie antippen. Maßstab über den Knopf daneben.', 7000); }
  }
  else if (b.id === 'btnScale') { syncScalePop(); showPop($('#scalePop'), b); }
});
// Magnet: tippen = an/aus, lang drücken (oder auf ▾) = Menü
let magLP = 0, magOpened = false;
function syncSnapPop() {
  $('#snOn').checked = prefs.magnet !== false;
  document.querySelectorAll('#snapPop [data-sk]').forEach(c => c.checked = (prefs.snapK || {})[c.dataset.sk] !== false);
  $('#snapPop .snap-kinds').classList.toggle('off', prefs.magnet === false);
}
function openSnapPop() { syncSnapPop(); showPop($('#snapPop'), $('#btnMagnet')); }
$('#btnMagnet').addEventListener('pointerdown', () => { magOpened = false; clearTimeout(magLP); magLP = setTimeout(() => { magOpened = true; navigator.vibrate?.(12); openSnapPop(); }, 500); });
for (const t of ['pointerup', 'pointerleave', 'pointercancel']) $('#btnMagnet').addEventListener(t, () => clearTimeout(magLP));
$('#toolbar2').addEventListener('click', e => {
  if (!e.target.closest('#btnMagnet')) return;
  if (magOpened) { magOpened = false; return; }                     // war langes Drücken: Menü ist offen
  if (e.target.closest('.mg-dd')) return openSnapPop();
  prefs.magnet = prefs.magnet === false; savePrefs(); updToolbar();
  if (!prefs.magHint) { prefs.magHint = true; savePrefs(); toast('Tipp: Magnet-Knopf lang drücken – dort wählst du aus, was einrasten soll (Ecken, Karo, Winkel …).', 5000); }
  else toast(prefs.magnet ? 'Einrasten an.' : 'Einrasten aus – alles frei.', 1800);
});
$('#snapPop').addEventListener('change', e => {
  const c = e.target;
  if (c.id === 'snOn') prefs.magnet = c.checked;
  else if (c.dataset.sk) { prefs.snapK = { ...(prefs.snapK || {}), [c.dataset.sk]: c.checked }; if (c.checked) prefs.magnet = true; }
  savePrefs(); updToolbar(); syncSnapPop();
});
// alte Einstellungen übernehmen (Hilfslinien- und Karo-Knopf gibt es nicht mehr)
if (prefs.snapK == null && (prefs.guides === false || prefs.gridSnap === false)) { prefs.snapK = { guides: prefs.guides !== false, grid: prefs.gridSnap !== false }; savePrefs(); }
const APP_VERSION = 134;
const versionText = NATIVE ? `Version ${APP_VERSION} · Android-App ${window.NATIVE_APP.version}` : `Version ${APP_VERSION}`;
$('#appVersion').textContent = versionText;
$('#settingsVersion').textContent = versionText;
/* Android-App: version.json auf der GitHub-Seite sagt, welche App-Version aktuell ist.
   Ist sie neuer, wird die APK geladen und der Android-Installer geöffnet (der Nutzer bestätigt dort). */
const UPDATE_INFO = 'https://merleverde.github.io/notizbuch/download/version.json';
let updateInfo = null;
async function checkForUpdates(manual) {
  if (!NATIVE) return manual && toast('Updates gibt es nur in der Android-App.');
  if (manual) toast('Suche nach Updates …', 2000);
  try {
    let src = UPDATE_INFO; try { src = localStorage.getItem('notizbuch.updateUrl') || UPDATE_INFO; } catch {}   // nur zum Testen änderbar
    // GitHub Pages hält version.json bis zu 10 Minuten im Zwischenspeicher – der Zusatz ?t=… holt immer den neuesten Stand
    const info = await window.NATIVE_APP.checkUpdate(src + (src.includes('?') ? '&' : '?') + 't=' + Date.now());
    info.base = src;
    try { localStorage.setItem('notizbuch.updateChecked', String(Date.now())); } catch {}
    if (+info.versionCode > window.NATIVE_APP.versionCode) {
      updateInfo = info;
      showUpdBadge();
      // Fenster von selbst nur einmal pro App-Start; der orange Knopf oben bleibt sichtbar
      if (manual || !updateLater) openUpdateDlg();
    } else if (manual) toast(`Du hast die neueste Version (${window.NATIVE_APP.version}).`, 3000);
  } catch (e) {
    if (manual) toast('Keine Verbindung zur Update-Seite. Bitte später nochmal versuchen.', 4000);
  }
}
function showUpdBadge() {
  document.querySelectorAll('.upd-badge').forEach(b => { b.hidden = false; b.textContent = 'Update ' + updateInfo.versionName; });
}
function openUpdateDlg() {
  if (!updateInfo || $('#updateDlg').open) return;
  $('#updateMsg').textContent = `Version ${updateInfo.versionName} ist verfügbar (installiert: ${window.NATIVE_APP.version}). Deine Notizen bleiben beim Aktualisieren erhalten.`;
  $('#updateDlg').showModal();
}
document.querySelectorAll('.upd-badge').forEach(b => b.addEventListener('click', () => { commitText(); hidePops(); openUpdateDlg(); }));
$('#updateDlg').addEventListener('cancel', () => { updateLater = true; });   // Zurück-Taste = „Später“
$('#updateDlg').addEventListener('click', async e => {
  const u = e.target.closest('[data-u]')?.dataset.u; if (!u) return;
  $('#updateDlg').close();
  if (u === 'later') updateLater = true;
  if (u !== 'install' || !updateInfo) return;
  commitText(); if (S.note) await saveLocal();          // lokaler Stand ist gesichert, bevor die App ersetzt wird
  toast('Update wird geladen …', 60000);
  try {
    const url = new URL(updateInfo.apk || 'Notizbuch.apk', updateInfo.base || UPDATE_INFO).href + '?v=' + updateInfo.versionCode;
    const r = await window.NATIVE_APP.installUpdate(url);
    if (r.needsPermission) toast('Bitte „Apps aus dieser Quelle zulassen“ einschalten, dann zurück und nochmal „Jetzt installieren“.', 9000);
    else toast('Bestätige jetzt im Android-Fenster „Aktualisieren“.', 6000);
  } catch (err) { toast('Update fehlgeschlagen: ' + err.message, 6000); }
});
window.nativeUpdateProgress = pct => { if (pct >= 0) toast(`Update wird geladen … ${pct} %`, 60000); };
window.nativeUpdateFailed = msg => toast('Update nicht installiert: ' + msg, 6000);

$('#btnUpdate').addEventListener('click', () => { hidePops(); checkForUpdates(true); });
$('#btnSettings').addEventListener('click', e => $('#settingsPop').hidden ? (buildAddons(), showPop($('#settingsPop'), e.currentTarget)) : hidePops());
/* Add-ons: Zusatzpakete, die man in den Einstellungen ein- und ausschalten kann (weitere einfach hier ergänzen) */
var ADDONS = [   // var: wird schon beim Start (updToolbar) gebraucht
  { id: 'statik', title: 'Statik (Bauwesen)', desc: 'Auflager, statische Systeme und Lasten als Stempel', def: true },
  { id: 'stahl', title: 'Stahlbauprofile', desc: 'Querschnitte: IPE, HEA, HEB, U, L, T, Z, Rohre, Rund- und Flachstahl', def: true },
  { id: 'mathe', title: 'Mathematik', desc: 'Koordinatensysteme (2D, 3D) und Polarkoordinaten als Stempel', def: true },
  { id: 'fluss', title: 'Flussdiagramm', desc: 'Symbole wie in yEd: Prozess, Entscheidung, Start/Ende, Daten, Dokument …', def: true }
];
function addonOn(id) { return (prefs.addons || {})[id] ?? (ADDONS || []).find(a => a.id === id)?.def ?? true; }
function buildAddons() {
  const box = $('#addonList'); box.innerHTML = '';
  for (const a of ADDONS) {
    const l = document.createElement('label'); l.className = 'check';
    l.innerHTML = `<input type="checkbox" data-addon="${a.id}"><span><b></b><small></small></span>`;
    l.querySelector('b').textContent = a.title; l.querySelector('small').textContent = a.desc;
    l.querySelector('input').checked = addonOn(a.id);
    box.appendChild(l);
  }
}
$('#addonList').addEventListener('change', e => {
  const id = e.target.dataset.addon; if (!id) return;
  prefs.addons = { ...(prefs.addons || {}), [id]: e.target.checked };
  const pre = { statik: 's:', stahl: 'p:', mathe: 'm:', fluss: 'f:' }[id];
  if (pre && !e.target.checked && (prefs.stamp || '').startsWith(pre)) prefs.stamp = 'check';
  savePrefs(); updToolbar();
  toast(e.target.checked ? 'Add-on eingeschaltet.' : 'Add-on ausgeschaltet. Schon gesetzte Zeichen bleiben erhalten.');
});
$('#settingsPop').addEventListener('click', e => {
  const s = e.target.closest('[data-s]')?.dataset.s; if (!s) return;
  hidePops();
  if (s === 'update') checkForUpdates(true);
  else if (s === 'tutorial') openTutorial();
  else if (s === 'news') showNews(Object.keys(CHANGELOG).sort((a, b) => verCmp(b, a)), 'Neuigkeiten');
});
/* ---------------- Kurzanleitung ---------------- */
const TUTORIAL = [
  { t: 'Willkommen im Notizbuch', i: '#btnSettings', h: `<p>Diese Kurzanleitung zeigt dir alle Funktionen. Mit <b>Weiter</b> blätterst du, <b>Schließen</b> beendet sie jederzeit – du findest sie wieder unter ⚙ → Kurzanleitung.</p>
    <h3>Die Übersicht</h3><ul>
    <li><b>Neue Notiz</b> legt ein leeres Heft an, <b>PDF öffnen</b> holt eine PDF (z. B. aus Nextcloud) zum Beschreiben.</li>
    <li><b>Suche</b> findet Notizen nach ihrem Titel.</li>
    <li><b>Ordner</b>: wie im Explorer: in einem Ordner siehst du nur seine eigenen Notizen, Unterordner erscheinen als gelbe Ordner-Kacheln – antippen öffnet sie. Oben steht der Pfad (z. B. Notizbuch › Uni › Mathe), antippen springt zurück; ⋯ daneben benennt den Ordner um, verschiebt oder löscht ihn. Die Suche findet auch Notizen in Unterordnern.</li>
    <li><b>⋯ neben dem Ordnernamen</b>: Unterordner anlegen, umbenennen, verschieben, löschen (der Inhalt rutscht eine Ebene nach oben).</li>
    <li><b>⋯ an einer Notiz</b>: umbenennen, in einen Ordner verschieben oder kopieren, löschen.</li></ul>` },
  { t: 'Schreiben mit dem Stift', i: '[data-tool="pen"]', h: `<ul>
    <li><b>Doppelt auf den Stift tippen</b> öffnet die Stiftarten (Füller, Kugelschreiber, Bleistift, Pinsel, Kalligrafie) und ein Farbband mit 10 Farben plus eigener Farbe (+).</li>
    <li>Die <b>Strichstärke</b> wählst du mit den drei Punkten oder dem Regler. Lange auf einen Punkt drücken speichert die aktuelle Stärke darauf.</li>
    <li>Jedes Werkzeug merkt sich <b>seine eigene Farbe</b>.</li>
    <li><b>Form erkennen</b>: Am Ende eines Strichs den Stift kurz halten – aus der Kritzelei wird eine saubere Linie, ein Kreis oder ein Rechteck.</li>
    <li><b>Bemaßung</b> (Fachleiste, zweite Reihe): Von Punkt A zu Punkt B ziehen (rastet an Ecken und Linienenden ein, pinker Kreis), absetzen, dann irgendwo aufsetzen und seitlich ziehen – die Maßlinie wandert parallel heraus; kurz tippen = so lassen. Später mit dem Lasso: mittlerer Griff = Abstand, Endgriffe = Messpunkte. Daneben stellst du <b>Maßstab</b> (z. B. 1:50), Einheit und Nachkommastellen ein. Die Zahl lässt sich überschreiben: Maß markieren → „Maßzahl ändern“ – wahlweise passt sich das Objekt an, oder es ändert sich nur die Beschriftung; die Enden kannst du mit dem Lasso verschieben, die Zahl rechnet sich neu.</li>
    <li><b>S Pen-Taste</b> gedrückt halten = Radierer. <b>Kritzeln</b> über Geschriebenes löscht es (abschaltbar im Menü ⋮).</li>
    <li><b>Lange auf eine freie Stelle drücken</b> zeigt „Einfügen“, wenn etwas kopiert ist (Stift oder Finger 2 Sekunden ruhig halten).</li></ul>` },
  { t: 'Textmarker und Zauberstift', i: '[data-tool="marker"]', h: `<h3>Textmarker</h3><ul>
    <li>Legt sich standardmäßig <b>hinter</b> die Schrift, damit sie lesbar bleibt (Knopf in der Leiste).</li>
    <li>Die <b>Transparenz</b> stellst du mit dem Regler-Knopf ein.</li>
    <li>Auf PDF-Seiten rastet er an den Textzeilen ein.</li></ul>
    <h3>Zauberstift</h3><ul>
    <li>Farbe und Stärke wählen, dann über Striche, Formen oder Text fahren – sie übernehmen den Stil.</li></ul>` },
  { t: 'Radierer', i: '[data-tool="eraser"]', h: `<ul>
    <li><b>Bereich</b>: löscht nur, was unter dem Radierer liegt – auch Teile von Formen und Linien.</li>
    <li><b>Ganze Striche</b>: ein Strich wird komplett gelöscht.</li>
    <li><b>Abdecken</b>: übermalt mit Papierweiß – auch Schrift aus anderen Apps in einer PDF.</li>
    <li>Tippst du nach dem Radieren eine Farbe an, bist du sofort wieder beim letzten Stift.</li></ul>` },
  { t: 'Lasso: auswählen und bearbeiten', i: '[data-tool="lasso"]', h: `<ul>
    <li>Um Objekte herumfahren: <b>im Uhrzeigersinn</b> wird nur markiert, was <b>vollständig</b> im Lasso liegt (<b>violett</b>). <b>Gegen den Uhrzeigersinn</b> wird alles markiert, was das Lasso <b>berührt</b> (<b>gelb</b>). Einzelnes Antippen markiert ein Objekt.</li>
    <li><b>Griffe</b>: Ecken = Größe (Seitenverhältnis bleibt), Seiten = nur Breite oder Höhe, oberer Kreis = drehen. Bei Linien und Pfeilen ziehst du direkt die Enden.</li>
    <li><b>Verschieben</b>, auch auf eine andere Seite – am Rand scrollt es mit. Dabei erscheinen kurz <b>Hilfslinien</b> (pink), wenn eine Kante oder Mitte auf einer Linie mit einem anderen Objekt oder der Seitenmitte liegt – das Objekt rastet dort ein. Abschaltbar im Menü ⋮.</li>
    <li><b>Ausrichten</b> (in der Leiste): mehrere markierte Objekte links, mittig, rechts, oben oder unten aneinander ausrichten oder gleichmäßig verteilen. Ein einzelnes Objekt wird an der Seite ausgerichtet.</li>
    <li>Leiste: <b>Text/Formel bearbeiten</b>, Stil ändern, Ebene, Kopieren, Ausschneiden, Duplizieren, Als Stempel, Löschen.</li>
    <li>Ist Text markiert, ändern Größe, Schriftart und Fett oben in der Leiste <b>nur diesen Text</b>.</li>
    <li>Farbe antippen färbt die Auswahl um.</li></ul>` },
  { t: 'Text und Formeln', i: '[data-tool="text"]', h: `<ul>
    <li>Mit dem Text-Werkzeug auf das Blatt tippen und schreiben. Vorhandenen Text antippen bearbeitet ihn.</li>
    <li><b>Größe</b> 4 bis 44, <b>Schriftart</b> (Standard, Serif, Schreibmaschine, Schreibschrift) und <b>Fett</b>.</li>
    <li><b>▦ Tabelle</b>: Zeilen, Spalten und Kopfzeile wählen und die Zellen gleich ausfüllen. Markierte Tabelle → „Tabelle bearbeiten“ ändert Inhalt und Größe; mit dem Lasso an Ecken und Seiten breiter oder höher ziehen.</li>
    <li><b>∑ Formel</b>: Mathe in LaTeX eingeben (z. B. \\frac{a}{b}), mit Tasten für häufige Zeichen. Formel antippen bearbeitet sie wieder.</li></ul>` },
  { t: 'Formen und Zirkel', i: '[data-tool="shape"]', h: `<ul>
    <li>Rechteck, Ellipse, Dreieck, Linie und Pfeil aufziehen. Linien rasten bei 0°, 45° und 90° ein.</li>
    <li><b>Pfeilspitze</b>: Form (offen, gefüllt, spitz) und Größe (klein, mittel, groß).</li>
    <li><b>Füllung</b> aus, hell (20 %) oder voll; <b>gestrichelte</b> Linie.</li>
    <li><b>Zirkel</b>: Mittelpunkt setzen, Radius ziehen, dann am Kreis herumfahren – rastet bei Viertel-, Halb- und Vollkreis ein.</li></ul>` },
  { t: 'Stempel und Add-ons', i: '[data-tool="stamp"]', h: `<ul>
    <li><b>Stempel ▾</b>: Häkchen, Kreuz, Stern, Smileys, Datum, „Erledigt“ – und deine eigenen (etwas mit dem Lasso markieren → „Als Stempel“).</li>
    <li><b>Statik ▾</b>: Auflager, statische Systeme und Lasten. Auflager und Lasten sitzen mit dem Anschlusspunkt dort, wo du tippst.</li>
    <li><b>Stahl ▾</b>: Querschnitte von IPE, HEA, HEB, U, L, T, Z, Rohren, Rund- und Flachstahl.</li>
    <li><b>Mathe ▾</b>: 2D- und 3D-Koordinatensysteme, Polarkoordinaten und „Matrix einfügen …“ (Größe und Klammern frei wählbar, Einträge in LaTeX).</li>
    <li><b>Fluss ▾</b>: Flussdiagramm-Symbole wie in yEd (Prozess, Entscheidung, Start/Ende, Daten, Dokument, Datenbank …). Text mit dem Text-Werkzeug hinein, Verbindungen mit Pfeilen.</li>
    <li>Größe über den Regler. Alles besteht aus normalen Linien und Texten – du kannst es also verschieben, ändern und radieren.</li>
    <li>Die Pakete Statik, Stahl, Mathe und Fluss sind <b>Add-ons</b>: unter ⚙ → Add-ons einzeln ein- und ausschaltbar.</li></ul>` },
  { t: 'Seiten, Bilder und Ansicht', i: '#btnImage', h: `<ul>
    <li><b>Bild</b> einfügen und danach mit dem Lasso verschieben, drehen und skalieren.</li>
    <li><b>Seitenübersicht</b> (Kachel-Knopf oben): Seiten anspringen, Lesezeichen sehen.</li>
    <li><b>Menü ⋮</b>: Seite einfügen, duplizieren, löschen, Hintergrund (blanko, liniert, kariert, Punkte …), PDF-Seiten einfügen, Lesezeichen.</li>
    <li><b>Zoomen</b> mit zwei Fingern, <b>scrollen</b> mit dem Finger (Schwung geht weiter). Im Menü: „Mit dem Finger zeichnen“ und „Zoom zurücksetzen“.</li>
    <li><b>Rückgängig / Wiederholen</b> mit den Pfeilen oben.</li></ul>` },
  { t: 'Speichern, Sicherung und Updates', i: '#btnSave', h: `<ul>
    <li><b>Als PDF speichern</b> bzw. <b>Speichern</b> schreibt die Notiz als PDF, z. B. direkt in Nextcloud. Eine geöffnete PDF wird überschrieben; „Speichern unter …“ legt eine neue Datei an.</li>
    <li>„Schrift in der PDF bearbeitbar halten“: Beim nächsten Öffnen in der App kannst du alles weiter bearbeiten.</li>
    <li>Ein orangefarbenes „nicht gespeichert“ zeigt Änderungen, die noch nicht in der Datei sind.</li>
    <li><b>Sicherung</b> (Übersicht oben): alle Notizen in eine Datei sichern und wiederherstellen.</li>
    <li><b>Updates</b> sucht die App beim Öffnen von selbst; ein oranger Knopf zeigt eine neue Version. Danach kannst du dir die Neuigkeiten zeigen lassen.</li></ul>` }
];
let tutPage = 0;
function renderTut() {
  const p = TUTORIAL[tutPage];
  $('#tutTitle').textContent = p.t;
  $('#tutBody').innerHTML = p.h; $('#tutBody').scrollTop = 0;
  const ic = p.i && document.querySelector(p.i + ' svg');
  $('#tutIcon').innerHTML = ic ? ic.outerHTML : '';
  $('#tutDots').innerHTML = TUTORIAL.map((_, i) => `<i class="${i === tutPage ? 'on' : ''}"></i>`).join('');
  $('#tutDlg [data-t="prev"]').disabled = tutPage === 0;
  $('#tutDlg [data-t="next"]').textContent = tutPage === TUTORIAL.length - 1 ? 'Fertig' : 'Weiter';
}
function openTutorial() { tutPage = 0; renderTut(); $('#tutDlg').showModal(); }
$('#tutDlg').addEventListener('click', e => {
  const a = e.target.closest('[data-t]')?.dataset.t; if (!a) return;
  if (a === 'close' || (a === 'next' && tutPage === TUTORIAL.length - 1)) return $('#tutDlg').close();
  tutPage = clamp(tutPage + (a === 'next' ? 1 : -1), 0, TUTORIAL.length - 1); renderTut();
});

/* ---------------- Neuigkeiten nach einem Update ---------------- */
const CHANGELOG = {
  '11.5': ['Neues Statik-Fenster (wie der Plotter): im Statik-Menü „Statik-Fenster“ oder System antippen → „Statik-Fenster“. Stäbe im 0,25-m-Raster ziehen, Knoten antippen für Lager, Momentengelenk, Koordinaten in m', 'Lasten bleiben auf dem Stab: Einzellasten, Momente und Streckenlasten lassen sich nur entlang des Stabs verschieben und rasten an Knoten ein; beim Verschieben eines Knotens wandern sie mit', 'Trapez- und Teillasten: q links und q rechts getrennt eingeben, Bereich von … bis … in m – die Berechnung nutzt genau diese Werte', 'Symbolgröße für das ganze System; „Lager- und Gelenkgröße“ vergrößert jetzt auch das Momentengelenk', 'Live-Anzeige: statisch bestimmt / n-fach unbestimmt / verschieblich; Rückgängig im Fenster'],
  '11.4': ['Plotter und Zahlen-Dialoge: war „ABC“ (normale Tastatur) an, ließ sich die Rechen-Tastatur kaum benutzen – jetzt schließt jede Taste der Rechen-Tastatur die Samsung-Tastatur und tippt direkt ins Feld; beim Öffnen ist immer die Rechen-Tastatur aktiv'],
  '11.3': ['Bild einfügen: Bilder aus Nextcloud (über „Durchsuchen“) werden jetzt gleich beim ersten Mal eingefügt – die App wartet, bis die Datei heruntergeladen ist', 'Pipette neben den Farben (auch im Stift-Menü): über die Seite fahren, die Lupe zeigt die Farbe unter dem Finger, loslassen übernimmt sie genau'],
  '11.2': ['Plotter: „Beispiele“ heißt jetzt „Funktionen und Anwendung“ – Vorlagen sortiert wie die Vorlesung (Kurven, Funktionen f(x,y), Ableiten, Extrema, Vektorfelder, Integrale), kurz benannt, 3D-Vorlagen markiert', 'Neue Vorlagen: Extrema und Sattelpunkte, Extrema auf der Fläche, Tangentialebene, Richtungsableitung, Magnetfeld eines Leiters, Fläche z = f(x,y)'],
  '11.1': ['Bilder aus anderen Apps (z. B. GeoGebra): „Teilen“ → Notizbuch – das Bild landet auf der offenen Seite', 'Plotter: „Extrema/Sattelpunkte“ markiert Max, Min und Sattelpunkte von f(x,y) automatisch (2D unter „Mehr“, 3D unter „Analyse“)', 'Plotter 3D: Tangentialebene, Gradient und Richtungsableitung in einem Punkt P – mit Schnittkurve, Tangente und dem Wert D_v f(P)', 'Maßzahl ändern, Linie genau, Rechteck genau: eigene Zahlen-Tastatur wie im Plotter (✓ = übernehmen, „ABC“ = normale Tastatur) – die Samsung-Tastatur springt nicht mehr auf „Automatisch“, die eingegebene Zahl bleibt; bei Winkeln wird „°“ ergänzt'],
  '11.0': ['Plotter: Zahlenfelder (Pfeile, Linien) nutzen jetzt die Rechen-Tastatur – keine Samsung-Tastatur mehr, nichts springt, und es wird nicht mehr versehentlich ins vorige Feld getippt', 'Plotter: Vektorfelder mit sehr starken Stellen (z. B. 1/r am Leiter) – überlange Pfeile werden gekürzt, die übrigen bleiben gut sichtbar', 'Plotter: Vektorfeld-Option „gleich lang“ (2D und 3D) zeigt nur die Richtung', 'Plotter 3D: bis zu 15 Pfeile je Achse'],
  '10.9': ['Schreiben: Die Seite springt beim Aufsetzen des Stifts nicht mehr zur Seite (vorher entstand dabei oft ein ungewollter waagerechter Strich)'],
  '10.8': ['Plotter: Rechen-Tastatur und „Verstanden als“ stehen unten fest – beim Scrollen bewegen sich nur noch die Funktionen', 'Plotter: Schieberegler für Parameter (c …) jetzt direkt unter der Vorschau', 'Plotter: Buchstaben-Tasten a, b, c, k, λ, φ, z auf der Rechen-Tastatur – für Parameter wie c braucht man die normale Tastatur nicht mehr; λ (oder „lambda“) geht als Parameter'],
  '10.7': ['Plotter: Trennbalken zwischen Eingaben und Vorschau – ziehen macht die Vorschau kleiner oder größer (wird gemerkt), doppelt tippen = Standard', 'Plotter-Beispiel „Lagrange mit Regler“: c schieben, bis die Gerade die Ellipse berührt – dort sind grad f und grad g parallel', 'Plotter 3D: Flächen in der Form g(x,y,z) = c (z. B. Kugel x^2+y^2+z^2 = 1, Ebene x+y+z = c, auch mehrere mit ;) und Gradientenpfeile an Punkten – damit geht Lagrange auch mit drei Variablen; Beispiel „3D-Lagrange“'],
  '10.6': ['Plotter: Das Fenster nutzt jetzt den ganzen Bildschirm – die Vorschau ist viel größer', 'Plotter: eine leere f(x)-Zeile zeigt keine Fehlermeldung mehr', 'Plotter einfacher: „+ Hinzufügen …“ zeigt alle Arten mit Beispiel; jede Zeile hat einen Titel und beim Tippen eine kurze Erklärung; Zusatzoptionen sind unter „Mehr“ eingeklappt', 'Plotter: Knopf „Beispiele“ – fertige Beispiele (Lagrange, Sattelpunkt, Gradient, Vektorfeld, Bereich, Polar, Kugel …) antippen und abwandeln'],
  '10.5': ['Formel-Schreibfeld: Hinweis, die Formel wie auf Papier zu schreiben (Bruchstrich, Wurzel, Hochzahl) statt den LaTeX-Code; geschweifte Klammern werden erkannt', 'Plotter: mehrere Niveaulinien pro Zeile (40; -40) und Kurven „links = rechts“ (y^2 = x^3/3); falsche Eingaben rechts vom = melden jetzt Zeile und Feld', 'Plotter: Punkte mit Beschriftung, Gradientenpfeile (grad f), Vektorfelder mit div/rot-Hintergrund, Bereiche aus Ungleichungen (und, oder, nicht), Polarkurven r(φ), Fläche zwischen zwei Graphen', 'Plotter: Parameter (a, c, k …) mit Schieberegler; 3D mit mehreren Flächen, Punkten, Parameterfläche (z. B. Kugel) und Vektorfeld', 'Plotter: „Verstanden als“ zeigt, wie die Formel gelesen wurde (z. B. 9/2y = (9/2)·y); |x| für den Betrag; kleines e ist immer die Eulersche Zahl (10er-Potenz mit großem E); feineres Raster für Höhenlinien (einstellbar)', 'PDF: sehr große Plots werden nicht mehr als Bild, sondern weiter als Vektorgrafik gespeichert'],
  '10.4': ['Statik: Stäbe rasten beim Zeichnen zuverlässig bei 0°, 45° und 90° ein (und an vorhandenen Knoten und Stäben); ein Fangpunkt in der Nähe liefert nur noch die Höhe bzw. die Weite', 'Neuer Knopf „Rastpunkte“ beim Stab-Werkzeug: zusätzliche Rastpunkte im gewählten Abstand (0,1 / 0,25 / 0,5 / 1 m) – beim eingerasteten Winkel wächst die Stablänge in diesen Schritten; standardmäßig aus', 'Winkelmaß ändern mit „Objekt anpassen“: z. B. 90 eingeben – der zweite Stab dreht sich samt allem, was an ihm hängt, um den Eckknoten'],
  '10.3': ['Statik: Kraft oder Moment direkt an einen Knoten bzw. ein Lager setzen – Knoten antippen → „Last an diesem Knoten“: Wert eingeben, Richtung ↓ ↑ → ← oder ↻ ↺ wählen', 'Statik: Knoten selbst auf den Stab legen – Balken antippen → „bei x = … m ab A einfügen“; der Knoten liegt exakt auf dem Stab (auch „Knoten hier einfügen“ und „Teilen“ jetzt ungerundet)', 'Statik: Ergebnisse einzeln ein- und ausschalten (Lager, M, V, N, w) und „Ergebnisse aus/an“ – die Verläufe stehen lückenlos untereinander, lassen sich frei verschieben und bleiben beim Neu-Berechnen an ihrem Ort; „Ergebnisse zurück ans System“ setzt sie wieder unter das Tragwerk', 'Statik: Werte antippen (wie in Ftool) – mit der Auswahl auf eine M-, V- oder N-Linie tippen zeigt den Wert an dieser Stelle; x lässt sich genau eingeben, „Hinschreiben“ setzt die Zahl dauerhaft an die Linie (Statik-Leiste: „Hingeschriebene Werte löschen“)', 'Formel mit dem Stift schreiben: im Formel-Fenster „✍ Mit Stift schreiben“ – eigene Erkennung ganz ohne Internet statt der Tastatur-Handschrift; erkennt Ziffern, Buchstaben, griechische Zeichen, Operatoren sowie Bruch, Wurzel, Hoch- und Tiefstellung und Summen mit Grenzen. Falsch erkanntes Zeichen unten antippen und das richtige wählen – die App lernt dabei deine Schrift und erkennt sie danach besser'],
  '10.2': ['Einrasten aufgeräumt: ein Magnet-Knopf in der zweiten Leiste statt Hilfslinien- und Karo-Knopf. Tippen = alles an/aus (aus = völlig frei), lang drücken = auswählen, was einrastet: Ecken/Mitten/Schnittpunkte, Karo, Winkel, Quadrat/Kreis, Hilfslinien. Fangbereich etwas kleiner', 'Behoben: Langes Drücken mit dem Finger zeigte oft kein „Einfügen“ – Android hat die Berührung nach einer halben Sekunde für die Textauswahl abgebrochen', 'Einfügen: liefert die Android-Zwischenablage nichts, wird das zuletzt in der App Kopierte eingefügt (statt „leer“)'],
  '10.1': ['Mehr Fangpunkte für Bemaßung, Zirkel, Linien und Formen: auch Mitten von Linien/Kanten und Schnittpunkte zweier Linien', 'Am Karo einrasten (neuer Schalter in der Formen-Leiste, Standard an): Formen, Linien, Linienzüge und Zirkel setzen ihre Punkte auf die Kästchen bzw. Punkte des Papiers', 'Einfügen mit dem Finger: schon nach 1 s still Halten (statt 2 s)', 'Einfügen zeigt jetzt auch die zuletzt kopierten Dinge (bis zu 8) als kleine Vorschaubilder – antippen fügt genau das ein', 'Behoben: Meldete das Tablet das Abheben des Stifts nicht, entstand beim nächsten Aufsetzen manchmal eine lange Linie vom alten Strichende zur neuen Stelle. Jetzt beginnt dort ein neuer Strich'],
  '10.0': ['Formen genau: Rechteck oder Ellipse markieren → „Maße …“: Breite und Höhe eingeben (cm, mm oder m im Maßstab), beim Kreis auch den Radius; wahlweise bleibt die Mitte oder die Ecke links oben fest. Neue Werkzeuge Quadrat und Kreis (Kreis: im Mittelpunkt ansetzen, Radius ziehen). Im Formen-Menü „Größe“: feste Breite/Höhe (Quadrat: Seite, Kreis: Durchmesser bzw. Radius) einstellen, dann einfach auf die Seite tippen – „Frei ziehen“ schaltet es aus. Rechteck und Ellipse rasten beim Ziehen auf Quadrat bzw. Kreis ein, wenn Breite und Höhe fast gleich sind; die Größe wird dabei angezeigt. Die Formerkennung macht aus fast quadratischen Rechtecken Quadrate', 'Zirkel rastet an Ecken von Linien, Rechtecken, Vielecken, Bildern und Tabellen ein: Mittelpunkt, Radius sowie Anfang und Ende des Bogens (pinker Kreis = eingerastet)', 'Maßzahl ändern mit drei Möglichkeiten: Objekt anpassen (Statik-Knoten verschiebt sich), nur Maßzahl überschreiben (Objekt bleibt, auch bei einer Zahl) oder automatisch messen'],
  '9.9': ['Linien genau: Linie, Linienzug oder Vieleck markieren → „Maße …“: Länge und Winkel jeder Strecke eingeben (cm, mm oder m im Maßstab), z. B. 10 cm und 0° – ergibt exakt 10,0000 cm. Linien werden ungerundet gespeichert und verschoben, die Länge bleibt exakt. Beim Zeichnen zeigt die Längenanzeige 2 Nachkommastellen'],
  '9.8': ['Statik-Leiste, Ergebnisse: Werte an jeder Stelle (Stab antippen → x eingeben: M, V, N, w; dazu max/min je Stab), Einflusslinien für Lagerkräfte und für M, V, N an einer Stelle nach dem Satz von Land (Einheitsverformung „− 1“ eingeprägt, Biegelinie per Weggrößenverfahren – wie Krätzig 1.5.2/3.2.3), Lastfälle überlagern (z. B. 1,35·LF 1 + 1,5·LF 2 – mit Lasten, Temperatur und Senkungen), Rechenweg Schritt für Schritt (Steifigkeiten, Volleinspannkräfte, Gleichungssystem, Verschiebungen, Kontrolle ΣH/ΣV), Biegelinie − / + mit echter Durchbiegung in mm, wenn EI eingegeben ist', 'Einspannverdrehung: eingeprägte Lagerverdrehung φ an Einspannung/Führung (Knoten-Menü „φ Verdrehung“)', 'Lasten mit Wert: in der Leiste zuerst den Wert eintippen, dann F, M oder q setzen – fertig beschriftet. Last-Knöpfe mit Symbolen; Knoten-/Balken-Menü mit „← zurück“', 'Große Statik-Leiste rechts: erscheint beim Markieren eines Systems (oder einer Last daran) – große Knöpfe für Lasten, Anzeige, Stab zeichnen, „Kopie daneben“ (z. B. zweiter Lastfall) und unten „Berechnen“. Knoten- und Balken-Menü öffnen sich jetzt in der Leiste statt als kleines Fenster'],
  '9.7': ['Statik nach Baustatik II (Drehwinkelverfahren, Grundstäbe 1/2, direkte Steifigkeitsmethode nach Krätzig): Dehnsteifigkeit EA rechnet mit (leer = dehnstarr), Temperatur T_s und ΔT, Lagersenkung δ in mm (Knoten-Menü), Rechenwerte EI, EA, h, α_T und Farbe je Stab; zusätzliche Knotenfedern c_x, c_z, c_φ an jedem Knoten (auch zusammen mit einem Lager); Stabendgelenk – nur ein Stab gelenkig am Knoten angeschlossen (Balken-Menü); Lasten direkt aus der Statik-Seitenleiste einfügen (F, M, q) – danach öffnet sich gleich das Feld für den Wert; Einheiten der Zustandslinien als „M in kNm“ im Balken-Menü; gestrichelte Faser zeigt die Bezugsseite für M und ΔT (Faser wechseln im Balken-Menü)', 'Statik rechnet: System markieren → Seitenleiste „Berechnen“ (Weggrößenverfahren). Auflagerkräfte, M-, V-, N-Linie und Biegelinie erscheinen unter dem System. Lastwerte kommen aus den Beschriftungen (F = 10 kN, q = 5 kN/m, M = 20 kNm), Steifigkeiten aus der Stab-Beschriftung (2EI, EI → ∞), Federn mit c aus dem Knoten-Menü. Die Seitenleiste zeigt auch, ob das System statisch bestimmt ist', 'Stäbe: Strichart normal/dünn/dick/gestrichelt; Raster in m beim Zeichnen und Ziehen', 'Normal-/Querkraftgelenk unterbrechen den Balken jetzt wirklich (kein weißer Fleck mehr auf farbigem Papier); Maße und Lasten ziehen mit, wenn ein System auf eine andere Seite gezogen wird', 'Statik-Lasten: Einzellasten und Momente sind jetzt eigene Objekte – sie rasten an Knoten oder auf Balken ein und wandern mit. Markieren → „Kraft ▾“: Richtung (auch schräg, freier Winkel), Länge, Beschriftung. Streckenlasten bekommen ebenso eine Beschriftung (z. B. q_d = 5 kN/m, _ = tiefgestellt) und dürfen auch zwischen den Knoten enden', 'System markieren → „System ▾“: Knotennamen A, B, C …, Stabnummern, Auflagerkräfte als Pfeile (A_V, A_H, M_A), x/z-Achsen und „Ganzes System bemaßen“ (Kettenmaß, an die Knoten gebunden)', 'Balken-Menü: Beschriftung (EI = konst., EA → ∞, ΔT …); Knoten-Menü: eigener Name und Lagersenkung δ', 'Statik, Fachleiste → „Stab“: Stäbe frei von Punkt zu Punkt zeichnen (Rahmen, Fachwerk, schräge Stäbe). Sie rasten an Knoten und Balken ein und verbinden sich mit dem System', 'Knoten auf einen anderen Knoten ziehen verbindet sie – auch zwei Systeme werden so eins', 'Knoten-Menü: Position genau in m eingeben (bezogen auf einen anderen Knoten), Lagergröße −/+, Lager drehen (90° oder freier Winkel)', 'Neue Lager: Wegfeder, Drehfeder und Parallelführung'],
  '9.6': ['Behoben: „In Ordner verschieben/kopieren“ öffnete seit 9.2 fälschlich den Dialog „Verschieben / Kopieren“ der Auswahl', 'Bild-Knopf: Auswahl „Bild aus Datei / Galerie …“ oder „Aus Zwischenablage einfügen“ (Kopiertes aus der App, Bilder und Text aus anderen Apps) – eingefügt wird in die Mitte der sichtbaren Seite'],
  '9.5': ['Aufgeräumt und robuster: eigene Stempel mit Statik-Systemen bekommen beim Stempeln eigene Verknüpfungen (Maße hängen nicht mehr am falschen System), Knoten löschen hinterlässt keine verwaisten Knoten, Statik-Objekte zeichnen sich schneller neu, alter ungenutzter Code entfernt'],
  '9.4': ['Statik-Knoten: neben dem Momentengelenk auch Normalkraft- und Querkraftgelenk – alle frei mit jedem Lager kombinierbar (z. B. Einspannung mit Normalkraftgelenk direkt davor). Am Balkenende sitzen die Gelenke direkt vor dem Lager im Balken'],
  '9.3': ['Bemaßung sitzt jetzt in der Fachleiste (mit Maßstab und waagrecht/senkrecht/Winkel daneben); antippen schaltet direkt Stift + Bemaßung ein', 'Lineal entfernt', 'Statik-Knoten: „○ Momentengelenk“ zusätzlich zum Lager – z. B. über einem Zwischenlager, so wird aus einem Durchlaufträger eine Kette von Einfeldträgern', 'Streckenlasten sind jetzt änderbar: auf einen Balken getippt spannen sie genau zwischen dessen Knoten und wandern mit. Markiert: Enden verschieben (rasten an Knoten ein), Höhe links/rechts ziehen (so entstehen Dreieck und Trapez), „Lastform ▾“ für Gleichlast, Dreieck, Trapez, Spiegeln und andere Seite'],
  '9.2': ['Statik: markiertes System → Balken antippen (oder „+“) öffnet das Balken-Menü: Knoten genau an dieser Stelle einfügen oder den Balken gleichmäßig in n Felder teilen (Schnellwahl 2–10 oder beliebige Anzahl)', 'Auswahl → „Verschieben …“: um einen genauen Wert nach rechts/unten verschieben (± für links/oben; cm, mm oder m im Maßstab). Mit „Kopieren“ bleibt das Original stehen und es entstehen beliebig viele Kopien im gleichen Abstand'],
  '9.1': ['Fachleiste (zweite Reihe): jetzt auch Matrix und Statik', 'Statische Systeme (Einfeldträger, Kragarm, Durchlaufträger, Rahmen …) bestehen aus Knoten: mit dem Lasso markieren, dann Knoten ziehen (Balken und Lager gehen mit) oder antippen – Lager tauschen (Fest-, Loslager, Einspannung, Gelenk), Kragarm oder Feld anfügen, Knoten löschen. „+“ auf dem Balken fügt einen Knoten ein', 'Bemaßungen an Knoten wachsen mit, wenn ein Knoten verschoben wird. Umgekehrt: Maß markieren → „Maßzahl ändern“ → Zahl eingeben, dann verschiebt sich der Knoten (Text eingeben überschreibt wie bisher nur die Beschriftung)', 'Maßstab, Einheit und Nachkommastellen lassen sich bei markierten Maßen nachträglich ändern (Knopf „1:50 ▾“ in der Auswahlleiste)'],
  '9.0': ['Linienzug/Vieleck: gestrichelte Spur-Hilfslinien – der neue Punkt rastet waagerecht auf gleicher Höhe bzw. senkrecht in gleicher Flucht wie frühere Punkte (z. B. Anfangspunkt) oder Punkte anderer Objekte ein, auch aus der Entfernung. Gilt auch beim Ziehen von Eckpunkten'],
  '8.9': ['Untere Leiste: Schalter für die Hilfslinien beim Verschieben', 'Linienzug/Vieleck: zeigt beim Zeichnen „∥ parallel“ und „⊥ rechtwinklig“ zu vorhandenen Linien (auch zur eigenen vorigen Linie) und rastet dort ein', 'Eckpunkte von Linienzügen und Vielecken lassen sich mit dem Lasso nachträglich ziehen', 'Füllung bleibt stehen, wenn der Rand einer Fläche radiert wird', 'Stil-Menü bei Flächen: Füllung (keine/hell/voll) in eigener Farbe und „Ohne Rand“'],
  '8.8': ['Tabellen formatieren: im Tabellen-Fenster Zelle antippen und Ausrichtung (links/Mitte/rechts, oben/Mitte/unten), Fett, Füllfarbe und Schriftfarbe wählen – für Zelle, Zeile, Spalte oder alle', 'Formeln in Tabellenzellen: Inhalt zwischen $ … $ schreiben, z. B. $\\frac{a}{b}$'],
  '8.7': ['Plot f(x,y): Niveaulinie – hinter „=“ einen Wert c eintragen, dann wird nur die Linie f(x,y) = c gezeichnet (leer = mehrere Höhenlinien wie bisher)', 'Plot-Fenster mit eigener Rechen-Tastatur: Ziffern, Minus, Komma, x, y, π, sin, cos, √ … – „ABC“ schaltet auf die normale Tastatur', 'Bereiche (x, y, t) dürfen negativ sein und auch Ausdrücke wie -pi oder 2pi enthalten'],
  '8.6': ['Einfügen nimmt jetzt auch Bilder und Text aus der Android-Zwischenablage – z. B. Screenshots aus Samsung „Smart Select“/AI Select oder Text aus anderen Apps. Es wird immer das zuletzt Kopierte eingefügt'],
  '8.5': ['Formel, Tabelle und Plot haben eine eigene kleine Leiste unter den Werkzeugen – immer erreichbar, nicht mehr nur beim Text-Werkzeug', '2D-Plot: „+ f(x,y)“ zeichnet eine Funktion von zwei Variablen als Höhenlinienbild über dem gewählten x- und y-Bereich (Anzahl der Linien und Einfärbung wählbar)'],
  '8.4': ['Seitenübersicht: eine Seite 1 Sekunde gedrückt halten (Finger oder Stift), dann an die neue Stelle ziehen'],
  '8.3': ['Stift-Menü öffnet sich jetzt schon mit einmal Tippen auf den gewählten Stift', 'Neu: Textmarker-Menü (Marker gewählt, nochmal tippen) – Breite, Transparenz, Strichart, Farben, „Hinter die Schrift“ und „An PDF-Text einrasten“', 'Mit dem Stift 1 Sekunde über einem Knopf schweben zeigt seinen Namen'],
  '8.2': ['Auswahl-Werkzeug: Lasso nochmal antippen öffnet ein Menü – Lasso (frei), Rechteck (nach rechts ziehen: nur Eingeschlossenes, nach links: alles Berührte) und Mehrfach (jedes weitere Umfahren oder Antippen kommt zur Auswahl dazu)'],
  '8.1': ['Neue Notizen haben jetzt standardmäßig einen Rand von 10 mm rundum – anpassbar oder abschaltbar unter Hintergrund → Druckbereich (die App merkt sich deine Einstellung)'],
  '8.0': ['Seitenhintergrund: Druckbereich mit einstellbarem Rand (oben/unten/links/rechts in mm) – das Muster steht nur innen, außen bleibt das Papier frei. Karos bleiben 5 mm, Millimeterpapier 1 mm; gilt für die ganze Notiz'],
  '7.9': ['Linienzug und Spline können am Ende eine Pfeilspitze haben (Knopf „Pfeilspitze“ neben den Formen)', 'Flussdiagramm: Form und Größe der Pfeilspitze im Auswahlfenster für das nächste Objekt wählbar', 'Stil-Menü: Pfeilspitze bei markierten Linien, Pfeilen und Linienzügen nachträglich ändern oder entfernen'],
  '7.8': ['Vektor (Matrix mit einer Spalte): wählbar, ob die Einträge einen Index (a₁, a₂ …) oder zwei (a₁₁, a₂₁ …) bekommen – die Wahl wird gemerkt'],
  '7.7': ['Matrix: Variable der leeren Einträge frei wählbar (a, b, A, \\lambda …) – so entstehen schnell mehrere allgemeine Matrizen; die zuletzt benutzte wird gemerkt', 'Matrix mit nur einer Spalte = Vektor: Einträge bekommen nur einen Index (a₁, a₂ …)'],
  '7.6': ['Seitenübersicht: Antippen einer Seite zeigt sie komplett auf dem Bildschirm', 'Flussdiagramm: nach dem Stempeln (und bei einem markierten Fluss-Objekt) erscheinen Pfeil-Griffe. Pfeil herausziehen oder antippen, dann das nächste Objekt wählen – es wird am Pfeilende angesetzt, und es geht gleich weiter. Ein Fluss-Objekt wird als Ganzes markiert'],
  '7.5': ['Formeln und Matrizen bleiben beim Heranzoomen gestochen scharf (werden passend zur Zoomstufe neu gezeichnet); im PDF mit doppelter Auflösung'],
  '7.4': ['Alle Stifte (Füller, Kuli, Blei, Pinsel, Kalligrafie) zeichnen auf Wunsch gestrichelt, mit kurzen oder langen Strichen, gepunktet oder Strich-Punkt – im Stift-Menü (doppelt auf den Stift tippen) unter den Stiften wählen; nachträglich über „Stil ändern“', 'Formen → Spline: Punkte nacheinander antippen, die Linie läuft als weiche Kurve durch alle Punkte (letzten Punkt nochmal = fertig, ersten Punkt = geschlossen)'],
  '7.3': ['Neu: Funktionen plotten (Menü ⋮ → „Funktion plotten …“ oder beim Text-Werkzeug „📈 Plot“). 2D: bis zu 5 Funktionen f(x) oder Kurven x(t), y(t) in einem Intervall, mit Gitter und Achsen. 3D: Fläche z = f(x,y) und/oder Raumkurve r(t), mit dem Stift drehbar. Der Plot ist im PDF scharf und lässt sich später über „Plot bearbeiten“ ändern'],
  '7.2': ['Seitenübersicht: mehrere Seiten auswählen (Häkchen-Knopf oben) und dann kopieren, duplizieren, ausschneiden oder in eine neue Notiz verschieben (vorher fragt die App, ob die alte Notiz gespeichert werden soll). Kopierte Seiten lassen sich über „⋯“ an einer Seite einfügen – auch in einer anderen Notiz, PDF-Seiten samt Hintergrund'],
  '7.1': ['Stift-Menü (doppelt auf den Stift tippen) neu: gezeichnete Stifte mit Spitze in der aktuellen Farbe, Stärke-Regler mit − und +, Farben', 'Hauptleiste: doppelt auf eine Farbe tippen öffnet eine Farbpalette – die gewählte Farbe liegt dann auf diesem Knopf', 'Formen → Linienzug: Punkte nacheinander antippen, die Linien hängen zusammen (rasten bei 0°/45°/90° und an Ecken ein). Letzten Punkt nochmal antippen = fertig, ersten Punkt antippen = geschlossene Form'],
  '7.0': ['Neu im Menü ⋮: „Nach dem Speichern FolderSync starten“ – FolderSync lädt gespeicherte PDFs dann sofort in die Cloud hoch, statt auf den nächsten Abgleich zu warten', 'Auswahl: Stil, Ausrichten, Ebene und „Als Stempel“ jetzt als Symbole oben in der Werkzeugleiste; die Leiste an der Auswahl lässt sich am Griff ⠿ verschieben (doppelt tippen = zurück)', 'Stift, Textmarker und Zauberstift zeigen in der Leiste ihre aktuelle Farbe', 'Eigene Lieblingsfarben: lange auf eine Farbe in der Leiste drücken und eine neue wählen (zurücksetzen im Menü ⋮)', 'Mehr Linienarten für Formen: gestrichelt, kurze und lange Striche, gepunktet, Strich-Punkt – beim Zeichnen (Formen → Linienart) und nachträglich über „Stil ändern“'],
  '6.9': ['Neu: „PDF teilen …“ (Menü ⋮) – die PDF über das Android-Teilen-Menü z. B. mit „Nextcloud → Hochladen“ in einen Ordner legen. Funktioniert auch, wenn das Speichern in Nextcloud über die Dateiauswahl scheitert'],
  '6.8': ['Speichern: Kennt die Nextcloud-App die Datei nicht mehr („No file in database …“), erklärt die App jetzt, was zu tun ist, und bietet an, die Datei neu auszuwählen oder als neue Datei zu speichern'],
  '6.7': ['Bemaßung: waagrecht ↔, senkrecht ↕ und Winkel ∠ jetzt als eigene Knöpfe direkt neben „Bemaßung“ (nochmal antippen = normal)'],
  '6.6': ['Bemaßung: Beim seitlichen Verschieben rastet die Maßlinie auf der Linie anderer paralleler Maße ein (pinke Hilfslinie) – so liegen Maßketten genau in einer Flucht', 'Bemaßung nur waagrecht oder nur senkrecht (Maßstab-Menü „1:50 ▾“ → Richtung): bei versetzten Punkten wird nur der Abstand in dieser Achse gemessen. Nochmal antippen = wieder normal', 'Winkelbemaßung (Maßstab-Menü → ∠ Winkel): zwei Linien nacheinander antippen, dann den Bogen mit dem Stift an die gewünschte Stelle ziehen'],
  '6.5': ['Ordner wie im Explorer: in einem Ordner siehst du nur seine eigenen Notizen; Unterordner erscheinen als Ordner-Kacheln und zeigen ihren Inhalt erst beim Öffnen. Die Suche findet weiterhin auch in Unterordnern'],
  '6.4': ['Lasso: im Uhrzeigersinn wird nur markiert, was ganz im Lasso liegt (violett); gegen den Uhrzeigersinn alles, was das Lasso berührt (gelb)'],
  '6.3': ['Statik-Stempel: Feldlänge (cm) gilt jetzt für alle statischen Systeme, den Durchlaufträger, die Rahmen und die Streckenlasten – Lasten passen so genau auf ein Feld. Feld leer lassen = wächst wie früher mit dem Größenregler'],
  '6.2': ['Statik-Stempel: Normalkraftgelenk und Querkraftgelenk (bei den Auflagern)', 'Statik-Stempel: Horizontallast, Dreiecks- und Trapezlast jetzt auch gespiegelt (links höchster Punkt bzw. Pfeil nach links)', 'Statik-Stempel: Durchlaufträger mit frei wählbarer Feldanzahl (1–10) und Feldlänge in cm'],
  '6.1': ['Stift: meldet das Tablet das Abheben nicht, wird nicht mehr neben der schwebenden Spitze weitergezeichnet', 'Stift: bewegt sich die Seite während des Schreibens, bleibt der Strich trotzdem genau unter der Spitze'],
  '6.0': ['Ecken einzeln runden: Rechteck oder Vieleck mit dem Lasso markieren → „Ecken runden“ → Ecke antippen → außen oder innen rund mit eigenem Radius (wie Abrunden im CAD)', 'Lasso und Stift: leichtes Aufdrücken schaltet nicht mehr versehentlich auf Radierer und macht keine dicken Kleckse mehr; der Handballen verschiebt oder malt beim Schreiben nichts mehr; hängende Auswahl reagiert wieder', 'Stift zeichnet auch über einem mit dem Finger angetippten Bild, statt es zu verschieben'],
  '5.9': ['Bemaßung: Mittelpunkt eines Kreises, Bogens oder einer Eckrundung antippen – der Radius wird bemaßt (R …); danach ziehen dreht ihn um den Mittelpunkt', 'Formen: neuer Knopf „Ecken“ – spitz, außen rund oder innen rund mit frei wählbarem Radius (mm); auch für schon gezeichnete Formen im Stil-Menü'],
  '5.8': ['Bögen werden erkannt: Bogen zeichnen und den Stift am Ende kurz ruhig halten – daraus wird ein sauberer Kreisbogen (wie bei Linie, Kreis und Rechteck)'],
  '5.7': ['Endlos-Papier (Neue Notiz → Größe „Endlos“): wächst beim Schreiben am Rand in jede Richtung; im PDF wird der beschriebene Bereich gespeichert, höchstens A0', 'Beim ersten Öffnen einer PDF gibt es einen Hinweis auf die Notizfläche (Menü ⋮)'],
  '5.6': ['Bemaßung: Stift über eine Linie oder Kante schweben lassen – sie leuchtet auf, Antippen bemaßt sie direkt; Ecken werden als Fangpunkt angezeigt', 'Neue Notizen in den Formaten A0 bis A5 (hoch oder quer)', 'PDF mit Notizfläche: Menü ⋮ → „Notizfläche neben PDF-Seiten“ setzt rechts neben jede PDF-Seite eine karierte Fläche für Notizen'],
  '5.5': ['Speichern in die Nextcloud zuverlässiger: Dateien aus „Öffnen mit“ werden erkannt und einmal über die Nextcloud-Dateiauswahl verknüpft, damit Änderungen wirklich hochgeladen werden', 'Beim Überschreiben bleibt kein Rest einer älteren, längeren Datei mehr hängen', 'Nach dem Speichern Hinweis, dass die Nextcloud-App den Upload übernimmt'],
  '5.4': ['Bilder zuschneiden: Bild markieren → „Zuschneiden“, Rahmen an Ecken und Seiten ziehen'],
  '5.3': ['Dämmung jetzt in zwei Varianten: „Dämmung weich“ (Bögen mit sich kreuzenden Schrägen) und „Dämmung hart“ (Zickzack)', 'Stahlbeton: Schraffur unter 45°, abwechselnd durchgezogen und gestrichelt'],
  '5.2': ['Neue Schraffuren für Formen (Bauwesen): Holz mit Faser, Hirnholz, Stahl, Stahlbeton (45°, abwechselnd durchgezogen und gestrichelt), Erdreich, Dämmung weich und Dämmung hart – Knopf neben „Füllung“; bereits gezeichnete Formen über das Stil-Menü schraffieren', 'Schraffuren bleiben im PDF scharfe Linien'],
  '5.1': ['„Einfügen“ erscheint auch mit dem Lasso nicht mehr beim einfachen Antippen – überall nur nach 2 Sekunden ruhigem Halten'],
  '5.0': ['„Einfügen“ erscheint erst nach 3 Sekunden Halten – mit dem Finger und mit dem Stift (nicht mehr aus Versehen)'],
  '4.9': ['Im PDF sind Textfelder, Stempeltexte und Tabellen jetzt echte Schrift statt Bild – am PC beim Heranzoomen gestochen scharf (Schreibschrift bleibt Bild)'],
  '4.8': ['Im PDF ist die Maßzahl der Bemaßung jetzt echte Schrift statt Bild – bleibt am PC beim Zoomen scharf'],
  '4.7': ['Menü ⋮ beim Bearbeiten lässt sich scrollen, wenn es nicht auf den Bildschirm passt', 'Antippen mit dem Finger wählt nur noch Bilder aus (Text und Handschrift nicht mehr)', '„Einfügen“ mit dem Finger: leichtes Zittern bricht das Halten nicht mehr ab'],
  '4.6': ['Mit dem Finger auf ein Objekt, einen Text, ein Bild oder einen Stempel tippen wählt es aus – auch wenn „Mit dem Finger zeichnen“ aus ist. Danach mit dem Finger verschieben, an den Griffen skalieren oder drehen'],
  '4.5': ['Bemaßung wie im CAD: von Punkt zu Punkt messen, dann mit einem zweiten Zug die Maßlinie parallel herausziehen (Maßhilfslinien wachsen mit); Punkte rasten an Ecken und Linienenden ein', 'Bilder, Texte und Stempel lassen sich viel flüssiger verschieben'],
  '4.4': ['Neue Textfelder starten klein und wachsen beim Schreiben mit – danach passt die Breite genau zum Text', 'Verschieben von Texten und Textbausteinen deutlich flüssiger'],
  '4.3': ['Bemaßung neben dem Lineal: Maßlinie mit Maßzahl, Maßstab (1:1 bis 1:500 oder eigener), Einheit und Nachkommastellen einstellbar; Maßzahl lässt sich überschreiben', 'Statik: Durchlaufträger und andere Balkensysteme ohne Gelenkkreis im Balken über den Lagern'],
  '4.2': ['Tabellen wie in LibreOffice: Zeilen, Spalten und Kopfzeile wählen, Zellen ausfüllen, später über „Tabelle bearbeiten“ ändern (▦ Tabelle beim Text-Werkzeug oder im Menü ⋮)', 'Mathe: Matrizen beliebiger Größe (bis 8×8) mit runden, eckigen, Betrags- oder geschweiften Klammern'],
  '4.1': ['Smarte Hilfslinien: Beim Verschieben und Skalieren rasten Objekte an Kanten und Mitten anderer Objekte und an der Seitenmitte ein (im Menü ⋮ abschaltbar)', 'Ausrichten: markierte Objekte links, mittig, rechts, oben, unten ausrichten oder gleichmäßig verteilen'],
  '4.0': ['Add-on Flussdiagramm: 27 Symbole wie in yEd (Prozess, Entscheidung, Start/Ende, Daten, Dokument, Datenbank …)'],
  '3.9': ['Kurzanleitung mit allen Funktionen (⚙ → Kurzanleitung)', 'Nach einem Update werden die Neuigkeiten angeboten – nur wenn du möchtest'],
  '3.8': ['Add-on Mathematik: 2D- und 3D-Koordinatensysteme, Polarkoordinaten'],
  '3.7': ['Add-on Stahlbauprofile: IPE, HEA, HEB, U, L, T, Z, Rohre, Rund- und Flachstahl'],
  '3.6': ['Statik: Lasten (Einzellast, Strecken-, Dreiecks-, Trapezlast, Momente)', 'Einstellungen → Add-ons: Pakete ein- und ausschalten'],
  '3.5': ['Statik-Stempel: Auflager und statische Systeme'],
  '3.4': ['Ordner beliebig tief verschachteln, Pfadzeile oben', 'Notizen in Ordner verschieben oder kopieren'],
  '3.3': ['Text in gespeicherten PDFs ist nicht mehr blass'],
  '3.2': ['Schriftarten für Text', 'Größe und Schrift von markiertem Text genau einstellen'],
  '3.1': ['Stift-Menü mit Farbband', 'Pfeilspitzen in 3 Formen und 3 Größen', 'Lasso markiert nur vollständig umfahrene Objekte', 'Text ab Größe 4, „Text bearbeiten“ in der Auswahl'],
  '3.0': ['Griffe an allen Ecken und Seiten, Linien an beiden Enden ziehen']
};
const verCmp = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
function newsSince(from, to) { return Object.keys(CHANGELOG).filter(v => (!from || verCmp(v, from) > 0) && verCmp(v, to) <= 0).sort((a, b) => verCmp(b, a)); }
function showNews(vers, title) {
  $('#newsTitle').textContent = title;
  $('#newsBody').innerHTML = vers.map(v => `<h3>Version ${v}</h3><ul>${CHANGELOG[v].map(x => `<li>${x}</li>`).join('')}</ul>`).join('');
  $('#newsDlg').showModal();
}
$('#newsDlg').addEventListener('click', e => { if (e.target.closest('[data-n]')) $('#newsDlg').close(); });
async function offerNews() {
  if (!NATIVE) return;
  const cur = window.NATIVE_APP.version, last = prefs.seenVersion;
  if (last === cur) return;
  prefs.seenVersion = cur; savePrefs();
  // erster Start nach Einführung dieser Funktion: wer schon Notizen hat, hat gerade aktualisiert
  const from = last || ((await dbAll('notes')).length ? '3.8' : null);
  if (!from) return;
  const vers = newsSince(from, cur); if (!vers.length) return;
  $('#newsAskMsg').textContent = `Die App ist jetzt auf Version ${cur}. Möchtest du kurz sehen, was neu ist?`;
  if (await dialogChoice($('#newsAskDlg'), 'na') === 'yes') showNews(vers, `Neu seit Version ${from}`);
}
setTimeout(offerNews, 1200);

// Updates von selbst suchen: beim Start und bei jedem Zurückwechseln in die App (höchstens alle 15 Sekunden – die Abfrage ist winzig).
// Gefunden → oranger Knopf „Update x.y“ oben (bleibt), dazu einmal pro App-Start das Hinweisfenster.
// „Später“ schließt nur das Fenster. Während gerade geschrieben wird, wartet die Prüfung.
let updateLater = false, lastAutoCheck = 0;
function autoCheckUpdates() {
  if (!NATIVE || Date.now() - lastAutoCheck < 15e3) return;
  if (act || S.editing || saving || document.querySelector('dialog[open]')) { setTimeout(autoCheckUpdates, 20000); return; }
  lastAutoCheck = Date.now();
  checkForUpdates(false);
}
if (NATIVE) {
  setTimeout(autoCheckUpdates, 1500);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(autoCheckUpdates, 1500); });
}

/* ---------------- Aufrufe aus der Android-App (MainActivity.java) ---------------- */
// „Öffnen mit …“: eine PDF aus einer anderen App (z. B. Nextcloud)
window.nativeOpenFile = async o => {
  if (S.note) await closeEditor();
  if (S.note) return;                                   // Schließen abgebrochen
  const h = new window.NativeFileHandle(o);
  try { await importPdf(await h.getFile(), o.writable ? h : null); }
  catch (e) { return toast('Die Datei konnte nicht geöffnet werden: ' + e.message, 6000); }
  if (!o.writable) toast('Diese App hat die Datei nur zum Lesen freigegeben. „Speichern“ fragt nach einem Speicherort.', 6000);
};
// „Teilen → Notizbuch“: Bilder aus anderen Apps (z. B. GeoGebra-Export). Sofort lesen (die Leseerlaubnis
// gilt nur vorübergehend); ist keine Notiz offen, wird beim nächsten Öffnen einer Notiz eingefügt.
let sharedImgs = [];
window.nativeShareImages = async list => {
  for (const o of list) {
    try { sharedImgs.push(await new window.NativeFileHandle(o).getFile()); }
    catch (e) { toast('Das geteilte Bild konnte nicht gelesen werden: ' + e.message, 6000); }
  }
  if (S.note) flushSharedImgs();
  else if (sharedImgs.length) toast(sharedImgs.length > 1 ? `${sharedImgs.length} Bilder empfangen – öffne eine Notiz, dann werden sie auf der Seite eingefügt.` : 'Bild empfangen – öffne eine Notiz, dann wird es auf der Seite eingefügt.', 6000);
};
async function flushSharedImgs() {
  const l = sharedImgs; sharedImgs = [];
  for (const f of l) { try { await insertImage(f); } catch (e) { toast(e.message); } }
  if (l.length) toast(l.length > 1 ? `${l.length} Bilder eingefügt` : 'Bild eingefügt – mit den Griffen verschieben und skalieren', 2500);
}
// S-Pen-Seitentaste, direkt von Android gemeldet (zusätzlich zur Erkennung im Browser; toggleEraser fängt doppelte Meldungen ab)
window.nativePenButton = () => { if (S.note) toggleEraser(); };
// Zurück-Taste: erst Menüs und Dialoge schließen, dann die Notiz; true = erledigt
window.nativeBack = () => {
  if (!$('#pipetteLayer').hidden) { endPipette(); return true; }
  const dlg = document.querySelector('dialog[open]');
  if (dlg) { dlg.close('cancel'); dlg.dispatchEvent(new Event('cancel')); return true; }
  if ([...document.querySelectorAll('.popover')].some(p => !p.hidden)) { hidePops(); return true; }
  if (S.sel) { setSel(null); return true; }
  if (S.note) { closeEditor(); return true; }
  return false;
};

/* Vorschaubilder der Papiervorlagen in den Auswahldialogen */
function paperPreviews() {
  document.querySelectorAll('.paper-pick input').forEach(inp => {
    const c = document.createElement('canvas'); c.width = 120; c.height = 170;
    const ctx = c.getContext('2d'); ctx.setTransform(0.6, 0, 0, 0.6, 0, 0);
    drawPaper(ctx, { w: 200, h: 283, bg: inp.value });
    inp.nextElementSibling.style.backgroundImage = `url(${c.toDataURL()})`;
  });
}
paperPreviews();
