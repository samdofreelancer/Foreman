$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot

# Starting the distro runs its /usr/local/sbin/docker-boot hook and starts dockerd.
& wsl.exe -d Ubuntu -e sh -lc "true" | Out-Null

$wslIp = (& wsl.exe -d Ubuntu -e sh -lc "hostname -I | awk '{print `$1}'").Trim()
if (-not $wslIp -or $wslIp -notmatch '^\d{1,3}(\.\d{1,3}){3}$') {
  throw "Could not determine the Ubuntu WSL IPv4 address."
}
$windowsHost = (& wsl.exe -d Ubuntu -e sh -lc "ip -4 route show default | awk '{print `$3}'").Trim()
if (-not $windowsHost -or $windowsHost -notmatch '^\d{1,3}(\.\d{1,3}){3}$') {
  throw "Could not determine the Windows host gateway from WSL."
}

$trustedOriginLine = Get-Content -LiteralPath '.env' -ErrorAction SilentlyContinue |
  Where-Object { $_ -match '^FOREMAN_TRUSTED_HTTPS_ORIGIN=' } | Select-Object -First 1
if (-not $trustedOriginLine) { throw "FOREMAN_TRUSTED_HTTPS_ORIGIN is missing from .env." }
$hostAgentTokenLine = Get-Content -LiteralPath '.env' -ErrorAction SilentlyContinue |
  Where-Object { $_ -match '^FOREMAN_HOST_AGENT_TOKEN=' } | Select-Object -First 1
$hostAgentToken = if ($hostAgentTokenLine) { $hostAgentTokenLine.Substring('FOREMAN_HOST_AGENT_TOKEN='.Length) } else { [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant() }
if ($hostAgentToken.Length -lt 64) { throw "FOREMAN_HOST_AGENT_TOKEN must contain at least 64 hexadecimal characters." }
@(
  $trustedOriginLine
  'FOREMAN_PORT=4318'
  "FOREMAN_BIND_ADDRESS=$wslIp"
  "FOREMAN_WINDOWS_HOST=$windowsHost"
  "FOREMAN_HOST_AGENT_TOKEN=$hostAgentToken"
) | Set-Content -LiteralPath '.env' -Encoding ascii
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe (Join-Path $projectRoot '.env') /inheritance:r /grant:r `
  "$($currentUser):(F)" 'SYSTEM:(F)' 'BUILTIN\Administrators:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict permissions for the Foreman environment file.' }

# Provision a private CA/server certificate for the WSL-to-Windows Host Agent
# channel. Only the public certificate is mounted into the Foreman container.
$certDirectory = Join-Path $projectRoot '.host-agent-certs'
New-Item -ItemType Directory -Path $certDirectory -Force | Out-Null
$agentCertificate = Join-Path $certDirectory 'host-agent-cert.pem'
$agentPrivateKey = Join-Path $certDirectory 'host-agent-key.pem'
  $linuxProjectRoot = (& wsl.exe -d Ubuntu -e wslpath -a $projectRoot).Trim()
if (-not $linuxProjectRoot) { throw 'Could not resolve the Foreman workspace path inside WSL.' }
$linuxCertDirectory = "$linuxProjectRoot/.host-agent-certs"
$certificateNeedsRenewal = -not (Test-Path -LiteralPath $agentCertificate) -or -not (Test-Path -LiteralPath $agentPrivateKey)
if (-not $certificateNeedsRenewal) {
  & wsl.exe -d Ubuntu -e openssl x509 -checkend 2592000 -noout -in "$linuxCertDirectory/host-agent-cert.pem" *> $null
  $certificateNeedsRenewal = $LASTEXITCODE -ne 0
}
if ($certificateNeedsRenewal) {
  & wsl.exe -d Ubuntu -e openssl req -x509 -newkey rsa:3072 -sha256 -nodes `
    -keyout "$linuxCertDirectory/host-agent-key.pem" `
    -out "$linuxCertDirectory/host-agent-cert.pem" `
    -days 825 -subj '/CN=host.docker.internal' `
    -addext 'subjectAltName=DNS:host.docker.internal' `
    -addext 'basicConstraints=critical,CA:TRUE' `
    -addext 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign' `
    -addext 'extendedKeyUsage=serverAuth'
  if ($LASTEXITCODE -ne 0) { throw 'Could not generate the Host Agent TLS certificate using WSL OpenSSL.' }
}
& icacls.exe $certDirectory /inheritance:r /grant:r `
  "$($currentUser):(OI)(CI)F" 'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' /T /C | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict Host Agent certificate directory permissions.' }
foreach ($certificateFile in Get-ChildItem -LiteralPath $certDirectory -File) {
  & icacls.exe $certificateFile.FullName /inheritance:r /grant:r `
    "$($currentUser):(F)" 'SYSTEM:(F)' 'BUILTIN\Administrators:(F)' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Could not restrict permissions for $($certificateFile.Name)." }
}

# The Windows host agent owns the OpenCode Desktop CLI and exposes its managed
# server only on the private WSL gateway address (never on the LAN interface).
$env:FOREMAN_HOST_AGENT_TOKEN = $hostAgentToken
$env:FOREMAN_HOST_AGENT_CERT = $agentCertificate
$env:FOREMAN_HOST_AGENT_KEY = $agentPrivateKey
$agentListeners = Get-NetTCPConnection -LocalPort 4320 -State Listen -ErrorAction SilentlyContinue
foreach ($listener in $agentListeners) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
  if ($process -and $process.CommandLine -like '*scripts/opencode-host-agent.mjs*') {
    Stop-Process -Id $listener.OwningProcess -Force
  } else {
    throw "Port 4320 is already used by another process (PID $($listener.OwningProcess))."
  }
}
$agent = Start-Process -FilePath "node" -ArgumentList @(
  "scripts/opencode-host-agent.mjs", $windowsHost
) -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 2
try {
  # Windows PowerShell 5.1 does not support Invoke-WebRequest -SkipCertificateCheck.
  # The agent certificate is pinned inside the Foreman container; this local
  # bootstrap probe only verifies that the freshly started process is responding.
  & node -e "const https=require('https');const request=https.get({hostname:'$windowsHost',port:4320,path:'/health',headers:{authorization:'Bearer '+process.env.FOREMAN_HOST_AGENT_TOKEN},rejectUnauthorized:false,timeout:5000},response=>{response.resume();if(response.statusCode!==200)process.exitCode=1;else process.stdout.write('Windows Host Agent healthy.\\n')});request.on('error',error=>{process.stderr.write(error.message+'\\n');process.exitCode=1});request.on('timeout',()=>request.destroy(new Error('Host Agent health check timed out')))"
  if ($LASTEXITCODE -ne 0) { throw "OpenCode host agent health check failed." }
} catch {
  Stop-Process -Id $agent.Id -Force -ErrorAction SilentlyContinue
  throw
}

$engineReady = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
  & wsl.exe -d Ubuntu -e sh -lc "cd '$linuxProjectRoot' && docker info --format '{{.ServerVersion}}'" *> $null
  if ($LASTEXITCODE -eq 0) { $engineReady = $true; break }
  Start-Sleep -Seconds 5
}
if (-not $engineReady) { throw "Docker Engine did not become ready within five minutes." }

& wsl.exe -d Ubuntu -e sh -lc "cd '$linuxProjectRoot' && docker compose up -d --no-build --pull never"
if ($LASTEXITCODE -ne 0) { throw "Could not start the Foreman Compose application." }

# Tailscale runs on Windows; Docker Engine runs inside WSL2. A tiny TCP relay
# preserves the original HTTPS Host/Origin headers while bridging that boundary.
$proxyPort = 4319
$listeners = Get-NetTCPConnection -LocalPort $proxyPort -State Listen -ErrorAction SilentlyContinue
foreach ($listener in $listeners) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
  if ($process -and $process.CommandLine -like '*scripts/tcp-proxy.mjs*') {
    Stop-Process -Id $listener.OwningProcess -Force
  } else {
    throw "Port $proxyPort is already used by another process (PID $($listener.OwningProcess))."
  }
}

$proxy = Start-Process -FilePath "node" -ArgumentList @(
  "scripts/tcp-proxy.mjs", "127.0.0.1", "$proxyPort", $wslIp, "4318"
) -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru
Start-Sleep -Seconds 2
try {
  $health = Invoke-WebRequest -Uri "http://127.0.0.1:$proxyPort/api/health" -Headers @{ Host = "127.0.0.1:4318" } -UseBasicParsing -TimeoutSec 5
  if ($health.StatusCode -ne 200) { throw "Foreman proxy health check returned HTTP $($health.StatusCode)." }
} catch {
  Stop-Process -Id $proxy.Id -Force -ErrorAction SilentlyContinue
  throw
}

$tailscale = Get-Command tailscale -ErrorAction SilentlyContinue
$tailscaleExe = if ($tailscale) { $tailscale.Source } else { $null }
if (-not $tailscale) {
  $tailscalePath = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
  if (Test-Path -LiteralPath $tailscalePath) { $tailscaleExe = $tailscalePath }
}
if (-not $tailscaleExe) { throw 'Tailscale CLI was not found. Install Tailscale for Windows first.' }
& $tailscaleExe serve --bg --https=8443 "http://127.0.0.1:$proxyPort"
if ($LASTEXITCODE -ne 0) { throw "Could not configure Tailscale Serve for Foreman." }
