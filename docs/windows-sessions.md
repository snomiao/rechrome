# Windows desktop sessions

Chrome's extension bridge must run in the same active Windows desktop session as
Chrome. A process manager started through SSH or a service can run `rech serve`
and its Playwright children in session 0, where extension connections time out.
Restarting Chrome does not fix the session boundary.

On Windows, serve checks its process session and discovers active Explorer
sessions belonging to the same user SID (including the WTS connection state,
so disconnected RDP sessions are excluded). If it is in session 0 or outside
those desktops, startup prints a warning and a complete PowerShell command.
`rech status` reports the serve PID/session and repeats the warning and command.
The daemon refreshes desktop discovery every 30 seconds. A probe failure is
reported as unknown, not as a healthy session. Custom shells without Explorer
may produce a warning even in an interactive session.

To repair, stop only the process manager's **rechrome** app, then run the printed
PowerShell command as the same user. If the manager runs elevated, stopping its
app may require an elevated shell. Leave the manager's other apps and Chrome
running. The command registers a clearly named, per-user task with
`LogonType Interactive`, starts it immediately, and wires it to future logons.
It reuses the task name, ignores concurrent starts, disables the default runtime
limit and battery shutdown, and retries failures. It reads the normal saved
machine configuration; temporary `RECHROME_URL` overrides and other credentials
are deliberately not copied into task arguments. Save the intended host
configuration with `rech setup` before using this command.

The serve and setup guide tasks use headless conhost so PowerShell starts without
a console window. The guide still shows its form on the interactive desktop.
Setup, upgrade and managed daemon startup migrate the current user's old serve
action and RechromePm2 logon entry in place. Running processes stay up.
Because conhost reports success even on a child failure, Task Scheduler restarts
nothing. PowerShell starts serve again itself, one minute after it ended for
whatever reason, up to three times. Once serve has run for 5 minutes, that count
starts anew.

So after a failed start the task stays Running and tries again each minute, and
`Start-ScheduledTask` does nothing meanwhile. When you have stopped what was in
the way, wait a minute and check `rech status`. Ending only the serve process
makes the task start it again.

If rechrome says that it could not update the Windows logon entries and
`rech setup` says so too, the task may have been registered from an elevated
shell. Then run the command from that message once in an administrator's
PowerShell as the same user:
`powershell -NoProfile -ExecutionPolicy Bypass -File "<package>\onboard\migrate-launchers.ps1"`.
Don't run all of `rech setup` there: it could start the process manager and the
daemon with administrator rights.

The command does not automatically stop an existing server. Do not leave the
old manager registration enabled: after verifying the task, remove only its
rechrome app and save the manager configuration (for pm2: `pm2 delete rechrome`
then `pm2 save --force`). Clients, including SSH/session-0 clients, can then use
the interactive server through the existing HTTP listener.

`rech status` reports the task as wired when it exists. The task intentionally
persists and can be inspected or stopped in Task Scheduler. To uninstall it,
stop and delete the `Rechrome Interactive Serve-<user SID>` task there; ordinary
`rech uninstall` only removes the process-manager app. Machines with multiple
active sessions for the same user should verify the reported serve session:
Task Scheduler chooses the interactive token rather than targeting a session ID.

## Setup's window

While somebody has to load the extension, `rech setup` opens a small window
(`onboard/guide.ps1`, run by Windows PowerShell) at the screen where the same user
is signed in. It opens the Extensions page in the right Chrome profile, holds the
extension's folder to drag onto it, and ticks a step once Chrome has saved it,
which can take 10 seconds. The extension makes the token that setup needs by itself, and
the window closes once setup has that. Nothing has to be copied. Only when no token comes
within 15 seconds (an extension from before 0.3.1, for example), the window opens a page of
the extension, which makes one.

- Setup starts it with a one-time task named `Rechrome Guide-<random>`, which it
  deletes as soon as the window is up. So the window appears at the screen also
  when setup runs over SSH, and it has no administrator rights: from a program
  with them, Chrome takes no drag.
- The window and setup talk through a folder of their own,
  `~/.rechrome/onboard/<random>`, with no token or key in it. The window closes when
  setup ends. After Ctrl+C it does so within 15 seconds. If that was before the window
  came up, its task stays until the next setup deletes it.
- To open the page, it starts Chrome with a page of setup's in a new window, and
  then types `chrome://extensions/` into that window's address bar. It presses Enter
  only when that window is in front and has the address. If it can't, it copies the
  address and says where to paste it.
- When the window doesn't come up within 20 seconds (a company policy may forbid
  the script), setup says so and opens its guide in the browser. Nobody signed in
  at the screen? Setup says that, too. In session 0, it opens no Chrome, but prints
  the address to open in the browser at the screen.
- What the window did and how it ended is in `~/.rechrome/logs/setup.log`. If it crashes,
  setup says so within a few seconds and opens its guide in the browser.
- Close it whenever you like: setup goes on, and prints the address of the guide.
- If the profile has an extension that works, but an old one or one from another folder,
  the window closes by itself when nobody uses it for 3 minutes. Setup then goes on with
  the extension that is there, and doesn't ask again after you closed the window.

At the end, setup looks which version of the extension Chrome runs. Chrome can go on
running an old one from its cache, although it has the new folder. From 0.2.6 on, the
extension reloads itself, and setup waits 45 seconds for that. If it only waits for a
session to end, setup says so and is done. Otherwise the window asks for the folder once
more, once only.

References: [Interactive task principals](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtaskprincipal)
and [task settings](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset).
