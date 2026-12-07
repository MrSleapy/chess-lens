"""Chess Lens - native click-through transparent arrow overlay for Windows.

Draws anti-aliased best-move arrows directly on top of the captured chess app
window using a WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST window with
WDA_EXCLUDEFROMCAPTURE so auto-recapture (BitBlt) never sees the overlay.
"""
import contextlib
import math
import os
import threading
import time

if os.name == "nt":
    import ctypes
    from ctypes import wintypes
    from PIL import Image, ImageDraw, ImageFont

    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    kernel32 = ctypes.windll.kernel32
    dwmapi = ctypes.windll.dwmapi

    WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t)

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HICON),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HBRUSH),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
            ("hIconSm", wintypes.HICON),
        ]

    class BLENDFUNCTION(ctypes.Structure):
        _fields_ = [
            ("BlendOp", ctypes.c_ubyte),
            ("BlendFlags", ctypes.c_ubyte),
            ("SourceConstantAlpha", ctypes.c_ubyte),
            ("AlphaFormat", ctypes.c_ubyte),
        ]

    class SIZE(ctypes.Structure):
        _fields_ = [("cx", wintypes.LONG), ("cy", wintypes.LONG)]

    class MONITORINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("rcMonitor", wintypes.RECT),
            ("rcWork", wintypes.RECT),
            ("dwFlags", wintypes.DWORD),
        ]

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [
            ("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
            ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
            ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG), ("biYPelsPerMeter", wintypes.LONG),
            ("biClrUsed", wintypes.DWORD), ("biClrImportant", wintypes.DWORD),
        ]

    # Explicit 64-bit Win32 signatures
    kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel32.GetModuleHandleW.restype = wintypes.HMODULE
    user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
    user32.RegisterClassExW.restype = wintypes.ATOM
    user32.CreateWindowExW.argtypes = [
        wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p,
    ]
    user32.CreateWindowExW.restype = wintypes.HWND
    user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.DefWindowProcW.restype = ctypes.c_ssize_t
    user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user32.DestroyWindow.argtypes = [wintypes.HWND]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.SetTimer.argtypes = [wintypes.HWND, ctypes.c_size_t, wintypes.UINT, ctypes.c_void_p]
    user32.SetTimer.restype = ctypes.c_size_t
    user32.KillTimer.argtypes = [wintypes.HWND, ctypes.c_size_t]
    user32.PostQuitMessage.argtypes = [ctypes.c_int]
    user32.UpdateLayeredWindow.argtypes = [
        wintypes.HWND, wintypes.HDC, ctypes.POINTER(wintypes.POINT), ctypes.POINTER(SIZE),
        wintypes.HDC, ctypes.POINTER(wintypes.POINT), wintypes.COLORREF,
        ctypes.POINTER(BLENDFUNCTION), wintypes.DWORD,
    ]
    user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]
    user32.IsWindow.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
    user32.MonitorFromWindow.restype = wintypes.HMONITOR
    user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFO)]
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = wintypes.HWND
    user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetAncestor.restype = wintypes.HWND
    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    gdi32.CreateCompatibleDC.restype = wintypes.HDC
    gdi32.CreateDIBSection.argtypes = [
        wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
        ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD,
    ]
    gdi32.CreateDIBSection.restype = wintypes.HBITMAP
    gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    gdi32.SelectObject.restype = wintypes.HGDIOBJ
    gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    gdi32.DeleteDC.argtypes = [wintypes.HDC]

    WM_APP_SYNC = 0x8001
    WM_APP_QUIT = 0x8002
    WM_APP_AFFINITY = 0x8003
    WM_TIMER = 0x0113
    TIMER_ID = 1

    WS_POPUP = 0x80000000
    WS_EX_LAYERED = 0x00080000
    WS_EX_TRANSPARENT = 0x00000020
    WS_EX_TOPMOST = 0x00000008
    WS_EX_TOOLWINDOW = 0x00000080
    WS_EX_NOACTIVATE = 0x08000000
    HWND_TOPMOST = wintypes.HWND(-1)
    SWP_NOACTIVATE = 0x0010
    SWP_SHOWWINDOW = 0x0040
    SWP_NOMOVE = 0x0002
    SWP_NOSIZE = 0x0001
    SW_HIDE = 0
    SW_SHOWNOACTIVATE = 4
    ULW_ALPHA = 0x00000002
    WDA_EXCLUDEFROMCAPTURE = 0x00000011


    def render_arrows_image(w, h, arrows):
        """Render crisp 2x supersampled RGBA arrows on a transparent (w, h) canvas."""
        scale = 2
        W, H = max(2, int(w) * scale), max(2, int(h) * scale)
        im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        if not arrows:
            return im.reduce(scale)  # exact 2x box downsample: same anti-aliasing, far cheaper than LANCZOS
        dr = ImageDraw.Draw(im)
        sq_w, sq_h = W / 8.0, H / 8.0
        sq = min(sq_w, sq_h)

        # Draw secondary lines first so the #1 best move sits cleanly on top
        ordered = sorted(arrows, key=lambda a: -int(a.get("rank", 0)))
        for a in ordered:
            rank = int(a.get("rank", 0))
            c1, r1 = float(a["c1"]), float(a["r1"])
            c2, r2 = float(a["c2"]), float(a["r2"])
            x1, y1 = (c1 + 0.5) * sq_w, (r1 + 0.5) * sq_h
            x2, y2 = (c2 + 0.5) * sq_w, (r2 + 0.5) * sq_h
            dx, dy = x2 - x1, y2 - y1
            length = math.hypot(dx, dy)
            if length < 4:
                continue
            ux, uy = dx / length, dy / length
            px, py = -uy, ux

            if rank == 0:
                fill = (63, 214, 102, 220)
                outline = (14, 52, 24, 185)
                ring_col = (63, 214, 102, 165)
                shaft_w = max(4.0, sq * 0.17)
                head_len = max(12.0, sq * 0.44)
                head_w = max(12.0, sq * 0.46)
                # Subtle source & destination square highlights for the #1 best move
                pad = sq * 0.08
                dr.rounded_rectangle(
                    [c1 * sq_w + pad, r1 * sq_h + pad, (c1 + 1) * sq_w - pad, (r1 + 1) * sq_h - pad],
                    radius=max(4, int(sq * 0.12)), outline=ring_col, width=max(3, int(sq * 0.06)),
                )
                dr.rounded_rectangle(
                    [c2 * sq_w + pad, r2 * sq_h + pad, (c2 + 1) * sq_w - pad, (r2 + 1) * sq_h - pad],
                    radius=max(4, int(sq * 0.12)), fill=(63, 214, 102, 42), outline=ring_col, width=max(3, int(sq * 0.05)),
                )
            else:
                alpha = max(85, 145 - rank * 25)
                fill = (78, 152, 242, alpha)
                outline = (16, 36, 68, int(alpha * 0.7))
                shaft_w = max(3.0, sq * 0.115)
                head_len = max(10.0, sq * 0.34)
                head_w = max(10.0, sq * 0.34)

            start_inset = sq * 0.16
            sx, sy = x1 + ux * start_inset, y1 + uy * start_inset
            bx, by = x2 - ux * head_len, y2 - uy * head_len
            hw = shaft_w * 0.5
            hhw = head_w * 0.5

            # Single clean arrow polygon (tail -> neck -> wings -> tip)
            pts = [
                (sx + px * hw, sy + py * hw),
                (bx + px * hw, by + py * hw),
                (bx + px * hhw, by + py * hhw),
                (x2, y2),
                (bx - px * hhw, by - py * hhw),
                (bx - px * hw, by - py * hw),
                (sx - px * hw, sy - py * hw),
            ]
            # Soft outer stroke for legibility on both light & dark squares
            dr.polygon(pts, fill=fill, outline=outline)
            # Round tail cap
            dr.ellipse([sx - hw, sy - hw, sx + hw, sy + hw], fill=fill)

        return im.reduce(scale)  # exact 2x box downsample: same anti-aliasing, far cheaper than LANCZOS


    def _to_premultiplied_bgra(im):
        """Convert RGBA PIL image to premultiplied BGRA bytes for UpdateLayeredWindow."""
        pre = im.convert("RGBa")
        r, g, b, a = pre.split()
        return Image.merge("RGBA", (b, g, r, a)).tobytes()

    _BAR_FONT_CACHE = {}

    def _bar_font(px):
        f = _BAR_FONT_CACHE.get(px)
        if f is not None:
            return f
        for path in (r"C:\Windows\Fonts\segoeuib.ttf", r"C:\Windows\Fonts\arialbd.ttf"):
            if os.path.exists(path):
                try:
                    f = ImageFont.truetype(path, px)
                    break
                except Exception:
                    pass
        if f is None:
            f = ImageFont.load_default()
        _BAR_FONT_CACHE[px] = f
        return f

    def render_evalbar_image(w, h, win_pct, label, flipped=False, depth=0, depth_done=False):
        """Render a crisp 2x supersampled chess.com-style vertical eval bar + depth pill below it."""
        scale = 2
        bw = max(18, int(w))
        cw = max(bw, 40)
        pill_h = 22
        gap = 4
        bh = max(60, int(h))
        ch = bh + gap + pill_h

        W, H = cw * scale, ch * scale
        BW, BH = bw * scale, bh * scale
        bx0 = (W - BW) // 2
        im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im)
        rad = max(6, int(BW * 0.24))
        pad = 2

        # Build rounded mask for the vertical bar
        mask = Image.new("L", (BW, BH), 0)
        ImageDraw.Draw(mask).rounded_rectangle([pad, pad, BW - pad - 1, BH - pad - 1], radius=rad, fill=255)

        fill_im = Image.new("RGBA", (BW, BH), (56, 53, 49, 242))
        fdr = ImageDraw.Draw(fill_im)
        pct = max(0.0, min(100.0, float(win_pct)))
        inner_h = BH - 2 * pad
        white_h = int(round(inner_h * pct / 100.0))
        if white_h > 0:
            if flipped:
                fdr.rectangle([pad, pad, BW - pad - 1, pad + white_h], fill=(242, 242, 242, 248))
            else:
                fdr.rectangle([pad, BH - pad - white_h, BW - pad - 1, BH - pad - 1], fill=(242, 242, 242, 248))
        # Subtle 50% equal center tick
        mid_y = BH // 2
        fdr.line([(pad + 4, mid_y), (BW - pad - 5, mid_y)], fill=(130, 128, 125, 145), width=2)

        im.paste(fill_im, (bx0, 0), mask)
        dr.rounded_rectangle([bx0 + pad, pad, bx0 + BW - pad - 1, BH - pad - 1], radius=rad, outline=(20, 19, 24, 225), width=2)

        # Score label on the winning side's end
        txt = str(label or "")
        if txt:
            white_better = pct >= 50.0
            at_top = (white_better == bool(flipped))
            txt_col = (34, 34, 34, 255) if white_better else (244, 244, 244, 255)
            fsize = max(14, int(BW * (0.34 if len(txt) <= 3 else 0.27)))
            font = _bar_font(fsize)
            bbox = dr.textbbox((0, 0), txt, font=font)
            tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
            tx = bx0 + (BW - tw) / 2.0 - bbox[0]
            ty = (pad + 10 - bbox[1]) if at_top else (BH - pad - 10 - th - bbox[1])
            dr.text((tx, ty), txt, fill=txt_col, font=font)

        # Depth badge pill right below the eval bar
        py0 = BH + gap * scale
        py1 = H - pad - 1
        d_txt = f"d{int(depth)}" if depth and int(depth) > 0 else "d–"
        border_col = (63, 214, 102, 215) if depth_done else (74, 70, 88, 220)
        d_col = (128, 242, 154, 255) if depth_done else (232, 231, 240, 255)
        dr.rounded_rectangle([pad, py0, W - pad - 1, py1], radius=10, fill=(24, 23, 30, 238), outline=border_col, width=2)
        dfont = _bar_font(22)
        db = dr.textbbox((0, 0), d_txt, font=dfont)
        dtw, dth = db[2] - db[0], db[3] - db[1]
        dtx = (W - dtw) / 2.0 - db[0]
        dty = py0 + ((py1 - py0) - dth) / 2.0 - db[1]
        dr.text((dtx, dty), d_txt, fill=d_col, font=dfont)

        return im.reduce(scale)


    class ArrowOverlay:
        def __init__(self):
            self._lock = threading.Lock()
            self._state = {
                "enabled": False, "hwnd": 0, "box": None, "arrows": [],
                "shareable": False, "evalbar": None, "ver": 0,
            }
            self._rendered_ver = -1
            self._rendered_size = (0, 0)
            self._last_rect = None
            self._bar_rendered_key = None
            self._bar_last_rect = None
            self._bar_visible = False
            self._applied_shareable = None
            self._visible = False
            self._hwnd = None
            self._bar_hwnd = None
            self._thread = None
            self._ready = threading.Event()
            self._aff_ev = threading.Event()
            self._aff_val = WDA_EXCLUDEFROMCAPTURE
            self._wndproc_ref = None

        def _ensure_started(self):
            if self._thread is not None and self._thread.is_alive():
                return
            self._ready.clear()
            self._thread = threading.Thread(target=self._run, name="ChessLensOverlay", daemon=True)
            self._thread.start()
            self._ready.wait(2.0)

        def update(self, enabled, target_hwnd=0, box=None, arrows=None, shareable=False, evalbar=None):
            enabled = bool(enabled)
            if enabled:
                self._ensure_started()
            with self._lock:
                self._state["enabled"] = enabled
                self._state["hwnd"] = int(target_hwnd or 0)
                self._state["box"] = tuple(float(v) for v in box) if box and len(box) == 4 else None
                self._state["arrows"] = list(arrows or [])
                self._state["shareable"] = bool(shareable)
                self._state["evalbar"] = dict(evalbar) if isinstance(evalbar, dict) else None
                self._state["ver"] += 1
            if self._hwnd:
                user32.PostMessageW(self._hwnd, WM_APP_SYNC, 0, 0)

        def hide(self):
            self.update(False)

        def in_capture(self):
            """True when arrows are on screen AND visible to screen capture (screen-share mode),
            i.e. a screen grab of the board would contain our own arrows."""
            return bool(self._hwnd and (self._visible or self._bar_visible) and self._applied_shareable)

        def _set_affinity_sync(self, val):
            if not self._hwnd:
                return
            self._aff_val = val
            self._aff_ev.clear()
            user32.PostMessageW(self._hwnd, WM_APP_AFFINITY, 0, 0)
            self._aff_ev.wait(0.2)

        @contextlib.contextmanager
        def hidden_from_capture(self):
            """Briefly exclude the shareable overlay from capture on its owning thread (invisible on monitor)."""
            if not self._hwnd:
                yield
                return
            self._set_affinity_sync(WDA_EXCLUDEFROMCAPTURE)
            try:
                try:
                    dwmapi.DwmFlush()
                    dwmapi.DwmFlush()
                except Exception:
                    time.sleep(0.035)
                yield
            finally:
                with self._lock:
                    share = self._state["shareable"]
                self._applied_shareable = share
                self._set_affinity_sync(0 if share else WDA_EXCLUDEFROMCAPTURE)

        def shutdown(self):
            if self._hwnd:
                user32.PostMessageW(self._hwnd, WM_APP_QUIT, 0, 0)

        def _board_visible(self, target_hwnd, bx, by, bw, bh):
            # Show overlay if target window is visible at board center or at least 2 corners
            pts = [
                (bx + bw * 0.5, by + bh * 0.5),
                (bx + bw * 0.15, by + bh * 0.15),
                (bx + bw * 0.85, by + bh * 0.15),
                (bx + bw * 0.15, by + bh * 0.85),
                (bx + bw * 0.85, by + bh * 0.85),
            ]
            hits = 0
            for px, py in pts:
                hit = user32.WindowFromPoint(wintypes.POINT(int(px), int(py)))
                if not hit:
                    continue
                root = user32.GetAncestor(hit, 2)
                if root == target_hwnd or hit == target_hwnd:
                    hits += 1
            return hits >= 2

        def _blit(self, x, y, w, h, im, target_hwnd=None):
            hwnd = target_hwnd or self._hwnd
            bgra = _to_premultiplied_bgra(im)
            screen_dc = user32.GetDC(None)
            mem_dc = gdi32.CreateCompatibleDC(screen_dc)
            bmi = BITMAPINFOHEADER(ctypes.sizeof(BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
            bits = ctypes.c_void_p()
            bmp = gdi32.CreateDIBSection(mem_dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            old = gdi32.SelectObject(mem_dc, bmp)
            try:
                ctypes.memmove(bits, bgra, len(bgra))
                pt_dst = wintypes.POINT(x, y)
                sz = SIZE(w, h)
                pt_src = wintypes.POINT(0, 0)
                blend = BLENDFUNCTION(0, 0, 255, 1)
                user32.UpdateLayeredWindow(
                    hwnd, screen_dc, ctypes.byref(pt_dst), ctypes.byref(sz),
                    mem_dc, ctypes.byref(pt_src), 0, ctypes.byref(blend), ULW_ALPHA,
                )
            finally:
                gdi32.SelectObject(mem_dc, old)
                gdi32.DeleteObject(bmp)
                gdi32.DeleteDC(mem_dc)
                user32.ReleaseDC(None, screen_dc)

        def _hide_arrows(self):
            if self._visible and self._hwnd:
                user32.ShowWindow(self._hwnd, SW_HIDE)
                self._visible = False
                self._last_rect = None

        def _hide_bar(self):
            if self._bar_visible and self._bar_hwnd:
                user32.ShowWindow(self._bar_hwnd, SW_HIDE)
                self._bar_visible = False
                self._bar_last_rect = None

        def _monitor_work_rect(self, target_hwnd):
            hmon = user32.MonitorFromWindow(wintypes.HWND(target_hwnd), 2)  # MONITOR_DEFAULTTONEAREST
            if hmon:
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                    rc = mi.rcWork
                    return rc.left, rc.top, rc.right, rc.bottom
            return 0, 0, 1920, 1080

        def _sync_bar(self, st, bx, by, bw, bh):
            eb = st.get("evalbar")
            if not self._bar_hwnd or not eb or not eb.get("enabled"):
                self._hide_bar()
                return
            ml, mt, mr, mb = self._monitor_work_rect(st["hwnd"])
            mw, mh = max(100, mr - ml), max(100, mb - mt)
            anchor = eb.get("anchor", "screen_left")
            ew = max(18, min(64, int(eb.get("width", 28))))
            h_pct = max(25.0, min(95.0, float(eb.get("hPct", 70))))
            off_x = int(eb.get("x", 14))
            y_pct = max(0.0, min(100.0, float(eb.get("y", 50))))

            if anchor == "board_left":
                eh = max(80, int(round(bh * h_pct / 100.0)))
                ex = bx - ew - off_x
                ey = by + int(round((bh - eh) * y_pct / 100.0))
            elif anchor == "board_right":
                eh = max(80, int(round(bh * h_pct / 100.0)))
                ex = bx + bw + off_x
                ey = by + int(round((bh - eh) * y_pct / 100.0))
            elif anchor == "screen_right":
                eh = max(80, int(round(mh * h_pct / 100.0)))
                ex = mr - ew - off_x
                ey = mt + int(round((mh - eh) * y_pct / 100.0))
            else:  # screen_left
                eh = max(80, int(round(mh * h_pct / 100.0)))
                ex = ml + off_x
                ey = mt + int(round((mh - eh) * y_pct / 100.0))

            cw = max(ew, 40)
            ch = eh + 26
            ex = max(ml, min(mr - cw, ex - (cw - ew) // 2))
            ey = max(mt, min(mb - ch, ey))
            rect = (ex, ey, cw, ch)
            win_pct = round(float(eb.get("win", 50.0)), 1)
            label = str(eb.get("label", "0.0"))
            flipped = bool(eb.get("flipped", False))
            depth = int(eb.get("depth", 0) or 0)
            depth_done = bool(eb.get("depthDone", False))
            bar_key = (ew, eh, win_pct, label, flipped, depth, depth_done)
            if bar_key != self._bar_rendered_key:
                im = render_evalbar_image(ew, eh, win_pct, label, flipped, depth=depth, depth_done=depth_done)
                self._blit(ex, ey, cw, ch, im, target_hwnd=self._bar_hwnd)
                self._bar_rendered_key = bar_key
                self._bar_last_rect = rect
            elif rect != self._bar_last_rect:
                user32.SetWindowPos(self._bar_hwnd, HWND_TOPMOST, ex, ey, cw, ch, SWP_NOACTIVATE)
                self._bar_last_rect = rect
            if not self._bar_visible:
                user32.ShowWindow(self._bar_hwnd, SW_SHOWNOACTIVATE)
                user32.SetWindowPos(self._bar_hwnd, HWND_TOPMOST, ex, ey, cw, ch, SWP_NOACTIVATE | SWP_SHOWWINDOW)
                self._bar_visible = True

        def _sync(self):
            with self._lock:
                st = dict(self._state)
            if self._hwnd and st["shareable"] != self._applied_shareable:
                aff = 0 if st["shareable"] else WDA_EXCLUDEFROMCAPTURE
                user32.SetWindowDisplayAffinity(self._hwnd, aff)
                if self._bar_hwnd:
                    user32.SetWindowDisplayAffinity(self._bar_hwnd, aff)
                self._applied_shareable = st["shareable"]
            has_bar = bool(st.get("evalbar") and st["evalbar"].get("enabled"))
            if not st["enabled"] or not st["hwnd"] or not st["box"] or (not st["arrows"] and not has_bar):
                self._hide_arrows()
                self._hide_bar()
                return
            th = wintypes.HWND(st["hwnd"])
            if not user32.IsWindow(th) or user32.IsIconic(th):
                self._hide_arrows()
                self._hide_bar()
                return
            r = wintypes.RECT()
            user32.GetWindowRect(th, ctypes.byref(r))
            ww, wh = r.right - r.left, r.bottom - r.top
            if ww <= 0 or wh <= 0:
                return
            fx, fy, fw, fh = st["box"]
            bx = int(round(r.left + fx * ww))
            by = int(round(r.top + fy * wh))
            bw = max(16, int(round(fw * ww)))
            bh = max(16, int(round(fh * wh)))
            if not self._board_visible(st["hwnd"], bx, by, bw, bh):
                self._hide_arrows()
                self._hide_bar()
                return
            if st["arrows"]:
                rect = (bx, by, bw, bh)
                need_draw = (st["ver"] != self._rendered_ver) or ((bw, bh) != self._rendered_size)
                if need_draw:
                    im = render_arrows_image(bw, bh, st["arrows"])
                    self._blit(bx, by, bw, bh, im)
                    self._rendered_ver = st["ver"]
                    self._rendered_size = (bw, bh)
                    self._last_rect = rect
                elif rect != self._last_rect:
                    user32.SetWindowPos(self._hwnd, HWND_TOPMOST, bx, by, bw, bh, SWP_NOACTIVATE)
                    self._last_rect = rect
                if not self._visible:
                    user32.ShowWindow(self._hwnd, SW_SHOWNOACTIVATE)
                    user32.SetWindowPos(self._hwnd, HWND_TOPMOST, bx, by, bw, bh, SWP_NOACTIVATE | SWP_SHOWWINDOW)
                    self._visible = True
            else:
                self._hide_arrows()
            self._sync_bar(st, bx, by, bw, bh)

        def _run(self):
            hinst = kernel32.GetModuleHandleW(None)
            cls_name = "ChessLensOverlayWnd"

            def wndproc(hwnd, msg, wp, lp):
                if hwnd == self._hwnd:
                    if msg == WM_APP_SYNC or msg == WM_TIMER:
                        try:
                            self._sync()
                        except Exception:
                            pass
                        return 0
                    if msg == WM_APP_AFFINITY:
                        user32.SetWindowDisplayAffinity(hwnd, self._aff_val)
                        if self._bar_hwnd:
                            user32.SetWindowDisplayAffinity(self._bar_hwnd, self._aff_val)
                        self._aff_ev.set()
                        return 0
                    if msg == WM_APP_QUIT:
                        user32.KillTimer(hwnd, TIMER_ID)
                        if self._bar_hwnd:
                            user32.DestroyWindow(self._bar_hwnd)
                            self._bar_hwnd = None
                        user32.DestroyWindow(hwnd)
                        user32.PostQuitMessage(0)
                        return 0
                return user32.DefWindowProcW(hwnd, msg, wp, lp)

            self._wndproc_ref = WNDPROC(wndproc)
            wc = WNDCLASSEXW()
            wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
            wc.lpfnWndProc = self._wndproc_ref
            wc.hInstance = hinst
            wc.lpszClassName = cls_name
            user32.RegisterClassExW(ctypes.byref(wc))

            ex = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            hwnd = user32.CreateWindowExW(ex, cls_name, "ChessLensOverlay", WS_POPUP, 0, 0, 10, 10, None, None, hinst, None)
            bar_hwnd = user32.CreateWindowExW(ex, cls_name, "ChessLensEvalBar", WS_POPUP, 0, 0, 10, 10, None, None, hinst, None)
            self._hwnd = hwnd
            self._bar_hwnd = bar_hwnd
            if hwnd:
                # Exclude overlay from BitBlt / screen capture so auto-recapture only sees the real board!
                user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
                if bar_hwnd:
                    user32.SetWindowDisplayAffinity(bar_hwnd, WDA_EXCLUDEFROMCAPTURE)
                user32.SetTimer(hwnd, TIMER_ID, 120, None)
            self._ready.set()
            if not hwnd:
                return
            msg = wintypes.MSG()
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
            self._hwnd = None
            self._bar_hwnd = None


    OVERLAY = ArrowOverlay()
else:
    class _DummyOverlay:
        def update(self, *a, **kw):
            pass

        def hide(self):
            pass

        def in_capture(self):
            return False

        def shutdown(self):
            pass

    OVERLAY = _DummyOverlay()
