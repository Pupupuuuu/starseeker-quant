#requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Plan', 'Build', 'Publish')]
    [string]$Action = 'Plan',
    [ValidatePattern('^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$')]
    [string]$Version,
    [ValidateSet('selection', 'replay')]
    [string[]]$Check = @(),
    [string]$NotesPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$repository = 'Pupupuuuu/starseeker-quant'
$api = "https://api.github.com/repos/$repository"
$root = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $PSScriptRoot 'package.json'
$manifestGitPath = 'desktop/package.json'
$notes = if ($Action -eq 'Publish') {
    if (!$NotesPath) { throw '发布需要 -NotesPath 指定更新说明文件。' }
    $body = (Get-Content -LiteralPath $NotesPath -Raw -Encoding utf8).Trim()
    if (!$body) { throw '更新说明不能为空。' }
    $body
}

function Invoke-ReleaseGit {
    $result = & git.exe @args
    if ($LASTEXITCODE -ne 0) { throw "Git 操作失败，退出码 $LASTEXITCODE。" }
    $result
}

function Get-GitHubHeaders {
    $request = "protocol=https`nhost=github.com`npath=$repository.git`n`n"
    $credential = $request | & git.exe credential fill 2>$null
    $secret = $credential | Where-Object { $_ -clike 'password=*' } | Select-Object -First 1
    if ($LASTEXITCODE -ne 0 -or !$secret) { throw '找不到 GitHub 登录凭据，请先完成本机 Git 登录。' }
    @{
        Authorization = 'Bearer ' + $secret.Substring(9)
        Accept = 'application/vnd.github+json'
        'X-GitHub-Api-Version' = '2022-11-28'
        'User-Agent' = 'StarSeeker-Release'
    }
}

function Invoke-ReleaseApi($Method, $Path, $Payload) {
    $options = @{ Uri = "$api/$Path"; Method = $Method; Headers = $headers; TimeoutSec = 30 }
    if ($null -ne $Payload) {
        $options.ContentType = 'application/json'
        $options.Body = [Text.Encoding]::UTF8.GetBytes(($Payload | ConvertTo-Json -Compress))
    }
    Invoke-RestMethod @options
}

function Get-Sha256($Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-VersionedManifest($TargetVersion) {
    $package = Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    $package.version = $TargetVersion
    ($package | ConvertTo-Json -Depth 10) + "`n"
}

function Read-VerifiedBuild {
    if (!(Test-Path -LiteralPath $recordPath) -and !(Test-Path -LiteralPath $zipPath)) { return $null }
    if (!(Test-Path -LiteralPath $recordPath -PathType Leaf) -or !(Test-Path -LiteralPath $zipPath -PathType Leaf)) {
        throw "发布目录存在不完整产物，请检查并移走残留文件后重试：$output"
    }
    $record = Get-Content -LiteralPath $recordPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($record.version -cne $Version -or $record.sourceCommit -cnotmatch '^[0-9a-f]{40}$' -or
        $record.sha256 -cne (Get-Sha256 $zipPath)) {
        throw "本地附件与验收记录不符：$zipPath"
    }
    $record
}

function Save-BuildRecord($Record) {
    $tempRecord = "$recordPath.tmp"
    $Record | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tempRecord -Encoding utf8
    Move-Item -LiteralPath $tempRecord -Destination $recordPath -Force
}

function Test-PortableArchive($ArchivePath, [string[]]$Checks) {
    $uv = (Get-Command uv -CommandType Application | Select-Object -First 1).Source
    $arguments = @('run', '--no-project', '--offline', '--python', '3.14.7', 'python', '-X', 'utf8',
        (Join-Path $PSScriptRoot 'verify_portable.py'), $ArchivePath, '--version', $Version)
    foreach ($feature in $Checks) { $arguments += @('--check', $feature) }
    & $uv @arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw '便携包验收失败。' }
}

function New-VerifiedBuild($SourceCommit, [string[]]$Checks) {
    New-Item -ItemType Directory -Path $output -Force | Out-Null
    $attempt = Join-Path $output ('.b-' + [IO.Path]::GetRandomFileName())
    New-Item -ItemType Directory -Path $attempt | Out-Null
    $package = Join-Path $attempt 'package.json'
    [IO.File]::WriteAllText($package, (Get-VersionedManifest $Version), [Text.UTF8Encoding]::new($false))
    $buildScript = Join-Path $PSScriptRoot 'Build-Desktop.ps1'
    $appPath = Join-Path $attempt 'StarSeeker Quant'
    $builtZip = Join-Path $attempt (Split-Path -Leaf $zipPath)

    & $buildScript -OutputDirectory $appPath -PackageManifest $package -Archive | Out-Host
    Test-PortableArchive $builtZip $Checks
    if ((Invoke-ReleaseGit rev-parse HEAD) -cne $SourceCommit -or @(Invoke-ReleaseGit status --porcelain).Count) {
        throw '构建期间源码发生变化，本次包无法作为发布产物。'
    }
    $record = [pscustomobject]@{
        version = $Version
        sourceCommit = $SourceCommit
        sha256 = Get-Sha256 $builtZip
        checks = @($Checks)
    }
    Move-Item -LiteralPath $builtZip -Destination $zipPath
    Save-BuildRecord $record
    # 成功后只保留 ZIP 和验收记录。失败时保留本次目录便于检查。
    $resolvedAttempt = (Resolve-Path -LiteralPath $attempt).ProviderPath
    $resolvedOutput = (Resolve-Path -LiteralPath $output).ProviderPath
    if ((Split-Path -Parent $resolvedAttempt) -ne $resolvedOutput -or
        (Get-Item -LiteralPath $resolvedAttempt).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw "构建临时目录路径异常：$resolvedAttempt"
    }
    Remove-Item -LiteralPath $resolvedAttempt -Recurse -Force
    $record
}

function Test-ReleaseCommit($Head, $Record) {
    if ($Head -ceq $Record.sourceCommit) { return $true }
    # 支持在版本提交完成后继续发布同一个已验收的包。
    if ((Invoke-ReleaseGit rev-parse 'HEAD^1') -cne $Record.sourceCommit) { return $false }
    $paths = @(Invoke-ReleaseGit diff --name-only $Record.sourceCommit $Head)
    if ($paths.Count -ne 1 -or $paths[0] -cne $manifestGitPath) { return $false }
    $sourceCommit = $Record.sourceCommit
    $original = Invoke-ReleaseGit show "${sourceCommit}:$manifestGitPath"
    $originalPackage = ($original -join "`n") | ConvertFrom-Json
    $originalPackage.version = $Version
    ($originalPackage | ConvertTo-Json -Depth 10) -ceq ((Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8).TrimEnd())
}

function Assert-ReleaseAsset($Asset, $Record) {
    if (!$Asset -or $Asset.state -cne 'uploaded' -or $Asset.size -ne (Get-Item -LiteralPath $zipPath).Length -or
        $Asset.digest -cne ('sha256:' + $Record.sha256)) {
        throw 'GitHub 附件状态、大小或 SHA-256 与验收记录不符。请检查草稿附件后用同一版本重试。'
    }
}

function Publish-Portable($Commit, $Record) {
    $body = $notes + "`n`n" + ('SHA-256 `{0}`' -f $Record.sha256)
    $releases = Invoke-ReleaseApi 'Get' 'releases?per_page=30' $null
    $release = $releases | Where-Object tag_name -CEQ $tag | Select-Object -First 1
    if (!$release) {
        $release = Invoke-ReleaseApi 'Post' 'releases' @{
            tag_name = $tag
            target_commitish = $Commit
            name = "觅星量化 $Version"
            body = $body
            draft = $true
            prerelease = $false
        }
    }
    $name = Split-Path -Leaf $zipPath
    if ($release.draft -and @($release.assets | Where-Object name -CNE $name).Count) {
        throw 'GitHub 草稿包含其他附件。请核对附件后用同一版本重试。'
    }
    $asset = $release.assets | Where-Object name -CEQ $name | Select-Object -First 1
    if (!$asset -and $release.draft) {
        Write-Host "正在上传 $name"
        $uri = 'https://uploads.github.com/repos/{0}/releases/{1}/assets?name={2}' -f
            $repository, $release.id, [uri]::EscapeDataString($name)
        $asset = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -InFile $zipPath -ContentType 'application/zip' -TimeoutSec 600
    }
    Assert-ReleaseAsset $asset $Record
    if ($release.draft) {
        $null = Invoke-ReleaseApi 'Patch' "releases/$($release.id)" @{
            body = $body; draft = $false; prerelease = $false; make_latest = 'true'
        }
    }
    $publicRelease = Invoke-ReleaseApi 'Get' "releases/tags/$tag" $null
    $publicAsset = $publicRelease.assets | Where-Object name -CEQ $name | Select-Object -First 1
    Assert-ReleaseAsset $publicAsset $Record
    if ($publicRelease.draft -or $publicRelease.prerelease -or $publicRelease.tag_name -cne $tag -or
        $publicAsset.browser_download_url -notlike "https://github.com/$repository/releases/download/$tag/*") {
        throw '远端公开发布状态不符。'
    }
    if ((Invoke-WebRequest -Uri $publicAsset.browser_download_url -Method Head -TimeoutSec 30).StatusCode -ne 200) {
        throw '公开下载地址无法访问。'
    }
    [pscustomobject]@{
        Version = $Version; Commit = $Commit; Release = $publicRelease.html_url
        Download = $publicAsset.browser_download_url; Sha256 = $Record.sha256
    }
}

Push-Location -LiteralPath $root
$previousGitPrompt = $env:GIT_TERMINAL_PROMPT
$previousGcmMode = $env:GCM_INTERACTIVE
try {
    $pushUrls = @(Invoke-ReleaseGit remote get-url --push --all origin)
    if ($pushUrls.Count -ne 1 -or $pushUrls[0] -notin @(
        "https://github.com/$repository.git", "git@github.com:$repository.git"
    )) { throw 'origin 必须只配置一个指向发布仓库的推送地址。' }
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:GCM_INTERACTIVE = 'Never'
    $headers = Get-GitHubHeaders
    $latest = Invoke-ReleaseApi 'Get' 'releases/latest' $null
    if ($latest.tag_name -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') { throw '上一正式版标签无法解析。' }
    $previousVersion = [version]$latest.tag_name.Substring(1)
    if (!$Version) { $Version = '{0}.{1}.{2}' -f $previousVersion.Major, $previousVersion.Minor, ($previousVersion.Build + 1) }
    if ([version]$Version -lt $previousVersion -or ([version]$Version -eq $previousVersion -and $Action -ne 'Publish')) {
        throw '新便携包版本必须高于最新正式发布。'
    }
    $tag = "v$Version"
    $output = Join-Path $root "dist/$Version"
    $zipPath = Join-Path $output "StarSeeker-Quant-$Version-windows-x64.zip"
    $recordPath = Join-Path $output 'release-state.json'
    $head = Invoke-ReleaseGit rev-parse HEAD

    if ($Action -eq 'Plan') {
        [pscustomobject]@{ Previous = $latest.tag_name; Next = $tag; Commit = $head; Archive = $zipPath }
        return
    }
    if ((Invoke-ReleaseGit branch --show-current) -cne 'main' -or @(Invoke-ReleaseGit status --porcelain).Count) {
        throw '请从干净的 main 工作区构建和发布。'
    }
    $record = Read-VerifiedBuild
    if ($record -and !(Test-ReleaseCommit $head $record)) {
        throw "现有便携包来自另一提交。请检查后将旧产物和验收记录移出 $output，再重新构建。"
    }
    if (!$record) {
        if ([version]$Version -eq $previousVersion) { throw '已正式发布的版本只能用原验收产物复查。' }
        $record = New-VerifiedBuild $head $Check
    } elseif (@($Check | Where-Object { $_ -notin $record.checks }).Count) {
        $checks = @($record.checks + $Check | Sort-Object -Unique)
        Test-PortableArchive $zipPath $checks
        $record.checks = $checks
        Save-BuildRecord $record
    }

    if ($Action -eq 'Build') {
        [pscustomobject]@{ Version = $Version; Archive = $zipPath; Sha256 = $record.sha256; Checks = $record.checks -join ', ' }
        return
    }
    $localTag = Invoke-ReleaseGit tag --list $tag
    if ($localTag -and (Invoke-ReleaseGit rev-parse "$tag^{commit}") -cne $head) {
        throw "本地标签 $tag 指向另一提交。"
    }
    $package = Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($package.version -cne $Version) {
        if ($localTag) { throw '现有标签对应的桌面版本不符。' }
        [IO.File]::WriteAllText($manifestPath, (Get-VersionedManifest $Version), [Text.UTF8Encoding]::new($false))
        Invoke-ReleaseGit diff --check HEAD -- $manifestGitPath | Out-Host
        Invoke-ReleaseGit commit --only -m "chore: 准备 $Version 便携版发布" -- $manifestGitPath | Out-Host
    }
    $commit = Invoke-ReleaseGit rev-parse HEAD
    if (!(Test-ReleaseCommit $commit $record) -or @(Invoke-ReleaseGit status --porcelain).Count) {
        throw '发布提交与验收包的源码版本不符。'
    }
    if (!$localTag) { Invoke-ReleaseGit tag $tag $commit }
    Invoke-ReleaseGit push --atomic origin "${commit}:refs/heads/main" "${commit}:refs/tags/$tag" | Out-Host
    $remoteTag = Invoke-ReleaseApi 'Get' "git/ref/tags/$tag" $null
    if ($remoteTag.object.type -cne 'commit' -or $remoteTag.object.sha -cne $commit) { throw '远端标签与发布提交不符。' }
    Publish-Portable $commit $record
} finally {
    Remove-Variable headers -ErrorAction SilentlyContinue
    $env:GIT_TERMINAL_PROMPT = $previousGitPrompt
    $env:GCM_INTERACTIVE = $previousGcmMode
    Pop-Location
}
