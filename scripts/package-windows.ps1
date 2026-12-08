param(
    [string]$ServerIp = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$go = if ($env:GO_EXE) { $env:GO_EXE } else { 'go' }
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("tsongs-package-" + [guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'TSongsSXZ'
$dist = Join-Path $root 'dist'
$nodeDir = Join-Path $root 'dependencies/nodejs-win-x64'
$node = Join-Path $nodeDir 'node.exe'
if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath (Join-Path $nodeDir 'LICENSE'))) { throw 'Node.js x64 runtime or LICENSE missing in dependencies/nodejs-win-x64' }
$nodeInfo = & $node -p "JSON.stringify({arch:process.arch,major:Number(process.versions.node.split('.')[0])})" | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $nodeInfo.arch -ne 'x64' -or $nodeInfo.major -lt 22) { throw 'Node.js runtime must be x64 and support node:sqlite (Node.js 22.5 or newer)' }
& $node -e "require('node:sqlite')" 2>$null
if ($LASTEXITCODE -ne 0) { throw 'Bundled Node.js lacks node:sqlite support' }
$archive = Join-Path $dist ("TSongsSXZ-windows-x64-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.zip')
New-Item -ItemType Directory -Path $app, $dist, (Join-Path $app 'bin') -Force | Out-Null
try {
    foreach ($name in @('package.json', 'package-lock.json', 'README.md', 'start.bat', 'start-music.bat', 'views', 'web', 'scripts')) {
        Copy-Item -LiteralPath (Join-Path $root $name) -Destination $app -Recurse
    }
    if (-not $ServerIp) {
        $ServerIp = Read-Host '请输入部署服务器 IP 或地址（如 192.168.1.50）'
    }
    if (-not $ServerIp) { throw '未填写服务器 IP，已取消打包' }
    $origin = (& $node (Join-Path $root 'scripts/set-server-ip.js') $ServerIp --root $app --note).Trim()
    if ($LASTEXITCODE -ne 0) { throw '设置部署服务器地址失败' }
    Write-Host "Server address: $origin"
    New-Item -ItemType Directory -Path (Join-Path $app 'dependencies') -Force | Out-Null
    Copy-Item -LiteralPath $nodeDir -Destination (Join-Path $app 'dependencies') -Recurse
    New-Item -ItemType Directory -Path (Join-Path $app 'server') | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $root 'server') -File -Filter '*.js' | Copy-Item -Destination (Join-Path $app 'server')
    $submodule = Join-Path $app 'server/go-music-api'
    New-Item -ItemType Directory -Path $submodule | Out-Null
    $sourceRoot = Join-Path $root 'server/go-music-api'
    if (-not (Test-Path (Join-Path $sourceRoot 'vendor/modules.txt'))) { throw 'Go vendor dependencies missing; run go mod vendor first' }
    Get-ChildItem -LiteralPath $sourceRoot -Force | Where-Object { $_.Name -notin @('.git', 'cookies.json', 'downloads') } | Copy-Item -Destination $submodule -Recurse
    Push-Location (Join-Path $root 'server/go-music-api')
    try {
        $oldWork, $oldOs, $oldArch = $env:GOWORK, $env:GOOS, $env:GOARCH
        $env:GOWORK = 'off'; $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
        & $go build -buildvcs=false -mod=vendor -o (Join-Path $app 'bin/tsongs-managed-music.exe') .
        if ($LASTEXITCODE -ne 0) { throw 'Go build failed' }
    } finally {
        $env:GOWORK, $env:GOOS, $env:GOARCH = $oldWork, $oldOs, $oldArch
        Pop-Location
    }
    $base = Get-Content -Raw -Encoding UTF8 (Join-Path $sourceRoot 'TSR-BASE.json') | ConvertFrom-Json
    @{ commit = $base.commit; modified = $base.modified; builtAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $app 'bin/tsongs-managed-music.json')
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
