#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! rechrome-tray — a native menu-bar / system-tray icon for the rechrome
//! `serve` daemon.
//!
//! It reflects daemon health at a glance and offers the common controls
//! (restart / stop / open / copy) so a non-technical user never needs a
//! terminal. NSStatusItem on macOS, Shell_NotifyIcon on Windows, via the
//! `tray-icon` crate over a `tao` event loop.
//!
//! State: it reads `RECHROME_URL` (env, else `~/.env.local`) and probes the
//! daemon's authenticated `GET /ping`. A 200 means the daemon is up *and* the
//! bearer key matches — the most common real failure is a rotated key after a
//! serve restart, which shows as "reachable" (port open) but not "healthy".
//! There is no push channel, so it polls.

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod imp {
    use std::io::{Read, Write};
    use std::net::{TcpStream, ToSocketAddrs};
    use std::process::Command;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use tao::event::{Event, StartCause};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

    const POLL_INTERVAL: Duration = Duration::from_secs(2);
    const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Health {
        Healthy,      // /ping → 200: daemon up and bearer key valid
        Reachable,    // port open but /ping not OK (e.g. rotated/rejected key)
        Down,         // nothing listening
        Unconfigured, // no RECHROME_URL yet (run `rech setup`)
    }

    struct Parsed {
        key: String,
        host: String,
        port: u16,
        https: bool,
        prefix: String,
        raw: String,
    }

    impl Parsed {
        fn origin(&self) -> String {
            format!(
                "{}://{}:{}{}",
                if self.https { "https" } else { "http" },
                self.host,
                self.port,
                self.prefix
            )
        }
    }

    /// Whether a desktop GUI session is available. On Linux there must be an X11
    /// or Wayland display; a headless box (SSH, CI, container) has neither, so we
    /// skip the tray rather than crash. macOS/Windows desktop sessions
    /// effectively always have a GUI — and if one somehow doesn't, tray creation
    /// fails and we bypass gracefully there too (see `run`).
    fn gui_available() -> bool {
        #[cfg(target_os = "linux")]
        {
            let has = |k: &str| std::env::var_os(k).map(|v| !v.is_empty()).unwrap_or(false);
            has("DISPLAY") || has("WAYLAND_DISPLAY")
        }
        #[cfg(not(target_os = "linux"))]
        {
            true
        }
    }

    /// `RECHROME_URL` from the environment, falling back to the first matching
    /// line in `~/.env.local` (where `rech` persists it).
    fn read_rechrome_url() -> Option<String> {
        if let Ok(v) = std::env::var("RECHROME_URL") {
            if !v.trim().is_empty() {
                return Some(v);
            }
        }
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .ok()?;
        let body = std::fs::read_to_string(format!("{home}/.env.local")).ok()?;
        for line in body.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("RECHROME_URL=") {
                let v = rest.trim().trim_matches(['"', '\'']);
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
        None
    }

    /// Parse `scheme://[key@]host[:port][/...][?...]`. rechrome puts the bearer
    /// key in the userinfo and no password, so a plain split is sufficient.
    fn parse_url(raw: &str) -> Option<Parsed> {
        let raw = raw.trim();
        let (scheme, rest) = raw.split_once("://")?;
        let https = scheme.eq_ignore_ascii_case("https");
        let authority = rest.split(['/', '?']).next().unwrap_or(rest);
        let path = rest[authority.len()..].split(['?', '#']).next().unwrap_or("").trim_matches('/');
        if path.chars().any(|c| c.is_control() || c == ' ') { return None; }
        let prefix = if path.is_empty() { "/".to_string() } else { format!("/{path}/") };
        let (key, hostport) = match authority.split_once('@') {
            Some((u, h)) => (u.to_string(), h),
            None => (String::new(), authority),
        };
        let default_port = if https { 443 } else { 80 };
        let (host, port) = match hostport.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse().unwrap_or(default_port)),
            None => (hostport.to_string(), default_port),
        };
        if host.is_empty() {
            return None;
        }
        Some(Parsed {
            key,
            host,
            port,
            https,
            prefix,
            raw: raw.to_string(),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[cfg(unix)]
        #[test]
        fn clipboard_retries_when_a_helper_starts_but_fails() {
            let tools: &[&[&str]] = &[
                &["sh", "-c", "cat >/dev/null; exit 1"],
                &["sh", "-c", r#"test "$(cat)" = 'clipboard fixture'"#],
            ];
            assert!(copy_with_tools("clipboard fixture", tools));
            assert!(!copy_with_tools("different text", tools));
        }

        #[test]
        fn the_menu_bar_shows_only_the_icon_on_macos() {
            for health in [Health::Healthy, Health::Reachable, Health::Down, Health::Unconfigured] {
                assert_eq!(title(health).is_none(), cfg!(target_os = "macos"));
            }
        }

        #[test]
        fn the_icon_is_the_app_icon_and_its_color_tells_the_state() {
            let mut tiles = std::collections::HashSet::new();
            for health in [Health::Healthy, Health::Reachable, Health::Down, Health::Unconfigured] {
                let pixels = icon_pixels(health, 32);
                let at = |x: usize, y: usize| -> [u8; 4] { pixels[(y * 32 + x) * 4..][..4].try_into().unwrap() };
                let tile = at(16, 1);
                assert_eq!(tile[3], 255);
                assert_eq!(at(0, 0)[3], 0, "the corners are cut off");
                assert_eq!(at(10, 16), [255; 4], "the left half of the ring is filled");
                assert_eq!(at(21, 16), tile, "the right half shows the tile");
                tiles.insert(tile);
            }
            assert_eq!(tiles.len(), 4);
        }

        #[test]
        fn prefixed_urls_keep_path_without_credentials_or_query() {
            let p = parse_url("http://secret@localhost:13776/rechrome?profile=qa").unwrap();
            assert_eq!(p.prefix, "/rechrome/");
            assert_eq!(p.origin(), "http://localhost:13776/rechrome/");
            assert_eq!(parse_url("http://localhost:13775?profile=qa").unwrap().prefix, "/");
        }

        #[test]
        fn health_probe_uses_prefix() {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(PROBE_TIMEOUT)).unwrap();
                let mut buffer = [0; 1024];
                let count = socket.read(&mut buffer).unwrap();
                assert!(String::from_utf8_lossy(&buffer[..count]).starts_with("GET /rechrome/ping HTTP/1.0"));
                socket.write_all(b"HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n").unwrap();
            });
            let p = parse_url(&format!("http://secret@127.0.0.1:{port}/rechrome/")).unwrap();
            assert!(probe(&p) == Health::Healthy);
            server.join().unwrap();
        }
    }

    fn probe(p: &Parsed) -> Health {
        let addr = match (p.host.as_str(), p.port)
            .to_socket_addrs()
            .ok()
            .and_then(|mut it| it.next())
        {
            Some(a) => a,
            None => return Health::Down,
        };
        let mut stream = match TcpStream::connect_timeout(&addr, PROBE_TIMEOUT) {
            Ok(s) => s,
            Err(_) => return Health::Down,
        };
        // We can't speak TLS without a crate; a remote https daemon being
        // reachable is the best signal we cheaply have.
        if p.https {
            return Health::Reachable;
        }
        let _ = stream.set_read_timeout(Some(PROBE_TIMEOUT));
        let _ = stream.set_write_timeout(Some(PROBE_TIMEOUT));
        let req = format!(
            "GET {}ping HTTP/1.0\r\nHost: {}:{}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            p.prefix, p.host, p.port, p.key
        );
        if stream.write_all(req.as_bytes()).is_err() {
            return Health::Reachable;
        }
        let mut buf = [0u8; 256];
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => {
                let head = String::from_utf8_lossy(&buf[..n]);
                let status_line = head.lines().next().unwrap_or("");
                if status_line.contains(" 200") {
                    Health::Healthy
                } else {
                    // Port open but request rejected — e.g. 401 from a rotated key.
                    Health::Reachable
                }
            }
            _ => Health::Reachable,
        }
    }

    /// A program to start. The tray has no console on Windows, so each would open one of its own there.
    fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
        #[allow(unused_mut)]
        let mut cmd = Command::new(program);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        cmd
    }

    /// Whether `pm` (oxmgr `list` / pm2 `jlist`) has exactly `rechrome` registered. Exact match:
    /// other processes' names and paths often contain "rechrome" too (e.g. `rechrome-serve`).
    fn pm_registers_rechrome(pm: &str, list: &str) -> bool {
        // npm-installed managers are `.cmd` shims on Windows, which only cmd.exe resolves.
        let mut cmd = if cfg!(target_os = "windows") {
            let mut c = command("cmd");
            c.args(["/C", pm]);
            c
        } else {
            command(pm)
        };
        cmd.arg(list)
            .output()
            .map(|o| {
                let out = String::from_utf8_lossy(&o.stdout);
                out.contains("\"name\":\"rechrome\"")
                    || out
                        .split(|c: char| c.is_whitespace() || "│|┃".contains(c))
                        .any(|t| t == "rechrome")
            })
            .unwrap_or(false)
    }

    /// The manager that owns the daemon, mirroring `rech`'s choice: RECH_DAEMON_MANAGER if set,
    /// else whichever manager has `rechrome` registered, else the platform default (pm2 on
    /// Windows, where rech prefers it over stock non-winfix oxmgr; oxmgr elsewhere).
    fn pm_bin() -> &'static str {
        match std::env::var("RECH_DAEMON_MANAGER")
            .map(|v| v.to_lowercase())
            .as_deref()
        {
            Ok("pm2") => return "pm2",
            Ok("oxmgr") => return "oxmgr",
            _ => {}
        }
        if pm_registers_rechrome("oxmgr", "list") {
            "oxmgr"
        } else if pm_registers_rechrome("pm2", "jlist") {
            "pm2"
        } else if cfg!(target_os = "windows") {
            "pm2"
        } else {
            "oxmgr"
        }
    }

    /// `bunx <pm> <verb> rechrome` — mirrors how `rech` manages the daemon.
    fn pm_action(verb: &str) {
        let _ = command("bunx")
            .args(["-y", pm_bin(), verb, "rechrome"])
            .spawn();
    }

    /// The settings window (`rech ui`): the one that `rech` named when it started the tray, or one on PATH.
    /// None where it isn't installed.
    fn settings_app() -> Option<std::path::PathBuf> {
        let name = if cfg!(windows) { "rechrome-settings.exe" } else { "rechrome-settings" };
        std::env::var_os("RECH_UI_BIN")
            .map(std::path::PathBuf::from)
            .into_iter()
            .chain(std::env::var_os("PATH").iter().flat_map(std::env::split_paths).map(|dir| dir.join(name)))
            .find(|path| path.is_file())
    }

    /// `rech ui`, which fetches the settings window and opens it. `rech` says how to run it when it started the tray,
    /// and only where there is a window to fetch.
    fn rech_ui() -> Option<Command> {
        let mut cmd = command(std::env::var_os("RECH_TRAY_RUNTIME")?);
        cmd.arg(std::env::var_os("RECH_TRAY_SCRIPT")?).arg("ui");
        Some(cmd)
    }

    /// What `rech ui` is doing.
    const IDLE: u8 = 0;
    const GETTING: u8 = 1;
    const FAILED: u8 = 2;

    fn settings_text(state: u8) -> &'static str {
        match state {
            GETTING => "Settings…  (opening)",
            FAILED => "Settings…  (failed: `rech ui` says why)",
            _ => "Settings…",
        }
    }

    fn open_in_browser(url: &str) {
        #[cfg(target_os = "macos")]
        let _ = command("open").arg(url).spawn();
        #[cfg(target_os = "windows")]
        let _ = command("cmd").args(["/C", "start", "", url]).spawn();
        #[cfg(target_os = "linux")]
        let _ = command("xdg-open").arg(url).spawn();
    }

    fn copy_to_clipboard(text: &str) {
        // Prefer a Wayland clipboard when available, then try the X11 tools.
        let tools: &[&[&str]] = if cfg!(target_os = "macos") {
            &[&["pbcopy"]]
        } else if cfg!(target_os = "windows") {
            &[&["clip"]]
        } else {
            &[&["wl-copy"], &["xclip", "-selection", "clipboard"], &["xsel", "--clipboard", "--input"]]
        };
        copy_with_tools(text, tools);
    }

    fn copy_with_tools(text: &str, tools: &[&[&str]]) -> bool {
        for tool in tools {
            if tool[0] == "wl-copy" && std::env::var_os("WAYLAND_DISPLAY").is_none() {
                continue;
            }
            let mut cmd = command(tool[0]);
            cmd.args(&tool[1..]).stdin(std::process::Stdio::piped());
            if let Ok(mut child) = cmd.spawn() {
                let written = child.stdin.take().is_some_and(|mut stdin| {
                    stdin.write_all(text.as_bytes()).is_ok()
                });
                // Reap even after a broken pipe. A helper can also read everything
                // and then fail to connect to the display.
                let exited_ok = child.wait().is_ok_and(|status| status.success());
                if written && exited_ok {
                    return true;
                }
            }
        }
        false
    }

    /// The app icon: on a rounded tile, a white ring with its left half filled. The tile has the app's blue
    /// while all is well; another color means something is wrong, and the tooltip and the menu say what.
    /// The proportions are those of ui/src-tauri/icons/icon.png.
    fn icon_pixels(health: Health, size: u32) -> Vec<u8> {
        let tile: [f32; 3] = match health {
            Health::Healthy => [47.0, 111.0, 219.0],  // the app's blue
            Health::Reachable => [255.0, 204.0, 0.0], // amber
            Health::Down => [255.0, 69.0, 58.0],      // red
            Health::Unconfigured => [142.0, 142.0, 147.0], // grey
        };
        let side = size as f32;
        let (corner, ring, inside) = (0.219 * side, 0.345 * side, 0.293 * side);
        // How much of a pixel lies inside a shape whose edge is `distance` away (negative: inside).
        let cover = |distance: f32| (0.5 - distance).clamp(0.0, 1.0);
        let mut rgba = Vec::with_capacity((size * size * 4) as usize);
        for y in 0..size {
            for x in 0..size {
                let (dx, dy) = (x as f32 + 0.5 - side / 2.0, y as f32 + 0.5 - side / 2.0);
                let (qx, qy) = (dx.abs() - side / 2.0 + corner, dy.abs() - side / 2.0 + corner);
                let edge = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - corner;
                let from_center = dx.hypot(dy);
                let white = cover(from_center - ring) * (1.0 - cover(from_center - inside) * cover(-dx));
                rgba.extend(tile.map(|c| (c + (255.0 - c) * white).round() as u8));
                rgba.push((cover(edge) * 255.0).round() as u8);
            }
        }
        rgba
    }

    fn make_icon(health: Health) -> Icon {
        const SIZE: u32 = 32;
        // Two pixels per point: macOS draws it 16 points high, like the icons next to it.
        Icon::from_rgba_with_scale(icon_pixels(health, SIZE), SIZE, SIZE, 2.0).expect("valid RGBA")
    }

    fn status_text(parsed: &Option<Parsed>, health: Health) -> String {
        match (parsed, health) {
            (_, Health::Unconfigured) => "rechrome: not configured (run `rech setup`)".into(),
            (Some(p), Health::Healthy) => format!("rechrome: connected ✓  {}:{}", p.host, p.port),
            (Some(p), Health::Reachable) => {
                format!("rechrome: reachable, key rejected?  {}:{}", p.host, p.port)
            }
            (Some(p), Health::Down) => format!("rechrome: not running  {}:{}", p.host, p.port),
            (None, _) => "rechrome: not configured (run `rech setup`)".into(),
        }
    }

    /// The text next to the icon. None on macOS: room in the menu bar is scarce, and the icon is enough.
    fn title(health: Health) -> Option<&'static str> {
        if cfg!(target_os = "macos") {
            return None;
        }
        Some(match health {
            Health::Healthy => "rech ✓",
            Health::Reachable => "rech ~",
            Health::Down => "rech ✗",
            Health::Unconfigured => "rech ?",
        })
    }

    pub fn run() -> ! {
        // Headless / no-GUI session → bypass the tray entirely (exit cleanly so
        // callers like `rech setup` aren't disrupted on a server or over SSH).
        if !gui_available() {
            eprintln!("rechrome-tray: no desktop GUI session detected — skipping tray.");
            std::process::exit(0);
        }

        #[allow(unused_mut)]
        let mut event_loop = EventLoopBuilder::new().build();

        #[cfg(target_os = "macos")]
        {
            use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
            event_loop.set_activation_policy(ActivationPolicy::Accessory);
        }

        // Menu items are created once (stable ids) and only their text/state is
        // refreshed on each poll.
        let status_item = MenuItem::new("rechrome: …", false, None);
        let settings_item = MenuItem::new("Settings…", true, None);
        let open_item = MenuItem::new("Open status page", true, None);
        let restart_item = MenuItem::new("Restart daemon", true, None);
        let stop_item = MenuItem::new("Stop daemon", true, None);
        let copy_item = MenuItem::new("Copy RECHROME_URL", true, None);
        let hide_item = MenuItem::new("Hide  (run `rech tray show` to restore)", true, None);

        let (open_id, restart_id, stop_id, copy_id, hide_id) = (
            open_item.id().clone(),
            restart_item.id().clone(),
            stop_item.id().clone(),
            copy_item.id().clone(),
            hide_item.id().clone(),
        );

        let menu = Menu::new();
        let _ = menu.append_items(&[
            &status_item,
            &PredefinedMenuItem::separator(),
            &open_item,
            &restart_item,
            &stop_item,
            &copy_item,
            &PredefinedMenuItem::separator(),
            &hide_item,
        ]);

        if settings_app().is_some() || rech_ui().is_some() {
            let _ = menu.insert(&settings_item, 1);
        }

        let settings_state = Arc::new(AtomicU8::new(IDLE));
        let mut tray: Option<TrayIcon> = None;
        let mut current: Option<Parsed> = None;
        let mut last_health: Option<Health> = None;
        let menu_channel = MenuEvent::receiver();

        let refresh = |tray: &Option<TrayIcon>,
                       status_item: &MenuItem,
                       current: &mut Option<Parsed>,
                       last_health: &mut Option<Health>| {
            let parsed = read_rechrome_url().and_then(|u| parse_url(&u));
            let health = match &parsed {
                None => Health::Unconfigured,
                Some(p) => probe(p),
            };
            status_item.set_text(status_text(&parsed, health));
            if Some(health) != *last_health {
                if let Some(t) = tray.as_ref() {
                    let _ = t.set_icon(Some(make_icon(health)));
                    t.set_title(title(health));
                    let _ = t.set_tooltip(Some(status_text(&parsed, health)));
                }
                *last_health = Some(health);
            }
            *current = parsed;
        };

        event_loop.run(move |event, _, control_flow| {
            *control_flow = ControlFlow::WaitUntil(Instant::now() + POLL_INTERVAL);

            match event {
                Event::NewEvents(StartCause::Init) => {
                    let parsed = read_rechrome_url().and_then(|u| parse_url(&u));
                    let health = match &parsed {
                        None => Health::Unconfigured,
                        Some(p) => probe(p),
                    };
                    status_item.set_text(status_text(&parsed, health));
                    let mut builder = TrayIconBuilder::new()
                        .with_menu(Box::new(menu.clone()))
                        .with_tooltip(status_text(&parsed, health))
                        .with_icon(make_icon(health));
                    if let Some(title) = title(health) {
                        builder = builder.with_title(title);
                    }
                    match builder.build() {
                        Ok(t) => tray = Some(t),
                        Err(e) => {
                            // No window server (e.g. headless macOS/Windows) —
                            // bypass cleanly rather than failing the caller.
                            eprintln!("rechrome-tray: no GUI tray available ({e}) — skipping.");
                            std::process::exit(0);
                        }
                    }
                    current = parsed;
                    last_health = Some(health);
                }
                Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                    refresh(&tray, &status_item, &mut current, &mut last_health);
                    settings_item.set_text(settings_text(settings_state.load(Ordering::Relaxed)));
                }
                _ => {}
            }

            while let Ok(ev) = menu_channel.try_recv() {
                if ev.id == hide_id {
                    std::process::exit(0);
                } else if ev.id == restart_id {
                    pm_action("restart");
                } else if ev.id == stop_id {
                    pm_action("stop");
                } else if ev.id == *settings_item.id() {
                    // Looked up again: it may have been replaced since. A thread waits for its end, or it stays a zombie.
                    if let Some(mut child) = settings_app().and_then(|app| command(app).spawn().ok()) {
                        std::thread::spawn(move || child.wait());
                    } else if let Some(mut rech) = rech_ui() {
                        if settings_state.swap(GETTING, Ordering::Relaxed) != GETTING {
                            settings_item.set_text(settings_text(GETTING));
                            let state = settings_state.clone();
                            std::thread::spawn(move || {
                                let opened = rech.status().is_ok_and(|status| status.success());
                                state.store(if opened { IDLE } else { FAILED }, Ordering::Relaxed);
                            });
                        }
                    }
                } else if ev.id == open_id {
                    if let Some(p) = current.as_ref() {
                        open_in_browser(&p.origin());
                    }
                } else if ev.id == copy_id {
                    if let Some(p) = current.as_ref() {
                        copy_to_clipboard(&p.raw);
                    }
                }
            }
        })
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
fn main() {
    imp::run();
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn main() {
    eprintln!("rechrome-tray: the tray icon is only supported on macOS and Windows.");
    std::process::exit(1);
}
