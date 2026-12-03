import { expect, test } from "bun:test";
import { windowsTaskControlScript } from "./windows-tray.ts";

const shell = Bun.which(process.platform === "win32" ? "powershell.exe" : "pwsh");
const opts = { task: "Rechrome Interactive Serve-fixture", action: "restart" as const, home: "C:\\fixture", bun: "C:\\bun.exe", script: "C:\\rech.ts", systemRoot: "C:\\Windows" };

// Exercise the generated script itself. Scheduler, WMI and process handles are fixture objects.
test.skipIf(!shell)("task control stops only the bound child and waits before restarting", () => {
  const fixture = String.raw`
$ErrorActionPreference = 'Stop'
function Method($obj, $name, $code) { Add-Member -InputObject $obj -MemberType ScriptMethod -Name $name -Value $code }
$plan = [PSCustomObject]@{ Path = 'C:\Windows\System32\wscript.exe'; Arguments = '//B //NoLogo C:\fixture\.rechrome\serve-interactive.vbs'; WorkingDirectory = 'C:\fixture' }
$instance = [PSCustomObject]@{ InstanceGuid = 'one'; EnginePID = 10 }
Method $instance Stop { Write-Output 'launcher-stop' | Out-Host; $script:stopped = $true }
$instances = [PSCustomObject]@{Count=1}
Method $instances Item { return $script:instance }
$actions = [PSCustomObject]@{Count=1}
Method $actions Item { return $script:plan }
$task = [PSCustomObject]@{Definition=@{Principal=@{UserId='fixture'}; Actions=$actions}}
Method $task GetInstances { if ($script:stopped) { return [PSCustomObject]@{Count=0} }; return $script:instances }
Method $task Run { Write-Output 'restart' | Out-Host }
$folder = [PSCustomObject]@{}
Method $folder GetTask { return $script:task }
$service = [PSCustomObject]@{}
Method $service Connect {}
Method $service GetFolder { return $script:folder }
function New-Object($ComObject) { if ($ComObject -ne 'Schedule.Service') { throw 'unexpected COM lookup' }; return $service }
$rows = @(
  @{ ProcessId=10; ParentProcessId=9; ExecutablePath=$plan.Path; CommandLine=($plan.Path + ' ' + $plan.Arguments); Owner='fixture'; SessionId=1; CreationDate=10 },
  @{ ProcessId=20; ParentProcessId=10; ExecutablePath='C:\bun.exe'; Owner='fixture'; SessionId=1; CreationDate=20; CommandLine='C:\bun.exe C:\rech.ts serve' },
  @{ ProcessId=30; ParentProcessId=99; ExecutablePath='C:\bun.exe'; Owner='fixture'; SessionId=1; CreationDate=30; CommandLine='C:\bun.exe C:\rech.ts serve' }
)
function Get-Process($Id) {
  $p = [PSCustomObject]@{ Id=$Id; Handle=7; StartTime=$Id; SessionId=1; HasExited=$false }
  Method $p Kill { Write-Output ("kill-" + $this.Id) | Out-Host }
  Method $p WaitForExit { Write-Output ("wait-" + $this.Id) | Out-Host; return !($this.Id -eq 20 -and $case -eq 'timeout') }
  return $p
}
function Get-CimInstance($ClassName,$Filter) {
  if ($Filter -notmatch '^(ParentProcessId|ProcessId)=(\d+)$') { throw 'unbounded process query' }
  $key=$Matches[1]; $value=[int]$Matches[2]
  $rows | Where-Object { $_[$key] -eq $value }
}
function Invoke-CimMethod($InputObject,$MethodName) { return @{Sid=$InputObject.Owner; ReturnValue=0} }
if ($case -eq 'owner') { $rows[1].Owner='another' }
if ($case -eq 'missing') { $rows[1].ParentProcessId=99 }
`;
  const script = windowsTaskControlScript(opts).replace("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", "'fixture'");
  for (const scenario of ["ok", "owner", "missing", "timeout"]) {
    const code = Buffer.from(`$case='${scenario}'\n${fixture}\n${script}`, "utf16le").toString("base64");
    const run = Bun.spawnSync([shell!, "-NoProfile", "-NonInteractive", "-EncodedCommand", code], { timeout: 25000, windowsHide: true });
    const out = run.stdout.toString().trim();
    expect(out).not.toContain("kill-30");
    if (scenario === "ok") {
      expect({ code: run.exitCode, diagnostic: run.exitCode === 0 ? "" : out + run.stderr.toString().slice(0, 500) }).toEqual({ code: 0, diagnostic: "" });
      expect(out.split(/\r?\n/)).toEqual(["launcher-stop", "wait-10", "kill-20", "wait-20", "restart"]);
    } else {
      expect(run.exitCode).toBe(1);
      expect(out).not.toContain("restart");
      if (scenario !== "timeout") expect(out).not.toContain("launcher-stop");
    }
  }
}, 120000);
