[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$KeyPath,
    [Parameter(Mandatory = $true)][string]$Server,
    [string]$User = 'root',
    [int]$SshPort = 22,
    [int]$RemoteBindPort = 17444,
    [int]$LocalPort = 7444,
    [string]$KnownHostsFile = ''
)

# Sets up a per-user outbound SSH reverse tunnel:
#   server 127.0.0.1:RemoteBindPort  ->  PC 127.0.0.1:LocalPort (TailRemote Direct Network)
# No administrator rights are required. Requires OpenSSH Client (built into Windows 10/11)
# and the public part of $KeyPath already installed in authorized_keys on the server with:
#   restrict,port-forwarding,permitlisten="127.0.0.1:17444",command="/bin/false"

$ErrorActionPreference = 'Stop'
$target = Join-Path $env:LOCALAPPDATA 'TailRemoteRelay'
New-Item -ItemType Directory -Force -Path $target | Out-Null

Copy-Item -LiteralPath $KeyPath -Destination (Join-Path $target 'tunnel_key') -Force
$keyDst = Join-Path $target 'tunnel_key'

if ($KnownHostsFile) {
    Copy-Item -LiteralPath $KnownHostsFile -Destination (Join-Path $target 'known_hosts') -Force
} elseif (-not (Test-Path (Join-Path $target 'known_hosts'))) {
    $scan = & ssh-keyscan -p $SshPort $Server 2>$null
    if (-not $scan) { throw "Could not fetch host key from $Server. Pass -KnownHostsFile." }
    $scan | Set-Content -Path (Join-Path $target 'known_hosts') -Encoding ASCII
}

$cmd = @"
@echo off
setlocal
set "DIR=%~dp0"
:loop
"C:\Windows\System32\OpenSSH\ssh.exe" -i "%DIR%tunnel_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="%DIR%known_hosts" -o HostKeyAlgorithms=+ssh-rsa -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o TCPKeepAlive=yes -o ConnectTimeout=15 -p $SshPort -N -R 127.0.0.1:${RemoteBindPort}:127.0.0.1:${LocalPort} ${User}@${Server} >> "%DIR%tunnel.log" 2>&1
timeout /t 5 /nobreak >nul
goto loop
"@
Set-Content -Path (Join-Path $target 'tunnel.cmd') -Value $cmd -Encoding ASCII

$vbs = "Set sh = CreateObject(`"WScript.Shell`")`r`nsh.Run `"cmd.exe /c `"`"$target\tunnel.cmd`"`"`", 0, False`r`n"
Set-Content -Path (Join-Path $target 'run-hidden.vbs') -Value $vbs -Encoding ASCII

$runValue = "wscript.exe `"$target\run-hidden.vbs`""
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'TailRemoteRelayTunnel' -Value $runValue

# Restrict folder/key to the current user and SYSTEM.
$me = "$env:USERDOMAIN\$env:USERNAME"
icacls $target /inheritance:r /grant:r "${me}:(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
icacls $keyDst /inheritance:r /grant:r "${me}:F" 'SYSTEM:F' | Out-Null

Start-Process wscript.exe -ArgumentList "`"$target\run-hidden.vbs`""
Write-Host "Tunnel started. Log: $target\tunnel.log"
Write-Host "Autostart: HKCU\Software\Microsoft\Windows\CurrentVersion\Run\TailRemoteRelayTunnel"
