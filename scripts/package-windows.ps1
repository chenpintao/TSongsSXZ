$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$go = if ($env:GO_EXE) { $env:GO_EXE } else { 'go' }
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("tsongs-package-" + [guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'TSongsSXZ'
$dist = Join-Path $root 'dist'
$archive = Join-Path $dist ("TSongsSXZ-windows-x64-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.zip')
New-Item -ItemType Directory -Path $app, $dist, (Join-Path $app 'bin') -Force | Out-Null
try {
    foreach ($name in @('package.json', 'package-lock.json', 'README.md', 'start.bat', 'start-music.bat', 'views', 'web', 'scripts')) {
        Copy-Item -LiteralPath (Join-Path $root $name) -Destination $app -Recurse
    }
    New-Item -ItemType Directory -Path (Join-Path $app 'server') | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $root 'server') -File -Filter '*.js' | Copy-Item -Destination (Join-Path $app 'server')
    $submodule = Join-Path $app 'server/go-music-api'
    New-Item -ItemType Directory -Path $submodule | Out-Null
    $sourceTar = Join-Path $stage 'go-music-api.tar'
    & git -C (Join-Path $root 'server/go-music-api') archive -o $sourceTar HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Submodule source archive failed' }
    & tar -xf $sourceTar -C $submodule
    if ($LASTEXITCODE -ne 0) { throw 'Submodule source export failed' }
    Push-Location (Join-Path $root 'server/go-music-api')
    try {
        $oldWork, $oldOs, $oldArch = $env:GOWORK, $env:GOOS, $env:GOARCH
        $env:GOWORK = 'off'; $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
        & $go build -o (Join-Path $app 'bin/go-music-api.exe') .
        if ($LASTEXITCODE -ne 0) { throw 'Go build failed' }
    } finally {
        $env:GOWORK, $env:GOOS, $env:GOARCH = $oldWork, $oldOs, $oldArch
        Pop-Location
    }
    Push-Location $app
    try {
        & npm.cmd ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
    } finally { Pop-Location }
    Copy-Item -LiteralPath (Join-Path $root 'scripts/DEPLOY-WINDOWS.md') -Destination (Join-Path $app 'DEPLOY-WINDOWS.md')
    Compress-Archive -Path $app -DestinationPath $archive -CompressionLevel Optimal
    Write-Host "Package: $archive"
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
