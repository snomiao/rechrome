//! The native host migration starts with the loopback management listener. The listener
//! authenticates requests before reading command bodies. The browser driver remains a child
//! of the host, with structured arguments and the same worktree-derived session key.
use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use clap::{Arg, Command};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, process::Command as ChildCommand, sync::Semaphore, time::timeout};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    version: u8,
    listeners: Vec<Listener>,
    #[serde(default)]
    rtc_listeners: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Listener {
    name: String,
    host: IpAddr,
    port: u16,
    key: String,
    profiles: String,
    #[serde(default)]
    prefix: String,
}

struct Host {
    name: String,
    ip: IpAddr,
    port: u16,
    config_path: PathBuf,
    driver: Option<PathBuf>,
    work_dir: PathBuf,
    slots: Semaphore,
    recent: Mutex<Option<String>>,
    audit_lock: Mutex<()>,
}

fn home() -> Result<PathBuf, String> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| "Cannot locate the current user's home directory.".into())
}

fn config(bytes: &[u8]) -> Result<Listener, String> {
    let mut parsed: Config = serde_json::from_slice(bytes).map_err(|_| {
        "Native serve needs a single loopback management listener in listeners.json."
    })?;
    if parsed.version != 1 || parsed.listeners.len() != 1 || !parsed.rtc_listeners.is_empty() {
        return Err("This native preview supports one loopback listener. Shares and WebRTC require the existing server.".into());
    }
    let listener = parsed.listeners.remove(0);
    if !listener.host.is_loopback()
        || listener.port == 0
        || listener.profiles != "*"
        || listener.key.len() < 16
        || !matches!(listener.prefix.as_str(), "" | "/")
        || listener.name.is_empty()
        || !listener
            .name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err("Invalid native listener. Use a named loopback management listener with a private bearer key.".into());
    }
    Ok(listener)
}

async fn authenticate(State(host): State<Arc<Host>>, req: Request, next: Next) -> Response {
    let mut headers = req.headers().get_all(header::AUTHORIZATION).iter();
    let Some(key) = headers
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if key.is_empty() || headers.next().is_some() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    // Each admitted request uses the current grant. A removed, moved or narrowed
    // listener must never keep granting management access on the old socket.
    let Ok(bytes) = tokio::fs::read(&host.config_path).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(active) = config(&bytes) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if active.name != host.name || active.host != host.ip || active.port != host.port {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if !bool::from(Sha256::digest(key).ct_eq(&Sha256::digest(&active.key))) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

async fn ping(State(host): State<Arc<Host>>, uri: axum::http::Uri) -> Response {
    if uri.query().is_some_and(|q| {
        url::form_urlencoded::parse(q.as_bytes()).any(|(k, v)| k == "deep" && !v.is_empty())
    }) {
        let recent = host.recent.lock().expect("session lock").clone();
        let (relay, healthy) = match recent {
            None => ("idle", true),
            Some(id) => match tab_list(&host, &id, Duration::from_secs(5)).await {
                Ok(_) => ("healthy", true),
                Err(_) => ("degraded", false),
            },
        };
        return Json(
            json!({"ok":healthy,"bind":host.ip.to_string(),"relay":relay,"degraded":!healthy,
            "runtime":"rust"}),
        )
        .into_response();
    }
    Json(
        json!({"ok":true,"bind":host.ip.to_string(),"listener":host.name,"profiles":"*",
        "multiListener":false,"consecutiveTimeouts":0,"degraded":false,"runtime":"rust"}),
    )
    .into_response()
}

#[derive(Deserialize)]
struct Identity {
    key: String,
    profile: Option<String>,
}

#[derive(Deserialize)]
struct Run {
    args: Vec<String>,
    identity: Identity,
    #[serde(default)]
    env: Value,
}

fn session_id(identity: &Identity) -> String {
    let mut hash = Sha256::new();
    hash.update(identity.key.as_bytes());
    if let Some(profile) = identity.profile.as_deref().filter(|p| !p.is_empty()) {
        hash.update([0]);
        hash.update(profile.as_bytes());
    }
    format!("{:x}", hash.finalize())[..8].to_owned()
}

fn command_result(code: StatusCode, status: i32, stdout: String, stderr: &str) -> Response {
    (
        code,
        Json(json!({"status":status,"stdout":stdout,"stderr":stderr,"files":[]})),
    )
        .into_response()
}

fn fail(code: StatusCode, reason: &str) -> Response {
    command_result(code, 1, String::new(), reason)
}

fn tab_session(body: &Run) -> Result<String, (StatusCode, &'static str)> {
    if body.identity.key.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "Missing session identity."));
    }
    if !(body.env.is_null() || body.env.as_object().is_some_and(|obj| obj.is_empty())) {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            "Native tab-list does not accept browser environment overrides.",
        ));
    }
    let mut command = false;
    let mut selection = None;
    for arg in &body.args {
        if arg == "tab-list" && !command {
            command = true;
        } else if let Some(name) = arg.strip_prefix("-s=") {
            if selection.is_some()
                || name.is_empty()
                || name.len() > 64
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                return Err((StatusCode::BAD_REQUEST, "Invalid session selector."));
            }
            selection = Some(name);
        } else {
            return Err((
                StatusCode::NOT_IMPLEMENTED,
                "The native host currently supports tab-list.",
            ));
        }
    }
    if !command {
        return Err((StatusCode::BAD_REQUEST, "Missing browser command."));
    }
    let mut id = session_id(&body.identity);
    if let Some(name) = selection {
        id.push('-');
        id.push_str(name);
    }
    Ok(id)
}

async fn list_tabs(State(host): State<Arc<Host>>, Json(body): Json<Run>) -> Response {
    let id = match tab_session(&body) {
        Ok(id) => id,
        Err((code, message)) => return fail(code, message),
    };
    let started = std::time::Instant::now();
    let outcome = tab_list(&host, &id, Duration::from_secs(10)).await;
    let ok = outcome.is_ok();
    if ok {
        *host.recent.lock().expect("session lock") = Some(id.clone());
    }
    let audit_host = Arc::clone(&host);
    if !matches!(
        tokio::task::spawn_blocking(move || audit_host.audit(&id, ok, started.elapsed())).await,
        Ok(Ok(()))
    ) {
        eprintln!("[rech] Could not write native command audit entry");
    }
    match outcome {
        Ok(stdout) => command_result(StatusCode::OK, 0, stdout, ""),
        Err((code, message)) => fail(code, message),
    }
}

impl Host {
    // Record only the fixed operation name and derived session id. Browser output, raw
    // identities, URLs and authorization headers are never serialized into audit entries.
    fn audit(&self, session: &str, ok: bool, elapsed: Duration) -> std::io::Result<()> {
        use std::{fs, io::Write};
        let _lock = self.audit_lock.lock().expect("audit lock");
        let root = self.work_dir.parent().expect("host output directory");
        let path = root.join("audit.jsonl");
        let limit = std::env::var("RECH_AUDIT_MAX_BYTES")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(8 * 1024 * 1024);
        if fs::metadata(&path).is_ok_and(|stat| stat.len() >= limit) {
            for n in (1..=3).rev() {
                let from = if n == 1 {
                    path.clone()
                } else {
                    root.join(format!("audit.{}.jsonl", n - 1))
                };
                match fs::rename(from, root.join(format!("audit.{n}.jsonl"))) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e),
                }
            }
        }
        let mut bytes = [0u8; 6];
        getrandom::getrandom(&mut bytes).map_err(|_| std::io::Error::other("audit id"))?;
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let entry = json!({"id":bytes.iter().map(|v|format!("{v:02x}")).collect::<String>(),"t":time,
            "kind":"command","cmd":"tab-list","args":[],"auth":"listener","transport":"loopback",
            "listener":self.name,"session":session,"result":if ok{"ok"}else{"error"},"ms":elapsed.as_millis() as u64});
        let mut options = fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = options.open(path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(format!("{entry}\n").as_bytes())
    }
}

type DriverError = (StatusCode, &'static str);
async fn tab_list(host: &Host, id: &str, deadline: Duration) -> Result<String, DriverError> {
    let driver = host.driver.as_ref().ok_or((
        StatusCode::SERVICE_UNAVAILABLE,
        "Install the Rechrome package to use its browser driver.",
    ))?;
    let _slot = host
        .slots
        .try_acquire()
        .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, "Browser driver busy."))?;
    let session = format!("-s={id}");
    for runtime in ["node", "bun"] {
        let mut child = ChildCommand::new(runtime);
        child
            .arg(driver)
            .arg(&session)
            .arg("tab-list")
            .current_dir(&host.work_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear()
            .kill_on_drop(true);
        for key in [
            "PATH",
            "HOME",
            "USER",
            "USERNAME",
            "USERPROFILE",
            "LOCALAPPDATA",
            "SYSTEMROOT",
            "TEMP",
            "TMP",
            "TMPDIR",
            "XDG_CACHE_HOME",
            "PLAYWRIGHT_SOCKETS_DIR",
            "PLAYWRIGHT_DAEMON_SESSION_DIR",
        ] {
            if let Some(value) = std::env::var_os(key) {
                child.env(key, value);
            }
        }
        #[cfg(windows)]
        child.creation_flags(0x08000000);
        match timeout(deadline, child.output()).await {
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(Ok(out)) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                if text.lines().any(|l| l == "### Error") {
                    return Err((StatusCode::OK, "Browser driver reported an error."));
                }
                // Until the full masking rules are native, keep potentially sensitive
                // driver output on the host. The existing gate covers every masking rule.
                if crate::redact::may_redact(&crate::jsstr::units(&text)) {
                    return Err((
                        StatusCode::OK,
                        "Tab-list output withheld because it may contain private data.",
                    ));
                }
                return Ok(text.into_owned());
            }
            Ok(Ok(_)) => return Err((StatusCode::OK, "Browser session unavailable.")),
            Ok(Err(_)) => return Err((StatusCode::BAD_GATEWAY, "Browser driver failed to start.")),
            Err(_) => return Err((StatusCode::GATEWAY_TIMEOUT, "Browser driver timed out.")),
        }
    }
    Err((
        StatusCode::SERVICE_UNAVAILABLE,
        "Install Node or Bun to run the packaged Playwright driver.",
    ))
}

// Only a newly initialized host gets a management key. Existing client links and legacy
// daemon state need to keep their meaning during migration.
fn load_listener(path: &Path, fresh_home: bool) -> Result<(Listener, bool), String> {
    match std::fs::read(path) {
        Ok(bytes) => return config(&bytes).map(|l| (l, false)),
        Err(e) if fresh_home && e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "Cannot read native listener configuration ({:?}).",
                e.kind()
            ))
        }
    }
    let directory = path.parent().ok_or("Missing listener directory")?;
    match std::fs::read_dir(directory) {
        Ok(files) => {
            for entry in files {
                let entry =
                    entry.map_err(|e| format!("Cannot inspect host state ({:?}).", e.kind()))?;
                match entry.file_name().to_str() {
                    Some("output" | "webrtc" | "bridges") => continue,
                    _ => return Err("This host already has Rechrome state. Supply its loopback management listener with --config.".into()),
                }
            }
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(format!(
                "Cannot inspect native host directory ({:?}).",
                e.kind()
            ))
        }
        _ => {}
    }
    let mut secret = [0u8; 24];
    getrandom::getrandom(&mut secret)
        .map_err(|_| "Cannot generate a private native listener key.")?;
    let key = secret.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok((
        Listener {
            name: "local".into(),
            host: IpAddr::from([127, 0, 0, 1]),
            port: 13775,
            key,
            profiles: "*".into(),
            prefix: String::new(),
        },
        true,
    ))
}

fn persist_first_listener(path: &Path, listener: &Listener) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("missing config parent"))?;
    let mut directories = std::fs::DirBuilder::new();
    directories.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directories.mode(0o700);
    }
    directories.create(parent)?;
    let mut temporary = tempfile::Builder::new()
        .prefix(".native-listener-")
        .tempfile_in(parent)?;
    let config = json!({"version":1,"listeners":[{"name":listener.name,"host":listener.host.to_string(),"port":listener.port,
        "key":listener.key,"profiles":"*"}]});
    serde_json::to_writer_pretty(&mut temporary, &config)?;
    temporary.write_all(b"\n")?;
    temporary.as_file().sync_all()?;
    temporary.persist_noclobber(path)?;
    Ok(())
}

async fn serve(
    listener: Listener,
    work_dir: PathBuf,
    root: Option<PathBuf>,
    config_path: PathBuf,
    first: bool,
) -> Result<(), String> {
    let socket = TcpListener::bind(SocketAddr::new(listener.host, listener.port))
        .await
        .map_err(|err| format!("Could not bind native listener: {err}"))?;
    let address = socket.local_addr().map_err(|err| err.to_string())?;
    // Bind first: a running host on the normal port must not cause an install to persist
    // credentials for a native host that never started.
    if first {
        persist_first_listener(&config_path, &listener).map_err(|e| {
            format!(
                "Could not initialize native listener configuration ({:?}).",
                e.kind()
            )
        })?;
    }
    std::fs::create_dir_all(&work_dir)
        .map_err(|err| format!("Cannot prepare the host output directory: {err}"))?;
    let host = Arc::new(Host {
        name: listener.name,
        ip: listener.host,
        port: listener.port,
        config_path,
        driver: root
            .map(|r| r.join("vendor/playwright-cli/playwright-cli.js"))
            .filter(|p| p.is_file()),
        work_dir,
        slots: Semaphore::new(8),
        recent: Mutex::new(None),
        audit_lock: Mutex::new(()),
    });
    let router = Router::new()
        .route("/ping", get(ping))
        .route("/run", post(list_tabs))
        .layer(DefaultBodyLimit::max(14 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(host.clone(), authenticate))
        .with_state(host);
    eprintln!("[rech] native server listening on http://{address}");
    axum::serve(socket, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|err| format!("Native server error: {err}"))
}

pub fn run(args: &[String]) -> Result<(), String> {
    if matches!(args, [a] if a == "--help" || a == "-h") {
        println!("Usage: rech serve --native [--config <listeners.json>]
Run the native loopback host with one management listener. It supports authenticated ping and tab-list.");
        return Ok(());
    }
    let parser = Command::new("rech serve --native")
        .no_binary_name(true)
        .arg(
            Arg::new("config")
                .long("config")
                .value_parser(clap::value_parser!(OsString)),
        );
    let options = parser
        .try_get_matches_from(args)
        .map_err(|_| "Usage: rech serve --native [--config <listeners.json>]")?;
    if std::env::var_os("RECH_TLS_CERT").is_some() || std::env::var_os("RECH_TLS_KEY").is_some() {
        return Err(
            "Native TLS is pending. The native listener will not bind with a TLS configuration."
                .into(),
        );
    }
    let root = home()?.join(".rechrome");
    let path = options
        .get_one::<OsString>("config")
        .map(Path::new)
        .map(Path::to_owned)
        .unwrap_or_else(|| root.join("listeners.json"));
    let (listener, first) = load_listener(&path, options.get_one::<OsString>("config").is_none())?;
    let work_dir = root.join("output");
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(serve(
            listener,
            work_dir,
            crate::js_fallback::package_root(),
            path,
            first,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_start_persists_one_private_key_and_preserves_existing_host_state() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join(".rechrome/listeners.json");
        let (first, create) = load_listener(&path, true).unwrap();
        assert!(create && first.host.is_loopback());
        assert!(!path.exists());
        persist_first_listener(&path, &first).unwrap();
        let (again, create) = load_listener(&path, true).unwrap();
        assert!(!create && again.key == first.key);
        assert!(persist_first_listener(&path, &first).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let old = home.path().join("legacy");
        std::fs::create_dir(&old).unwrap();
        std::fs::create_dir(old.join("output")).unwrap();
        assert!(load_listener(&old.join("listeners.json"), true).unwrap().1);
        std::fs::write(old.join("shares.json"), "fixture").unwrap();
        assert!(load_listener(&old.join("listeners.json"), true).is_err());
        assert!(!old.join("listeners.json").exists());
    }

    #[test]
    fn session_selection_keeps_worktree_and_profile_separate() {
        let request = |argv: &[&str], profile: Option<&str>| Run {
            identity: Identity {
                key: "fixture".into(),
                profile: profile.map(str::to_owned),
            },
            args: argv.iter().map(|s| s.to_string()).collect(),
            env: Value::Null,
        };
        let base = tab_session(&request(&["tab-list"], None)).unwrap();
        assert_eq!(
            tab_session(&request(&["-s=work", "tab-list"], None)).unwrap(),
            format!("{base}-work")
        );
        assert_ne!(
            tab_session(&request(&["tab-list"], Some("work"))).unwrap(),
            base
        );
        for argv in [
            &["-s=work", "-s=other", "tab-list"][..],
            &["tab-list", "-s=../other"],
            &["tab-list", "--profile=other"],
        ] {
            assert!(tab_session(&request(argv, None)).is_err());
        }
    }

    #[test]
    fn unsupported_policies_never_start_a_less_restricted_listener() {
        let valid = json!({"name":"local","host":"127.0.0.1","port":13775,"key":"fixture-key-for-loopback","profiles":"*"});
        let check = |value: Value| config(value.to_string().as_bytes()).is_ok();
        assert!(check(json!({"version":1,"listeners":[valid.clone()]})));
        for (field, value) in [
            ("host", json!("0.0.0.0")),
            ("host", json!("192.0.2.8")),
            ("profiles", json!(["work"])),
            ("key", json!("short")),
            ("port", json!(0)),
            ("prefix", json!("/scoped")),
            ("eval", json!(true)),
        ] {
            let mut listener = valid.clone();
            listener[field] = value;
            assert!(!check(json!({"version":1,"listeners":[listener]})));
        }
        assert!(!check(
            json!({"version":1,"listeners":[valid.clone(),valid.clone()]})
        ));
        assert!(!check(
            json!({"version":1,"listeners":[valid],"rtcListeners":[{"name":"rtc"}]})
        ));
    }
}
