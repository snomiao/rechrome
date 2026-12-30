//! A browser command, client side: rechrome.ts's dispatch for a command that
//! is not rech's own, run() and callServe(), for a daemon reached over plain
//! HTTP at an IPv4 address that this machine does not run (no
//! listeners.json, no profile registry for 127.0.0.1).
//!
//! Every situation the binary does not take is handed back before anything
//! has an effect: before git runs for the identity (a connection to the
//! daemon is tried before that, and closed again at once: a refused one goes
//! back), before the request, and before anything is printed (the profile
//! warning is kept back until git has run). The JavaScript then does it all
//! again, and no daemon has acted. From git on, the binary answers: it
//! connects again for the request, as fetch() does after git, so that no
//! connection waits idle on the daemon while git runs. From the request on,
//! the binary answers whatever comes back: it prints, writes the downloaded files and exits with the command's
//! status, as run() does, reading the answer with JavaScript's rules
//! (truthiness, typeof, process.exit's). Where the TypeScript would crash
//! after that point on an answer rechrome's daemon never sends (process.exit
//! of 1.5, a stdout that is a number), or show something the binary cannot
//! reproduce, it says so and names RECHROME_NO_NATIVE=1 (`NO_NATIVE`);
//! reaching it otherwise is a bug to report. What this machine does to the
//! output is not the daemon's answer: a stdout whose reader went away is
//! quiet on both sides, and a stdout or a download that cannot be written is
//! named by its code on both sides (rechrome.ts no longer crashes there):
//! past the file-size limit that is EFBIG, as SIGXFSZ is ignored as bun
//! ignores it (main.rs), and a download into a FIFO nothing reads is ENXIO
//! (`write_new`). A stdout or stderr open for reading only goes back before
//! anything runs (gate.rs).
//!
//! On Linux, macOS and Windows (see `DAEMON_NATIVE`). On Windows the paths
//! it prints are path.win32's (winpath.rs), git is found as bun finds it
//! (identity.rs), and a failed system call is named by bun's table for
//! Windows errors (`errno_code`).
//!
//! The request carries this rech's version and protocol, and a daemon that
//! answers with another version is named once, with what to do (peer.rs), as
//! rechrome.ts does.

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
use crate::json::{self, JsStr, Value};
use crate::jsstr::{js_units, lossy, quote, quote_str, trim, trim_str, units};
use crate::peer;
use crate::redact;
use crate::url::RechUrl;

pub const NO_NATIVE: &str = "rech: the daemon's answer is one this rech cannot show natively (see stderr above for what it showed). The command was sent and may have run: look before you run it again. RECHROME_NO_NATIVE=1 can show such answers. Please report it at https://github.com/snomiao/rechrome/issues.";

/// rechrome.ts's line after a request that got no answer.
const MAY_HAVE_RUN: &str = "[rech] No answer came. The command may have run, so it was not sent again.";

/// Arguments that send rech down a path of its own (stdin, a pipe-only
/// stdout, secrets, recordings, audio, a tab in front): handed back wherever
/// they appear.
const SPECIAL: [&str; 16] = ["audio", "read-cookie", "read-storage", "read-secret", "read-headers", "network", "fill-secret", "upload", "drop", "record", "paste", "focus", "--fg", "--foreground", "--bg", "--background"];

/// Whether a browser command with a RECHROME_URL is answered here: on Linux,
/// macOS and Windows. Every situation the binary does not take is handed back before
/// anything is sent (or a git command is run, or anything is printed); from
/// the POST /run on, the binary answers whatever comes back. Where the
/// daemon's HTTP answer is malformed or unusual (a framing, a coding or a
/// redirect bun's fetch reads its own way, bun's own error wording), the
/// binary may say so in its own words (`NO_NATIVE`) where rechrome.ts would
/// show bun's: a deviation the owner accepted on 2026-12-07. Everything a
/// well-formed answer of rechrome's daemon produces is the TypeScript's,
/// byte for byte (rs/parity.json).
///
/// rechrome.ts sends the request through a persistent client daemon it
/// starts (client-daemon.ts) unless RECH_NO_CLIENT_DAEMON=1, and directly
/// where that daemon cannot start. The binary sends it itself, as that
/// fallback does, and starts no client daemon: the daemon's answer reaches
/// run() the same either way (the "through the client daemon" cases). Where
/// the connection fails after the request, rechrome.ts words it as its
/// client daemon does, the binary as bun's fetch does: the accepted
/// deviation above.
const DAEMON_NATIVE: bool = cfg!(any(unix, windows));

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
    /// rechromeVersion(), which every request carries.
    ours: Vec<u16>,
    home: String,
    /// The version notices said in this run (sayOnce's noticesSaid).
    noticed: Vec<String>,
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

    /// A request to the daemon as fetch() sends it.
    fn request<'a>(&'a self, method: &'a str, url: &'a str, target: &'a str, host_port: &'a str, body: Option<&'a [u8]>, deadline: Option<Instant>) -> Request<'a> {
        let mut headers = Vec::new();
        if body.is_some() {
            headers.push(("Content-Type", "application/json".to_string()));
        }
        headers.push(("Authorization", self.authorization()));
        Request {
            host: &self.url.host,
            port: self.url.port_number(),
            host_header: host_port,
            url,
            method,
            target,
            headers,
            body,
            deadline,
            // Before the answer, a connection that takes long goes back to
            // the JavaScript, which waits on it itself.
            connect_cap: (!self.committed).then_some(Duration::from_millis(CONNECT_CAP_MS)),
        }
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
        // ...versionFields(rechromeVersion())
        body.push_str("},\"version\":");
        body.push_str(&quote(&self.ours));
        body.push_str(&format!(",\"protocol\":{}}}", peer::PROTOCOL));
        // Checked in browser_command before anything ran.
        let Some((service, target)) = self.url.service_url("run") else { return Err(self.decline()) };
        let host_port = self.url.host_port();
        let mut request = self.request("POST", &service, &target, &host_port, Some(body.as_bytes()), Some(Instant::now() + Duration::from_millis(70_000)));
        request.connect_cap.get_or_insert(Duration::from_millis(DIAL_MS));
        Ok(http::fetch(&request))
    }

    /// A connection to the daemon, tried before git runs for the identity
    /// and closed again at once: where it is refused or cannot be made,
    /// nothing has run or been sent, and the command goes back to the
    /// JavaScript. It is not kept for the request: the daemon (Bun.serve)
    /// closes a connection that sends nothing for 10 s, and git can take
    /// longer than that.
    fn probe_first(&self) -> Step<()> {
        let Some((service, target)) = self.url.service_url("run") else { return Err(Stop::HandBack) };
        let host_port = self.url.host_port();
        let request = self.request("POST", &service, &target, &host_port, None, Some(Instant::now() + Duration::from_millis(70_000)));
        http::connect(&request).map(drop).map_err(|_| Stop::HandBack)
    }

    /// callServe, from the request to the parsed answer, with every way it
    /// ends the process.
    /// `quiet_broken`: an answer whose body breaks off is ignored, as the
    /// bridge retry's `.catch(() => {})` ignores the rejection of res.text().
    fn call_serve(&mut self, run_args: &[String], identity: &Identity, profile: Option<&str>, quiet_broken: bool) -> Step<Value> {
        let fetched = self.post_run(run_args, identity, profile)?;
        let (status, headers, body) = match fetched {
            // No connection was made, after git had run (the probe before it
            // had connected): the daemon went away or cannot be reached in
            // between, which the binary does not word as bun's fetch does.
            Fetch::NotSent => {
                self.commit();
                let line = format!("[rech] cannot connect to {}:{}. Nothing was sent.", self.url.host, self.url.port_number());
                self.error_line(&line);
                return Err(Stop::Exit(1));
            }
            Fetch::Refused => {
                self.commit();
                return Err(self.fetch_failed(http::ECONNREFUSED, false));
            }
            // From here on the request may have reached the daemon: the
            // binary answers, whatever comes back.
            Fetch::Timeout => {
                self.commit();
                return Err(self.fetch_failed("The operation timed out.", true));
            }
            Fetch::Rejected(message) => {
                self.commit();
                return Err(self.fetch_failed(&message, true));
            }
            Fetch::Unreadable => {
                self.commit();
                return Err(self.decline());
            }
            Fetch::Response { status, headers, body } => (status, headers, body),
        };
        self.commit();
        // A redirect fetch follows (an accepted deviation: the binary says
        // NO_NATIVE). Other 3xx answers are answers.
        if is_redirect(status, &headers) {
            return Err(self.decline());
        }
        if status == 401 {
            let key = self.url.key();
            let used: String = key.chars().take(4).collect();
            self.error_line(&format!("[rech] rech-client -> rech-server[ok]\n  -x: bearer key rejected (used: {used}...) -> playwright[unknown]"));
            return Err(Stop::Exit(1));
        }
        let body = match body {
            Ok(body) => body,
            Err(()) if quiet_broken => return Ok(Value::Null),
            Err(()) => return Err(self.decline()),
        };
        let Some(body) = http::decode_body(&headers, &body) else { return Err(self.decline()) };
        let text = decode_text(&body);
        match json::parse(&text) {
            Some(value) => {
                self.note_daemon_version(&value);
                Ok(value)
            }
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

    /// noteDaemonVersion(url, answer): a daemon that runs another rechrome is
    /// named once (sayOnce), with how to bring the two in line. The binary's
    /// daemon is always another machine's.
    fn note_daemon_version(&mut self, answer: &Value) {
        let daemon = peer::peer_version_of(answer);
        let ours = lossy(&self.ours);
        let Some(theirs) = daemon.version.clone() else { return };
        if peer::version_order(&daemon, &ours) == 0 {
            return;
        }
        if peer::restarts_into(answer, &daemon, &ours) {
            return;
        }
        let host_port = format!("{}:{}", self.url.host, self.url.port_number());
        let key = format!("{host_port} {theirs} {ours}");
        let Some(notice) = peer::daemon_version_notice(&daemon, &ours, &format!("at {host_port}")) else { return };
        if self.noticed.contains(&key) {
            return;
        }
        self.noticed.push(key.clone());
        let file = Path::new(&self.home).join(".rechrome").join("version-notices.txt");
        let notices = peer::Notices::read(&file);
        if notices.said(&key) {
            return;
        }
        self.error_line(&notice);
        notices.remember(&file, &key);
    }

    /// fetch() rejected (its 70 s signal fired, the connection was refused
    /// or closed, bun refused the answer): bun's message, the sandbox
    /// warning, the DNS step (an IPv4 address always resolves to itself)
    /// and the TCP probe. `sent`: the daemon may have the command.
    fn fetch_failed(&mut self, message: &str, sent: bool) -> Stop {
        self.error_line(&format!("[rech] {message}"));
        if sent {
            self.error_line(MAY_HAVE_RUN);
        }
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

    /// `scrub(served.stdout ?? "")` and the same for stderr: redaction of
    /// the strings; any other value is kept as it is (redact finds nothing
    /// in it, or throws, and scrub keeps it).
    fn scrub(&mut self, texts: [Out; 2]) -> Step<[Out; 2]> {
        if self.env.get("RECH_REDACT") == Some("0") {
            return Ok(texts);
        }
        for out in &texts {
            if let Out::Other(v) = out {
                // What redact makes of a value that is not a string is not
                // known where it could find something in it.
                if v.truthy() && json::js_string(v).is_none_or(|s| redact::may_redact(&units(&s))) {
                    return Err(self.decline());
                }
            }
        }
        let strings: Vec<&Vec<u16>> = texts.iter().filter_map(|o| if let Out::Text(t) = o { Some(t) } else { None }).collect();
        if !strings.iter().any(|t| redact::may_redact(t)) {
            return Ok(texts);
        }
        let owned: Vec<Vec<u16>> = strings.into_iter().cloned().collect();
        let Some(out) = redact::redact_all(&self.bun, &self.root, &owned).filter(|o| o.len() == owned.len()) else { return Err(self.decline()) };
        let mut redacted = out.into_iter();
        let [a, b] = texts;
        let mut next = |o: Out| match o {
            Out::Text(_) => Out::Text(redacted.next().unwrap_or_default()),
            other => other,
        };
        let a = next(a);
        let b = next(b);
        Ok([a, b])
    }

    /// run(url, args, overrideEnv, opts).
    pub fn run(&mut self, run_args: Vec<String>, verbatim: bool, bridge_retried: bool) -> Step<i32> {
        let run_args = args::editor_wire(&args::normalize_command_args(&run_args)).map_err(|_| self.decline())?;
        let profile = self.effective_profile();
        let pending = match identity::prepare(&self.env, &self.cwd) {
            Ok(pending) => pending,
            Err(HandBack) => return Err(self.decline()),
        };
        // Before the first git command: whether the daemon takes a
        // connection, which may still hand back.
        if !self.committed {
            self.probe_first()?;
        }
        let identity = pending.resolve();
        // git has run: from here on the command is the binary's.
        self.commit();
        let suffix = profile.as_ref().map(|p| format!(" profile:{p}")).unwrap_or_default();
        self.error_line(&format!("[rech] connecting to {}:{} (identity: {}{suffix})", self.url.host, self.url.port_number(), identity.label));
        let served = self.call_serve(&run_args, &identity, profile.as_deref(), false)?;
        // `const { files, existingSession } = served` throws for null.
        if served == Value::Null {
            return Err(self.decline());
        }
        let field = |key: &str| -> Out {
            match served.get(key) {
                None | Some(Value::Null) => Out::Text(Vec::new()),
                Some(Value::Str(s)) => Out::Text(js_units(s)),
                Some(other) => Out::Other(other.clone()),
            }
        };
        let status = served.get("status");
        let failed = !matches!(status, Some(Value::Num(n)) if *n == 0.0);
        let [mut stdout, mut stderr] = self.scrub([field("stdout"), field("stderr")])?;
        let Some(stderr_text) = stderr.coerced() else { return Err(self.decline()) };
        let Some(stdout_text) = stdout.coerced() else { return Err(self.decline()) };

        let command = run_args.iter().find(|a| !a.starts_with('-')).map(String::as_str);
        // An answer the JavaScript's client daemon made up for a request it
        // could not finish (`notReplayed`) is not retried.
        let not_replayed = served.get("notReplayed").is_some_and(Value::truthy);
        if !not_replayed && !bridge_retried && command == Some("open") && failed && hints::extension_timeout_ci(&stderr_text) {
            self.error_line("[rech] the Chrome extension bridge did not answer (common right after Chrome restarts); retrying once with a fresh connection…");
            let mut close: Vec<String> = run_args.iter().filter(|a| a.starts_with("-s=")).cloned().collect();
            close.push("close".into());
            self.call_serve(&close, &identity, profile.as_deref(), true)?;
            return self.run(run_args, verbatim, true);
        }
        // Where it ran, when that was another computer of the daemon's owner.
        let computer = match served.get("computer") {
            Some(Value::Str(s)) if !s.text.is_empty() => Some(lossy(&js_units(s))),
            _ => None,
        };
        let existing_session = served.get("existingSession").is_some_and(Value::truthy);
        let open_with_url = run_args.first().map(String::as_str) == Some("open") && args::operand_index(&run_args).is_some();
        if existing_session && open_with_url {
            let mut goto = vec!["goto".to_string()];
            goto.extend(run_args[1..].iter().cloned());
            return self.run(goto, verbatim, bridge_retried);
        }
        if existing_session {
            self.error_line("[rech] session already has open tabs — listing existing tabs instead of opening a new window");
        }
        if !verbatim && failed {
            let mut both = stderr_text.clone();
            both.push(0x0A);
            both.extend_from_slice(&stdout_text);
            if let Some(hint) = hints::unknown_command_hint(&both) {
                self.error_line(&lossy(&hint));
                // process.exit(status || 1)
                let code = match status {
                    Some(s) if s.truthy() => js_exit(Some(s)),
                    _ => Some(1),
                };
                return match code {
                    Some(code) => Err(Stop::Exit(code)),
                    None => Err(self.decline()),
                };
            }
        }
        if !verbatim && failed && (hints::missing_session(&stdout_text) || hints::missing_session(&stderr_text)) {
            let mut command = vec!["rech".to_string()];
            if let Some(computer) = &computer {
                command.push(format!("--on {computer}"));
            }
            if let Some(p) = self.override_profile.as_ref().filter(|p| !p.is_empty()) {
                command.push("--profile".into());
                command.push(hints::hint_arg(p, "<profile>"));
            }
            if let Some(session) = run_args.iter().rev().find(|a| a.starts_with("-s=")).map(|a| a[3..].to_string()).filter(|s| !s.is_empty()) {
                command.push(format!("-s={}", hints::hint_arg(&session, "<session>")));
            }
            command.push("open".into());
            command.push("<url>".into());
            // String.prototype.replace: a value that is not a string throws.
            let (Out::Text(out), Out::Text(err)) = (&stdout, &stderr) else { return Err(self.decline()) };
            stdout = Out::Text(hints::remove_vendor_suggestion(out));
            stderr = Out::Text(hints::remove_vendor_suggestion(err));
            self.error_line(&format!("[rech] From this worktree, run `{}` to open the session.{}", command.join(" "), if computer.is_some() { "" } else { " If the extension times out, reload Playwright MCP Bridge at chrome://extensions and retry." }));
        }
        match &stderr {
            Out::Text(stderr) if !stderr.is_empty() => {
                let timed_out = crate::jsstr::contains(stderr, "Extension connection timeout");
                // From another computer (computers.ts): what follows is about this one.
                let advice = match served.get("advice") {
                    Some(Value::Str(s)) if !s.text.is_empty() => Some(lossy(&js_units(s))),
                    _ => None,
                };
                if let (true, Some(advice)) = (timed_out, advice) {
                    self.error_line(&format!("[rech] {advice}"));
                } else if timed_out {
                    let env = self.request_env(profile.as_deref());
                    let has_token = env.iter().any(|(k, v)| *k == "PLAYWRIGHT_MCP_EXTENSION_TOKEN" && !v.is_empty()) || hints::reload_the_extension(stderr);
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
                let _ = std::io::stderr().write_all(lossy(stderr).as_bytes());
            }
            // stderr.includes / process.stderr.write throw for a value that
            // is not a string.
            Out::Other(v) if v.truthy() => return Err(self.decline()),
            _ => {}
        }
        match &stdout {
            Out::Text(stdout) if !stdout.is_empty() => {
                // A reader that stops early still wants the files. Other
                // write failures end the command before any download.
                let mut out = std::io::stdout();
                if let Err(e) = out.write_all(lossy(stdout).as_bytes()).and_then(|()| out.flush()) {
                    if !stdout_reader_gone(&e, gate::stdout_is_socket()) {
                        let Some(code) = errno_code(&e) else { return Err(self.decline()) };
                        self.error_line(&format!("[rech] cannot write to stdout: {code}"));
                        return Err(Stop::Exit(1));
                    }
                }
            }
            Out::Other(v) if v.truthy() => return Err(self.decline()),
            _ => {}
        }
        let lost = match served.get("files") {
            Some(files) => self.download(files, &identity)?,
            None => false,
        };
        if lost && !status.is_some_and(Value::truthy) && args::wants_file(&run_args) {
            return Ok(1);
        }
        match js_exit(status) {
            Some(code) => Ok(code),
            // process.exit throws for this status.
            None => Err(self.decline()),
        }
    }

    /// `files?.length` and the loop over files: into
    /// <project>/.rechrome/output. True when one did not arrive or could not
    /// be saved. What the command did in the browser is done, so it says what
    /// is missing and goes on.
    fn download(&mut self, files: &Value, identity: &Identity) -> Step<bool> {
        let has_length = match files {
            Value::Str(s) => !js_units(s).is_empty(),
            Value::Arr(items) => !items.is_empty(),
            Value::Obj(_) => files.get("length").is_some_and(Value::truthy),
            _ => false,
        };
        if !has_length {
            return Ok(false);
        }
        let dl_dir = join(&identity.data_dir, "output");
        if let Err(e) = ensure_project_dir(&identity.data_dir).and_then(|()| std::fs::create_dir_all(&dl_dir)) {
            self.cannot_save(&format!("the downloads into {dl_dir}"), &e)?;
            return Ok(true);
        }
        // for…of: a string's code points, an array's items; an object is
        // not iterable.
        let names: Vec<Value> = match files {
            Value::Str(s) => {
                let units = js_units(s);
                let mut names = Vec::new();
                let mut i = 0;
                while i < units.len() {
                    let pair = (0xD800..0xDC00).contains(&units[i]) && units.get(i + 1).is_some_and(|u| (0xDC00..0xE000).contains(u));
                    let n = if pair { 2 } else { 1 };
                    names.push(Value::Str(JsStr { text: lossy(&units[i..i + n]), lone: (!pair && (0xD800..0xE000).contains(&units[i])).then(|| units[i..i + 1].to_vec()) }));
                    i += n;
                }
                names
            }
            Value::Arr(items) => items.clone(),
            _ => return Err(self.decline()),
        };
        let mut lost = false;
        let mut seen = std::collections::HashSet::new();
        for name in &names {
            // `files/${name}`
            let Some(name_text) = (match name {
                Value::Str(s) => Some(lossy(&js_units(s))),
                other => json::js_string(other),
            }) else {
                return Err(self.decline());
            };
            // An older daemon names some twice, and has them once.
            if matches!(name, Value::Str(_)) && !seen.insert(name_text.clone()) {
                continue;
            }
            let Some((service, target)) = self.url.service_url(&format!("files/{name_text}")) else { return Err(self.decline()) };
            let mut got = self.get_following(service.clone(), target.clone());
            if got.broke_off() || matches!(got, Got::Answer(500.., ..)) {
                std::thread::sleep(Duration::from_millis(300));
                got = self.get_following(service, target);
            }
            if got.broke_off() {
                self.error_line(&format!("[rech] could not download {name_text}: the connection to the daemon broke off"));
                lost = true;
                continue;
            }
            let Got::Answer(status, headers, body) = got else { return Err(self.decline()) };
            if !(200..300).contains(&status) {
                self.error_line(&format!("[rech] could not download {name_text}: the daemon answered HTTP {status}"));
                lost = true;
                continue;
            }
            // basename() throws for a value that is not a string; Bun.write
            // fails on a directory or a name with NUL in it.
            let Value::Str(_) = name else { return Err(self.decline()) };
            let base = basename_js(&name_text);
            if base.is_empty() || base == "." || base == ".." || name_text.contains('\0') {
                return Err(self.decline());
            }
            let Ok(body) = body else { return Err(self.decline()) };
            let Some(body) = http::decode_body(&headers, &body) else { return Err(self.decline()) };
            let dest = join(&dl_dir, base);
            if let Err(e) = write_new(Path::new(&dest), &body, 0o664) {
                self.cannot_save(&dest, &e)?;
                lost = true;
                continue;
            }
            self.error_line(&format!("[rech] downloaded: {dest}"));
        }
        Ok(lost)
    }

    /// A download this machine cannot save (a file in the way, a directory
    /// where the file goes, a full disk): rechrome.ts names the failure's
    /// code.
    fn cannot_save(&mut self, what: &str, e: &std::io::Error) -> Step<()> {
        let Some(code) = errno_code(e) else { return Err(self.decline()) };
        self.error_line(&format!("[rech] cannot save {what}: {code}"));
        Ok(())
    }

    /// A GET as fetch() makes it, redirects followed within the daemon's
    /// origin.
    fn get_following(&self, mut service: String, mut target: String) -> Got {
        let host_port = self.url.host_port();
        for _ in 0..=MAX_REDIRECTS {
            let request = self.request("GET", &service, &target, &host_port, None, None);
            let (status, headers, body) = match http::fetch(&request) {
                Fetch::Response { status, headers, body } => (status, headers, body),
                Fetch::Unreadable => return Got::Unknown,
                Fetch::NotSent | Fetch::Refused | Fetch::Timeout | Fetch::Rejected(_) => return Got::BrokeOff,
            };
            if !is_redirect(status, &headers) {
                return Got::Answer(status, headers, body);
            }
            let Some(next) = redirect_target(&service, &headers) else { return Got::Unknown };
            target = match next.query() {
                Some(q) => format!("{}?{q}", next.path()),
                None => next.path().to_string(),
            };
            service = next.to_string();
        }
        Got::Unknown
    }
}

/// Where a redirect leads, without its fragment; None outside the daemon's
/// origin.
fn redirect_target(service: &str, headers: &[(String, String)]) -> Option<::url::Url> {
    let location = header(headers, "location")?;
    if !location.is_ascii() {
        return None;
    }
    let base = ::url::Url::parse(service).ok()?;
    let mut next = base.join(location.trim_matches([' ', '\t'])).ok()?;
    if next.scheme() != base.scheme() || next.host_str() != base.host_str() || next.port_or_known_default() != base.port_or_known_default() {
        return None;
    }
    next.set_fragment(None);
    Some(next)
}

/// What a download got.
enum Got {
    /// The answer's status, headers and body (`Err`: reading it failed).
    Answer(u16, Vec<(String, String)>, Result<Vec<u8>, ()>),
    /// The connection failed, before the answer or in the middle of it.
    BrokeOff,
    /// The binary cannot say what fetch would do.
    Unknown,
}

impl Got {
    /// fetch() or arrayBuffer() rejects.
    fn broke_off(&self) -> bool {
        matches!(self, Got::BrokeOff) || matches!(self, Got::Answer(status, _, Err(())) if (200..300).contains(status))
    }
}

/// How many redirects fetch follows.
const MAX_REDIRECTS: usize = 20;

/// How long the binary waits for a connection before the answer, before it
/// hands back.
const CONNECT_CAP_MS: u64 = 5_000;

/// How long a command waits for its connection after that (client-daemon.ts
/// waits as long).
const DIAL_MS: u64 = 10_000;

/// The first value of a header.
fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
}

/// An answer fetch follows rather than gives back.
fn is_redirect(status: u16, headers: &[(String, String)]) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308) && header(headers, "location").is_some_and(|l| !l.trim_matches([' ', '\t']).is_empty())
}

/// stdout or stderr of the answer, after `?? ""`: a string, or another
/// value as it came.
enum Out {
    Text(Vec<u16>),
    Other(Value),
}

impl Out {
    /// The value in a template literal or a RegExp test: `String(value)`.
    fn coerced(&self) -> Option<Vec<u16>> {
        match self {
            Out::Text(t) => Some(t.clone()),
            Out::Other(v) => json::js_string(v).map(|s| units(&s)),
        }
    }
}

/// The exit code `process.exit(status)` gives in bun, or None where it
/// throws: undefined and null exit 0; a number, or a string other than ""
/// read as Number() reads it, must be an integer within ±(2^53 - 1), and
/// exits with it modulo 256; anything else throws.
fn js_exit(status: Option<&Value>) -> Option<i32> {
    let n = match status {
        None | Some(Value::Null) => return Some(0),
        Some(Value::Num(n)) => *n,
        Some(Value::Str(s)) if !js_units(s).is_empty() => to_number(&js_units(s)),
        _ => return None,
    };
    if !n.is_finite() || n.fract() != 0.0 || n.abs() > 9_007_199_254_740_991.0 {
        return None;
    }
    Some((n as i64).rem_euclid(256) as i32)
}

/// `Number(string)`.
fn to_number(text: &[u16]) -> f64 {
    let t = trim(text);
    if t.is_empty() {
        return 0.0;
    }
    if t.iter().any(|&u| u > 0x7F) {
        return f64::NAN;
    }
    let s: String = t.iter().map(|&u| u as u8 as char).collect();
    let radix = |digits: &str, radix: u32| -> f64 {
        if digits.is_empty() {
            return f64::NAN;
        }
        let mut n = 0f64;
        for c in digits.chars() {
            match c.to_digit(radix) {
                Some(d) => n = n * f64::from(radix) + f64::from(d),
                None => return f64::NAN,
            }
        }
        n
    };
    let lower = s.to_ascii_lowercase();
    if let Some(d) = lower.strip_prefix("0x") {
        return radix(d, 16);
    }
    if let Some(d) = lower.strip_prefix("0o") {
        return radix(d, 8);
    }
    if let Some(d) = lower.strip_prefix("0b") {
        return radix(d, 2);
    }
    match s.as_str() {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // StrDecimalLiteral: [+-] (digits [. digits] | . digits) [e [+-] digits]
    let b = s.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let int_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut digits = i - int_start;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        digits += i - frac_start;
    }
    if digits == 0 {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return f64::NAN;
        }
    }
    if i != b.len() {
        return f64::NAN;
    }
    s.parse::<f64>().unwrap_or(f64::NAN)
}

fn stdout_reader_gone(e: &std::io::Error, socket: bool) -> bool {
    // Node can use a socket pair for a child's stdout. On macOS, closing
    // the reader during a large write can give ENOTCONN instead of EPIPE.
    // A disconnected filesystem can give ENOTCONN too, so check the fd.
    e.kind() == std::io::ErrorKind::BrokenPipe || errno_code(e) == Some("EPIPE")
        || (cfg!(target_os = "macos") && socket && e.kind() == std::io::ErrorKind::NotConnected)
}

/// The code bun gives a failed system call (`error.code`): the name of its
/// errno. None for an error without one, or one not named here.
fn errno_code(e: &std::io::Error) -> Option<&'static str> {
    #[cfg(unix)]
    {
        let n = e.raw_os_error()?;
        const NAMES: &[(i32, &str)] = &[
            (libc::EPERM, "EPERM"),
            (libc::ENOENT, "ENOENT"),
            (libc::EINTR, "EINTR"),
            (libc::EIO, "EIO"),
            (libc::ENXIO, "ENXIO"),
            (libc::EBADF, "EBADF"),
            (libc::EAGAIN, "EAGAIN"),
            (libc::ENOMEM, "ENOMEM"),
            (libc::EACCES, "EACCES"),
            (libc::EFAULT, "EFAULT"),
            (libc::EBUSY, "EBUSY"),
            (libc::EEXIST, "EEXIST"),
            (libc::EXDEV, "EXDEV"),
            (libc::ENODEV, "ENODEV"),
            (libc::ENOTDIR, "ENOTDIR"),
            (libc::EISDIR, "EISDIR"),
            (libc::EINVAL, "EINVAL"),
            (libc::ENFILE, "ENFILE"),
            (libc::EMFILE, "EMFILE"),
            (libc::ETXTBSY, "ETXTBSY"),
            (libc::EFBIG, "EFBIG"),
            (libc::ENOSPC, "ENOSPC"),
            (libc::ESPIPE, "ESPIPE"),
            (libc::EROFS, "EROFS"),
            (libc::EMLINK, "EMLINK"),
            (libc::EPIPE, "EPIPE"),
            (libc::ENAMETOOLONG, "ENAMETOOLONG"),
            (libc::ENOTEMPTY, "ENOTEMPTY"),
            (libc::ELOOP, "ELOOP"),
            (libc::EDQUOT, "EDQUOT"),
            (libc::ESTALE, "ESTALE"),
            (libc::ETIMEDOUT, "ETIMEDOUT"),
            (libc::ECONNRESET, "ECONNRESET"),
            // macOS's open(2) of a socket (Linux says ENXIO); on Linux its
            // number is ENOTSUP's, which is not named here.
            #[cfg(target_os = "macos")]
            (libc::EOPNOTSUPP, "EOPNOTSUPP"),
        ];
        NAMES.iter().find(|(code, _)| *code == n).map(|(_, name)| *name)
    }
    #[cfg(windows)]
    {
        if e.raw_os_error().is_none() && e.kind() == std::io::ErrorKind::IsADirectory {
            return Some("EISDIR");
        }
        win_errno(e.raw_os_error()?)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = e;
        None
    }
}

/// The code bun gives a Windows error (its Win32 error to errno table,
/// libuv's): the errors a write, an open or a mkdir can end with. None for
/// one not named here.
#[cfg_attr(not(windows), allow(dead_code))]
fn win_errno(n: i32) -> Option<&'static str> {
    Some(match n {
        1 => "EISDIR",                          // ERROR_INVALID_FUNCTION
        2 | 3 | 15 | 123 | 161 => "ENOENT",     // FILE_NOT_FOUND, PATH_NOT_FOUND, INVALID_DRIVE, INVALID_NAME, BAD_PATHNAME
        4 => "EMFILE",                          // TOO_MANY_OPEN_FILES
        5 | 1314 => "EPERM",                    // ACCESS_DENIED, PRIVILEGE_NOT_HELD
        6 => "EBADF",                           // INVALID_HANDLE
        8 | 14 => "ENOMEM",                     // NOT_ENOUGH_MEMORY, OUTOFMEMORY
        17 => "EXDEV",                          // NOT_SAME_DEVICE
        19 => "EROFS",                          // WRITE_PROTECT
        31 | 1117 => "EIO",                     // GEN_FAILURE, IO_DEVICE
        32 | 33 | 303 => "EBUSY",               // SHARING_VIOLATION, LOCK_VIOLATION, DELETE_PENDING
        39 | 82 | 112 => "ENOSPC",              // HANDLE_DISK_FULL, CANNOT_MAKE, DISK_FULL
        50 => "ENOTSUP",                        // NOT_SUPPORTED
        80 | 183 => "EEXIST",                   // FILE_EXISTS, ALREADY_EXISTS
        87 => "EINVAL",                         // INVALID_PARAMETER
        109 | 230 | 232 | 233 => "EPIPE",       // BROKEN_PIPE, BAD_PIPE, NO_DATA, PIPE_NOT_CONNECTED
        145 => "ENOTEMPTY",                     // DIR_NOT_EMPTY
        206 => "ENAMETOOLONG",                  // FILENAME_EXCED_RANGE
        267 => "ENOTDIR",                       // DIRECTORY
        740 | 998 | 1920 => "EACCES",           // ELEVATION_REQUIRED, NOACCESS, CANT_ACCESS_FILE
        1921 => "ELOOP",                        // CANT_RESOLVE_FILENAME
        _ => return None,
    })
}

/// `path.basename(p)` of any string (path.win32's on Windows).
fn basename_js(p: &str) -> &str {
    basename(p)
}

/// `await res.text()`: UTF-8 with its byte order mark dropped and every
/// malformed sequence a U+FFFD.
fn decode_text(body: &[u8]) -> String {
    let body = body.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(body);
    String::from_utf8_lossy(body).into_owned()
}

/// Creates or truncates `path` with `mode` (before the umask), as Bun.write:
/// opened without waiting (O_NONBLOCK), so that a FIFO nothing reads fails
/// at once with ENXIO (as a socket does) instead of waiting for a reader.
/// Into a FIFO that has a reader, bun writes what the pipe takes without
/// waiting; where it would wait (EAGAIN) bun closes it, opens it again the
/// same way, and writes all of the data from the start, waiting for the
/// reader: so does this.
#[cfg(not(windows))]
fn write_new(path: &Path, data: &[u8], mode: u32) -> std::io::Result<()> {
    let open = || {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode).custom_flags(libc::O_NONBLOCK);
        }
        #[cfg(not(unix))]
        let _ = mode;
        options.open(path)
    };
    let mut file = open()?;
    if file.metadata()?.is_file() {
        return file.write_all(data);
    }
    match file.write_all(data) {
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
            drop(file);
            let mut file = open()?;
            set_blocking(&file)?;
            file.write_all(data)
        }
        other => other,
    }
}

/// Bun.write on Windows: a directory there is EISDIR (bun's NtCreateFile
/// names it; CreateFileW says ACCESS_DENIED); a hidden or a system file is
/// not replaced (ACCESS_DENIED, EPERM; std's File::create would replace
/// it); a device (`NUL`) is written to as it is, without the truncation
/// std's File::create asks of it; a regular file is emptied, then written.
#[cfg(windows)]
fn write_new(path: &Path, data: &[u8], _mode: u32) -> std::io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.is_dir() {
            return Err(std::io::ErrorKind::IsADirectory.into());
        }
        // FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM.
        if meta.is_file() && meta.file_attributes() & (0x2 | 0x4) != 0 {
            return Err(std::io::Error::from_raw_os_error(5));
        }
    }
    let mut file = std::fs::OpenOptions::new().write(true).create(true).open(path)?;
    if crate::win::is_disk(&file) {
        file.set_len(0)?;
    }
    file.write_all(data)
}

/// Clears O_NONBLOCK on an open file.
#[cfg(unix)]
fn set_blocking(file: &std::fs::File) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;
    let fd = file.as_raw_fd();
    // SAFETY: F_GETFL and F_SETFL only read and set the descriptor's flags.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn set_blocking(_file: &std::fs::File) -> std::io::Result<()> {
    Ok(())
}

/// `path.resolve(dirname(path), target)` for an absolute `path` (on
/// Windows path.win32's; a link to another drive's working directory,
/// which the binary does not look up, is the target as it is).
fn resolve_link(path: &str, target: &str) -> String {
    if cfg!(windows) {
        let dir = crate::winpath::dirname(path);
        return crate::winpath::resolve(dir, target).unwrap_or_else(|| target.to_string());
    }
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
    if env.vars.keys().any(|k| gate::proxy_variable(k)) || env.from_files.iter().any(|k| gate::bun_variable(k) || k == "FORCE_COLOR" || (cfg!(windows) && k.eq_ignore_ascii_case("FORCE_COLOR"))) || std::env::var_os("PATH").is_none() {
        return Err(Stop::HandBack);
    }
    // Wake looks up the session before choosing a command. Its help works offline, too.
    if argv.iter().any(|arg| arg == "wake") {
        return Err(Stop::HandBack);
    }
    // Paste help is local, even on a machine with no configured daemon.
    let mut options = argv.iter().map(String::as_str).take_while(|&arg| arg != "--");
    if options.find(|arg| !arg.starts_with("-s=")) == Some("paste")
        && options.any(|arg| matches!(arg, "--help" | "-h")) {
        return Err(Stop::HandBack);
    }
    let Some(raw) = env.truthy("RECHROME_URL").map(String::from) else {
        js_fallback::commit();
        let _ = std::io::stderr().write_all(format!("{NOT_CONNECTED}\n").as_bytes());
        return Err(Stop::Exit(1));
    };
    if !DAEMON_NATIVE || gate::stdout_device() {
        return Err(Stop::HandBack);
    }
    if argv.iter().any(|a| SPECIAL.contains(&a.as_str())) || env.truthy("RECH_BACKGROUND").is_some() {
        return Err(Stop::HandBack);
    }
    // Another computer of the owner's (computers.ts): its name is looked up there.
    if argv.iter().any(|a| a == "--on" || a.starts_with("--on=")) || env.truthy("RECH_ON").is_some() {
        return Err(Stop::HandBack);
    }
    let url = crate::url::parse(&raw)?;
    if url.webrtc() || url.service_url("run").is_none() {
        return Err(Stop::HandBack);
    }
    // isLocalDaemon and preferManagementListener read listeners.json; with
    // none, a daemon at 127.0.0.1 is this machine's when profiles are
    // registered here.
    let rech_dir = Path::new(home).join(".rechrome");
    if gate::exists(&rech_dir.join("listeners.json"))? {
        return Err(Stop::HandBack);
    }
    // With other computers, the client says whether the daemon may choose one
    // for a new session: who asks, and where the address is from.
    if gate::exists(&rech_dir.join("computers.json"))? {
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
    // On Windows, a bun that is a batch file (`npm i -g bun`'s bun.cmd)
    // would get the redaction's arguments through cmd.exe.
    if cfg!(windows) && !bun.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
        return Err(Stop::HandBack);
    }
    let ours = crate::version::own(root)?;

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

    let mut client = Client { env, url, root: root.to_path_buf(), bun, cwd: cwd.to_string(), override_profile, warned: false, committed: false, held: Vec::new(), ours, home: home.to_string(), noticed: Vec::new() };
    client.run(run_args, separator.is_some(), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn only_a_departed_stdout_reader_allows_downloads_after_a_write_error() {
        let gone = |code, socket| stdout_reader_gone(&std::io::Error::from_raw_os_error(code), socket);
        assert!(gone(libc::EPIPE, false));
        assert!(gone(libc::EPIPE, true));
        assert_eq!(gone(libc::ENOTCONN, true), cfg!(target_os = "macos"));
        assert!(!gone(libc::ENOTCONN, false));
        assert!(!gone(libc::ENOSPC, false));
        assert!(!gone(libc::EFBIG, false));
        assert!(!gone(libc::EIO, true));
    }

    #[test]
    fn links_and_codes() {
        if cfg!(windows) {
            assert_eq!(resolve_link("C:\\a\\b\\.gitignore", "..\\c\\x"), "C:\\a\\c\\x");
            assert_eq!(resolve_link("C:\\a\\b", "D:\\z\\.\\y"), "D:\\z\\y");
            assert_eq!(win_errno(5), Some("EPERM"));
            assert_eq!(win_errno(183), Some("EEXIST"));
        } else {
            assert_eq!(resolve_link("/a/b/.gitignore", "../c/x"), "/a/c/x");
            assert_eq!(resolve_link("/a/b", "/z/./y"), "/z/y");
        }
        let num = |n: f64| js_exit(Some(&Value::Num(n)));
        let text = |t: &str| js_exit(Some(&Value::Str(JsStr::plain(t))));
        assert_eq!(js_exit(None), Some(0));
        assert_eq!(js_exit(Some(&Value::Null)), Some(0));
        assert_eq!(num(-1.0), Some(255));
        assert_eq!(num(256.0), Some(0));
        assert_eq!(num(70000.0), Some(112));
        assert_eq!(num(2147483648.0), Some(0));
        assert_eq!(num(2147483647.0), Some(255));
        assert_eq!(num(-2147483649.0), Some(255));
        assert_eq!(num(4294967297.0), Some(1));
        assert_eq!(num(-0.0), Some(0));
        assert_eq!(num(1.5), None);
        assert_eq!(num(1e300), None);
        assert_eq!(num(9007199254740992.0), None);
        assert_eq!(js_exit(Some(&Value::Bool(true))), None);
        assert_eq!(js_exit(Some(&Value::Arr(vec![]))), None);
        for (t, code) in [("2", Some(2)), (" 2 ", Some(2)), ("2.0", Some(2)), ("0x10", Some(16)), ("-1", Some(255)), ("1e1", Some(10)), ("300", Some(44)), ("2147483648", Some(0)), ("-0", Some(0)), (" ", Some(0)), ("\n3", Some(3)), ("+3", Some(3)), ("0b11", Some(3)), ("0o17", Some(15)), ("5.", Some(5)), (".5e1", Some(5)), ("00012", Some(12)), ("1E2", Some(100)), ("\u{a0}3\u{2028}", Some(3)), ("\u{feff}3", Some(3)), ("0X1F", Some(31)), ("1e-0", Some(1))] {
            assert_eq!(text(t), code, "{t:?}");
        }
        for t in ["", "abc", "3a", "\u{ff10}", "Infinity", "-Infinity", "-0x10", "+0x10", "0x", "1e", ".", "+", "-", "\u{180e}3", "inf", "nan", "1_0", "0.5"] {
            assert_eq!(text(t), None, "{t:?}");
        }
        assert_eq!(basename_js("a/b.png"), "b.png");
        assert_eq!(basename_js("a/"), "a");
        assert_eq!(basename_js("/"), "");
        assert_eq!(decode_text(b"\xEF\xBB\xBF{}"), "{}");
    }

    /// A command whose connection takes too long was not sent, also once it
    /// can't be handed back. Nobody answers at this address; without a
    /// network, connecting fails at once.
    #[test]
    fn a_connection_that_takes_too_long_has_sent_nothing() {
        let dir = std::env::temp_dir().to_string_lossy().into_owned();
        let env = crate::env::load("/", &dir).ok().unwrap();
        let url = crate::url::parse("http://240.0.0.1:81/#key=k").ok().unwrap();
        let mut client = Client { env, url, root: PathBuf::new(), bun: PathBuf::new(), cwd: "/".into(), override_profile: None, warned: false, committed: true, held: Vec::new(), ours: units("1.0.0"), home: dir, noticed: Vec::new() };
        let identity = Identity { key: "k".into(), label: "l".into(), data_dir: String::new() };
        let start = Instant::now();
        let fetched = client.post_run(&["click".into(), "e1".into()], &identity, None).unwrap();
        assert!(matches!(fetched, Fetch::NotSent), "after {:?}", start.elapsed());
        // As long as client-daemon.ts waits, not the 70 s that an answer may take.
        assert!(start.elapsed() < Duration::from_secs(30), "{:?}", start.elapsed());
    }

    /// A download replaces a file that was there, and a directory there is
    /// EISDIR.
    #[test]
    fn downloads_replace_a_file() {
        let dir = std::env::temp_dir().join(format!("rechrome-replace-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("d")).unwrap();
        let file = dir.join("a.png");
        write_new(&file, b"long text", 0o664).unwrap();
        write_new(&file, b"BB", 0o664).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"BB");
        assert_eq!(errno_code(&write_new(&dir.join("d"), b"x", 0o664).unwrap_err()), Some("EISDIR"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A download into a FIFO nothing reads fails at once with ENXIO, as
    /// Bun.write's does; into one that is held open it goes in.
    #[cfg(unix)]
    #[test]
    fn downloads_into_a_fifo_do_not_wait() {
        let dir = std::env::temp_dir().join(format!("rechrome-fifo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fifo = dir.join("a.png");
        let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: a valid C string.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let e = write_new(&fifo, b"AAA", 0o664).unwrap_err();
        assert_eq!(errno_code(&e), Some("ENXIO"));
        let held = std::fs::OpenOptions::new().read(true).write(true).open(&fifo).unwrap();
        write_new(&fifo, b"AAA", 0o664).unwrap();
        let mut got = [0u8; 3];
        std::io::Read::read_exact(&mut &held, &mut got).unwrap();
        assert_eq!(&got, b"AAA");
        drop(held);
        let file = dir.join("b.png");
        write_new(&file, b"long text", 0o664).unwrap();
        write_new(&file, b"BB", 0o664).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"BB");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
