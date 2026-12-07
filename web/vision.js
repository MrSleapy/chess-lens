/* Chess Lens - screenshot reader.
 * 1. finds the 8x8 board (edge projections + checkerboard check)
 * 2. cuts every square, separates the piece from the square colour
 * 3. names pieces: first against pieces you already confirmed (learned),
 *    otherwise by silhouette against reference pieces + light/dark clustering.
 */
const Vision = (() => {
  const M = 48;          // square sample size (px)
  const G = 24;          // shape grid
  const LG = 12;         // luminance grid
  const STORE = "chesslens_templates_v1";
  const MAX_PER_LABEL = 24;
  let refs = [];
  const WT = { h: 0, a: 0.15, s: 0.2, cm: 0 };
  let learned = loadLearned();

  // ---------- small utils
  const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
  const cdist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  function median(arr) { const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1]; }
  function medColor(cols) { return [0, 1, 2].map(i => median(cols.map(c => c[i]))); }
  function canvas(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; }
  function loadImg(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  }

  function loadLearned() {
    try { return JSON.parse(localStorage.getItem(STORE)) || []; } catch { return []; }
  }
  function saveLearned() {
    try { localStorage.setItem(STORE, JSON.stringify(learned)); } catch { learned = learned.slice(-200); }
  }

  // ---------- silhouette helpers
  function fillAndKeepLargest(mask) {
    // outside = flood from border over non-mask pixels; silhouette = everything else
    const n = M * M, out = new Uint8Array(n), stack = [];
    for (let i = 0; i < M; i++) {
      for (const p of [i, (M - 1) * M + i, i * M, i * M + M - 1]) if (!mask[p] && !out[p]) { out[p] = 1; stack.push(p); }
    }
    const visitOut = q => { if (!out[q] && !mask[q]) { out[q] = 1; stack.push(q); } };
    while (stack.length) {
      const p = stack.pop(), x = p % M, y = (p / M) | 0;
      if (x > 0) visitOut(p - 1); if (x < M - 1) visitOut(p + 1);
      if (y > 0) visitOut(p - M); if (y < M - 1) visitOut(p + M);
    }
    const sil = new Uint8Array(n);
    for (let i = 0; i < n; i++) sil[i] = out[i] ? 0 : 1;
    // largest connected component
    const comp = new Int32Array(n).fill(-1);
    let best = -1, bestSize = 0, id = 0;
    for (let i = 0; i < n; i++) {
      if (!sil[i] || comp[i] >= 0) continue;
      let size = 0; stack.push(i); comp[i] = id;
      const visit = q => { if (sil[q] && comp[q] < 0) { comp[q] = id; stack.push(q); } };
      while (stack.length) {
        const p = stack.pop(); size++;
        const x = p % M, y = (p / M) | 0;
        if (x > 0) visit(p - 1); if (x < M - 1) visit(p + 1);
        if (y > 0) visit(p - M); if (y < M - 1) visit(p + M);
      }
      if (size > bestSize) { bestSize = size; best = id; }
      id++;
    }
    for (let i = 0; i < n; i++) sil[i] = best >= 0 && comp[i] === best ? 1 : 0;
    return sil;
  }

  function medianOfHist(hist, n) {
    let acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc * 2 >= n) return i; }
    return 255;
  }

  function describe(sil, rgba) {
    let x0 = M, y0 = M, x1 = -1, y1 = -1, area = 0, lumSum = 0, satSum = 0, satN = 0;
    const hist = rgba ? new Uint32Array(256) : null;
    for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) {
      const i = y * M + x;
      if (!sil[i]) continue;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (rgba) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        const lu = lumOf(r, g, b);
        lumSum += lu; hist[Math.min(255, lu | 0)]++;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        if (mx > 50) { satSum += (mx - mn) / mx; satN++; }
      }
    }
    if (!area) return null;
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const shape = new Float32Array(G * G), cnt = new Float32Array(G * G);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const gx = Math.min(G - 1, ((x - x0) * G / bw) | 0), gy = Math.min(G - 1, ((y - y0) * G / bh) | 0);
      shape[gy * G + gx] += sil[y * M + x]; cnt[gy * G + gx]++;
    }
    for (let i = 0; i < G * G; i++) shape[i] = cnt[i] ? shape[i] / cnt[i] : 0;
    // full-cell grids (for learned matching)
    const cell = new Array(G * G).fill(0), lum = new Array(LG * LG).fill(0), lc = new Array(LG * LG).fill(0);
    const f = M / G, fl = M / LG;
    for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) {
      const i = y * M + x;
      if (!sil[i]) continue;
      cell[((y / f) | 0) * G + ((x / f) | 0)] += 1 / (f * f);
      if (rgba) { const k = ((y / fl) | 0) * LG + ((x / fl) | 0); lum[k] += lumOf(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]) / 255; lc[k]++; }
    }
    for (let k = 0; k < LG * LG; k++) lum[k] = lc[k] ? lum[k] / lc[k] : 0;
    return {
      shape, relH: bh / M, relW: bw / M, aspect: bw / bh, area: area / (M * M),
      medLum: rgba ? medianOfHist(hist, area) : 0, avgLum: rgba ? lumSum / area : 0, sat: satN ? satSum / satN : 0,
      cell: cell.map(v => Math.round(v * 100) / 100), lum: lum.map(v => Math.round(v * 100) / 100),
    };
  }

  // ---------- reference pieces: many open-source styles, nearest neighbour wins
  const REF_SETS = ["cburnett", "merida", "alpha", "california", "staunty", "maestro", "fresca", "cardinal",
    "gioco", "tatiana", "leipzig", "companion", "kosal", "governor"];
  let refsFor = null;
  async function init(exclude) {
    const key = exclude || "";
    if (refs.length && refsFor === key) return;
    const out = [];
    await Promise.all(REF_SETS.filter(s => s !== exclude).map(async set => {
      for (const c of ["w", "b"]) for (const t of ["K", "Q", "R", "B", "N", "P"]) {
        let img;
        try { img = await loadImg(`pieces/refs/${set}/${c}${t}.svg`); } catch { continue; }
        for (const mirror of t === "N" ? [false, true] : [false]) {
          const cv = canvas(M, M), cx = cv.getContext("2d");
          if (mirror) { cx.translate(M, 0); cx.scale(-1, 1); }
          cx.drawImage(img, 0, 0, M, M);
          const d = cx.getImageData(0, 0, M, M).data;
          const mask = new Uint8Array(M * M);
          for (let i = 0; i < M * M; i++) mask[i] = d[i * 4 + 3] > 110 ? 1 : 0;
          const desc = describe(fillAndKeepLargest(mask), null);
          if (desc) out.push({ label: c + t, type: t, set, ...desc });
        }
      }
    }));
    for (const set of new Set(out.map(r => r.set))) {
      const rs = out.filter(r => r.set === set), kH = Math.max(...rs.map(r => r.relH)), kA = Math.max(...rs.map(r => r.area));
      rs.forEach(r => { r.hN = r.relH / kH; r.aN = r.area / kA; });
    }
    refs = out; refsFor = key;
  }

  // ---------- board detection
  // P = edge-strength profile along one axis. Finds 9 equally spaced lines (8 squares).
  function gridCandidates(P, len, opt = {}) {
    const minS = Math.max(6, opt.minS || 7), maxS = Math.min(opt.maxS || len / 8, (len + 2) / 8);
    const K = opt.k || 6, step = opt.step || 0.25;
    const oMin = Math.max(-2, Math.floor(opt.oMin ?? -2)), oMax = Math.ceil(opt.oMax ?? len);
    // D = P dilated by one pixel, precomputed once (this loop runs millions of times)
    const n = P.length, D = new Float32Array(n);
    for (let i = 0; i < n; i++) D[i] = Math.max(i > 0 ? P[i - 1] : 0, P[i], i + 1 < n ? P[i + 1] : 0);
    const v = p => { const i = Math.round(p); return i >= 0 && i < n ? D[i] : i === -1 ? P[0] || 0 : i === n ? P[n - 1] || 0 : 0; };
    const res = [];
    for (let s = minS; s <= maxS; s += step) {
      let best = -1e9, bestO = 0;
      for (let o = oMin; o <= oMax && o + 8 * s <= len + 2; o++) {
        let lines = 0, mids = 0;
        for (let k = 1; k <= 7; k++) lines += v(o + k * s);
        for (let k = 0; k < 8; k++) { const i = Math.round(o + (k + 0.5) * s); mids += i >= 0 && i < n ? P[i] : 0; }
        const sc = lines / 7 - mids / 8 + 0.25 * (v(o) + v(o + 8 * s)) / 2;
        if (sc > best) { best = sc; bestO = o; }
      }
      if (best > -1e9) res.push({ s, o: bestO, score: best });
    }
    res.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const c of res) {
      if (picked.some(p => Math.abs(p.s - c.s) < Math.max(2, p.s * 0.04) && Math.abs(p.o - c.o) < 4)) continue;
      picked.push(c);
      if (picked.length >= K) break;
    }
    return picked;
  }

  function ringColor(px, w, h, x, y, sx, sy) {
    const cols = [];
    const ins = 0.07;
    for (let t = 0.1; t < 0.95; t += 0.2) {
      for (const [u, vv] of [[t, ins], [t, 1 - ins], [ins, t], [1 - ins, t]]) {
        const xx = Math.round(x + u * sx), yy = Math.round(y + vv * sy);
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) { cols.push([-999, -999, -999]); continue; }
        const i = (yy * w + xx) * 4;
        cols.push([px[i], px[i + 1], px[i + 2]]);
      }
    }
    return medColor(cols);
  }

  // how much does this grid look like a checkerboard? (0..1)
  function checker(px, w, h, ox, sx, oy, sy) {
    if (ox < -3 || oy < -3 || ox + 8 * sx > w + 3 || oy + 8 * sy > h + 3) return { score: 0 };
    const sq = [];
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) sq.push(ringColor(px, w, h, ox + c * sx, oy + r * sy, sx, sy));
    const A = medColor(sq.filter((_, i) => ((i >> 3) + (i & 7)) % 2 === 0));
    const B = medColor(sq.filter((_, i) => ((i >> 3) + (i & 7)) % 2 === 1));
    const dAB = cdist(A, B);
    if (dAB < 10) return { score: 0 };
    let ok = 0;
    sq.forEach((col, i) => { if (cdist(col, ((i >> 3) + (i & 7)) % 2 ? B : A) < Math.max(18, dAB * 0.3)) ok++; });
    return { score: (ok / 64) * Math.min(dAB, 45) / 45, A, B };
  }

  function edgeMaps(px, w, h) {
    const L = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) L[i] = lumOf(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
    // cumulative edge sums so we can take the profile of any band quickly
    const CX = new Float32Array((h + 1) * w), CY = new Float32Array(h * (w + 1));
    for (let y = 0; y < h; y++) {
      let run = 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const dx = x > 0 ? Math.abs(L[i] - L[i - 1]) : 0;           // edge between x-1 and x
        const dy = y > 0 ? Math.abs(L[i] - L[i - w]) : 0;           // edge between y-1 and y
        CX[(y + 1) * w + x] = CX[y * w + x] + (dx > 6 ? dx : 0);
        run += dy > 6 ? dy : 0;
        CY[y * (w + 1) + x + 1] = run;
      }
    }
    const clamp = (v, a, b) => Math.max(a, Math.min(b, Math.round(v)));
    return {
      colBand(y0, y1) { y0 = clamp(y0, 0, h); y1 = clamp(y1, 0, h); const P = new Float32Array(w); for (let x = 0; x < w; x++) P[x] = CX[y1 * w + x] - CX[y0 * w + x]; return P; },
      rowBand(x0, x1) { x0 = clamp(x0, 0, w); x1 = clamp(x1, 0, w); const P = new Float32Array(h); for (let y = 0; y < h; y++) P[y] = CY[y * (w + 1) + x1] - CY[y * (w + 1) + x0]; return P; },
    };
  }

  function detect(img) {
    const first = detectAt(img, 1000);
    const big = Math.max(img.naturalWidth, img.naturalHeight);
    const sqAtFirst = first.w / 8 * Math.min(1, 1000 / big);
    if (big <= 1100 || (first.score >= 0.9 && sqAtFirst >= 16)) return first;
    const second = detectAt(img, 2000); // small board in a big screenshot: look closer
    return second.score > first.score ? second : first;
  }

  function detectAt(img, maxDim) {
    const W = img.naturalWidth, H = img.naturalHeight;
    const k = Math.min(1, maxDim / Math.max(W, H));
    const w = Math.round(W * k), h = Math.round(H * k);
    const cv = canvas(w, h), cx = cv.getContext("2d", { willReadFrequently: true });
    cx.drawImage(img, 0, 0, w, h);
    const px = cx.getImageData(0, 0, w, h).data;
    const E = edgeMaps(px, w, h);
    const gx = gridCandidates(E.colBand(0, h), w, { k: 8 }), gy = gridCandidates(E.rowBand(0, w), h, { k: 8 });

    // candidate pairs: global x global, and "search inside the band" both ways (ignores side panels)
    const pairs = [];
    for (const a of gx) for (const b of gy) if (Math.abs(a.s - b.s) <= 0.08 * Math.max(a.s, b.s)) pairs.push([a, b]);
    for (const a of gx) {
      const P = E.rowBand(a.o, a.o + 8 * a.s);
      for (const b of gridCandidates(P, h, { minS: a.s * 0.92, maxS: a.s * 1.08, k: 3 })) pairs.push([a, b]);
    }
    for (const b of gy) {
      const P = E.colBand(b.o, b.o + 8 * b.s);
      for (const a of gridCandidates(P, w, { minS: b.s * 0.92, maxS: b.s * 1.08, k: 3 })) pairs.push([a, b]);
    }
    let best = null;
    const seen = new Set();
    for (const [a0, b0] of pairs) for (const da of [0, -1, 1]) for (const db of [0, -1, 1]) {
      const a = { s: a0.s, o: a0.o + da * a0.s }, b = { s: b0.s, o: b0.o + db * b0.s };
      const key = `${Math.round(a.o)},${Math.round(a.s * 2)},${Math.round(b.o)},${Math.round(b.s * 2)}`;
      if (seen.has(key)) continue; seen.add(key);
      const ch = checker(px, w, h, a.o, a.s, b.o, b.s);
      if (!ch.score) continue;
      const sc = ch.score - (da || db ? 0.005 : 0) + 0.04 * Math.min(1, 8 * Math.min(a.s, b.s) / Math.min(w, h));
      if (!best || sc > best.sc) best = { sc, raw: ch.score, a, b };
    }
    if (!best || best.raw < 0.12) {
      const s = Math.min(W, H) * 0.9;
      return { x: (W - s) / 2, y: (H - s) / 2, w: s, h: s, confident: false, score: best ? best.raw : 0 };
    }
    const box = { x: best.a.o / k, y: best.b.o / k, w: 8 * best.a.s / k, h: 8 * best.b.s / k };
    const fine = refine(img, box);
    return { ...fine, coarse: box, confident: best.raw >= 0.35, score: best.raw };
  }

  // snap the grid to the exact pixel lines at (near) full resolution
  function refine(img, box) {
    const W = img.naturalWidth, H = img.naturalHeight;
    const pad = box.w / 8;
    const x0 = Math.max(0, Math.floor(box.x - pad)), y0 = Math.max(0, Math.floor(box.y - pad));
    const x1 = Math.min(W, Math.ceil(box.x + box.w + pad)), y1 = Math.min(H, Math.ceil(box.y + box.h + pad));
    const r = Math.min(1, 1200 / Math.max(x1 - x0, y1 - y0));
    const w = Math.max(1, Math.round((x1 - x0) * r)), h = Math.max(1, Math.round((y1 - y0) * r));
    const cv = canvas(w, h), cx = cv.getContext("2d", { willReadFrequently: true });
    cx.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, w, h);
    const E = edgeMaps(cx.getImageData(0, 0, w, h).data, w, h);
    const sx = box.w / 8 * r, sy = box.h / 8 * r, ox = (box.x - x0) * r, oy = (box.y - y0) * r;
    const tol = Math.max(3, sx * 0.12);
    const ax = gridCandidates(E.colBand(oy, oy + 8 * sy), w, { minS: sx * 0.97, maxS: sx * 1.03, step: 0.1, oMin: ox - tol, oMax: ox + tol, k: 1 })[0];
    const ay = gridCandidates(E.rowBand(ox, ox + 8 * sx), h, { minS: sy * 0.97, maxS: sy * 1.03, step: 0.1, oMin: oy - tol, oMax: oy + tol, k: 1 })[0];
    if (!ax || !ay) return box;
    return { x: x0 + ax.o / r, y: y0 + ay.o / r, w: 8 * ax.s / r, h: 8 * ay.s / r };
  }

  // ---------- square reading
  function readSquares(img, box) {
    const S = M * 8;
    const cv = canvas(S, S), cx = cv.getContext("2d", { willReadFrequently: true });
    cx.imageSmoothingQuality = "high";
    cx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, S, S);
    const full = cx.getImageData(0, 0, S, S).data;
    const cells = [];
    const d = new Uint8ClampedArray(M * M * 4);
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const yOff = r * M, xOff = c * M;
      for (let y = 0; y < M; y++) {
        const src = ((yOff + y) * S + xOff) * 4;
        d.set(full.subarray(src, src + M * 4), y * M * 4);
      }
      const ring = [];
      const R = 3;
      for (let y = 0; y < M; y++) for (let x = 0; x < M; x++) {
        if (x >= R && y >= R && x < M - R && y < M - R) continue;
        if ((x + y) % 2) continue;
        const i = (y * M + x) * 4; ring.push([d[i], d[i + 1], d[i + 2]]);
      }
      const bg = medColor(ring);
      const mask = new Uint8Array(M * M);
      const E = 2; // ignore a thin border: slivers of the neighbouring square when the grid is a pixel off
      const br = bg[0], bgG = bg[1], bb = bg[2];
      for (let y = E; y < M - E; y++) for (let x = E; x < M - E; x++) {
        const i = y * M + x, j = i * 4;
        const dr = d[j] - br, dg = d[j + 1] - bgG, db = d[j + 2] - bb;
        mask[i] = dr * dr + dg * dg + db * db > 1600 ? 1 : 0; // colour distance > 40, no per-pixel allocations
      }
      const sil = fillAndKeepLargest(mask);
      const desc = describe(sil, d);
      if (desc) desc.meanLum = (1 - WT.cm) * desc.avgLum + WT.cm * desc.medLum;
      const occupied = desc && desc.area > 0.06 && desc.relH > 0.5 && desc.relW > 0.2 && desc.area / (desc.relH * desc.relW) > 0.2;
      cells.push({ r, c, bg, occupied, desc: occupied ? desc : null });
    }
    return cells;
  }

  function classify(cells) {
    const occ = cells.filter(c => c.occupied);
    // 1) learned templates
    for (const cell of occ) {
      const per = {};
      for (const t of learned) {
        let ds = 0, dl = 0;
        for (let i = 0; i < G * G; i++) ds += Math.abs(cell.desc.cell[i] - t.cell[i]);
        for (let i = 0; i < LG * LG; i++) dl += Math.abs(cell.desc.lum[i] - t.lum[i]);
        const dist = ds / (G * G) + 0.7 * dl / (LG * LG);
        per[t.label] = Math.min(per[t.label] ?? Infinity, dist);
      }
      const ranked = Object.entries(per).sort((a, b) => a[1] - b[1]);
      if (ranked.length && ranked[0][1] < 0.075) {
        cell.label = ranked[0][0];
        cell.unsure = ranked.length > 1 && ranked[1][1] - ranked[0][1] < 0.015;
        cell.learned = true;
      }
    }
    // 2) colour: 2-means on mean luminance
    const rest = occ.filter(c => !c.learned);
    if (rest.length) {
      const maxH = Math.max(...occ.map(c => c.desc.relH)), maxA = Math.max(...occ.map(c => c.desc.area));
      const L = occ.map(c => c.desc.meanLum);
      let lo = Math.min(...L), hi = Math.max(...L);
      for (let it = 0; it < 12; it++) {
        const mid = (lo + hi) / 2, A = L.filter(v => v < mid), B = L.filter(v => v >= mid);
        if (A.length) lo = A.reduce((s, v) => s + v, 0) / A.length;
        if (B.length) hi = B.reduce((s, v) => s + v, 0) / B.length;
      }
      const split = hi - lo > 35 ? (lo + hi) / 2 : 128;
      // 3) type by silhouette
      for (const cell of rest) {
        const d = cell.desc, hN = d.relH / maxH, aN = d.area / maxA;
        const scores = {};
        for (const r of refs) {
          const base = WT.a * Math.abs(d.aspect - r.aspect) + WT.h * Math.abs(hN - r.hN) + WT.s * Math.abs(aN - r.aN);
          const curBest = scores[r.type] ?? Infinity;
          if (base >= curBest) continue;
          const maxDs = (curBest - base) * (G * G);
          let ds = 0;
          for (let i = 0; i < G * G; i++) {
            ds += Math.abs(d.shape[i] - r.shape[i]);
            if (ds >= maxDs) break;
          }
          const dist = ds / (G * G) + base;
          if (dist < curBest) scores[r.type] = dist;
        }
        const ranked = Object.entries(scores).sort((a, b) => a[1] - b[1]);
        const color = d.meanLum >= split ? "w" : "b";
        if (ranked.length < 2) { cell.label = color + "P"; cell.unsure = true; continue; }
        cell.label = color + ranked[0][0];
        cell.unsure = ranked[1][1] - ranked[0][1] < 0.025 || Math.abs(d.meanLum - split) < 12;
      }
    }
    // sanity: at most one king per colour - extra kings become queens (unsure)
    for (const col of ["w", "b"]) {
      const ks = occ.filter(c => c.label === col + "K");
      if (ks.length > 1) {
        ks.sort((a, b) => b.desc.relH - a.desc.relH);
        ks.slice(1).forEach(c => { c.label = col + "Q"; c.unsure = true; });
      }
    }
  }

  // flag implausible reads (3 bishops, 9 pawns, pawn on the edge rank...) so the user gets to check them
  function plausibility(cells) {
    const occ = cells.filter(c => c.occupied);
    for (const col of ["w", "b"]) {
      const of = t => occ.filter(c => c.label === col + t);
      const pawns = of("P");
      const extra = Math.max(0, of("Q").length - 1) + Math.max(0, of("R").length - 2) + Math.max(0, of("B").length - 2) + Math.max(0, of("N").length - 2);
      if (pawns.length + extra > 8 || extra > 0) {
        for (const t of ["Q", "R", "B", "N"]) if (of(t).length > (t === "Q" ? 1 : 2)) of(t).forEach(c => c.unsure = true);
      }
      if (pawns.length > 8) pawns.forEach(c => c.unsure = true);
      pawns.filter(c => c.r === 0 || c.r === 7).forEach(c => c.unsure = true);
    }
  }

  function guessOrientationAndTurn(cells) {
    const occ = cells.filter(c => c.occupied);
    const avgRow = col => { const a = occ.filter(c => c.label[0] === col); return a.length ? a.reduce((s, c) => s + c.r, 0) / a.length : 3.5; };
    const pawnRow = col => { const a = occ.filter(c => c.label === col + "P"); return a.length >= 2 ? a.reduce((s, c) => s + c.r, 0) / a.length : null; };
    let flipped;
    const wp = pawnRow("w"), bp = pawnRow("b");
    if (wp !== null && bp !== null) flipped = wp < bp;
    else flipped = avgRow("w") < avgRow("b");
    // last-move highlight: squares whose colour differs from their parity colour
    const A = medColor(cells.filter(c => (c.r + c.c) % 2 === 0).map(c => c.bg));
    const B = medColor(cells.filter(c => (c.r + c.c) % 2 === 1).map(c => c.bg));
    const hl = cells.filter(c => cdist(c.bg, (c.r + c.c) % 2 ? B : A) > 28);
    let turn = null, reason = "";
    if (hl.length >= 1 && hl.length <= 3) {
      const withPiece = hl.filter(c => c.occupied);
      if (withPiece.length === 1) {
        turn = withPiece[0].label[0] === "w" ? "b" : "w";
        reason = "from the last-move highlight";
      }
    }
    return { flipped, turn, reason };
  }

  async function read(img, box, opts = {}) {
    if (!refs.length) await init();
    let confident = true;
    if (!box) { box = detect(img); confident = box.confident; }
    const cells = readSquares(img, box);
    classify(cells);
    plausibility(cells);
    const g = guessOrientationAndTurn(cells);
    if (opts.flip === true || opts.flip === false) g.flipped = opts.flip;
    return { box, confident, cells, ...g };
  }

  function learn(cells, labels) {
    // labels: array[64] in image order (r*8+c), or null for empty
    cells.forEach((cell, i) => {
      if (!cell.occupied || !labels[i]) return;
      learned.push({ label: labels[i], cell: cell.desc.cell, lum: cell.desc.lum });
    });
    const by = {};
    learned = learned.reverse().filter(t => (by[t.label] = (by[t.label] || 0) + 1) <= MAX_PER_LABEL).reverse();
    saveLearned();
  }

  return {
    init, read, learn, WT, _detectAt: (img, d) => detectAt(img, d), _refine: (img, b) => refine(img, b),
    learnedCount: () => learned.length,
    forget: () => { learned = []; saveLearned(); },
  };
})();
