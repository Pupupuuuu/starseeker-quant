[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [switch]$Archive,
    [string]$PackageManifest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

if ($env:OS -ne 'Windows_NT') {
    throw 'This script builds the Windows x64 desktop app on Windows.'
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$backend = Join-Path $projectRoot 'backend'
$frontend = Join-Path $projectRoot 'frontend'
$packageFile = if ($PackageManifest) { (Resolve-Path -LiteralPath $PackageManifest).Path }
    else { Join-Path $PSScriptRoot 'package.json' }
$package = Get-Content -LiteralPath $packageFile -Raw | ConvertFrom-Json
$electronVersion = '45.5.0'
$electronHash = '20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd'
$pythonVersion = '3.14.7'
$appName = 'StarSeeker Quant'
if ($package.devDependencies.electron -cne $electronVersion) {
    throw 'Update the pinned Electron version and official Windows x64 checksum together.'
}

if (-not $OutputDirectory) {
    $versionDirectory = Join-Path (Join-Path $projectRoot 'dist') $package.version
    $OutputDirectory = Join-Path $versionDirectory $appName
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$outputParent = Split-Path -Parent $output
$zipOutput = Join-Path $outputParent ("StarSeeker-Quant-{0}-windows-x64.zip" -f $package.version)
if ((Test-Path -LiteralPath $output) -or ($Archive -and (Test-Path -LiteralPath $zipOutput))) {
    throw "The package destination already exists. Use a new -OutputDirectory or move the previous build first: $output"
}

$uv = (Get-Command uv -CommandType Application | Select-Object -First 1).Source
$nodePackageManager = (Get-Content -LiteralPath (Join-Path $frontend 'package.json') -Raw | ConvertFrom-Json).packageManager
$pnpm = Get-Command pnpm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$pnpmPrefix = @()
if ($pnpm -and ((& $pnpm.Source --version | Out-String).Trim() -eq ($nodePackageManager -replace '^pnpm@', ''))) {
    $pnpmCommand = $pnpm.Source
} else {
    $pnpmCommand = (Get-Command npm.cmd -CommandType Application | Select-Object -First 1).Source
    $pnpmPrefix = @('exec', '--yes', "--package=$nodePackageManager", '--', 'pnpm')
}

function Invoke-BuildCommand {
    param([string]$Executable, [string[]]$Arguments, [string]$Directory)
    Push-Location -LiteralPath $Directory
    try {
        & $Executable @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "Build command failed ($LASTEXITCODE): $Executable $($Arguments -join ' ')"
        }
    } finally {
        Pop-Location
    }
}

function Get-ElectronArchive {
    param([string]$Directory, [string]$Scratch)
    $archiveName = "electron-v$electronVersion-win32-x64.zip"
    $archive = Join-Path $Directory $archiveName
    if ((Test-Path -LiteralPath $archive -PathType Leaf) -and
        ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -eq $electronHash)) {
        return $archive
    }

    $download = Join-Path $Scratch $archiveName
    $curl = (Get-Command curl.exe -CommandType Application).Source
    $origins = @(
        "https://github.com/electron/electron/releases/download/v$electronVersion",
        "https://cdn.npmmirror.com/binaries/electron/v$electronVersion"
    )
    foreach ($origin in $origins) {
        Write-Host "Downloading Electron $electronVersion from $origin"
        & $curl --fail --location --silent --show-error --connect-timeout 12 --max-time 180 --output $download "$origin/$archiveName"
        if ($LASTEXITCODE -eq 0 -and ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -eq $electronHash)) {
            Move-Item -LiteralPath $download -Destination $archive -Force
            return $archive
        }
    }
    throw 'Unable to download the Windows x64 Electron archive with its pinned SHA-256 checksum.'
}

$cache = Join-Path (Join-Path $projectRoot '.cache') 'desktop-build'
New-Item -ItemType Directory -Path $cache, $outputParent -Force | Out-Null
$scratch = Join-Path $cache ([Guid]::NewGuid().ToString('n'))
# 缩短 Windows 打包临时路径，为第三方许可证目录保留空间。
$stagingName = '.ss-' + [IO.Path]::GetRandomFileName()
$staging = Join-Path $outputParent $stagingName
New-Item -ItemType Directory -Path $scratch, $staging | Out-Null
try {
    $electronArchive = Get-ElectronArchive -Directory $cache -Scratch $scratch

    Write-Host 'Building frontend from pnpm-lock.yaml'
    Invoke-BuildCommand $pnpmCommand ($pnpmPrefix + @('install', '--frozen-lockfile')) $frontend
    Invoke-BuildCommand $pnpmCommand ($pnpmPrefix + @('build')) $frontend

    Write-Host 'Packaging backend from uv.lock'
    $requirements = Join-Path $scratch 'backend-requirements.txt'
    $toolRequirements = Join-Path $PSScriptRoot 'pyinstaller-requirements.txt'
    $venv = Join-Path $scratch 'venv'
    $python = Join-Path $venv 'Scripts/python.exe'
    Invoke-BuildCommand $uv @('export', '--locked', '--no-dev', '--no-emit-project', '--no-header', '--quiet', '--output-file', $requirements) $backend
    Invoke-BuildCommand $uv @('venv', '--python', $pythonVersion, $venv) $backend
    Invoke-BuildCommand $uv @('pip', 'sync', '--require-hashes', '--link-mode', 'copy', '--python', $python, $requirements, $toolRequirements) $backend
    Invoke-BuildCommand $python @('-c', "import platform; assert platform.machine() == 'AMD64', 'The package requires Windows x64 Python.'") $backend

    Write-Host 'Building the bundled example market library'
    $demoArchive = Join-Path $projectRoot 'examples/market-data/sample-market-data.zip'
    $demoSeed = Join-Path $scratch 'market-data'
    Invoke-BuildCommand $python @('-X', 'utf8', (Join-Path $PSScriptRoot 'build_demo_market.py'), $demoArchive, $demoSeed) $projectRoot

    $frozenRoot = Join-Path $scratch 'frozen'
    Invoke-BuildCommand $python @(
        '-m', 'PyInstaller', '--noconfirm', '--onedir', '--noupx', '--name', 'StarSeekerServer',
        '--distpath', $frozenRoot, '--workpath', (Join-Path $scratch 'work'), '--specpath', $scratch,
        '--copy-metadata', 'duckdb', '--copy-metadata', 'opentelemetry-api',
        (Join-Path $backend 'desktop_server.py')
    ) $backend

    Write-Host 'Assembling portable app'
    Expand-Archive -LiteralPath $electronArchive -DestinationPath $staging
    $defaultApp = Join-Path $staging 'resources/default_app.asar'
    if (Test-Path -LiteralPath $defaultApp -PathType Leaf) {
        Remove-Item -LiteralPath $defaultApp
    }
    Rename-Item -LiteralPath (Join-Path $staging 'electron.exe') -NewName "$appName.exe"
    Copy-Item -LiteralPath (Join-Path $projectRoot 'LICENSE') -Destination (Join-Path $staging 'LICENSE.StarSeeker-Quant.txt')
    Invoke-BuildCommand $python @(
        '-X', 'utf8', (Join-Path $PSScriptRoot 'collect_dependency_licenses.py'),
        $frontend, $requirements, (Join-Path $staging 'third-party-licenses')
    ) $projectRoot
    $desktopApp = Join-Path $staging 'resources/app'
    New-Item -ItemType Directory -Path $desktopApp | Out-Null
    Copy-Item -LiteralPath $packageFile -Destination (Join-Path $desktopApp 'package.json')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'main.cjs') -Destination $desktopApp
    Copy-Item -LiteralPath (Join-Path $frontend 'dist') -Destination (Join-Path $desktopApp 'frontend') -Recurse
    Copy-Item -LiteralPath (Join-Path $frozenRoot 'StarSeekerServer') -Destination (Join-Path $desktopApp 'backend') -Recurse
    $desktopExamples = Join-Path $desktopApp 'examples'
    New-Item -ItemType Directory -Path $desktopExamples | Out-Null
    Copy-Item -LiteralPath $demoSeed -Destination $desktopExamples -Recurse

    $resolvedStaging = (Resolve-Path -LiteralPath $staging).ProviderPath
    $resolvedOutputParent = (Resolve-Path -LiteralPath $outputParent).ProviderPath
    if ((Split-Path -Parent $resolvedStaging) -ne $resolvedOutputParent -or
        (Get-Item -LiteralPath $resolvedStaging).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
        (Test-Path -LiteralPath $output)) {
        throw "Refusing to move package into an unexpected destination: $output"
    }
    Move-Item -LiteralPath $resolvedStaging -Destination (Join-Path $resolvedOutputParent (Split-Path -Leaf $output))
    Write-Host "Desktop app: $output\$appName.exe"
    if ($Archive) {
        # Use the output folder as the only archive root so relative runtime paths survive extraction.
        $tempZip = Join-Path $outputParent "$stagingName.zip"
        $tar = (Get-Command tar.exe -CommandType Application).Source
        Invoke-BuildCommand $tar @('-a', '-c', '-f', $tempZip, '-C', $outputParent, (Split-Path -Leaf $output)) $projectRoot
        Move-Item -LiteralPath $tempZip -Destination $zipOutput
        Write-Host "Archive: $zipOutput"
        Get-FileHash -LiteralPath $zipOutput -Algorithm SHA256
    }
} finally {
    foreach ($artifact in @(@($scratch, $cache), @($staging, $outputParent))) {
        $candidate, $expectedParent = $artifact
        if (Test-Path -LiteralPath $candidate -PathType Container) {
            $resolved = (Resolve-Path -LiteralPath $candidate).ProviderPath
            $parent = (Resolve-Path -LiteralPath $expectedParent).ProviderPath
            if ((Split-Path -Parent $resolved) -ne $parent -or
                (Get-Item -LiteralPath $resolved).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
                throw "Refusing to clean up unexpected build directory: $resolved"
            }
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}
