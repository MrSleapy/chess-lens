$ErrorActionPreference = "Stop"

$Repo = "MrSleapy/chess-lens"
$Branch = "main"
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Chess Lens"
$TempDir = Join-Path $env:TEMP ("chess-lens-install-" + [guid]::NewGuid().ToString("N"))

Write-Host "==> Installing Chess Lens..." -ForegroundColor Green

# 1) Find Python
$PyCmd = $null
if (Get-Command python -ErrorAction SilentlyContinue) {
    $PyCmd = "python"
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
    $PyCmd = "py"
} else {
    Write-Host "Python 3 is required. Installing via winget..." -ForegroundColor Yellow
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        winget install --id Python.Python.3.12 -e --source winget --accept-package-agreements --accept-source-agreements
        Write-Host "Python installed. Please reopen PowerShell and run this command again." -ForegroundColor Cyan
        return
    }
    throw "Python 3 not found. Install it from https://www.python.org/downloads/ (check 'Add python.exe to PATH') and rerun."
}

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    # 2) Download repository zip
    $ZipPath = Join-Path $TempDir "repo.zip"
    Write-Host "==> Downloading Chess Lens from GitHub ($Repo)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "https://github.com/$Repo/archive/refs/heads/$Branch.zip" -OutFile $ZipPath -UseBasicParsing
    Expand-Archive -Path $ZipPath -DestinationPath $TempDir -Force

    $Extracted = Get-ChildItem -Path $TempDir -Directory | Select-Object -First 1
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

    # Copy files while preserving any existing Stockfish binary
    Get-ChildItem -Path $Extracted.FullName -Force | ForEach-Object {
        if ($_.Name -eq "engine") {
            New-Item -ItemType Directory -Path (Join-Path $InstallDir "engine") -Force | Out-Null
        } else {
            Copy-Item -Path $_.FullName -Destination $InstallDir -Recurse -Force
        }
    }

    # 3) Install Python dependencies
    Write-Host "==> Installing Python packages (python-chess, pywebview, pillow)..." -ForegroundColor Cyan
    & $PyCmd -m pip install --upgrade --quiet python-chess pywebview pillow

    # 4) Download latest official Stockfish for Windows if missing
    $SfExe = Join-Path $InstallDir "engine\stockfish.exe"
    if (-not (Test-Path $SfExe)) {
        Write-Host "==> Downloading latest Stockfish..." -ForegroundColor Cyan
        $Headers = @{ "User-Agent" = "ChessLens-Installer" }
        $Rel = Invoke-RestMethod -Uri "https://api.github.com/repos/official-stockfish/Stockfish/releases/latest" -Headers $Headers
        $Asset = $Rel.assets | Where-Object { $_.name -like "*windows-x86-64-universal*.zip" } | Select-Object -First 1
        if (-not $Asset) { $Asset = $Rel.assets | Where-Object { $_.name -like "*windows-x86-64-avx2*.zip" } | Select-Object -First 1 }
        if (-not $Asset) { $Asset = $Rel.assets | Where-Object { $_.name -like "*windows-x86-64*.zip" } | Select-Object -First 1 }
        if (-not $Asset) { throw "Could not find a Windows Stockfish release asset." }

        $SfZip = Join-Path $TempDir "stockfish.zip"
        $SfExtract = Join-Path $TempDir "sf"
        Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $SfZip -UseBasicParsing
        Expand-Archive -Path $SfZip -DestinationPath $SfExtract -Force
        $FoundExe = Get-ChildItem -Path $SfExtract -Recurse -Filter "stockfish*.exe" | Select-Object -First 1
        if (-not $FoundExe) { throw "Stockfish executable not found inside archive." }
        Copy-Item -Path $FoundExe.FullName -Destination $SfExe -Force
    }

    # 5) Create Desktop shortcut
    $PyExe = (& $PyCmd -c "import sys; print(sys.executable)").Trim()
    $PywExe = Join-Path (Split-Path $PyExe) "pythonw.exe"
    if (-not (Test-Path $PywExe)) { $PywExe = $PyExe }

    $Desktop = [Environment]::GetFolderPath("Desktop")
    $ShortcutPath = Join-Path $Desktop "Chess Lens.lnk"
    $Wsh = New-Object -ComObject WScript.Shell
    $Sc = $Wsh.CreateShortcut($ShortcutPath)
    $Sc.TargetPath = $PywExe
    $Sc.Arguments = "`"$(Join-Path $InstallDir 'server.py')`""
    $Sc.WorkingDirectory = $InstallDir
    $Sc.IconLocation = Join-Path $InstallDir "icon.ico"
    $Sc.Save()

    Write-Host "==> Installed to $InstallDir" -ForegroundColor Green
    Write-Host "==> Desktop shortcut created: Chess Lens" -ForegroundColor Green
    Write-Host "==> Launching Chess Lens..." -ForegroundColor Green
    Start-Process -FilePath $PywExe -ArgumentList "`"$(Join-Path $InstallDir 'server.py')`"" -WorkingDirectory $InstallDir
} finally {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
