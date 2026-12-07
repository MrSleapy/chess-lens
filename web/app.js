"use strict";
/* Chess Lens - UI */
const $ = id => document.getElementById(id);
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const FILES = "abcdefgh";

async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || r.statusText);
  return j;
}

// ------------------------------------------------------------------ settings
const DEFAULTS = { depth: 22, infinite: false, lines: 3, threads: 0, hash: 256, auto: true, useBook: true, arrows: true, bar: true,
  theme: "green", sound: true, revDepth: 14, elo: 1800, hideEval: true, me: "auto", autoReview: true, autoRecap: true, overlay: false, overlayShare: false, ovBar: true, ovBarAnchor: "screen_left", ovBarX: 14, ovBarY: 50, ovBarH: 70, ovBarW: 28, autoMove: false, amDepth: 12, amMin: 0.4, amMax: 1.5, amSpeedOn: false, amSpeed: 250, user: "", site: "chesscom" };
let SET = { ...DEFAULTS };
try { Object.assign(SET, JSON.parse(localStorage.getItem("chesslens_settings") || "{}")); } catch { }
const saveSet = () => localStorage.setItem("chesslens_settings", JSON.stringify(SET));

// ------------------------------------------------------------------ state
const S = {
  startFen: START, moves: [], ply: 0, headers: {}, flipped: false, pos: null,
  original: null,            // the loaded game while exploring a side line
  review: null, reviewLen: 0,
  play: null, sel: null, lines: [], token: 0, engineThinking: false,
};
const posCache = new Map();
const curFen = () => (S.ply === 0 ? S.startFen : S.moves[S.ply - 1].fen);
const fenTurn = fen => fen.split(" ")[1];
const sqName = i => FILES[i % 8] + (8 - ((i / 8) | 0));
const sqIdx = n => (8 - +n[1]) * 8 + FILES.indexOf(n[0]);

function parseFen(fen) {
  const b = Array(64).fill(null);
  fen.split(" ")[0].split("/").forEach((row, r) => {
    let c = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) c += +ch;
      else { b[r * 8 + c] = (ch === ch.toUpperCase() ? "w" : "b") + ch.toUpperCase(); c++; }
    }
  });
  return b;
}

// ------------------------------------------------------------------ toast / sound
function toast(msg, kind = "", ms = 2800) {
  const t = document.createElement("div");
  t.className = "toast " + kind; t.innerHTML = msg;
  $("toasts").appendChild(t);
  setTimeout(() => { t.style.transition = "opacity .3s"; t.style.opacity = 0; setTimeout(() => t.remove(), 300); }, ms);
}
let actx;
function sound(kind) {
  if (!SET.sound) return;
  try {
    actx = actx || new AudioContext();
    const now = actx.currentTime;
    const blip = (f0, f1, t0, vol, dur) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = "triangle"; o.frequency.setValueAtTime(f0, now + t0); o.frequency.exponentialRampToValueAtTime(f1, now + t0 + dur);
      g.gain.setValueAtTime(vol, now + t0); g.gain.exponentialRampToValueAtTime(0.001, now + t0 + dur);
      o.connect(g).connect(actx.destination); o.start(now + t0); o.stop(now + t0 + dur + .02);
    };
    if (kind === "capture") { blip(420, 140, 0, .22, .09); blip(300, 90, .05, .18, .1); }
    else if (kind === "check") { blip(700, 500, 0, .16, .12); blip(900, 650, .08, .12, .12); }
    else if (kind === "end") { [523, 659, 784].forEach((f, i) => blip(f, f * .98, i * .11, .14, .25)); }
    else blip(330, 130, 0, .2, .08);
  } catch { }
}

// ------------------------------------------------------------------ sizing
function resize() {
  const h = innerHeight - 56 - 28 - 30 - 52;
  const w = innerWidth - 36 - 380 - 18 - 36;
  const sq = Math.max(36, Math.floor(Math.min(h, w) / 8));
  document.documentElement.style.setProperty("--sq", sq + "px");
}
addEventListener("resize", () => { resize(); drawArrows(); });

// ------------------------------------------------------------------ board render
function pieceImg(p) { return `pieces/${p}.svg`; }

function renderBoard() {
  const board = $("board"), b = parseFen(curFen());
  const last = S.ply > 0 ? S.moves[S.ply - 1].uci : null;
  const lastSq = last ? [sqIdx(last.slice(0, 2)), sqIdx(last.slice(2, 4))] : [];
  const dests = S.sel !== null ? legalFrom(S.sel).map(u => sqIdx(u.slice(2, 4))) : [];
  let checkSq = -1;
  if (S.pos && S.pos.check) checkSq = b.findIndex(p => p === S.pos.turn + "K");
  const frag = document.createDocumentFragment();
  for (let d = 0; d < 64; d++) {
    const i = S.flipped ? 63 - d : d, r = (i / 8) | 0, c = i % 8;
    const el = document.createElement("div");
    el.className = "sq" + ((r + c) % 2 ? " d" : "");
    el.dataset.i = i;
    if (lastSq.includes(i)) el.classList.add("last");
    if (S.sel === i) el.classList.add("sel");
    if (i === checkSq) el.classList.add("check");
    if (i === S.hint) el.classList.add("hint");
    if (dests.includes(i)) el.classList.add("dot", ...(b[i] ? ["cap"] : []));
    if (d % 8 === 0) el.insertAdjacentHTML("beforeend", `<span class="coord r">${8 - r}</span>`);
    if (d >= 56) el.insertAdjacentHTML("beforeend", `<span class="coord f">${FILES[c]}</span>`);
    if (b[i]) { const im = document.createElement("img"); im.src = pieceImg(b[i]); im.draggable = false; el.appendChild(im); }
    frag.appendChild(el);
  }
  // review badge on the destination square of the move just played
  if (S.review && S.ply >= 1 && S.ply <= S.reviewLen) {
    const rv = S.review.moves[S.ply - 1], to = sqIdx(S.moves[S.ply - 1].uci.slice(2, 4));
    const d = S.flipped ? 63 - to : to;
    frag.children[d].insertAdjacentHTML("beforeend", `<span class="badge" style="background:${CLS[rv.cls].color}">${CLS[rv.cls].sym}</span>`);
  }
  board.replaceChildren(frag);
  $("evalbar").classList.toggle("flipped", S.flipped);
  $("evalbar").classList.toggle("hidden", !SET.bar);
}

function legalFrom(i) {
  if (!S.pos) return [];
  const n = sqName(i);
  return S.pos.legal.filter(u => u.startsWith(n));
}

function canMoveNow() {
  if (!S.pos || S.pos.status) return false;
  if (S.play && S.pos.turn !== S.play.color) return false;
  if (S.practice && (curFen() !== S.practice.fen || S.practice.state === "checking" || S.practice.state === "right")) return false;
  return true;
}

// pointer: click-click and drag
let drag = null;
$("board").addEventListener("pointerdown", e => {
  if (e.button !== 0) return;
  const sq = e.target.closest(".sq"); if (!sq) return;
  const i = +sq.dataset.i, b = parseFen(curFen());
  if (S.sel !== null && S.sel !== i && legalFrom(S.sel).some(u => sqIdx(u.slice(2, 4)) === i)) {
    tryMove(S.sel, i); return;
  }
  if (b[i] && canMoveNow() && b[i][0] === S.pos.turn) {
    S.sel = i; renderBoard();
    const ghost = document.createElement("img");
    ghost.src = pieceImg(b[i]); ghost.className = "ghost";
    const size = $("board").getBoundingClientRect().width / 8;
    ghost.style.width = ghost.style.height = size + "px";
    ghost.style.left = e.clientX + "px"; ghost.style.top = e.clientY + "px";
    document.body.appendChild(ghost);
    drag = { from: i, ghost };
    $("board").querySelector(`.sq[data-i="${i}"]`).classList.add("dragging");
    $("board").setPointerCapture(e.pointerId);
  } else { S.sel = null; renderBoard(); }
});
$("board").addEventListener("pointermove", e => {
  if (!drag) return;
  drag.ghost.style.left = e.clientX + "px"; drag.ghost.style.top = e.clientY + "px";
});
$("board").addEventListener("pointerup", e => {
  if (!drag) return;
  drag.ghost.remove();
  const el = document.elementFromPoint(e.clientX, e.clientY)?.closest("#board .sq");
  const from = drag.from; drag = null;
  if (el && +el.dataset.i !== from) tryMove(from, +el.dataset.i);
  else renderBoard();
});
$("board").addEventListener("contextmenu", e => e.preventDefault());

function tryMove(from, to) {
  const cands = S.pos.legal.filter(u => u.startsWith(sqName(from) + sqName(to)));
  S.sel = null;
  if (!cands.length) { renderBoard(); return; }
  if (cands.length > 1) return showPromo(from, to);
  makeMove(cands[0]);
}

function showPromo(from, to) {
  const p = $("promo"), col = S.pos.turn;
  p.innerHTML = "";
  for (const t of ["Q", "N", "R", "B"]) {
    const im = document.createElement("img"); im.src = pieceImg(col + t);
    im.onclick = ev => { ev.stopPropagation(); p.classList.add("hidden"); makeMove(sqName(from) + sqName(to) + t.toLowerCase()); };
    p.appendChild(im);
  }
  p.onclick = () => { p.classList.add("hidden"); renderBoard(); };
  p.classList.remove("hidden");
}

async function makeMove(uci, opts = {}) {
  if (S.practice && !opts.force && curFen() === S.practice.fen) return practiceMove(uci);
  if (S.ply < S.moves.length && S.moves[S.ply].uci === uci) { moveSound(S.moves[S.ply], curFen()); return goTo(S.ply + 1); }
  const fenBefore = curFen();
  let res;
  try { res = await api("/api/move", { fen: fenBefore, uci }); } catch (e) { toast(e.message, "err"); return; }
  if (fenBefore !== curFen()) return;
  if (S.ply < S.moves.length) {
    if (!S.original) S.original = { moves: S.moves.slice(), ply: S.ply };
    S.moves = S.moves.slice(0, S.ply);
  }
  S.reviewLen = Math.min(S.reviewLen, S.ply);
  const mv = { san: res.san, uci: res.uci, fen: res.fen };
  S.moves.push(mv);
  posCache.set(res.fen, res);
  moveSound(mv, fenBefore);
  return goTo(S.ply + 1);
}

function moveSound(mv, fenBefore) {
  if (mv.san.includes("#")) sound("end");
  else if (mv.san.includes("+")) sound("check");
  else if (mv.san.includes("x")) sound("capture");
  else sound("move");
}

async function goTo(ply) {
  ply = Math.max(0, Math.min(S.moves.length, ply));
  const tok = ++S.token;
  S.ply = ply; S.sel = null;
  const fen = curFen();
  if (S.answer && (!S.practice || fen !== S.practice.fen)) S.answer = null;
  let pos = posCache.get(fen);
  if (!pos) {
    try { pos = await api("/api/position", { fen }); } catch (e) { toast(e.message, "err"); return; }
    posCache.set(fen, pos);
  }
  if (tok !== S.token) return;
  S.pos = pos;
  cancelAutoMove();
  $("promo").classList.add("hidden");
  renderAll();
  scheduleAnalysis();
  maybeEngineMove();
}

function renderAll() {
  renderBoard(); renderMoves(); renderCoach(); renderBanner(); renderTitle();
  $("branch").classList.toggle("hidden", !S.original);
  $("btnReview").disabled = !S.moves.length;
  $("navTurn").classList.toggle("hidden", S.moves.length > 0);
  const turn = fenTurn(curFen());
  $("navTurnTxt").textContent = fenTurn(S.startFen) === "w" ? "White" : "Black";
  const tp = $("turnPill");
  if (tp) {
    tp.classList.toggle("black", turn === "b");
    $("turnPillTxt").textContent = turn === "w" ? "White to move" : "Black to move";
  }
}

function renderTitle() {
  const h = S.headers, el = $("gameTitle");
  if (h.White || h.Black) {
    const p = (n, e) => `${n || "?"}${e ? ` (${e})` : ""}`;
    el.textContent = `${p(h.White, h.WhiteElo)}  vs  ${p(h.Black, h.BlackElo)}${h.Result && h.Result !== "*" ? "  ·  " + h.Result : ""}`;
  } else el.textContent = S.play ? `Playing Stockfish (${S.play.elo >= 3190 ? "full strength" : S.play.elo + " Elo"}) – you are ${S.play.color === "w" ? "White" : "Black"}` : "";
}

function renderBanner() {
  const b = $("banner"), st = S.pos && S.pos.status;
  if (!st || S.ply !== S.moves.length) { b.classList.add("hidden"); return; }
  let txt = { checkmate: "Checkmate", stalemate: "Stalemate – draw", insufficient: "Draw – insufficient material", repetition: "Draw by repetition" }[st];
  if (st === "checkmate") {
    const winner = S.pos.turn === "w" ? "b" : "w";
    txt = S.play ? (winner === S.play.color ? "Checkmate – you win! 🎉" : "Checkmate – Stockfish wins 🤖") : `Checkmate – ${winner === "w" ? "White" : "Black"} wins`;
  }
  b.innerHTML = `${txt}<br>${S.moves.length ? '<button class="btn primary" id="bannerReview">★ Review game</button>' : ""}`;
  b.classList.remove("hidden");
  const br = $("bannerReview"); if (br) br.onclick = () => { stopPlay(); startReview(); };
}

// ------------------------------------------------------------------ move list
function renderMoves() {
  const el = $("moves");
  if (!S.moves.length) {
    el.innerHTML = `<div class="quick-grid">
      <button class="quick-btn" data-qa="app"><span class="qi">🖥</span><b>Capture App</b><span>Live track Chrome, Roblox…</span></button>
      <button class="quick-btn" data-qa="load"><span class="qi">⤓</span><b>Import Game</b><span>chess.com, Lichess or PGN</span></button>
      <button class="quick-btn" data-qa="shot"><span class="qi">📷</span><b>Screenshot</b><span>Paste any board (Ctrl+V)</span></button>
      <button class="quick-btn" data-qa="play"><span class="qi">⚔</span><b>Play Stockfish</b><span>Pick Elo and play now</span></button>
    </div>`;
    return;
  }
  const startTurn = fenTurn(S.startFen), startNo = +S.startFen.split(" ")[5] || 1;
  let html = "", no = startNo, k = 0;
  const cell = idx => {
    const m = S.moves[idx];
    let tag = "";
    if (S.review && idx < S.reviewLen) {
      const c = S.review.moves[idx].cls;
      if (!["good", "excellent"].includes(c)) tag = `<span class="tag" style="color:${CLS[c].color}">${CLS[c].sym}</span>`;
    }
    return `<div class="m${S.ply === idx + 1 ? " cur" : ""}" data-ply="${idx + 1}">${m.san}${tag}</div>`;
  };
  if (startTurn === "b") { html += `<div class="n">${no}.</div><div class="m muted">…</div>${cell(0)}`; k = 1; no++; }
  for (; k < S.moves.length; k += 2) {
    html += `<div class="n">${no}.</div>${cell(k)}${k + 1 < S.moves.length ? cell(k + 1) : "<div></div>"}`;
    no++;
  }
  el.innerHTML = html;
  const cur = el.querySelector(".cur");
  if (cur) cur.scrollIntoView({ block: "nearest" });
  else if (S.ply === 0) el.scrollTop = 0;
}
$("moves").addEventListener("click", e => {
  const q = e.target.closest(".quick-btn");
  if (q) {
    const map = { app: "btnApp", load: "btnLoad", shot: "btnShot", play: "btnPlay" };
    if (map[q.dataset.qa]) $(map[q.dataset.qa]).click();
    return;
  }
  const m = e.target.closest(".m[data-ply]");
  if (m) goTo(+m.dataset.ply);
});

// ------------------------------------------------------------------ engine
let es = null, anaTimer = null;
const engineHidden = () => !$("engineOn").checked || (S.play && SET.hideEval) || !!S.practice;

function scheduleAnalysis() {
  clearTimeout(anaTimer);
  if (es) { es.close(); es = null; }
  S.lines = []; S.lastDepth = { depth: 0, done: false }; drawArrows();
  const card = document.querySelector(".engine-card");
  card.classList.toggle("engine-off", engineHidden());
  if (engineHidden()) {
    const hid = S.practice ? "🎯" : S.play && SET.hideEval ? "🙈" : "–";
    $("engineEval").textContent = hid;
    $("engineEval").className = "engine-eval";
    $("bestChip").classList.add("hidden");
    $("evalMood").textContent = S.practice ? "Solve it yourself!" : S.play && SET.hideEval ? "Eval hidden while playing" : "Engine paused";
    $("engineDepth").textContent = S.practice ? "practice mode" : S.play && SET.hideEval ? "playing vs SF" : "press Space to resume";
    $("engineNps").textContent = ""; $("lines").innerHTML = "";
    return;
  }
  if (S.pos && S.pos.status) {
    const st = S.pos.status;
    $("engineEval").textContent = st === "checkmate" ? (S.pos.turn === "w" ? "0-1" : "1-0") : "½-½";
    $("engineEval").className = "engine-eval" + (st === "checkmate" ? " ev-mate" : "");
    $("bestChip").classList.add("hidden");
    $("evalMood").textContent = st === "checkmate" ? (S.pos.turn === "w" ? "Black wins by checkmate!" : "White wins by checkmate!") : "Game drawn";
    $("engineDepth").textContent = st; $("engineNps").textContent = ""; $("lines").innerHTML = "";
    setBar(st === "checkmate" ? (S.pos.turn === "w" ? 0 : 100) : 50, st === "checkmate" ? "#" : "½");
    return;
  }
  if (!SET.auto && !scheduleAnalysis.force) {
    $("bestChip").classList.add("hidden");
    $("evalMood").textContent = "Auto-analyze off";
    $("engineDepth").innerHTML = `<button class="btn small" id="goAnalyze">Analyze ▶</button>`;
    $("goAnalyze").onclick = () => { scheduleAnalysis.force = true; scheduleAnalysis(); scheduleAnalysis.force = false; };
    return;
  }
  $("engineEval").classList.add("thinking");
  $("evalMood").textContent = "Analyzing…";
  $("engineDepth").textContent = "thinking…"; $("engineNps").textContent = "";
  $("lines").style.opacity = .35;
  anaTimer = setTimeout(startAnalysis, S.moves.length ? 90 : 0);
}

function startAnalysis() {
  const fen = curFen();
  const depth = SET.infinite ? 0 : SET.depth;
  es = new EventSource(`/api/analyze?fen=${encodeURIComponent(fen)}&depth=${depth}&multipv=${SET.lines}&book=${SET.useBook ? 1 : 0}`);
  const mine = es;
  es.onmessage = ev => {
    if (mine !== es || fen !== curFen()) { mine.close(); return; }
    const d = JSON.parse(ev.data);
    if (d.lines && d.lines.length) updateEngine(d, fen);
    if (d.done) {
      mine.close(); es = null;
      $("engineEval").classList.remove("thinking");
      if (d.lines && d.lines.length) {
        $("engineDepth").textContent = `depth ${d.depth} ✓`;
        S.lastDepth = { depth: d.depth || (S.lastDepth && S.lastDepth.depth) || 0, done: true };
        syncOverlay();
        maybeAutoMove(d, fen);
      }
    }
  };
  es.onerror = () => { mine.close(); if (es === mine) es = null; $("engineEval").classList.remove("thinking"); };
}

function fmtScore(s, digits = 2) {
  if (s.mate !== undefined) return s.mate === 0 ? "#" : (s.mate > 0 ? "M" : "-M") + Math.abs(s.mate);
  const v = s.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(digits);
}
function winWhite(s, side) {
  if (s.mate !== undefined) {
    if (s.mate === 0) return (s.side || side) === "w" ? 0 : 100;
    return s.mate > 0 ? 100 : 0;
  }
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * s.cp)) - 1);
}

function setBar(win, label) {
  S.lastEval = { win, label };
  $("evalFill").style.height = win + "%";
  const lab = $("evalLabel"), whiteBetter = win >= 50;
  const atTop = whiteBetter === S.flipped;
  lab.className = "evalbar-label" + (atTop ? " top" : "");
  lab.style.color = whiteBetter ? "#333" : "#eee";
  lab.textContent = label;
  syncOverlay();
}

function evalMoodText(s) {
  if (s.mate !== undefined) {
    if (s.mate === 0) return "Checkmate!";
    return `${s.mate > 0 ? "White" : "Black"} has mate in ${Math.abs(s.mate)}!`;
  }
  const a = Math.abs(s.cp), side = s.cp >= 0 ? "White" : "Black";
  if (a < 35) return "Dead equal";
  if (a < 110) return `${side} slightly better`;
  if (a < 280) return `${side} is better`;
  if (a < 550) return `${side} is winning`;
  return `${side} is crushing!`;
}

function updateEngine(d, fen) {
  S.lines = d.lines;
  const top = d.lines[0];
  const isBook = !!d.bookPick;
  const sc = top.score;
  const evEl = $("engineEval");
  evEl.textContent = isBook ? "📖" : fmtScore(sc);
  const whiteAdv = sc.mate !== undefined ? sc.mate > 0 : sc.cp >= 0;
  evEl.className = "engine-eval " + (isBook ? "" : sc.mate !== undefined ? "ev-mate" : whiteAdv ? "ev-w" : "ev-b") + (es && !isBook ? " thinking" : "");
  $("evalMood").textContent = d.book ? `📖 ${d.book}` : isBook ? "📖 Opening book" : evalMoodText(sc);
  const chip = $("bestChip");
  if (top.san && top.san[0] && top.uci && top.uci[0]) {
    chip.textContent = `${isBook ? "📖" : "★"} ${top.san[0]}`;
    chip.dataset.uci = top.uci[0];
    chip.classList.remove("hidden");
  } else {
    chip.classList.add("hidden");
  }
  const curD = d.depth ?? top.depth ?? 0;
  S.lastDepth = { depth: curD, done: false };
  $("engineDepth").textContent = isBook ? "book move" : `depth ${curD}${SET.infinite ? " · ∞" : "/" + SET.depth}`;
  $("engineNps").textContent = d.nps ? `· ${(d.nps / 1e6).toFixed(1)}M n/s` : "";
  if (!isBook) setBar(winWhite(sc, fenTurn(fen)), sc.mate !== undefined ? fmtScore(sc) : Math.abs(sc.cp / 100).toFixed(1));
  if (top.wdl) {
    const [w, dr, l] = top.wdl, t = w + dr + l || 1;
    const els = $("wdl").children;
    els[0].style.width = (w / t * 100) + "%"; els[1].style.width = (dr / t * 100) + "%"; els[2].style.width = (l / t * 100) + "%";
    $("wdl").title = `White wins ${Math.round(w / t * 100)}% · Draw ${Math.round(dr / t * 100)}% · Black wins ${Math.round(l / t * 100)}%`;
  }
  // lines
  $("lines").style.opacity = 1;
  const turn = fenTurn(fen), no0 = +fen.split(" ")[5] || 1;
  $("lines").innerHTML = d.lines.map((ln, li) => {
    let no = no0, t = turn, parts = [];
    ln.san.forEach((san, k) => {
      if (t === "w") parts.push(`<span class="num">${no}.</span>`);
      else if (k === 0) parts.push(`<span class="num">${no}…</span>`);
      parts.push(`<span class="mv" data-l="${li}" data-k="${k}">${san}</span>`);
      if (t === "b") no++;
      t = t === "w" ? "b" : "w";
    });
    const white = ln.score.mate !== undefined ? ln.score.mate > 0 : ln.score.cp >= 0;
    return `<div class="line${li === 0 ? " first" : ""}"><span class="sc ${white ? "pw" : "pb"}">${fmtScore(ln.score)}</span><div class="pv">${parts.join(" ")}</div></div>`;
  }).join("");
  drawArrows();
  maybeAutoMove(d, fen);
}

$("lines").addEventListener("click", async e => {
  const s = e.target.closest(".mv"); if (!s) return;
  const line = S.lines[+s.dataset.l]; if (!line) return;
  const seq = line.uci.slice(0, +s.dataset.k + 1);
  for (const u of seq) await makeMove(u);
});

$("bestChip").onclick = () => { const u = $("bestChip").dataset.uci; if (u) makeMove(u); };
$("turnPill").onclick = () => { if (!S.moves.length) toggleTurn(); };

function drawArrows() {
  const svg = $("arrows");
  const ans = S.answer ? [{ uci: [S.answer] }] : null;
  if (!ans && (!SET.arrows || engineHidden() || !S.lines.length)) { svg.innerHTML = ""; syncOverlay(); return; }
  const pt = n => { let i = sqIdx(n); if (S.flipped) i = 63 - i; return [i % 8 + 0.5, ((i / 8) | 0) + 0.5]; };
  const colors = ["#3fbf5a", "#4a90e2", "#4a90e2", "#4a90e2", "#4a90e2"];
  const seen = new Set();
  let html = "";
  (ans || S.lines.slice(0, 3)).forEach((ln, i) => {
    const u = ln.uci[0]; if (!u || seen.has(u.slice(0, 4))) return; seen.add(u.slice(0, 4));
    const [x1, y1] = pt(u.slice(0, 2)), [x2, y2] = pt(u.slice(2, 4));
    const w = i === 0 ? 0.17 : 0.11, op = i === 0 ? 0.85 : 0.5 - i * 0.08, head = i === 0 ? 0.42 : 0.32;
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
    const bx = x2 - ux * head, by = y2 - uy * head, px = -uy, py = ux;
    html += `<g opacity="${op}"><line x1="${x1}" y1="${y1}" x2="${bx}" y2="${by}" stroke="${colors[i]}" stroke-width="${w}" stroke-linecap="round"/>
      <polygon points="${x2},${y2} ${bx + px * head * .55},${by + py * head * .55} ${bx - px * head * .55},${by - py * head * .55}" fill="${colors[i]}"/></g>`;
  });
  svg.innerHTML = html;
  syncOverlay();
}

$("engineOn").addEventListener("change", () => { if (!$("engineOn").checked) api("/api/stop").catch(() => { }); scheduleAnalysis(); });

// ------------------------------------------------------------------ loading
async function loadText(text, quiet) {
  let res;
  try { res = await api("/api/load", { text }); } catch (e) { toast(e.message, "err", 4500); return false; }
  stopPlay(true);
  S.startFen = res.startFen; S.moves = res.moves; S.headers = res.headers || {};
  S.original = null; S.review = null; S.reviewLen = 0; S.practice = null; S.hint = null; S.answer = null;
  if (reviewAbort) reviewAbort.abort();
  $("reviewBox").classList.add("hidden");
  const last = res.moves.length ? res.moves[res.moves.length - 1].fen : res.startFen;
  posCache.set(last, res.final);
  await goTo(res.moves.length);
  if (res.warning) toast("⚠ " + res.warning, "err", 6000);
  else if (!quiet) toast(res.moves.length ? `Loaded ${res.moves.length} moves ✓` : "Position loaded ✓", "ok");
  return true;
}

/** Load a whole game; orient it for "me"; optionally start the review. */
async function loadGame(pgn, meColor) {
  setAutoRecap(false);
  if (!(await loadText(pgn, true))) return false;
  if (meColor) { SET.me = meColor; saveSet(); $("meSel").value = meColor; }
  S.flipped = myColorForLoad() === "b";
  closeModals();
  await goTo(SET.autoReview && S.moves.length >= 4 ? 0 : S.moves.length);
  toast(`Loaded ${S.moves.length} moves ✓`, "ok");
  if (SET.autoReview && S.moves.length >= 4) startReview();
  return true;
}
const myColorForLoad = () => (SET.me === "w" || SET.me === "b" ? SET.me : "w");

function openModal(id) { document.querySelectorAll(".modal,.drawer").forEach(m => m.classList.add("hidden")); $(id).classList.remove("hidden"); syncOverlay(); }
function closeModals() {
  document.querySelectorAll(".modal,.drawer").forEach(m => m.classList.add("hidden"));
  if (autoRecap.on && !autoRecap.busy) scheduleAutoPoll(150);
  syncOverlay();
}
const anyModal = () => [...document.querySelectorAll(".modal,.drawer")].find(m => !m.classList.contains("hidden"));
document.querySelectorAll("[data-close]").forEach(b => b.onclick = closeModals);
document.querySelectorAll(".modal,.drawer").forEach(m => m.addEventListener("pointerdown", e => { if (e.target === m) closeModals(); }));

let loadTab = "paste";
function setLoadTab(t) {
  loadTab = t;
  $("loadTabs").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  $("tabPaste").classList.toggle("hidden", t !== "paste");
  $("tabOnline").classList.toggle("hidden", t === "paste");
  $("gameList").classList.add("hidden"); $("gameList").innerHTML = "";
  if (t !== "paste") {
    SET.site = t; saveSet();
    $("onlineHint").textContent = `Shows the latest public ${t === "chesscom" ? "chess.com" : "lichess"} games of that player. Pick one to review it.`;
    $("userIn").value = SET.user || ""; $("userIn").focus();
  } else $("loadText").focus();
}
$("loadTabs").onclick = e => { const b = e.target.closest("button"); if (b) setLoadTab(b.dataset.t); };
$("btnLoad").onclick = () => { openModal("loadModal"); $("autoReview").checked = SET.autoReview; setLoadTab(loadTab); };
$("autoReview").onchange = () => { SET.autoReview = $("autoReview").checked; saveSet(); };

async function loadFromText(text) {
  if (!text.trim()) return;
  // several games in one PGN? let the user pick
  if ((text.match(/\[Event /g) || []).length > 1) {
    try {
      const { games } = await api("/api/games", { text });
      if (games.length > 1) return showGameList(games.map(g => ({ ...g, pgn: g.pgn })), null);
      if (games.length === 1) return loadGame(games[0].pgn);
    } catch (e) { toast(e.message, "err"); return; }
  }
  const isGame = /\d+\.\s*\S/.test(text) || /\[Event /.test(text) || /^\s*([a-h][1-8][a-h][1-8]\s*){2,}/.test(text);
  if (isGame) return loadGame(text);
  if (await loadText(text)) closeModals();
}
$("loadGo").onclick = () => loadFromText($("loadText").value);
$("loadText").addEventListener("keydown", e => { if (e.key === "Enter" && e.ctrlKey) $("loadGo").click(); });
$("pgnFile").onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  $("loadText").value = await f.text(); e.target.value = "";
  loadFromText($("loadText").value);
};

$("fetchGo").onclick = async () => {
  const user = $("userIn").value.trim(); if (!user) return;
  SET.user = user; saveSet();
  const btn = $("fetchGo"); btn.disabled = true; btn.textContent = "Loading…";
  try {
    const { games } = await api("/api/import", { site: loadTab, user });
    showGameList(games, user);
  } catch (e) { toast(e.message, "err", 4500); }
  finally { btn.disabled = false; btn.textContent = "Get my games"; }
};
$("userIn").addEventListener("keydown", e => { if (e.key === "Enter") $("fetchGo").click(); });

function showGameList(games, user) {
  const el = $("gameList"), u = (user || "").toLowerCase();
  el.innerHTML = games.map((g, i) => {
    const meW = u && g.white.toLowerCase() === u, meB = u && g.black.toLowerCase() === u;
    let res = "na", sym = "·";
    if (meW || meB) {
      const won = (meW && g.result === "1-0") || (meB && g.result === "0-1");
      res = g.result.startsWith("1/2") ? "draw" : won ? "win" : "loss"; sym = res === "draw" ? "½" : won ? "W" : "L";
    } else sym = g.result === "1-0" ? "1-0" : g.result === "0-1" ? "0-1" : "½";
    const pl = (n, elo, me) => `${me ? `<b class="me">${n}</b>` : n}${elo ? ` <span class="muted">(${elo})</span>` : ""}`;
    return `<div class="game" data-i="${i}"><span class="res ${res}">${sym}</span>
      <span class="pl">♔ ${pl(g.white, g.whiteElo, meW)} &nbsp;vs&nbsp; ♚ ${pl(g.black, g.blackElo, meB)}</span>
      <span class="muted small">${g.speed || g.event || ""}</span><span class="muted small">${g.date || ""}${g.moves ? ` · ${g.moves} ply` : ""}</span></div>`;
  }).join("");
  el.classList.remove("hidden");
  el.onclick = e => {
    const row = e.target.closest(".game"); if (!row) return;
    const g = games[+row.dataset.i];
    const me = u ? (g.white.toLowerCase() === u ? "w" : g.black.toLowerCase() === u ? "b" : null) : null;
    loadGame(g.pgn, me);
  };
}
$("btnNew").onclick = () => { setAutoRecap(false); loadText(START, true); S.flipped = false; };

// ------------------------------------------------------------------ I play as
$("meSel").value = SET.me;
$("meSel").onchange = () => {
  SET.me = $("meSel").value; saveSet();
  if (SET.me !== "auto") S.flipped = SET.me === "b";
  autoMoveState.lastFen = null; cancelAutoMove();
  renderAll(); drawArrows(); if (S.review) renderReviewBox();
  if (SET.autoMove && S.lines.length) maybeAutoMove({ depth: SET.depth, done: true, lines: S.lines }, curFen());
};

// Unthrottled background timer (keeps polling/auto-move fast even when Chess Lens is behind fullscreen Roblox or minimized)
const bgTimer = (() => {
  try {
    const w = new Worker(URL.createObjectURL(new Blob([
      "const m=new Map();onmessage=e=>{const{id,ms}=e.data;if(ms==null){clearTimeout(m.get(id));m.delete(id);}else m.set(id,setTimeout(()=>{m.delete(id);postMessage(id);},ms));};"
    ], { type: "text/javascript" })));
    const cbs = new Map(); let seq = 0;
    w.onmessage = e => { const fn = cbs.get(e.data); cbs.delete(e.data); if (fn) fn(); };
    return {
      set(fn, ms) { const id = ++seq; cbs.set(id, fn); w.postMessage({ id, ms }); return id; },
      clear(id) { if (!id) return; cbs.delete(id); w.postMessage({ id }); },
    };
  } catch {
    return { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) };
  }
})();

// ------------------------------------------------------------------ grab board from another app
let capture = null; // { hwnd, title, exe, watchId, box }
const autoRecap = { on: false, timer: null, busy: false, gen: 0, lastFen: null, lastBoard: null, lastChange: 0, lastRedetect: 0, retries: 0, cropFails: 0, lastWasCrop: false };
const autoMoveState = { busy: false, lastFen: null, scheduledFen: null, timer: null, tickTimer: null };

function updateAutoMoveUI(msg, kind) {
  const tog = $("amToggle"), ov = $("amOverlay"), dp = $("amDepth"), mn = $("amMin"), mx = $("amMax"), st = $("amStatus");
  if (!tog) return;
  tog.checked = !!SET.autoMove;
  if (ov) ov.checked = !!SET.overlay;
  const ovBtn = $("btnOverlay");
  if (ovBtn) ovBtn.classList.toggle("on", !!SET.overlay);
  if (document.activeElement !== dp) dp.value = SET.amDepth;
  if (document.activeElement !== mn) mn.value = SET.amMin;
  if (document.activeElement !== mx) mx.value = SET.amMax;
  document.querySelectorAll(".am-pre").forEach(b => b.classList.toggle("on", +b.dataset.min === SET.amMin && +b.dataset.max === SET.amMax));
  const spOn = $("amSpeedOn"), sp = $("amSpeed"), spVal = $("amSpeedVal");
  if (spOn) {
    spOn.checked = !!SET.amSpeedOn;
    sp.value = SET.amSpeed;
    sp.disabled = !SET.amSpeedOn;
    spVal.textContent = SET.amSpeedOn ? `${SET.amSpeed}ms` : "150ms (auto)";
  }
  const setSt = (txt, cls = "") => { st.textContent = txt; st.className = "am-status" + (cls ? " " + cls : ""); };
  if (msg !== undefined) {
    const inferred = kind || (/✓|Moving|Ready/.test(msg) ? "st-on" : /Depth|Thinking|Waiting/.test(msg) ? "st-wait" : /Off|Pick/.test(msg) ? "" : "st-err");
    setSt(msg, inferred);
    return;
  }
  if (!SET.autoMove) setSt("Off");
  else if (!capture || !capture.box) setSt("Pick an app first", "st-wait");
  else if (fenTurn(curFen()) !== myColor()) setSt("Waiting for your turn", "st-wait");
  else setSt("Ready", "st-on");
}

// ------------------------------------------------------------------ live app arrow overlay
let lastOverlayKey = "";
function updateAppBadge() {
  const badge = $("appBadge"), txt = $("appBadgeTxt");
  if (!badge) return;
  if (capture) {
    const label = (capture.exe || capture.title || "App").replace(/\.exe$/i, "");
    txt.textContent = label.charAt(0).toUpperCase() + label.slice(1);
    badge.title = `Connected to “${capture.title}” — click to switch app`;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}
if ($("appBadge")) $("appBadge").onclick = openAppPicker;

function syncOverlay() {
  const modal = anyModal();
  const blockingModal = modal && modal.id !== "settings";
  const active = !!SET.overlay && !!capture && !!capture.box && !engineHidden() && !blockingModal && S.moves.length === 0;
  let payload;
  if (!active) {
    payload = { enabled: false, hwnd: 0, box: null, arrows: [], shareable: !!SET.overlayShare, evalbar: { enabled: false } };
  } else {
    const { W, H, box } = capture.box;
    const normBox = [box.x / W, box.y / H, box.w / W, box.h / H];
    const maxArrows = Math.min(2, Math.max(1, SET.lines));
    const seen = new Set(), arrows = [];
    S.lines.slice(0, maxArrows).forEach((ln, rank) => {
      const u = ln.uci && ln.uci[0];
      if (!u || u.length < 4 || seen.has(u.slice(0, 4))) return;
      seen.add(u.slice(0, 4));
      let i1 = sqIdx(u.slice(0, 2)), i2 = sqIdx(u.slice(2, 4));
      if (S.flipped) { i1 = 63 - i1; i2 = 63 - i2; }
      arrows.push({ c1: i1 % 8, r1: (i1 / 8) | 0, c2: i2 % 8, r2: (i2 / 8) | 0, rank });
    });
    const ev = S.lastEval || { win: 50, label: "0.0" };
    const dp = S.lastDepth || { depth: 0, done: false };
    const evalbar = {
      enabled: !!SET.ovBar,
      win: Math.round(ev.win * 10) / 10,
      label: ev.label,
      flipped: S.flipped,
      depth: dp.depth,
      depthDone: !!dp.done,
      anchor: SET.ovBarAnchor,
      x: SET.ovBarX,
      y: SET.ovBarY,
      hPct: SET.ovBarH,
      width: SET.ovBarW,
    };
    payload = { enabled: arrows.length > 0 || evalbar.enabled, hwnd: capture.hwnd, box: normBox, arrows, shareable: !!SET.overlayShare, evalbar };
  }
  const key = JSON.stringify(payload);
  if (key === lastOverlayKey) return;
  lastOverlayKey = key;
  api("/api/overlay", payload).catch(() => { });
}

function setOverlay(on, fromUser = true) {
  SET.overlay = !!on;
  saveSet();
  updateAutoMoveUI();
  if (SET.overlay && !capture && fromUser) {
    toast("Pick the app window to show live arrows on 🎯", "", 3000);
    openAppPicker();
    return;
  }
  syncOverlay();
  if (fromUser) toast(SET.overlay ? "Overlay ON – arrows float over your board 🎯" : "Overlay OFF", SET.overlay ? "ok" : "", 1800);
}
$("btnOverlay").onclick = () => setOverlay(!SET.overlay, true);
$("amOverlay").onchange = () => setOverlay($("amOverlay").checked, true);
function cancelAutoMove(msg) {
  bgTimer.clear(autoMoveState.timer);
  clearInterval(autoMoveState.tickTimer);
  autoMoveState.timer = null;
  autoMoveState.tickTimer = null;
  autoMoveState.scheduledFen = null;
  updateAutoMoveUI(msg);
}
function sqToWinFrac(name) {
  let i = sqIdx(name);
  if (S.flipped) i = 63 - i;
  const col = i % 8, row = (i / 8) | 0;
  const { W, H, box } = capture.box;
  return [(box.x + (col + 0.5) * (box.w / 8)) / W, (box.y + (row + 0.5) * (box.h / 8)) / H];
}
function maybeAutoMove(d, fen) {
  if (!SET.autoMove) return;
  if (!capture || !capture.box) { updateAutoMoveUI("Pick an app first"); return; }
  if (anyModal() || S.play || S.practice || engineHidden()) return;
  if (fen !== curFen()) return;
  if (fenTurn(fen) !== myColor()) { cancelAutoMove("Waiting for your turn"); return; }
  if (autoMoveState.busy || fen === autoMoveState.lastFen || fen === autoMoveState.scheduledFen) return;
  const isBook = !!d.bookPick;
  const depth = d.depth ?? (d.lines && d.lines[0] && d.lines[0].depth) ?? 0;
  const targetDepth = Math.max(1, Math.min(50, Number(SET.amDepth) || 12));
  const minDepth = SET.infinite ? targetDepth : Math.min(targetDepth, SET.depth);
  if (!isBook && !d.done && depth < minDepth) { updateAutoMoveUI(`Depth ${depth}/${minDepth}…`); return; }
  const uci = isBook ? d.bookPick.uci : (d.lines && d.lines[0] && d.lines[0].uci && d.lines[0].uci[0]);
  if (!uci || uci.length < 4) return;
  const lo = Math.max(0, Math.min(30, Number(SET.amMin) || 0));
  const hi = Math.max(lo, Math.min(30, Number(SET.amMax) || lo));
  const delayMs = Math.round((lo + Math.random() * (hi - lo)) * 1000);
  autoMoveState.scheduledFen = fen;
  const targetAt = performance.now() + delayMs;
  const showWait = () => {
    const rem = Math.max(0, (targetAt - performance.now()) / 1000);
    const mv = isBook ? uci : ((S.lines[0] && S.lines[0].uci && S.lines[0].uci[0]) || uci);
    updateAutoMoveUI(`${isBook ? "📖 " : "Moving "}${mv.slice(0, 2)}→${mv.slice(2, 4)} in ${rem.toFixed(1)}s…`);
  };
  if (delayMs >= 150) {
    showWait();
    autoMoveState.tickTimer = setInterval(showWait, 150);
  }
  autoMoveState.timer = bgTimer.set(() => executeAutoMove(fen, uci, isBook), delayMs);
}
async function executeAutoMove(fen, fallbackUci, lockBook = false) {
  clearInterval(autoMoveState.tickTimer);
  autoMoveState.timer = null; autoMoveState.tickTimer = null;
  autoMoveState.scheduledFen = null;
  if (!SET.autoMove || autoMoveState.busy || !capture || !capture.box) { updateAutoMoveUI(); return; }
  if (anyModal() || S.play || S.practice || fen !== curFen() || fenTurn(fen) !== myColor()) { updateAutoMoveUI(); return; }
  const uci = lockBook ? fallbackUci : ((S.lines[0] && S.lines[0].uci && S.lines[0].uci[0]) || fallbackUci);
  if (!uci || uci.length < 4) { updateAutoMoveUI(); return; }
  const [fx1, fy1] = sqToWinFrac(uci.slice(0, 2));
  const [fx2, fy2] = sqToWinFrac(uci.slice(2, 4));
  autoMoveState.busy = true;
  autoMoveState.lastFen = fen;
  updateAutoMoveUI(`Moving ${uci.slice(0, 2)}→${uci.slice(2, 4)}…`);
  const moveMs = SET.amSpeedOn ? Math.max(60, Math.min(700, Number(SET.amSpeed) || 250)) : 150;
  try {
    await api("/api/automove", { hwnd: capture.hwnd, fx1, fy1, fx2, fy2, moveMs });
    updateAutoMoveUI(`Moved ${uci.slice(0, 2)}→${uci.slice(2, 4)} ✓`);
    if (autoRecap.on) { autoRecap.retries = 1; scheduleAutoPoll(120); }
  } catch (e) {
    updateAutoMoveUI(e.message);
    toast("Auto-move: " + e.message, "err", 3000);
  } finally {
    autoMoveState.busy = false;
  }
}
$("amToggle").onchange = () => {
  SET.autoMove = $("amToggle").checked;
  saveSet();
  autoMoveState.lastFen = null;
  cancelAutoMove();
  if (SET.autoMove && S.lines.length) maybeAutoMove({ depth: SET.depth, done: true, lines: S.lines }, curFen());
};
function syncAmDelay() {
  let lo = Math.max(0, Math.min(30, parseFloat($("amMin").value) || 0));
  let hi = Math.max(0, Math.min(30, parseFloat($("amMax").value) || 0));
  if (hi < lo) hi = lo;
  SET.amMin = Math.round(lo * 10) / 10;
  SET.amMax = Math.round(hi * 10) / 10;
  saveSet();
  updateAutoMoveUI();
}
$("amMin").onchange = syncAmDelay;
$("amMax").onchange = syncAmDelay;
$("amDepth").onchange = () => {
  SET.amDepth = Math.max(1, Math.min(50, Math.round(parseFloat($("amDepth").value) || 12)));
  saveSet();
  updateAutoMoveUI();
};
$("amSpeedOn").onchange = () => {
  SET.amSpeedOn = $("amSpeedOn").checked;
  saveSet();
  updateAutoMoveUI();
};
$("amSpeed").oninput = () => {
  SET.amSpeed = Math.max(60, Math.min(700, Math.round(+$("amSpeed").value || 250)));
  saveSet();
  $("amSpeedVal").textContent = `${SET.amSpeed}ms`;
};
document.querySelectorAll(".am-pre").forEach(b => b.onclick = () => {
  SET.amMin = +b.dataset.min;
  SET.amMax = +b.dataset.max;
  saveSet();
  $("amMin").value = SET.amMin;
  $("amMax").value = SET.amMax;
  updateAutoMoveUI();
});

function captureBoxParam() {
  const b = capture && capture.box;
  if (!b || !b.W || !b.H) return "";
  const { x, y, w, h } = b.box;
  return `${(x / b.W).toFixed(4)},${(y / b.H).toFixed(4)},${(w / b.W).toFixed(4)},${(h / b.H).toFixed(4)}`;
}
function inferTurn(res, board, prevBoard) {
  if (res.turn) return res.turn;
  if (prevBoard) {
    let wNew = 0, bNew = 0;
    for (let i = 0; i < 64; i++) {
      if (board[i] && board[i] !== prevBoard[i]) {
        if (board[i][0] === "w") wNew++; else bNew++;
      }
    }
    if (wNew > 0 && bNew === 0) return "b";
    if (bNew > 0 && wNew === 0) return "w";
  }
  return res.flipped ? "b" : "w";
}
function scheduleAutoPoll(delay) {
  bgTimer.clear(autoRecap.timer);
  autoRecap.timer = null;
  if (!autoRecap.on || !capture) return;
  autoRecap.timer = bgTimer.set(autoPollTick, delay);
}
function setAutoRecap(on) {
  autoRecap.on = !!on && !!capture && !!SET.autoRecap;
  autoRecap.gen++;
  bgTimer.clear(autoRecap.timer);
  autoRecap.timer = null;
  if (autoRecap.on) {
    autoRecap.retries = 0;
    autoRecap.lastChange = performance.now();
    scheduleAutoPoll(120);
  }
}
async function autoPollTick() {
  const gen = autoRecap.gen;
  if (!autoRecap.on || !capture) return;
  if (autoRecap.busy || anyModal() || S.play || S.practice) {
    scheduleAutoPoll(400);
    return;
  }
  autoRecap.busy = true;
  let status = "unchanged";
  const wantRetry = autoRecap.retries > 0;
  try {
    const res = await captureNow({ auto: true, gen, retry: wantRetry });
    status = res ? res.status : "unchanged";
  } catch {
    status = "error";
  } finally {
    autoRecap.busy = false;
  }
  if (gen !== autoRecap.gen || !autoRecap.on) return;
  if (status === "closed") {
    setAutoRecap(false);
    capture = null;
    updateAppBadge();
    syncOverlay();
    toast("App window closed – auto-recapture stopped", "", 3500);
    return;
  }
  if (status === "minimized") { autoRecap.retries = 0; scheduleAutoPoll(1500); return; }
  if (status === "moving") { autoRecap.lastChange = performance.now(); scheduleAutoPoll(35); return; } // piece mid-animation: re-check as soon as it lands
  if (status === "updated") { autoRecap.retries = 0; autoRecap.cropFails = 0; autoRecap.lastChange = performance.now(); scheduleAutoPoll(60); return; }
  if (status === "skipped" && autoRecap.lastWasCrop) autoRecap.cropFails = (autoRecap.cropFails || 0) + 1;
  if (status === "skipped") {
    if (autoRecap.retries < 3) { autoRecap.retries++; scheduleAutoPoll(80); return; }
    autoRecap.retries = 0; scheduleAutoPoll(250); return;
  }
  autoRecap.retries = 0;
  // polls are cheap now (board-only grab + 64x64 diff on the server), so stay snappy while a game is live
  const quiet = performance.now() - autoRecap.lastChange;
  scheduleAutoPoll(quiet > 30000 ? 180 : quiet > 8000 ? 90 : 50);
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && autoRecap.on && !autoRecap.busy) scheduleAutoPoll(100);
});

async function openAppPicker() {
  openModal("appModal");
  const grid = $("winGrid");
  grid.innerHTML = `<div class="muted">Looking for windows…</div>`;
  let wins;
  try { ({ windows: wins } = await fetch("/api/windows").then(r => r.json())); } catch (e) { grid.innerHTML = "Couldn't list windows"; return; }
  if (!wins.length) { grid.innerHTML = `<div class="muted">No windows found.</div>`; return; }
  grid.innerHTML = wins.map(w => `<div class="win" data-h="${w.hwnd}" data-e="${w.exe}" title="${w.title.replace(/"/g, "&quot;")}">
      <div class="th" data-h="${w.hwnd}">${w.minimized ? "minimized" : ""}</div>
      <div class="t">${w.title.replace(/</g, "&lt;")}</div><div class="e">${w.exe}</div></div>`).join("");
  // thumbnails, a few at a time
  const ths = [...grid.querySelectorAll(".th")].filter((t, i) => !wins[i].minimized);
  for (const t of ths) {
    if ($("appModal").classList.contains("hidden")) break;
    const url = `/api/windowshot?hwnd=${t.dataset.h}&thumb=1&t=${Date.now()}`;
    await new Promise(r => { const im = new Image(); im.onload = () => { t.style.backgroundImage = `url(${url})`; r(); }; im.onerror = r; im.src = url; });
  }
}
$("btnApp").onclick = openAppPicker;
$("winRefresh").onclick = openAppPicker;
$("winGrid").onclick = async e => {
  const w = e.target.closest(".win"); if (!w) return;
  setAutoRecap(false);
  capture = { hwnd: +w.dataset.h, title: w.title, exe: (w.dataset.e || "").toLowerCase(),
    watchId: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, box: null };
  autoRecap.lastFen = null; autoRecap.lastBoard = null; autoRecap.lastRedetect = 0; autoRecap.cropFails = 0;
  autoMoveState.lastFen = null;
  closeModals();
  updateAppBadge();
  $("btnRecap").classList.remove("hidden"); $("btnRecapFix").classList.remove("hidden");
  $("btnRecap").title = `Grab the board again from “${capture.title}” (Ctrl+R)`;
  await captureNow();
  if (capture && SET.autoRecap) setAutoRecap(true);
  syncOverlay();
};
$("btnRecap").onclick = async () => {
  await captureNow();
  if (capture && SET.autoRecap && !autoRecap.on) setAutoRecap(true);
};

async function captureNow(opts = {}) {
  const isAuto = !!opts.auto;
  if (!capture) return isAuto ? { status: "closed" } : openAppPicker();
  const btn = $("btnRecap");
  if (!isAuto) btn.disabled = true;
  let objUrl = null;
  try {
    const boxParam = captureBoxParam();
    // board-only grab is fastest, but if it keeps failing the board probably moved (scroll / layout change):
    // fall back to the whole window so the board gets found again
    const canCrop = isAuto && !!boxParam && !!capture.box && (autoRecap.cropFails || 0) < 3;
    const cropQs = canCrop ? `&crop=1&winsize=${capture.box.W},${capture.box.H}` : "";
    const qs = `hwnd=${capture.hwnd}&watch=${encodeURIComponent(capture.watchId)}${boxParam ? `&box=${encodeURIComponent(boxParam)}` : ""}${cropQs}${opts.retry ? "&retry=1" : ""}${isAuto ? "" : "&force=1"}&t=${Date.now()}`;
    const r = await fetch(`/api/windowshot?${qs}`);
    if (isAuto && opts.gen !== autoRecap.gen) return { status: "skipped" };
    if (r.status === 204) return { status: r.headers.get("X-Moving") === "1" ? "moving" : "unchanged" };
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const msg = j.error || "Capture failed";
      if (isAuto) return { status: /closed/i.test(msg) ? "closed" : /minimized/i.test(msg) ? "minimized" : "error" };
      throw new Error(msg);
    }
    const cropped = r.headers.get("X-Cropped") === "1";
    autoRecap.lastWasCrop = cropped;
    if (!cropped) autoRecap.cropFails = 0;
    const blob = await r.blob();
    if (isAuto && opts.gen !== autoRecap.gen) return { status: "skipped" };
    objUrl = URL.createObjectURL(blob);
    const img = new Image(); img.src = objUrl; await img.decode();
    const flip = SET.me === "w" ? false : SET.me === "b" ? true : undefined;
    const isClean = x => x.cells.filter(c => c.occupied && c.label[1] === "K").length === 2 && !x.cells.some(c => c.occupied && c.unsure);
    let res;
    if (cropped) {
      res = await Vision.read(img, { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight }, { flip });
      res.confident = true;
    } else {
      // 1) saved box for this app or cached box for this window size, 2) automatic search
      const saved = savedBox(capture.exe, img);
      const cached = capture.box && Math.abs(capture.box.W - img.naturalWidth) <= 4 && Math.abs(capture.box.H - img.naturalHeight) <= 4 ? capture.box.box : null;
      const knownBox = saved || cached;
      res = knownBox ? await Vision.read(img, knownBox, { flip }) : null;
      if (res) res.confident = true;
      if (!res || !isClean(res)) {
        const allowDetect = !isAuto || !knownBox || performance.now() - autoRecap.lastRedetect > 3000;
        if (allowDetect) {
          autoRecap.lastRedetect = performance.now();
          const auto = await Vision.read(img, null, { flip });
          if (!res || (auto.confident && isClean(auto))) res = auto;
        }
      }
    }
    if (isAuto && opts.gen !== autoRecap.gen) return { status: "skipped" };
    if (!res) return { status: "skipped" };
    if (!cropped) lastGrab = { blob, box: res.box, key: capture.exe };
    const board = Array(64).fill(null), unsure = Array(64).fill(false);
    res.cells.forEach((c, i) => {
      const idx = res.flipped ? 63 - i : i;
      if (c.occupied) { board[idx] = c.label; unsure[idx] = !!c.unsure; }
    });
    const bottom = res.flipped ? "b" : "w";
    let fen = null, finalBoard = board, turn = null;
    // same pieces as last time (e.g. only a hover highlight changed): no need to ask the server
    if (isAuto && autoRecap.lastFen && autoRecap.lastBoard && board.every((p, i) => p === autoRecap.lastBoard[i])) {
      if (!cropped) capture.box = { W: img.naturalWidth, H: img.naturalHeight, box: res.box };
      return { status: "unchanged" };
    }
    if (isAuto && autoRecap.lastFen) {
      const mm = await api("/api/matchmove", { prevFen: autoRecap.lastFen, board, unsure }).catch(() => null);
      if (isAuto && opts.gen !== autoRecap.gen) return { status: "skipped" };
      if (mm && mm.unchanged) return { status: "unchanged" };
      if (mm && mm.match) {
        fen = mm.match.fen;
        finalBoard = parseFen(fen);
        turn = fenTurn(fen);
      }
    }
    if (!fen) {
      const clean = res.confident && isClean(res);
      let softClean = false;
      if (!clean && isAuto && res.confident && autoRecap.lastBoard) {
        const wK = board.filter(p => p === "wK").length, bK = board.filter(p => p === "bK").length;
        const badPawn = board.some((p, i) => p && p[1] === "P" && (i < 8 || i >= 56));
        const unIdx = unsure.reduce((a, u, i) => (u ? (a.push(i), a) : a), []);
        softClean = wK === 1 && bK === 1 && !badPawn && unIdx.length <= 2 && unIdx.every(i => board[i] === autoRecap.lastBoard[i]);
      }
      if (!clean && !softClean) {
        if (isAuto) return { status: "skipped" };
        toast("Not 100% sure about that board – please check it (fix the green box once and I'll remember it)", "", 4500);
        await handleImage(blob, { captureKey: capture.exe, box: res.box });
        return { status: "skipped" };
      }
      turn = inferTurn(res, board, isAuto ? autoRecap.lastBoard : null);
      fen = fenFromBoard(board, turn);
    }
    if (!cropped) capture.box = { W: img.naturalWidth, H: img.naturalHeight, box: res.box };
    if (isAuto && fen === autoRecap.lastFen) return { status: "unchanged" };
    S.flipped = res.flipped;
    if (await loadText(fen, true)) {
      autoRecap.lastFen = fen;
      autoRecap.lastBoard = finalBoard;
      S.flipped = res.flipped; renderBoard(); drawArrows();
      if (SET.me === "auto") $("meSel").title = `You: ${bottom === "w" ? "White" : "Black"} (bottom side)`;
      if (!isAuto) toast(`Grabbed ✓ – ${turn === "w" ? "White" : "Black"} to move${res.turn ? "" : " (guess – press T to switch)"}`, "ok", 3500);
      return { status: "updated" };
    }
    return { status: "skipped" };
  } catch (e) {
    if (!isAuto) toast(e.message, "err", 4000);
    return { status: "error" };
  } finally {
    if (objUrl) URL.revokeObjectURL(objUrl);
    if (!isAuto) btn.disabled = false;
  }
}

// boxes you fixed by hand, remembered per app (as fractions of the window picture)
let lastGrab = null;
const BOXES = "chesslens_boxes";
function savedBox(key, img) {
  if (!key) return null;
  let all = {}; try { all = JSON.parse(localStorage.getItem(BOXES) || "{}"); } catch { }
  const b = all[key];
  if (!b || Math.abs(b.W - img.naturalWidth) > 4 || Math.abs(b.H - img.naturalHeight) > 4) return null;
  return { x: b.fx * img.naturalWidth, y: b.fy * img.naturalHeight, w: b.fw * img.naturalWidth, h: b.fh * img.naturalHeight };
}
function rememberBox(key, img, box) {
  let all = {}; try { all = JSON.parse(localStorage.getItem(BOXES) || "{}"); } catch { }
  const W = img.naturalWidth, H = img.naturalHeight;
  all[key] = { W, H, fx: box.x / W, fy: box.y / H, fw: box.w / W, fh: box.h / H };
  localStorage.setItem(BOXES, JSON.stringify(all));
}
$("btnRecapFix").onclick = () => {
  if (!lastGrab) { toast("Grab a board first", "err"); return; }
  handleImage(lastGrab.blob, { captureKey: lastGrab.key, box: lastGrab.box });
};

function fenFromBoard(board, turn) {
  const rows = [];
  for (let r = 0; r < 8; r++) {
    let row = "", e = 0;
    for (let c = 0; c < 8; c++) {
      const p = board[r * 8 + c];
      if (!p) { e++; continue; }
      if (e) { row += e; e = 0; }
      row += p[0] === "w" ? p[1] : p[1].toLowerCase();
    }
    rows.push(row + (e || ""));
  }
  let cs = "";
  if (board[60] === "wK" && board[63] === "wR") cs += "K";
  if (board[60] === "wK" && board[56] === "wR") cs += "Q";
  if (board[4] === "bK" && board[7] === "bR") cs += "k";
  if (board[4] === "bK" && board[0] === "bR") cs += "q";
  return `${rows.join("/")} ${turn} ${cs || "-"} - 0 1`;
}

// switch side to move (for set-up / captured positions)
async function toggleTurn() {
  if (S.moves.length) return;
  const p = S.startFen.split(" ");
  p[1] = p[1] === "w" ? "b" : "w"; p[3] = "-";
  const flipped = S.flipped;
  if (await loadText(p.join(" "), true)) { S.flipped = flipped; renderBoard(); drawArrows(); }
}
$("navTurn").onclick = toggleTurn;

// ------------------------------------------------------------------ nav + keys
$("navStart").onclick = () => goTo(0);
$("navPrev").onclick = () => goTo(S.ply - 1);
$("navNext").onclick = () => goTo(S.ply + 1);
$("navEnd").onclick = () => goTo(S.moves.length);
$("navFlip").onclick = flip;
function flip() { S.flipped = !S.flipped; renderBoard(); drawArrows(); if (S.lines[0]) setBar(winWhite(S.lines[0].score), $("evalLabel").textContent); }
$("btnBackToGame").onclick = () => {
  if (!S.original) return;
  S.moves = S.original.moves; const p = S.original.ply; S.original = null;
  if (S.review) S.reviewLen = S.review.moves.length;
  goTo(p);
};

document.addEventListener("keydown", e => {
  const typing = /TEXTAREA|INPUT|SELECT/.test(document.activeElement.tagName);
  if (e.key === "Escape") { closeModals(); return; }
  if (e.ctrlKey && e.key.toLowerCase() === "o") { e.preventDefault(); $("btnLoad").click(); return; }
  if ((e.ctrlKey && e.key.toLowerCase() === "r") || e.key === "F5") { e.preventDefault(); if (!anyModal()) captureNow(); return; }
  if (anyModal() || typing) return;
  if (e.key === "ArrowLeft") { e.preventDefault(); goTo(S.ply - 1); }
  else if (e.key === "ArrowRight") { e.preventDefault(); goTo(S.ply + 1); }
  else if (e.key === "Home") goTo(0);
  else if (e.key === "End") goTo(S.moves.length);
  else if (e.key.toLowerCase() === "f" && !e.ctrlKey) flip();
  else if (e.key.toLowerCase() === "t" && !e.ctrlKey) toggleTurn();
  else if (e.key.toLowerCase() === "o" && !e.ctrlKey) setOverlay(!SET.overlay, true);
  else if (e.key === " ") { e.preventDefault(); $("engineOn").checked = !$("engineOn").checked; $("engineOn").dispatchEvent(new Event("change")); }
});
$("board").addEventListener("wheel", e => { if (anyModal()) return; e.preventDefault(); goTo(S.ply + (e.deltaY > 0 ? 1 : -1)); }, { passive: false });

// ------------------------------------------------------------------ copy
$("btnCopy").onclick = async () => {
  const fen = curFen();
  let pgn = "";
  if (S.moves.length) {
    const hdr = Object.entries(S.headers).map(([k, v]) => `[${k} "${v}"]`).join("\n");
    const setup = S.startFen !== START ? `[SetUp "1"]\n[FEN "${S.startFen}"]\n` : "";
    let no = +S.startFen.split(" ")[5] || 1, t = fenTurn(S.startFen), out = [];
    S.moves.forEach((m, k) => { if (t === "w") out.push(no + "."); else if (k === 0) out.push(no + "..."); out.push(m.san); if (t === "b") no++; t = t === "w" ? "b" : "w"; });
    pgn = (hdr ? hdr + "\n" : "") + setup + (hdr || setup ? "\n" : "") + out.join(" ");
  }
  const txt = pgn ? `${pgn}\n\n${fen}` : fen;
  try { await navigator.clipboard.writeText(pgn ? pgn : fen); } catch { }
  toast(pgn ? "PGN copied ✓  (FEN: " + fen.split(" ")[0].slice(0, 18) + "…)" : "FEN copied ✓", "ok");
  console.log(txt);
};

// ------------------------------------------------------------------ review
const CLS = {
  brilliant: { sym: "!!", name: "Brilliant", color: "#26c2a3" },
  great: { sym: "!", name: "Great", color: "#5c8bb0" },
  best: { sym: "★", name: "Best", color: "#81b64c" },
  excellent: { sym: "👍", name: "Excellent", color: "#81b64c" },
  good: { sym: "✓", name: "Good", color: "#77915f" },
  book: { sym: "📖", name: "Book", color: "#a88865" },
  inacc: { sym: "?!", name: "Inaccuracy", color: "#f7c631" },
  mistake: { sym: "?", name: "Mistake", color: "#e58f2a" },
  miss: { sym: "✖", name: "Miss", color: "#ee6b55" },
  blunder: { sym: "??", name: "Blunder", color: "#ca3431" },
};
const CLS_ORDER = ["brilliant", "great", "best", "excellent", "good", "book", "inacc", "mistake", "miss", "blunder"];
const BAD = ["inacc", "mistake", "miss", "blunder"];

function myColor() { return SET.me === "w" || SET.me === "b" ? SET.me : (S.flipped ? "b" : "w"); }
const pov = (win, side) => (side === "w" ? win : 100 - win);
function moveLabel(ply) {
  const no = Math.floor((ply - 1 + (fenTurn(S.startFen) === "b" ? 1 : 0)) / 2) + (+S.startFen.split(" ")[5] || 1);
  const mover = ply === 0 ? "w" : fenTurn(ply === 1 ? S.startFen : S.moves[ply - 2].fen);
  return `${no}${mover === "w" ? "." : "…"} ${S.moves[ply - 1].san}`;
}
function pieceLoss(n) {
  return n >= 8 ? "your queen" : n >= 5 ? "a rook" : n >= 3 ? "a piece" : n >= 2 ? "the exchange" : "a pawn";
}
function accToRating(acc) {
  const pts = [[0, 100], [50, 400], [60, 800], [70, 1100], [80, 1500], [85, 1750], [90, 2000], [95, 2400], [98, 2700], [100, 3000]];
  for (let i = 1; i < pts.length; i++) if (acc <= pts[i][0]) {
    const [a0, r0] = pts[i - 1], [a1, r1] = pts[i];
    return Math.round((r0 + (acc - a0) / (a1 - a0) * (r1 - r0)) / 50) * 50;
  }
  return 3000;
}

let reviewAbort = null;
async function startReview() {
  if (!S.moves.length) return;
  if (reviewAbort) reviewAbort.abort();
  const ctrl = new AbortController(); reviewAbort = ctrl;
  stopPractice(true);
  const moves = S.moves.slice(), startFen = S.startFen, fens = [startFen, ...moves.map(m => m.fen)];
  const box = $("reviewBox");
  box.classList.remove("hidden");
  box.innerHTML = `<div class="rv-loading"><div class="rv-spin">♞</div><div><b>Stockfish is reviewing the game…</b>
    <div class="muted small" id="revTxt">0 / ${moves.length} moves · depth ${SET.revDepth}</div></div></div><div class="progress"><i id="revProg"></i></div>`;
  const recs = [];
  try {
    const r = await fetch("/api/review", { method: "POST", body: JSON.stringify({ fens, depth: SET.revDepth }), signal: ctrl.signal });
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, k); buf = buf.slice(k + 2);
        if (!chunk.startsWith("data: ")) continue;
        const d = JSON.parse(chunk.slice(6));
        if (d.done) continue;
        recs[d.i] = d;
        const p = $("revProg"); if (p) p.style.width = ((d.i + 1) / fens.length * 100) + "%";
        const t = $("revTxt"); if (t) t.textContent = `${Math.max(0, d.i)} / ${moves.length} moves · depth ${SET.revDepth}`;
      }
    }
  } catch (e) { if (e.name !== "AbortError") { toast("Review failed: " + e.message, "err"); box.classList.add("hidden"); } return; }
  if (recs.length < fens.length || recs.some(x => !x)) { box.classList.add("hidden"); return; }
  S.review = computeReview(recs, moves, fens);
  S.review.startFen = startFen;
  S.reviewLen = S.original ? Math.min(moves.length, S.original.ply) : moves.length;
  S.reviewOpen = true;
  renderReviewBox(); renderAll();
  sound("end");
}
$("btnReview").onclick = () => { stopPlay(true); startReview(); };

function computeReview(R, moves, fens) {
  const out = { moves: [], recs: R, acc: { w: [], b: [] }, opening: null };
  let prevLoss = 0;
  for (let j = 1; j < fens.length; j++) {
    const pre = R[j - 1], post = R[j], m = fenTurn(fens[j - 1]), opp = m === "w" ? "b" : "w";
    const before = pov(winWhite(pre.score, fenTurn(fens[j - 1])), m), after = pov(winWhite(post.score, fenTurn(fens[j])), m);
    const loss = Math.max(0, before - after);
    const isBest = pre.bestUci === moves[j - 1].uci;
    const second = pre.score2 ? pov(winWhite(pre.score2, m), m) : null;
    const gap = second === null ? 0 : before - second;
    const sgn = m === "w" ? 1 : -1;
    const matBefore = sgn * pre.mat, matLine = sgn * post.matPv, matNow = sgn * post.mat;
    const sacrifice = matLine - matBefore <= -2;
    const hangs = matNow - matLine; // material the opponent wins with their best line
    let cls;
    if (post.book) { cls = "book"; out.opening = post.book; }
    else if ((isBest || loss < 2) && sacrifice && after >= 45 && before < 97) cls = "brilliant";
    else if ((isBest || loss < 1) && second !== null && gap >= 15 && before < 97 && after > 30) cls = "great";
    else if (isBest) cls = "best";
    else if (prevLoss >= 10 && loss >= 8) cls = "miss";
    else if (loss < 2) cls = "excellent";
    else if (loss < 5) cls = "good";
    else if (loss < 10) cls = "inacc";
    else if (loss < 20) cls = "mistake";
    else cls = "blunder";
    // why?
    let why = "";
    const oppMate = post.score.mate !== undefined && (post.score.mate === 0 ? false : (post.score.mate > 0) === (m === "b"));
    const hadMate = pre.score.mate !== undefined && pre.score.mate !== 0 && (pre.score.mate > 0) === (m === "w");
    if (BAD.includes(cls)) {
      if (oppMate) why = `This allows mate in ${Math.abs(post.score.mate)}.`;
      else if (hadMate && !(post.score.mate !== undefined && (post.score.mate > 0) === (m === "w"))) why = `You had mate in ${Math.abs(pre.score.mate)}!`;
      else if (hangs >= 1 && post.pv.length) why = `This loses ${pieceLoss(hangs)} after ${post.pv[0]}.`;
      else if (cls === "miss") why = `${moves[j - 2].san} was an error – you missed the chance to punish it.`;
      else if (before >= 60 && after <= 55) why = "This throws away your advantage.";
      else if (before > 35 && after < 25) why = "This turns a playable game into a bad one.";
      else if (after < 12) why = "This leaves you lost.";
      else why = "Your position gets worse.";
    } else if (cls === "brilliant") why = "A great sacrifice – you give up material and still keep the advantage.";
    else if (cls === "great") why = "The only good move in this position!";
    else if (cls === "book") why = post.book;
    const acc = Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));
    out.acc[m].push(acc);
    out.moves.push({ cls, loss, before: pre.score, best: pre.best, bestUci: pre.bestUci, line: pre.pv || [], lineUci: pre.pvUci || [], after: post.score, mover: m, why, acc });
    prevLoss = cls === "book" ? 0 : loss;
  }
  const avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 100);
  out.accuracy = { w: avg(out.acc.w), b: avg(out.acc.b) };
  out.rating = { w: accToRating(out.accuracy.w), b: accToRating(out.accuracy.b) };
  return out;
}

function renderReviewBox() {
  const R = S.review, box = $("reviewBox");
  if (!R) { box.classList.add("hidden"); return; }
  const me = myColor(), h = S.headers;
  const nameOf = c => (c === "w" ? h.White : h.Black) || (c === "w" ? "White" : "Black");
  const count = (c, k) => R.moves.filter(m => m.mover === c && m.cls === k).length;
  const player = c => `<div class="rv-player${c === me ? " me" : ""}">
      <div class="rv-name">${c === "w" ? "♔" : "♚"} ${nameOf(c)}${c === me ? ' <span class="you">you</span>' : ""}</div>
      <div class="rv-acc">${R.accuracy[c].toFixed(1)}<small>%</small></div><div class="muted small">accuracy</div>
      <div class="rv-rating" title="Rough guess from accuracy – just for fun">≈ ${R.rating[c]} <span class="muted small">game rating</span></div></div>`;
  const rows = CLS_ORDER.filter(k => count("w", k) + count("b", k) > 0).map(k =>
    `<div class="rv-row"><span class="c">${count("w", k)}</span><span class="rv-cls"><i style="background:${CLS[k].color}">${CLS[k].sym}</i>${CLS[k].name}</span><span class="c">${count("b", k)}</span></div>`).join("");
  const n = R.recs.length - 1;
  const pts = R.recs.map((r, i) => `${i},${(100 - winWhite(r.score, null)).toFixed(1)}`).join(" ");
  const marks = R.moves.map((m, i) => ["blunder", "mistake", "miss", "brilliant", "great"].includes(m.cls)
    ? `<line x1="${i + 1}" x2="${i + 1}" y1="0" y2="100" stroke="${CLS[m.cls].color}" stroke-width="2" vector-effect="non-scaling-stroke"/>` : "").join("");
  const mine = R.moves.filter(m => m.mover === me && ["mistake", "blunder", "miss"].includes(m.cls)).length;
  box.innerHTML = `
    <div class="rv-head" id="rvToggle"><b>Game Review</b><span class="muted small">${R.opening ? "📖 " + R.opening : ""}</span><span class="grow"></span><span class="chev">${S.reviewOpen ? "▾" : "▸"}</span></div>
    <div class="rv-body${S.reviewOpen ? "" : " hidden"}">
      <div class="rv-players">${player("w")}${player("b")}</div>
      <div class="graph-wrap"><svg class="graph" id="graph" viewBox="0 0 ${Math.max(1, n)} 100" preserveAspectRatio="none">
        <polygon points="0,100 ${pts} ${n},100" fill="#ececec"/>${marks}
        <line x1="0" x2="${n}" y1="50" y2="50" stroke="#888" stroke-width="1" vector-effect="non-scaling-stroke" opacity=".6"/>
        <line id="graphCur" x1="0" x2="0" y1="0" y2="100" stroke="#81b64c" stroke-width="2" vector-effect="non-scaling-stroke"/>
      </svg><div class="graph-tip hidden" id="graphTip"></div></div>
      <div class="rv-table">${rows}</div>
      <div class="rv-actions">
        <button class="btn small primary" id="rvStep">▶ Step through</button>
        <button class="btn small" id="rvPractice" ${mine ? "" : "disabled"}>🎯 Practice my mistakes (${mine})</button>
      </div>
    </div>`;
  box.classList.remove("hidden");
  $("rvToggle").onclick = () => { S.reviewOpen = !S.reviewOpen; renderReviewBox(); };
  if (!S.reviewOpen) return;
  const g = $("graph"), tip = $("graphTip");
  const plyAt = e => { const r = g.getBoundingClientRect(); return Math.max(0, Math.min(n, Math.round((e.clientX - r.left) / r.width * n))); };
  g.onclick = e => goTo(plyAt(e));
  g.onmousemove = e => {
    const p = plyAt(e), r = g.getBoundingClientRect();
    const mv = p > 0 ? R.moves[p - 1] : null;
    tip.innerHTML = p === 0 ? "Start" : `${moveLabel(p)} <i style="color:${CLS[mv.cls].color}">${CLS[mv.cls].sym}</i> · ${fmtScore(R.recs[p].score)}`;
    tip.style.left = Math.min(r.width - 120, Math.max(0, e.clientX - r.left - 50)) + "px";
    tip.classList.remove("hidden");
  };
  g.onmouseleave = () => tip.classList.add("hidden");
  $("rvStep").onclick = () => goTo(1);
  $("rvPractice").onclick = startPractice;
  updateGraphCursor();
}
function updateGraphCursor() { const c = $("graphCur"); if (c) { c.setAttribute("x1", S.ply); c.setAttribute("x2", S.ply); } }

function renderCoach() {
  updateGraphCursor();
  const el = $("coach");
  if (S.practice) return renderPractice();
  if (!S.review || S.ply < 1 || S.ply > S.reviewLen) { el.classList.add("hidden"); return; }
  const r = S.review.moves[S.ply - 1], c = CLS[r.cls];
  const what = { brilliant: "is brilliant!!", great: "is a great move!", best: "is the best move", excellent: "is excellent", good: "is good",
    book: "is a book move", inacc: "is an inaccuracy", mistake: "is a mistake", miss: "is a miss", blunder: "is a blunder" }[r.cls];
  const showBest = !["best", "book", "brilliant", "great"].includes(r.cls) && r.best;
  el.innerHTML = `<div class="ic" style="background:${c.color}">${c.sym}</div>
    <div class="txt"><div><b>${moveLabel(S.ply)}</b> ${what}</div>
      ${r.why ? `<div class="why">${r.why}</div>` : ""}
      ${showBest ? `<div class="small">Best was <b>${r.best}</b> <span class="muted">${r.line.slice(1, 5).join(" ")}</span></div>` : ""}
      <div class="muted small">Eval ${fmtScore(r.before)} → ${fmtScore(r.after)}</div></div>
    <div class="coach-btns">${showBest ? `<button class="btn small" id="coachBest">Show best</button>` : ""}
      <button class="btn small ghost" id="coachNext" title="Next move (→)">Next ▶</button></div>`;
  el.classList.remove("hidden");
  const b = $("coachBest");
  if (b) b.onclick = async () => { const line = r.lineUci.slice(0, 3); await goTo(S.ply - 1); for (const u of line) await makeMove(u); };
  $("coachNext").onclick = () => goTo(S.ply + 1);
}

// ------------------------------------------------------------------ practice my mistakes
function startPractice() {
  const me = myColor();
  const list = [];
  S.review.moves.forEach((m, i) => { if (m.mover === me && ["mistake", "blunder", "miss"].includes(m.cls) && i < S.reviewLen) list.push(i + 1); });
  if (!list.length) { toast("No mistakes to practice 🎉", "ok"); return; }
  if (S.original) $("btnBackToGame").click();
  S.practice = { list, i: 0, state: "ask", solved: 0 };
  showPuzzle();
}
function stopPractice(silent) {
  if (!S.practice) return;
  S.practice = null; S.hint = null; S.answer = null;
  if (!silent) { if (S.original) $("btnBackToGame").click(); else renderAll(); scheduleAnalysis(); }
}
async function showPuzzle() {
  const P = S.practice; if (!P) return;
  if (S.original) { S.moves = S.original.moves; S.original = null; S.reviewLen = S.review.moves.length; }
  P.ply = P.list[P.i]; P.state = "ask"; S.hint = null; S.answer = null;
  const mover = S.review.moves[P.ply - 1].mover;
  S.flipped = mover === "b";
  await goTo(P.ply - 1);
  P.fen = curFen();
}
function renderPractice() {
  const P = S.practice, el = $("coach"), r = S.review.moves[P.ply - 1];
  const who = r.mover === "w" ? "White" : "Black";
  let body = "", btns = "";
  if (P.state === "ask" || P.state === "wrong") {
    body = `<div><b>🎯 Puzzle ${P.i + 1}/${P.list.length}:</b> find a better move for ${who}.</div>
      <div class="muted small">In the game you played <b>${S.moves[P.ply - 1].san}</b> (${CLS[r.cls].name.toLowerCase()}).</div>
      ${P.state === "wrong" ? `<div class="why bad">❌ ${P.last} isn't it${P.lastLoss ? ` (−${P.lastLoss.toFixed(0)}%)` : ""} – try again!</div>` : ""}`;
    btns = `<button class="btn small" id="pzHint">💡 Hint</button><button class="btn small" id="pzShow">Show</button><button class="btn small ghost" id="pzSkip">Skip ▶</button>`;
  } else if (P.state === "checking") {
    body = `<div><b>🎯 Puzzle ${P.i + 1}/${P.list.length}</b></div><div class="muted">Checking ${P.last}…</div>`;
  } else if (P.state === "right") {
    body = `<div><b>✅ ${P.last} – well done!</b></div><div class="muted small">${P.lastBest && P.lastBest !== P.last ? `Engine's top choice was ${P.lastBest}.` : "That's the engine's top move."}</div>`;
    btns = `<button class="btn small primary" id="pzNext">${P.i + 1 < P.list.length ? "Next puzzle ▶" : "Finish"}</button>`;
  }
  el.innerHTML = `<div class="ic" style="background:#5c8bb0">🎯</div><div class="txt">${body}</div><div class="coach-btns">${btns}<button class="btn small ghost" id="pzExit" title="Stop practicing">✕</button></div>`;
  el.classList.remove("hidden");
  const on = (id, f) => { const b = $(id); if (b) b.onclick = f; };
  on("pzHint", () => { S.hint = sqIdx(r.bestUci.slice(0, 2)); renderBoard(); toast("Hint: move the highlighted piece", "", 2000); });
  on("pzShow", () => { S.answer = r.bestUci; drawArrows(); });
  on("pzSkip", () => nextPuzzle());
  on("pzNext", () => nextPuzzle());
  on("pzExit", () => stopPractice());
}
function nextPuzzle() {
  const P = S.practice;
  if (P.i + 1 >= P.list.length) {
    toast(`Practice done – ${P.solved}/${P.list.length} solved 🎉`, "ok", 4000);
    stopPractice(); return;
  }
  P.i++; showPuzzle();
}
async function practiceMove(uci) {
  const P = S.practice;
  if (P.state === "checking" || P.state === "right") return;
  P.state = "checking"; P.last = uci; renderPractice();
  let g;
  try { g = await api("/api/grade", { fen: P.fen, uci, depth: Math.max(14, SET.revDepth) }); }
  catch (e) { toast(e.message, "err"); P.state = "ask"; renderPractice(); return; }
  if (!S.practice) return;
  const m = fenTurn(P.fen);
  const loss = pov(winWhite(g.best, m), m) - pov(winWhite(g.after, fenTurn(P.fen) === "w" ? "b" : "w"), m);
  P.last = g.san; P.lastBest = g.bestSan;
  if (uci === g.bestUci || loss <= 4) {
    P.state = "right"; P.solved++; sound("end");
    await makeMove(uci, { force: true });
  } else {
    P.state = "wrong"; P.lastLoss = Math.max(0, loss); sound("capture");
  }
  S.hint = null;
  renderBoard(); renderPractice();
}

// ------------------------------------------------------------------ play vs stockfish
$("btnPlay").onclick = () => {
  if (S.play) { stopPlay(); return; }
  $("pElo").value = SET.elo; $("pEloVal").textContent = SET.elo >= 3190 ? "Max" : SET.elo;
  segSet("pColor", S.pos ? S.pos.turn : "w");
  openModal("playModal");
};
$("pElo").oninput = () => { SET.elo = +$("pElo").value; $("pEloVal").textContent = SET.elo >= 3190 ? "Max" : SET.elo; saveSet(); syncSettingsUI(); };
$("pGo").onclick = () => {
  const color = segGet("pColor");
  closeModals();
  S.play = { color, elo: SET.elo };
  if (S.ply < S.moves.length) { if (!S.original) S.original = { moves: S.moves.slice(), ply: S.ply }; S.moves = S.moves.slice(0, S.ply); S.reviewLen = Math.min(S.reviewLen, S.ply); }
  S.flipped = color === "b";
  $("btnPlay").textContent = "■ Stop playing";
  toast(`You play ${color === "w" ? "White" : "Black"}. Good luck! 🍀`, "ok");
  renderAll(); scheduleAnalysis(); maybeEngineMove();
};
function stopPlay(silent) {
  if (!S.play) return;
  S.play = null; $("btnPlay").textContent = "⚔ Play vs SF";
  if (!silent) { renderAll(); scheduleAnalysis(); }
}
async function maybeEngineMove() {
  if (!S.play || !S.pos || S.pos.status || S.pos.turn === S.play.color || S.ply !== S.moves.length || S.engineThinking) return;
  const fen = curFen();
  S.engineThinking = true;
  $("gameTitle").textContent = "Stockfish is thinking… 🤔";
  try {
    const t0 = performance.now();
    const res = await api("/api/play", { fen, elo: S.play.elo, movetime: S.play.elo >= 3190 ? 1.5 : 0.5 });
    const wait = 350 - (performance.now() - t0);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    S.engineThinking = false;
    if (S.play && curFen() === fen) await makeMove(res.uci);
  } catch (e) { S.engineThinking = false; toast(e.message, "err"); }
  renderTitle();
}

// ------------------------------------------------------------------ settings UI
function segSet(id, v) { $(id).querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.v === v)); }
function segGet(id) { return $(id).querySelector("button.on").dataset.v; }
document.querySelectorAll(".seg").forEach(seg => seg.addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  segSet(seg.id, b.dataset.v); seg.dispatchEvent(new CustomEvent("segchange", { detail: b.dataset.v }));
}));

function syncSettingsUI() {
  $("sDepth").value = SET.depth; $("sDepthVal").textContent = SET.depth;
  $("sInfinite").checked = SET.infinite; $("sDepth").disabled = SET.infinite;
  $("sLines").value = SET.lines; $("sLinesVal").textContent = SET.lines;
  $("sThreads").value = SET.threads; $("sThreadsVal").textContent = SET.threads;
  $("sHash").value = SET.hash;
  $("sAuto").checked = SET.auto; $("sBook").checked = SET.useBook; $("sArrows").checked = SET.arrows; $("sOverlayShare").checked = SET.overlayShare; $("sBar").checked = SET.bar;
  $("sOvBar").checked = SET.ovBar;
  $("sOvBarAnchor").value = SET.ovBarAnchor;
  $("sOvBarX").value = SET.ovBarX; $("sOvBarXVal").textContent = SET.ovBarX + "px";
  $("sOvBarY").value = SET.ovBarY; $("sOvBarYVal").textContent = SET.ovBarY + "%";
  $("sOvBarH").value = SET.ovBarH; $("sOvBarHVal").textContent = SET.ovBarH + "%";
  $("sOvBarW").value = SET.ovBarW; $("sOvBarWVal").textContent = SET.ovBarW + "px";
  $("sTheme").value = SET.theme; $("sSound").checked = SET.sound;
  $("sRevDepth").value = SET.revDepth; $("sRevDepthVal").textContent = SET.revDepth;
  $("sElo").value = SET.elo; $("sEloVal").textContent = SET.elo >= 3190 ? "Max" : SET.elo;
  $("sHideEval").checked = SET.hideEval;
  $("sAutoRecap").checked = SET.autoRecap;
  updateAutoMoveUI();
  $("sLearned").textContent = Vision.learnedCount();
  document.body.dataset.theme = SET.theme;
}
let cfgTimer;
function bindSet(id, key, { num = true, live, after } = {}) {
  const el = $(id);
  el.addEventListener(live ? "input" : "change", () => {
    SET[key] = el.type === "checkbox" ? el.checked : num ? +el.value : el.value;
    saveSet(); syncSettingsUI(); after && after();
  });
  if (live) el.addEventListener("change", () => after && after());
}
const reAnalyze = () => { clearTimeout(cfgTimer); cfgTimer = setTimeout(scheduleAnalysis, 250); };
const pushCfg = () => { clearTimeout(cfgTimer); cfgTimer = setTimeout(async () => { try { await api("/api/config", { threads: SET.threads, hash: SET.hash }); } catch (e) { toast(e.message, "err"); } scheduleAnalysis(); }, 300); };
bindSet("sDepth", "depth", { live: true, after: reAnalyze });
bindSet("sInfinite", "infinite", { after: reAnalyze });
bindSet("sLines", "lines", { live: true, after: reAnalyze });
bindSet("sThreads", "threads", { live: true, after: pushCfg });
bindSet("sHash", "hash", { after: pushCfg });
bindSet("sAuto", "auto", { after: scheduleAnalysis });
bindSet("sBook", "useBook", { after: scheduleAnalysis });
bindSet("sArrows", "arrows", { after: drawArrows });
bindSet("sOverlayShare", "overlayShare", { after: syncOverlay });
bindSet("sOvBar", "ovBar", { after: syncOverlay });
bindSet("sOvBarAnchor", "ovBarAnchor", { num: false, after: syncOverlay });
bindSet("sOvBarX", "ovBarX", { live: true, after: syncOverlay });
bindSet("sOvBarY", "ovBarY", { live: true, after: syncOverlay });
bindSet("sOvBarH", "ovBarH", { live: true, after: syncOverlay });
bindSet("sOvBarW", "ovBarW", { live: true, after: syncOverlay });
bindSet("sBar", "bar", { after: renderBoard });
bindSet("sTheme", "theme", { num: false });
bindSet("sSound", "sound", { after: () => sound("move") });
bindSet("sRevDepth", "revDepth", { live: true });
bindSet("sElo", "elo", { live: true });
bindSet("sHideEval", "hideEval", { after: scheduleAnalysis });
bindSet("sAutoRecap", "autoRecap", { after: () => setAutoRecap(SET.autoRecap) });
$("sForget").onclick = () => { Vision.forget(); syncSettingsUI(); toast("Forgot learned pieces", "ok"); };
$("btnSettings").onclick = () => { syncSettingsUI(); openModal("settings"); };

// ------------------------------------------------------------------ editor / screenshot reader
const ED = { board: Array(64).fill(null), tool: "wP", view: "w", img: null, read: null, unsure: new Set() };

(function buildPalette() {
  const pal = $("palette");
  const pcs = ["wK", "wQ", "wR", "wB", "wN", "wP", "", "bK", "bQ", "bR", "bB", "bN", "bP"];
  pcs.forEach(p => {
    const d = document.createElement("div");
    if (!p) { d.className = "pc erase"; d.textContent = "🧽"; d.title = "Eraser"; d.dataset.p = ""; }
    else { d.className = "pc"; d.dataset.p = p; d.innerHTML = `<img src="${pieceImg(p)}">`; }
    pal.appendChild(d);
  });
  pal.onclick = e => { const d = e.target.closest(".pc"); if (!d) return; ED.tool = d.dataset.p; markPalette(); };
})();
function markPalette() { $("palette").querySelectorAll(".pc").forEach(d => d.classList.toggle("on", d.dataset.p === ED.tool)); }

function renderEd() {
  const el = $("edBoard"), frag = document.createDocumentFragment();
  const fl = ED.view === "b";
  for (let d = 0; d < 64; d++) {
    const i = fl ? 63 - d : d, r = (i / 8) | 0, c = i % 8;
    const s = document.createElement("div");
    s.className = "sq" + ((r + c) % 2 ? " d" : "") + (ED.unsure.has(i) ? " unsure" : "");
    s.dataset.i = i;
    if (d % 8 === 0) s.insertAdjacentHTML("beforeend", `<span class="coord r">${8 - r}</span>`);
    if (d >= 56) s.insertAdjacentHTML("beforeend", `<span class="coord f">${FILES[c]}</span>`);
    if (ED.board[i]) s.insertAdjacentHTML("beforeend", `<img src="${pieceImg(ED.board[i])}">`);
    frag.appendChild(s);
  }
  el.replaceChildren(frag);
}
$("edBoard").addEventListener("pointerdown", e => {
  const s = e.target.closest(".sq"); if (!s) return;
  const i = +s.dataset.i;
  ED.unsure.delete(i);
  if (e.button === 2) ED.board[i] = null;
  else if (e.button === 0) ED.board[i] = ED.board[i] === ED.tool ? null : (ED.tool || null);
  renderEd(); edChanged();
});
$("edBoard").addEventListener("contextmenu", e => e.preventDefault());

function autoCastle() {
  const b = ED.board;
  $("cK").checked = b[60] === "wK" && b[63] === "wR";
  $("cQ").checked = b[60] === "wK" && b[56] === "wR";
  $("ck").checked = b[4] === "bK" && b[7] === "bR";
  $("cq").checked = b[4] === "bK" && b[0] === "bR";
}
function buildFen() {
  let rows = [];
  for (let r = 0; r < 8; r++) {
    let row = "", e = 0;
    for (let c = 0; c < 8; c++) {
      const p = ED.board[r * 8 + c];
      if (!p) { e++; continue; }
      if (e) { row += e; e = 0; }
      row += p[0] === "w" ? p[1] : p[1].toLowerCase();
    }
    rows.push(row + (e || ""));
  }
  const cs = ["K", "Q", "k", "q"].filter(k => $("c" + k).checked).join("") || "-";
  return `${rows.join("/")} ${segGet("edTurn")} ${cs} - 0 1`;
}
let edTimer;
function edChanged(recastle = true) {
  if (recastle) autoCastle();
  clearTimeout(edTimer);
  edTimer = setTimeout(async () => {
    try {
      const v = await api("/api/validate", { fen: buildFen() });
      $("edProblem").classList.toggle("hidden", v.ok);
      $("edProblem").textContent = v.problem ? "⚠ " + v.problem : "";
      $("edGo").disabled = !v.ok;
    } catch (e) { $("edProblem").classList.remove("hidden"); $("edProblem").textContent = "⚠ " + e.message; $("edGo").disabled = true; }
  }, 150);
}
["cK", "cQ", "ck", "cq"].forEach(id => $(id).onchange = () => edChanged(false));
$("edTurn").addEventListener("segchange", () => { $("turnHint").textContent = ""; edChanged(false); });
$("edView").addEventListener("segchange", e => {
  const v = e.detail;
  if (v === ED.view) return;
  if (ED.img) { // picture stays the same; we re-interpret which side is at the bottom
    ED.board.reverse();
    ED.unsure = new Set([...ED.unsure].map(i => 63 - i));
  }
  if (ED.img) ED.flipOverride = v === "b";
  ED.view = v; renderEd(); edChanged();
});
$("edClear").onclick = () => { ED.board.fill(null); ED.unsure.clear(); renderEd(); edChanged(); };
$("edStart").onclick = () => { ED.board = parseFen(START); ED.unsure.clear(); segSet("edTurn", "w"); renderEd(); edChanged(); };
$("edCurrent").onclick = () => { ED.board = parseFen(curFen()); ED.unsure.clear(); segSet("edTurn", fenTurn(curFen())); renderEd(); edChanged(); };

function openEditor(mode) {
  openModal("editModal");
  $("editTitle").textContent = mode === "shot" ? "Read a screenshot" : "Set up a position";
  ED.tool = ED.tool || "wP"; markPalette();
  if (!ED.img || mode === "setup") {
    if (mode === "setup") clearShot();
    ED.board = parseFen(curFen()); ED.unsure.clear();
    ED.view = S.flipped ? "b" : "w"; segSet("edView", ED.view);
    segSet("edTurn", fenTurn(curFen())); $("turnHint").textContent = "";
    renderEd(); edChanged();
  }
  updateLearnInfo();
}
function clearShot() {
  ED.img = null; ED.read = null; ED.flipOverride = undefined; ED.captureKey = null;
  $("shotView").classList.add("hidden"); $("drop").classList.remove("hidden");
}
function updateLearnInfo() {
  const n = Vision.learnedCount();
  $("learnInfo").textContent = n ? `🧠 Knows ${n} piece samples from your screenshots.` : "🧠 Fix any mistakes before analyzing – the reader learns your piece style.";
}
$("btnShot").onclick = () => openEditor("shot");
$("btnSetup").onclick = () => openEditor("setup");
$("shotNew").onclick = () => { clearShot(); };
$("shotFile").onchange = e => { const f = e.target.files[0]; if (f) handleImage(f); e.target.value = ""; };

async function handleImage(blob, opts = {}) {
  if ($("editModal").classList.contains("hidden")) openEditor("shot");
  ED.captureKey = opts.captureKey || null;
  ED.flipOverride = SET.me === "w" ? false : SET.me === "b" ? true : undefined;
  $("editTitle").textContent = "Read a screenshot";
  const img = $("shotImg");
  if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(blob);
  await img.decode().catch(() => { });
  if (!img.naturalWidth) { toast("Couldn't open that image", "err"); return; }
  ED.img = img;
  $("drop").classList.add("hidden"); $("shotView").classList.remove("hidden");
  $("shotHintApp").textContent = ED.captureKey ? `Fixing it here is remembered for ${ED.captureKey}.` : "";
  await readShot(opts.box, true);
}
async function readShot(box, initial = !box) {
  const res = await Vision.read(ED.img, box, { flip: ED.flipOverride });
  ED.read = res;
  placeCrop(res.box);
  ED.view = res.flipped ? "b" : "w"; segSet("edView", ED.view);
  ED.board = Array(64).fill(null); ED.unsure = new Set();
  res.cells.forEach((cell, i) => {
    const std = res.flipped ? 63 - i : i;
    if (cell.occupied) { ED.board[std] = cell.label; if (cell.unsure) ED.unsure.add(std); }
  });
  if (initial) {
    segSet("edTurn", res.turn || "w");
    $("turnHint").textContent = res.turn ? `Guessed ${res.reason}.` : "Couldn't tell who's to move – please check.";
  }
  renderEd(); edChanged();
  if (initial && !res.confident) toast("Couldn't find the board edges exactly – drag the green box over the squares", "err", 5000);
  else if (initial) toast(ED.unsure.size ? `Read it! Check the ${ED.unsure.size} square(s) marked “?”` : "Read it! Double-check and hit Analyze", "ok");
}

// crop box (in natural image pixels, shown as %)
function placeCrop(b) {
  ED.box = { ...b };
  const W = ED.img.naturalWidth, H = ED.img.naturalHeight, c = $("crop").style;
  c.left = b.x / W * 100 + "%"; c.top = b.y / H * 100 + "%"; c.width = b.w / W * 100 + "%"; c.height = b.h / H * 100 + "%";
}
let cropDrag = null;
$("crop").addEventListener("pointerdown", e => {
  e.preventDefault();
  const rect = $("shotImg").getBoundingClientRect();
  cropDrag = { mode: e.target.id === "cropHandle" ? "size" : "move", x: e.clientX, y: e.clientY, box: { ...ED.box }, k: ED.img.naturalWidth / rect.width };
  $("crop").setPointerCapture(e.pointerId);
});
// drag anywhere on the picture (outside the box) to draw a new square box
$("shotWrap").addEventListener("pointerdown", e => {
  if (e.target.closest("#crop") || !ED.img) return;
  e.preventDefault();
  const rect = $("shotImg").getBoundingClientRect(), k = ED.img.naturalWidth / rect.width;
  const x = (e.clientX - rect.left) * k, y = (e.clientY - rect.top) * k;
  cropDrag = { mode: "draw", x: e.clientX, y: e.clientY, box: { x, y, w: 0, h: 0 }, k };
  $("crop").setPointerCapture(e.pointerId);
});
$("crop").addEventListener("pointermove", e => {
  if (cropDrag && cropDrag.mode === "draw") {
    const d = Math.max(Math.abs(e.clientX - cropDrag.x), Math.abs(e.clientY - cropDrag.y)) * cropDrag.k;
    const b = cropDrag.box;
    placeCrop({ x: e.clientX < cropDrag.x ? b.x - d : b.x, y: e.clientY < cropDrag.y ? b.y - d : b.y, w: Math.max(8, d), h: Math.max(8, d) });
    return;
  }
}, true);
$("crop").addEventListener("pointermove", e => {
  if (!cropDrag || cropDrag.mode === "draw") return;
  const dx = (e.clientX - cropDrag.x) * cropDrag.k, dy = (e.clientY - cropDrag.y) * cropDrag.k, b = { ...cropDrag.box };
  if (cropDrag.mode === "move") { b.x += dx; b.y += dy; }
  else { const d = (dx + dy) / 2; b.w = Math.max(40, b.w + d); b.h = Math.max(40, b.h + d); }
  placeCrop(b);
});
$("crop").addEventListener("pointerup", () => {
  if (!cropDrag) return;
  const tiny = cropDrag.mode === "draw" && ED.box.w < 40;
  cropDrag = null;
  if (tiny) return;
  readShot(ED.box, false);
  if (ED.captureKey) {
    rememberBox(ED.captureKey, ED.img, ED.box);
    if (lastGrab && lastGrab.key === ED.captureKey) lastGrab.box = { ...ED.box };
    if (capture && capture.exe === ED.captureKey) capture.box = { W: ED.img.naturalWidth, H: ED.img.naturalHeight, box: { ...ED.box } };
    toast(`📌 Box remembered for ${ED.captureKey} – Recapture will use it`, "ok", 2500);
  }
});

$("edGo").onclick = async () => {
  const fen = buildFen();
  if (ED.read) {
    const labels = [];
    for (let i = 0; i < 64; i++) labels.push(ED.board[ED.view === "b" ? 63 - i : i]);
    Vision.learn(ED.read.cells, labels);
  }
  const view = ED.view;
  if (ED.captureKey && capture && capture.exe === ED.captureKey && ED.img && ED.box) {
    capture.box = { W: ED.img.naturalWidth, H: ED.img.naturalHeight, box: { ...ED.box } };
  }
  S.flipped = view === "b";
  autoMoveState.lastFen = null;
  closeModals();
  if (await loadText(fen, true)) {
    autoRecap.lastFen = fen;
    autoRecap.lastBoard = ED.board.slice();
    S.flipped = view === "b"; renderBoard(); drawArrows();
    toast("Position loaded – Stockfish is on it ⚡", "ok");
  }
};

// ------------------------------------------------------------------ paste & drop anywhere
const looksLikeChess = t => /([pnbrqkPNBRQK1-8]{1,8}\/){7}/.test(t) || /\b1\.\s*[a-hNBRQKO]/.test(t) || /\[Event /.test(t) || /^\s*([a-h][1-8][a-h][1-8]\s*){2,}/.test(t);
document.addEventListener("paste", e => {
  const items = [...(e.clipboardData?.items || [])];
  const imgItem = items.find(it => it.type.startsWith("image/"));
  if (imgItem) { e.preventDefault(); handleImage(imgItem.getAsFile()); return; }
  if (/TEXTAREA|INPUT/.test(document.activeElement.tagName)) return;
  const text = e.clipboardData.getData("text");
  if (text && looksLikeChess(text)) { e.preventDefault(); loadFromText(text); }
  else if (text) { openModal("loadModal"); $("loadText").value = text; $("loadText").focus(); }
});
addEventListener("dragover", e => { e.preventDefault(); $("drop").classList.add("over"); });
addEventListener("dragleave", () => $("drop").classList.remove("over"));
addEventListener("drop", async e => {
  e.preventDefault(); $("drop").classList.remove("over");
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith("image/")) return handleImage(f);
  if (f) return loadFromText(await f.text());
  const t = e.dataTransfer.getData("text"); if (t) loadText(t);
});

// ------------------------------------------------------------------ boot
(async function boot() {
  resize();
  try {
    const info = await fetch("/api/info").then(r => r.json());
    $("engineName").textContent = "· " + info.engine;
    $("sThreads").max = info.cpus;
    $("sThreadsHint").textContent = `You have ${info.cpus}. More = faster (leave a couple free).`;
    if (!SET.threads) SET.threads = Math.max(1, Math.floor(info.cpus * 0.75));
    if (SET.threads !== info.options.Threads || SET.hash !== info.options.Hash) await api("/api/config", { threads: SET.threads, hash: SET.hash });
  } catch (e) { toast("Engine not reachable: " + e.message, "err", 6000); }
  syncSettingsUI();
  Vision.init().catch(() => { });
  await goTo(0);
})();
