import { join } from "node:path";
import { expect, test } from "bun:test";
import { windowsGuideTaskCommand, windowsInteractiveServeCommand, windowsSessionProbeScript, windowsSessionWarning } from "./daemon-manager.ts";

const session = { pid: 123, sessionId: 0, userSid: "S-1-5-21-123", desktopSessionIds: [1] };

test("session zero explains the timeout and identifies the same-user desktop", () => {
  expect(windowsSessionWarning(session)).toContain("Windows session 0");
  expect(windowsSessionWarning(session)).toContain("Extension connection timeout");
  expect(windowsSessionWarning(session)).toContain("desktop session(s): 1");
});
test("active desktop is healthy; a disconnected/noninteractive session warns", () => {
  expect(windowsSessionWarning({ ...session, sessionId: 1 })).toBeUndefined();
  expect(windowsSessionWarning({ ...session, sessionId: 2 })).toContain("Windows session 2");
  expect(windowsSessionWarning({ ...session, desktopSessionIds: [] })).toContain("sign in to Windows first");
  expect(windowsSessionWarning({ ...session, sessionId: 2, desktopSessionIds: [1, 2] })).toBeUndefined();
});
test("probe scopes desktop discovery by owner SID and active WTS state", () => {
  const script = windowsSessionProbeScript(123);
  expect(script).toContain("ProcessId=123");
  expect(script).toContain("GetOwnerSid");
  expect(script).toContain(".Sid -eq $owner.Sid");
  expect(script).toContain("[RechromeSessionState]::Active($_.SessionId)");
  expect(script).toContain("WTSFreeMemory(buffer)");
  for (const pid of [0, -1, NaN, 1.5]) expect(() => windowsSessionProbeScript(pid)).toThrow();
});
test.skipIf(process.platform !== "win32")("the Windows probe returns the requested process and numeric sessions", () => {
  const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", windowsSessionProbeScript(process.pid)], { windowsHide: true, timeout: 15000 });
  expect(result.exitCode).toBe(0);
  const info = JSON.parse(result.stdout.toString());
  expect(info.pid).toBe(process.pid);
  expect(Number.isInteger(info.sessionId)).toBe(true);
  expect(info.userSid).toMatch(/^S-1-/);
  expect(Array.isArray(info.desktopSessionIds)).toBe(true);
  expect(info.desktopSessionIds.every((id: number) => Number.isInteger(id) && id > 0)).toBe(true);
});
const options = { bun: String.raw`C:\Program Files\Bun\bun.exe`, script: String.raw`C:\User's files\rechrome.ts`, nodeDirectory: String.raw`C:\Program Files\node`, home: String.raw`C:\User's files`, userSid: session.userSid };
test("hint uses an idempotent same-user interactive task without credentials or manager mutation", () => {
  const command = windowsInteractiveServeCommand(options);
  expect(command).toContain("-LogonType Interactive");
  expect(command).toContain("-MultipleInstances IgnoreNew");
  expect(command).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
  expect(command).toContain(String.raw`-Execute "$env:SystemRoot\System32\conhost.exe"`);
  expect(command).not.toContain("-WindowStyle");
  // However serve ended, it starts again, and a run of 5 minutes gives it all its tries back.
  expect(command).not.toContain("exit 0");
  expect(command).toContain("TotalMinutes -ge 5) { $i=0 } }; exit 1");
  expect(command).toContain("-AtLogOn");
  expect(command).toContain("-WorkingDirectory 'C:\\User''s files'");
  expect(command).toContain("Start-ScheduledTask -TaskName 'Rechrome Interactive Serve-S-1-5-21-123'");
  expect(command).toContain("User''''s files");
  expect(command).not.toMatch(/RECHROME_URL|token=|#key=|Stop-Process|pm2|Password/);
  expect(windowsInteractiveServeCommand(options)).toBe(command);
});

test.skipIf(process.platform !== "win32")("PowerShell parses the exact hint and preserves action quoting", () => {
  // Replace scheduler cmdlets with stubs, so this checks real PowerShell parsing
  // and nested command quoting without registering or starting anything.
  const script = `
function New-ScheduledTaskAction { param($Execute,$Argument,$WorkingDirectory) @{Execute=$Execute;Argument=$Argument} }
function New-ScheduledTaskPrincipal { param($UserId,$LogonType) }
function New-ScheduledTaskSettingsSet { param($MultipleInstances,$ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries,$RestartCount,$RestartInterval) }
function New-ScheduledTaskTrigger { param([switch]$AtLogOn,$User) }
function Register-ScheduledTask { param($TaskName,$Action,$Principal,$Settings,$Trigger,[switch]$Force) $Action.Argument | ConvertTo-Json -Compress | Write-Host }
function Start-ScheduledTask { param($TaskName) }
${windowsInteractiveServeCommand(options)}`;
  const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15000 });
  expect(result.exitCode).toBe(0);
  const action = JSON.parse(result.stdout.toString().trim());
  expect(action).toStartWith(String.raw`--headless "${process.env.SystemRoot}\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive`);
  expect(action).toContain("& 'C:\\Program Files\\Bun\\bun.exe' 'C:\\User''s files\\rechrome.ts' serve");
});

const guide = { task: "Rechrome Guide-0123", script: String.raw`C:\User's files\onboard\guide.ps1`, dir: String.raw`C:\User's files\.rechrome\onboard\0123`, userSid: session.userSid };
test("the guide's window comes from a one-time task: at the user's screen, without administrator rights, and told nothing but its folder", () => {
  const command = windowsGuideTaskCommand(guide);
  expect(command).toContain("-UserId 'S-1-5-21-123' -LogonType Interactive -RunLevel Limited");
  expect(command).toContain(String.raw`-STA -ExecutionPolicy Bypass -File "C:\User''s files\onboard\guide.ps1" -Dir "C:\User''s files\.rechrome\onboard\0123"')`);
  expect(command).toContain(String.raw`"$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"`);
  expect(command).toContain(String.raw`-Execute "$env:SystemRoot\System32\conhost.exe"`);
  expect(command).not.toContain("-WindowStyle");
  expect(command).toEndWith("Start-ScheduledTask -TaskName 'Rechrome Guide-0123'");
  // What a setup left behind that was ended before its window came up.
  expect(command).toMatch(/Get-ScheduledTask -TaskName 'Rechrome Guide-\*'.*-ne 'Running'.*Unregister-ScheduledTask.*Register-ScheduledTask -TaskName/);
  expect(command).not.toMatch(/-Trigger|RECHROME_URL|token|Highest/i); // it doesn't start again by itself
});

test.skipIf(process.platform !== "win32")("PowerShell parses the guide's task and preserves its quoting", () => {
  const script = `
function New-ScheduledTaskAction { param($Execute,$Argument) @{Execute=$Execute;Argument=$Argument} }
function New-ScheduledTaskPrincipal { param($UserId,$LogonType,$RunLevel) }
function New-ScheduledTaskSettingsSet { param($ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries) }
function Register-ScheduledTask { param($TaskName,$Action,$Principal,$Settings,[switch]$Force) $Action.Argument | ConvertTo-Json -Compress | Write-Host }
function Start-ScheduledTask { param($TaskName) }
function Get-ScheduledTask { [CmdletBinding()] param($TaskName) [pscustomobject]@{TaskName='old';State='Ready'}; [pscustomobject]@{TaskName='open';State='Running'} }
function Unregister-ScheduledTask { [CmdletBinding(SupportsShouldProcess)] param([Parameter(ValueFromPipeline)]$Task) process { Write-Host "deleted $($Task.TaskName)" } }
${windowsGuideTaskCommand(guide)}`;
  const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15000 });
  expect(result.exitCode).toBe(0);
  const [deleted, action, ...more] = result.stdout.toString().trim().split(/\r?\n/);
  expect([deleted, more]).toEqual(["deleted old", []]);
  expect(JSON.parse(action!)).toStartWith(String.raw`--headless "${process.env.SystemRoot}\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA`);
  expect(JSON.parse(action!)).toEndWith(`-File "${guide.script}" -Dir "${guide.dir}"`);
});

test("the migration writes the same loop as a new task", () => {
  const migration = require("node:fs").readFileSync(join(import.meta.dir, "onboard", "migrate-launchers.ps1"), "utf8");
  const [, before, after] = /'(for \([^']*)' \+ \$serve \+\s+'([^']*)'/.exec(migration)!;
  const fresh = windowsInteractiveServeCommand({ ...options, bun: "bun", script: "a.ts" });
  expect(fresh).toContain(`${before}& ''bun'' ''a.ts'' serve${after}`);
});

test.skipIf(process.platform !== "win32")("migration matches a new serve action and leaves it alone on a second run", () => {
  const migration = require("node:fs").readFileSync(join(import.meta.dir, "onboard", "migrate-launchers.ps1"), "utf8");
  const script = `
function Get-ItemProperty { [CmdletBinding()] param($Path) }
function Get-ScheduledTask { [CmdletBinding()] param($TaskPath,$TaskName) $fixture }
function Set-ScheduledTask { param($TaskPath,$TaskName,$Action) Write-Host $Action.Arguments }
$legacy = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$env:PATH=''C:\\Node;''+$env:PATH; $env:RECH_SERVE_MANAGED=''1''; & ''bun'' ''a.ts'' serve; exit $LASTEXITCODE"'
$fixture = @{Actions=@(@{Execute="$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"; Arguments=$legacy})}
$repair = { ${migration} }
$own = $env:USERPROFILE; $env:USERPROFILE = 'C:\\Elsewhere'
& $repair
Write-Host $fixture.Actions[0].Execute
$env:USERPROFILE = $own
& $repair
& $repair
Write-Host $fixture.Actions[0].Execute
`;
  const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15000 });
  expect(result.exitCode).toBe(0);
  const [untouched, args, exe, ...rest] = result.stdout.toString().trim().split(/\r?\n/);
  expect(rest).toEqual([]);
  expect(untouched).toEndWith("powershell.exe"); // another profile folder than the account's own
  expect(exe).toBe(join(process.env.SystemRoot!, "System32", "conhost.exe"));
  expect(args).toStartWith('--headless "');
  const fresh = windowsInteractiveServeCommand({ ...options, bun: "bun", script: "a.ts", nodeDirectory: "C:\\Node" });
  expect(fresh).toContain(args!.slice(args!.indexOf("-NoProfile")).replaceAll("'", "''"));
});
