"""Chess Lens - desktop chess analysis app powered by Stockfish.

Run:  pythonw server.py                 (opens the app window)
      python server.py --server-only    (just the local engine server, for debugging)
"""
import glob
import io
import json
import os
import re
import sys
import threading
import time
import subprocess
import traceback
import urllib.request
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

import chess
import chess.engine
import chess.pgn
from PIL import Image, ImageChops

import extras
import overlay

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "web")
PORT = int(os.environ.get("CHESS_LENS_PORT", "8765"))


def find_stockfish():
    for pat in ("engine/stockfish*.exe", "engine/stockfish*", "stockfish*.exe"):
        hits = sorted(glob.glob(os.path.join(ROOT, pat)))
        if hits:
            return hits[0]
    raise RuntimeError("Stockfish not found. Put stockfish.exe in the 'engine' folder.")


SF_PATH = None
DATA_DIR = os.path.join(os.environ.get("LOCALAPPDATA", ROOT), "ChessLens")
os.makedirs(DATA_DIR, exist_ok=True)


class Engine:
    """One Stockfish process; a new job stops the running one."""

    def __init__(self, name):
        self.name = name
        self.lock = threading.Lock()
        self.job_id = 0
        self.current = None  # running analysis handle
        self.options = {"Threads": max(1, (os.cpu_count() or 2) // 2), "Hash": 256}
        self.engine = None
        self._start()

    def _start(self):
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # no black console window
        self.engine = chess.engine.SimpleEngine.popen_uci(SF_PATH, creationflags=flags)
        self.engine_name = self.engine.id.get("name", "Stockfish")
        self._apply(self.options)
        try:
            self.engine.configure({"UCI_ShowWDL": True})
        except Exception:
            pass

    def _apply(self, opts):
        safe = {k: v for k, v in opts.items() if k in self.engine.options}
        if safe:
            self.engine.configure(safe)

    def configure(self, opts):
        self.stop()
        with self.lock:
            self.options.update(opts)
            self._apply(opts)

    def new_job(self):
        """Stop whatever runs and return a new job id."""
        self.job_id += 1
        self.stop()
        return self.job_id

    def stop(self):
        cur = self.current
        if cur is not None:
            try:
                cur.stop()
            except Exception:
                pass

    def ensure_alive(self):
        try:
            self.engine.ping()
        except Exception:
            try:
                self.engine.quit()
            except Exception:
                pass
            self._start()


ANALYST = None
WORKER = None
_SHUTTING_DOWN = False


# ---------------------------------------------------------------- helpers

def score_json(pov_score, turn):
    """Score from White's point of view."""
    s = pov_score.white()
    if s.is_mate():
        return {"mate": s.mate()}
    return {"cp": s.score()}


def wdl_json(info):
    wdl = info.get("wdl")
    if not wdl:
        return None
    w = wdl.white()
    return [w.wins, w.draws, w.losses]


def pv_san(board, pv, limit=14):
    b = board.copy()
    out = []
    for mv in pv[:limit]:
        if mv not in b.legal_moves:
            break
        out.append(b.san(mv))
        b.push(mv)
    return out


def position_json(board):
    legal = [m.uci() for m in board.legal_moves]
    status = None
    if board.is_checkmate():
        status = "checkmate"
    elif board.is_stalemate():
        status = "stalemate"
    elif board.is_insufficient_material():
        status = "insufficient"
    elif board.can_claim_threefold_repetition():
        status = "repetition"
    return {
        "fen": board.fen(),
        "turn": "w" if board.turn else "b",
        "legal": legal,
        "check": board.is_check(),
        "status": status,
    }


FEN_RE = re.compile(r"([pnbrqkPNBRQK1-8]{1,8}/){7}[pnbrqkPNBRQK1-8]{1,8}")


def board_from_fen(text):
    text = text.strip()
    m = FEN_RE.search(text)
    if not m:
        return None
    rest = text[m.end():].split()
    parts = [m.group(0)] + rest[:5]
    defaults = ["", "w", "-", "-", "0", "1"]
    while len(parts) < 6:
        parts.append(defaults[len(parts)])
    board = chess.Board(None)
    board.set_fen(" ".join(parts))
    return board


def validate(board):
    """Return a friendly problem string or None."""
    if board.is_valid():
        return None
    st = board.status()
    S = chess.Status
    msgs = []
    for color, name in ((chess.WHITE, "White"), (chess.BLACK, "Black")):
        kings = len(board.pieces(chess.KING, color))
        if kings == 0:
            msgs.append(f"{name} has no king")
        elif kings > 1:
            msgs.append(f"{name} has {kings} kings")
    if st & S.PAWNS_ON_BACKRANK:
        msgs.append("Pawn on the first/last rank")
    if st & S.OPPOSITE_CHECK:
        msgs.append("The side NOT to move is in check (wrong side to move?)")
    if st & S.IMPOSSIBLE_CHECK:
        msgs.append("Impossible check")
    if st & S.TOO_MUCH_MATERIAL:
        msgs.append("Too many pieces")
    hard = st & (S.MISSING_KING | S.TOO_MANY_KINGS | S.PAWNS_ON_BACKRANK | S.OPPOSITE_CHECK | S.EMPTY_BOARD)
    if not hard:
        return None  # odd castling / en passant / checks: fixed or tolerated
    return "; ".join(msgs) or "Illegal position"


def clean_board(board):
    board.castling_rights = board.clean_castling_rights()
    if board.ep_square and not board.has_legal_en_passant():
        board.ep_square = None
    return board


def load_text(text):
    text = (text or "").strip()
    if not text:
        raise ValueError("Nothing to load")

    # 1) FEN
    if FEN_RE.search(text) and "[" not in text.split("\n")[0][:1]:
        try:
            board = board_from_fen(text)
        except ValueError as e:
            raise ValueError(f"Bad FEN: {e}")
        if board is not None:
            clean_board(board)
            problem = validate(board)
            if problem:
                raise ValueError(problem)
            return {"startFen": board.fen(), "moves": [], "headers": {}, "warning": None}

    # 2) UCI move list like "e2e4 e7e5 g1f3"
    tokens = text.split()
    if tokens and all(re.fullmatch(r"[a-h][1-8][a-h][1-8][qrbn]?", t) for t in tokens):
        board = chess.Board()
        moves, warning = [], None
        for t in tokens:
            mv = chess.Move.from_uci(t)
            if mv not in board.legal_moves:
                warning = f"Stopped at '{t}' (illegal move)"
                break
            moves.append({"san": board.san(mv), "uci": t})
            board.push(mv)
            moves[-1]["fen"] = board.fen()
        return {"startFen": chess.STARTING_FEN, "moves": moves, "headers": {}, "warning": warning}

    # 3) PGN / SAN move text. Strip chess.com style clock comments & figurines.
    figur = str.maketrans({"♔": "K", "♕": "Q", "♖": "R", "♗": "B", "♘": "N",
                           "♚": "K", "♛": "Q", "♜": "R", "♝": "B", "♞": "N", "♙": "", "♟": ""})
    text = text.translate(figur)
    game = chess.pgn.read_game(io.StringIO(text))
    if game is None:
        raise ValueError("Couldn't understand that. Paste a PGN, a move list (1. e4 e5 ...) or a FEN.")
    board = game.board()
    start_fen = board.fen()
    moves = []
    for node in game.mainline():
        mv = node.move
        moves.append({"san": board.san(mv), "uci": mv.uci()})
        board.push(mv)
        moves[-1]["fen"] = board.fen()
    warning = None
    if game.errors:
        msg = str(game.errors[0])
        m = re.search(r"(illegal|invalid|ambiguous) san: '([^']+)'", msg)
        warning = (f"Loaded {len(moves)} moves - stopped at '{m.group(2)}' ({m.group(1)} move)"
                   if m else f"Loaded {len(moves)} moves - {msg[:120]}")
    if not moves and not game.headers.get("FEN"):
        raise ValueError(warning or "No moves found. Paste a PGN, a move list (1. e4 e5 ...) or a FEN.")
    headers = {k: v for k, v in game.headers.items() if v and v not in ("?", "????.??.??")}
    return {"startFen": start_fen, "moves": moves, "headers": headers, "warning": warning}


# ---------------------------------------------------------------- HTTP

class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):  # quiet
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    # --- utils
    def send_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def sse_start(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def sse(self, obj):
        self.wfile.write(b"data: " + json.dumps(obj).encode() + b"\n\n")
        self.wfile.flush()

    # --- routes
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/analyze":
            return self.analyze(parse_qs(url.query))
        if url.path == "/api/windows":
            return self.send_json({"windows": extras.list_windows()})
        if url.path == "/api/windowshot":
            return self.window_shot(parse_qs(url.query))
        if url.path == "/api/info":
            if _SHUTTING_DOWN:
                return self.send_json({"error": "shutting down"}, 503)
            return self.send_json({
                "engine": ANALYST.engine_name, "cpus": os.cpu_count() or 2,
                "options": ANALYST.options,
            })
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            body = self.read_json()
            if path == "/api/load":
                res = load_text(body.get("text", ""))
                board = chess.Board(res["moves"][-1]["fen"] if res["moves"] else res["startFen"])
                res["final"] = position_json(board)
                return self.send_json(res)
            if path == "/api/position":
                board = chess.Board(body["fen"])
                return self.send_json(position_json(board))
            if path == "/api/validate":
                board = board_from_fen(body["fen"])
                clean_board(board)
                problem = validate(board)
                return self.send_json({"ok": not problem, "problem": problem, "fen": board.fen()})
            if path == "/api/move":
                board = chess.Board(body["fen"])
                mv = chess.Move.from_uci(body["uci"])
                if mv not in board.legal_moves:
                    return self.send_json({"error": "Illegal move"}, 400)
                san = board.san(mv)
                board.push(mv)
                return self.send_json({"san": san, "uci": mv.uci(), **position_json(board)})
            if path == "/api/config":
                opts = {}
                if "threads" in body:
                    opts["Threads"] = max(1, min(int(body["threads"]), os.cpu_count() or 1))
                if "hash" in body:
                    opts["Hash"] = max(16, min(int(body["hash"]), 8192))
                ANALYST.configure(opts)
                return self.send_json({"ok": True, "options": ANALYST.options})
            if path == "/api/play":
                return self.play(body)
            if path == "/api/stop":
                ANALYST.new_job()
                WORKER.new_job()
                return self.send_json({"ok": True})
            if path == "/api/review":
                return self.review(body)
            if path == "/api/games":
                return self.send_json({"games": extras.split_games(body.get("text", ""))})
            if path == "/api/import":
                return self.send_json({"games": extras.import_games(body.get("site"), body.get("user", ""))})
            if path == "/api/grade":
                return self.grade(body)
            if path == "/api/automove":
                extras.click_move(int(body["hwnd"]), float(body["fx1"]), float(body["fy1"]),
                                  float(body["fx2"]), float(body["fy2"]),
                                  move_ms=int(body.get("moveMs", 150)))
                return self.send_json({"ok": True})
            if path == "/api/matchmove":
                return self.send_json(match_move(body.get("prevFen"), body.get("board"), body.get("unsure")))
            if path == "/api/overlay":
                overlay.OVERLAY.update(
                    body.get("enabled", False),
                    body.get("hwnd", 0),
                    body.get("box"),
                    body.get("arrows"),
                    shareable=body.get("shareable", False),
                    evalbar=body.get("evalbar"),
                )
                return self.send_json({"ok": True})
            return self.send_json({"error": "not found"}, 404)
        except ValueError as e:
            return self.send_json({"error": str(e)}, 400)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:  # noqa
            return self.send_json({"error": f"{type(e).__name__}: {e}"}, 500)

    # --- live analysis stream
    def analyze(self, q):
        fen = q.get("fen", [chess.STARTING_FEN])[0]
        depth = int(q.get("depth", ["0"])[0])  # 0 = infinite
        multipv = max(1, min(int(q.get("multipv", ["3"])[0]), 8))
        use_book = q.get("book", ["1"])[0] == "1"
        try:
            board = chess.Board(fen)
        except ValueError:
            return self.send_json({"error": "bad fen"}, 400)
        eng = ANALYST
        job = eng.new_job()
        self.sse_start()
        if board.is_game_over():
            self.sse({"done": True, "gameover": True, "lines": []})
            return
        opening = extras.opening_of(board)
        if use_book:
            bmoves, bpick = extras.book_moves(board, limit=multipv)
            if bmoves and bpick:
                # Emit instant book move(s) immediately before Stockfish searches
                ordered = [bpick] + [m for m in bmoves if m["uci"] != bpick["uci"]]
                book_lines = [{
                    "score": {"cp": 0},
                    "san": [m["san"]],
                    "uci": [m["uci"]],
                    "depth": 0,
                    "wdl": None,
                    "book": True,
                } for m in ordered[:multipv]]
                try:
                    self.sse({"book": opening, "bookPick": bpick, "depth": 0, "lines": book_lines})
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    return
        with eng.lock:
            if job != eng.job_id:
                return
            eng.ensure_alive()
            limit = chess.engine.Limit(depth=depth) if depth > 0 else None
            n_legal = board.legal_moves.count()
            lines = {}
            last_send = 0.0
            try:
                with eng.engine.analysis(board, limit, multipv=min(multipv, n_legal)) as an:
                    eng.current = an
                    for info in an:
                        if job != eng.job_id:
                            break
                        if "pv" not in info or "score" not in info:
                            continue
                        k = info.get("multipv", 1)
                        lines[k] = {
                            "score": score_json(info["score"], board.turn),
                            "san": pv_san(board, info["pv"]),
                            "uci": [m.uci() for m in info["pv"][:14]],
                            "depth": info.get("depth"),
                            "wdl": wdl_json(info),
                        }
                        now = time.time()
                        if now - last_send > 0.12 and k == len(lines):
                            last_send = now
                            self.sse({"depth": info.get("depth"), "nps": info.get("nps"),
                                      "nodes": info.get("nodes"), "book": opening,
                                      "lines": [lines[i] for i in sorted(lines)]})
                if job == eng.job_id:
                    self.sse({"done": True, "book": opening, "lines": [lines[i] for i in sorted(lines)],
                              "depth": max((l["depth"] or 0) for l in lines.values()) if lines else 0})
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            finally:
                eng.current = None

    # --- engine move for "play vs Stockfish"
    def play(self, body):
        board = chess.Board(body["fen"])
        if board.is_game_over():
            return self.send_json({"error": "Game over"}, 400)
        elo = body.get("elo")
        eng = WORKER
        eng.new_job()
        with eng.lock:
            eng.ensure_alive()
            opts = {}
            if elo and int(elo) < 3190:
                opts = {"UCI_LimitStrength": True, "UCI_Elo": max(1320, int(elo))}
            else:
                opts = {"UCI_LimitStrength": False}
            eng.engine.configure(opts)
            t = float(body.get("movetime", 1.0))
            res = eng.engine.play(board, chess.engine.Limit(time=t))
            eng.engine.configure({"UCI_LimitStrength": False})
        mv = res.move
        san = board.san(mv)
        board.push(mv)
        return self.send_json({"san": san, "uci": mv.uci(), **position_json(board)})

    # --- full game review stream
    def review(self, body):
        """Stream one record per position: best + 2nd-best eval, best line, book name, material."""
        fens = body["fens"]
        depth = max(6, min(int(body.get("depth", 14)), 30))
        eng = WORKER
        job = eng.new_job()
        self.sse_start()
        with eng.lock:
            eng.ensure_alive()
            try:
                in_book = True
                for i, fen in enumerate(fens):
                    if job != eng.job_id:
                        return
                    board = chess.Board(fen)
                    mat = material(board)
                    res = {"i": i, "mat": mat, "matPv": mat, "score2": None, "pv": [], "best": None, "bestUci": None}
                    book = extras.opening_of(board) if in_book and i > 0 else None
                    if i > 0 and not book:
                        in_book = False
                    res["book"] = book
                    if board.is_checkmate():
                        res["score"] = {"mate": 0, "side": "w" if board.turn else "b"}
                    elif board.is_game_over():
                        res["score"] = {"cp": 0}
                    else:
                        n = min(2, board.legal_moves.count())
                        infos = eng.engine.analyse(board, chess.engine.Limit(depth=depth), multipv=n)
                        top = infos[0]
                        pv = top.get("pv") or []
                        res["score"] = score_json(top["score"], board.turn)
                        if n > 1 and "score" in infos[1]:
                            res["score2"] = score_json(infos[1]["score"], board.turn)
                        if pv:
                            res["best"] = board.san(pv[0])
                            res["bestUci"] = pv[0].uci()
                            res["pv"] = pv_san(board, pv, 8)
                            res["pvUci"] = [m.uci() for m in pv[:8]]
                            b2 = board.copy()
                            for mv in pv[:4]:
                                b2.push(mv)
                            res["matPv"] = material(b2)
                    self.sse(res)
                self.sse({"done": True})
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    # --- "practice your mistakes": how good is this move?
    def grade(self, body):
        board = chess.Board(body["fen"])
        mv = chess.Move.from_uci(body["uci"])
        if mv not in board.legal_moves:
            return self.send_json({"error": "Illegal move"}, 400)
        depth = max(8, min(int(body.get("depth", 16)), 26))
        eng = WORKER
        eng.new_job()
        with eng.lock:
            eng.ensure_alive()
            info = eng.engine.analyse(board, chess.engine.Limit(depth=depth))
            best = score_json(info["score"], board.turn)
            pv = info.get("pv") or []
            san = board.san(mv)
            board.push(mv)
            if board.is_checkmate():
                after = {"mate": 0, "side": "w" if board.turn else "b"}
            elif board.is_game_over():
                after = {"cp": 0}
            else:
                after = score_json(eng.engine.analyse(board, chess.engine.Limit(depth=depth))["score"], board.turn)
        return self.send_json({"san": san, "best": best, "after": after,
                               "bestSan": chess.Board(body["fen"]).san(pv[0]) if pv else None,
                               "bestUci": pv[0].uci() if pv else None})

    # --- screenshot of another app's window
    def window_shot(self, q):
        box_str = q.get("box", [""])[0]
        box = None
        if box_str:
            try:
                vals = tuple(float(v) for v in box_str.split(","))
                if len(vals) == 4 and vals[2] > 0.05 and vals[3] > 0.05:
                    box = vals
            except Exception:
                pass
        watch = q.get("watch", [""])[0]
        force = q.get("force", ["0"])[0] == "1"
        retry = q.get("retry", ["0"])[0] == "1"
        want_crop = q.get("crop", ["0"])[0] == "1"
        winsize_str = q.get("winsize", [""])[0]
        allow_print = (not watch) or force
        hwnd = int(q.get("hwnd", ["0"])[0])
        try:
            img, win_size, cropped = extras.capture_window(
                hwnd, box=box, allow_print=allow_print, crop_box=True, crop=want_crop
            )
            if cropped and winsize_str:
                try:
                    ew, eh = (int(v) for v in winsize_str.split(","))
                    if abs(win_size[0] - ew) > 4 or abs(win_size[1] - eh) > 4:
                        # window was resized: the saved box is stale, send the whole window to re-detect
                        img, win_size, cropped = extras.capture_window(
                            hwnd, box=None, allow_print=allow_print, crop_box=True, crop=False)
                except Exception:
                    pass
        except ValueError as e:
            return self.send_json({"error": str(e)}, 400)
        except Exception as e:  # noqa
            return self.send_json({"error": f"Capture failed: {e}"}, 500)
        if watch:
            state = _watch_changed(watch, img, "" if cropped else box_str, force or retry, win_size=win_size, box_tag=box_str)
            if state != "send":
                self.send_response(204)
                if state == "moving":
                    self.send_header("X-Moving", "1")  # board is mid-animation: poll again soon
                self.end_headers()
                return
        # Shareable overlay is visible to BitBlt: re-grab one clean arrow-free frame right before sending to Vision
        if overlay.OVERLAY.in_capture():
            try:
                img, win_size, cropped = extras.capture_window(
                    hwnd, box=box if cropped else None, allow_print=allow_print,
                    crop_box=True, crop=cropped, overlay_hider=overlay.OVERLAY.hidden_from_capture,
                )
            except Exception:
                pass
        thumb = q.get("thumb", ["0"])[0] == "1"
        buf = io.BytesIO()
        if thumb:
            img.thumbnail((360, 240))
            img.save(buf, "JPEG", quality=70)
            ctype = "image/jpeg"
        else:
            if cropped and img.size != (384, 384):
                resample = getattr(Image, "Resampling", Image).BILINEAR
                img = img.resize((384, 384), resample)
            # localhost only: an uncompressed BMP encodes/decodes ~10x faster than PNG and is lossless
            img.save(buf, "BMP")
            ctype = "image/bmp"
        data = buf.getvalue()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if cropped:
            self.send_header("X-Cropped", "1")
        self.end_headers()
        self.wfile.write(data)


_WATCH_LOCK = threading.Lock()
_WATCH_STATE = {}  # watch_id -> [win_size, box_key, sent thumb, last polled thumb, moving streak]
_MAX_MOVING = 5    # an always-animating board (3D games) is sent anyway after this many polls


def _thumb_diff(a, b):
    return sum(ImageChops.difference(a, b).histogram()[14:]) >= 12


def _watch_changed(watch_id, img, box_str, force=False, win_size=None, box_tag=""):
    """Fast board-region diff. Returns "send" (new stable picture), "same" (nothing changed)
    or "moving" (changed but still animating: wait for it to settle so we never read a
    half-moved piece)."""
    w, h = img.size
    region = img
    box_key = box_tag
    if box_str:
        try:
            fx, fy, fw, fh = (float(v) for v in box_str.split(","))
            if fw > 0.05 and fh > 0.05:
                x0 = max(0, min(w - 1, int(fx * w)))
                y0 = max(0, min(h - 1, int(fy * h)))
                x1 = max(x0 + 1, min(w, int((fx + fw) * w)))
                y1 = max(y0 + 1, min(h, int((fy + fh) * h)))
                region = img.crop((x0, y0, x1, y1))
                box_key = box_tag or f"{x0},{y0},{x1},{y1}"
        except Exception:
            pass
    size_key = win_size or img.size
    resample = getattr(Image, "Resampling", Image).BILINEAR
    thumb = region.convert("L").resize((64, 64), resample)
    with _WATCH_LOCK:
        prev = _WATCH_STATE.get(watch_id)
        if force or prev is None or prev[0] != size_key or prev[1] != box_key:
            _WATCH_STATE[watch_id] = [size_key, box_key, thumb, thumb, 0]
            if len(_WATCH_STATE) > 16:
                _WATCH_STATE.pop(next(iter(_WATCH_STATE)))
            return "send"
        last = prev[3]
        prev[3] = thumb
        if not _thumb_diff(thumb, prev[2]):
            prev[4] = 0
            return "same"
        if _thumb_diff(thumb, last) and prev[4] < _MAX_MOVING:
            prev[4] += 1
            return "moving"
        prev[2], prev[4] = thumb, 0
        return "send"


PIECE_VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}


def match_move(prev_fen, board64, unsure64=None):
    """Match a Vision-read 64-square board against legal moves from prev_fen.
    Handles exact legal moves and unique 1-square unsure/cursor-occluded matches."""
    if not prev_fen or not board64 or len(board64) != 64:
        return {"match": None}
    unsure64 = unsure64 or [False] * 64
    try:
        base = chess.Board(prev_fen)
    except ValueError:
        return {"match": None}

    def board_to_64(b):
        arr = [None] * 64
        for sq, p in b.piece_map().items():
            r = 7 - chess.square_rank(sq)
            c = chess.square_file(sq)
            arr[r * 8 + c] = ("w" if p.color else "b") + p.symbol().upper()
        return arr

    # Check if position is unchanged (0 diffs)
    if board_to_64(base) == board64:
        return {"unchanged": True}

    near = []
    for t in (base.turn, not base.turn):
        b0 = base.copy()
        b0.turn = t
        if not b0.is_valid():
            continue
        for mv in b0.legal_moves:
            b1 = b0.copy()
            b1.push(mv)
            cand = board_to_64(b1)
            diffs = [i for i in range(64) if cand[i] != board64[i]]
            if not diffs:
                return {"match": {"fen": b1.fen(), "uci": mv.uci(), "exact": True}}
            if len(diffs) == 1:
                idx = diffs[0]
                moved = {
                    (7 - chess.square_rank(mv.from_square)) * 8 + chess.square_file(mv.from_square),
                    (7 - chess.square_rank(mv.to_square)) * 8 + chess.square_file(mv.to_square),
                }
                if unsure64[idx] or idx not in moved:
                    near.append({"fen": b1.fen(), "uci": mv.uci(), "exact": False})
        if near:
            break  # prefer expected turn before flipping turn
    if len(near) == 1:
        return {"match": near[0]}
    return {"match": None}


def material(board):
    """White material minus Black material (pawns=1 ... queen=9)."""
    return sum(PIECE_VALUE[p.piece_type] * (1 if p.color else -1) for p in board.piece_map().values())


def message_box(text, title="Chess Lens"):
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, text, title, 0x10)
    except Exception:
        print(text)


def already_running():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/info", timeout=0.6) as r:
            return b"engine" in r.read()
    except Exception:
        return False


def open_window(url, shared=False):
    import webview  # native window (Edge WebView2)
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("ChessLens.App")
    except Exception:
        pass
    win = webview.create_window("Chess Lens", url, width=1440, height=920,
                                min_size=(1040, 700), background_color="#16151a")

    def set_icon():
        try:  # taskbar / title-bar icon + jump-list identity (WinForms UI thread)
            import clr  # noqa
            clr.AddReference("System.Drawing")
            from System import Action  # type: ignore
            from System.Drawing import Icon  # type: ignore
            ico = os.path.join(ROOT, "icon.ico")
            pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
            if not os.path.exists(pyw):
                pyw = sys.executable
            relaunch = f'"{pyw}" "{os.path.join(ROOT, "server.py")}"'
            icon_res = f"{ico},0" if os.path.exists(ico) else ""

            def apply_ui():
                if os.path.exists(ico):
                    win.native.Icon = Icon(ico)
                hwnd = int(win.native.Handle.ToInt64())
                extras.set_window_app_identity(hwnd, "ChessLens.App", "Chess Lens", icon_res, relaunch)

            if win.native is not None:
                if getattr(win.native, "InvokeRequired", False):
                    win.native.BeginInvoke(Action(apply_ui))
                else:
                    apply_ui()
        except Exception:
            pass
    win.events.shown += set_icon
    if shared:
        webview.start(private_mode=True)
    else:
        webview.start(private_mode=False, storage_path=os.path.join(DATA_DIR, "webdata"))


def main():
    global ANALYST, WORKER, SF_PATH
    server_only = "--server-only" in sys.argv
    if not server_only and already_running():
        open_window(f"http://127.0.0.1:{PORT}/", shared=True)  # second window on the running engine
        return
    SF_PATH = find_stockfish()
    ANALYST = Engine("analyst")
    WORKER = Engine("worker")
    WORKER.configure({"Threads": max(1, (os.cpu_count() or 2) // 2), "Hash": 256})
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)  # fixed port keeps your saved settings
    srv.daemon_threads = True
    url = f"http://127.0.0.1:{PORT}/"
    try:
        if server_only:
            print(f"Chess Lens server at {url}  ({ANALYST.engine_name})", flush=True)
            srv.serve_forever()
        else:
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            open_window(url)
    except KeyboardInterrupt:
        pass
    finally:
        global _SHUTTING_DOWN
        _SHUTTING_DOWN = True
        try:
            overlay.OVERLAY.shutdown()
        except Exception:
            pass
        try:
            srv.server_close()
        except Exception:
            pass
        for e in (ANALYST, WORKER):
            if e is not None:
                try:
                    e.new_job()
                    e.engine.quit()
                except Exception:
                    pass
        if not server_only:
            os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # pythonw has no console: log + show the error
        with open(os.path.join(DATA_DIR, "error.log"), "a", encoding="utf-8") as f:
            f.write(traceback.format_exc() + "\n")
        message_box("Chess Lens couldn't start:\n\n" + str(exc))
