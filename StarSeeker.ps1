[CmdletBinding()]
param (
    [ValidateSet('start', 'stop')]
    [string]$Action = 'start',
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$FrontendRoot = Join-Path $ProjectRoot 'frontend'
$BackendRoot = Join-Path $ProjectRoot 'backend'
$StateRoot = Join-Path $env:LOCALAPPDATA 'StarSeeker Quant'
$StatePath = Join-Path $StateRoot 'launcher-state.json'
$LogRoot = Join-Path $StateRoot 'logs'
$PowerShellPath = Join-Path $PSHOME 'powershell.exe'
$FrontendUrl = 'http://127.0.0.1:5173/'

function Get-CommandPath {
    param ([string]$Name)

    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        throw "找不到 $Name。请先安装并加入 PATH，然后重新双击启动文件。"
    }
    return $command.Source
}

function Get-PnpmTool {
    param ([string]$RequiredVersion)

    $pnpmPath = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if ($pnpmPath) {
        Push-Location -LiteralPath $FrontendRoot
        try {
            $version = (& $pnpmPath --version | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and $version -eq $RequiredVersion) {
                return [PSCustomObject]@{ Path = $pnpmPath; Prefix = @() }
            }
        }
        finally {
            Pop-Location
        }
    }

    $corepackPath = Get-Command corepack -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if ($corepackPath) {
        Push-Location -LiteralPath $FrontendRoot
        try {
            $version = (& $corepackPath pnpm --version | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and $version -eq $RequiredVersion) {
                return [PSCustomObject]@{ Path = $corepackPath; Prefix = @('pnpm') }
            }
        }
        finally {
            Pop-Location
        }
    }

    $npmPath = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if ($npmPath) {
        Write-Host "正在通过 npm 准备 pnpm $RequiredVersion（首次运行可能需要下载）……"
        return [PSCustomObject]@{
            Path = $npmPath
            Prefix = @('exec', '--yes', "--package=pnpm@$RequiredVersion", '--', 'pnpm')
        }
    }

    throw "项目要求 pnpm $RequiredVersion。请安装带 npm 的 Node.js，或安装指定版本的 pnpm。"
}

function Invoke-CheckedCommand {
    param (
        [PSCustomObject]$Tool,
        [string[]]$Arguments,
        [string]$WorkingDirectory,
        [string]$Name
    )

    Push-Location -LiteralPath $WorkingDirectory
    try {
        $callArguments = @($Tool.Prefix) + @($Arguments)
        & $Tool.Path @callArguments
        if ($LASTEXITCODE -ne 0) {
            throw "$Name 执行失败，退出代码 $LASTEXITCODE。"
        }
    }
    finally {
        Pop-Location
    }
}

function Test-ApiService {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 2
        $schemaResponse = Invoke-WebRequest -Uri 'http://127.0.0.1:8000/openapi.json' -TimeoutSec 2 -UseBasicParsing
        # Windows PowerShell 5.1 可能误读未声明字符集的 UTF-8 响应。
        $schema = [Text.Encoding]::UTF8.GetString($schemaResponse.RawContentStream.ToArray()) | ConvertFrom-Json
        return ($health.status -eq 'ok' -and $schema.info.title -eq '觅星量化 API')
    }
    catch {
        return $false
    }
}

function Test-FrontendService {
    try {
        $page = Invoke-WebRequest -Uri $FrontendUrl -TimeoutSec 2 -UseBasicParsing
        $html = [Text.Encoding]::UTF8.GetString($page.RawContentStream.ToArray())
        return ($page.StatusCode -eq 200 -and $html.Contains('<title>觅星量化</title>') -and $html.Contains('/@vite/client'))
    }
    catch {
        return $false
    }
}

function Test-PortInUse {
    param ([int]$Port)

    $client = New-Object Net.Sockets.TcpClient
    $pending = $null
    try {
        $pending = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $pending.AsyncWaitHandle.WaitOne(250)) {
            return $false
        }
        $client.EndConnect($pending)
        return $true
    }
    catch {
        return $false
    }
    finally {
        if ($pending) { $pending.AsyncWaitHandle.Close() }
        $client.Close()
    }
}

function Get-LauncherState {
    if (-not (Test-Path -LiteralPath $StatePath)) {
        return [ordered]@{ projectRoot = $ProjectRoot; backend = $null; frontend = $null }
    }

    $state = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
    if (-not [string]::Equals([string]$state.projectRoot, $ProjectRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw "启动器状态文件属于其他项目目录：$StatePath。为避免停止其他项目，请先检查该文件。"
    }
    return [ordered]@{
        projectRoot = $ProjectRoot
        backend = $state.backend
        frontend = $state.frontend
    }
}

function Save-LauncherState {
    $json = [PSCustomObject]$script:State | ConvertTo-Json -Depth 4
    $temporaryPath = "$StatePath.tmp"
    Set-Content -LiteralPath $temporaryPath -Value $json -Encoding UTF8
    Move-Item -LiteralPath $temporaryPath -Destination $StatePath -Force
}

function New-ProcessRecord {
    param ([Diagnostics.Process]$Process)

    Start-Sleep -Milliseconds 150
    $running = Get-Process -Id $Process.Id -ErrorAction Stop
    return [PSCustomObject]@{
        processId = $Process.Id
        startTimeUtcTicks = $running.StartTime.ToUniversalTime().Ticks
    }
}

function Test-TrackedProcess {
    param ([PSCustomObject]$Record)

    if ($null -eq $Record) { return $false }
    try {
        $process = Get-Process -Id ([int]$Record.processId) -ErrorAction Stop
        return ($process.StartTime.ToUniversalTime().Ticks -eq [long]$Record.startTimeUtcTicks)
    }
    catch {
        return $false
    }
}

function Stop-TrackedProcess {
    param (
        [PSCustomObject]$Record,
        [string]$Name
    )

    if (-not (Test-TrackedProcess $Record)) {
        Write-Host "$Name：启动器记录的进程已退出，跳过。"
        return
    }

    $taskkill = Join-Path $env:WINDIR 'System32\taskkill.exe'
    $result = Start-Process -FilePath $taskkill -ArgumentList @('/PID', [string]$Record.processId, '/T', '/F') -Wait -PassThru -NoNewWindow
    if ($result.ExitCode -ne 0 -and (Test-TrackedProcess $Record)) {
        throw "$Name 进程树未能停止（PID $($Record.processId)）。"
    }
    Write-Host "$Name：已停止。"
}

function ConvertTo-PowerShellLiteral {
    param ([string]$Value)

    $escapedValue = $Value.Replace("'", "''")
    return "'$escapedValue'"
}

function Start-ManagedService {
    param (
        [string]$Name,
        [string]$Executable,
        [string[]]$Arguments,
        [string]$WorkingDirectory,
        [string]$LogPrefix
    )

    $quotedArguments = @($Arguments | ForEach-Object { ConvertTo-PowerShellLiteral $_ }) -join ' '
    $command = "Set-Location -LiteralPath $(ConvertTo-PowerShellLiteral $WorkingDirectory)`n& $(ConvertTo-PowerShellLiteral $Executable) $quotedArguments`nexit `$LASTEXITCODE"
    $encodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss-fff')
    $stdoutPath = Join-Path $LogRoot "$LogPrefix-$stamp.out.log"
    $stderrPath = Join-Path $LogRoot "$LogPrefix-$stamp.err.log"
    $process = Start-Process -FilePath $PowerShellPath `
        -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', $encodedCommand) `
        -WorkingDirectory $WorkingDirectory -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath

    Write-Host "$Name：进程已启动，正在等待就绪。"
    return [PSCustomObject]@{
        Record = New-ProcessRecord $process
        StdoutPath = $stdoutPath
        StderrPath = $stderrPath
    }
}

function Get-ServiceLogs {
    param ([PSCustomObject]$Service)

    $lines = @()
    foreach ($path in @($Service.StdoutPath, $Service.StderrPath)) {
        if ($path -and (Test-Path -LiteralPath $path)) {
            $lines += Get-Content -LiteralPath $path -Tail 25
        }
    }
    if ($lines.Count -eq 0) { return '启动日志尚未写入。' }
    return ($lines -join [Environment]::NewLine)
}

function Wait-ForService {
    param (
        [string]$Name,
        [scriptblock]$IsReady,
        [PSCustomObject]$Service,
        [int]$TimeoutSeconds = 45
    )

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (& $IsReady) { return }
        if (-not (Test-TrackedProcess $Service.Record)) {
            throw "$Name 进程已退出。`n$(Get-ServiceLogs $Service)"
        }
        Start-Sleep -Milliseconds 500
    }
    throw "$Name 在 $TimeoutSeconds 秒内没有就绪。`n$(Get-ServiceLogs $Service)"
}

function Start-Application {
    $script:State = Get-LauncherState
    $apiReady = Test-ApiService
    $frontendReady = Test-FrontendService

    if ((Test-PortInUse 8000) -and -not $apiReady) {
        throw '本地端口 8000 已被其他程序占用，请关闭该程序后重试。'
    }
    if ((Test-PortInUse 5173) -and -not $frontendReady) {
        throw '本地端口 5173 已被其他程序占用，请关闭该程序后重试。'
    }

    New-Item -ItemType Directory -Path $StateRoot -Force | Out-Null
    New-Item -ItemType Directory -Path $LogRoot -Force | Out-Null

    $uvPath = $null
    $pnpmTool = $null
    if (-not $apiReady) { $uvPath = Get-CommandPath 'uv' }
    if (-not $frontendReady) {
        $nodePath = Get-CommandPath 'node'
        $package = Get-Content -LiteralPath (Join-Path $FrontendRoot 'package.json') -Raw | ConvertFrom-Json
        $requiredPnpm = ([string]$package.packageManager -split '@')[-1]
        $pnpmTool = Get-PnpmTool $requiredPnpm
        Write-Host "Node.js：$nodePath"
        Write-Host "pnpm：$requiredPnpm"
    }

    if (-not $apiReady) {
        if (-not $env:UV_PROJECT_ENVIRONMENT) {
            # 后端可执行文件放在用户目录，避免继承工作区的低完整性标签。
            $env:UV_PROJECT_ENVIRONMENT = Join-Path $StateRoot 'backend-venv'
        }
        Write-Host '正在按 uv.lock 准备后端依赖（首次运行可能需要下载 Python 和依赖包）……'
        Invoke-CheckedCommand -Tool ([PSCustomObject]@{ Path = $uvPath; Prefix = @() }) `
            -Arguments @('sync', '--locked') -WorkingDirectory $BackendRoot -Name 'uv sync'
    }
    if (-not $frontendReady) {
        Write-Host '正在按 pnpm-lock.yaml 准备前端依赖（首次运行可能需要下载依赖包）……'
        Invoke-CheckedCommand -Tool $pnpmTool -Arguments @('install', '--frozen-lockfile') `
            -WorkingDirectory $FrontendRoot -Name 'pnpm install'
    }

    $newServices = @()
    try {
        if (-not $apiReady) {
            if (Test-PortInUse 8000) { throw '准备启动时本地端口 8000 被其他程序占用。' }
            $backend = Start-ManagedService -Name '后端 API' -Executable $uvPath `
                -Arguments @('run', '--locked', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000') `
                -WorkingDirectory $BackendRoot -LogPrefix 'backend'
            $script:State.backend = $backend.Record
            $newServices += [PSCustomObject]@{ Name = '后端 API'; Service = $backend }
            Save-LauncherState
            Wait-ForService -Name '后端 API' -IsReady { Test-ApiService } -Service $backend
        }
        elseif (-not $script:State.backend) {
            Write-Host '后端 API：复用已运行的本地服务。'
        }

        if (-not $frontendReady) {
            if (Test-PortInUse 5173) { throw '准备启动时本地端口 5173 被其他程序占用。' }
            $frontend = Start-ManagedService -Name '前端页面' -Executable $pnpmTool.Path `
                -Arguments (@($pnpmTool.Prefix) + @('dev', '--host', '127.0.0.1', '--port', '5173', '--strictPort')) `
                -WorkingDirectory $FrontendRoot -LogPrefix 'frontend'
            $script:State.frontend = $frontend.Record
            $newServices += [PSCustomObject]@{ Name = '前端页面'; Service = $frontend }
            Save-LauncherState
            Wait-ForService -Name '前端页面' -IsReady { Test-FrontendService } -Service $frontend
        }
        elseif (-not $script:State.frontend) {
            Write-Host '前端页面：复用已运行的本地页面。'
        }
    }
    catch {
        $rollbackServices = @($newServices)
        [Array]::Reverse($rollbackServices)
        foreach ($started in $rollbackServices) {
            Stop-TrackedProcess -Record $started.Service.Record -Name $started.Name
            if ($started.Name -eq '后端 API') { $script:State.backend = $null }
            if ($started.Name -eq '前端页面') { $script:State.frontend = $null }
        }
        Save-LauncherState
        throw
    }

    Save-LauncherState
    if (-not $NoBrowser) {
        try {
            Start-Process -FilePath $FrontendUrl | Out-Null
        }
        catch {
            Write-Host "无法自动打开浏览器，请手动访问 $FrontendUrl" -ForegroundColor Yellow
        }
    }
    Write-Host "觅星量化已启动：$FrontendUrl" -ForegroundColor Green
    Write-Host "关闭服务：双击“关闭觅星量化.cmd”。"
    if ($script:State.backend -or $script:State.frontend) {
        Write-Host "运行日志：$LogRoot"
    }
}

function Stop-Application {
    $script:State = Get-LauncherState
    if (-not $script:State.backend -and -not $script:State.frontend) {
        Write-Host '没有由此启动器登记的服务进程。'
        return
    }

    Stop-TrackedProcess -Record $script:State.frontend -Name '前端页面'
    Stop-TrackedProcess -Record $script:State.backend -Name '后端 API'
    Remove-Item -LiteralPath $StatePath -Force -ErrorAction SilentlyContinue
    Write-Host '觅星量化服务已关闭。' -ForegroundColor Green
}

try {
    if ($Action -eq 'start') {
        Start-Application
    }
    else {
        Stop-Application
    }
}
catch {
    $actionVerb = if ($Action -eq 'start') { '启动' } else { '关闭' }
    Write-Host "觅星量化${actionVerb}失败：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
