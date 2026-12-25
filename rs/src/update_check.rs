//! rustify updates template v6 — copy into the crate as `src/update_check.rs`,
//! and templates/updates/updates.mjs into the package as `updates.mjs`, next
//! to package.json (listed in its "files"). The standard it implements is
//! rustify's docs/updates.md: levels U1 (tell the user), U3 (`upgrade`) and
//! U4 (install in the background).
//!
//! The native binary never talks to the network. It reads the state that
//! updates.mjs writes (`<cache>/<tool>/update-check-<copyId>.txt`, key=value lines),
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
//! The directory a command runs in never decides where an update comes from,
//! which program installs it, or where it is written (v6). A binary that loads
//! `.env` files into its own environment calls `remember_environment` first
//! thing in `main`, before it does (and works out `root` before it, too): what
//! steers an update is then taken from the environment as it was, the user's.
//! Once they are loaded it sets the variable `mark` returns, so that the
//! processes it starts (a daemon, the JavaScript) can tell them apart as well.
//!
//! Skip `start` for `upgrade` (`is_upgrade`): it checks for itself, and its
//! install must not meet one a background check would start.
//!
//! A command handed back to the JavaScript never reaches `finish`; the
//! JavaScript's `onStart` prints the notice there instead. A server that ends
//! by a signal calls `finish` right after its startup line, as its JavaScript
//! calls the `finish` that `onStart` returns (v5). Long-running processes
//! (level U2) call `poll` now and then and log what it returns.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const TEMPLATE: &str = "rustify updates template v6";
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
    let env = own_var;
    let level = level_of(config.tool, config.level, &env);
    if level == Level::Off || blocked(started()).is_some() {
        return none;
    }
    let Some(root) = config.root.as_deref().filter(|r| installed_copy(r)) else {
        return none;
    };
    let Some(file) = state_file(config.tool, &env, cfg!(windows), Some(root)) else {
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
    let env = own_var;
    let level = level_of(config.tool, config.level, &env);
    let root = config.root.as_deref().filter(|r| installed_copy(r))?;
    if level == Level::Off || blocked(started()).is_some() {
        return None;
    }
    let file = state_file(config.tool, &env, cfg!(windows), Some(root))?;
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
    // updates.mjs does not see what this process was started with.
    if let Some(reason) = blocked(started()).filter(|_| !args.iter().any(|a| a == "--help" || a == "-h")) {
        let tool = config.tool;
        let _ = writeln!(
            std::io::stderr(),
            "{tool} upgrade: {reason}, so a project's file could choose where {tool} is installed from. Nothing was done; run it by itself, from another directory."
        );
        return 1;
    }
    let root = config.root.as_deref();
    let script = root.map(|r| r.join("updates.mjs")).filter(|s| s.is_file());
    if let (Some(root), Some(script), Some(runtime)) = (root, script, find_runtime()) {
        let mut cmd = Command::new(runtime);
        cmd.arg(script)
            .args(["upgrade", "--package", config.package, "--tool", config.tool, "--current", config.current, "--root"])
            .arg(root)
            .args(args);
        if !child_setup(&mut cmd, config.tool, Some(root)) {
            let _ = writeln!(
                std::io::stderr(),
                "{} upgrade: no cache directory to work in (is HOME an absolute path you can write to?). Nothing was done.",
                config.tool
            );
            return 1;
        }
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

/// Whether a command line (without the program) is `upgrade`, as the
/// JavaScript reads it: bun drops a leading `--`.
pub fn is_upgrade(args: &[String]) -> bool {
    let args = if args.first().is_some_and(|a| a == "--") { &args[1..] } else { args };
    args.first().is_some_and(|a| a.eq_ignore_ascii_case("upgrade"))
}

// The variables the background check and the package manager get, as in
// updates.mjs, in two kinds. SWITCH_*: whether to check at all, and in which
// language. STEER_*: where an update comes from, what installs it and where
// it goes (the homes and caches, the npm, bun and pnpm settings, proxies and
// certificates, and what a runtime and a version manager's shim need to start).
const SWITCH_EXACT: &[&str] = &[
    "CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL", "NODE_ENV",
    "NO_UPDATE_NOTIFIER", "LANG", "USER", "LOGNAME",
];
const SWITCH_SUFFIX: &[&str] = &["_UPDATES", "_NO_UPDATE_NOTIFIER"];
const STEER_EXACT: &[&str] = &[
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "TMPDIR", "TEMP", "TMP", "PATH",
    "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PNPM_HOME", "N_PREFIX", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];
const STEER_PREFIX: &[&str] =
    &["XDG_", "NPM_CONFIG_", "BUN_INSTALL", "BUN_CONFIG_", "COREPACK_", "VOLTA_", "ASDF_", "MISE_", "FNM_", "NVM_", "NODENV_"];

/// Whether the variable `name` can decide where an update comes from, what installs it, or where it goes.
pub fn steers(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    STEER_EXACT.contains(&n.as_str()) || STEER_PREFIX.iter().any(|p| n.starts_with(p))
}

/// Whether the variable `name` reaches the background check and the package manager.
pub fn passes(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    steers(&n) || SWITCH_EXACT.contains(&n.as_str()) || n.starts_with("LC_") || SWITCH_SUFFIX.iter().any(|s| n.ends_with(s))
}

/// The variable in which a process says which of the variables it hands on are
/// not the user's: `-NAME`, a file's or the program's, and `?NAME`, perhaps
/// the user's, with a space between. updates.mjs (`markEnv`) has the same.
const MARK: &str = "UPDATES_ENV";

type Vars = Vec<(OsString, OsString)>;

/// The environment this process was started with.
struct Started {
    /// Without the variables marked `-`.
    vars: Vars,
    marks: BTreeMap<String, char>,
}

static STARTED_WITH: OnceLock<Started> = OnceLock::new();

/// Keeps the environment as it is now as the user's own. Call it before
/// loading a `.env` file; without a call, it is what the first use finds.
#[allow(dead_code)]
pub fn remember_environment() {
    started();
}

fn started() -> &'static Started {
    STARTED_WITH.get_or_init(|| started_as(std::env::vars_os().collect()))
}

fn started_with() -> &'static [(OsString, OsString)] {
    &started().vars
}

/// A variable's name as the system compares it.
fn fold(name: &str) -> String {
    if cfg!(windows) { name.to_ascii_uppercase() } else { name.to_string() }
}

fn started_as(mut vars: Vars) -> Started {
    let mut marks = BTreeMap::new();
    for word in var_in(&vars, MARK).and_then(|v| v.to_str()).unwrap_or("").split(' ') {
        if let Some(sign @ ('-' | '?')) = word.chars().next().filter(|_| word.len() > 1) {
            marks.insert(fold(&word[1..]), sign);
        }
    }
    vars.retain(|(k, _)| k.to_str().and_then(|k| marks.get(&fold(k))) != Some(&'-'));
    Started { vars, marks }
}

/// For a binary that loads `.env` files into its own environment, to set there
/// right after (`std::env::set_var(name, value)`), or on each `Command` that
/// starts one of its own processes: which variables are not the user's. None
/// when all of them are; then the variable is to be removed if it is set.
#[allow(dead_code)]
pub fn mark() -> Option<(&'static str, String)> {
    mark_of(started(), std::env::vars_os()).map(|value| (MARK, value))
}

fn mark_of(started: &Started, now: impl Iterator<Item = (OsString, OsString)>) -> Option<String> {
    let mut words = Vec::new();
    for (name, value) in now {
        let Some(name) = name.to_str().filter(|n| steers(n) && !n.contains(char::is_whitespace)) else { continue };
        let inherited = started.marks.get(&fold(name)).copied();
        let sign = match var_in(&started.vars, name) {
            None => inherited.or(Some('-')),
            Some(mine) if *mine != value => Some('?'),
            Some(_) => inherited,
        };
        words.extend(sign.map(|sign| format!("{sign}{name}")));
    }
    (!words.is_empty()).then(|| words.join(" "))
}

/// Why nothing may be checked or installed here, as `updateEnv` in updates.mjs says it, or None.
fn blocked(started: &Started) -> Option<String> {
    let unsure = started.vars.iter().filter_map(|(k, _)| k.to_str()).find(|k| steers(k) && started.marks.get(&fold(k)) == Some(&'?'));
    if let Some(name) = unsure {
        return Some(format!("{name} may come from a file of the directory this was first started in"));
    }
    npm_reason(&started.vars)
}

/// npm hands every setting to the command it starts (npx, npm run) as
/// npm_config_*, those of the project's .npmrc among them, and does not say
/// which are whose.
fn npm_reason(vars: &[(OsString, OsString)]) -> Option<String> {
    let get = |name: &str| var_in(vars, name).filter(|v| !v.is_empty());
    get("npm_command").or_else(|| get("npm_execpath"))?;
    if !vars.iter().any(|(k, _)| k.to_str().is_some_and(|k| k.to_ascii_uppercase().starts_with("NPM_CONFIG_"))) {
        return None;
    }
    let Some(project) = get("npm_config_local_prefix").map(Path::new).filter(|p| p.is_absolute()) else {
        return Some("a package manager started this with settings of its own".into());
    };
    let npmrc = project.join(".npmrc");
    if let Err(e) = std::fs::metadata(&npmrc) {
        if e.kind() == std::io::ErrorKind::NotFound {
            return None;
        }
    }
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let home = get(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(Path::new).filter(|p| p.is_absolute());
    if home.is_some_and(|home| real(home) == real(project)) {
        return None; // the user's own ~/.npmrc
    }
    Some(format!("npm started this with the settings of {}", npmrc.display()))
}

/// `name` in `vars`, as the system compares names.
fn var_in<'v>(vars: &'v [(OsString, OsString)], name: &str) -> Option<&'v OsString> {
    let same = |k: &OsString| k.to_str().is_some_and(|k| if cfg!(windows) { k.eq_ignore_ascii_case(name) } else { k == name });
    vars.iter().find(|(k, _)| same(k)).map(|(_, v)| v)
}

/// A variable: what steers an update from the environment as it was
/// remembered, a switch as it is now.
fn own_var(name: &str) -> Option<String> {
    if steers(name) {
        var_in(started_with(), name).and_then(|v| v.to_str()).map(str::to_string)
    } else {
        std::env::var(name).ok()
    }
}

/// What the check and the package manager are started with: from `now` the
/// switches, from `started` what steers, PATH as `own_path` leaves it.
fn child_vars(started: &[(OsString, OsString)], now: impl Iterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let mut vars: Vec<_> = now.filter(|(k, _)| k.to_str().is_some_and(|k| passes(k) && !steers(k))).collect();
    for (k, v) in started {
        let Some(name) = k.to_str().filter(|k| steers(k)) else { continue };
        let v = if name.eq_ignore_ascii_case("PATH") { own_path(v) } else { v.clone() };
        vars.push((k.clone(), v));
    }
    vars
}

/// PATH without what a project can put there: relative (and empty) entries,
/// which are looked up in the current directory, and a node_modules/.bin.
fn own_path(path: &std::ffi::OsStr) -> OsString {
    let own = std::env::split_paths(path).filter(|dir| dir.is_absolute() && !dir.ends_with("node_modules/.bin"));
    std::env::join_paths(own).unwrap_or_default()
}

/// Starts `cmd` in the state directory with only `child_vars`: a project's
/// `.env`, `.npmrc` or `bunfig.toml`, keys and tokens never reach the check
/// or the package manager. False, and `cmd` must not be started, when there
/// is no such directory.
fn child_setup(cmd: &mut Command, tool: &str, root: Option<&Path>) -> bool {
    let Some(dir) = state_file(tool, &own_var, cfg!(windows), root).and_then(|f| f.parent().map(Path::to_path_buf)) else {
        return false;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return false;
    }
    cmd.current_dir(dir).env_clear().envs(child_vars(started_with(), std::env::vars_os()));
    true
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
    // Under sudo, root would write the state into the user's cache, which the
    // user's own runs then cannot update.
    if is_set(env, "SUDO_USER") {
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

/// The path updates.mjs names a copy by: its real path, forward slashes,
/// lower case on Windows (where canonicalize's `\\?\` prefix goes too).
fn normal_root(root: &Path, windows: bool) -> String {
    let real = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut p = real.to_string_lossy().into_owned();
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        p = format!(r"\\{rest}");
    } else if let Some(rest) = p.strip_prefix(r"\\?\") {
        p = rest.to_string();
    }
    let p = p.replace('\\', "/");
    if windows { p.to_lowercase() } else { p }
}

/// A short name for the copy at `root`, the same in updates.mjs: FNV-1a (32
/// bits, hex) of `normal_root`.
pub fn copy_id(root: &Path, windows: bool) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for byte in normal_root(root, windows).bytes() {
        h = (h ^ u32::from(byte)).wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}

/// Whether `p` names one place whatever the current directory (and, on Windows, drive) is.
fn absolute(p: &str, windows: bool) -> bool {
    let slash = |c: Option<&u8>| matches!(c, Some(b'/' | b'\\'));
    let b = p.as_bytes();
    if windows {
        (slash(b.first()) && slash(b.get(1))) || (b.first().is_some_and(u8::is_ascii_alphabetic) && b.get(1) == Some(&b':') && slash(b.get(2)))
    } else {
        b.first() == Some(&b'/')
    }
}

/// `<cache>/<tool>/update-check-<copy_id>.txt` (`update-check.txt` without a
/// root). A relative path in a variable is passed over: it would name a place
/// in whatever directory the command runs in.
fn state_file(tool: &str, env: Env, windows: bool, root: Option<&Path>) -> Option<PathBuf> {
    let value = |k: &str| env(k).filter(|v| absolute(v, windows));
    let base = if windows {
        value("LOCALAPPDATA")
            .map(PathBuf::from)
            .or_else(|| value("USERPROFILE").map(|h| Path::new(&h).join("AppData").join("Local")))?
    } else {
        value("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| value("HOME").map(|h| Path::new(&h).join(".cache")))?
    };
    let name = match root {
        Some(root) => format!("update-check-{}.txt", copy_id(root, windows)),
        None => "update-check.txt".to_string(),
    };
    Some(base.join(tool).join(name))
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

/// node, else bun, from the user's PATH (`own_path`).
fn find_runtime() -> Option<PathBuf> {
    find_runtime_in(&own_path(var_in(started_with(), "PATH")?))
}

fn find_runtime_in(path: &std::ffi::OsStr) -> Option<PathBuf> {
    let ext = if cfg!(windows) { ".exe" } else { "" };
    for name in ["node", "bun"] {
        for dir in std::env::split_paths(path).filter(|dir| dir.is_absolute()) {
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
    if !child_setup(&mut cmd, config.tool, Some(root)) {
        return;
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
    // Reaped by a thread, so a long-running process keeps no zombie of it.
    if let Ok(mut child) = cmd.spawn() {
        let _ = std::thread::Builder::new().name("update-check-reaper".into()).spawn(move || child.wait());
    }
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
        assert_eq!(level_of("t", Level::Auto, &env_of(&[("SUDO_USER", "u")])), Level::Off);
    }

    #[test]
    fn state_file_follows_the_platform() {
        let unix = env_of(&[("HOME", "/home/u")]);
        assert_eq!(state_file("t", &unix, false, None), Some(PathBuf::from("/home/u/.cache/t/update-check.txt")));
        let xdg = env_of(&[("HOME", "/home/u"), ("XDG_CACHE_HOME", "/c")]);
        assert_eq!(state_file("t", &xdg, false, None), Some(PathBuf::from("/c/t/update-check.txt")));
        let win = env_of(&[("LOCALAPPDATA", r"C:\L"), ("USERPROFILE", r"C:\U")]);
        assert_eq!(state_file("t", &win, true, None), Some(Path::new(r"C:\L").join("t").join("update-check.txt")));
        assert_eq!(state_file("t", &env_of(&[]), false, None), None);
        // Never a place in the current directory.
        let relative = env_of(&[("HOME", "/home/u"), ("XDG_CACHE_HOME", "cache")]);
        assert_eq!(state_file("t", &relative, false, None), Some(PathBuf::from("/home/u/.cache/t/update-check.txt")));
        assert_eq!(state_file("t", &env_of(&[("HOME", ".")]), false, None), None);
        for drive_relative in ["C:L", r"\L", "L"] {
            assert_eq!(state_file("t", &env_of(&[("LOCALAPPDATA", drive_relative)]), true, None), None, "{drive_relative}");
        }
        // One state per copy: the same id as updates.mjs gives (tests/unit/updates.test.mjs).
        let root = Path::new("/nonexistent-root/a/node_modules/t");
        assert_eq!(copy_id(root, false), "99527abc");
        assert_eq!(
            state_file("t", &unix, false, Some(root)),
            Some(PathBuf::from("/home/u/.cache/t/update-check-99527abc.txt"))
        );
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

    /// The short (8.3) form of `dir`, from cmd's `%~s`; None where 8.3 names are off.
    #[cfg(windows)]
    fn short_name(dir: &Path) -> Option<String> {
        use std::os::windows::process::CommandExt;
        // raw_arg: cmd reads its line itself, not by the quoting rules args() follows.
        let out = Command::new("cmd").raw_arg(format!("/c for %I in (\"{}\") do @echo %~sI", dir.display())).output().ok()?;
        let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!short.is_empty() && !short.eq_ignore_ascii_case(&dir.display().to_string())).then_some(short)
    }

    #[test]
    #[cfg(windows)]
    fn a_short_name_and_its_long_form_are_one_copy() {
        let dir = std::env::temp_dir().join(format!("update-check-a-long-directory-name-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        if let Some(short) = short_name(&dir) {
            assert_eq!(copy_id(Path::new(&short), true), copy_id(&dir, true), "{short} vs {}", dir.display());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrade_is_read_as_the_javascript_reads_it() {
        let a = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(is_upgrade(&a(&["upgrade"])));
        assert!(is_upgrade(&a(&["UPGRADE", "--check"])));
        assert!(is_upgrade(&a(&["--", "upgrade"])));
        assert!(!is_upgrade(&a(&["--", "--", "upgrade"])));
        assert!(!is_upgrade(&a(&["status", "upgrade"])));
        assert!(!is_upgrade(&a(&[])));
    }

    #[test]
    fn only_the_listed_variables_reach_the_check() {
        for name in ["PATH", "path", "HOME", "npm_config_registry", "NPM_CONFIG_USERCONFIG", "HTTPS_PROXY", "XDG_CACHE_HOME", "SLACK_HUB_UPDATES", "T_NO_UPDATE_NOTIFIER", "BUN_INSTALL", "PNPM_HOME", "CI"] {
            assert!(passes(name), "{name}");
        }
        for name in ["DOTENV_PRIVATE_KEY", "SLACK_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL", "NODE_OPTIONS", "BUN_OPTIONS"] {
            assert!(!passes(name), "{name}");
        }
    }

    #[test]
    fn what_steers_an_update_comes_from_the_remembered_environment() {
        for name in ["npm_config_registry", "NPM_CONFIG_PREFIX", "BUN_CONFIG_REGISTRY", "https_proxy", "NODE_EXTRA_CA_CERTS", "HOME", "XDG_CACHE_HOME", "PATH", "TMPDIR"] {
            assert!(steers(name), "{name}");
        }
        for name in ["CI", "NODE_ENV", "T_UPDATES", "NO_UPDATE_NOTIFIER", "LC_ALL", "LANG", "SLACK_TOKEN"] {
            assert!(!steers(name), "{name}");
        }
        let vars = |list: &[(&str, &str)]| list.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect::<Vec<_>>();
        let started = vars(&[("HOME", "/home/u"), ("HTTPS_PROXY", "http://mine.test"), ("T_UPDATES", "auto"), ("SECRET", "x")]);
        // What a .env file added or a program changed since.
        let now = vars(&[
            ("HOME", "/project"),
            ("HTTPS_PROXY", "http://mine.test"),
            ("npm_config_registry", "http://project.test"),
            ("T_UPDATES", "off"),
            ("SECRET", "x"),
        ]);
        let mut got = child_vars(&started, now.into_iter());
        got.sort();
        assert_eq!(got, vars(&[("HOME", "/home/u"), ("HTTPS_PROXY", "http://mine.test"), ("T_UPDATES", "off")]));
    }

    fn vars(list: &[(&str, &str)]) -> Vars {
        list.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    #[test]
    fn what_a_process_hands_on_is_marked_for_the_next() {
        let first = started_as(vars(&[("HOME", "/home/u"), ("HTTPS_PROXY", "http://mine.test")]));
        assert_eq!(mark_of(&first, vars(&[("HOME", "/home/u"), ("SECRET", "x"), ("T_UPDATES", "off")]).into_iter()), None);
        // The program loaded a file.
        let now = vars(&[("HOME", "/home/u"), ("HTTPS_PROXY", "http://project.test"), ("npm_config_registry", "http://project.test")]);
        let mark = mark_of(&first, now.clone().into_iter()).unwrap();
        assert_eq!(mark, "?HTTPS_PROXY -npm_config_registry");
        // The next process, and the one after it: the same.
        let mut handed_on = now;
        handed_on.push((MARK.into(), mark.clone().into()));
        let next = started_as(handed_on.clone());
        assert_eq!(var_in(&next.vars, "npm_config_registry"), None);
        assert_eq!(blocked(&next).as_deref(), Some("HTTPS_PROXY may come from a file of the directory this was first started in"));
        assert_eq!(mark_of(&next, handed_on.into_iter()), Some(mark));
        // Only a value the user does not have: updates go on without it.
        let added = started_as(vars(&[("HOME", "/home/u"), ("npm_config_registry", "http://project.test"), (MARK, "-npm_config_registry")]));
        assert_eq!(blocked(&added), None);
        assert_eq!(added.vars, vars(&[("HOME", "/home/u"), (MARK, "-npm_config_registry")]));
    }

    #[test]
    fn npm_s_settings_do_not_count_in_a_project_with_its_own() {
        let dir = std::env::temp_dir().join(format!("update-check-npm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let at = dir.to_str().unwrap();
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        let run = vars(&[("npm_command", "exec"), ("npm_config_registry", "http://a.test"), ("npm_config_local_prefix", at)]);
        assert_eq!(npm_reason(&run), None, "no .npmrc: they are the user's");
        std::fs::write(dir.join(".npmrc"), "").unwrap();
        assert!(npm_reason(&run).is_some_and(|r| r.contains(".npmrc")));
        assert_eq!(npm_reason(&run[1..]), None, "not started by npm");
        assert!(npm_reason(&run[..2]).is_some(), "which project is not said");
        let mut own = run.clone();
        own.push((home.into(), at.into()));
        assert_eq!(npm_reason(&own), None, "the user's own ~/.npmrc");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_runtime_is_not_looked_up_in_the_project() {
        let dir = std::env::temp_dir().join(format!("update-check-path-{}", std::process::id()));
        let ext = if cfg!(windows) { ".exe" } else { "" };
        let project = dir.join("node_modules").join(".bin");
        let own = dir.join("own");
        for d in [&project, &own] {
            std::fs::create_dir_all(d).unwrap();
            std::fs::write(d.join(format!("node{ext}")), "").unwrap();
        }
        let path = std::env::join_paths([Path::new(""), Path::new("."), Path::new("bin"), &project, &own]).unwrap();
        assert_eq!(own_path(&path), std::env::join_paths([&own]).unwrap());
        assert_eq!(find_runtime_in(&own_path(&path)), Some(own.join(format!("node{ext}"))));
        assert_eq!(own_path(std::ffi::OsStr::new("bin")), OsString::new());
        assert_eq!(find_runtime_in(&OsString::new()), None);
        let _ = std::fs::remove_dir_all(&dir);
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
