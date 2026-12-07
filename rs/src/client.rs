//! A browser command, client side: rechrome.ts's dispatch for a command that
//! is not rech's own, run() and callServe(), for a daemon reached over plain
//! HTTP at an IPv4 address that this machine does not run (no
//! listeners.json, no profile registry for 127.0.0.1).
//!
//! Until the daemon's answer is in hand, everything stderr would show (the
//! profile warning, the "connecting to" line) is kept back, and every
//! situation the binary does not take is handed back: the JavaScript then
//! does it all again, and no daemon has acted. From the answer on, the
//! binary prints, writes the downloaded files and exits with the command's
//! status, as run() does. Where the TypeScript would show something the
//! binary cannot reproduce after that point, it says so and names
//! RECHROME_NO_NATIVE=1 (`NO_NATIVE`); reaching it is a bug to report.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::args;
use crate::env::{join, Env};
use crate::gate;
use crate::hints;
use crate::http::{self, Fetch, Request};
use crate::identity::{self, basename, Identity};
use crate::js_fallback::{self, HandBack};
use crate::json::{self, Value};
use crate::jsstr::{js_units, lossy, quote_str, trim, trim_str, units};
use crate::redact;
use crate::url::RechUrl;

pub const NO_NATIVE: &str = "rech: the daemon's answer is one this rech cannot show natively (see stderr above for what it showed). Run the command again with RECHROME_NO_NATIVE=1 and report it at https://github.com/snomiao/rechrome/issues.";

/// Arguments that send rech down a path of its own (stdin, a pipe-only
/// stdout, secrets, recordings, audio): handed back wherever they appear.
const SPECIAL: [&str; 8] = ["audio", "read-cookie", "read-storage", "read-secret", "read-headers", "fill-secret", "upload", "record"];

pub const NOT_CONNECTED: &str = "rech: not connected to a rechrome daemon (RECHROME_URL is not set).\n  On the machine with Chrome:   rech setup\n  On another machine:           rech connect '<URL printed by `rech share` on that machine>'";

pub const PROJECT_DIR_README: &str = "# .rechrome/\n\nrech's state for this project (like .git/). It ignores itself: see .gitignore.\n\n- .env.local  RECHROME_URL for this project. Holds a key: keep it private.\n- output/     files rech commands saved (screenshots, snapshots, downloads).\n\nSafe to delete; rech recreates it. More: https://github.com/snomiao/rechrome\n";

/// Where a native run ends: an exit code, or the hand-back before anything
/// was shown.
type Step<T> = Result<T, Stop>;

#[derive(Debug)]
pub enum Stop {
    HandBack,
    Exit(i32),
}

impl From<HandBack> for Stop {
    fn from(_: HandBack) -> Stop {
        Stop::HandBack
    }
}

/// The daemon's /run answer in the shapes serve.ts sends.
struct Served {
    /// `null` is kept as None (`status !== 0` holds for it; it exits 0).
    status: Option<i64>,
    stdout: Vec<u16>,
    stderr: Vec<u16>,
    files: Vec<Vec<u16>>,
    existing_session: bool,
}

pub struct Client {
    env: Env,
    url: RechUrl,
    root: PathBuf,
    bun: PathBuf,
    cwd: String,
    /// overrideEnv.PLAYWRIGHT_MCP_PROFILE_DIRECTORY, when --profile or
    /// RECHROME_PROFILE gave one.
    override_profile: Option<String>,
    warned: bool,
    committed: bool,
    held: Vec<u8>,
}

/// The command's exit code as `process.exit(status)` makes it.
fn exit_code(status: i64) -> i32 {
    (status as i32) & 0xff
}

impl Client {
    /// console.error(text): held back until the answer is in hand.
    fn error_line(&mut self, text: &str) {
        let line = format!("{text}\n");
        if self.committed {
            let _ = std::io::stderr().write_all(line.as_bytes());
        } else {
            self.held.extend_from_slice(line.as_bytes());
        }
    }

    /// From here on the invocation is the binary's: what was held back is
    /// printed.
    fn commit(&mut self) {
        if !self.committed {
            js_fallback::commit();
            self.committed = true;
            let _ = std::io::stderr().write_all(&self.held);
            self.held.clear();
        }
    }

    /// A situation the binary does not take: before the answer, a hand-back;
    /// after it, the message that names RECHROME_NO_NATIVE.
    fn decline(&mut self) -> Stop {
        if !self.committed {
            return Stop::HandBack;
        }
        self.error_line(NO_NATIVE);
        Stop::Exit(1)
    }

    /// resolveEffectiveProfile(urlProfile).
    fn effective_profile(&mut self) -> Option<String> {
        if let Some(p) = self.override_profile.clone().filter(|p| !p.is_empty()) {
            return Some(p);
        }
        let url_profile = self.url.param("profile").filter(|p| !p.is_empty());
        let env_profile = self.env.truthy("PLAYWRIGHT_MCP_PROFILE_DIRECTORY").map(String::from);
        if let (Some(u), Some(e)) = (&url_profile, &env_profile) {
            if u != e && !self.warned {
                self.warned = true;
                self.error_line(&format!("[rech] warning: profile mismatch — RECHROME_URL profile=\"{u}\" wins over PLAYWRIGHT_MCP_PROFILE_DIRECTORY=\"{e}\". Unset the env var to silence this."));
            }
        }
        url_profile.or(env_profile)
    }

    /// `{ ...remoteClientEnv(url, profile), ...overrideEnv }`, in its key order.
    fn request_env(&self, profile: Option<&str>) -> Vec<(&'static str, String)> {
        let mut env: Vec<(&'static str, String)> = [
            ("PLAYWRIGHT_MCP_EXTENSION_ID", self.url.param("extension_id")),
            ("PLAYWRIGHT_MCP_EXTENSION_TOKEN", self.url.param("token")),
            ("PLAYWRIGHT_MCP_PROFILE_DIRECTORY", profile.map(String::from)),
            ("PLAYWRIGHT_MCP_USER_DATA_DIR", self.url.param("user_data_dir")),
            ("PLAYWRIGHT_MCP_LOAD_EXTENSION", self.url.param("load_extension")),
        ]
        .into_iter()
        .filter_map(|(k, v)| v.filter(|v| !v.is_empty()).map(|v| (k, v)))
        .collect();
        if let Some(p) = &self.override_profile {
            match env.iter_mut().find(|(k, _)| *k == "PLAYWRIGHT_MCP_PROFILE_DIRECTORY") {
                Some(entry) => entry.1 = p.clone(),
                None => env.push(("PLAYWRIGHT_MCP_PROFILE_DIRECTORY", p.clone())),
            }
        }
        env
    }

    fn authorization(&self) -> String {
        // fetch drops the blank of an empty key ("Bearer ").
        format!("Bearer {}", self.url.key()).trim_end_matches([' ', '\t']).to_string()
    }

    /// callServe's request: the answer, or how it failed.
    fn post_run(&mut self, run_args: &[String], identity: &Identity, profile: Option<&str>) -> Step<Fetch> {
        let mut body = String::from("{\"args\":[");
        body.push_str(&run_args.iter().map(|a| quote_str(a)).collect::<Vec<_>>().join(","));
        body.push_str("],\"identity\":{\"key\":");
        body.push_str(&quote_str(&identity.key));
        body.push_str(",\"label\":");
        body.push_str(&quote_str(&identity.label));
        if let Some(p) = profile {
            body.push_str(",\"profile\":");
            body.push_str(&quote_str(p));
        }
        body.push_str("},\"env\":{");
        body.push_str(&self.request_env(profile).iter().map(|(k, v)| format!("{}:{}", quote_str(k), quote_str(v))).collect::<Vec<_>>().join(","));
        body.push_str("}}");
        let (_, target) = self.url.service_url("run").ok_or(Stop::HandBack)?;
        let host_port = self.url.host_port();
        let request = Request {
            host: &self.url.host,
            port: self.url.port_number(),
            host_header: &host_port,
            method: "POST",
            target: &target,
            headers: vec![("Content-Type", "application/json".into()), ("Authorization", self.authorization())],
            body: Some(body.as_bytes()),
            deadline: Some(Instant::now() + Duration::from_millis(70_000)),
        };
        Ok(http::fetch(&request))
    }

    /// callServe, from the request to the parsed answer, with every way it
    /// ends the process.
    /// `quiet_broken`: an answer that breaks off is ignored, as the bridge
    /// retry's `.catch(() => {})` ignores the rejection of res.text().
    fn call_serve(&mut self, run_args: &[String], identity: &Identity, profile: Option<&str>, quiet_broken: bool) -> Step<Value> {
        let fetched = self.post_run(run_args, identity, profile)?;
        let (status, headers, body) = match fetched {
            Fetch::NotSent => return Err(self.decline()),
            Fetch::Broken if quiet_broken && self.committed => return Ok(Value::Null),
            Fetch::Broken | Fetch::NoAnswer => {
                self.commit();
                return Err(self.decline());
            }
            Fetch::Timeout => {
                self.commit();
                return Err(self.timed_out());
            }
            Fetch::Response { status, headers, body } => (status, headers, body),
        };
        if (300..400).contains(&status) {
            return Err(self.decline());
        }
        if status == 401 {
            if !self.committed {
                return Err(Stop::HandBack);
            }
            let key = self.url.key();
            let used: String = key.chars().take(4).collect();
            self.error_line(&format!("[rech] rech-client -> rech-server[ok]\n  -x: bearer key rejected (used: {used}...) -> playwright[unknown]"));
            return Err(Stop::Exit(1));
        }
        self.commit();
        if headers.iter().any(|(n, v)| n == "content-encoding" && !v.trim().eq_ignore_ascii_case("identity")) {
            return Err(self.decline());
        }
        let text = decode_text(&body);
        match json::parse(&text) {
            Some(value) => Ok(value),
            None => {
                let (service, _) = self.url.service_url("run").ok_or(Stop::Exit(1))?;
                let all = units(&text);
                let head = lossy(trim(&all[..all.len().min(200)]));
                let mut detail = format!("HTTP {status} from {service} is not a rechrome daemon response: {head}");
                if matches!(status, 502..=504) {
                    detail.push_str("\n  The proxy is up but nothing answers behind it: this link's listener was likely removed or moved. Ask its owner for a fresh link (`rech share`), then `rechrome connect <link>`.");
                }
                self.error_line(&format!("[rech] rech-client -> {service}\n  -x: {detail}"));
                Err(Stop::Exit(1))
            }
        }
    }

    /// The fetch's 70 s signal fired: bun's message, the sandbox warning, the
    /// DNS step (an IPv4 address always resolves to itself) and the TCP probe.
    fn timed_out(&mut self) -> Stop {
        self.error_line("[rech] The operation timed out.");
        if self.env.get("CODEX_SANDBOX_NETWORK_DISABLED") == Some("1") || self.env.truthy("CODEX_SANDBOX").is_some() {
            self.error_line("[rech] warning: running inside a sandbox; network restrictions may block access to the rechrome daemon, even on localhost. Retry this command outside the sandbox (with approval in your coding agent). If it still fails, check that the daemon is running and the host/port are correct.");
        }
        let host = self.url.host.clone();
        let port = self.url.port_number();
        if http::probe(&host, port) {
            self.error_line(&format!("[rech] rech-client -> {host}:{port}\n  -x: connection refused -> rech-server[unknown]"));
        } else {
            self.error_line(&format!("[rech] rech-client -> {host}({host})\n  -x: port {port} unreachable -> rech-server[unknown]"));
        }
        Stop::Exit(1)
    }

    /// The answer in the shapes serve.ts sends, or None.
    fn served(value: &Value) -> Option<Served> {
        let Value::Obj(_) = value else { return None };
        let status = match value.get("status") {
            Some(Value::Null) => None,
            Some(Value::Num(n)) if n.fract() == 0.0 && (-2_147_483_648.0..2_147_483_648.0).contains(n) => Some(*n as i64),
            _ => return None,
        };
        let text = |key: &str| -> Option<Vec<u16>> {
            match value.get(key) {
                None | Some(Value::Null) => Some(Vec::new()),
                Some(Value::Str(s)) => Some(js_units(s)),
                _ => None,
            }
        };
        let files = match value.get("files") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Arr(items)) => items.iter().map(|v| if let Value::Str(s) = v { Some(js_units(s)) } else { None }).collect::<Option<Vec<_>>>()?,
            _ => return None,
        };
        let existing_session = match value.get("existingSession") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            _ => return None,
        };
        Some(Served { status, stdout: text("stdout")?, stderr: text("stderr")?, files, existing_session })
    }

    /// `scrub` on stdout and stderr.
    fn scrub(&mut self, texts: [Vec<u16>; 2]) -> Step<[Vec<u16>; 2]> {
        if self.env.get("RECH_REDACT") == Some("0") || !texts.iter().any(|t| redact::may_redact(t)) {
            return Ok(texts);
        }
        match redact::redact_all(&self.bun, &self.root, &texts) {
            Some(out) if out.len() == 2 => {
                let mut it = out.into_iter();
                Ok([it.next().unwrap_or_default(), it.next().unwrap_or_default()])
            }
            _ => Err(self.decline()),
        }
    }

    /// run(url, args, overrideEnv, opts).
    pub fn run(&mut self, run_args: Vec<String>, verbatim: bool, bridge_retried: bool) -> Step<i32> {
        let run_args = args::normalize_command_args(&run_args);
        let profile = self.effective_profile();
        let identity = match identity::client_identity(&self.env, &self.cwd) {
            Ok(id) => id,
            Err(HandBack) => return Err(self.decline()),
        };
        let suffix = profile.as_ref().map(|p| format!(" profile:{p}")).unwrap_or_default();
        self.error_line(&format!("[rech] connecting to {}:{} (identity: {}{suffix})", self.url.host, self.url.port_number(), identity.label));
        let value = self.call_serve(&run_args, &identity, profile.as_deref(), false)?;
        let Some(served) = Self::served(&value) else { return Err(self.decline()) };
        let status = served.status;
        let failed = status != Some(0);
        let [mut stdout, mut stderr] = self.scrub([served.stdout, served.stderr])?;

        let command = run_args.iter().find(|a| !a.starts_with('-')).map(String::as_str);
        if !bridge_retried && command == Some("open") && failed && hints::extension_timeout_ci(&stderr) {
            self.error_line("[rech] the Chrome extension bridge did not answer (common right after Chrome restarts); retrying once with a fresh connection…");
            let mut close: Vec<String> = run_args.iter().filter(|a| a.starts_with("-s=")).cloned().collect();
            close.push("close".into());
            self.call_serve(&close, &identity, profile.as_deref(), true)?;
            return self.run(run_args, verbatim, true);
        }
        let open_with_url = run_args.first().map(String::as_str) == Some("open") && run_args.len() > 1;
        if served.existing_session && open_with_url {
            let mut goto = vec!["goto".to_string()];
            goto.extend(run_args[1..].iter().cloned());
            return self.run(goto, verbatim, bridge_retried);
        }
        if served.existing_session {
            self.error_line("[rech] session already has open tabs — listing existing tabs instead of opening a new window");
        }
        if !verbatim && failed {
            let mut both = stderr.clone();
            both.push(0x0A);
            both.extend_from_slice(&stdout);
            if let Some(hint) = hints::unknown_command_hint(&both) {
                self.error_line(&lossy(&hint));
                return Err(Stop::Exit(match status {
                    Some(s) if s != 0 => exit_code(s),
                    _ => 1,
                }));
            }
        }
        if !verbatim && failed && (hints::missing_session(&stdout) || hints::missing_session(&stderr)) {
            let mut command = vec!["rech".to_string()];
            if let Some(p) = self.override_profile.as_ref().filter(|p| !p.is_empty()) {
                command.push("--profile".into());
                command.push(hints::hint_arg(p, "<profile>"));
            }
            if let Some(session) = run_args.iter().rev().find(|a| a.starts_with("-s=")).map(|a| a[3..].to_string()).filter(|s| !s.is_empty()) {
                command.push(format!("-s={}", hints::hint_arg(&session, "<session>")));
            }
            command.push("open".into());
            command.push("<url>".into());
            stdout = hints::remove_vendor_suggestion(&stdout);
            stderr = hints::remove_vendor_suggestion(&stderr);
            self.error_line(&format!("[rech] From this worktree, run `{}` to open the session. If the extension times out, reload Playwright MCP Bridge at chrome://extensions and retry.", command.join(" ")));
        }
        if !stderr.is_empty() {
            if crate::jsstr::contains(&stderr, "Extension connection timeout") {
                let env = self.request_env(profile.as_deref());
                let has_token = env.iter().any(|(k, v)| *k == "PLAYWRIGHT_MCP_EXTENSION_TOKEN" && !v.is_empty()) || hints::reload_the_extension(&stderr);
                let profile_arg = profile.as_ref().map(|p| format!(" --profile {}", quote_str(p))).unwrap_or_default();
                let last = if has_token {
                    format!(
                        "  -x: extension did not connect{} -> extension[degraded]\n[rech] reload \"Playwright MCP Bridge\" at chrome://extensions{}, then retry; or run `rech setup{profile_arg}`, which re-detects the extension and token and verifies the connection.",
                        if bridge_retried { " (also after an automatic retry)" } else { "" },
                        profile.as_ref().map(|p| format!(" in {p}'s window")).unwrap_or_default()
                    )
                } else {
                    format!("  -> extension[not installed]  (run: rech setup{profile_arg})")
                };
                self.error_line(&format!("[rech] rech-client -> rech-server[ok] -> playwright[ok]\n{last}"));
            }
            let _ = std::io::stderr().write_all(lossy(&stderr).as_bytes());
        }
        if !stdout.is_empty() {
            let _ = std::io::stdout().write_all(lossy(&stdout).as_bytes());
        }
        if !served.files.is_empty() {
            self.download(&served.files, &identity)?;
        }
        Ok(status.map_or(0, exit_code))
    }

    /// The files of the answer, into <project>/.rechrome/output.
    fn download(&mut self, files: &[Vec<u16>], identity: &Identity) -> Step<()> {
        let dl_dir = join(&identity.data_dir, "output");
        if ensure_project_dir(&identity.data_dir).is_err() || std::fs::create_dir_all(&dl_dir).is_err() {
            return Err(self.decline());
        }
        for name in files {
            let name_text = lossy(name);
            let Some((_, target)) = self.url.service_url(&format!("files/{name_text}")) else { return Err(self.decline()) };
            let host_port = self.url.host_port();
            let request = Request {
                host: &self.url.host,
                port: self.url.port_number(),
                host_header: &host_port,
                method: "GET",
                target: &target,
                headers: vec![("Authorization", self.authorization())],
                body: None,
                deadline: None,
            };
            let (status, headers, body) = match http::fetch(&request) {
                Fetch::Response { status, headers, body } => (status, headers, body),
                _ => return Err(self.decline()),
            };
            if (300..400).contains(&status) || headers.iter().any(|(n, v)| n == "content-encoding" && !v.trim().eq_ignore_ascii_case("identity")) {
                return Err(self.decline());
            }
            if !(200..300).contains(&status) {
                continue;
            }
            let base = basename_js(&name_text);
            if base.is_empty() || base == "." || base == ".." || char::decode_utf16(name.iter().copied()).any(|c| c.is_err()) || name_text.contains('\0') {
                return Err(self.decline());
            }
            let dest = join(&dl_dir, base);
            if write_new(Path::new(&dest), &body, 0o664).is_err() {
                return Err(self.decline());
            }
            self.error_line(&format!("[rech] downloaded: {dest}"));
        }
        Ok(())
    }
}

/// `path.basename(p)` (POSIX) of any string.
fn basename_js(p: &str) -> &str {
    basename(p)
}

/// `await res.text()`: UTF-8 with its byte order mark dropped and every
/// malformed sequence a U+FFFD.
fn decode_text(body: &[u8]) -> String {
    let body = body.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(body);
    String::from_utf8_lossy(body).into_owned()
}

/// Creates or truncates `path` with `mode` (before the umask), as Bun.write.
fn write_new(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    options.open(path)?.write_all(data)
}

/// `path.resolve(dirname(path), target)` for an absolute `path`.
fn resolve_link(path: &str, target: &str) -> String {
    let base = match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => path[..i].to_string(),
        None => ".".to_string(),
    };
    let joined = if target.starts_with('/') { target.to_string() } else { format!("{base}/{target}") };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    format!("/{}", parts.join("/"))
}

/// writeAtomic(path, data): through symlinks by hand, a temporary file
/// beside the target, then a rename.
fn write_atomic(path: &str, data: &str) -> std::io::Result<()> {
    let mut path = path.to_string();
    for _ in 0..8 {
        let Ok(target) = std::fs::read_link(&path) else { break };
        let Some(target) = target.to_str() else { return Err(std::io::Error::other("not UTF-8")) };
        path = resolve_link(&path, target);
    }
    let mut random = [0u8; 4];
    getrandom::getrandom(&mut random).map_err(|_| std::io::Error::other("random"))?;
    let tmp = format!("{path}.{}.{}.tmp", std::process::id(), random.iter().map(|b| format!("{b:02x}")).collect::<String>());
    let result = write_new(Path::new(&tmp), data.as_bytes(), 0o666).and_then(|()| std::fs::rename(&tmp, &path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// ensureProjectDir(dir).
fn ensure_project_dir(dir: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let gitignore = join(dir, ".gitignore");
    if !Path::new(&gitignore).exists() {
        write_atomic(&gitignore, "*\n")?;
    }
    let readme = join(dir, "README.md");
    if !Path::new(&readme).exists() {
        write_atomic(&readme, PROJECT_DIR_README)?;
    }
    Ok(())
}

/// Lowercased as rechrome.ts compares `args[0]`, for ASCII names.
pub fn lowered(arg: &str) -> String {
    lossy(&crate::jsstr::lower_for_ascii(&units(arg)))
}

fn random_hex16() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A browser command: rechrome.ts's dispatch from `process.env[ENV_KEY]` on.
pub fn browser_command(argv: &[String], cwd: &str, home: &str, root: &Path) -> Step<i32> {
    let env = crate::env::load(cwd, home)?;
    if env.vars.keys().any(|k| gate::proxy_variable(k)) || env.from_files.iter().any(|k| gate::bun_variable(k) || k == "FORCE_COLOR") || std::env::var_os("PATH").is_none() {
        return Err(Stop::HandBack);
    }
    let Some(raw) = env.truthy("RECHROME_URL").map(String::from) else {
        js_fallback::commit();
        let _ = std::io::stderr().write_all(format!("{NOT_CONNECTED}\n").as_bytes());
        return Err(Stop::Exit(1));
    };
    if argv.iter().any(|a| SPECIAL.contains(&a.as_str())) {
        return Err(Stop::HandBack);
    }
    let url = crate::url::parse(&raw)?;
    if url.webrtc() {
        return Err(Stop::HandBack);
    }
    // isLocalDaemon and preferManagementListener read listeners.json; with
    // none, a daemon at 127.0.0.1 is this machine's when profiles are
    // registered here.
    let rech_dir = Path::new(home).join(".rechrome");
    if gate::exists(&rech_dir.join("listeners.json"))? {
        return Err(Stop::HandBack);
    }
    if url.host == "127.0.0.1" && (gate::exists(&rech_dir.join("profiles.yaml"))? || gate::exists(&rech_dir.join("profiles.json"))?) {
        return Err(Stop::HandBack);
    }
    // The header bun's fetch would refuse, or send otherwise.
    if !url.key().bytes().all(|b| (0x21..=0x7E).contains(&b)) {
        return Err(Stop::HandBack);
    }
    let bun = redact::find_bun().ok_or(Stop::HandBack)?;

    let mut rest: Vec<String> = argv.to_vec();
    let separator = args::separator_index(&rest);
    let forwarded: Vec<String> = separator.map(|i| rest[i + 1..].to_vec()).unwrap_or_default();
    if let Some(i) = separator {
        rest.truncate(i);
    }
    let fail = |message: String| -> Stop {
        js_fallback::commit();
        let _ = std::io::stderr().write_all(format!("{message}\n").as_bytes());
        Stop::Exit(1)
    };
    let (rest, selector) = args::extract_global_profile(&rest).map_err(fail)?;
    let selector = selector.or_else(|| env.get("RECHROME_PROFILE").map(trim_str).filter(|s| !s.is_empty()));
    let override_profile = selector.map(|s| trim_str(&s));
    let rest = args::apply_isolate(&rest, random_hex16).map_err(fail)?;
    let mut run_args = forwarded;
    run_args.extend(rest);

    let mut client = Client { env, url, root: root.to_path_buf(), bun, cwd: cwd.to_string(), override_profile, warned: false, committed: false, held: Vec::new() };
    client.run(run_args, separator.is_some(), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_and_codes() {
        assert_eq!(resolve_link("/a/b/.gitignore", "../c/x"), "/a/c/x");
        assert_eq!(resolve_link("/a/b", "/z/./y"), "/z/y");
        assert_eq!(exit_code(-1), 255);
        assert_eq!(exit_code(256), 0);
        assert_eq!(exit_code(70000), 112);
        assert_eq!(basename_js("a/b.png"), "b.png");
        assert_eq!(basename_js("a/"), "a");
        assert_eq!(basename_js("/"), "");
        assert_eq!(decode_text(b"\xEF\xBB\xBF{}"), "{}");
    }
}
