<#
.SYNOPSIS
    把 Windows 桌面版 WorkBuddy 的数据打包，用于迁移到飞牛 NAS 上的 WorkBuddy。

.DESCRIPTION
    桌面版和 NAS 版用的是同一套数据目录结构（~/.workbuddy），所以迁移本质就是
    「把桌面端的数据目录搬到 NAS 的 /var/apps/workbuddy/var/.workbuddy」。

    这个脚本只读桌面端数据，不改任何源文件；产物是一个 zip。

.PARAMETER Out
    输出的 zip 路径，默认放到桌面 WorkBuddy-desktop-data-<日期>.zip

.PARAMETER Mode
    full  —— 数据库 + 会话 + 项目文件 + 附件（默认，最大，最完整）
    slim  —— 只搬数据库、记忆、任务、技能配置（几 MB；会话正文在 workspace/，不含）

.EXAMPLE
    .\pack-desktop-data.ps1
    .\pack-desktop-data.ps1 -Mode slim -Out D:\wb-slim.zip
#>
[CmdletBinding()]
param(
    [string]$Out,
    [ValidateSet('full', 'slim')]
    [string]$Mode = 'full',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$src = Join-Path $env:USERPROFILE '.workbuddy'

if (-not (Test-Path -LiteralPath $src)) { throw "找不到桌面版数据目录：$src" }
if (-not $Out) { $Out = Join-Path ([Environment]::GetFolderPath('Desktop')) ("WorkBuddy-desktop-data-{0}.zip" -f (Get-Date -Format 'yyyyMMdd')) }

$running = Get-Process -Name 'WorkBuddy' -ErrorAction SilentlyContinue
if ($running -and -not $Force) {
    Write-Host '⚠ 检测到 WorkBuddy 正在运行。' -ForegroundColor Yellow
    Write-Host '  数据库可能正在写入，搬过去可能是坏库。建议先退出桌面版再跑本脚本。' -ForegroundColor Yellow
    $ans = Read-Host '  仍然继续？(y/N)'
    if ($ans -ne 'y') { return }
}
elseif ($running) {
    Write-Host '⚠ WorkBuddy 正在运行，按 -Force 继续（建议之后核对会话是否完整）。' -ForegroundColor Yellow
}

# 数据库三件套必须一起搬，否则 WAL 里的最新事务会丢
$files = @('workbuddy.db', 'workbuddy.db-wal', 'workbuddy.db-shm',
           'settings.json', 'user-state.json', 'models.json', 'mcp.json',
           'workspace-display-names.json')

$dirsSlim = @('memory', 'sessions', 'tasks', 'skills', 'connectors')
$dirsFull = $dirsSlim + @('workspace', 'projects', 'blobs', 'artifact-index', 'plans', 'file-history')

$dirs = if ($Mode -eq 'full') { $dirsFull } else { $dirsSlim }

$stage = Join-Path $env:TEMP ("wb-migrate-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $stage -Force | Out-Null

$total = 0
try {
    foreach ($f in $files) {
        $p = Join-Path $src $f
        if (Test-Path -LiteralPath $p) {
            Copy-Item -LiteralPath $p -Destination $stage -Force
            $total += (Get-Item -LiteralPath $p).Length
        }
    }
    foreach ($d in $dirs) {
        $p = Join-Path $src $d
        if (-not (Test-Path -LiteralPath $p)) { continue }
        $target = Join-Path $stage $d
        # 排除日志、缓存、会话内的临时备份目录，别把垃圾搬上 NAS
        robocopy $p $target /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 `
            /XD 'logs' 'cache' 'modify_backup' '.modify_backup_meta' 'node_modules' /NUL | Out-Null
        $s = (Get-ChildItem $target -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
        $total += $s
        Write-Host ("  收集 {0,-16} {1,8:N1} MB" -f $d, ($s / 1MB)) -ForegroundColor DarkGray
    }

    if (Test-Path -LiteralPath $Out) { Remove-Item -LiteralPath $Out -Force }
    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $Out -CompressionLevel Optimal
    $size = (Get-Item -LiteralPath $Out).Length
    Write-Host ''
    Write-Host ("✔ 已生成 {0}" -f $Out) -ForegroundColor Green
    Write-Host ("  原始 {0:N1} MB → 压缩后 {1:N1} MB（{2}）" -f ($total / 1MB), ($size / 1MB), $Mode)
    Write-Host ''
    Write-Host '下一步（在 NAS 上执行，见 tools/README.md）：' -ForegroundColor Cyan
    Write-Host '  1) 应用中心停掉 WorkBuddy'
    Write-Host '  2) 备份 /var/apps/workbuddy/var/.workbuddy'
    Write-Host '  3) unzip 覆盖到 /var/apps/workbuddy/var/.workbuddy（同名文件覆盖）'
    Write-Host '  4) chown -R workbuddy:workbuddy /var/apps/workbuddy/var/.workbuddy'
    Write-Host '  5) 启动应用，打开后检查会话列表'
}
finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}

# robocopy 会把 0/1/2/3 等非零但正常的退出码写进 $LASTEXITCODE，这里显式归零
exit 0
