# Rewrite only previous Rechrome launchers, without starting or stopping anything.
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# With another profile folder than the account's own (a test, for example), its entries are none of ours. The registry
# says which it is, whatever the variable says.
$real = [Microsoft.Win32.Registry]::GetValue("HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid", 'ProfileImagePath', $null)
if ($real -and $real -ne $env:USERPROFILE) { return }
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$hostExe = "$env:SystemRoot\System32\conhost.exe"
$prefix = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass '
$headless = '--headless "' + $ps + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass '
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$file = '-File "' + $env:USERPROFILE + '\.rechrome\pm2-logon.ps1"'
$old = '"' + $ps + '" ' + $prefix + $file
if ((Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).RechromePm2 -eq $old) {
    $new = '"' + $hostExe + '" ' + $headless + $file
    if ($new.Length -le 260) { Set-ItemProperty -Path $key -Name RechromePm2 -Value $new }
}

$name = "Rechrome Interactive Serve-$sid"
$task = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
if (!$task -or $task.Actions.Count -ne 1) { return }
$a = $task.Actions[0]
if ($a.Execute -ne $ps -or !$a.Arguments.StartsWith($prefix + '-Command "') -or
    !$a.Arguments.Contains('$env:RECH_SERVE_MANAGED=''1''')) { return }
# Keep the retry policy in sync with serveWithRetries in daemon-manager.ts.
$command = $a.Arguments.Substring($prefix.Length)
$marker = '$env:RECH_SERVE_MANAGED=''1''; '
$start = $command.IndexOf($marker)
$end = '; exit $LASTEXITCODE"'
if ($start -lt 0 -or !$command.EndsWith($end)) { return }
$start += $marker.Length
$serve = $command.Substring($start, $command.Length - $start - $end.Length)
if (!$serve.StartsWith('& ') -or !$serve.EndsWith(' serve')) { return }
$a.Execute = $hostExe
$a.Arguments = $headless + $command.Substring(0, $start) +
    'for ($i=0; $i -le 3; $i++) { if ($i) { Start-Sleep 60 }; $t=Get-Date; ' + $serve +
    '; if (((Get-Date)-$t).TotalMinutes -ge 5) { $i=0 } }; exit 1"'

Set-ScheduledTask -TaskPath '\' -TaskName $name -Action $a | Out-Null
