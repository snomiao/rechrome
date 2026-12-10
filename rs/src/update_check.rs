//! rustify updates template v2 — copy into the crate as `src/update_check.rs`,
//! and templates/updates/updates.mjs into the package as `updates.mjs`, next
//! to package.json (listed in its "files"). The standard it implements is
//! rustify's docs/updates.md: levels U1 (tell the user), U3 (`upgrade`) and
//! U4 (install in the background).
//!
//! The native binary never talks to the network. It reads the state that
//! updates.mjs writes (`<cache>/<tool>/update-check.txt`, key=value lines),
//! prints the notice, and when a check is due starts `node updates.mjs check
//! …` (or bun, whichever is on PATH) in the background, without waiting:
//!
//! ```ignore
//! let config = update_check::Config {
//!     tool: "slack-hub",
//!     package: "slack-hub",
//!     current: env!("CARGO_PKG_VERSION"),
//!     root: js_fallback::package_root(),
//!     level: update_check::Level::Notify,
//!     interval: update_check::DAY,
//! };
//! let updates = update_check::start(&config);
//! if args.first().map(String::as_str) == Some("upgrade") {
//!     std::process::exit(update_check::upgrade(&config, &args[1..]));
//! }
//! let code = run(&args);
//! updates.finish(); // the notice, after the command's own output
//! std::process::exit(code);
//! ```
//!
//! A command handed back to the JavaScript never reaches `finish`; the
//! JavaScript's `onStart` prints the notice there instead. Long-running
//! processes (level U2) call `poll` now and then and log what it returns.

use std::collections::BTreeMap;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const TEMPLATE: &str = "rustify updates template v2";
pub const DAY: Duration = Duration::from_secs(24 * 60 * 60);

/// docs/updates.md: `Notify` is U1 (with U3's `upgrade`), `Auto` is U4.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Off,
    Notify,
    Auto,
}

pub struct Config<'a> {
    /// The command's name, for the notice, the cache directory and `<TOOL>_UPDATES`.
    pub tool: &'a str,
    /// The npm package.
    pub package: &'a str,
    /// This binary's version: `env!("CARGO_PKG_VERSION")`, which the pipeline stamps with the npm version.
    pub current: &'a str,
    /// The package's directory, `js_fallback::package_root()`.
    pub root: Option<PathBuf>,
    /// The project's default level; `<TOOL>_UPDATES` may choose another.
    pub level: Level,
    pub interval: Duration,
}

/// What `start` decided: whether to print a notice when the command is done.
pub struct Updates {
    /// The state file, the tool and this binary's version, when a notice may be printed.
    pending: Option<(PathBuf, String, String)>,
}

type Env<'e> = &'e dyn Fn(&str) -> Option<String>;

/// Call first thing: starts a background check when one is due, and keeps
/// the notice (if any) for `finish`. Does nothing for a checkout or a
/// project's copy, in CI, or when updates are turned off.
pub fn start(config: &Config) -> Updates {
    let none = Updates { pending: None };
    let env = |k: &str| std::env::var(k).ok();
    let level = level_of(config.tool, config.level, &env);
    if level == Level::Off {
        return none;
    }
    let Some(root) = config.root.as_deref().filter(|r| installed_copy(r)) else {
        return none;
    };
    let Some(file) = state_file(config.tool, &env, cfg!(windows)) else {
        return none;
    };
    let mut state = read_state(&file);
    let now = now_ms();
    if due(&state, now, config.interval) {
        state.insert("attempted".into(), now.to_string());
        write_state(&file, &state);
        spawn_check(config, root, level == Level::Auto);
    }
    if !std::io::stderr().is_terminal() {
        return none;
    }
    Updates { pending: Some((file, config.tool.to_string(), config.current.to_string())) }
}

impl Updates {
    /// Prints the notice, once per check. It is worked out now, from the
    /// state as it is at the end of the command, so one made stale during the
    /// run is not shown.
    pub fn finish(self) {
        let Some((file, tool, current)) = self.pending else { return };
        let mut state = read_state(&file);
        let checked = get(&state, "checked").to_string();
        if get(&state, "notified") == checked {
            return;
        }
        if let Some(text) = notice_for(&tool, &current, &state) {
            let _ = writeln!(std::io::stderr(), "{text}");
            state.insert("notified".into(), checked);
            write_state(&file, &state);
        }
    }
}

/// For long-running processes (U2): call now and then (an hour apart is
/// plenty). Starts the check, detached, when one is due by the shared
/// schedule, and returns the notice for the version this process runs,
/// terminal or not; log it when it differs from the last one logged. Once the
/// package on disk is newer, the notice says it runs from the next start.
pub fn poll(config: &Config) -> Option<String> {
    let env = |k: &str| std::env::var(k).ok();
    let level = level_of(config.tool, config.level, &env);
    let root = config.root.as_deref().filter(|r| installed_copy(r))?;
    if level == Level::Off {
        return None;
    }
    let file = state_file(config.tool, &env, cfg!(windows))?;
    let mut state = read_state(&file);
    let now = now_ms();
    if due(&state, now, config.interval) {
        state.insert("attempted".into(), now.to_string());
        write_state(&file, &state);
        spawn_check(config, root, level == Level::Auto);
    }
    if let Some(on_disk) = version_on_disk(root) {
        use std::cmp::Ordering::Greater;
        let installed = get(&state, "installed");
        if compare_versions(&on_disk, config.current) == Greater
            && (installed.is_empty() || compare_versions(&on_disk, installed) == Greater)
        {
            state.insert("installed".into(), on_disk);
        }
    }
    notice_for(config.tool, config.current, &state)
}

/// The `version` of the package.json at `root`: its first `"version": "…"`,
/// which is the package's own in every package.json npm writes.
fn version_on_disk(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("package.json")).ok()?;
    let at = text.find("\"version\"")?;
    let rest = text[at + 9..].trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    let v = &rest[..rest.find('"')?];
    parse_version(v).map(|_| v.to_string())
}

/// `<tool> upgrade [--check] [--to <version>]`: runs `updates.mjs upgrade`
/// with node or bun and returns its exit code.
pub fn upgrade(config: &Config, args: &[String]) -> i32 {
    let root = config.root.as_deref();
    let script = root.map(|r| r.join("updates.mjs")).filter(|s| s.is_file());
    if let (Some(root), Some(script), Some(runtime)) = (root, script, find_runtime()) {
        let mut cmd = Command::new(runtime);
        cmd.arg(script)
            .args(["upgrade", "--package", config.package, "--tool", config.tool, "--current", config.current, "--root"])
            .arg(root)
            .args(args);
        return match cmd.status() {
            Ok(status) => status.code().unwrap_or(1),
            Err(e) => {
                let _ = writeln!(std::io::stderr(), "{} upgrade: {e}", config.tool);
                1
            }
        };
    }
    let p = config.package;
    let _ = writeln!(
        std::io::stderr(),
        "{} upgrade needs node or bun on PATH. Update with the package manager that installed {}:\n  bun add -g {p}@latest\n  npm install -g {p}@latest\n  pnpm add -g {p}@latest",
        config.tool,
        config.tool,
    );
    1
}

// ─── level ────────────────────────────────────────────────────────────────

/// The <TOOL> of the variable names: `slack-hub` gives `SLACK_HUB`.
pub fn env_name(tool: &str) -> String {
    let mut out = String::new();
    let mut run = false;
    for c in tool.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_uppercase());
            run = false;
        } else if !run {
            out.push('_');
            run = true;
        }
    }
    out
}

fn is_set(env: Env, key: &str) -> bool {
    env(key).is_some_and(|v| !v.is_empty())
}

fn in_ci(env: Env) -> bool {
    if let Some(ci) = env("CI").filter(|v| !v.is_empty()) {
        if ci != "0" && !ci.eq_ignore_ascii_case("false") {
            return true;
        }
    }
    ["CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL"]
        .iter()
        .any(|k| is_set(env, k))
}

fn level_of(tool: &str, fallback: Level, env: Env) -> Level {
    let t = env_name(tool);
    if in_ci(env) || env("NODE_ENV").as_deref() == Some("test") {
        return Level::Off;
    }
    if is_set(env, "NO_UPDATE_NOTIFIER") || is_set(env, &format!("{t}_NO_UPDATE_NOTIFIER")) {
        return Level::Off;
    }
    match env(&format!("{t}_UPDATES")).map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("off") => Level::Off,
        Some("notify") => Level::Notify,
        Some("auto") => Level::Auto,
        _ => fallback,
    }
}

// ─── state ────────────────────────────────────────────────────────────────

fn state_file(tool: &str, env: Env, windows: bool) -> Option<PathBuf> {
    let value = |k: &str| env(k).filter(|v| !v.is_empty());
    let base = if windows {
        value("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| value("USERPROFILE").map(|h| Path::new(&h).join("AppData").join("Local")))?
    } else {
        value("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| value("HOME").map(|h| Path::new(&h).join(".cache")))?
    };
    Some(base.join(tool).join("update-check.txt"))
}

fn read_state(file: &Path) -> BTreeMap<String, String> {
    let mut state = BTreeMap::new();
    if let Ok(text) = std::fs::read_to_string(file) {
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=') {
                let k = k.trim();
                if !k.is_empty() {
                    state.insert(k.to_string(), v.trim_end_matches('\r').to_string());
                }
            }
        }
    }
    state
}

/// Written to a temporary file and renamed over the old one, so a reader never sees half of it.
fn write_state(file: &Path, state: &BTreeMap<String, String>) {
    let Some(dir) = file.parent() else { return };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let mut text = String::new();
    for (k, v) in state {
        text.push_str(k);
        text.push('=');
        let mut run = false;
        for c in v.chars() {
            if c == '\r' || c == '\n' {
                if !run {
                    text.push(' ');
                }
                run = true;
            } else {
                text.push(c);
                run = false;
            }
        }
        text.push('\n');
    }
    let tmp = file.with_extension(format!("txt.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, file).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn get<'s>(state: &'s BTreeMap<String, String>, key: &str) -> &'s str {
    state.get(key).map(String::as_str).unwrap_or("")
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// Whether a check is due: none yet, the last one began `interval` ago or more, or the clock went back.
fn due(state: &BTreeMap<String, String>, now: u128, interval: Duration) -> bool {
    let last = [get(state, "attempted"), get(state, "checked")]
        .into_iter()
        .find(|v| !v.is_empty())
        .and_then(|v| v.parse::<u128>().ok())
        .unwrap_or(0);
    !(last > 0 && now >= last && now - last < interval.as_millis())
}

/// Whether `root` is an installed copy (inside some node_modules) rather than a checkout.
fn installed_copy(root: &Path) -> bool {
    let real = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    real.to_string_lossy().replace('\\', "/").to_ascii_lowercase().contains("/node_modules/")
}

// ─── versions (as updates.mjs and agent-yes compare them) ─────────────────

struct Version<'v> {
    core: Vec<&'v str>,
    pre: Vec<&'v str>,
}

/// `1.2.3`, `v1.2.3`, `1.2.3-beta.4`, `1.2.3+build`; None for anything else.
fn parse_version(v: &str) -> Option<Version<'_>> {
    let ident = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    let v = v.trim();
    let v = v.strip_prefix('v').unwrap_or(v);
    let v = match v.split_once('+') {
        Some((head, build)) if ident(build) => head,
        Some(_) => return None,
        None => v,
    };
    let (core, pre) = match v.split_once('-') {
        Some((core, pre)) if ident(pre) => (core, Some(pre)),
        Some(_) => return None,
        None => (v, None),
    };
    let core: Vec<&str> = core.split('.').collect();
    if core.iter().any(|p| p.is_empty() || !p.chars().all(|c| c.is_ascii_digit())) {
        return None;
    }
    Some(Version { core, pre: pre.map(|p| p.split('.').collect()).unwrap_or_default() })
}

fn compare_digits(a: &str, b: &str) -> std::cmp::Ordering {
    let a = a.trim_start_matches('0');
    let b = b.trim_start_matches('0');
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// Greater when `a` is newer than `b`; Equal when they are equal OR either
/// cannot be read: an unreadable version is never a reason to install another.
fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    let (Some(x), Some(y)) = (parse_version(a), parse_version(b)) else {
        return Equal;
    };
    for i in 0..x.core.len().max(y.core.len()) {
        let c = compare_digits(x.core.get(i).copied().unwrap_or("0"), y.core.get(i).copied().unwrap_or("0"));
        if c != Equal {
            return c;
        }
    }
    match (x.pre.is_empty(), y.pre.is_empty()) {
        (true, true) => return Equal,
        (true, false) => return Greater,
        (false, true) => return Less,
        _ => {}
    }
    for i in 0..x.pre.len().max(y.pre.len()) {
        let (Some(p), Some(q)) = (x.pre.get(i), y.pre.get(i)) else {
            return if x.pre.len() < y.pre.len() { Less } else { Greater };
        };
        let pn = !p.is_empty() && p.chars().all(|c| c.is_ascii_digit());
        let qn = !q.is_empty() && q.chars().all(|c| c.is_ascii_digit());
        let c = match (pn, qn) {
            (true, true) => compare_digits(p, q),
            (true, false) => Less,
            (false, true) => Greater,
            _ => p.cmp(q),
        };
        if c != Equal {
            return c;
        }
    }
    Equal
}

// ─── the notice ───────────────────────────────────────────────────────────

/// The same text as updates.mjs `noticeFor`. Only for a global install (a `command` to give).
fn notice_for(tool: &str, current: &str, state: &BTreeMap<String, String>) -> Option<String> {
    use std::cmp::Ordering::Greater;
    let command = get(state, "command");
    if command.is_empty() {
        return None;
    }
    let mut lines = Vec::new();
    let deprecated = get(state, "deprecated");
    if !deprecated.is_empty() && get(state, "deprecatedVersion") == current {
        lines.push(format!("{tool} {current} is deprecated: {deprecated}"));
    }
    let installed = get(state, "installed");
    let latest = get(state, "latest");
    if !installed.is_empty() && compare_versions(installed, current) == Greater {
        lines.push(format!("{tool} {installed} is installed; it runs from the next start (this is {current})."));
    } else if !latest.is_empty() && compare_versions(latest, current) == Greater {
        lines.push(format!("{tool} {latest} is available (this is {current}). Update: {command}"));
    } else if !lines.is_empty() {
        lines.push(format!("Update: {command}"));
    }
    if lines.is_empty() {
        return None;
    }
    lines.push(format!("({}_UPDATES=off turns these notices off.)", env_name(tool)));
    Some(lines.join("\n"))
}

// ─── the background check ─────────────────────────────────────────────────

/// node, else bun, from PATH.
fn find_runtime() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let ext = if cfg!(windows) { ".exe" } else { "" };
    for name in ["node", "bun"] {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn spawn_check(config: &Config, root: &Path, auto: bool) {
    let script = root.join("updates.mjs");
    let Some(runtime) = find_runtime().filter(|_| script.is_file()) else {
        return;
    };
    let mut cmd = Command::new(runtime);
    cmd.arg(script)
        .args(["check", "--package", config.package, "--tool", config.tool, "--current", config.current, "--root"])
        .arg(root);
    if auto {
        cmd.arg("--auto");
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    let _ = cmd.spawn();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering::*;

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| pairs.iter().find(|(key, _)| *key == k).map(|(_, v)| v.to_string())
    }

    #[test]
    fn versions_compare_as_updates_mjs_does() {
        assert_eq!(compare_versions("1.2.10", "1.2.9"), Greater);
        assert_eq!(compare_versions("v2.0.0", "1.99.99"), Greater);
        assert_eq!(compare_versions("1.2.3", "1.2.3-beta.1"), Greater);
        assert_eq!(compare_versions("1.290.6-beta.719.1", "1.290.5"), Greater);
        assert_eq!(compare_versions("1.0.0-beta.2", "1.0.0-beta.10"), Less);
        assert_eq!(compare_versions("1.0.0-alpha", "1.0.0-alpha.1"), Less);
        assert_eq!(compare_versions("1.0.0-1", "1.0.0-alpha"), Less);
        assert_eq!(compare_versions("1.2.3+build.5", "1.2.3"), Equal);
        assert_eq!(compare_versions("99999999999999999999.0.0", "99999999999999999998.0.0"), Greater);
        // Unreadable on either side: Equal, never "older".
        assert_eq!(compare_versions("latest", "1.0.0"), Equal);
        assert_eq!(compare_versions("1.0.0", ""), Equal);
        assert_eq!(compare_versions("1.0.0-", "0.9.0"), Equal);
    }

    #[test]
    fn env_names_and_levels() {
        assert_eq!(env_name("slack-hub"), "SLACK_HUB");
        assert_eq!(env_name("a--b.c"), "A_B_C");
        assert_eq!(level_of("t", Level::Notify, &env_of(&[])), Level::Notify);
        assert_eq!(level_of("t", Level::Notify, &env_of(&[("T_UPDATES", "auto")])), Level::Auto);
        assert_eq!(level_of("t", Level::Auto, &env_of(&[("T_UPDATES", " OFF ")])), Level::Off);
        assert_eq!(level_of("t", Level::Auto, &env_of(&[("T_NO_UPDATE_NOTIFIER", "1")])), Level::Off);
        assert_eq!(level_of("t", Level::Auto, &env_of(&[("NO_UPDATE_NOTIFIER", "1")])), Level::Off);
        assert_eq!(level_of("t", Level::Auto, &env_of(&[("CI", "true"), ("T_UPDATES", "auto")])), Level::Off);
        assert_eq!(level_of("t", Level::Notify, &env_of(&[("CI", "false")])), Level::Notify);
        assert_eq!(level_of("t", Level::Notify, &env_of(&[("GITHUB_ACTIONS", "true")])), Level::Off);
        assert_eq!(level_of("t", Level::Notify, &env_of(&[("NODE_ENV", "test")])), Level::Off);
    }

    #[test]
    fn state_file_follows_the_platform() {
        let unix = env_of(&[("HOME", "/home/u")]);
        assert_eq!(state_file("t", &unix, false), Some(PathBuf::from("/home/u/.cache/t/update-check.txt")));
        let xdg = env_of(&[("HOME", "/home/u"), ("XDG_CACHE_HOME", "/c")]);
        assert_eq!(state_file("t", &xdg, false), Some(PathBuf::from("/c/t/update-check.txt")));
        let win = env_of(&[("LOCALAPPDATA", "L")]);
        assert_eq!(state_file("t", &win, true), Some(Path::new("L").join("t").join("update-check.txt")));
        assert_eq!(state_file("t", &env_of(&[]), false), None);
    }

    #[test]
    fn state_round_trips_and_due_follows_the_interval() {
        let dir = std::env::temp_dir().join(format!("update-check-test-{}", std::process::id()));
        let file = dir.join("t").join("update-check.txt");
        let mut state = BTreeMap::new();
        state.insert("latest".to_string(), "2.0.0".to_string());
        state.insert("deprecated".to_string(), "line one\nline two".to_string());
        write_state(&file, &state);
        let back = read_state(&file);
        assert_eq!(get(&back, "latest"), "2.0.0");
        assert_eq!(get(&back, "deprecated"), "line one line two");
        let _ = std::fs::remove_dir_all(&dir);

        let hour = Duration::from_secs(3600);
        let mut s = BTreeMap::new();
        assert!(due(&s, 1_000_000, hour));
        s.insert("checked".to_string(), "1000000".to_string());
        assert!(!due(&s, 1_000_000 + 1000, hour));
        assert!(due(&s, 1_000_000 + 3_600_000, hour));
        assert!(due(&s, 999_999, hour), "a clock that went back makes it due");
        s.insert("attempted".to_string(), "2000000".to_string());
        assert!(!due(&s, 2_000_001, hour), "attempted counts, so a failing check is not retried every run");
    }

    #[test]
    fn the_version_on_disk_is_the_package_json_s() {
        let dir = std::env::temp_dir().join(format!("update-check-disk-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("package.json"), "{\n  \"name\": \"t\",\n  \"version\" : \"2.3.4-beta.1\",\n  \"dependencies\": {}\n}\n").unwrap();
        assert_eq!(version_on_disk(&dir).as_deref(), Some("2.3.4-beta.1"));
        std::fs::write(dir.join("package.json"), "{\"name\":\"t\",\"version\":\"not a version\"}").unwrap();
        assert_eq!(version_on_disk(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notices() {
        let state = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
        };
        let cmd = "npm install -g t@latest";
        assert_eq!(notice_for("t", "1.0.0", &state(&[("latest", "2.0.0")])), None, "no command: not a global install");
        assert_eq!(
            notice_for("t", "1.0.0", &state(&[("latest", "2.0.0"), ("command", cmd)])).as_deref(),
            Some("t 2.0.0 is available (this is 1.0.0). Update: npm install -g t@latest\n(T_UPDATES=off turns these notices off.)")
        );
        assert_eq!(notice_for("t", "2.0.0", &state(&[("latest", "2.0.0"), ("command", cmd)])), None);
        assert_eq!(notice_for("t", "2.1.0-beta.1", &state(&[("latest", "2.0.0"), ("command", cmd)])), None);
        assert_eq!(
            notice_for("t", "1.0.0", &state(&[("latest", "1.0.0"), ("command", cmd), ("deprecated", "security fix in 1.0.1"), ("deprecatedVersion", "1.0.0")])).as_deref(),
            Some("t 1.0.0 is deprecated: security fix in 1.0.1\nUpdate: npm install -g t@latest\n(T_UPDATES=off turns these notices off.)")
        );
        assert_eq!(
            notice_for("t", "1.0.0", &state(&[("latest", "2.0.0"), ("installed", "2.0.0"), ("command", cmd)])).as_deref(),
            Some("t 2.0.0 is installed; it runs from the next start (this is 1.0.0).\n(T_UPDATES=off turns these notices off.)")
        );
    }
}
