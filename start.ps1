# 全领域智能助手启动脚本（PowerShell 7）
# 用法：pwsh -File start.ps1 [-NoBrowser]
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location -LiteralPath $root

function Resolve-Node {
  $local = Join-Path $root 'runtime\node\node.exe'
  if (Test-Path -LiteralPath $local) { return $local }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Test-PortFree([int]$Port) {
  $listener = $null
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    try { $listener.ExclusiveAddressUse = $true } catch {}
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $listener) { try { $listener.Stop() } catch {} }
  }
}

$node = Resolve-Node
if (-not $node) {
  throw "未找到 Node 运行时：请确认 $(Join-Path $root 'runtime\node\node.exe') 存在，或把 node 加入 PATH"
}

$defaultsFile = Join-Path $root 'runtime\defaults.json'
$port = 0
if (Test-Path -LiteralPath $defaultsFile) {
  try {
    $defaults = Get-Content -LiteralPath $defaultsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($defaults.port) { $port = [int]$defaults.port }
  } catch {}
}
if ($port -le 0) { throw "无法读取默认端口配置：$defaultsFile" }

# dataDir / dataDirHash 必须与 server.mjs（paths.mjs 的 path.resolve）完全一致，包括盘根、UNC 根、尾斜杠与尾部空白。
$dataDir = $null
$dataDirHash = $null
try {
  $probeJs = 'const p=require("node:path"),c=require("node:crypto");const d=p.resolve(process.env.TY_DATA_DIR||p.join(process.argv[1],"data"));const h=c.createHash("sha256").update(d).digest("hex");process.stdout.write(JSON.stringify({dir:d,hash:h}).replace(/[^\x20-\x7e]/g,function(ch){return "\\u"+ch.charCodeAt(0).toString(16).padStart(4,"0")}))'
  $probeOut = & $node -e $probeJs $root
  if ($LASTEXITCODE -eq 0 -and $probeOut) {
    $probeInfo = $probeOut | ConvertFrom-Json
    if ($probeInfo.dir -and $probeInfo.hash) {
      $dataDir = [string]$probeInfo.dir
      $dataDirHash = [string]$probeInfo.hash
    }
  }
} catch {}
if (-not $dataDir -or -not $dataDirHash) {
  $dataDirRaw = if ([string]::IsNullOrEmpty($env:TY_DATA_DIR)) { Join-Path $root 'data' } else { $env:TY_DATA_DIR }
  $fullDir = [IO.Path]::GetFullPath($dataDirRaw)
  $rootDir = [IO.Path]::GetPathRoot($fullDir)
  if ($fullDir.Length -gt $rootDir.Length) { $dataDir = $fullDir.TrimEnd('\', '/') } else { $dataDir = $rootDir }
  if ($dataDir -match '^[A-Za-z]:$') { $dataDir += '\' }
  if ($dataDir -match '^\\\\[^\\]+\\[^\\]+$') { $dataDir += '\' }
  $sha = [Security.Cryptography.SHA256]::Create()
  $dataDirHash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($dataDir)) | ForEach-Object { $_.ToString('x2') })
  $sha.Dispose()
}
$cfgFile = Join-Path $dataDir 'config.json'
if (Test-Path -LiteralPath $cfgFile) {
  try {
    $cfg = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
  } catch {
    Write-Host "配置文件读取失败，按默认端口 $port 启动"
  }
}

$url = "http://127.0.0.1:$port/"
$freePort = $false
for ($tryPort = $port; $tryPort -lt $port + 20; $tryPort++) {
  $tryUrl = "http://127.0.0.1:$tryPort/"
  if (Test-PortFree $tryPort) {
    # 只有实际绑定成功（确认无任何监听）才视为空闲；超时/探测异常一律按占用处理。
    $port = $tryPort
    $url = $tryUrl
    $freePort = $true
    break
  }
  $h = $null
  try {
    $h = Invoke-RestMethod "${tryUrl}api/health" -TimeoutSec 2 -ErrorAction Stop
  } catch {
    Write-Host "端口 $tryPort 已被占用且健康探测失败，按占用处理，尝试下一端口"
    continue
  }
  if ($h -and $h.ok -and $h.dataDirHash -eq $dataDirHash) {
    $port = $tryPort
    $url = $tryUrl
    $tokenFile = Join-Path $dataDir '.session-token'
    $bootUrl = $url
    if (Test-Path -LiteralPath $tokenFile) {
      $tok = (Get-Content -LiteralPath $tokenFile -Raw -Encoding UTF8).Trim()
      if ($tok) { $bootUrl = "${url}?token=$([uri]::EscapeDataString($tok))" }
    }
    if (-not $NoBrowser) { Start-Process $bootUrl }
    Write-Host "全领域智能助手已在运行：$url"
    exit 0
  }
  Write-Host "端口 $tryPort 上运行的是其他数据目录的实例（dataDirHash 不匹配），尝试下一端口"
}
if (-not $freePort) { throw "端口 $port 到 $($port + 19) 均被占用或无法确认空闲，无法启动" }
$env:TY_OPEN_BROWSER = if ($NoBrowser) { '0' } else { '1' }
$env:TY_PORT = [string]$port
if (-not $env:TY_SESSION_TOKEN) {
  $env:TY_SESSION_TOKEN = [guid]::NewGuid().ToString('N')
}
$integrityEntry = Join-Path $root 'runtime\integrity.mjs'
if (Test-Path -LiteralPath $integrityEntry) {
  & $node $integrityEntry startup --root $root
  if ($LASTEXITCODE -ne 0) { throw "程序文件保护校验失败：程序自身文件被改动且无法从备份恢复，已阻止启动。请查看输出或运行 node runtime\integrity.mjs status --root `"$root`"" }
}
Write-Host "全领域智能助手：$url"
Write-Host "Node：$node ($(& $node -v))"
& $node (Join-Path $root 'server.mjs')
exit $LASTEXITCODE
