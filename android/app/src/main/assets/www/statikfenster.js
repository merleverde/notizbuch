/* ---------------- Statik-Fenster ----------------
   System, Lager, Gelenke und Lasten in einem eigenen Fenster bearbeiten (wie der Plotter).
   Es arbeitet auf denselben Daten wie die Seite (t:'sys' + t:'load'/'force'), alte Notizen bleiben gültig.
   Lasten hängen fest am Tragwerk: Ziehen verschiebt sie nur entlang des Stabs (Raster 0,25 m, Knoten rasten ein);
   wird ein Knoten verschoben, wandern die Lasten auf ihren Stäben mit. „Übernehmen“ schreibt alles auf die Seite. */
(() => {
  const D = $('#stDlg'), cv = $('#stCanvas'), panel = $('#stProps');
  let ed = null;
  const GRID = 0.25;                                     // Raster in m
  const fmt = v => String(+(+v).toFixed(3)).replace('.', ',');
  const num = v => { const t = String(v ?? '').trim().replace(',', '.').replace(/\s*(kN\/m|kNm|kN|m|°)$/, ''); return t === '' || t === '-' ? NaN : +t; };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const clearCaches = () => { sysCache.delete(ed.sy); ed.items.forEach(i => { loadCache.delete(i); forceCache.delete(i); }); };

  /* Lasten/Momente, die zu einem System gehören (verknüpft oder auf seinen Stäben/Knoten) */
  function ownItems(p, sy) {
    return p.items.filter(it => {
      if (it.t !== 'load' && it.t !== 'force') return false;
      if ((it.ln || []).some(l => l && l[0] === sy.sk)) return true;
      if (it.t === 'force') return sy.nodes.some(n => Math.hypot(n.x - it.x1, n.y - it.y1) < 1) || !!sysBarAt(sy, it.x1, it.y1, 1);
      return !!(sysBarAt(sy, it.x1, it.y1, 1) && sysBarAt(sy, it.x2, it.y2, 1));
    });
  }

  /* ---- Lage auf dem Tragwerk: Knoten oder Stab + Anteil t (von links bzw. unten gezählt) ---- */
  function barEnds(sy, j) {
    let A = sysNode(sy, sy.bars[j][0]), B = sysNode(sy, sy.bars[j][1]);
    if (B.x < A.x - 0.5 || (Math.abs(B.x - A.x) <= 0.5 && B.y > A.y)) [A, B] = [B, A];
    return [A, B];
  }
  function bindOf(it) {
    const sy = ed.sy;
    if (it.t === 'force') {
      const n = sy.nodes.find(o => Math.hypot(o.x - it.x1, o.y - it.y1) < 1); if (n) return { k: n.k };
      const h = sysBarAt(sy, it.x1, it.y1, 2); if (!h) return null;
      const [A, B] = barEnds(sy, h.j); return { j: h.j, A: A.k, B: B.k, t: dist([A.x, A.y], [it.x1, it.y1]) / (dist([A.x, A.y], [B.x, B.y]) || 1) };
    }
    const h = sysBarAt(sy, (it.x1 + it.x2) / 2, (it.y1 + it.y2) / 2, 2); if (!h) return null;
    const [A, B] = barEnds(sy, h.j), L = dist([A.x, A.y], [B.x, B.y]) || 1;
    return { j: h.j, A: A.k, B: B.k, t1: dist([A.x, A.y], [it.x1, it.y1]) / L, t2: dist([A.x, A.y], [it.x2, it.y2]) / L };
  }
  function rebind(it, b) {
    if (!b) return;
    const sy = ed.sy;
    if (b.k != null) { const n = sysNode(sy, b.k); if (n) { it.x1 = n.x; it.y1 = n.y; } return; }
    const A = sysNode(sy, b.A), B = sysNode(sy, b.B); if (!A || !B) return;
    const P = t => [A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t];
    if (it.t === 'force') { [it.x1, it.y1] = P(b.t); const l = lnFor([it.x1, it.y1]); it.ln = l ? [l, null] : null; }
    else { [it.x1, it.y1] = P(b.t1); [it.x2, it.y2] = P(b.t2); it.ln = [lnFor([it.x1, it.y1]), lnFor([it.x2, it.y2])]; }
  }
  // Verknüpfung mit einem Knoten (dann wandert das Lastende auf der Seite mit dem Knoten)
  const lnFor = pt => { const n = ed.sy.nodes.find(o => Math.hypot(o.x - pt[0], o.y - pt[1]) < 1); return n ? [ed.sy.sk, n.k] : null; };

  /* ---- Raster und Fangen ---- */
  const gstep = () => ed.fm * GRID;
  const gsnap = v => Math.round(v / gstep()) * gstep();
  function nodeNear(pt, r) { let best = null, bd = r; for (const n of ed.sy.nodes) { const d = Math.hypot(n.x - pt[0], n.y - pt[1]); if (d < bd) { bd = d; best = n; } } return best; }
  // Punkt auf dem Tragwerk: Knoten bevorzugt, sonst auf dem nächsten Stab im 0,25-m-Raster (von links gezählt)
  function onStructure(pt, r) {
    const n = nodeNear(pt, r * 0.7); if (n) return { pt: [n.x, n.y], k: n.k };
    const h = sysBarAt(ed.sy, pt[0], pt[1], r); if (!h) return null;
    const [A, B] = barEnds(ed.sy, h.j), L = dist([A.x, A.y], [B.x, B.y]) || 1;
    let s = clamp(dist([A.x, A.y], pt), 0, L); s = clamp(Math.round(s / gstep()) * gstep(), 0, L);
    const t = s / L; if (t < 1e-6) return { pt: [A.x, A.y], k: A.k }; if (t > 1 - 1e-6) return { pt: [B.x, B.y], k: B.k };
    return { pt: [A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t], j: h.j };
  }

  /* ---- Ansicht ---- */
  const toScr = (x, y) => [x * ed.k + ed.tx, y * ed.k + ed.ty];
  const toPg = (sx, sy) => [(sx - ed.tx) / ed.k, (sy - ed.ty) / ed.k];
  function bounds() {
    const xs = [], ys = [];
    for (const n of ed.sy.nodes) { xs.push(n.x); ys.push(n.y); }
    for (const it of ed.items) { xs.push(it.x1); ys.push(it.y1); if (it.t === 'load') { xs.push(it.x2); ys.push(it.y2); } }
    if (!xs.length) return [-gstep() * 4, -gstep() * 8, gstep() * 36, gstep() * 8];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  function fit() {
    const r = cv.getBoundingClientRect(), [x0, y0, x1, y1] = bounds(), pad = 2.2 * ed.sy.s + gstep() * 2;
    const w = x1 - x0 + 2 * pad, h = y1 - y0 + 2 * pad;
    ed.k = Math.min(r.width / w, r.height / h, 6);
    ed.tx = r.width / 2 - (x0 + x1) / 2 * ed.k; ed.ty = r.height / 2 - (y0 + y1) / 2 * ed.k;
  }
  function sizeCv() {
    const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(r.width * d)); cv.height = Math.max(1, Math.round(r.height * d));
  }

  /* ---- Zeichnen ---- */
  function draw() {
    if (!ed) return;
    clearCaches();
    const c = cv.getContext('2d'), d = devicePixelRatio || 1, W = cv.width / d, H = cv.height / d;
    c.setTransform(d, 0, 0, d, 0, 0); c.fillStyle = '#fff'; c.fillRect(0, 0, W, H);
    // Raster: fein alle 0,25 m, kräftiger jeden Meter (Ursprung am ersten Knoten)
    const o0 = ed.sy.nodes[0], g = gstep() * ed.k, [ox, oy] = o0 ? toScr(o0.x, o0.y) : toScr(0, 0);
    if (g > 5) {
      c.lineWidth = 1;
      for (let i = Math.floor(-ox / g); i * g + ox < W; i++) { const x = Math.round(i * g + ox) + 0.5; c.strokeStyle = i % 4 ? '#eef1f4' : '#d5dbe2'; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, H); c.stroke(); }
      for (let i = Math.floor(-oy / g); i * g + oy < H; i++) { const y = Math.round(i * g + oy) + 0.5; c.strokeStyle = i % 4 ? '#eef1f4' : '#d5dbe2'; c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }
      c.fillStyle = '#8a94a0'; c.font = '11px sans-serif';
      for (let i = Math.ceil(-ox / (4 * g)); i * 4 * g + ox < W; i++) c.fillText(i + ' m', i * 4 * g + ox + 3, 12);
    }
    c.setTransform(d * ed.k, 0, 0, d * ed.k, d * ed.tx, d * ed.ty);
    drawItems(c, [ed.sy, ...ed.items]);
    c.setTransform(d, 0, 0, d, 0, 0);
    // Knoten als Fangpunkte, Auswahl hervorheben
    const sel = ed.sel, acc = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#2f6f5e';
    for (const n of ed.sy.nodes) {
      const [x, y] = toScr(n.x, n.y), on = sel?.t === 'node' && sel.k === n.k;
      c.beginPath(); c.arc(x, y, on ? 9 : 5, 0, 7); c.fillStyle = on ? acc : 'rgba(47,111,94,.35)'; c.fill();
    }
    if (sel?.t === 'bar' && ed.sy.bars[sel.j]) {
      const [A, B] = barEnds(ed.sy, sel.j), a = toScr(A.x, A.y), b = toScr(B.x, B.y);
      c.strokeStyle = acc; c.globalAlpha = .45; c.lineWidth = 12; c.lineCap = 'round'; c.beginPath(); c.moveTo(...a); c.lineTo(...b); c.stroke(); c.globalAlpha = 1;
    }
    const it = selItem();
    if (it) {
      c.strokeStyle = acc; c.lineWidth = 2; c.setLineDash([5, 4]);
      const bx = expBox(it); if (bx) { const a = toScr(bx[0], bx[1]), b = toScr(bx[2], bx[3]); c.strokeRect(a[0] - 6, a[1] - 6, b[0] - a[0] + 12, b[1] - a[1] + 12); }
      c.setLineDash([]);
      if (it.t === 'load') for (const p of [[it.x1, it.y1], [it.x2, it.y2]]) { const [x, y] = toScr(...p); c.fillStyle = '#fff'; c.fillRect(x - 8, y - 8, 16, 16); c.strokeRect(x - 8, y - 8, 16, 16); }
    }
    if (ed.prev) {                                         // Stab wird gezogen
      const a = toScr(...ed.prev[0]), b = toScr(...ed.prev[1]);
      c.strokeStyle = acc; c.lineWidth = 3; c.setLineDash([8, 6]); c.beginPath(); c.moveTo(...a); c.lineTo(...b); c.stroke(); c.setLineDash([]);
      const L = dist(...ed.prev) / ed.fm; c.fillStyle = acc; c.font = '600 13px sans-serif'; c.fillText(fmt(L.toFixed(2)) + ' m', (a[0] + b[0]) / 2 + 8, (a[1] + b[1]) / 2 - 8);
    }
    const n = sysDeterminacy(ed.sy);
    $('#stInfo').textContent = !ed.sy.bars.length ? 'Noch kein Stab – Werkzeug „Stab“ wählen und ziehen.' : n < 0 ? `n = ${n}: verschieblich (Lager fehlen)` : n === 0 ? 'n = 0: statisch bestimmt' : `n = ${n}: ${n}-fach statisch unbestimmt`;
  }
  function expBox(it) {
    const l = expItems(it), xs = [], ys = [];
    for (const i of l) { if (i.t === 'text') { xs.push(i.x, i.x + i.w); ys.push(i.y, i.y + i.size * 1.2); } else if (i.pts) for (const [x, y] of i.pts) { xs.push(x); ys.push(y); } else if (i.x1 != null) { xs.push(i.x1, i.x2); ys.push(i.y1, i.y2); } }
    return xs.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : null;
  }
  const selItem = () => ed?.sel?.t === 'item' ? ed.items.find(i => i.id === ed.sel.id) : null;

  /* ---- Rückgängig im Fenster ---- */
  const save = () => { ed.undo.push(JSON.stringify({ sy: ed.sy, items: ed.items })); if (ed.undo.length > 60) ed.undo.shift(); $('#stUndo').disabled = false; };
  function undo() {
    const s = ed.undo.pop(); if (!s) return;
    const o = JSON.parse(s); ed.sy = o.sy; ed.items = o.items; ed.sel = null; $('#stUndo').disabled = !ed.undo.length; props(); draw();
  }

  /* ---- Öffnen / Übernehmen ---- */
  window.openStatik = (p = currentPage(), sy0 = null) => {
    commitText(); setSel(null);
    const fm0 = 1000 / sysScale(p, sy0 || { sk: null }) * 72 / 25.4;
    const sy = sy0 ? structuredClone(sy0) : { t: 'sys', id: uid(), sk: uid(), s: +clamp(0.55 * fm0, 16, 60).toFixed(2), color: prefs.color, nodes: [], bars: [] };
    const own = sy0 ? ownItems(p, sy0) : [];
    ed = { p, sy, isNew: !sy0, items: own.map(i => structuredClone(i)), orig: new Set(own.map(i => i.id)), fm: 1000 / sysScale(p, sy) * 72 / 25.4, sel: null, tool: sy0 ? 'sel' : 'bar', undo: [], prev: null, ptrs: new Map() };
    $('#stScale').textContent = '1:' + fmtScale(sysScale(p, sy));
    $('#stOk').textContent = sy0 ? 'Übernehmen' : 'Einfügen';
    $('#stUndo').disabled = true;
    D.showModal();
    requestAnimationFrame(() => { sizeCv(); fit(); setTool(ed.tool); props(); draw(); });
  };
  function apply() {
    const p = ed.p, sy = ed.sy;
    if (!sy.bars.length) { D.close(); return; }
    if (ed.isNew) {                                       // neues System: mitten in den sichtbaren Teil der Seite
      const pe = pageEls.get(p.id), r = pe.el.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), k = r.width / p.w;
      const cx = clamp(((wr.left + wr.width / 2) - r.left) / k, 0, p.w), cy = clamp(((wr.top + wr.height / 2) - r.top) / k, 0, p.h);
      const [x0, y0, x1, y1] = bounds(), dx = cx - (x0 + x1) / 2, dy = cy - (y0 + y1) / 2;
      sy.nodes.forEach(n => { n.x += dx; n.y += dy; });
      ed.items.forEach(i => { i.x1 += dx; i.y1 += dy; if (i.t === 'load') { i.x2 += dx; i.y2 += dy; } });
    }
    const R = v => +(+v).toFixed(2);
    sy.nodes.forEach(n => { n.x = R(n.x); n.y = R(n.y); });
    ed.items.forEach(i => { i.x1 = R(i.x1); i.y1 = R(i.y1); if (i.t === 'load') { i.x2 = R(i.x2); i.y2 = R(i.y2); } });
    const before = snap(p), old = p.items.findIndex(i => i.id === sy.id);
    let items = p.items.filter(i => i.id !== sy.id && !ed.orig.has(i.id));
    // verknüpfte Bemaßungen folgen den Knoten
    items = items.map(i => {
      if (i.kind !== 'dim' || !i.ln || !i.ln.some(l => l && l[0] === sy.sk)) return i;
      const o = { ...i }; i.ln.forEach((l, e) => { const n = l && l[0] === sy.sk && sysNode(sy, l[1]); if (n) { if (e === 0) { o.x1 = n.x; o.y1 = n.y; } else { o.x2 = n.x; o.y2 = n.y; } } }); return o;
    });
    const at = old >= 0 ? Math.min(old, items.length) : items.length;
    items.splice(at, 0, sy, ...ed.items);
    p.items = items;
    refreshPage(p); commit(p, before);
    D.close(); ed = null;
    toast('Statik-System auf die Seite übernommen – antippen und „Statik-Fenster“ zum Bearbeiten.', 3500);
  }
  $('#stOk').addEventListener('click', apply);
  $('#stCancel').addEventListener('click', () => { D.close(); ed = null; });
  $('#stUndo').addEventListener('click', undo);
  $('#stFit').addEventListener('click', () => { fit(); draw(); });
  $('#stSym').addEventListener('click', e => {
    const b = e.target.closest('[data-f]'); if (!b || !ed) return;
    const f = +b.dataset.f, s1 = clamp(ed.sy.s * f, 8, 160), k = s1 / ed.sy.s; if (Math.abs(k - 1) < 1e-3) return;
    save();
    ed.sy.s = +s1.toFixed(2);
    for (const it of ed.items) { it.s = +(it.s * k).toFixed(2); if (it.h1 != null) { it.h1 = +(it.h1 * k).toFixed(2); it.h2 = +(it.h2 * k).toFixed(2); } if (it.L) it.L = +(it.L * k).toFixed(2); }
    draw();
  });
  addEventListener('resize', () => { if (ed && D.open) { sizeCv(); draw(); } });

  /* ---- Werkzeuge ---- */
  function setTool(t) {
    ed.tool = t;
    document.querySelectorAll('#stTools [data-t]').forEach(b => b.classList.toggle('active', b.dataset.t === t));
    const h = { sel: 'Antippen zum Bearbeiten · Knoten und Lasten ziehen · leere Fläche ziehen = verschieben, zwei Finger = zoomen',
      bar: 'Von Punkt zu Punkt ziehen – rastet im 0,25-m-Raster und an Knoten ein',
      F: 'Auf einen Stab oder Knoten tippen – setzt eine Einzellast', M: 'Auf einen Stab oder Knoten tippen – setzt ein Moment',
      q: 'Auf einen Stab tippen – Streckenlast über den ganzen Stab (danach q links/rechts und Bereich einstellen)' }[t];
    $('#stHint').textContent = h || '';
  }
  $('#stTools').addEventListener('click', e => { const b = e.target.closest('[data-t]'); if (b && ed) setTool(b.dataset.t); });

  function addForce(kind, on) {
    save();
    const it = kind === 'F'
      ? { t: 'force', id: uid(), kind: 'F', x1: on.pt[0], y1: on.pt[1], ang: 90, L: +(1.4 * ed.sy.s).toFixed(2), s: ed.sy.s, color: ed.sy.color, lbl: 'F = 10 kN' }
      : { t: 'force', id: uid(), kind: 'Mr', x1: on.pt[0], y1: on.pt[1], s: ed.sy.s, color: ed.sy.color, lbl: 'M = 10 kNm' };
    if (on.k != null) it.ln = [[ed.sy.sk, on.k], null];
    ed.items.push(it); ed.sel = { t: 'item', id: it.id }; setTool('sel'); props(); draw();
  }
  function addLoad(j) {
    save();
    const [A, B] = barEnds(ed.sy, j), s = ed.sy.s;
    const it = { t: 'load', id: uid(), x1: A.x, y1: A.y, x2: B.x, y2: B.y, h1: +(0.7 * s).toFixed(2), h2: +(0.7 * s).toFixed(2), s, color: ed.sy.color, q1: 5, q2: 5, lbl: 'q = 5 kN/m', ln: [[ed.sy.sk, A.k], [ed.sy.sk, B.k]] };
    ed.items.push(it); ed.sel = { t: 'item', id: it.id }; setTool('sel'); props(); draw();
  }
  // Knoten suchen oder anlegen (auf einem Stab wird der Stab dort geteilt)
  function ensureNode(pt) {
    const sy = ed.sy, n = sy.nodes.find(o => Math.hypot(o.x - pt[0], o.y - pt[1]) < 0.6); if (n) return n.k;
    const h = sysBarAt(sy, pt[0], pt[1], 0.8), k = sysNewK(sy);
    sy.nodes.push({ k, x: pt[0], y: pt[1], sup: null });
    if (h && h.t > 0.001 && h.t < 0.999) { const b = sy.bars[h.j]; sy.bars.splice(h.j, 1, [b[0], k, ...b.slice(2)], [k, b[1], ...b.slice(2)]); }
    return k;
  }
  const fangPt = pt => { const n = nodeNear(pt, 18 / ed.k); if (n) return [n.x, n.y]; const o = ed.sy.nodes[0]; return o ? [o.x + gsnap(pt[0] - o.x), o.y + gsnap(pt[1] - o.y)] : [gsnap(pt[0]), gsnap(pt[1])]; };

  /* ---- Zeiger: Antippen, Ziehen, Zwei-Finger-Zoom ---- */
  let drag = null;
  function hit(pt) {
    const r = 18 / ed.k, it = selItem();
    if (it?.t === 'load') for (const [e, P] of [[1, [it.x1, it.y1]], [2, [it.x2, it.y2]]]) if (dist(P, pt) < r) return { t: 'lend', it, e };
    const n = nodeNear(pt, r); if (n) return { t: 'node', n };
    for (const f of [...ed.items].reverse()) {
      if (f.t === 'force') { if (dist([f.x1, f.y1], pt) < r * 1.3) return { t: 'item', it: f }; const bx = expBox(f); if (bx && pt[0] > bx[0] && pt[0] < bx[2] && pt[1] > bx[1] && pt[1] < bx[3]) return { t: 'item', it: f }; }
    }
    for (const f of [...ed.items].reverse()) {
      if (f.t !== 'load') continue;
      const g = loadGeom(f), s = ((pt[0] - f.x1) * g.dx + (pt[1] - f.y1) * g.dy) / g.L, h = (pt[0] - f.x1) * g.nx + (pt[1] - f.y1) * g.ny;
      if (s > -r && s < g.L + r && h > -r * 0.4 && h < Math.max(f.h1, f.h2) + r) return { t: 'item', it: f };
    }
    const b = sysBarAt(ed.sy, pt[0], pt[1], r * 0.8); if (b) return { t: 'bar', j: b.j };
    return null;
  }
  cv.addEventListener('pointerdown', e => {
    if (!ed) return;
    cv.setPointerCapture(e.pointerId);
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    ed.ptrs.set(e.pointerId, [sx, sy]);
    if (ed.ptrs.size === 2) { const [a, b] = [...ed.ptrs.values()]; drag = { t: 'pinch', d0: dist(a, b), m0: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], k0: ed.k, tx0: ed.tx, ty0: ed.ty }; ed.prev = null; draw(); return; }
    const pt = toPg(sx, sy);
    if (ed.tool === 'bar') { const P = fangPt(pt); drag = { t: 'bar', P }; ed.prev = [P, P]; draw(); return; }
    if (ed.tool === 'F' || ed.tool === 'M') { const on = onStructure(pt, 30 / ed.k); if (on) addForce(ed.tool, on); else toast('Auf einen Stab oder Knoten tippen.'); return; }
    if (ed.tool === 'q') { const h = sysBarAt(ed.sy, pt[0], pt[1], 30 / ed.k); if (h) addLoad(h.j); else toast('Auf einen Stab tippen.'); return; }
    const h = hit(pt);
    if (!h) { ed.sel = null; props(); drag = { t: 'pan', s0: [sx, sy], tx0: ed.tx, ty0: ed.ty }; draw(); return; }
    if (h.t === 'node') { ed.sel = { t: 'node', k: h.n.k }; drag = { t: 'node', n: h.n, pt0: pt, x0: h.n.x, y0: h.n.y, binds: ed.items.map(i => [i, bindOf(i)]), moved: false }; }
    else if (h.t === 'bar') { ed.sel = { t: 'bar', j: h.j }; drag = null; }
    else if (h.t === 'item') { ed.sel = { t: 'item', id: h.it.id }; drag = { t: 'item', it: h.it, pt0: pt, b: bindOf(h.it), moved: false, o0: structuredClone(h.it) }; }
    else if (h.t === 'lend') drag = { t: 'lend', it: h.it, e: h.e, b: bindOf(h.it), moved: false };
    props(); draw();
  });
  cv.addEventListener('pointermove', e => {
    if (!ed || !ed.ptrs.has(e.pointerId)) return;
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    ed.ptrs.set(e.pointerId, [sx, sy]);
    if (!drag) return;
    const pt = toPg(sx, sy);
    if (drag.t === 'pinch') {
      if (ed.ptrs.size < 2) return;
      const [a, b] = [...ed.ptrs.values()], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], k = clamp(drag.k0 * dist(a, b) / (drag.d0 || 1), 0.05, 20);
      const wx = (drag.m0[0] - drag.tx0) / drag.k0, wy = (drag.m0[1] - drag.ty0) / drag.k0;
      ed.k = k; ed.tx = m[0] - wx * k; ed.ty = m[1] - wy * k; draw(); return;
    }
    if (drag.t === 'pan') { ed.tx = drag.tx0 + sx - drag.s0[0]; ed.ty = drag.ty0 + sy - drag.s0[1]; draw(); return; }
    if (drag.t === 'bar') { ed.prev = [drag.P, fangPt(pt)]; draw(); return; }
    if (drag.t === 'node') {
      const n = drag.n, o = ed.sy.nodes.find(q => q !== n && Math.hypot(q.x - pt[0], q.y - pt[1]) < 14 / ed.k);
      const nx = o ? o.x : drag.x0 + gsnap(pt[0] - drag.pt0[0]), ny = o ? o.y : drag.y0 + gsnap(pt[1] - drag.pt0[1]);
      if (!drag.moved && (nx !== n.x || ny !== n.y)) { save(); drag.moved = true; }
      n.x = nx; n.y = ny; drag.binds.forEach(([i, b]) => rebind(i, b)); draw(); return;
    }
    if (drag.t === 'item') {
      const it = drag.it;
      if (it.t === 'force') {
        const on = onStructure(pt, 60 / ed.k); if (!on) return;
        if (!drag.moved) { save(); drag.moved = true; }
        it.x1 = on.pt[0]; it.y1 = on.pt[1]; it.ln = on.k != null ? [[ed.sy.sk, on.k], null] : null; props(); draw(); return;
      }
      // Streckenlast: als Ganzes auf ihrem Stab verschieben (Länge bleibt, Raster 0,25 m)
      const b = drag.b; if (!b) return;
      const A = sysNode(ed.sy, b.A), B = sysNode(ed.sy, b.B), L = dist([A.x, A.y], [B.x, B.y]) || 1, ux = (B.x - A.x) / L, uy = (B.y - A.y) / L;
      const ds = gsnap((pt[0] - drag.pt0[0]) * ux + (pt[1] - drag.pt0[1]) * uy) / L, w = b.t2 - b.t1;
      let t1 = b.t1 + ds; t1 = clamp(t1, Math.max(0, -w), Math.min(1, 1 - w));
      if (!drag.moved && Math.abs(t1 - b.t1) > 1e-6) { save(); drag.moved = true; }
      rebind(it, { ...b, t1, t2: t1 + w }); props(); draw(); return;
    }
    if (drag.t === 'lend') {
      const b = drag.b; if (!b) return;
      const A = sysNode(ed.sy, b.A), B = sysNode(ed.sy, b.B), L = dist([A.x, A.y], [B.x, B.y]) || 1;
      let s = clamp(((pt[0] - A.x) * (B.x - A.x) + (pt[1] - A.y) * (B.y - A.y)) / L, 0, L); s = clamp(Math.round(s / gstep()) * gstep(), 0, L);
      const t = s / L, nb = { ...b, [drag.e === 1 ? 't1' : 't2']: t };
      if (Math.abs(nb.t1 - nb.t2) * L < gstep() * 0.99) return;   // mindestens 0,25 m lang
      if (!drag.moved) { save(); drag.moved = true; }
      drag.b = nb; rebind(drag.it, nb); props(); draw();
    }
  });
  const up = e => {
    if (!ed) return;
    ed.ptrs.delete(e.pointerId);
    if (drag?.t === 'pinch') { if (ed.ptrs.size === 0) drag = null; return; }
    if (drag?.t === 'bar') {
      const [P1, P2] = ed.prev || []; ed.prev = null;
      if (P1 && P2 && dist(P1, P2) > gstep() * 0.5) {
        save();
        if (!ed.sy.nodes.length) ed.sy.nodes.push({ k: 1, x: P1[0], y: P1[1], sup: null });
        const k1 = ensureNode(P1), k2 = ensureNode(P2);
        if (k1 !== k2 && !ed.sy.bars.some(([a, b]) => (a === k1 && b === k2) || (a === k2 && b === k1))) ed.sy.bars.push([k1, k2]);
        // erster Stab eines neuen Systems: links fest, rechts los – lässt sich im Knoten ändern
        if (ed.sy.bars.length === 1 && ed.isNew && !ed.sy.nodes.some(n => n.sup)) { const [A, B] = barEnds(ed.sy, 0); A.sup = 'fest'; B.sup = 'los'; }
        props();
      }
      drag = null; draw(); return;
    }
    if (drag && (drag.t === 'node' || drag.t === 'item' || drag.t === 'lend') && drag.moved) props();
    drag = null; draw();
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', e => {
    if (!ed) return; e.preventDefault();
    const r = cv.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top, w = toPg(sx, sy), k = clamp(ed.k * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 0.05, 20);
    ed.k = k; ed.tx = sx - w[0] * k; ed.ty = sy - w[1] * k; draw();
  }, { passive: false });

  /* ---- Eigenschaften rechts ---- */
  const SUPS = [['', 'kein'], ['fest', 'Festlager'], ['los', 'Loslager'], ['einsp', 'Einspannung'], ['fuehr', 'Führung'], ['gelenk', 'Gelenk (frei)']];
  const field = (k, l, v, u = '') => `<div class="st-row"><label>${l}</label><input data-v="${k}" value="${v}" autocomplete="off" inputmode="${dlgIM()}"><span class="st-u">${u}</span></div>`;
  function posOn(it) {                                   // Lage einer Last in m vom linken (unteren) Stabende
    const b = bindOf(it); if (!b || b.k != null) return null;
    const A = sysNode(ed.sy, b.A), B = sysNode(ed.sy, b.B), L = dist([A.x, A.y], [B.x, B.y]);
    return { b, L: L / ed.fm, a: b.t * L / ed.fm, a1: b.t1 * L / ed.fm, a2: b.t2 * L / ed.fm };
  }
  function props() {
    if (!ed) return;
    const s = ed.sel, sy = ed.sy, names = sysNames(sy);
    let h = '';
    if (s?.t === 'node') {
      const n = sysNode(sy, s.k); if (!n) { ed.sel = null; return props(); }
      const o = sy.nodes[0];
      h = `<h3>Knoten ${names.get(n.k) || ''}</h3><div class="st-sub">Lager</div><div class="st-chips">${SUPS.map(([v, l]) => `<button type="button" data-sup="${v}" class="${(n.sup || '') === v ? 'active' : ''}">${l}</button>`).join('')}</div>
        <label class="st-chk"><input type="checkbox" data-c="hinge"${n.hinge ? ' checked' : ''}> Momentengelenk</label>
        ${field('x', 'x', fmt(((n.x - o.x) / ed.fm).toFixed(3)), 'm')}${field('z', 'z ↓', fmt(((n.y - o.y) / ed.fm).toFixed(3)), 'm')}
        ${n.sup && !['einsp', 'fuehr', 'gelenk'].includes(n.sup) ? field('rot', 'Drehung', fmt(n.rot || 0), '°') : ''}
        <div class="st-row"><label>Lager- und Gelenkgröße</label><span class="st-pm" data-pm="ss"><button type="button" data-d="0.8">−</button><b>${Math.round((n.ss || 1) * 100)} %</b><button type="button" data-d="1.25">+</button></span></div>
        <button type="button" class="st-del" data-del="node">Knoten löschen</button>`;
    } else if (s?.t === 'bar') {
      const b = sy.bars[s.j]; if (!b) { ed.sel = null; return props(); }
      const [A, B] = barEnds(sy, s.j), L = dist([A.x, A.y], [B.x, B.y]) / ed.fm, bp = b[4] || {};
      h = `<h3>Stab ${s.j + 1} (${names.get(A.k)}–${names.get(B.k)})</h3><div class="st-sub">Länge ${fmt(L.toFixed(3))} m</div>
        ${field('EI', 'Biegesteifigkeit', fmt(bp.EI > 0 ? bp.EI : 1), '· EI')}
        <div class="st-chips"><button type="button" data-add="q">+ Streckenlast</button><button type="button" data-add="F">+ Einzellast in der Mitte</button></div>
        <button type="button" class="st-del" data-del="bar">Stab löschen</button>`;
    } else if (selItem()) {
      const it = selItem(), po = posOn(it);
      if (it.t === 'load') {
        const q1 = it.q1 ?? lblVal(it.lbl) ?? 0, hm = Math.max(it.h1, it.h2) || 1, a = it.q1 != null ? q1 : +(q1 * it.h1 / hm).toFixed(3), b = it.q2 != null ? it.q2 : +(q1 * it.h2 / hm).toFixed(3);
        h = `<h3>Streckenlast</h3><div class="st-sub">Gleichlast: beide Werte gleich · Dreieck: ein Wert 0 · Trapez: verschieden</div>
          ${field('q1', 'q links', fmt(a), 'kN/m')}${field('q2', 'q rechts', fmt(b), 'kN/m')}
          ${po ? field('a1', 'von', fmt(po.a1.toFixed(3)), 'm') + field('a2', 'bis', fmt(po.a2.toFixed(3)), 'm') + `<div class="st-sub">Stablänge ${fmt(po.L.toFixed(3))} m (von links bzw. unten gemessen)</div>` : ''}
          <div class="st-chips"><button type="button" data-flip="1">Last auf die andere Seite</button></div>
          <button type="button" class="st-del" data-del="item">Last löschen</button>`;
      } else if (it.kind === 'F') {
        h = `<h3>Einzellast</h3>${field('F', 'F', fmt(lblVal(it.lbl) ?? 10), 'kN')}
          <div class="st-sub">Richtung</div><div class="st-chips">${[[90, '↓'], [270, '↑'], [0, '→'], [180, '←']].map(([g, l]) => `<button type="button" data-ang="${g}" class="${(it.ang ?? 90) === g ? 'active' : ''}">${l}</button>`).join('')}</div>
          ${field('ang', 'Winkel', fmt(it.ang ?? 90), '°')}<div class="st-sub">0° = nach rechts, 90° = nach unten</div>
          ${po ? field('a', 'Abstand', fmt(po.a.toFixed(3)), 'm') + `<div class="st-sub">vom linken bzw. unteren Stabende (Stablänge ${fmt(po.L.toFixed(3))} m)</div>` : '<div class="st-sub">sitzt auf einem Knoten</div>'}
          <button type="button" class="st-del" data-del="item">Last löschen</button>`;
      } else {
        h = `<h3>Moment</h3>${field('M', 'M', fmt(lblVal(it.lbl) ?? 10), 'kNm')}
          <div class="st-chips"><button type="button" data-mk="Mr" class="${it.kind === 'Mr' ? 'active' : ''}">↻ im Uhrzeigersinn</button><button type="button" data-mk="Ml" class="${it.kind === 'Ml' ? 'active' : ''}">↺ gegen</button></div>
          ${po ? field('a', 'Abstand', fmt(po.a.toFixed(3)), 'm') : '<div class="st-sub">sitzt auf einem Knoten</div>'}
          <button type="button" class="st-del" data-del="item">Moment löschen</button>`;
      }
    } else {
      h = `<h3>System</h3><div class="st-sub">Knoten oder Stab antippen, um Lager, Gelenke und Steifigkeit einzustellen. Lasten mit den Werkzeugen oben setzen und dann antippen, um Werte einzugeben.</div>
        <label class="st-chk"><input type="checkbox" data-sc="names"${sy.names ? ' checked' : ''}> Knotennamen anzeigen</label>
        <label class="st-chk"><input type="checkbox" data-sc="nums"${sy.nums ? ' checked' : ''}> Stabnummern anzeigen</label>`;
    }
    panel.innerHTML = h;
    ed.pad.apply();
  }
  // Werte live übernehmen (Zahlen-Tastatur oder normale Tastatur)
  function setVal(k, v) {
    const s = ed.sel, sy = ed.sy;
    if (s?.t === 'node') {
      const n = sysNode(sy, s.k), o = sy.nodes[0], binds = ed.items.map(i => [i, bindOf(i)]);
      if (k === 'x') n.x = o === n ? n.x : o.x + v * ed.fm; else if (k === 'z') n.y = o === n ? n.y : o.y + v * ed.fm; else if (k === 'rot') n.rot = ((v % 360) + 360) % 360;
      binds.forEach(([i, b]) => rebind(i, b));
    } else if (s?.t === 'bar') { const b = sy.bars[s.j]; if (k === 'EI' && v > 0) { while (b.length < 4) b.push(undefined); b[4] = { ...(b[4] || {}), EI: v }; } }
    else {
      const it = selItem(); if (!it) return;
      if (it.t === 'load') {
        if (k === 'q1' || k === 'q2') {
          const cur = { q1: it.q1 ?? lblVal(it.lbl) ?? 0, q2: it.q2 ?? it.q1 ?? lblVal(it.lbl) ?? 0, [k]: Math.max(0, v) };
          it.q1 = cur.q1; it.q2 = cur.q2; loadShape(it);
        } else if (k === 'a1' || k === 'a2') {
          const po = posOn(it); if (!po) return;
          const t = clamp(v * ed.fm / (po.L * ed.fm), 0, 1), nb = { ...po.b, [k === 'a1' ? 't1' : 't2']: t };
          if (Math.abs(nb.t2 - nb.t1) * po.L < 0.01) return; rebind(it, nb);
        }
      } else if (k === 'F') it.lbl = `F = ${fmt(v)} kN`;
      else if (k === 'M') it.lbl = `M = ${fmt(v)} kNm`;
      else if (k === 'ang') it.ang = ((v % 360) + 360) % 360;
      else if (k === 'a') {
        const po = posOn(it); if (!po) return;
        rebind(it, { ...po.b, t: clamp(v / po.L, 0, 1) });
      }
    }
    draw();
  }
  // Höhen und Beschriftung der Streckenlast aus q links/rechts
  function loadShape(it) {
    const hm = Math.max(it.q1, it.q2), base = 0.7 * it.s;
    it.h1 = +(hm ? base * it.q1 / hm : base).toFixed(2); it.h2 = +(hm ? base * it.q2 / hm : base).toFixed(2);
    it.lbl = it.q1 === it.q2 ? `q = ${fmt(it.q1)} kN/m` : `q = ${fmt(it.q1)} … ${fmt(it.q2)} kN/m`;
  }
  panel.addEventListener('focusin', e => { if (e.target.matches('input[data-v]')) { e.target.dataset.o = e.target.value; e.target.dataset.saved = ''; } });
  panel.addEventListener('input', e => {
    const i = e.target; if (!i.matches('input[data-v]')) return;
    const v = num(i.value); if (!Number.isFinite(v)) return;
    if (!i.dataset.saved) { save(); i.dataset.saved = '1'; }
    setVal(i.dataset.v, v);
  });
  panel.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.keyCode === 13) && e.target.matches('input[data-v]')) { e.preventDefault(); e.target.blur(); window.AndroidBridge?.hideKeyboard?.(); props(); } });
  panel.addEventListener('change', e => {
    const c = e.target;
    if (c.dataset.c === 'hinge') { save(); const n = sysNode(ed.sy, ed.sel.k); if (c.checked) n.hinge = true; else delete n.hinge; draw(); }
    if (c.dataset.sc) { save(); if (c.checked) ed.sy[c.dataset.sc] = true; else delete ed.sy[c.dataset.sc]; draw(); }
  });
  panel.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || !ed) return;
    const sy = ed.sy, s = ed.sel, it = selItem();
    if (b.dataset.sup != null) { save(); const n = sysNode(sy, s.k); n.sup = b.dataset.sup || null; if (!n.sup) { delete n.rot; delete n.ss; } props(); draw(); }
    else if (b.dataset.d) { save(); const n = sysNode(sy, s.k); n.ss = clamp(+((n.ss || 1) * +b.dataset.d).toFixed(3), 0.3, 4); if (Math.abs(n.ss - 1) < 0.01) delete n.ss; props(); draw(); }
    else if (b.dataset.ang) { save(); it.ang = +b.dataset.ang; props(); draw(); }
    else if (b.dataset.mk) { save(); it.kind = b.dataset.mk; props(); draw(); }
    else if (b.dataset.flip) {
      save();
      [it.x1, it.y1, it.x2, it.y2] = [it.x2, it.y2, it.x1, it.y1]; [it.h1, it.h2] = [it.h2, it.h1];
      if (it.q1 != null) [it.q1, it.q2] = [it.q2, it.q1];
      if (it.ln) it.ln = [it.ln[1], it.ln[0]];
      props(); draw();
    }
    else if (b.dataset.add) {
      const [A, B] = barEnds(sy, s.j);
      if (b.dataset.add === 'q') addLoad(s.j);
      else addForce('F', { pt: [(A.x + B.x) / 2, (A.y + B.y) / 2], j: s.j });
    }
    else if (b.dataset.del) {
      save();
      if (b.dataset.del === 'item') ed.items = ed.items.filter(i => i !== it);
      else if (b.dataset.del === 'bar') { const binds = ed.items.map(i => [i, bindOf(i)]); sy.bars.splice(s.j, 1); dropLoose(binds); }
      else if (b.dataset.del === 'node') { const binds = ed.items.map(i => [i, bindOf(i)]); sy.bars = sy.bars.filter(x => x[0] !== s.k && x[1] !== s.k); dropLoose(binds); }
      ed.sel = null; props(); draw();
    }
  });
  // nach dem Löschen: Knoten ohne Stab und Lasten ohne Stab entfernen
  function dropLoose(binds) {
    const sy = ed.sy, used = new Set(sy.bars.flat().filter(v => typeof v === 'number'));
    sy.nodes = sy.nodes.filter(n => used.has(n.k));
    ed.items = ed.items.filter(i => { const b = binds.find(x => x[0] === i)?.[1]; if (!b) return false; if (b.k != null) return used.has(b.k); return sy.bars.some(x => (x[0] === b.A && x[1] === b.B) || (x[0] === b.B && x[1] === b.A)); });
  }
  ed = { pad: null };
  const pad = attachNumPad(D, '#stProps input[data-v]');
  ed = null;
  // ed.pad wird bei jedem Öffnen gesetzt
  const open0 = window.openStatik;
  window.openStatik = (...a) => { open0(...a); ed.pad = pad; pad.apply(); };
  D.addEventListener('close', () => { ed = null; drag = null; });
})();
$('#stOpenBtn').addEventListener('click', () => { if (!S.note) return; hidePops(); openStatik(); });
