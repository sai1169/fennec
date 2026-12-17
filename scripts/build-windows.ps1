# Build Fennec for Windows 10 / 11 (x64) locally on any Windows machine
# Prerequisites: Node.js 20+, Rust (rustup MSVC toolchain), WebView2 (pre-installed on Win 11)
$ErrorActionPreference = "Stop"

Write-Host "==> Installing workspace dependencies..." -ForegroundColor Cyan
npm ci

Write-Host "==> Building Fennec Web UI..." -ForegroundColor Cyan
npm run build:web

Write-Host "==> Building Fennec Windows NSIS installer..." -ForegroundColor Cyan
Push-Location "apps/desktop"
..\..\node_modules\.bin\tauri.cmd build --config src-tauri/tauri.windows.conf.json
Pop-Location

New-Item -ItemType Directory -Force -Path "releases" | Out-Null
$nsisExe = Get-ChildItem "apps/desktop/src-tauri/target/release/bundle/nsis/*-setup.exe" | Select-Object -First 1
if ($nsisExe) {
    Copy-Item $nsisExe.FullName "releases/Fennec-Windows-Setup.exe" -Force
    Write-Host "==> Ready: releases/Fennec-Windows-Setup.exe" -ForegroundColor Green
} else {
    Write-Error "NSIS installer not found in target/release/bundle/nsis/"
}
