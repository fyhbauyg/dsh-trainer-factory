# build-template.ps1 -- BUILD-TIME ONLY. Compiles the runtime-config trainer template.
#
# The generation-time path (native/generators/exe.js) never calls this script and never
# calls csc: it only copies trainer-template.exe and writes <stem>.tfcfg.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File native/assets/build-template.ps1
# Output:
#   native/assets/trainer-template.exe  (+ sha256 and csc version printed)
#
# Re-run only after editing src/TrainerTemplateRuntime.cs, then update the sha256 in
# native/assets/README.md.
#
# NOTE: keep this file ASCII-only -- Windows PowerShell 5.1 reads BOM-less files as ANSI
# and non-ASCII text breaks the parser.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $here 'src\TrainerTemplateRuntime.cs'
$out = Join-Path $here 'trainer-template.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) { throw "csc.exe not found: $csc (needs .NET Framework 4.x)" }
if (-not (Test-Path $src)) { throw "source not found: $src" }

Write-Host "[build] csc = $csc"
$version = (& $csc 2>&1 | Select-Object -First 1)
Write-Host "[build] $version"
Write-Host "[build] compiling $src -> $out"
# /target:winexe：用户双击时**不要黑控制台窗口**；诊断走同目录 <stem>.log
# WinForms 训练器窗口：需要 System.Windows.Forms / System.Drawing
& $csc /nologo /target:winexe /platform:anycpu /optimize+ "/out:$out" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll $src
if ($LASTEXITCODE -ne 0) { throw "csc failed: exit=$LASTEXITCODE" }

$hash = (Get-FileHash -Algorithm SHA256 -Path $out).Hash.ToLower()
$size = (Get-Item $out).Length
Write-Host "[build] OK  size=$size bytes"
Write-Host "[build] sha256=$hash"
Write-Host "[build] build-time artifact only: runtime copies it, never compiles."
