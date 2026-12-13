param(
  [string]$RustHome = "F:\tools\rust",
  [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) { $OutputDir = Join-Path $repo "bin" }
$cargoHome = Join-Path $RustHome "cargo"
$rustupHome = Join-Path $RustHome "rustup"
$cargo = Join-Path $cargoHome "bin\cargo.exe"
$rustLld = Join-Path $rustupHome "toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\rust-lld.exe"
if (-not (Test-Path -LiteralPath $cargo)) { throw "cargo not found: $cargo" }
if (-not (Test-Path -LiteralPath $rustLld)) { throw "rust-lld not found: $rustLld" }

$env:RUSTUP_HOME = $rustupHome
$env:CARGO_HOME = $cargoHome
$env:RUSTFLAGS = "-C linker=$rustLld"
& $cargo build --release --manifest-path (Join-Path $repo "native\agent-link-ensure\Cargo.toml")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
Copy-Item -LiteralPath (Join-Path $repo "native\agent-link-ensure\target\release\agent-link-ensure.exe") -Destination (Join-Path $OutputDir "agent-link-ensure.exe") -Force
Write-Output ("BUILT " + (Join-Path $OutputDir "agent-link-ensure.exe"))
