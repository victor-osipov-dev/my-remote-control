[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$KeyPath,
    [Parameter(Mandatory = $true)][string]$Server,
    [string]$User = 'root',
    [int]$SshPort = 22,
    [int]$RemoteBindPort = 17444,
    [int]$LocalPort = 7444,
    [string]$KnownHostsFile = '',
    [string]$InstallDir = (Join-Path $env:ProgramData 'TailRemoteRelay'),
    [string]$TaskName = 'TailRemoteRelayTunnel'
)

# Installs a machine-wide (SYSTEM) scheduled task that keeps an outbound SSH reverse tunnel alive:
#   server 127.0.0.1:<RemoteBindPort>  ->  PC 127.0.0.1:<LocalPort> (TailRemote Direct Network)
#
# Run from an elevated PowerShell (Run as administrator). The public part of $KeyPath must already
# be installed in /root/.ssh/authorized_keys on the server with restrictions, for example:
#   restrict,port-forwarding,permitlisten="127.0.0.1:17444",command="/bin/false" ssh-ed25519 AAAA... name

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this script from an elevated PowerShell (Run as administrator).'
}

if (-not (Test-Path -LiteralPath $KeyPath)) { throw "Private key not found: $KeyPath" }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$keyDst = Join-Path $InstallDir 'tunnel_key'
Copy-Item -LiteralPath $KeyPath -Destination $keyDst -Force
if (Test-Path -LiteralPath ($KeyPath + '.pub')) {
    Copy-Item -LiteralPath ($KeyPath + '.pub') -Destination (Join-Path $InstallDir 'tunnel_key.pub') -Force
}

$knownHostsDst = Join-Path $InstallDir 'known_hosts'
if ($KnownHostsFile) {
    if (-not (Test-Path -LiteralPath $KnownHostsFile)) { throw "Known hosts file not found: $KnownHostsFile" }
    Copy-Item -LiteralPath $KnownHostsFile -Destination $knownHostsDst -Force
} elseif (-not (Test-Path -LiteralPath $knownHostsDst)) {
    $scan = & ssh-keyscan -p $SshPort $Server 2>$null
    if (-not $scan) {
        throw "Could not fetch host key from $Server. Pass -KnownHostsFile (ssh-keyscan may be missing on Windows)."
    }
    $scan | Set-Content -Path $knownHostsDst -Encoding ASCII
}

$tunnelCmd = @"
@echo off
setlocal
set "DIR=%~dp0"
:loop
"C:\Windows\System32\OpenSSH\ssh.exe" -i "%DIR%tunnel_key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="%DIR%known_hosts" -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o TCPKeepAlive=yes -o ConnectTimeout=15 -p $SshPort -N -R 127.0.0.1:${RemoteBindPort}:127.0.0.1:${LocalPort} ${User}@${Server} >> "%DIR%tunnel.log" 2>&1
timeout /t 5 /nobreak >nul
goto loop
"@
$tunnelCmdPath = Join-Path $InstallDir 'tunnel.cmd'
[System.IO.File]::WriteAllText($tunnelCmdPath, ($tunnelCmd -replace "`r?`n", "`r`n"), [System.Text.Encoding]::ASCII)

# Restrict the folder to SYSTEM and Administrators. OpenSSH (run as SYSTEM) requires the private
# key to be owned by SYSTEM and accessible only by SYSTEM, otherwise it rejects the key as "too open".
icacls $InstallDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' | Out-Null
icacls $InstallDir /grant:r 'Administrators:(OI)(CI)F' | Out-Null

icacls $knownHostsDst /inheritance:r /grant:r 'SYSTEM:F' | Out-Null
icacls $knownHostsDst /grant:r 'Administrators:F' | Out-Null
icacls $tunnelCmdPath /inheritance:r /grant:r 'SYSTEM:F' | Out-Null
icacls $tunnelCmdPath /grant:r 'Administrators:F' | Out-Null
$pubDst = Join-Path $InstallDir 'tunnel_key.pub'
if (Test-Path -LiteralPath $pubDst) {
    icacls $pubDst /inheritance:r /grant:r 'SYSTEM:F' | Out-Null
    icacls $pubDst /grant:r 'Administrators:F' | Out-Null
}
icacls $keyDst /inheritance:r /grant:r 'SYSTEM:F' | Out-Null
icacls $keyDst /setowner 'SYSTEM' | Out-Null

Import-Module ScheduledTasks
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\cmd.exe' -Argument ('/c "' + $tunnelCmdPath + '"')
$trigger = New-ScheduledTaskTrigger -AtStartup
try { $trigger.Delay = 'PT15S' } catch { }
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) -Hidden -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed SYSTEM task '$TaskName'."
Write-Host "Tunnel: server 127.0.0.1:${RemoteBindPort} -> PC 127.0.0.1:${LocalPort} (user ${User}@${Server}:${SshPort})"
Write-Host "Files:   $InstallDir"
Write-Host "Log:     $(Join-Path $InstallDir 'tunnel.log')"
