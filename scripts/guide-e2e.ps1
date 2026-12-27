# Goes through `rech setup` on Windows as a person would: it looks at the windows with UI Automation, and uses a real mouse.
# ONLY for a disposable computer: it closes and ends Chrome, and loads the extension into Chrome's default profile.
#   powershell -NoProfile -STA -ExecutionPolicy Bypass -File scripts\guide-e2e.ps1 -Out <folder>
# Each case prints one line of JSON: { case, ok, reason, seconds }. Exit code 0 only if all are ok. What goes to <folder>
# (pictures, logs, events) has no tokens: every text goes through Cut, and Shot leaves out pages that could show one.
# For Windows PowerShell 5.1: this file is ASCII, and the C# in it is version 5.
param([string]$Out="$PWD\guide-e2e-out", [int]$TypeInto=0, [string]$Answer='')
$ErrorActionPreference='Stop'

Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices; using System.Threading;
public static class Hand {
  [StructLayout(LayoutKind.Sequential)] public struct Spot { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Spot spot);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Spot spot);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint which);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

  public static void KnowPixels() { try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { } SetProcessDPIAware(); }
  public static string Where() { Spot s; return GetCursorPos(out s) ? s.X + "," + s.Y : "nowhere"; }
  // As a mouse reports it, in 65536ths of the first screen.
  public static void Move(int x, int y) {
    int w = GetSystemMetrics(0), h = GetSystemMetrics(1);
    mouse_event(0x8001, (int)Math.Ceiling(x * 65536.0 / w), (int)Math.Ceiling(y * 65536.0 / h), 0, UIntPtr.Zero);
  }
  public static void Click(int x, int y) {
    Move(x, y); Thread.Sleep(250); mouse_event(2, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(80); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Drag(int x1, int y1, int x2, int y2) {
    Move(x1, y1); Thread.Sleep(400); mouse_event(2, 0, 0, 0, UIntPtr.Zero);
    try {
      Thread.Sleep(300);
      for (int i = 1; i <= 40; i++) { Move(x1 + (x2 - x1) * i / 40, y1 + (y2 - y1) * i / 40); Thread.Sleep(30); }
      // Chrome asks the page what it takes, which needs a moment and some more movement.
      for (int i = 0; i < 15; i++) { Move(x2 + i % 3 * 3, y2); Thread.Sleep(100); }
    } finally { mouse_event(4, 0, 0, 0, UIntPtr.Zero); }
  }
  /** The window at a place of the screen, with everything that belongs to it. */
  public static long At(int x, int y) { Spot s; s.X = x; s.Y = y; return GetAncestor(WindowFromPoint(s), 2).ToInt64(); }
  public static bool Front(long window) {
    if (GetForegroundWindow().ToInt64() == window) return true;
    keybd_event(0x12, 0, 1, UIntPtr.Zero); SetForegroundWindow(new IntPtr(window)); keybd_event(0x12, 0, 3, UIntPtr.Zero); Thread.Sleep(200);
    return GetForegroundWindow().ToInt64() == window;
  }
  public static void AskToClose(long window) { PostMessage(new IntPtr(window), 0x10, IntPtr.Zero, IntPtr.Zero); }

  [StructLayout(LayoutKind.Explicit, Size = 20)] public struct KeyRecord {
    [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public int IsDown; [FieldOffset(8)] public ushort Times;
    [FieldOffset(10)] public ushort Key; [FieldOffset(12)] public ushort Scan; [FieldOffset(14)] public ushort Letter; [FieldOffset(16)] public uint Held;
  }
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint process);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteConsoleInputW(IntPtr input, [In] KeyRecord[] keys, uint count, out uint written);
  /** Types into the terminal of a process, and presses Enter. */
  public static void Type(int process, string text) {
    FreeConsole();
    if (!AttachConsole((uint)process)) throw new Win32Exception();
    IntPtr input = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (input == new IntPtr(-1)) throw new Win32Exception();
    foreach (char c in text + "\r") {
      KeyRecord down = new KeyRecord(); down.Type = 1; down.IsDown = 1; down.Times = 1; down.Scan = 0; down.Held = 0; down.Letter = c; down.Key = c == '\r' ? (ushort)13 : (ushort)char.ToUpperInvariant(c);
      KeyRecord up = down; up.IsDown = 0;
      uint written; if (!WriteConsoleInputW(input, new KeyRecord[] { down, up }, 2, out written)) throw new Win32Exception();
    }
  }
}
'@
# In a process of its own: a process has only one terminal, and this one's belongs to whoever reads its output.
if ($TypeInto) { try { [Hand]::Type($TypeInto, $Answer); exit 0 } catch { exit 1 } }

$utf8=New-Object Text.UTF8Encoding($false); try { [Console]::OutputEncoding=$utf8 } catch { } # there may be no terminal
[Hand]::KnowPixels() # before anything asks for a size
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase
$deadline=(Get-Date).AddMinutes(14)
$repo=Split-Path $PSScriptRoot; $cli="$repo\rechrome-cli.mjs"; $rech="$env:USERPROFILE\.rechrome"; $work="$env:USERPROFILE\guide-e2e-work"
$raw=Join-Path $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }) 'guide-e2e-raw' # with tokens: never uploaded
foreach ($folder in $Out,$raw,$work) { [void](New-Item -ItemType Directory -Force $folder) }
$Out=(Resolve-Path -LiteralPath $Out).Path; $me=[Security.Principal.WindowsIdentity]::GetCurrent(); $sid=$me.User.Value
$AE=[Windows.Automation.AutomationElement]; $Kind=[Windows.Automation.ControlType]; $tick=[string][char]0x2713
$script:job=$null; $script:events=@{}; $script:passed=@{}; $script:results=@(); $script:why=''; $script:shots=0; $script:saidDone=$false; $script:sawGuide=$false; $script:site=$null; $script:port=0; $script:bun=''; $script:chrome=''

# ---------- texts ----------
function ReadText($path) {
  try {
    $stream=New-Object IO.FileStream($path,'Open','Read','ReadWrite,Delete')
    try { (New-Object IO.StreamReader($stream,$utf8)).ReadToEnd() } finally { $stream.Dispose() }
  } catch { '' }
}
# Without tokens and keys. The extension's token has 43 characters, its id only 32.
function Cut($text) {
  $text=[string]$text
  foreach ($match in [regex]::Matches((ReadText "$rech\listeners.json"),'"key"\s*:\s*"([^"]{8,})"')) { $text=$text.Replace($match.Groups[1].Value,'[cut]') }
  $text=$text -replace 'RECHROME_URL=[^\r\n]*','RECHROME_URL=[cut]' -replace '(://)[^/@\s"'']+@','$1[cut]@' -replace '((?:token|key)["'']?\s*[=:]\s*["'']?)[\w.%+/-]{12,}','$1[cut]'
  $text -replace 'rech1_\w+','[cut]' -replace '[\w-]{33,}','[cut]'
}
function Tail($text, $count=8) { $lines=@(($text -split "\r?\n") | Where-Object { $_.Trim() }); ($lines | Select-Object -Last $count | ForEach-Object { $_.Trim() }) -join ' | ' }
function Say($fields) {
  $line=$fields | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($line); [IO.File]::AppendAllText("$Out\results.jsonl","$line`n",$utf8)
}
# After every case, so that they are there also when the job runs out of time.
function CopyLogs {
  foreach ($file in @(Get-ChildItem -LiteralPath $raw -Filter *.log -ErrorAction SilentlyContinue)) { [IO.File]::WriteAllText("$Out\$($file.Name)",(Cut (ReadText $file.FullName)),$utf8) }
  foreach ($file in @(Get-ChildItem -LiteralPath "$rech\logs" -File -ErrorAction SilentlyContinue)) {
    $text=ReadText $file.FullName; if ($text.Length -gt 200000) { $text=$text.Substring($text.Length-200000) }
    [IO.File]::WriteAllText("$Out\rechrome-$($file.Name).txt",(Cut $text),$utf8)
  }
  foreach ($folder in @($script:events.Keys)) { [IO.File]::WriteAllText("$Out\events-$($script:events[$folder].job)-$folder.jsonl",(Cut $script:events[$folder].text),$utf8) }
}

# ---------- waiting: meanwhile the questions in the terminal are answered, and the window's events kept ----------
$prompts=@(@('Install oxmgr globally[^\r\n]*\[y/N\]:\s*$','y'), @('Choice \[1\]:\s*$',''), @('Add another profile\? \[y/N\]:\s*$',''), @('Share over:\s*$',''))
function Pump {
  # The window's folder is deleted with it.
  foreach ($folder in @(Get-ChildItem -LiteralPath "$rech\onboard" -Directory -ErrorAction SilentlyContinue)) {
    if (!$script:events.ContainsKey($folder.Name)) { $script:events[$folder.Name]=@{ job=$(if ($script:job) { $script:job.name } else { 'none' }); text='' } }
    $text=ReadText "$($folder.FullName)\events.jsonl"; if ($text) { $script:events[$folder.Name].text=$text }
  }
  if (!$script:job -or $null -ne (ExitCode)) { return }
  $text=ReadText $script:job.log
  if ($text.Length -le $script:job.answeredAt) { return }
  foreach ($prompt in $prompts) {
    if ($text -notmatch $prompt[0]) { continue }
    $script:job.answeredAt=$text.Length; Start-Sleep -Milliseconds 500
    $typing="-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -TypeInto $($script:job.terminal)"; if ($prompt[1]) { $typing+=" -Answer $($prompt[1])" }
    $typist=Start-Process powershell.exe -ArgumentList $typing -WindowStyle Hidden -PassThru; [void]$typist.Handle # else it has no exit code
    if (!$typist.WaitForExit(30000) -or $typist.ExitCode) { Say @{ note="typing into setup's terminal failed" } }
    return
  }
}
# What $waitFor gives, as soon as it is something. Null when it takes longer.
function Wait($waitSeconds, [scriptblock]$waitFor) {
  $waitEnd=(Get-Date).AddSeconds($waitSeconds)
  for (;;) {
    Pump
    $waitFound=try { & $waitFor } catch { $null }
    if ($waitFound) { return $waitFound }
    if ((Get-Date) -ge $deadline) { throw 'the time for the whole test is over' }
    if ((Get-Date) -ge $waitEnd) { return $null }
    Start-Sleep -Milliseconds 300
  }
}
function EventsNamed($wanted) {
  foreach ($folder in @($script:events.Values | Where-Object { $script:job -and $_.job -eq $script:job.name })) {
    foreach ($line in $folder.text -split "`n") { try { $entry=$line | ConvertFrom-Json; if ($entry.event -eq $wanted) { $entry } } catch { } }
  }
}

# ---------- setup in its terminal ----------
function CommandFile($name, $command) {
  $file="$raw\$name.cmd"; Remove-Item -LiteralPath "$raw\$name.log","$raw\$name.exit" -Force -ErrorAction SilentlyContinue
  [IO.File]::WriteAllText($file,"@echo off`r`ncd /d `"$work`"`r`n`"$($script:bun)`" `"$cli`" $command >`"$raw\$name.log`" 2>&1`r`n>`"$raw\$name.exit`" echo %errorlevel%`r`n",[Text.Encoding]::ASCII)
  $file
}
function ExitCodeOf($name) { if ((ReadText "$raw\$name.exit") -match '^\s*(-?\d+)\s*$') { [int]$Matches[1] } }
function ExitCode { ExitCodeOf $script:job.name }
function SetupLog { ReadText $script:job.log }
# What setup and its window wrote down about the window (rechrome's own log).
function WindowLog { ReadText "$rech\logs\setup.log" }
# How long the extension took to make its token. Opening its page hides that it made none, so that fails.
function TokenTime($log, $terminal) {
  if ($log -match '(?m) setup \d+: step: statusPage\r?$' -or $terminal -match 'Watching for the token automatically') { throw "the extension made no token in time by itself: setup had to open its page. Setup's log: $(Tail $log)" }
  if ($log -match '(?ms)^\[([^\]\r\n]+)\] setup \d+: step: token\r?$.*?^\[([^\]\r\n]+)\] setup \d+: step: done\r?$') {
    $from=$Matches[1]; $to=$Matches[2]; "the token took $([Math]::Round(([DateTimeOffset]::Parse($to)-[DateTimeOffset]::Parse($from)).TotalSeconds,1)) s of 15"
  } else { "setup's log doesn't say how long the token took" }
}
# In a window of its own, with a keyboard: setup then knows that somebody is there. Only what it prints goes to a file.
function StartSetup($name) {
  $script:job=$null; $file=CommandFile $name 'setup --profile Default'
  $console=Start-Process "$env:SystemRoot\System32\conhost.exe" -ArgumentList "cmd.exe /d /c `"$file`"" -PassThru
  $terminal=Wait 15 { (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($console.Id) AND Name='cmd.exe'" | Select-Object -First 1).ProcessId }
  if (!$terminal) { throw 'the terminal for setup did not start' }
  $script:job=@{ name=$name; log="$raw\$name.log"; terminal=$terminal; answeredAt=0 }
}
# Only setup itself: the daemon and Chrome live on, as after a crash.
function StopSetup {
  if (!$script:job -or $null -ne (ExitCode)) { return }
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$($script:job.terminal) AND Name='bun.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  try { [void](Wait 10 { $null -ne (ExitCode) }) } catch { } # out of time: the other cases still have to say so
}
function RunRech($name, $command, $limit=75) {
  $file=CommandFile $name $command
  [void](Start-Process cmd.exe -ArgumentList "/d /c `"$file`"" -WindowStyle Hidden -PassThru)
  $isOver=Wait $limit { $null -ne (ExitCodeOf $name) }
  @{ code=$(if ($isOver) { ExitCodeOf $name } else { "none after $limit s" }); text=(ReadText "$raw\$name.log") }
}
# Setup's window opens with the rights of a normal user, and so must Chrome: an administrator's Chrome takes no drag from it.
function StartAsPerson($file, $arguments) {
  $task="guide-e2e-$([guid]::NewGuid().ToString('N').Substring(0,8))"
  $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $principal=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
  $action=if ($arguments) { New-ScheduledTaskAction -Execute $file -Argument $arguments } else { New-ScheduledTaskAction -Execute $file } # it takes no empty one
  Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $task
}

# ---------- what is on the screen ----------
function Is($property, $value) { New-Object Windows.Automation.PropertyCondition($property,$value) }
function HandleOf($element) { [long]$element.Current.NativeWindowHandle }
function Guide { $AE::RootElement.FindAll('Children',(Is $AE::NameProperty 'rechrome setup')) | Where-Object { $_.Current.ClassName -like 'WindowsForms*' } | Select-Object -First 1 }
# All of its parts, because UI Automation doesn't know the kind of those of Windows Forms.
function GuideSays { $shown=Guide; if ($shown) { @($shown.FindAll('Descendants',[Windows.Automation.Condition]::TrueCondition) | ForEach-Object { try { $_.Current.Name } catch { } }) -join "`n" } }
function ChromeWindows {
  $ids=@(Get-Process chrome -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $AE::RootElement.FindAll('Children',(Is $AE::ClassNameProperty 'Chrome_WidgetWin_1')) | Where-Object { try { $_.Current.Name -and $ids -contains $_.Current.ProcessId } catch { $false } }
}
function TabsOf($window) { $window.FindAll('Descendants',(Is $AE::ControlTypeProperty $Kind::TabItem)) }
function TabNames { foreach ($window in @(ChromeWindows)) { foreach ($tab in @(TabsOf $window)) { [string]$tab.Current.Name } } }
function ExtensionsWindow { ChromeWindows | Where-Object { $_.Current.Name -like 'Extensions*' } | Select-Object -First 1 }
function Quoted($names) { if (@($names).Count) { '"'+(@($names) -join '", "')+'"' } else { 'none' } }
function Titles { Quoted @(ChromeWindows | ForEach-Object { $_.Current.Name }) }
function ClickOn($element, $window) {
  $rect=$element.Current.BoundingRectangle; if ($rect.IsEmpty) { throw "`"$($element.Current.Name)`" is not on the screen" }
  $x=[int]($rect.Left+$rect.Width/2); $y=[int]($rect.Top+$rect.Height/2)
  if ([Hand]::At($x,$y) -ne (HandleOf $window)) { throw "another window covers `"$($element.Current.Name)`" at $x,$y" }
  [Hand]::Click($x,$y)
}
# The extension's own pages show its token, or have it in their address. While one is open, only the guide's window is taken.
function IsSafeToShow { !@(ChromeWindows | Where-Object { $_.Current.Name -notmatch '^(Extensions|Index of|guide-e2e|New Tab|Open Chrome)' }).Count }
function Shot($name, [switch]$OnlyGuide) {
  try {
    $screen=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $area=$screen
    if ($OnlyGuide -or !(IsSafeToShow)) {
      $shown=Guide; if (!$shown) { return }
      $rect=$shown.Current.BoundingRectangle; $OnlyGuide=$true
      $area=[Drawing.Rectangle]::Intersect($screen,(New-Object Drawing.Rectangle([int]$rect.Left,[int]$rect.Top,[int]$rect.Width,[int]$rect.Height)))
    }
    $image=New-Object Drawing.Bitmap($area.Width,$area.Height); $canvas=[Drawing.Graphics]::FromImage($image)
    try {
      $canvas.CopyFromScreen($area.Left,$area.Top,0,0,$area.Size)
      # Such a page may have opened just now. The guide's window is always on top, and may have closed.
      if ($OnlyGuide) { if (!(Guide)) { return } } elseif (!(IsSafeToShow)) { return }
      $script:shots++; $image.Save(('{0}\{1:d2}-{2}.png' -f $Out,$script:shots,$name),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $canvas.Dispose(); $image.Dispose() }
  } catch { Say @{ note="no picture of ${name}: $(Cut $_.Exception.Message)" } }
}

# ---------- what the person does ----------
function CloseChrome {
  foreach ($window in @(ChromeWindows)) { [Hand]::AskToClose((HandleOf $window)) }
  if (!(Wait 20 { !(Get-Process chrome -ErrorAction SilentlyContinue) })) {
    Say @{ note="Chrome did not end by itself, so the test ended it. Windows: $(Cut (Titles))" }
    Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep 2
}
function OpenChrome {
  StartAsPerson $script:chrome "--profile-directory=Default http://127.0.0.1:$($script:port)/start"
  $window=Wait 60 { ChromeWindows | Where-Object { $_.Current.Name -like 'guide-e2e start*' } | Select-Object -First 1 }
  if (!$window) { throw "Chrome did not open its first page. Windows: $(Titles)" }
}
function WaitForGuide($limit) {
  $isThere=Wait $limit { (Guide) -or $null -ne (ExitCode) -or (SetupLog) -match "guide's window (did not open|could not be started|is gone)|Setup can't tell who|Nobody is signed in" }
  $shown=if ($isThere) { Guide }
  if (!$shown) { throw "setup's window did not open. Exit code: $(if ($null -ne (ExitCode)) { ExitCode } else { 'still running' }). Terminal: $(Tail (SetupLog))" }
  $shown
}
function CheckPage($tabsBefore) {
  $isSaid=Wait 45 { @(EventsNamed 'pageOpened').Count -or @(EventsNamed 'pageFailed').Count }
  $failed=@(EventsNamed 'pageFailed')
  if ($failed.Count) { throw "the window could not open the page: $($failed[0].why). Chrome's windows: $(Titles)" }
  if (!$isSaid) { throw "the window said neither pageOpened nor pageFailed within 45 s. Chrome's windows: $(Titles)" }
  $window=Wait 10 { ExtensionsWindow }; if (!$window) { throw "no window of Chrome shows the Extensions page: $(Titles)" }
  Start-Sleep 2 # a blank tab could still come
  $own=@(TabsOf $window | ForEach-Object { [string]$_.Current.Name }); $all=@(TabNames)
  $blank=@($all | Where-Object { $_ -match '^(New Tab|about:blank|Untitled|\s*$)' }); $left=@($all | Where-Object { $_ -like 'Open Chrome*' })
  if ($blank.Count) { throw "a blank tab stays: $(Quoted $all)" }
  if ($left.Count) { throw "the Extensions page is not in the same tab, setup's page is still open: $(Quoted $all)" }
  if ($own.Count -ne 1) { throw "the window with the Extensions page has $($own.Count) tabs, not 1: $(Quoted $own)" }
  if ($all.Count -ne $tabsBefore+1) { throw "there were $tabsBefore tabs before, and now $($all.Count): $(Quoted $all)" }
  $script:why="same tab, no blank one: $(Quoted $all)"
}
# A place on the page that no other window covers, as near to its middle as there is one.
function DropPoint($window) {
  $rect=$window.Current.BoundingRectangle; $handle=HandleOf $window; $best=$null; $bestFar=[double]::MaxValue
  foreach ($i in 2..18) { foreach ($j in 7..18) {
    $far=[Math]::Pow($rect.Width*($i-10)/20,2)+[Math]::Pow($rect.Height*($j-11)/20,2); $x=[int]($rect.Left+$rect.Width*$i/20); $y=[int]($rect.Top+$rect.Height*$j/20)
    if ($far -lt $bestFar -and [Hand]::At($x,$y) -eq $handle) { $best=@($x,$y); $bestFar=$far }
  } }
  $best
}
function DragFolder($window) {
  $shown=Guide; if (!$shown) { throw "setup's window is gone" }
  $item=$shown.FindFirst('Descendants',(Is $AE::NameProperty 'extension')); if (!$item) { throw "setup's window shows no folder to drag" }
  [void][Hand]::Front((HandleOf $window)); $to=@(DropPoint $window); if ($to.Count -ne 2) { throw 'the Extensions page is covered everywhere' }
  $rect=$item.Current.BoundingRectangle; $fromX=[int]($rect.Left+20); $fromY=[int]($rect.Top+$rect.Height/2); $already=@(EventsNamed 'dragged').Count+@(EventsNamed 'dragFailed').Count
  if ([Hand]::At($fromX,$fromY) -ne (HandleOf $shown)) { throw "another window covers the folder in setup's window" }
  [Hand]::Drag($fromX,$fromY,$to[0],$to[1])
  $isSaid=Wait 10 { @(EventsNamed 'dragged').Count+@(EventsNamed 'dragFailed').Count -gt $already }
  $failed=@(EventsNamed 'dragFailed'); if ($failed.Count) { throw "the window could not start the drag: $($failed[-1].why)" }
  if (!$isSaid) { throw "the window did not notice a drag from $fromX,$fromY to $($to[0]),$($to[1])" }
  [string]@(EventsNamed 'dragged')[-1].effect
}
# After a drop with Developer mode off, Chrome shows the files of the folder, in the same tab or in another one.
function BackToPage {
  foreach ($try in 1..3) {
    $window=ExtensionsWindow; if ($window) { return $window }
    foreach ($window in @(ChromeWindows)) {
      $tab=@(TabsOf $window | Where-Object { $_.Current.Name -like 'Extensions*' })[0]
      if (!$tab -and $window.Current.Name -like 'Index of*') { $tab=$window.FindAll('Descendants',(Is $AE::ControlTypeProperty $Kind::Button)) | Where-Object { $_.Current.Name -eq 'Back' } | Select-Object -First 1 }
      if ($tab) { [void][Hand]::Front((HandleOf $window)); ClickOn $tab $window; break }
    }
    $window=Wait 8 { ExtensionsWindow }; if ($window) { Start-Sleep 1; return $window }
  }
  throw "the way back to the Extensions page was not found. Chrome's windows: $(Titles)"
}
function DeveloperSwitch($window) {
  $found=$window.FindFirst('Descendants',(Is $AE::AutomationIdProperty 'devMode')); if ($found) { return $found }
  $window.FindAll('Descendants',(Is $AE::NameProperty 'Developer mode')) | Where-Object { StateOf $_ } | Select-Object -First 1
}
function StateOf($element) { $pattern=$null; if ($element.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) { [string]$pattern.Current.ToggleState } }
function CloseGuide($shown) {
  $button=$shown.FindAll('Descendants',(Is $AE::ControlTypeProperty $Kind::Button)) | Where-Object { $_.Current.AutomationId -eq 'Close' } | Select-Object -First 1
  if ($button) { ClickOn $button $shown; return 'by its X' }
  $rect=$shown.Current.BoundingRectangle; $x=[int]($rect.Right-24); $y=[int]($rect.Top+16)
  if ([Hand]::At($x,$y) -ne (HandleOf $shown)) { throw "another window covers the X of setup's window" }
  [Hand]::Click($x,$y); 'by the place of its X'
}

# ---------- the cases ----------
function Case($caseName, [string[]]$caseNeeds, [scriptblock]$caseBody) {
  $caseStart=Get-Date; $script:why=''; $isOk=$false
  $missing=@($caseNeeds | Where-Object { !$script:passed[$_] })
  if ($missing.Count) { $caseReason="not tried: it needs $($missing -join ', ')" }
  else {
    try { & $caseBody | Out-Null; $isOk=$true; $caseReason=$script:why }
    catch { $caseReason="$($_.Exception.Message)"; if ($_.InvocationInfo) { $caseReason+=" (line $($_.InvocationInfo.ScriptLineNumber))" }; Shot "failed-$caseName" }
  }
  $script:passed[$caseName]=$isOk; if (!$isOk) { $script:results+=$caseName }
  Say ([ordered]@{ case=$caseName; ok=$isOk; reason=(Cut $caseReason); seconds=[int]((Get-Date)-$caseStart).TotalSeconds })
  try { CopyLogs } catch { Say @{ note="logs: $(Cut $_.Exception.Message)" } }
}

try {
Case 'environment' @() {
  $session=(Get-Process -Id $PID).SessionId
  if ($session -eq 0) { throw "The runner's session can't show windows: it is session 0, the one of the services." }
  # A real window, and a look at the screen whether it is there.
  $form=New-Object Windows.Forms.Form; $form.FormBorderStyle='None'; $form.TopMost=$true; $form.ShowInTaskbar=$false; $form.StartPosition='Manual'; $form.BackColor=[Drawing.Color]::FromArgb(17,34,221)
  try {
    $form.SetBounds(40,40,200,200); $form.Show(); foreach ($i in 1..10) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
    $image=New-Object Drawing.Bitmap(1,1); $canvas=[Drawing.Graphics]::FromImage($image)
    try { $canvas.CopyFromScreen(140,140,0,0,$image.Size) } catch { throw "The runner's session can't show windows: nothing can be read from its screen ($($_.Exception.Message))." }
    $color=$image.GetPixel(0,0); if ($color.R -ne 17 -or $color.G -ne 34 -or $color.B -ne 221) { throw "The runner's session can't show windows: one was opened, but its screen doesn't show it." }
  } finally { $form.Dispose() }
  [Hand]::Move(300,200); Start-Sleep -Milliseconds 200; $at=[Hand]::Where()
  if ($at -notmatch '^(299|300|301),(199|200|201)$') { throw "The runner's session doesn't take mouse events: the pointer should be at 300,200 and is at $at." }

  [IO.File]::WriteAllText("$raw\task.ps1","`$level=(whoami.exe /groups | Out-String) -replace '(?s).*S-1-16-(\d+).*','`$1'`r`n[IO.File]::WriteAllText('$raw\task.txt',`"`$((Get-Process -Id `$PID).SessionId) `$level`")`r`n",[Text.Encoding]::ASCII)
  Remove-Item -LiteralPath "$raw\task.txt" -Force -ErrorAction SilentlyContinue
  try { StartAsPerson "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$raw\task.ps1`"" }
  catch { throw "The runner's session can't register an Interactive task: $($_.Exception.Message)" }
  $answer=Wait 30 { ReadText "$raw\task.txt" }
  if (!$answer) { throw "The runner's session can register an Interactive task, but it does not run: nobody is signed in at the screen, for Windows." }
  if (($answer -split ' ')[0] -ne [string]$session) { throw "An Interactive task runs in session $(($answer -split ' ')[0]), but the runner is in session $session. The test can't see setup's window from here." }

  # Setup tells by it who is signed in.
  $explorer='there'
  if (!@(Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }).Count) {
    StartAsPerson "$env:SystemRoot\explorer.exe"; $explorer='started by this test'
    if (!(Wait 15 { Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session } })) { throw "No explorer.exe runs in the runner's session, and none starts. Setup would say that nobody is signed in." }
    Start-Sleep 3
  }
  $script:bun=(Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source; if (!$script:bun) { throw 'bun.exe is not on PATH' }
  $script:chrome=@("$env:ProgramFiles\Google\Chrome\Application\chrome.exe","${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1; if (!$script:chrome) { throw 'Chrome is not installed' }
  if (!(Test-Path -LiteralPath "$repo\vendor\playwright-cli\playwright-cli.js")) { throw 'vendor is missing: scripts/vendor-cli.sh did not run' }
  $screen=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $isAdmin=(New-Object Security.Principal.WindowsPrincipal($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $script:why="session $session, screen $($screen.Width)x$($screen.Height), administrator: $isAdmin, tasks run with level $(($answer -split ' ')[1]), explorer: $explorer, language $([Globalization.CultureInfo]::CurrentUICulture.Name), Chrome $((Get-Item -LiteralPath $script:chrome).VersionInfo.ProductVersion), Windows $([Environment]::OSVersion.Version)"
}

Case 'chrome-profile' @('environment') {
  # Chrome's questions at its first start, off by its policies and a file. No switch: Chrome has to be as setup finds it.
  $policies='HKLM:\SOFTWARE\Policies\Google\Chrome'; if (!(Test-Path $policies)) { [void](New-Item -Path $policies -Force) }
  foreach ($policy in 'DefaultBrowserSettingEnabled','MetricsReportingEnabled','PromotionsEnabled') { [void](New-ItemProperty -Path $policies -Name $policy -PropertyType DWord -Value 0 -Force) }
  $data="$env:LOCALAPPDATA\Google\Chrome\User Data"; [void](New-Item -ItemType Directory -Force $data); if (!(Test-Path -LiteralPath "$data\First Run")) { [IO.File]::WriteAllText("$data\First Run",'') }
  [IO.File]::WriteAllText("$raw\site.ts",@'
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: r => new Response(`<!doctype html><title>${new URL(r.url).pathname === "/start" ? "guide-e2e start" : "guide-e2e page"}</title><h1>A page for the test</h1>`, { headers: { "Content-Type": "text/html" } }) });
await Bun.write(Bun.argv[2]!, String(site.port));
'@,$utf8)
  Remove-Item -LiteralPath "$raw\port.txt" -Force -ErrorAction SilentlyContinue
  $script:site=Start-Process $script:bun -ArgumentList "`"$raw\site.ts`" `"$raw\port.txt`"" -WindowStyle Hidden -PassThru
  $script:port=Wait 20 { if ((ReadText "$raw\port.txt") -match '^\d+$') { [int]$Matches[0] } }; if (!$script:port) { throw 'the local page is not served' }
  CloseChrome; OpenChrome
  if (!(Wait 40 { (Test-Path -LiteralPath "$data\Default\Preferences") -and (ReadText "$data\Local State") -match '"info_cache":\{"Default"' })) { throw 'Chrome wrote down no profile "Default" within 40 s' }
  Shot 'chrome'; $script:why='Chrome made the profile Default'
}

# (e) first: Chrome doesn't have the extension yet, so the window opens for sure.
Case 'e-closed-at-once' @('chrome-profile') {
  try {
    StartSetup 'e'
    try { $shown=WaitForGuide 150 }
    catch {
      # Not what is tested here, but nothing can be tested without a daemon.
      if ((SetupLog) -match 'Local management daemon verified' -or $env:RECH_DAEMON_MANAGER) { throw }
      Say @{ note="oxmgr could not run the daemon, trying pm2: $(Cut $_.Exception.Message)" }; StopSetup
      $install=Start-Process cmd.exe -ArgumentList '/d /c npm i -g pm2' -WindowStyle Hidden -PassThru; if (!$install.WaitForExit(120000)) { throw 'pm2 could not be installed' }
      $env:RECH_DAEMON_MANAGER='pm2'; StartSetup 'e-pm2'; $shown=WaitForGuide 90
    }
    $how=CloseGuide $shown
    if (!(Wait 15 { (SetupLog) -match "The guide's window was closed.*Setup goes on" })) { throw "closed $how, but setup did not say so within 15 s: $(Tail (SetupLog))" }
    Start-Sleep 5; Pump
    if ($null -ne (ExitCode)) { throw "setup said that it goes on, but ended with exit code $(ExitCode)" }
    if (Guide) { throw 'the window opened again' }
    if ((WindowLog) -notmatch '"by":"UserClosing"') { throw "setup's log doesn't say that a person closed the window: $(Tail (WindowLog))" }
    $script:why="closed $how; setup said so, and waits for the extension"
  } finally { StopSetup }
}

Case 'f-chrome-closed' @('chrome-profile') {
  CloseChrome; StartSetup 'f'; [void](WaitForGuide 150); CheckPage 0; Shot 'f-page'
}
Case 'f-setup-gone' @('f-chrome-closed') {
  if (!(Guide)) { throw 'its window was gone before setup was ended' }
  StopSetup; $since=Get-Date
  if (!(Wait 30 { !(Guide) })) { throw 'setup was ended, but its window is still there 30 s later' }
  $took=[int]((Get-Date)-$since).TotalSeconds
  if (!(Wait 5 { (WindowLog) -match 'window \d+: closed: setup is gone' })) { throw "its window closed after $took s, but did not write into the log why: $(Tail (WindowLog))" }
  $script:why="setup was ended, and its window closed itself after $took s"
}
StopSetup

Case 'g-window-killed' @('chrome-profile') {
  if (Guide) { [void](CloseGuide (Guide)) }
  try {
    StartSetup 'g'; $shown=WaitForGuide 150
    if (!(Wait 15 { @(EventsNamed 'shown').Count })) { throw 'the window did not say that it is up' }
    Start-Sleep 2; $since=Get-Date; Stop-Process -Id $shown.Current.ProcessId -Force
    if (!(Wait 15 { (SetupLog) -match "The guide's window is gone without a word" })) { throw "its process was ended, but setup did not notice within 15 s: $(Tail (SetupLog))" }
    $took=[int]((Get-Date)-$since).TotalSeconds
    if (!(Wait 15 { (SetupLog) -match 'Live setup guide: http' })) { throw "setup noticed it, but did not open its guide in the browser: $(Tail (SetupLog))" }
    if ($null -ne (ExitCode)) { throw "setup ended with exit code $(ExitCode)" }
    $script:why="its process was ended; setup noticed it after $took s, and opened its guide in the browser"
  } finally { StopSetup }
}

Case 'page' @('chrome-profile') {
  if (Guide) { [void](CloseGuide (Guide)) } # left by a case that failed
  CloseChrome; OpenChrome; $before=@(TabNames).Count
  StartSetup 'main'; [void](WaitForGuide 150); Shot 'guide-opens'
  try { CheckPage $before } finally { Shot 'page-open' }
}
# What the next ones need: the Extensions page, however it was opened. A blank tab is no reason to stop.
Case 'page-usable' @('chrome-profile') {
  if (!(Guide)) { throw "setup's window is not there" }
  $switch=Wait 20 { DeveloperSwitch (ExtensionsWindow) }; if (!$switch) { throw "no switch for Developer mode was found. Chrome's windows: $(Titles)" }
  $script:why="Developer mode: $(StateOf $switch)"
}

Case 'a-developer-mode-off' @('page-usable') {
  $window=ExtensionsWindow; $state=StateOf (DeveloperSwitch $window); if ($state -eq 'On') { throw 'Developer mode is on already' }
  $effect=DragFolder $window; Start-Sleep 1; Shot 'a-dropped'; $after=Titles
  $isSaid=Wait 25 { (GuideSays) -match 'Developer mode is off' }; Shot 'a-window-says' -OnlyGuide
  if (!$isSaid) { throw "the window doesn't say that Developer mode is off. The drop had the effect `"$effect`", Chrome showed $after, the window says: $((GuideSays) -replace "\r?\n",' | ')" }
  $script:why="effect `"$effect`", Chrome showed $after, and the window said that Developer mode is off"
}

Case 'b-developer-mode-on' @('page-usable') {
  $window=BackToPage; $switch=Wait 15 { DeveloperSwitch $window }; if (!$switch) { throw 'no switch for Developer mode was found' }
  if ((StateOf $switch) -eq 'On') { throw 'Developer mode is on already' }
  [void][Hand]::Front((HandleOf $window)); ClickOn $switch $window; $since=Get-Date
  if (!(Wait 4 { (StateOf (DeveloperSwitch $window)) -eq 'On' })) { throw 'a click on the switch did not turn Developer mode on' }
  $isTicked=Wait ([Math]::Max(1,15-((Get-Date)-$since).TotalSeconds)) { (GuideSays) -match "$tick 1\." }; $took=[Math]::Round(((Get-Date)-$since).TotalSeconds,1); Shot 'b-on'
  if (!$isTicked) { throw "no tick within 15 s. The window says: $((GuideSays) -replace "\r?\n",' | ')" }
  if ($took -gt 15) { throw "the tick came only after $took s" }
  $script:why="the tick came after $took s"
}

Case 'c-loaded' @('page-usable') {
  $window=BackToPage; $isStuck=$false; $asks=(GuideSays) -match 'Press F5'
  if ($script:passed['a-developer-mode-off']) {
    # A person who doesn't press F5: does Chrome take the folder?
    $effect=DragFolder $window; $isStuck=!(Wait 15 { (GuideSays) -match "$tick 2\." }); Shot 'c-without-f5'
    if ($isStuck -and !$asks) { throw 'Chrome does not take the folder without F5, and the window did not ask for it' }
    if ($isStuck) { $window=BackToPage }
  }
  if ($isStuck -or !$effect) {
    [void][Hand]::Front((HandleOf $window)); [Windows.Forms.SendKeys]::SendWait('{F5}'); Start-Sleep 3; $effect=DragFolder $window
  }
  $isLoaded=Wait 40 { $says=GuideSays; if ($says -match 'Done\.') { $script:saidDone=$true }; $says -match "$tick 2\." -or (SetupLog) -match '\[3/5\] Extension and token detected' }
  Shot 'c-loaded' -OnlyGuide
  if (!$isLoaded) { throw "not loaded within 40 s. The drop had the effect `"$effect`", Chrome shows $(Titles), the window says: $((GuideSays) -replace "\r?\n",' | ')" }
  $script:why="effect `"$effect`", stuck without F5: $isStuck, the window asks for F5: $asks"
}
Case 'c-token' @('c-loaded') {
  $isFound=Wait 60 { if ((GuideSays) -match 'Done\.') { $script:saidDone=$true }; (SetupLog) -match '\[3/5\] Extension and token detected' }
  if (!$isFound) { throw "no token within 60 s. Terminal: $(Tail (SetupLog))" }
  if (!$script:saidDone) { $script:saidDone=[bool](Wait 5 { (GuideSays) -match 'Done\.' }) }
  Shot 'c-done' -OnlyGuide; $took=TokenTime (WindowLog) (SetupLog)
  $script:why="found; $took; the window said Done: $($script:saidDone)"
}
Case 'c-exit-code' @('c-token') {
  $isOver=Wait 200 { $null -ne (ExitCode) }
  if (!$isOver) { throw "setup still runs after 200 s$(if ((SetupLog) -match 'Done! Test with') { ', although it said Done' }). Terminal: $(Tail (SetupLog))" }
  if ((ExitCode) -ne 0) { throw "exit code $(ExitCode). Terminal: $(Tail (SetupLog))" }
  if (!(Wait 12 { !(Guide) })) { throw "exit code 0, but its window is still there" }
  $script:why='exit code 0'
}
StopSetup

Case 'c-open' @('c-exit-code') {
  $opened=RunRech 'open' "open http://127.0.0.1:$($script:port)/page"; if ($opened.code -ne 0) { throw "rech open: exit code $($opened.code): $(Tail $opened.text)" }
  $title=RunRech 'eval' 'eval "() => document.title"'; Shot 'c-open'; $closed=RunRech 'close' 'close'
  if ($title.code -ne 0 -or $title.text -notmatch 'guide-e2e page') { throw "rech open ended with 0, but the page's title could not be read (exit code $($title.code)): $(Tail $title.text)" }
  if ($closed.code -ne 0) { throw "opened, and the title read, but rech close: exit code $($closed.code): $(Tail $closed.text)" }
  $script:why='opened, title read, closed'
}

Case 'd-second-setup' @('c-exit-code') {
  $script:sawGuide=$false
  try {
    StartSetup 'd'
    $isOver=Wait 200 { if (Guide) { $script:sawGuide=$true }; $script:sawGuide -or $null -ne (ExitCode) }
    if ($script:sawGuide) { Start-Sleep 2; Shot 'd-window' -OnlyGuide; throw "a window opened: $((GuideSays) -replace "\r?\n",' | '). Terminal: $(Tail (SetupLog))" }
    if (@($script:events.Values | Where-Object { $_.job -eq 'd' }).Count) { throw "setup wanted to open a window. Terminal: $(Tail (SetupLog))" }
    if (!$isOver) { throw "setup still runs after 200 s. Terminal: $(Tail (SetupLog))" }
    if ((ExitCode) -ne 0) { throw "no window, but exit code $(ExitCode). Terminal: $(Tail (SetupLog))" }
    if ((SetupLog) -notmatch 'Done! Test with') { throw "exit code 0, but setup did not say Done. Terminal: $(Tail (SetupLog))" }
    $script:why='no window, exit code 0'
  } finally { StopSetup }
}
Case 'tasks-gone' @('chrome-profile') {
  if (!$script:events.Count) { throw 'setup never opened its window, so there was no task to delete' }
  $tasks=@(Get-ScheduledTask -TaskName 'Rechrome Guide-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.TaskName }); if ($tasks.Count) { throw "tasks of setup's window are left: $($tasks -join ', ')" }
  $script:why='setup left none of the tasks that open its window'
}
}
catch { $script:results+='the test itself'; Say @{ case='the test itself'; ok=$false; reason=(Cut "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))") } }
finally {
  $script:job=$null
  if ($script:bun) { try { [void](RunRech 'status' 'status' 20) } catch { } }
  try { CopyLogs } catch { }
  Get-ScheduledTask -TaskName 'guide-e2e-*' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
  if ($script:site) { Stop-Process -Id $script:site.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $raw,"$work\.env.local" -Recurse -Force -ErrorAction SilentlyContinue
}
Say ([ordered]@{ case='all'; ok=!$script:results.Count; reason=$(if ($script:results.Count) { "not ok: $($script:results -join ', ')" } else { 'everything works' }) })
exit [int][bool]$script:results.Count
