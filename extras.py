"""Chess Lens helpers: opening book, game import (PGN / chess.com / lichess), window capture."""
import contextlib
import glob
import io
import json
import os
import threading
import urllib.parse
import urllib.error
import urllib.request
from datetime import datetime, timezone

import chess
import chess.pgn

ROOT = os.path.dirname(os.path.abspath(__file__))

# ------------------------------------------------------------------ openings
from collections import Counter, defaultdict
import random

_BOOK = {}
_BOOK_MOVES = defaultdict(Counter)
_book_ready = threading.Event()


def _build_book():
    for path in sorted(glob.glob(os.path.join(ROOT, "data", "openings", "*.tsv"))):
        with open(path, encoding="utf-8") as f:
            next(f, None)
            for line in f:
                parts = line.rstrip("\n").split("\t")
                if len(parts) < 3:
                    continue
                eco, name, pgn = parts[:3]
                board = chess.Board()
                try:
                    for tok in pgn.split():
                        if tok[0].isdigit():
                            continue
                        epd = board.epd()
                        mv = board.push_san(tok)
                        _BOOK_MOVES[epd][mv.uci()] += 1
                except ValueError:
                    continue
                _BOOK[board.epd()] = f"{eco} {name}"
    _book_ready.set()


threading.Thread(target=_build_book, daemon=True).start()


def opening_of(board):
    """Opening name if this exact position is a known opening position, else None."""
    _book_ready.wait(10)
    return _BOOK.get(board.epd())


def book_moves(board, limit=3):
    """Mainline opening book moves ranked by ECO variation frequency, plus a weighted pick."""
    _book_ready.wait(10)
    ctr = _BOOK_MOVES.get(board.epd())
    if not ctr:
        return [], None
    ranked = []
    for uci, cnt in ctr.most_common():
        if cnt < 3:
            break
        try:
            mv = chess.Move.from_uci(uci)
        except ValueError:
            continue
        if mv in board.legal_moves:
            ranked.append({"uci": uci, "san": board.san(mv), "weight": cnt})
    if not ranked:
        return [], None
    top_w = ranked[0]["weight"]
    mainlines = [m for m in ranked if m["weight"] >= max(3, top_w * 0.15)][:limit]
    pool = [m for m in mainlines if m["weight"] >= max(3, top_w * 0.25)][:3] or [mainlines[0]]
    pick = random.choices(pool, weights=[m["weight"] for m in pool], k=1)[0]
    return mainlines, pick


# ------------------------------------------------------------------ PGN collections
def split_games(text):
    """List every game in a (multi-game) PGN text."""
    games = []
    stream = io.StringIO(text)
    while True:
        offset = stream.tell()
        game = chess.pgn.read_game(stream)
        if game is None:
            break
        end = stream.tell()
        n = sum(1 for _ in game.mainline_moves())
        if n == 0 and not game.headers.get("FEN"):
            continue
        h = game.headers
        games.append({
            "white": h.get("White", "?"), "black": h.get("Black", "?"),
            "result": h.get("Result", "*"), "date": h.get("Date", "").replace("????.??.??", ""),
            "event": h.get("Event", ""), "moves": n,
            "pgn": text[offset:end].strip(),
        })
        if len(games) >= 500:
            break
    return games


# ------------------------------------------------------------------ online import
UA = {"User-Agent": "ChessLens/1.0 (personal analysis app)"}


def _get(url, accept=None, timeout=15):
    headers = dict(UA)
    if accept:
        headers["Accept"] = accept
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def _result_for(white_result, black_result):
    if white_result == "win":
        return "1-0"
    if black_result == "win":
        return "0-1"
    return "1/2-1/2"


def import_games(site, user, max_games=30):
    user = user.strip()
    if not user or not all(c.isalnum() or c in "-_" for c in user):
        raise ValueError("Enter a valid username")
    out = []
    if site == "chesscom":
        try:
            archives = json.loads(_get(f"https://api.chess.com/pub/player/{user.lower()}/games/archives"))["archives"]
        except urllib.error.HTTPError as e:
            raise ValueError("chess.com user not found" if e.code == 404 else f"chess.com error {e.code}")
        for url in reversed(archives[-3:]):
            games = json.loads(_get(url)).get("games", [])
            for g in reversed(games):
                if g.get("rules", "chess") != "chess" or not g.get("pgn"):
                    continue
                w, b = g["white"], g["black"]
                out.append({
                    "white": w["username"], "black": b["username"],
                    "whiteElo": w.get("rating"), "blackElo": b.get("rating"),
                    "result": _result_for(w.get("result"), b.get("result")),
                    "date": datetime.fromtimestamp(g.get("end_time", 0), timezone.utc).strftime("%Y-%m-%d"),
                    "speed": g.get("time_class", ""), "url": g.get("url", ""), "pgn": g["pgn"],
                })
                if len(out) >= max_games:
                    return out
    elif site == "lichess":
        try:
            text = _get(f"https://lichess.org/api/games/user/{urllib.parse.quote(user)}?max={max_games}&pgnInJson=true&clocks=false&evals=false",
                        accept="application/x-ndjson", timeout=25)
        except urllib.error.HTTPError as e:
            raise ValueError("lichess user not found" if e.code == 404 else f"lichess error {e.code}")
        for line in text.splitlines():
            if not line.strip():
                continue
            g = json.loads(line)
            if g.get("variant", "standard") not in ("standard", "fromPosition"):
                continue
            p = g.get("players", {})
            name = lambda side: (p.get(side, {}).get("user") or {}).get("name") or ("Stockfish" if p.get(side, {}).get("aiLevel") else "?")
            winner = g.get("winner")
            out.append({
                "white": name("white"), "black": name("black"),
                "whiteElo": p.get("white", {}).get("rating"), "blackElo": p.get("black", {}).get("rating"),
                "result": "1-0" if winner == "white" else "0-1" if winner == "black" else "1/2-1/2",
                "date": datetime.fromtimestamp(g.get("createdAt", 0) / 1000, timezone.utc).strftime("%Y-%m-%d"),
                "speed": g.get("speed", ""), "url": f"https://lichess.org/{g.get('id', '')}", "pgn": g.get("pgn", ""),
            })
    else:
        raise ValueError("Unknown site")
    if not out:
        raise ValueError("No games found for that user")
    return out


# ------------------------------------------------------------------ window capture (Windows)
if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # real pixel coordinates
    except Exception:
        pass
    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    kernel32 = ctypes.windll.kernel32
    dwmapi = ctypes.windll.dwmapi
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    # Explicit 64-bit Win32 signatures (avoids c_int handle truncation on x64)
    user32.IsWindow.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    user32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetWindow.restype = wintypes.HWND
    user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = wintypes.HWND
    user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetAncestor.restype = wintypes.HWND
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.GetWindowDC.argtypes = [wintypes.HWND]
    user32.GetWindowDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    user32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
    user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int
    user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", wintypes.LONG),
            ("dy", wintypes.LONG),
            ("mouseData", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ctypes.c_size_t),
        ]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", wintypes.WORD),
            ("wScan", wintypes.WORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ctypes.c_size_t),
        ]

    class HARDWAREINPUT(ctypes.Structure):
        _fields_ = [
            ("uMsg", wintypes.DWORD),
            ("wParamL", wintypes.WORD),
            ("wParamH", wintypes.WORD),
        ]

    class _INPUTUNION(ctypes.Union):
        _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("union", _INPUTUNION)]

    user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
    user32.SendInput.restype = wintypes.UINT
    gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    gdi32.CreateCompatibleDC.restype = wintypes.HDC
    gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
    gdi32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
    gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    gdi32.SelectObject.restype = wintypes.HGDIOBJ
    gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    gdi32.DeleteDC.argtypes = [wintypes.HDC]
    gdi32.BitBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                             wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD]
    gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT, wintypes.UINT,
                                ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
    gdi32.GetDIBits.restype = ctypes.c_int
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    dwmapi.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
                    ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                    ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG), ("biYPelsPerMeter", wintypes.LONG),
                    ("biClrUsed", wintypes.DWORD), ("biClrImportant", wintypes.DWORD)]

    def _exe_name(pid):
        h = kernel32.OpenProcess(0x1000, False, pid)
        if not h:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = wintypes.DWORD(1024)
            if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                return os.path.basename(buf.value)
            return ""
        finally:
            kernel32.CloseHandle(h)

    def list_windows():
        out, me = [], os.getpid()

        def cb(hwnd, _):
            if not user32.IsWindowVisible(hwnd) or user32.GetWindow(hwnd, 4):
                return True
            if user32.GetWindowLongW(hwnd, -20) & 0x80:  # tool window
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if not n:
                return True
            cloaked = wintypes.DWORD(0)
            dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
            if cloaked.value:
                return True
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value == me:
                return True
            r = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            minimized = bool(user32.IsIconic(hwnd))
            if not minimized and (r.right - r.left < 200 or r.bottom - r.top < 150):
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            exe = _exe_name(pid.value)
            if exe.lower() in ("textinputhost.exe", "applicationframehost.exe", "shellexperiencehost.exe"):
                return True
            out.append({"hwnd": int(hwnd), "title": buf.value, "exe": exe, "minimized": minimized})
            return True

        user32.EnumWindows(WNDENUMPROC(cb), 0)
        out.sort(key=lambda w: w["minimized"])  # visible windows first
        return out

    def _print_window(hwnd, w, h):
        from PIL import Image
        hdc = user32.GetWindowDC(hwnd)
        mdc = gdi32.CreateCompatibleDC(hdc)
        bmp = gdi32.CreateCompatibleBitmap(hdc, w, h)
        old = gdi32.SelectObject(mdc, bmp)
        try:
            user32.PrintWindow(hwnd, mdc, 2)  # PW_RENDERFULLCONTENT: works for browsers / GPU windows
            bmi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
            buf = ctypes.create_string_buffer(w * h * 4)
            gdi32.GetDIBits(mdc, bmp, 0, h, buf, ctypes.byref(bmi), 0)
            return Image.frombuffer("RGB", (w, h), buf, "raw", "BGRX", 0, 1)
        finally:
            gdi32.SelectObject(mdc, old)
            gdi32.DeleteObject(bmp)
            gdi32.DeleteDC(mdc)
            user32.ReleaseDC(hwnd, hdc)

    def _is_window_visible_at(hwnd, x, y):
        pt = wintypes.POINT(int(x), int(y))
        hit = user32.WindowFromPoint(pt)
        if not hit:
            return False
        root = user32.GetAncestor(hit, 2)  # GA_ROOT
        return root == hwnd or hit == hwnd

    def _bitblt_screen(left, top, w, h):
        from PIL import Image
        hdc = user32.GetDC(0)
        mdc = gdi32.CreateCompatibleDC(hdc)
        bmp = gdi32.CreateCompatibleBitmap(hdc, w, h)
        old = gdi32.SelectObject(mdc, bmp)
        try:
            gdi32.BitBlt(mdc, 0, 0, w, h, hdc, left, top, 0x00CC0020)  # SRCCOPY
            bmi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
            buf = ctypes.create_string_buffer(w * h * 4)
            gdi32.GetDIBits(mdc, bmp, 0, h, buf, ctypes.byref(bmi), 0)
            return Image.frombuffer("RGB", (w, h), buf, "raw", "BGRX", 0, 1)
        finally:
            gdi32.SelectObject(mdc, old)
            gdi32.DeleteObject(bmp)
            gdi32.DeleteDC(mdc)
            user32.ReleaseDC(0, hdc)

    def _region_visible(hwnd, r, box=None):
        w, h = r.right - r.left, r.bottom - r.top
        if box:
            fx, fy, fw, fh = box
            x0, y0 = r.left + fx * w, r.top + fy * h
            bw, bh = fw * w, fh * h
        else:
            x0, y0, bw, bh = r.left + w * 0.25, r.top + h * 0.25, w * 0.5, h * 0.5
        pts = [
            (x0 + bw * 0.5, y0 + bh * 0.5),
            (x0 + bw * 0.1, y0 + bh * 0.1),
            (x0 + bw * 0.9, y0 + bh * 0.1),
            (x0 + bw * 0.1, y0 + bh * 0.9),
            (x0 + bw * 0.9, y0 + bh * 0.9),
        ]
        return all(_is_window_visible_at(hwnd, px, py) for px, py in pts)

    def _not_black(img):
        return max(hi for _, hi in img.getextrema()) >= 12  # DirectX games PrintWindow to black

    def capture_window(hwnd, box=None, allow_print=True, crop_box=False, crop=True, overlay_hider=None):
        """PIL image of a window's contents (or just the board sub-rect when crop_box=True during background watch).
        With crop_box=True returns (img, window_size, cropped); crop=False keeps the whole window.
        Background watch (allow_print=False) strictly uses BitBlt(SRCCOPY), which excludes WS_EX_LAYERED
        overlays and never triggers PrintWindow white-screen flashes in Chrome/GPU apps."""
        from PIL import ImageGrab
        hwnd_val = int(hwnd)
        hwnd = wintypes.HWND(hwnd_val)
        if not user32.IsWindow(hwnd):
            raise ValueError("That window was closed")
        if user32.IsIconic(hwnd):
            raise ValueError("That window is minimized - restore it first")
        r = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(r))
        w, h = r.right - r.left, r.bottom - r.top
        if w <= 0 or h <= 0:
            raise ValueError("Window has no size")
        if crop_box and crop and box and not allow_print:
            fx, fy, fw, fh = box
            x0 = max(0, min(w - 1, int(round(fx * w))))
            y0 = max(0, min(h - 1, int(round(fy * h))))
            bw = max(8, min(w - x0, int(round(fw * w))))
            bh = max(8, min(h - y0, int(round(fh * h))))
            if overlay_hider:
                with overlay_hider():
                    return _bitblt_screen(r.left + x0, r.top + y0, bw, bh), (w, h), True
            return _bitblt_screen(r.left + x0, r.top + y0, bw, bh), (w, h), True
        if not allow_print or _region_visible(hwnd_val, r, box):
            if overlay_hider:
                with overlay_hider():
                    img = _bitblt_screen(r.left, r.top, w, h)
            else:
                img = _bitblt_screen(r.left, r.top, w, h)
        else:
            img = _print_window(hwnd, w, h)
            if not _not_black(img):  # some games (DirectX) print black: grab it from the screen instead
                with (overlay_hider() if overlay_hider else contextlib.nullcontext()):
                    img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True)
        if crop_box:
            return img, (w, h), False
        return img

    def _send_mouse(flags, dx=0, dy=0):
        inp = INPUT(0, _INPUTUNION(mi=MOUSEINPUT(int(dx), int(dy), 0, flags, 0, 0)))
        sent = user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))
        return sent == 1

    def _move_to_abs(x, y):
        vx = user32.GetSystemMetrics(76)  # SM_XVIRTUALSCREEN
        vy = user32.GetSystemMetrics(77)  # SM_YVIRTUALSCREEN
        vw = max(1, user32.GetSystemMetrics(78))  # SM_CXVIRTUALSCREEN
        vh = max(1, user32.GetSystemMetrics(79))  # SM_CYVIRTUALSCREEN
        nx = max(0, min(65535, int(((x - vx) * 65536 + (vw // 2)) // vw)))
        ny = max(0, min(65535, int(((y - vy) * 65536 + (vh // 2)) // vh)))
        # MOUSEEVENTF_MOVE (0x0001) | MOUSEEVENTF_ABSOLUTE (0x8000) | MOUSEEVENTF_VIRTUALDESK (0x4000)
        _send_mouse(0x0001 | 0x8000 | 0x4000, nx, ny)
        user32.SetCursorPos(int(x), int(y))

    def _move_cursor_smooth(x1, y1, duration_ms):
        import math, time
        pt = wintypes.POINT()
        if not user32.GetCursorPos(ctypes.byref(pt)):
            _move_to_abs(x1, y1)
            return
        x0, y0 = pt.x, pt.y
        dist = math.hypot(x1 - x0, y1 - y0)
        if dist < 2 or duration_ms <= 0:
            _move_to_abs(x1, y1)
            return
        steps = max(6, min(90, int(duration_ms / 10)))
        dt = (duration_ms / 1000.0) / steps
        for s in range(1, steps + 1):
            t = s / steps
            e = t * t * (3.0 - 2.0 * t)  # smoothstep
            _move_to_abs(int(round(x0 + (x1 - x0) * e)), int(round(y0 + (y1 - y0) * e)))
            time.sleep(dt)
        _move_to_abs(x1, y1)
        # Tiny relative nudge so RawInput/DirectInput apps (e.g. Roblox) update internal cursor position
        _send_mouse(0x0001, 1, 0)
        time.sleep(0.01)
        _send_mouse(0x0001, -1, 0)

    def _focus_window(hwnd, hwnd_val):
        import time
        fg = user32.GetForegroundWindow()
        if fg == hwnd_val:
            return
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        my_tid = kernel32.GetCurrentThreadId()
        attached = False
        if fg_tid and fg_tid != my_tid:
            attached = bool(user32.AttachThreadInput(my_tid, fg_tid, True))
        try:
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(my_tid, fg_tid, False)
        time.sleep(0.12)

    def _left_click():
        import time
        MOUSEEVENTF_LEFTDOWN = 0x0002
        MOUSEEVENTF_LEFTUP = 0x0004
        if not _send_mouse(MOUSEEVENTF_LEFTDOWN):
            raise ValueError("Click blocked by Windows (target app may be running as Administrator)")
        time.sleep(0.065)
        _send_mouse(MOUSEEVENTF_LEFTUP)

    def click_move(hwnd, fx1, fy1, fx2, fy2, move_ms=150):
        """Smoothly move mouse to source square, left-click, move to destination square, left-click."""
        import time
        hwnd_val = int(hwnd)
        hwnd = wintypes.HWND(hwnd_val)
        if not user32.IsWindow(hwnd):
            raise ValueError("Target window was closed")
        if user32.IsIconic(hwnd):
            raise ValueError("Target window is minimized")
        r = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(r))
        w, h = r.right - r.left, r.bottom - r.top
        if w <= 0 or h <= 0:
            raise ValueError("Target window has no size")
        x1, y1 = int(round(r.left + fx1 * w)), int(round(r.top + fy1 * h))
        x2, y2 = int(round(r.left + fx2 * w)), int(round(r.top + fy2 * h))
        # Guard against clicking Chess Lens's own window
        me = os.getpid()
        for px, py in ((x1, y1), (x2, y2)):
            pt = wintypes.POINT(px, py)
            hit = user32.WindowFromPoint(pt)
            if hit:
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hit, ctypes.byref(pid))
                if pid.value == me:
                    raise ValueError("Board square is covered by Chess Lens")
        _focus_window(hwnd, hwnd_val)
        move_ms = max(40, min(1500, int(move_ms)))
        _move_cursor_smooth(x1, y1, move_ms)
        time.sleep(0.06)
        _left_click()
        time.sleep(0.12)
        _move_cursor_smooth(x2, y2, move_ms)
        time.sleep(0.06)
        _left_click()

    def set_window_app_identity(hwnd, app_id, display_name, icon_path, relaunch_cmd):
        """Set Windows taskbar jump-list name, icon, and relaunch command on a window HWND."""
        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

        class PROPERTYKEY(ctypes.Structure):
            _fields_ = [("fmtid", GUID), ("pid", wintypes.DWORD)]

        class PROPVARIANT(ctypes.Structure):
            _fields_ = [
                ("vt", wintypes.WORD), ("r1", wintypes.WORD),
                ("r2", wintypes.WORD), ("r3", wintypes.WORD),
                ("pwszVal", wintypes.LPWSTR), ("pad", ctypes.c_uint64),
            ]

        shell32 = ctypes.windll.shell32
        shell32.SHGetPropertyStoreForWindow.argtypes = [wintypes.HWND, ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
        shell32.SHGetPropertyStoreForWindow.restype = ctypes.HRESULT

        iid_ps = GUID(0x886D8EEB, 0x8CF2, 0x4446, (ctypes.c_ubyte * 8)(0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99))
        fmt_aum = GUID(0x9F4C2855, 0x9F79, 0x4B39, (ctypes.c_ubyte * 8)(0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3))

        store = ctypes.c_void_p()
        hr = shell32.SHGetPropertyStoreForWindow(wintypes.HWND(int(hwnd)), ctypes.byref(iid_ps), ctypes.byref(store))
        if hr != 0 or not store.value:
            return False

        vtable = ctypes.cast(ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        Release = ctypes.WINFUNCTYPE(wintypes.ULONG, ctypes.c_void_p)(vtable[2])
        SetValue = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))(vtable[6])
        Commit = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p)(vtable[7])
        try:
            for pid, val in ((5, app_id), (4, display_name), (3, icon_path), (2, relaunch_cmd)):
                if not val:
                    continue
                pk = PROPERTYKEY(fmt_aum, pid)
                buf = ctypes.create_unicode_buffer(val)
                pv = PROPVARIANT(31, 0, 0, 0, ctypes.cast(buf, wintypes.LPWSTR), 0)  # VT_LPWSTR = 31
                SetValue(store, ctypes.byref(pk), ctypes.byref(pv))
            Commit(store)
            return True
        finally:
            Release(store)
else:
    def list_windows():
        return []

    def capture_window(hwnd, box=None, allow_print=True, crop_box=False, crop=True, overlay_hider=None):
        raise ValueError("Window capture is only supported on Windows")

    def click_move(hwnd, fx1, fy1, fx2, fy2, move_ms=150):
        raise ValueError("Mouse control is only supported on Windows")

    def set_window_app_identity(*a, **kw):
        return False
