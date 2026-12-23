param(
  [int]$Port = 9229,
  [string]$ScriptPath
)

# Codex 斜杠技能宿主（移植自 SkillBox 的 slash-host.ps1）。
# 与皮肤 / 任务仪表盘同一套路：等 9229 CDP → 附着 app:// 页面 → 注入载荷。
# 由 lib/slash-host.mjs 当受管子进程拉起；开关状态用标记文件 enabled / disabled / refresh 表达。
$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
if (-not $ScriptPath) { $ScriptPath = Join-Path (Split-Path (Split-Path $here -Parent) -Parent) "lib\slash-skills.js" }

$flagRoot = $env:MAGPIE_CONFIG_DIR
if (-not $flagRoot) {
  $flagRoot = Join-Path $env:USERPROFILE ".config\magpie"
}
$flagDir = Join-Path $flagRoot "codex-toolbox-slash"
$logPath = Join-Path $flagDir "slash-host.log"
$statusPath = Join-Path $flagDir "status.json"

function Write-Log([string]$msg) {
  $line = "[{0}] {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $msg
  try { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 } catch { }
}

# 状态文件给面板读；disableToken 确认的是本次关闭请求。
function Write-Status([string]$state, [string]$targetId, [string]$disableToken = "", [string]$errorMessage = "") {
  $value = @{ state = $state; pid = $PID; target = $targetId; at = (Get-Date).ToString("o"); disableToken = $disableToken; error = $errorMessage } | ConvertTo-Json -Compress
  try { [System.IO.File]::WriteAllText($statusPath, $value, (New-Object System.Text.UTF8Encoding($false))) } catch { }
}

function Get-Payload() {
  if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "payload missing: $ScriptPath" }
  return [System.IO.File]::ReadAllText($ScriptPath, [System.Text.Encoding]::UTF8)
}

function Test-CdpPort([int]$timeoutMs, [switch]$Strict) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $t = $c.BeginConnect("127.0.0.1", $Port, $null, $null)
    if (-not $t.AsyncWaitHandle.WaitOne($timeoutMs)) {
      if ($Strict) { throw "CDP port probe timeout" }
      return $false
    }
    $c.EndConnect($t)
    return $true
  } catch {
    if ($Strict) {
      $cause = $_.Exception.GetBaseException()
      if (-not ($cause -is [System.Net.Sockets.SocketException] -and
          $cause.SocketErrorCode -eq [System.Net.Sockets.SocketError]::ConnectionRefused)) { throw }
    }
    return $false
  } finally {
    $c.Close()
  }
}

function Find-PageTarget([switch]$Strict) {
  if (-not (Test-CdpPort 300 -Strict:$Strict)) { return $null }
  try {
    $list = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $Port + "/json/list") -TimeoutSec 3
  } catch {
    if ($Strict) { throw }
    return $null
  }
  foreach ($t in @($list)) {
    if ($t.type -eq "page" -and $t.url -like "app://-*" -and $t.webSocketDebuggerUrl) { return $t }
  }
  return $null
}

class CdpSession {
  [System.Net.WebSockets.ClientWebSocket]$Ws
  [int]$NextId = 0

  [void] Connect([string]$url) {
    $this.Ws = New-Object System.Net.WebSockets.ClientWebSocket
    $this.Ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(15)
    $ct = [System.Threading.CancellationToken]::None
    $task = $this.Ws.ConnectAsync([Uri]$url, $ct)
    if (-not $task.Wait(10000)) { try { $this.Ws.Abort() } catch { }; throw "connect timeout" }
    if ($this.Ws.State -ne [System.Net.WebSockets.WebSocketState]::Open) { throw ("connect failed: " + $this.Ws.State) }
  }

  [void] SendRaw([string]$json) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $seg = New-Object "System.ArraySegment[byte]" -ArgumentList @(, $bytes)
    $cts = New-Object System.Threading.CancellationTokenSource
    $cts.CancelAfter(20000)
    try {
      $t = $this.Ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token)
      $t.Wait()
    } catch {
      try { $this.Ws.Abort() } catch { }
      throw ("send failed: " + $_.Exception.Message)
    } finally {
      $cts.Dispose()
    }
  }

  [string] ReceiveMessage([int]$timeoutMs) {
    $sb = New-Object System.Text.StringBuilder
    while ($true) {
      $buf = New-Object byte[] 65536
      $seg = New-Object "System.ArraySegment[byte]" -ArgumentList @(, $buf)
      $cts = New-Object System.Threading.CancellationTokenSource
      $cts.CancelAfter($timeoutMs)
      try {
        $task = $this.Ws.ReceiveAsync($seg, $cts.Token)
        $task.Wait()
        $res = $task.Result
      } catch {
        try { $this.Ws.Abort() } catch { }
        throw ("receive failed: " + $_.Exception.Message)
      } finally {
        $cts.Dispose()
      }
      if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { return $null }
      [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
      if ($res.EndOfMessage) { break }
    }
    return $sb.ToString()
  }

  [string] Send([string]$method, $params) {
    $this.NextId = $this.NextId + 1
    $id = $this.NextId
    $payload = @{ id = $id; method = $method }
    if ($null -ne $params) { $payload["params"] = $params }
    $json = $payload | ConvertTo-Json -Depth 12 -Compress
    $this.SendRaw($json)
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      $raw = $this.ReceiveMessage(5000)
      if ($null -eq $raw) { continue }
      if ($raw.StartsWith('{"id":' + $id + ',')) { return $raw }
    }
    throw ("CDP timeout: " + $method)
  }

  [void] Close() {
    try { if ($this.Ws) { $this.Ws.Dispose() } } catch { }
  }
}

function Invoke-Evaluate($cdp, [string]$expression) {
  $params = @{ expression = $expression; returnByValue = $true; awaitPromise = $true }
  $raw = $cdp.Send("Runtime.evaluate", $params)
  $obj = $raw | ConvertFrom-Json
  if ($obj.PSObject.Properties.Name -contains "error") { throw ("CDP error: " + $raw) }
  if ($obj.result.exceptionDetails) {
    $detail = $obj.result.exceptionDetails.text
    if ($obj.result.exceptionDetails.exception -and $obj.result.exceptionDetails.exception.description) {
      $detail = $obj.result.exceptionDetails.exception.description
    }
    throw ("JS error: " + $detail)
  }
  return $obj.result.result
}

$null = New-Item -ItemType Directory -Force -Path $flagDir -ErrorAction SilentlyContinue

# 单实例：重复启动（看门狗与手工各拉一次）时后到的直接退出。
$mutex = New-Object System.Threading.Mutex($false, "CodexToolboxSlashHost")
try { if (-not $mutex.WaitOne(0)) { exit } }
catch [System.Threading.AbandonedMutexException] { }

$flagPath = Join-Path $flagDir "disabled"
$refreshPath = Join-Path $flagDir "refresh"

while ($true) {
  # 开关关掉：先卸载载荷、写状态，再退出让面板收尸（插件更新后由 reconcile 重新拉起）。
  if (Test-Path -LiteralPath $flagPath) {
    $disableToken = ""
    $target = $null
    $cdp = $null
    try {
      $disableToken = [System.IO.File]::ReadAllText($flagPath)
      $target = Find-PageTarget -Strict
      if ($target) {
        $cdp = New-Object CdpSession
        $cdp.Connect($target.webSocketDebuggerUrl)
        $result = Invoke-Evaluate $cdp "(()=>{const host=window.__codexToolboxSlash;if(host){host.uninstall()}return !window.__codexToolboxSlash})()"
        if ($result.value -ne $true) { throw "renderer did not confirm slash uninstall" }
        Write-Log "disabled by flag"
      }
      Write-Status "disabled" $null $disableToken
      exit
    } catch {
      $message = $_.Exception.Message
      Write-Log ("disable failed: " + $message)
      Write-Status "error" $null $disableToken $message
    } finally {
      if ($cdp) { $cdp.Close() }
    }
    Start-Sleep -Seconds 1
    continue
  }
  $target = Find-PageTarget
  if (-not $target) { Write-Status "waiting" $null; Start-Sleep -Seconds 2; continue }
  $cdp = $null
  $scriptId = $null
  $reinstallPending = $false
  try {
    $cdp = New-Object CdpSession
    $cdp.Connect($target.webSocketDebuggerUrl)
    while ($true) {
      if (Test-Path -LiteralPath $flagPath) { break }
      # 载荷每轮重读：插件更新后不必重启宿主，版本不符会走下面的「卸载 + 重装」。
      $payload = Get-Payload
      $expectedVersion = $null
      if ($payload -match 'var VERSION = "([^"]+)"') { $expectedVersion = $Matches[1] }
      $probe = Invoke-Evaluate $cdp "JSON.stringify({v:(window.__codexToolboxSlash||{}).version||null})"
      $probeState = $probe.value | ConvertFrom-Json
      $active = $null -ne $probeState.v
      if ($active -and $expectedVersion -and $probeState.v -ne $expectedVersion) { $active = $false }
      $refresh = Test-Path -LiteralPath $refreshPath
      $needInstall = (-not $active) -or $refresh -or $reinstallPending
      if ($needInstall) {
        $wasActive = $active
        if ($active) {
          [void](Invoke-Evaluate $cdp "(()=>{try{if(window.__codexToolboxSlash&&window.__codexToolboxSlash.uninstall)window.__codexToolboxSlash.uninstall()}catch(e){};delete window.__codexToolboxSlash;return true})()")
        }
        if ($scriptId) {
          try { [void]$cdp.Send("Page.removeScriptToEvaluateOnNewDocument", @{ identifier = $scriptId }) } catch { }
          $scriptId = $null
        }
        $reg = $cdp.Send("Page.addScriptToEvaluateOnNewDocument", @{ source = $payload })
        $scriptId = ($reg | ConvertFrom-Json).result.identifier
        [void](Invoke-Evaluate $cdp $payload)
        if ($wasActive) {
          Write-Log ("refreshed: " + $target.id)
        } else {
          Write-Log ("injected: " + $target.id)
        }
        # 首次注入可能与 Codex 首屏渲染抢跑：落定后再装一次
        $reinstallPending = -not $wasActive
        if (Test-Path -LiteralPath $refreshPath) { Remove-Item -LiteralPath $refreshPath -Force -ErrorAction SilentlyContinue }
      }
      Write-Status "running" $target.id
      Start-Sleep -Seconds 2
    }
  } catch {
    $message = $_.Exception.Message
    Write-Log ("attach failed: " + $message)
    Write-Status "error" $target.id "" $message
    Start-Sleep -Seconds 3
  } finally {
    if ($cdp) { $cdp.Close() }
  }
}
