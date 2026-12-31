param([switch]$AccidentsOnly)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$pythonPath = (Get-Command python.exe).Source
$pythonWindowless = Join-Path (Split-Path -Parent $pythonPath) 'pythonw.exe'
if (-not (Test-Path -LiteralPath $pythonWindowless)) { throw 'pythonw.exe missing' }
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)

function Register-RoadInsightUpdate($taskName, $scriptName, $trigger) {
    $scriptFile = Join-Path $project $scriptName
    if (-not (Test-Path -LiteralPath $scriptFile)) { throw "Missing $scriptFile" }
    $action = New-ScheduledTaskAction -Execute $pythonWindowless -Argument ('-X utf8 "' + $scriptFile + '"') -WorkingDirectory $project
    $existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existing -and $existing.Actions.Arguments -ne $action.Arguments) { throw "Task name already used: $taskName" }
    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Trigger $trigger -Force | Select-Object TaskName,State
}

$schedule = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'update_schedule.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$daily = foreach ($hour in $schedule.hours) {
    New-ScheduledTaskTrigger -Daily -At (Get-Date).Date.AddHours([int]$hour)
}
Register-RoadInsightUpdate 'RoadInsight-A1-A2-Daily' 'official_data.py' $daily
if ($AccidentsOnly) { return }

$next = (Get-Date).Date.AddMinutes(10 * ([Math]::Floor((Get-Date).TimeOfDay.TotalMinutes / 10) + 1))
$traffic = New-ScheduledTaskTrigger -Once -At $next -RepetitionInterval (New-TimeSpan -Minutes 10)
Register-RoadInsightUpdate 'RoadInsight-Traffic-10min' 'monitoring.py' $traffic
