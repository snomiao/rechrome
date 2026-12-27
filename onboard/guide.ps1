param([string]$Dir, [switch]$SelfTest)
# The window in which `rech setup` shows on Windows how to load the extension. Setup starts it (onboard.ts) and decides
# everything: this only draws state.json, opens the Extensions page, holds the folder to drag, and writes what has happened
# to events.jsonl. It has no text of its own. For Windows PowerShell 5.1: this file is UTF-8 with BOM, and ASCII but for that.
$ErrorActionPreference='Stop'
$utf8=New-Object Text.UTF8Encoding($false)
$root=[IO.Path]::GetFullPath("$env:USERPROFILE\.rechrome"); $run=[IO.Path]::GetFullPath($Dir)
if ([IO.Path]::GetDirectoryName($run) -ne "$root\onboard") { exit 2 }
# The only folder that this window lets anybody drag, and the only pages that it opens.
$extension="$root\extension"; $page='chrome://extensions/'; $statusPage='chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/status.html'

function Report($name, $more=@{}) {
  $line=(@{ event=$name } + $more) | ConvertTo-Json -Compress
  # Setup may be reading it right now.
  foreach ($try in 1..5) { try { [IO.File]::AppendAllText("$run\events.jsonl", "$line`n", $utf8); return } catch { Start-Sleep -Milliseconds 50 } }
}
# An error that changes nothing for the person, for setup's log. Each only once: some would come every second.
$told=@{}
function Problem($at, $failure) {
  $why=$failure.Exception.Message
  if ($told.Count -lt 20 -and !$told["$at $why"]) { $told["$at $why"]=$true; Report 'problem' @{ at=$at; why=$why } }
}
# When setup doesn't listen any more, the window writes how it ended into that log itself.
function LogEnd($text) {
  try { [IO.File]::AppendAllText("$root\logs\setup.log", "[$([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture))] window ${PID}: $text`n", $utf8) } catch { }
}
function ReadState {
  try {
    $stream=New-Object IO.FileStream("$run\state.json",'Open','Read','ReadWrite,Delete')
    try { (New-Object IO.StreamReader($stream,$utf8)).ReadToEnd() | ConvertFrom-Json } finally { $stream.Dispose() }
  } catch { $null }
}

try {
# First of all, so that setup knows whose end to look for. It answers with the texts in this language.
Report 'started' @{ lang=[Globalization.CultureInfo]::CurrentUICulture.Name; pid=$PID }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Win -Name Api -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect rect);
[DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
[StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Info { public uint size; public IntPtr icon; public int sys; public int index; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string path; }
[DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern int SHGetStockIconInfo(uint id, uint flags, ref Info info);
'@
# Each screen may have its own scaling. Older versions of Windows only know the one of the first screen.
$isAware=$false; try { $isAware=[Win.Api]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { }
if (!$isAware) { [void][Win.Api]::SetProcessDPIAware() }
[Windows.Forms.Application]::EnableVisualStyles()

$current=$null; foreach ($i in 1..40) { $current=ReadState; if ($current -and $current.lang) { break }; Start-Sleep -Milliseconds 100 }
if (!$current) { throw 'setup has written nothing' }
$beat=$current.beat; $silent=0; $left=$null; $isOver=$false; $end='closed, as setup said'; $isClosed=$false; $isOpening=$false; $hasStatusPage=$false; $zoomed=0; $shownButtons=-1

# ---------- drawing: all sizes are for a screen without scaling ----------
$form=New-Object Windows.Forms.Form; $form.TopMost=$true; $form.FormBorderStyle='FixedDialog'; $form.MaximizeBox=$false; $form.AutoScaleMode='None'; $form.StartPosition='Manual'; $form.BackColor='White'
$family=[Drawing.SystemFonts]::MessageBoxFont.FontFamily; $placed=New-Object Collections.ArrayList
function Zoom { try { [Win.Api]::GetDpiForWindow($form.Handle)/96 } catch { $canvas=[Drawing.Graphics]::FromHwnd([IntPtr]::Zero); $canvas.DpiX/96; $canvas.Dispose() } }
function Px($n) { [int]($n*$script:zoomed) }
function Put($control, $into, $x, $y, $wide, $high, $size=0, $style='Regular') {
  $control.Tag=@($x,$y,$wide,$high,$size,$style); $into.Controls.Add($control); [void]$placed.Add($control)
}
function NewLabel { $label=New-Object Windows.Forms.Label; $label.UseMnemonic=$false; $label.AutoEllipsis=$true; $label }
# Again whenever the window has come to a screen with another scaling.
function Fit {
  $zoom=Zoom; if ($zoom -eq $script:zoomed) { return }
  $script:zoomed=$zoom; $form.ClientSize=New-Object Drawing.Size((Px 440),(Px 400))
  foreach ($control in $placed) {
    $x,$y,$wide,$high,$size,$style=$control.Tag
    $control.SetBounds((Px $x),(Px $y),(Px $wide),(Px $high))
    if ($size) { $control.Font=New-Object Drawing.Font($family,[single]($size*$zoom),[Drawing.FontStyle]$style,[Drawing.GraphicsUnit]::Pixel) }
  }
}
$who=NewLabel; Put $who $form 18 14 404 24 13
$first=NewLabel; Put $first $form 18 44 404 44 14
$second=NewLabel; Put $second $form 18 92 404 44 14
$box=New-Object Windows.Forms.Panel; $box.BackColor=[Drawing.Color]::FromArgb(238,245,255); $box.BorderStyle='FixedSingle'; $box.Cursor='Hand'; Put $box $form 18 142 404 116
$picture=New-Object Windows.Forms.PictureBox; $picture.SizeMode='Zoom'; Put $picture $box 24 20 72 72
$info=New-Object Win.Api+Info; $info.size=[Runtime.InteropServices.Marshal]::SizeOf($info)
if ([Win.Api]::SHGetStockIconInfo(3,0x100,[ref]$info) -eq 0) { $picture.Image=[Drawing.Icon]::FromHandle($info.icon).ToBitmap(); [void][Win.Api]::DestroyIcon($info.icon) }
$name=NewLabel; Put $name $box 116 22 276 26 17 'Bold'
$hint=NewLabel; Put $hint $box 116 54 276 48 13
$buttons=@(foreach ($i in 0..2) { $button=New-Object Windows.Forms.Button; Put $button $form 18 270 128 36 13; $button })
$note=NewLabel; Put $note $form 18 318 404 74 13

function Draw($state) {
  $form.Text=$state.title; $who.Text=$state.profile; $name.Text=$state.drag.label; $hint.Text=$state.drag.hint
  $steps=@($state.steps)
  foreach ($i in 0,1) {
    $label=@($first,$second)[$i]; $mark=''; $color='Black'
    if ($steps[$i].done) { $mark="$([char]0x2713) "; $color='Green' }
    $label.Text=$mark+$steps[$i].text; $label.ForeColor=$color
  }
  $note.Text=$state.note.text; $note.ForeColor=@{ info='DimGray'; good='Green'; bad='DarkRed' }[[string]$state.note.kind]
  $wanted=@($state.buttons)
  if ($wanted.Count -ne $script:shownButtons) {
    $script:shownButtons=$wanted.Count; $wide=(404-10*($wanted.Count-1))/[Math]::Max(1,$wanted.Count)
    foreach ($i in 0..2) { $buttons[$i].Tag=@((18+$i*($wide+10)),270,$wide,36,13,'Regular'); $buttons[$i].Visible=$i -lt $wanted.Count }
    $script:zoomed=0; Fit
  }
  foreach ($i in 0..2) { if ($i -lt $wanted.Count) { $buttons[$i].Name=$wanted[$i].id; $buttons[$i].Text=$wanted[$i].text } }
}
# Beside Chrome's window, or in the corner of its screen where there is no room.
function Place($chrome) {
  $rect=New-Object Win.Api+Rect; $isKnown=$chrome -and [Win.Api]::GetWindowRect([IntPtr]$chrome,[ref]$rect)
  if ($isKnown) { $screen=[Windows.Forms.Screen]::FromHandle([IntPtr]$chrome) } else { $screen=[Windows.Forms.Screen]::PrimaryScreen }
  $area=$screen.WorkingArea; $form.Location=New-Object Drawing.Point($area.Left,$area.Top); Fit # its size depends on the screen
  $gap=Px 16; $x=$area.Right-$form.Width-$gap; $room=$form.Width+2*$gap
  if ($isKnown -and ($area.Right-$rect.Right) -ge $room) { $x=$rect.Right+$gap }
  elseif ($isKnown -and ($rect.Left-$area.Left) -ge $room) { $x=$rect.Left-$form.Width-$gap }
  $form.Location=New-Object Drawing.Point([int]$x,[int]($area.Bottom-$form.Height-$gap))
}

# ---------- the Extensions page ----------
$AE=[Windows.Automation.AutomationElement]
$isChrome=New-Object Windows.Automation.PropertyCondition($AE::ClassNameProperty,'Chrome_WidgetWin_1')
$isEdit=New-Object Windows.Automation.PropertyCondition($AE::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
function Nap($ms) {
  $until=(Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $until) { [Windows.Forms.Application]::DoEvents(); if ($script:isClosed) { throw 'the window was closed' }; Start-Sleep -Milliseconds 40 }
}
function ValueOf($element) { try { $element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { '' } }
# Chrome drops chrome:// addresses from its command line. So it opens a page of setup's in a new window of the right profile,
# and the address then goes into the address bar of that window: the page's title tells which one it is.
function OpenPage {
  $wanted=$script:current.page; if (!$wanted -or $script:isOpening) { return }
  $script:isOpening=$true
  try {
    if ((Split-Path $wanted.chrome -Leaf) -ne 'chrome.exe') { throw 'not Chrome' }
    Start-Process -FilePath $wanted.chrome -ArgumentList @($wanted.args | ForEach-Object { '"'+$_+'"' })
    $window=$null
    foreach ($i in 1..60) {
      Nap 250
      foreach ($candidate in $AE::RootElement.FindAll('Children',$isChrome)) { try { if ($candidate.Current.Name -like "*$($wanted.id)*") { $window=$candidate; break } } catch { } }
      if ($window) { break }
    }
    if (!$window) { throw 'the new window of Chrome was not found' }
    $handle=[IntPtr]$window.Current.NativeWindowHandle; Place $handle
    $bar=$null
    foreach ($i in 1..24) {
      $edits=@(try { $window.FindAll('Descendants',$isEdit) } catch { }) # it may still be growing
      $bar=@($edits | Where-Object { (ValueOf $_) -like "*$($wanted.id)*" })[0]; if (!$bar -and $i -gt 8) { $bar=$edits[0] }
      if ($bar) { break }; Nap 250
    }
    if (!$bar) { throw 'no address bar' }
    [void][Win.Api]::SetForegroundWindow($handle); Nap 300; $bar.SetFocus()
    $value=$bar.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern); $value.SetValue($page); Nap 300
    # Enter goes to whatever is in front, so it has to be this window, with this address.
    if ([Win.Api]::GetForegroundWindow() -ne $handle) { throw 'the window is not in front' }
    if ($value.Current.Value -notlike '*chrome://extensions*') { throw 'the address is not in the bar' }
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    foreach ($i in 1..20) { Nap 250; if ($window.Current.Name -notlike "*$($wanted.id)*") { break } }
    if ($window.Current.Name -like "*$($wanted.id)*") { throw 'the page did not change' }
    Report 'pageOpened'
  } catch {
    if (!$script:isClosed) { $why=$_.Exception.Message; try { [Windows.Forms.Clipboard]::SetText($page) } catch { Problem 'copyPage' $_ }; Report 'pageFailed' @{ why=$why } }
  } finally { $script:isOpening=$false }
}

# The extension's own page, in the profile that has it. Setup may run where it can't start Chrome at this screen.
function OpenStatusPage {
  $wanted=$script:current.statusPage; if (!$wanted) { return }
  $script:hasStatusPage=$true; $given=@($wanted.args)
  if ((Split-Path $wanted.chrome -Leaf) -ne 'chrome.exe' -or $given.Count -ne 2 -or $given[0] -notlike '--profile-directory=*' -or $given[1] -ne $statusPage) { return }
  Start-Process -FilePath $wanted.chrome -ArgumentList @($given | ForEach-Object { '"'+$_+'"' })
}

# ---------- what the person does ----------
# Not "Move": let go over a folder of the Explorer, that would take the extension away from where Chrome looks for it.
function FolderData { $files=New-Object Collections.Specialized.StringCollection; [void]$files.Add($extension); $data=New-Object Windows.Forms.DataObject; $data.SetFileDropList($files); $data }
$drag={
  param($from,$mouse)
  try {
    if ($mouse.Button -ne [Windows.Forms.MouseButtons]::Left -or [IO.Path]::GetFullPath($script:current.drag.path) -ne $extension) { return }
    $effect=$box.DoDragDrop((FolderData),[Windows.Forms.DragDropEffects]'Copy,Link'); Report 'dragged' @{ effect=[string]$effect }
  } catch { Report 'dragFailed' @{ why=$_.Exception.Message } }
}
foreach ($control in $box,$picture,$name,$hint) { $control.Add_MouseDown($drag) }
$click={
  param($from)
  try {
    if ($from.Name -eq 'copyPath') { [Windows.Forms.Clipboard]::SetText($extension) } # first: setup then says that it is copied
    Report 'button' @{ id=$from.Name }
    if ($from.Name -eq 'openPage') { OpenPage } elseif ($from.Name -eq 'statusPage') { OpenStatusPage }
  } catch { Problem 'button' $_ } # another program may have the clipboard
}
foreach ($button in $buttons) { $button.Add_Click($click) }

function Tick {
  $state=ReadState
  if ($state -and $state.beat -ne $script:beat) { $script:beat=$state.beat; $script:silent=0; $script:current=$state; Draw $state } else { $script:silent++ }
  Fit
  if ($null -ne $script:current.close) {
    if ($null -eq $script:left) { $script:left=[int]$script:current.close; $script:isOver=$true } else { $script:left-- }
    if ($script:left -le 0) { $form.Close() }
  }
  elseif ($script:current.statusPage -and !$script:hasStatusPage -and !$script:isOpening) { OpenStatusPage }
  # Setup is gone. Counted here and not by the clock: that also goes on while the computer sleeps.
  elseif ($script:silent -ge 15 -or !(Test-Path -LiteralPath $run)) { $script:isOver=$true; $script:end='closed: setup is gone'; $form.Close() }
}

$session=(Get-Process -Id $PID).SessionId
if ($SelfTest) { # for the tests: everything but the window itself
  [void]$form.Handle; Fit; Draw $current
  Report 'shown' @{ session=$session; path=@((FolderData).GetFileDropList())[0]; step=$first.Text; buttons=@($buttons | ForEach-Object { $_.Text }); width=$form.ClientSize.Width }
  $form.Dispose(); exit 0
}
$timer=New-Object Windows.Forms.Timer; $timer.Interval=1000; $timer.Add_Tick({ try { Tick } catch { Problem 'tick' $_ } })
$form.Add_Shown({ try { Report 'shown' @{ session=$session }; $timer.Start(); OpenPage } catch { Problem 'shown' $_ } })
$form.Add_FormClosed({ $script:isClosed=$true; $timer.Stop(); if ($script:isOver) { LogEnd $script:end } else { Report 'closed' @{ by=[string]$_.CloseReason } } })
# It took so long that setup went on without it: then it must not open anything any more.
if (!(Test-Path -LiteralPath $run)) { LogEnd 'came too late: setup is gone'; exit 4 }
Draw $current; Place 0
[void]$form.ShowDialog()
if ($isOver -and (Test-Path -LiteralPath $run)) { Remove-Item -LiteralPath $run -Recurse -Force }
} catch { $why=$_.Exception.Message; if (Test-Path -LiteralPath $run) { Report 'failed' @{ why=$why } } else { LogEnd "failed: $why" }; exit 1 }
