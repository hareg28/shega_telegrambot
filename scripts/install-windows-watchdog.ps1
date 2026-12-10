<#!
Installs a Windows Task Scheduler watchdog for local polling deployments.
Run from an elevated PowerShell prompt:
  powershell -ExecutionPolicy Bypass -File scripts\install-windows-watchdog.ps1
#>

$taskName = "Shega Procurement Bot Watchdog"
$projectPath = Split-Path -Parent $PSScriptRoot
$runnerPath = Join-Path $PSScriptRoot "run-bot-forever.cmd"

$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/d /c `"$runnerPath`"" -WorkingDirectory $projectPath
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 3650) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop
  Start-ScheduledTask -TaskName $taskName
  Write-Host "Installed and started '$taskName' as the system service."
} catch {
  # A standard Windows account cannot create a SYSTEM startup task. Install a
  # safe per-user fallback so the watchdog starts automatically on next sign-in.
  $userTrigger = New-ScheduledTaskTrigger -AtLogOn
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $userTrigger -Settings $settings -Force -ErrorAction Stop
  Start-ScheduledTask -TaskName $taskName
  Write-Warning "Administrator access was unavailable. Installed '$taskName' for the current user at sign-in."
}
