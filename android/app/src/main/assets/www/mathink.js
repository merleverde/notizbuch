/* Notizbuch – Formel-Handschrift → LaTeX, ganz offline.
   1. Striche werden zu Zeichen gruppiert (dynamische Programmierung über aufeinanderfolgende Striche).
   2. Jedes Zeichen wird als Punktwolke ($P-Verfahren) mit Vorlagen verglichen: Vorlagen aus Schriften
      (Skelett der gerenderten Zeichen) und eigene, gelernte Zeichen (nach jeder Korrektur).
   3. Der Aufbau (Bruch, Wurzel, Hoch-/Tiefstellung, Summe mit Grenzen) wird aus der Lage der Zeichen bestimmt. */
'use strict';
const MathInk = (() => {
  const N = 32;
  // Zeichen: Taste → [LaTeX, Typ]; Typ a = Ziffer/Großbuchstabe/Oberlänge, x = Mittellänge, d = Unterlänge, o = Operator, b = groß
  const SYM = new Map();
  const def = (chars, typ, texOf = c => c) => { for (const c of chars) SYM.set(c, [texOf(c), typ]); };
  def('0123456789', 'a');
  def('acemnrsuvwxz', 'x'); def('bdfhkt', 'a'); def('gpqy', 'd'); def('i', 'a'); def('j', 'd'); def('l', 'a');
  def('ABDEFGHJLMNQRT', 'a');
  const GR = { α: 'alpha', β: 'beta', γ: 'gamma', δ: 'delta', ε: 'varepsilon', ζ: 'zeta', η: 'eta', θ: 'theta', λ: 'lambda', μ: 'mu', ξ: 'xi', π: 'pi', ρ: 'rho', σ: 'sigma', τ: 'tau', φ: 'varphi', ϕ: 'phi', χ: 'chi', ψ: 'psi', ω: 'omega',
    Γ: 'Gamma', Δ: 'Delta', Θ: 'Theta', Λ: 'Lambda', Π: 'Pi', Φ: 'Phi', Ψ: 'Psi', Ω: 'Omega' };
  for (const [c, n] of Object.entries(GR)) SYM.set(c, ['\\' + n, 'αεπστωμ'.includes(c) ? 'x' : 'γηρφχμ'.includes(c) && c !== 'μ' ? 'd' : 'a']);
  SYM.set('μ', ['\\mu', 'd']); SYM.set('β', ['\\beta', 'a']); SYM.set('ζ', ['\\zeta', 'a']); SYM.set('ξ', ['\\xi', 'a']); SYM.set('ψ', ['\\psi', 'a']); SYM.set('ϕ', ['\\phi', 'a']);
  const OPS = { '+': '+', '-': '-', '=': '=', '<': '<', '>': '>', '≤': '\\le', '≥': '\\ge', '≠': '\\neq', '±': '\\pm', '×': '\\times', '÷': '\\div', '≈': '\\approx', '→': '\\to', '·': '\\cdot', '/': '/', '∈': '\\in', '∇': '\\nabla' };
  for (const [c, t] of Object.entries(OPS)) SYM.set(c, [t, 'o']);
  def('()[]|', 'b'); SYM.set('{', ['\\{', 'b']); SYM.set('}', ['\\}', 'b']);
  SYM.set('∑', ['\\sum', 'b']); SYM.set('∫', ['\\int', 'b']); SYM.set('√', ['\\sqrt', 'b']); SYM.set('∏', ['\\prod', 'b']);
  SYM.set('∞', ['\\infty', 'x']); SYM.set('∂', ['\\partial', 'a']); SYM.set('!', ['!', 'a']); SYM.set(',', [',', 't']); SYM.set('.', ['.', 't']); SYM.set("'", ["'", 't']);
  // ähnlich aussehende Zeichen (für die Auswahl beim Korrigieren)
  const SIMILAR = ['1l|Ii', '0oOθΘ', 'xX×χκ', 'sS5', 'zZ2', 'cC(', 'vVνυ', 'wWω', 'uU', 'pPρ', 'kK', 'yY', 'tT+', 'gq9', 'bб6', 'aα', 'eε', 'nη', 'B8β', 'GΓ6', 'ΣE∑', '-−', '·.', 'φϕΦ', 'ΠΠπ∏', '√v', '∫ʃf', '<(', '>)', 'Δ∇'];
  const lower = 'csuvwxz';                    // Groß/klein nur über die Größe unterscheidbar
  const prior = { l: 0.025, '|': 0.02, '×': 0.04, ζ: 0.02, ξ: 0.02, χ: 0.025, ϕ: 0.015, Λ: 0.02, '!': 0.02, '÷': 0.03, '∏': 0.03, '∈': 0.02, '∇': 0.02, i: 0.01, j: 0.01, '/': 0.01, δ: 0.01, Q: 0.015, J: 0.015 };

  /* ---------- Punktwolken ---------- */
  function fps(pts, n = N) {                   // gleichmäßig verteilte Auswahl (farthest point sampling)
    if (pts.length <= n) { const o = pts.slice(); while (o.length < n) o.push(pts[o.length % pts.length]); return o; }
    let i0 = 0; for (let i = 1; i < pts.length; i++) if (pts[i][0] + pts[i][1] < pts[i0][0] + pts[i0][1]) i0 = i;
    const out = [pts[i0]], d = new Float64Array(pts.length).fill(Infinity);
    for (let k = 1; k < n; k++) {
      const q = out[k - 1]; let bi = 0, bd = -1;
      for (let i = 0; i < pts.length; i++) { const dd = (pts[i][0] - q[0]) ** 2 + (pts[i][1] - q[1]) ** 2; if (dd < d[i]) d[i] = dd; if (d[i] > bd) { bd = d[i]; bi = i; } }
      out.push(pts[bi]);
    }
    return out;
  }
  function norm(pts) {                          // Schwerpunkt in den Ursprung, größte Ausdehnung = 1 (Seitenverhältnis bleibt)
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, cx = 0, cy = 0;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); cx += x; cy += y; }
    const s = Math.max(x1 - x0, y1 - y0) || 1; cx /= pts.length; cy /= pts.length;
    return pts.map(([x, y]) => [(x - cx) / s, (y - cy) / s]);
  }
  function grid(c) {                            // grobes 5×5-Belegungsbild als Vorfilter
    const g = new Float32Array(25); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of c) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const s = Math.max(x1 - x0, y1 - y0) || 1, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    for (const [x, y] of c) { const gx = Math.min(4, Math.max(0, Math.floor(((x - mx) / s + 0.5) * 5))), gy = Math.min(4, Math.max(0, Math.floor(((y - my) / s + 0.5) * 5))); g[gy * 5 + gx] += 1 / c.length; }
    return g;
  }
  function cloudD(a, b, s) {
    const n = a.length, m = new Uint8Array(n); let sum = 0, i = s;
    do {
      let mi = 0, md = Infinity;
      for (let j = 0; j < n; j++) if (!m[j]) { const dx = a[i][0] - b[j][0], dy = a[i][1] - b[j][1], d = dx * dx + dy * dy; if (d < md) { md = d; mi = j; } }
      m[mi] = 1; sum += (1 - ((i - s + n) % n) / n) * Math.sqrt(md); i = (i + 1) % n;
    } while (i !== s);
    return sum;
  }
  function pDist(a, b) { let mn = Infinity; const st = Math.floor(Math.sqrt(N)); for (let i = 0; i < N; i += st) mn = Math.min(mn, cloudD(a, b, i), cloudD(b, a, i)); return mn / (N * 0.5); }
  const mkTpl = (l, pts, user) => { const c = norm(fps(pts)); return { l, c, g: grid(c), user }; };

  /* ---------- Vorlagen aus Schriften: Zeichen rendern, Skelett bilden ---------- */
  function thin(img, W) {                       // Zhang-Suen-Verdünnung
    let ch = true;
    const at = (x, y) => img[y * W + x];
    while (ch) {
      ch = false;
      for (let pass = 0; pass < 2; pass++) {
        const del = [];
        for (let y = 1; y < W - 1; y++) for (let x = 1; x < W - 1; x++) {
          if (!at(x, y)) continue;
          const p = [at(x, y - 1), at(x + 1, y - 1), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1), at(x - 1, y + 1), at(x - 1, y), at(x - 1, y - 1)];
          const b = p.reduce((s, v) => s + v, 0); if (b < 2 || b > 6) continue;
          let a = 0; for (let k = 0; k < 8; k++) if (!p[k] && p[(k + 1) % 8]) a++; if (a !== 1) continue;
          if (pass === 0 ? (p[0] * p[2] * p[4] || p[2] * p[4] * p[6]) : (p[0] * p[2] * p[6] || p[0] * p[4] * p[6])) continue;
          del.push(y * W + x);
        }
        if (del.length) { ch = true; for (const i of del) img[i] = 0; }
      }
    }
    return img;
  }
  const FONTS = ['48px casual', '48px sans-serif', 'italic 48px serif'];
  /* handgeschriebene Vorlagen: „|“ trennt Striche, „;“ Teilstücke eines Strichs; L x0 y0 x1 y1 = Linie, A cx cy rx ry a0 a1 = Bogen (Grad, y nach unten) */
  const HAND = [
    ['0', 'A .5 .5 .35 .5 -90 270'], ['1', 'L .5 0 .5 1'], ['1', 'L .25 .22 .5 0; L .5 0 .5 1'], ['1', 'L .25 .22 .5 0; L .5 0 .5 1 | L .2 1 .8 1'],
    ['2', 'A .5 .28 .4 .28 200 380; L .9 .35 .05 1; L .05 1 .95 1'], ['2', 'A .5 .3 .42 .3 190 360; L .92 .3 .05 1 | L .05 1 .95 1'],
    ['3', 'A .45 .25 .4 .25 -150 90; A .45 .75 .45 .25 -90 150'], ['3', 'L .1 0 .85 0; L .85 0 .4 .4; A .45 .7 .45 .3 -90 150'],
    ['4', 'L .65 0 .05 .68; L .05 .68 .95 .68 | L .7 .15 .7 1'], ['4', 'L .2 0 .1 .6; L .1 .6 .9 .6 | L .7 .2 .7 1'],
    ['5', 'L .2 0 .15 .45; A .45 .7 .4 .3 -120 150 | L .2 0 .85 0'], ['5', 'L .85 0 .2 0; L .2 0 .15 .45; A .45 .7 .4 .3 -120 150'],
    ['6', 'A .75 .75 .6 .75 -90 -180; A .5 .72 .35 .28 180 540'], ['7', 'L .05 0 .95 0; L .95 0 .35 1'], ['7', 'L .05 0 .95 0; L .95 0 .35 1 | L .3 .5 .8 .5'],
    ['8', 'A .5 .25 .3 .25 90 450 | A .5 .75 .38 .25 -90 270'], ['8', 'A .5 .25 .3 .25 0 -270; A .5 .75 .38 .25 -90 270; A .5 .25 .3 .25 90 0'],
    ['9', 'A .5 .3 .35 .3 0 360 | L .85 .3 .8 1'], ['9', 'A .5 .3 .35 .3 -10 -370; L .85 .3 .8 1'],
    ['a', 'A .45 .5 .4 .45 -20 -380 | L .85 .05 .9 1'], ['a', 'A .45 .5 .4 .45 -20 -380; L .85 .05 .9 1'],
    ['b', 'L .15 0 .15 1 | A .5 .72 .35 .28 180 540'], ['b', 'L .15 0 .15 1; A .5 .72 .35 .28 180 -180'],
    ['c', 'A .55 .5 .45 .5 -45 -315'], ['d', 'A .45 .72 .35 .28 0 -360 | L .85 0 .85 1'], ['d', 'A .45 .72 .35 .28 0 -360; L .85 .45 .85 0; L .85 0 .85 1'],
    ['e', 'L .1 .5 .9 .5; A .5 .5 .4 .5 0 -315'], ['f', 'A .6 .2 .25 .2 -10 -180; L .35 .2 .35 1 | L .1 .4 .65 .4'],
    ['g', 'A .5 .3 .38 .3 0 -360 | L .88 .05 .88 .8; A .5 .8 .38 .2 0 160'], ['g', 'A .5 .3 .38 .3 0 -360; L .88 .05 .88 .8; A .5 .8 .38 .2 0 160'],
    ['h', 'L .15 0 .15 1 | A .5 .6 .35 .25 180 360; L .85 .6 .85 1'], ['h', 'L .15 0 .15 1; A .5 .6 .35 .25 180 360; L .85 .6 .85 1'],
    ['i', 'L .5 .3 .5 1 | L .5 .02 .5 .06'], ['j', 'L .6 .3 .6 .85; A .35 .85 .25 .15 0 180 | L .6 .02 .6 .06'],
    ['k', 'L .15 0 .15 1 | L .85 .35 .15 .7; L .15 .7 .85 1'], ['k', 'L .15 0 .15 1 | L .85 .35 .15 .7 | L .4 .6 .85 1'],
    ['m', 'L .1 0 .1 1 | A .35 .3 .25 .3 180 360; L .6 .3 .6 1 | A .85 .3 .25 .3 180 360; L 1.1 .3 1.1 1'], ['m', 'L .1 0 .1 1; A .35 .3 .25 .3 180 360; L .6 .3 .6 1; A .85 .3 .25 .3 180 360; L 1.1 .3 1.1 1'],
    ['n', 'L .1 0 .1 1 | A .5 .4 .4 .4 180 360; L .9 .4 .9 1'], ['n', 'L .1 0 .1 1; A .5 .4 .4 .4 180 360; L .9 .4 .9 1'],
    ['p', 'L .15 0 .15 1 | A .5 .25 .35 .25 180 540'], ['p', 'L .15 1 .15 0; A .5 .25 .35 .25 180 540'],
    ['q', 'A .45 .25 .35 .25 0 -360 | L .85 0 .85 1'], ['q', 'A .45 .25 .35 .25 0 -360; L .85 0 .85 1; L .85 1 1 .85'],
    ['r', 'L .15 0 .15 1 | A .55 .35 .4 .35 180 300'], ['r', 'L .15 1 .15 0; L .15 0 .15 .5; A .55 .35 .4 .35 180 300'],
    ['s', 'A .5 .25 .38 .25 -20 -270; A .5 .75 .38 .25 -90 140'], ['t', 'L .4 0 .4 1 | L .1 .3 .8 .3'], ['t', 'L .4 0 .4 .85; A .6 .85 .2 .15 180 60 | L .1 .3 .8 .3'],
    ['u', 'L .1 0 .1 .6; A .5 .6 .4 .4 180 0 | L .9 0 .9 1'], ['u', 'L .1 0 .1 .6; A .5 .6 .4 .4 180 0; L .9 .6 .9 0; L .9 0 .9 1'],
    ['v', 'L .05 0 .5 1; L .5 1 .95 0'], ['w', 'L 0 0 .3 1; L .3 1 .6 .3; L .6 .3 .9 1; L .9 1 1.2 0'],
    ['x', 'L 0 0 1 1 | L 1 0 0 1'], ['x', 'A .15 .5 .35 .5 -90 90 | A .85 .5 .35 .5 270 90'],
    ['y', 'L .05 0 .5 .55 | L .95 0 .25 1'], ['y', 'L .1 0 .1 .3; A .5 .3 .4 .3 180 0 | L .9 0 .9 .8; A .5 .8 .4 .2 0 160'],
    ['z', 'L .05 0 .95 0; L .95 0 .05 1; L .05 1 .95 1'],
    ['+', 'L 0 .5 1 .5 | L .5 0 .5 1'], ['+', 'L .5 0 .5 1 | L 0 .5 1 .5'],
    ['(', 'A 1 .5 .6 .55 -115 -245'], [')', 'A 0 .5 .6 .55 -65 65'],
    ['[', 'L .7 0 .2 0; L .2 0 .2 1; L .2 1 .7 1'], [']', 'L .3 0 .8 0; L .8 0 .8 1; L .8 1 .3 1'],
    ['{', 'P .75 0 .5 .08 .45 .35 .2 .5 .45 .65 .5 .92 .75 1'], ['}', 'P .25 0 .5 .08 .55 .35 .8 .5 .55 .65 .5 .92 .25 1'], ['{', 'P .6 0 .45 .1 .45 .4 .3 .5 .45 .6 .45 .9 .6 1'], ['}', 'P .4 0 .55 .1 .55 .4 .7 .5 .55 .6 .55 .9 .4 1'],
    ['<', 'L .9 0 .1 .5; L .1 .5 .9 1'], ['>', 'L .1 0 .9 .5; L .9 .5 .1 1'], ['/', 'L .9 0 .1 1'],
    ['π', 'L 0 .1 1 .1 | L .3 .1 .25 1 | L .7 .1 .75 1'], ['×', 'L .1 .1 .9 .9 | L .9 .1 .1 .9'],
    ['A', 'L 0 1 .5 0; L .5 0 1 1 | L .25 .55 .75 .55'], ['F', 'L .15 0 .15 1 | L .15 0 .9 0 | L .15 .5 .7 .5'], ['F', 'L .9 0 .15 0; L .15 0 .15 1 | L .15 .5 .7 .5'],
    ['E', 'L .9 0 .15 0; L .15 0 .15 1; L .15 1 .9 1 | L .15 .5 .7 .5'], ['L', 'L .15 0 .15 1; L .15 1 .9 1'], ['T', 'L 0 0 1 0 | L .5 0 .5 1'],
    ['M', 'L .05 1 .05 0; L .05 0 .5 .6; L .5 .6 .95 0; L .95 0 .95 1'], ['N', 'L .1 1 .1 0; L .1 0 .9 1; L .9 1 .9 0'], ['H', 'L .1 0 .1 1 | L .9 0 .9 1 | L .1 .5 .9 .5'],
  ];
  const handPts = spec => spec.split('|').map(st => st.split(';').flatMap(seg => {
    const [c, ...v] = seg.trim().split(/\s+/), n = v.map(Number), out = [];
    if (c === 'P') for (let j = 2; j < n.length; j += 2) for (let i = j === 2 ? 0 : 1; i <= 8; i++) out.push([n[j - 2] + (n[j] - n[j - 2]) * i / 8, n[j - 1] + (n[j + 1] - n[j - 1]) * i / 8]);
    else if (c === 'L') for (let i = 0; i <= 12; i++) out.push([n[0] + (n[2] - n[0]) * i / 12, n[1] + (n[3] - n[1]) * i / 12]);
    else for (let i = 0; i <= 24; i++) { const a = (n[4] + (n[5] - n[4]) * i / 24) * Math.PI / 180; out.push([n[0] + n[2] * Math.cos(a), n[1] + n[3] * Math.sin(a)]); }
    return out;
  }));
  let base = null;
  function buildBase() {
    if (base) return base;
    base = [];
    const W = 72, cv = document.createElement('canvas'); cv.width = cv.height = W;
    const g = cv.getContext('2d', { willReadFrequently: true });
    for (const [k] of SYM) {
      if ('.,\'-'.includes(k)) continue;
      for (const f of FONTS) {
        g.clearRect(0, 0, W, W); g.font = f; g.fillStyle = '#000'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(k, W / 2, W / 2);
        const d = g.getImageData(0, 0, W, W).data, img = new Uint8Array(W * W);
        for (let i = 0; i < W * W; i++) img[i] = d[i * 4 + 3] > 110 ? 1 : 0;
        thin(img, W);
        const pts = []; for (let i = 0; i < W * W; i++) if (img[i]) pts.push([i % W, (i / W) | 0]);
        if (pts.length >= 4) base.push(mkTpl(k, pts));
      }
    }
    for (const [k, spec] of HAND) base.push({ ...mkTpl(k, resample(handPts(spec))), hand: true });
    // Wurzel wird mit Querstrich geschrieben – eigene Vorlagen (Haken, langer Aufstrich, Strich nach rechts)
    const poly = (P, n = 120) => { const out = []; let L = 0; for (let i = 1; i < P.length; i++) L += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
      for (let i = 1; i < P.length; i++) { const l = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]), m = Math.max(1, Math.round(n * l / L)); for (let k = 0; k < m; k++) out.push([P[i - 1][0] + (P[i][0] - P[i - 1][0]) * k / m, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * k / m]); }
      return out; };
    for (const w of [1.2, 2, 3.5]) base.push(mkTpl('√', poly([[0, 0.62], [0.12, 0.52], [0.3, 1], [0.5, 0], [w, 0]])));
    base.push(mkTpl('√', poly([[0, 0.6], [0.15, 0.5], [0.35, 1], [0.6, 0]])));
    return base;
  }
  const USER_KEY = 'notizbuch.inkTpl';
  let user = null;
  function userTpls() {
    if (user) return user;
    user = [];
    try { for (const e of JSON.parse(localStorage.getItem(USER_KEY)) || []) { if (e.tex && !SYM.has(e.l)) SYM.set(e.l, [e.tex, e.typ || 'x']); const c = e.p; user.push({ l: e.l, c, g: grid(c), user: true }); } } catch {}
    return user;
  }
  function learn(cloud, l, tex) {
    userTpls();
    if (tex && !SYM.has(l)) SYM.set(l, [tex, 'x']);
    user.push({ l, c: cloud, g: grid(cloud), user: true });
    const same = user.filter(t => t.l === l); if (same.length > 25) user.splice(user.indexOf(same[0]), 1);
    if (user.length > 1500) user.shift();
    try { localStorage.setItem(USER_KEY, JSON.stringify(user.map(t => ({ l: t.l, p: t.c.map(([x, y]) => [+x.toFixed(3), +y.toFixed(3)]), ...(SYM.get(t.l) && !isBuiltin(t.l) ? { tex: SYM.get(t.l)[0] } : {}) })))); } catch {}
  }
  const BUILTIN = new Set(SYM.keys());
  const isBuiltin = l => BUILTIN.has(l);
  const learnedCount = () => userTpls().length;
  function forget() { user = []; try { localStorage.removeItem(USER_KEY); } catch {} }

  /* ---------- Zeichen erkennen ---------- */
  const bb = pts => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }; };
  const ubb = bs => ({ x0: Math.min(...bs.map(b => b.x0)), y0: Math.min(...bs.map(b => b.y0)), x1: Math.max(...bs.map(b => b.x1)), y1: Math.max(...bs.map(b => b.y1)) });
  function resample(strokes, n = 96) {
    let L = 0; for (const s of strokes) for (let i = 1; i < s.length; i++) L += Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
    const out = [];
    for (const s of strokes) {
      if (s.length === 1) { out.push(s[0]); continue; }
      for (let i = 1; i < s.length; i++) { const l = Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]), m = Math.max(1, Math.round(n * l / (L || 1))); for (let k = 0; k < m; k++) out.push([s[i - 1][0] + (s[i][0] - s[i - 1][0]) * k / m, s[i - 1][1] + (s[i][1] - s[i - 1][1]) * k / m]); }
      out.push(s[s.length - 1]);
    }
    return out;
  }
  const isLine = b => b.w > 3.2 * Math.max(b.h, 1);
  function classify(strokes, H) {
    const b = ubb(strokes.map(bb)); b.w = b.x1 - b.x0; b.h = b.y1 - b.y0;
    const sz = Math.max(b.w, b.h);
    if (strokes.length === 1 && sz < 0.17 * H) return { cands: [[b.h > 2.2 * Math.max(b.w, 1) ? "'" : '.', 0.02]], cost: 0.02, b, cloud: null, tiny: true };
    if (strokes.length === 1 && sz < 0.36 * H && b.h > 1.3 * b.w) return { cands: [[',', 0.03], ["'", 0.05], ['.', 0.08]], cost: 0.03, b, cloud: norm(fps(resample(strokes))) };
    if (strokes.length === 1 && isLine(b)) return { cands: [['-', 0.02], ['/', 0.2]], cost: 0.02, b, cloud: norm(fps(resample(strokes))) };
    if (strokes.length === 2) {
      const [p, q] = strokes.map(bb);
      if (isLine(p) && isLine(q)) {
        const ov = Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0), gap = Math.abs((p.y0 + p.y1) / 2 - (q.y0 + q.y1) / 2);
        if (ov > 0.5 * Math.min(p.w, q.w) && gap < 0.8 * Math.max(p.w, q.w) && gap < 0.9 * H) return { cands: [['=', 0], ['≈', 0.3]], cost: 0, b, cloud: norm(fps(resample(strokes))) };
      }
    }
    const cloud = norm(fps(resample(strokes))), gq = grid(cloud);
    const all = buildBase().concat(userTpls()), pre = [];
    for (const t of all) { let d = 0; for (let i = 0; i < 25; i++) d += Math.abs(gq[i] - t.g[i]); pre.push([d * (t.user ? 0.85 : 1), t]); }
    pre.sort((x, y) => x[0] - y[0]);
    const best = new Map();
    for (const [, t] of pre.slice(0, 60)) {
      const d = pDist(cloud, t.c) * (t.user ? 0.82 : t.hand ? 0.88 : 1) + (prior[t.l] || 0) + (/[\u0370-\u03ff]/.test(t.l) ? (t.l === t.l.toUpperCase() ? 0.025 : 0.012) : 0);
      if (!best.has(t.l) || d < best.get(t.l)) best.set(t.l, d);
    }
    const cands = [...best].sort((x, y) => x[1] - y[1]).slice(0, 10);
    return { cands, cost: cands.length ? cands[0][1] : 1, b, cloud };
  }

  /* ---------- Striche → Zeichen ---------- */
  function estH(strokes) {
    const s = strokes.map(bb).map(b => Math.max(b.h, b.w * 0.6)).filter(v => v > 3).sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] * 1.1 : 40;
  }
  function segment(strokes) {
    const n = strokes.length, H = estH(strokes), bs = strokes.map(bb), LAM = 0.07, memo = new Map();
    const near = (i, j) => {                     // Striche i..j-1 dürfen ein Zeichen sein
      const k = j - i; if (k === 1) return true;
      const g = bs.slice(i, j), lines = g.filter(isLine), u = ubb(g);
      if (u.x1 - u.x0 > 2.6 * H || u.y1 - u.y0 > 3 * H) return false;
      if (lines.length && lines.length < k) { const lw = Math.max(...lines.map(b => b.w)), ow = Math.max(...g.filter(b => !isLine(b)).map(b => Math.max(b.w, b.h))); if (lw > 1.7 * ow) return false; }   // Bruchstrich nicht mit Zähler verbinden
      for (let m = i + 1; m < j; m++) {
        const v = ubb(bs.slice(i, m)), b = bs[m], tiny = Math.max(b.w, b.h) < 0.2 * H && b.y1 < v.y0 + 0.15 * H, e = tiny ? 0.6 * H : isLine(b) && isLine(bs[m - 1]) ? 0.8 * H : 0.22 * H;
        if (b.x0 > v.x1 + e || b.x1 < v.x0 - e || b.y0 > v.y1 + e || b.y1 < v.y0 - e) return false;
        // Striche eines Zeichens überdecken sich waagrecht (nebeneinander stehende Zeichen nicht zusammenfassen)
        if (!tiny && Math.min(b.x1, v.x1) - Math.max(b.x0, v.x0) < -0.04 * H) return false;
      }
      return true;
    };
    const splitPen = i => {                       // Grenze zwischen Strich i-1 und i: stark überlappende Striche gehören meist zusammen
      if (i <= 0 || i >= n) return 0;
      const a = bs[i - 1], b = bs[i], w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      if (w <= 0 || h <= 0) return 0;
      const r = w * h / Math.max(1, Math.min(Math.max(a.w, 2) * Math.max(a.h, 2), Math.max(b.w, 2) * Math.max(b.h, 2)));
      return r > 0.35 ? 0.12 : 0;
    };
    const cl = (i, j) => { const k = i + ',' + j; if (!memo.has(k)) memo.set(k, classify(strokes.slice(i, j), H)); return memo.get(k); };
    const best = new Float64Array(n + 1).fill(Infinity), from = new Int32Array(n + 1); best[0] = 0;
    for (let j = 1; j <= n; j++) for (let k = 1; k <= Math.min(4, j); k++) {
      const i = j - k; if (best[i] === Infinity || !near(i, j)) continue;
      const c = best[i] + cl(i, j).cost + LAM + splitPen(i);
      if (c < best[j]) { best[j] = c; from[j] = i; }
    }
    const syms = []; for (let j = n; j > 0; j = from[j]) { const i = from[j], c = cl(i, j); syms.unshift({ si: [i, j], key: c.cands[0][0], cands: c.cands, cloud: c.cloud, ...c.b }); }
    return { syms, H };
  }

  /* ---------- Aufbau → LaTeX ---------- */
  const typ = s => s.typ || (SYM.get(s.key) || [, 'x'])[1];
  const texOf = s => s.tex ?? (SYM.get(s.key) || [s.key])[0];
  function cc(s) {                              // Mitte der Mittellänge (≈ Grundlinie − 0,31·H)
    if (s.cc != null) return s.cc;
    const t = typ(s), h = s.y1 - s.y0;
    return t === 'a' ? s.y1 - 0.33 * h : t === 'd' ? s.y0 + 0.33 * h : (s.y0 + s.y1) / 2;
  }
  function rowH(ss, H) {
    const v = []; for (const s of ss) { if (s.comp) continue; const t = typ(s), h = s.y1 - s.y0; if (t === 'a') v.push(h); else if (t === 'x') v.push(h / 0.62); else if (t === 'd') v.push(h / 0.95); }
    v.sort((a, b) => a - b); return v.length ? Math.min(H * 1.4, Math.max(H * 0.4, v[v.length >> 1])) : H;
  }
  const inside = (s, b) => { const cx = (s.x0 + s.x1) / 2, cy = (s.y0 + s.y1) / 2; return cx > b.x0 && cx < b.x1 && cy > b.y0 && cy < b.y1; };
  function region(ss, H) {
    ss = ss.slice();
    // Wurzel: folgender Querstrich oben rechts gehört dazu
    for (const s of ss.filter(q => q.key === '√')) {
      const bar = ss.find(q => q.key === '-' && Math.abs(q.y0 - s.y0) < 0.4 * H && q.x0 > s.x0 + 0.3 * (s.x1 - s.x0) && q.x0 < s.x1 + 0.4 * H);
      if (bar) { s.x1 = Math.max(s.x1, bar.x1); s.y0 = Math.min(s.y0, bar.y0); ss.splice(ss.indexOf(bar), 1); }
    }
    for (;;) {
      // größte Struktur zuerst: Bruchstrich mit etwas darüber und darunter, Wurzel mit Inhalt, Summe/Produkt mit Grenzen
      const opts = [];
      for (const s of ss) {
        const w = s.x1 - s.x0;
        if (s.key === '-' && w > 0.45 * H) {
          const xr = q => { const cx = (q.x0 + q.x1) / 2; return q !== s && cx > s.x0 - 0.1 * w && cx < s.x1 + 0.1 * w; };
          const up = ss.filter(q => xr(q) && q.y1 < s.y0 + 0.2 * H && q.y1 > s.y0 - 2.5 * H), dn = ss.filter(q => xr(q) && q.y0 > s.y1 - 0.2 * H && q.y0 < s.y1 + 2.5 * H);
          if (up.length && dn.length) opts.push({ w, s, kind: 'frac', up, dn });
        } else if (s.key === '√') {
          const ib = { x0: s.x0 + 0.2 * w, x1: s.x1 + 0.15 * H, y0: s.y0 - 0.1 * H, y1: s.y1 + 0.15 * H }, inn = ss.filter(q => q !== s && inside(q, ib));
          opts.push({ w, s, kind: 'sqrt', inn });
        } else if ((s.key === '∑' || s.key === '∏') && !s.done) {
          const xr = q => { const cx = (q.x0 + q.x1) / 2; return q !== s && cx > s.x0 - 0.2 * w && cx < s.x1 + 0.2 * w; };
          const h = s.y1 - s.y0, up = ss.filter(q => xr(q) && q.y1 < s.y0 + 0.15 * h && q.y1 > s.y0 - 1.5 * H), dn = ss.filter(q => xr(q) && q.y0 > s.y1 - 0.15 * h && q.y0 < s.y1 + 1.5 * H);
          if (up.length || dn.length) opts.push({ w, s, kind: 'big', up, dn });
        }
      }
      if (!opts.length) break;
      opts.sort((a, b) => b.w - a.w);
      const o = opts[0], used = new Set([o.s, ...(o.up || []), ...(o.dn || []), ...(o.inn || [])]);
      let node;
      if (o.kind === 'frac') node = { comp: true, tex: `\\frac{${region(o.up, H * 0.85)}}{${region(o.dn, H * 0.85)}}`, typ: 'a', cc: (o.s.y0 + o.s.y1) / 2, ...ubb([...used]) };
      else if (o.kind === 'sqrt') node = { comp: true, tex: `\\sqrt{${region(o.inn, H)}}`, typ: 'a', ...ubb([...used]) };
      else node = { comp: true, tex: texOf(o.s) + (o.dn.length ? `_{${region(o.dn, H * 0.7)}}` : '') + (o.up.length ? `^{${region(o.up, H * 0.7)}}` : ''), typ: 'b', cc: (o.s.y0 + o.s.y1) / 2, ...ubb([...used]), noScript: true };
      ss = ss.filter(q => !used.has(q)); ss.push(node);
    }
    return row(ss, H);
  }
  function row(ss, H0) {
    ss = ss.slice().sort((a, b) => a.x0 - b.x0);
    const H = rowH(ss, H0), toks = [];
    const rel = (b, s) => {
      if (s.x0 < b.x0 + 0.4 * (b.x1 - b.x0)) return 'same';
      const Hb = typ(b) === 'b' && !b.comp ? Math.max(H, (b.y1 - b.y0) / 1.4) : H, d = (cc(s) - cc(b)) / Hb;
      return d < -0.36 ? 'sup' : d > 0.3 ? 'sub' : 'same';
    };
    let i = 0;
    while (i < ss.length) {
      const b = ss[i++], t = typ(b);
      if (b.key === ',' || b.key === "'") {
        const prev = toks.length ? toks[toks.length - 1].s : null, hi = prev && ((b.y0 + b.y1) / 2 - cc(prev)) / H < -0.15;
        toks.push({ s: b, tex: hi ? "'" : ',' }); continue;
      }
      if (b.key === '.') {      // Punkt: unten = Dezimalpunkt, Mitte = Malpunkt
        const prev = toks.length ? toks[toks.length - 1].s : null;
        if (b.key === "'") { toks.push({ s: b, tex: "'" }); continue; }
        const dot = prev ? ((b.y0 + b.y1) / 2 - cc(prev)) / H > 0.18 : true;
        toks.push({ s: b, tex: dot ? '.' : '\\cdot' }); continue;
      }
      let tex = texOf(b);
      if (t !== 'o' && !b.noScript) {
        for (let pass = 0; pass < 2 && i < ss.length; pass++) {
          const pun = q => q.key === ',' || q.key === '.';
          const r = pun(ss[i]) ? 'same' : rel(b, ss[i]); if (r === 'same') break;
          const g = []; while (i < ss.length && !pun(ss[i]) && rel(b, ss[i]) === r) g.push(ss[i++]);
          tex += (r === 'sup' ? '^' : '_') + '{' + region(g, H * 0.7) + '}';
        }
      }
      toks.push({ s: b, tex });
    }
    // zusammensetzen: Leerzeichen nach Befehlen vor Buchstaben, Komma zwischen Ziffern als {,}
    let out = '';
    toks.forEach((k, j) => {
      let t = k.tex;
      if (t === ',' && /\d$/.test(out) && /^\d/.test(toks[j + 1]?.tex || '')) t = '{,}';
      if (/\\[a-zA-Z]+$/.test(out) && /^[a-zA-Z0-9]/.test(t)) out += ' ';
      out += t;
    });
    return out;
  }
  function finish(t) {
    return t.replace(/(?<![\\a-zA-Z])(arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|ln|log|exp|lim|max|min|det)/g, '\\$1 ')
      .replace(/ +/g, ' ').replace(/ (?=[}^_)=+\-]|$)/g, '').trim();
  }
  function caseFix(syms) {
    // Zusammenhang: zwischen Ziffern (oder neben Komma/Punkt) ist ein fast gleich gutes Ziffern-Ergebnis wahrscheinlicher
    const byX = syms.slice().sort((a, b) => a.x0 - b.x0), dig = s => s && /^[0-9]$/.test(s.key), pun = s => s && (s.key === ',' || s.key === '.');
    const line = (a, b) => b && Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 0.35 * Math.max(a.y1 - a.y0, b.y1 - b.y0);
    for (let pass = 0; pass < 2; pass++) byX.forEach((s, i) => {
      const l = byX[i - 1], r = byX[i + 1];
      if (s.fixed || /^[0-9]$/.test(s.key) || !(pun(l) || pun(r) || (dig(l) && dig(r) && line(s, l) && line(s, r)))) return;
      const best = s.cands[0][1], dg = s.cands.find(c => /^[0-9]$/.test(c[0]) && c[1] <= best + 0.03);
      if (dg) s.key = dg[0];
    });
    const tall = syms.filter(s => typ(s) === 'a' && !'ilj!'.includes(s.key)).map(s => s.y1 - s.y0).sort((a, b) => a - b);
    const xs = syms.filter(s => typ(s) === 'x').map(s => s.y1 - s.y0).sort((a, b) => a - b);
    const ref = tall.length ? tall[tall.length - 1] : xs.length ? xs[xs.length >> 1] / 0.62 : 0;
    for (const s of syms) if (!s.fixed && lower.includes(s.key.toLowerCase()) && SYM.has(s.key.toLowerCase())) {
      const up = ref && (s.y1 - s.y0) > 0.82 * ref;
      s.key = up ? s.key.toUpperCase() : s.key.toLowerCase();
      if (!SYM.has(s.key)) SYM.set(s.key, [s.key, up ? 'a' : 'x']);
    }
    // Punkt über einem senkrechten Strich → i / j
    for (const d of syms.filter(s => s.key === '.')) {
      const st = syms.find(s => s !== d && '1l|'.includes(s.key) && (d.x0 + d.x1) / 2 > s.x0 - 0.3 * (s.y1 - s.y0) && (d.x0 + d.x1) / 2 < s.x1 + 0.3 * (s.y1 - s.y0) && d.y1 < s.y0 && d.y1 > s.y0 - 0.7 * (s.y1 - s.y0));
      if (st) { st.key = 'i'; Object.assign(st, ubb([st, d])); syms.splice(syms.indexOf(d), 1); }
    }
    return syms;
  }
  // Ergebnis: { syms, tex }. strokes: [[[x,y],…],…] in Schreibreihenfolge
  function recognize(strokes) {
    if (!strokes.length) return { syms: [], tex: '', H: 40 };
    const { syms, H } = segment(strokes);
    caseFix(syms);
    return { syms, H, tex: layout(syms, H) };
  }
  const layout = (syms, H) => finish(region(syms.map(s => ({ ...s })), H));
  return { recognize, layout, learn, forget, learnedCount, SYM, SIMILAR, warm: buildBase, texOf: k => (SYM.get(k) || [k])[0] };
})();
