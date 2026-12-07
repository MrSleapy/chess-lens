# Chess Lens

Desktop chess analysis app powered by Stockfish with live app board capture, auto-recapture, game review, and optional auto-move.

## Quick Install (Windows PowerShell)

```powershell
irm https://raw.githubusercontent.com/MrSleapy/chess-lens/main/install.ps1 | iex
```

This downloads Chess Lens to `%LOCALAPPDATA%\Programs\Chess Lens`, installs Python dependencies (`python-chess`, `pywebview`, `pillow`), fetches the latest official Windows Stockfish binary, creates a Desktop shortcut, and launches the app.

## Manual Run

```powershell
pip install -r requirements.txt
# Put stockfish.exe in engine/
pythonw server.py
```
