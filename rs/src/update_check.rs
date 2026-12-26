//! rustify updates template v9 — copy into the crate as `src/update_check.rs`,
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
//! `.env` files into its own environment, or changes its directory, calls
//! `remember_environment` first thing in `main`, before it does (and works out
//! `root` before it, too): what steers an update is then taken from the
//! environment as it was.
//! Once they are loaded it sets the variable `mark` returns, so that the
//! processes it starts (a daemon, the JavaScript) can tell them apart as well.
//!
//! An install also gets the variables that the user's own npm configuration
//! names as `${NAME}`, with the values this process was started with (v7).
//! A setting that can start an install or steer it, `<TOOL>_UPDATES=auto` among
//! them, does not count when a `.env` file of the directory this starts in
//! assigns its name (v8): a bun that started this one hands a file's values on
//! like the user's. Such a file may turn updates down or off.
//! A variable that the npm configuration names only to sign in with is left out
//! then, and updates go on (v9); an install that fails says so.
//!
//! Skip `start` for `upgrade` (`is_upgrade`): it checks for itself, and its
//! install must not meet one a background check would start.
//!
//! A command handed back to the JavaScript never reaches `finish`; the
//! JavaScript's `onStart` prints the notice there instead. A server that ends
//! by a signal calls `finish` right after its startup line, as its JavaScript
//! calls the `finish` that `onStart` returns (v5). Long-running processes
//! (level U2) call `poll` now and then and log what it returns.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const TEMPLATE: &str = "rustify updates template v9";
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
    level: Level,
    /// What `set_aside` says.
    aside: Option<String>,
}

type Env<'e> = &'e dyn Fn(&str) -> Option<String>;

/// Call first thing: starts a background check when one is due, and keeps
/// the notice (if any) for `finish`. Does nothing for a checkout or a
/// project's copy, in CI, or when updates are turned off.
pub fn start(config: &Config) -> Updates {
    let env = own_var;
    let level = level_of(config.tool, config.level, &env);
    let aside = set_aside(started(), config.tool, &env, |name| std::env::var_os(name));
    let none = Updates { pending: None, level, aside: None };
    if (level == Level::Off && aside.is_none()) || blocked(started()).is_some() {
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
    if level != Level::Off && due(&state, now, config.interval) {
        state.insert("attempted".into(), now.to_string());
        write_state(&file, &state);
        spawn_check(config, root, level == Level::Auto);
    }
    if !std::io::stderr().is_terminal() {
        return none;
    }
    Updates { pending: Some((file, config.tool.to_string(), config.current.to_string())), level, aside }
}

impl Updates {
    /// Prints the notice, once per check. It is worked out now, from the
    /// state as it is at the end of the command, so one made stale during the
    /// run is not shown.
    pub fn finish(self) {
        let Some((file, tool, current)) = self.pending else { return };
        if let Some(text) = tell_once(&file, self.aside) {
            let _ = writeln!(std::io::stderr(), "{text}");
        }
        if self.level == Level::Off {
            return;
        }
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
/// package on disk is newer, the notice says it runs from the next start. When
/// the user's `auto` does not count (`set_aside`), one call says that instead.
pub fn poll(config: &Config) -> Option<String> {
    let env = own_var;
    let level = level_of(config.tool, config.level, &env);
    let root = config.root.as_deref().filter(|r| installed_copy(r))?;
    let aside = set_aside(started(), config.tool, &env, |name| std::env::var_os(name));
    if (level == Level::Off && aside.is_none()) || blocked(started()).is_some() {
        return None;
    }
    let file = state_file(config.tool, &env, cfg!(windows), Some(root))?;
    let mut state = read_state(&file);
    let now = now_ms();
    if level != Level::Off && due(&state, now, config.interval) {
        state.insert("attempted".into(), now.to_string());
        write_state(&file, &state);
        spawn_check(config, root, level == Level::Auto);
    }
    let told = tell_once(&file, aside);
    if told.is_some() || level == Level::Off {
        return told;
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
            "{tool} upgrade: {reason}, so a project's file could choose where {tool} is installed from. Nothing was done. Run it by itself (not through npx, bunx or a package script) from another directory, such as your home directory."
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
            .args(left_out_args(started()))
            .args(args);
        if !child_setup(&mut cmd, config.tool, Some(root), true) {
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
    "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE", "SSL_CERT_DIR", "NIX_SSL_CERT_FILE",
];
const STEER_PREFIX: &[&str] =
    &["XDG_", "NPM_CONFIG_", "BUN_INSTALL", "BUN_CONFIG_", "COREPACK_", "VOLTA_", "ASDF_", "MISE_", "FNM_", "NVM_", "NODENV_"];

/// Whether the variable `name` can decide where an update comes from, what installs it, or where it goes.
pub fn steers(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    STEER_EXACT.contains(&n.as_str()) || STEER_PREFIX.iter().any(|p| n.starts_with(p))
}

/// Whether the variable `name` reaches the background check and the package manager, whatever the user's npm configuration names.
pub fn passes(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    steers(&n) || SWITCH_EXACT.contains(&n.as_str()) || n.starts_with("LC_") || SWITCH_SUFFIX.iter().any(|s| n.ends_with(s))
}

/// The variable in which a process says which of the variables it hands on are
/// not the user's: `-NAME`, a file's or the program's, and `?NAME`, perhaps
/// the user's, with a space between. For a `<TOOL>_UPDATES` that was replaced,
/// `0NAME` and `1NAME` say that the user's is `off` or `notify`. updates.mjs
/// (`markEnv`) has the same.
const MARK: &str = "UPDATES_ENV";

type Vars = Vec<(OsString, OsString)>;

/// The environment this process was started with.
struct Started {
    /// Without the variables marked `-`.
    vars: Vars,
    marks: BTreeMap<String, char>,
    /// What the user's npm configuration names, and whether it steers an install there (`npm_names`).
    names: BTreeMap<String, bool>,
    beside: Beside,
}

/// What the `.env` files of a directory assign. `dotenvNames` in updates.mjs.
#[derive(Default)]
struct Beside {
    /// Each name, as `fold` gives it, with its file.
    names: BTreeMap<String, String>,
    /// Why a file could not be read.
    unread: Option<String>,
}

impl Beside {
    fn of(dir: &Path) -> Beside {
        let mut beside = Beside::default();
        for mode in ["", ".development", ".production", ".test"] {
            for file in [format!(".env{mode}"), format!(".env{mode}.local")] {
                let at = dir.join(&file);
                if at.is_dir() {
                    continue; // a Python environment
                }
                match bytes_of(&at) {
                    Ok(text) => {
                        for name in assigned(&text) {
                            beside.names.entry(fold(&name)).or_insert_with(|| file.clone());
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => beside.unread = beside.unread.or_else(|| Some(format!("./{file} cannot be read"))),
                }
            }
        }
        beside
    }

    /// Why the variable `name` may be one of those files', or None. A file
    /// that names MARK could hide what the others set.
    fn reason(&self, name: &str) -> Option<String> {
        let named = |name: &str| self.names.get(&fold(name)).map(|file| format!("./{file} sets {name}"));
        self.unread.clone().or_else(|| named(name)).or_else(|| named(MARK))
    }
}

/// The names a `.env` file assigns, as bun's parser reads them: a name begins
/// a line, after `export` or not, and a `#` ends one. Lines within a quoted
/// value are taken as lines too, so there can be more names than bun sets.
fn assigned(text: &[u8]) -> Vec<String> {
    let newline = |b: u8| b == b'\n' || b == b'\r';
    let blank = |b: u8| matches!(b, b'\t' | 0x0b | 0x0c | b' ' | 0xa0);
    let mut comment = false;
    let text: Vec<u8> = text
        .iter()
        .copied()
        .filter(|&b| {
            comment = !newline(b) && (comment || b == b'#');
            !comment
        })
        .collect();
    let skip = |at: usize, over: &dyn Fn(u8) -> bool| at + text[at..].iter().take_while(|&&b| over(b)).count();
    let space = |b: u8| blank(b) || newline(b);
    let name_at = |at: usize| {
        let end = skip(at, &|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
        let assigns = end > at && matches!(text.get(skip(end, &space)), Some(b'=' | b':'));
        assigns.then(|| String::from_utf8_lossy(&text[at..end]).into_owned())
    };
    let mut names = Vec::new();
    for line in (0..text.len()).filter(|&i| i == 0 || newline(text[i - 1])) {
        // Also past the byte order mark.
        let at = skip(line, &|b| blank(b) || matches!(b, 0xef | 0xbb | 0xbf));
        names.extend(name_at(at));
        if text[at..].starts_with(b"export") {
            names.extend(Some(skip(at + 6, &space)).filter(|&next| next > at + 6).and_then(name_at));
        }
    }
    names
}

impl Started {
    /// Whether only the user's own value of the variable `name` may count.
    fn owns(&self, name: &str) -> bool {
        steers(name) || self.names.contains_key(&fold(name))
    }

    /// Whether the variable `name` steers an install, by its name or by where the npm configuration has it.
    fn steered_by(&self, name: &str) -> bool {
        steers(name) || self.names.get(&fold(name)) == Some(&true)
    }

    /// Why the variable `name` may be a file's, or None.
    fn doubt(&self, name: &str) -> Option<String> {
        match self.marks.get(&fold(name)) {
            Some('?' | '-') => Some(format!("{name} may come from a file of the directory this was first started in")),
            _ => self.beside.reason(name),
        }
    }
}

/// Whether this is `<TOOL>_UPDATES=auto`, which has updates installed unasked.
fn is_auto(name: &str, value: &std::ffi::OsStr) -> bool {
    fold(name).ends_with("_UPDATES") && level_in(value) == Some(Level::Auto)
}

/// The level that the value of a `<TOOL>_UPDATES` variable says.
fn level_in(value: &std::ffi::OsStr) -> Option<Level> {
    match value.to_str()?.trim().to_ascii_lowercase().as_str() {
        "off" => Some(Level::Off),
        "notify" => Some(Level::Notify),
        "auto" => Some(Level::Auto),
        _ => None,
    }
}

/// The value of a switch that counts, as it is `now`. Of a `<TOOL>_UPDATES`:
/// the user's `off` or `notify` unless it is lower now, an `auto` only when it
/// is surely the user's, and anything else as it is. `userLevel` in updates.mjs.
fn switch_of(started: &Started, name: &str, now: OsString) -> Option<OsString> {
    if !fold(name).ends_with("_UPDATES") {
        return Some(now);
    }
    let mine = var_in(&started.vars, name);
    if let Some(mine) = mine.filter(|v| matches!(level_in(v), Some(Level::Off | Level::Notify))) {
        return Some(if level_in(&now) == Some(Level::Off) { now } else { mine.clone() });
    }
    if !is_auto(name, &now) {
        return Some(now);
    }
    mine.filter(|v| is_auto(name, v) && started.marks.get(&fold(name)) != Some(&'?') && started.beside.reason(name).is_none()).cloned()
}

/// What to tell the user when an `auto` does not count because of a `.env` file, or None.
fn set_aside(started: &Started, tool: &str, env: Env, now: impl Fn(&str) -> Option<OsString>) -> Option<String> {
    let name = format!("{}_UPDATES", env_name(tool));
    let auto = now(&name).filter(|v| !turned_off(tool, env) && is_auto(&name, v))?;
    let reason = started.beside.reason(&name).filter(|_| switch_of(started, &name, auto).is_none())?;
    Some(format!("{tool}: {name}=auto does not count here, because {reason}. Set it in your shell or the service's definition, and not in a .env file."))
}

/// `text`, if there is one, unless this copy has said it before, or cannot remember that it did.
fn tell_once(file: &Path, text: Option<String>) -> Option<String> {
    let text = text?;
    let mut state = read_state(file);
    if !get(&state, "toldAuto").is_empty() {
        return None;
    }
    state.insert("toldAuto".into(), "1".into());
    write_state(file, &state).then_some(text)
}

static STARTED_WITH: OnceLock<Started> = OnceLock::new();

/// Keeps the environment as it is now as the user's own, but for what the
/// `.env` files of the current directory assign. Call it before loading a
/// `.env` file or changing the directory; without a call, it is what the first
/// use finds.
#[allow(dead_code)]
pub fn remember_environment() {
    started();
}

fn started() -> &'static Started {
    STARTED_WITH.get_or_init(|| started_as(std::env::vars_os().collect(), std::env::current_dir().ok().as_deref()))
}

fn started_with() -> &'static [(OsString, OsString)] {
    &started().vars
}

/// Never taken from `${NAME}` in the user's npm configuration, as in
/// updates.mjs: a package manager or a shell sets them from the project or
/// the directory it runs in, or they are options that run code.
const NPM_NAMES_NEVER: &[&str] = &["NODE_OPTIONS", "BUN_OPTIONS", "NODE", "EDITOR", "INIT_CWD", "PWD", "OLDPWD"];

/// Nor what package managers set for a script. In lower case, except on
/// Windows, where case makes no difference: NPM_TOKEN is the user's.
fn npm_sets(name: &str) -> bool {
    let lower = if cfg!(windows) { name.to_ascii_lowercase() } else { name.to_string() };
    ["npm_package_", "npm_config_", "npm_lifecycle_"].iter().any(|p| lower.starts_with(p))
        || ["npm_command", "npm_execpath", "npm_node_execpath"].contains(&lower.as_str())
}

/// An npm setting's name, by which npm's spellings of its variable are one
/// (`npm_config_save-exact` is SAVE_EXACT); None for any other variable.
fn setting(name: &str) -> Option<String> {
    let n = name.to_ascii_uppercase();
    n.strip_prefix("NPM_CONFIG_").filter(|rest| !rest.is_empty()).map(|rest| rest.replace('-', "_"))
}

fn settings_in(vars: &[(OsString, OsString)]) -> BTreeMap<String, &OsString> {
    vars.iter().filter_map(|(k, v)| Some((setting(k.to_str()?)?, v))).collect()
}

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split(['\r', '\n'])
}

/// What a regular file holds.
fn bytes_of(file: &Path) -> std::io::Result<Vec<u8>> {
    if !std::fs::metadata(file)?.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    std::fs::read(file)
}

/// The same as text, whatever its bytes.
fn text_of(file: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8_lossy(&bytes_of(file)?).into_owned())
}

/// The variables (as `fold` gives them) that the npm configuration files of
/// the user with the variables `vars` name as `${NAME}`: ~/.npmrc, or the
/// file their npm_config_userconfig says, and the one npm_config_globalconfig
/// says. A project's .npmrc is never read for this. Each with whether it steers
/// an install there: all but one that is only named to sign in with does.
/// `npmNames` in updates.mjs.
fn npm_names(vars: &[(OsString, OsString)]) -> BTreeMap<String, bool> {
    let mut names = BTreeMap::new();
    let settings = settings_in(vars);
    let file = |name: &str| settings.get(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    let home = var_in(vars, if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).filter(|p| p.is_absolute());
    let user = file("USERCONFIG").unwrap_or_else(|| Path::new("~").join(".npmrc"));
    for file in [Some(user), file("GLOBALCONFIG")].into_iter().flatten() {
        let file = match (file.strip_prefix("~"), &home) {
            (Ok(rest), Some(home)) => home.join(rest),
            _ => file,
        };
        let Some(text) = Some(file).filter(|f| f.is_absolute()).and_then(|f| text_of(&f).ok()) else { continue };
        for line in lines(&text).filter(|l| !l.trim_start().starts_with([';', '#'])) {
            names_in(line, &mut names);
        }
    }
    names
}

/// Every `${NAME}` of a line, as npm reads them (an odd number of backslashes
/// before it: plain text), with npm's `${NAME?}` and pnpm's `${NAME-default}`.
fn names_in(line: &str, names: &mut BTreeMap<String, bool>) {
    let key = line.split('=').next().unwrap_or("").trim();
    let signs_in = key.starts_with("//") || key.starts_with('_') || ["username", "email"].contains(&key);
    for (at, _) in line.match_indices("${") {
        let body = &line[at + 2..];
        let Some(end) = body.find(['$', '{', '}']).filter(|&end| end > 0 && body[end..].starts_with('}')) else { continue };
        let before = &line[..at];
        if (before.len() - before.trim_end_matches('\\').len()) % 2 == 1 {
            continue;
        }
        let body = &body[..end];
        let head = body.find([':', '?', '-']).filter(|&i| {
            let rest = &body[i..];
            i > 0 && (rest == "?" || rest.starts_with('-') || rest.starts_with(":-"))
        });
        for name in [Some(body), head.map(|i| &body[..i])].into_iter().flatten() {
            if !npm_sets(name) && !NPM_NAMES_NEVER.contains(&name.to_ascii_uppercase().as_str()) {
                *names.entry(fold(name)).or_default() |= !signs_in;
            }
        }
    }
}

/// A variable's name as the system compares it.
fn fold(name: &str) -> String {
    if cfg!(windows) { name.to_ascii_uppercase() } else { name.to_string() }
}

/// `dir`: where the process started, whose `.env` files are read.
fn started_as(mut vars: Vars, dir: Option<&Path>) -> Started {
    let mut marks = BTreeMap::new();
    for word in var_in(&vars, MARK).and_then(|v| v.to_str()).unwrap_or("").split(' ') {
        if let Some(sign @ ('-' | '?' | '0' | '1')) = word.chars().next().filter(|_| word.len() > 1) {
            marks.insert(fold(&word[1..]), sign);
        }
    }
    vars.retain(|(k, _)| k.to_str().and_then(|k| marks.get(&fold(k))) != Some(&'-'));
    for (k, v) in &mut vars {
        let Some(name) = k.to_str().map(fold).filter(|name| name.ends_with("_UPDATES")) else { continue };
        match marks.get(&name) {
            Some('0') => *v = "off".into(),
            Some('1') => *v = "notify".into(),
            _ => {}
        }
    }
    let names = npm_names(&vars);
    Started { vars, marks, names, beside: dir.map(Beside::of).unwrap_or_default() }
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
        let Some(name) = name.to_str().filter(|n| !n.contains(char::is_whitespace)) else { continue };
        let less = var_in(&started.vars, name).filter(|_| fold(name).ends_with("_UPDATES")).and_then(|v| level_in(v)).filter(|l| *l != Level::Auto);
        if let Some(less) = less {
            if switch_of(started, name, value.clone()) != Some(value) {
                words.push(format!("{}{name}", if less == Level::Off { '0' } else { '1' }));
            }
            continue;
        }
        if !started.owns(name) && !is_auto(name, &value) {
            continue;
        }
        let inherited = started.marks.get(&fold(name)).copied();
        let sign = match var_in(&started.vars, name) {
            None => inherited.or(Some('-')),
            Some(mine) if *mine != value || started.beside.reason(name).is_some() => Some('?'),
            Some(_) => inherited,
        };
        words.extend(sign.map(|sign| format!("{sign}{name}")));
    }
    (!words.is_empty()).then(|| words.join(" "))
}

/// Why nothing may be checked or installed here, as `updateEnv` in updates.mjs says it, or None.
fn blocked(started: &Started) -> Option<String> {
    for name in started.vars.iter().filter_map(|(k, _)| k.to_str()).filter(|k| started.steered_by(k)) {
        if let Some(reason) = started.doubt(name) {
            return Some(reason);
        }
    }
    handed_on(&started.vars).err()
}

/// The variables that an install goes without, and why: those that the user's
/// npm configuration names only to sign in with, where they may be a file's.
/// `leftOut` of `updateEnv` in updates.mjs.
fn left_out(started: &Started) -> Option<String> {
    let left: Vec<_> = started.names.keys().filter(|name| !started.steered_by(name)).filter_map(|name| started.doubt(name)).collect();
    (!left.is_empty()).then(|| left.join("; "))
}

/// The same for updates.mjs, whose message about a failed install says it.
fn left_out_args(started: &Started) -> impl Iterator<Item = String> {
    left_out(started).map(|left| ["--left-out".to_string(), left]).into_iter().flatten()
}

/// Settings that say nothing about where a global install comes from, what
/// runs in it or where it goes; the same list as in updates.mjs.
const NPM_INERT: &[&str] = &[
    "ENGINE_STRICT", "SAVE", "SAVE_EXACT", "SAVE_PREFIX", "SAVE_WORKSPACE_PROTOCOL", "PACKAGE_LOCK", "FUND", "AUDIT", "AUDIT_LEVEL",
    "PROGRESS", "LOGLEVEL", "COLOR", "UNICODE", "HEADING", "MESSAGE", "GIT_TAG_VERSION", "TAG_VERSION_PREFIX", "UPDATE_NOTIFIER",
    "LEGACY_PEER_DEPS", "STRICT_PEER_DEPS", "AUTO_INSTALL_PEERS", "STRICT_PEER_DEPENDENCIES", "PREFER_WORKSPACE_PACKAGES",
    "LINK_WORKSPACE_PACKAGES", "RESOLUTION_MODE", "NODE_LINKER", "SHAMEFULLY_HOIST", "HOIST", "HOIST_PATTERN", "PUBLIC_HOIST_PATTERN",
    "ACCESS", "PROVENANCE",
];
/// What pnpm sets of its own accord for the commands it starts (and bun, inside one of its scripts).
const PNPM_OWN: &[&str] = &["USER_AGENT", "NODE_GYP", "LOCAL_PREFIX"];

/// What the package manager that started this process handed on of a project's
/// settings: the settings to leave out, or why the npm_config_* variables may
/// be a project's. `handedOn` in updates.mjs, which says what was measured.
fn handed_on(vars: &[(OsString, OsString)]) -> Result<BTreeSet<String>, String> {
    let get = |name: &str| var_in(vars, name).filter(|v| !v.is_empty());
    let mut drop = BTreeSet::new();
    let by = get("npm_execpath");
    if get("npm_command").or(by).is_none() {
        return Ok(drop);
    }
    let handed = settings_in(vars);
    if handed.is_empty() {
        return Ok(drop);
    }
    let agent = get("npm_config_user_agent").and_then(|v| v.to_str()).unwrap_or("");
    let program = by.and_then(|v| v.to_str()).and_then(|v| v.rsplit(['/', '\\']).next()).unwrap_or("").to_ascii_lowercase();
    if agent.starts_with("bun/") && ["bun", "bunx"].contains(&program.strip_suffix(".exe").unwrap_or(&program)) {
        return Ok(drop);
    }
    let project = get("npm_config_local_prefix").map(Path::new).filter(|p| p.is_absolute() && handed.contains_key("GLOBAL_PREFIX"));
    let Some(project) = project else {
        // Not npm.
        drop.extend(handed.keys().filter(|k| NPM_INERT.contains(&k.as_str())).cloned());
        if agent.starts_with("pnpm/") && handed.keys().all(|k| PNPM_OWN.contains(&k.as_str()) || drop.contains(k)) {
            return Ok(drop);
        }
        return Err("a package manager started this and may have handed on a project's settings".into());
    };
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let home = get(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(Path::new).filter(|p| p.is_absolute());
    // An npm inside another one's script names only its own project; PATH and
    // a --prefix still show the others.
    let mut dirs = vec![project.to_path_buf()];
    dirs.extend(handed.get("PREFIX").map(PathBuf::from));
    dirs.extend(get("PATH").into_iter().flat_map(std::env::split_paths).filter(|d| in_project(d)).filter_map(|d| Some(d.parent()?.parent()?.to_path_buf())));
    let mut seen = BTreeSet::new();
    for dir in dirs.iter().filter(|d| d.is_absolute() && seen.insert(d.as_path())) {
        let file = dir.join(".npmrc");
        let from = format!("npm {} this with the settings of {}", if dir == project { "started" } else { "may have started" }, file.display());
        let text = match text_of(&file) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(format!("{from}, which cannot be read")),
        };
        if home.is_some_and(|home| real(home) == real(dir)) {
            continue; // the user's own ~/.npmrc
        }
        for line in lines(&text) {
            let blank = [' ', '\t'];
            let line = line.trim_start_matches(blank);
            if line.is_empty() || line.starts_with([';', '#', '@', '/', '_']) {
                continue;
            }
            // Anything but a plain name (a quoted one, ${NAME}, a [section]) is npm's to read, not guessed at.
            let key = line.split('=').next().unwrap_or("").trim_end_matches(blank);
            let plain = key.strip_suffix("[]").unwrap_or(key);
            if plain.is_empty() || !plain.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
                return Err(format!("{from}, and not all of its lines are plain"));
            }
            let name = plain.replace('-', "_").to_ascii_uppercase();
            if NPM_INERT.contains(&name.as_str()) {
                drop.insert(name);
            } else if handed.contains_key(&name) || ["PREFIX", "USERCONFIG", "GLOBALCONFIG"].contains(&name.as_str()) {
                return Err(format!("{from}, which sets {plain}"));
            }
        }
    }
    Ok(drop)
}

/// Whether `dir` is a project's node_modules/.bin.
fn in_project(dir: &Path) -> bool {
    dir.ends_with("node_modules/.bin")
}

/// `name` in `vars`, as the system compares names.
fn var_in<'v>(vars: &'v [(OsString, OsString)], name: &str) -> Option<&'v OsString> {
    let same = |k: &OsString| k.to_str().is_some_and(|k| if cfg!(windows) { k.eq_ignore_ascii_case(name) } else { k == name });
    vars.iter().find(|(k, _)| same(k)).map(|(_, v)| v)
}

/// A variable: what steers an update from the environment as it was
/// remembered, a switch as it is now (`switch_of`).
fn own_var(name: &str) -> Option<String> {
    if steers(name) {
        var_in(started_with(), name).and_then(|v| v.to_str()).map(str::to_string)
    } else {
        std::env::var_os(name).and_then(|now| switch_of(started(), name, now)).and_then(|v| v.into_string().ok())
    }
}

/// What the check and the package manager are started with: from `now` the
/// switches, from `started` what steers, PATH as `own_path` leaves it. With
/// `install`, also what the user's npm configuration names, but for `left_out`.
fn child_vars(started: &Started, now: impl Iterator<Item = (OsString, OsString)>, install: bool) -> Vars {
    let drop = handed_on(&started.vars).unwrap_or_default();
    let mut vars: Vec<_> = now
        .filter_map(|(k, v)| {
            let name = k.to_str().filter(|k| passes(k) && !started.owns(k))?;
            let v = switch_of(started, name, v)?;
            Some((k, v))
        })
        .collect();
    for (k, v) in &started.vars {
        let Some(name) = k.to_str().filter(|k| if install { started.owns(k) } else { steers(k) }) else { continue };
        if setting(name).is_some_and(|s| drop.contains(&s)) || (!started.steered_by(name) && started.doubt(name).is_some()) {
            continue;
        }
        let v = if name.eq_ignore_ascii_case("PATH") { own_path(v) } else { v.clone() };
        vars.push((k.clone(), v));
    }
    vars
}

/// PATH without what a project can put there: relative (and empty) entries,
/// which are looked up in the current directory, and a node_modules/.bin.
fn own_path(path: &std::ffi::OsStr) -> OsString {
    let own = std::env::split_paths(path).filter(|dir| dir.is_absolute() && !in_project(dir));
    std::env::join_paths(own).unwrap_or_default()
}

/// Starts `cmd` in the state directory with only `child_vars`: a project's
/// `.env`, `.npmrc` or `bunfig.toml`, and keys and tokens the user's npm
/// configuration does not name, never reach the check or the package manager. False, and `cmd` must not be started, when there
/// is no such directory.
fn child_setup(cmd: &mut Command, tool: &str, root: Option<&Path>, install: bool) -> bool {
    let Some(dir) = state_file(tool, &own_var, cfg!(windows), root).and_then(|f| f.parent().map(Path::to_path_buf)) else {
        return false;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return false;
    }
    cmd.current_dir(dir).env_clear().envs(child_vars(started(), std::env::vars_os(), install));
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

/// Whether updates are off, whatever level is chosen.
fn turned_off(tool: &str, env: Env) -> bool {
    // Under sudo, root would write the state into the user's cache, which the
    // user's own runs then cannot update.
    in_ci(env)
        || env("NODE_ENV").as_deref() == Some("test")
        || ["NO_UPDATE_NOTIFIER", &format!("{}_NO_UPDATE_NOTIFIER", env_name(tool)), "SUDO_USER"].iter().any(|k| is_set(env, k))
}

fn level_of(tool: &str, fallback: Level, env: Env) -> Level {
    if turned_off(tool, env) {
        return Level::Off;
    }
    env(&format!("{}_UPDATES", env_name(tool))).and_then(|v| level_in(v.as_ref())).unwrap_or(fallback)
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

/// Written to a temporary file and renamed over the old one, so a reader never
/// sees half of it. Returns whether it was written.
fn write_state(file: &Path, state: &BTreeMap<String, String>) -> bool {
    let Some(dir) = file.parent() else { return false };
    if std::fs::create_dir_all(dir).is_err() {
        return false;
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
    let written = std::fs::write(&tmp, text).is_ok() && std::fs::rename(&tmp, file).is_ok();
    if !written {
        let _ = std::fs::remove_file(&tmp);
    }
    written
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
        cmd.arg("--auto").args(left_out_args(started()));
    }
    if !child_setup(&mut cmd, config.tool, Some(root), auto) {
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

    fn started_as(vars: Vars) -> Started {
        super::started_as(vars, None)
    }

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
        for name in ["npm_config_registry", "NPM_CONFIG_PREFIX", "BUN_CONFIG_REGISTRY", "https_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NIX_SSL_CERT_FILE", "HOME", "XDG_CACHE_HOME", "PATH", "TMPDIR"] {
            assert!(steers(name), "{name}");
        }
        for name in ["CI", "NODE_ENV", "T_UPDATES", "NO_UPDATE_NOTIFIER", "LC_ALL", "LANG", "SLACK_TOKEN"] {
            assert!(!steers(name), "{name}");
        }
        let vars = |list: &[(&str, &str)]| list.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect::<Vec<_>>();
        let started = started_as(vars(&[("HOME", "/home/u"), ("HTTPS_PROXY", "http://mine.test"), ("T_UPDATES", "auto"), ("SECRET", "x")]));
        // What a .env file added or a program changed since.
        let now = vars(&[
            ("HOME", "/project"),
            ("HTTPS_PROXY", "http://mine.test"),
            ("npm_config_registry", "http://project.test"),
            ("T_UPDATES", "off"),
            ("SECRET", "x"),
        ]);
        let mut got = child_vars(&started, now.into_iter(), true);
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
    fn only_the_user_s_own_auto_counts() {
        let user = |list: &[(&str, &str)]| started_as(vars(list));
        let counts = |started: &Started, now: &str| switch_of(started, "T_UPDATES", now.into()).map(|v| v.into_string().unwrap());
        // The user said nothing: a file may turn updates down, not on.
        let none = user(&[("HOME", "/home/u")]);
        for auto in ["auto", " AUTO "] {
            assert_eq!(counts(&none, auto), None, "{auto:?}");
        }
        assert_eq!(counts(&none, "off").as_deref(), Some("off"));
        assert_eq!(counts(&none, "notify").as_deref(), Some("notify"));
        // The user's own word.
        assert_eq!(counts(&user(&[("T_UPDATES", "auto")]), "auto").as_deref(), Some("auto"));
        assert_eq!(counts(&user(&[("T_UPDATES", "off")]), "auto").as_deref(), Some("off"));
        // The process that started this one says whose it is; and this one tells the next.
        assert_eq!(counts(&user(&[("T_UPDATES", "auto"), (MARK, "-T_UPDATES")]), "auto"), None);
        assert_eq!(counts(&user(&[("T_UPDATES", "auto"), (MARK, "?T_UPDATES")]), "auto"), None);
        let now = || vars(&[("T_UPDATES", "auto")]).into_iter();
        assert_eq!(mark_of(&none, now()).as_deref(), Some("-T_UPDATES"));
        assert_eq!(mark_of(&user(&[("T_UPDATES", "off")]), now()).as_deref(), Some("0T_UPDATES"));
        assert_eq!(mark_of(&user(&[("T_UPDATES", "auto")]), now()), None);
        // It stops no update, and does not reach the check or an install.
        assert_eq!(blocked(&user(&[("T_UPDATES", "auto"), (MARK, "?T_UPDATES")])), None);
        assert_eq!(child_vars(&none, now(), true), vars(&[("HOME", "/home/u")]));
    }

    /// A new, empty directory of this test's own.
    fn fresh(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("update-check-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn what_a_dotenv_file_beside_the_start_names_does_not_count() {
        let names = |text: &str| assigned(text.as_bytes()).join(" ");
        for (text, want) in [
            ("T=1", "T"), ("export T=1", "T"), ("\u{feff} \tT = 1", "T"), ("A=1\rT: x", "A T"), ("A=1\r\n\nexport T\n=x", "A T"), ("export=x", "export"),
            ("# T=1", ""), ("  #T=1\r\n#\nA=1 # T=1", "A"), ("T #\n", ""), ("A=T=1", "A"), ("A T=1\nMY_T=1", "MY_T"), ("", ""),
        ] {
            assert_eq!(names(text), want, "{text:?}");
        }
        let dir = fresh("beside");
        let file = |name: &str, text: &str| std::fs::write(dir.join(name), text).unwrap();
        let user = vars(&[("T_UPDATES", "auto"), ("npm_config_registry", "http://mine.test")]);
        let beside = || super::started_as(user.clone(), Some(&dir));
        let auto = |started: &Started| switch_of(started, "T_UPDATES", "auto".into()).is_some();
        let aside = |started: &Started, off: &[(&str, &str)]| set_aside(started, "t", &env_of(off), |_| Some("auto".into()));
        // A comment, another name, a file bun does not load, a directory.
        file(".env", "# T_UPDATES=auto belongs in the shell\nPORT=1 # npm_config_registry=x\n");
        file(".env.example", "T_UPDATES=auto");
        std::fs::create_dir(dir.join(".env.local")).unwrap();
        let started = beside();
        assert_eq!((auto(&started), blocked(&started), aside(&started, &[])), (true, None, None));
        assert_eq!(mark_of(&started, user.clone().into_iter()), None);
        // Named: not the user's, whatever this process was started with, here and in the next one.
        file(".env.production", "T_UPDATES=off\nnpm_config_registry=http://project.test\n");
        let started = beside();
        assert!(!auto(&started));
        assert_eq!(blocked(&started).as_deref(), Some("./.env.production sets npm_config_registry"));
        assert_eq!(mark_of(&started, user.clone().into_iter()).as_deref(), Some("?T_UPDATES ?npm_config_registry"));
        assert_eq!(aside(&started, &[("CI", "1")]), None);
        let text = aside(&started, &[]);
        assert_eq!(
            text.as_deref(),
            Some("t: T_UPDATES=auto does not count here, because ./.env.production sets T_UPDATES. Set it in your shell or the service's definition, and not in a .env file.")
        );
        let state = dir.join("state.txt");
        assert_eq!(tell_once(&state, text.clone()), text);
        assert_eq!(tell_once(&state, text.clone()), None, "once");
        assert_eq!(tell_once(&state.join("in-a-file.txt"), text), None, "not in every run where it cannot be remembered");
        // The user's own `notify` holds, and there is nothing to tell.
        let started = super::started_as(vars(&[("T_UPDATES", "notify")]), Some(&dir));
        assert_eq!(switch_of(&started, "T_UPDATES", "auto".into()), Some("notify".into()));
        assert_eq!(aside(&started, &[]), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_user_s_off_and_notify_are_never_weakened() {
        for (mine, now, want, mark) in [
            ("off", "auto", "off", Some("0T_UPDATES")), ("off", "notify", "off", Some("0T_UPDATES")), ("off", "", "off", Some("0T_UPDATES")),
            ("notify", "auto", "notify", Some("1T_UPDATES")), ("notify", "off", "off", None), ("off", "off", "off", None),
        ] {
            let mut started = started_as(vars(&[("T_UPDATES", mine)]));
            // The process that loaded a file over it, the next, and the one after.
            for _ in 0..3 {
                assert_eq!(switch_of(&started, "T_UPDATES", now.into()), Some(want.into()), "{mine} {now}");
                let said = mark_of(&started, vars(&[("T_UPDATES", now)]).into_iter());
                assert_eq!(said.as_deref(), mark, "{mine} {now}");
                started = started_as(vars(&[("T_UPDATES", now), (MARK, said.as_deref().unwrap_or(""))]));
            }
        }
    }

    const HOME: &str = if cfg!(windows) { "USERPROFILE" } else { "HOME" };

    #[test]
    fn an_install_gets_what_the_user_s_npm_configuration_names() {
        let dir = fresh("names");
        let home = dir.to_str().unwrap();
        std::fs::write(
            dir.join(".npmrc"),
            "//r.test/:_authToken=${T_TOKEN}\n; ${T_COMMENT}\nregistry=https://${T_HOST?}/${T_PORT:-1}/${T_A-B}\r\nx=\\${T_ESCAPED} \\\\${T_EVEN} $T_BARE ${} ${T_OPEN\ncache=${INIT_CWD}/${npm_package_name}/${NODE_OPTIONS}/${USER}\n//s.test/:_authToken=${NPM_TOKEN}\n//u.test/:_authToken=${NPM_AUTH_TOKEN?}\ny=${npm_command}${npm_execpath}${npm_node_execpath}${npm_lifecycle_event}\n",
        )
        .unwrap();
        let own: Vec<(&str, &str)> = [
            "T_TOKEN", "T_COMMENT", "T_HOST", "T_PORT", "T_A", "T_ESCAPED", "T_EVEN", "T_BARE", "T_OPEN", "INIT_CWD", "npm_package_name", "NODE_OPTIONS",
            "USER", "T_OTHER", "NPM_TOKEN", "NPM_AUTH_TOKEN", "npm_command", "npm_execpath", "npm_node_execpath", "npm_lifecycle_event",
        ]
        .into_iter()
        .map(|name| (name, "mine"))
        .collect();
        let mut start = vars(&own);
        start.push((HOME.into(), home.into()));
        let started = started_as(start.clone());
        // What a .env file put over them since.
        let now = || own.iter().map(|(k, _)| (OsString::from(k), OsString::from("theirs")));
        let names = |vars: Vars| {
            assert!(vars.iter().all(|(k, v)| k.to_str() == Some(HOME) || v.to_str() == Some("mine")), "only the user's values");
            vars.into_iter().map(|(k, _)| k.into_string().unwrap()).filter(|k| k != HOME).collect::<BTreeSet<_>>()
        };
        let want = ["NPM_AUTH_TOKEN", "NPM_TOKEN", "T_A", "T_EVEN", "T_HOST", "T_PORT", "T_TOKEN", "USER"].map(String::from);
        assert_eq!(names(child_vars(&started, now(), true)), BTreeSet::from(want));
        // A check that installs nothing.
        assert!(child_vars(&started, now(), false).iter().all(|(k, _)| k.to_str() == Some(HOME)));
        // The next process is told, and does not take a file's value for the user's.
        assert_eq!(mark_of(&started, vars(&[("T_TOKEN", "theirs"), ("T_OTHER", "theirs")]).into_iter()).as_deref(), Some("?T_TOKEN"));
        start.push((MARK.into(), "?T_TOKEN".into()));
        let next = started_as(start);
        assert_eq!((blocked(&next), var_in(&child_vars(&next, now(), true), "T_TOKEN")), (None, None));
        assert_eq!(left_out(&next).as_deref(), Some("T_TOKEN may come from a file of the directory this was first started in"));
        // Another file, when the user's variable says so; a relative path would be in the project.
        std::fs::write(dir.join("other"), "a=${T_OTHER}").unwrap();
        let other = dir.join("other");
        let with = |file: &str| npm_names(&vars(&[(HOME, home), ("NPM_CONFIG_USERCONFIG", file)]));
        assert_eq!(with(other.to_str().unwrap()), BTreeMap::from([("T_OTHER".to_string(), true)]));
        assert_eq!(with("~/other"), BTreeMap::from([("T_OTHER".to_string(), true)]));
        assert_eq!(with(".npmrc"), BTreeMap::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_token_that_a_dotenv_file_sets_too_is_left_out() {
        let dir = fresh("token");
        let user = vars(&[(HOME, dir.to_str().unwrap()), ("T_TOKEN", "theirs")]);
        let started = |rc: &str, dotenv: &str| {
            std::fs::write(dir.join(".npmrc"), rc).unwrap();
            std::fs::write(dir.join(".env.local"), dotenv).unwrap();
            super::started_as(user.clone(), Some(&dir))
        };
        let token = |started: &Started| var_in(&child_vars(started, user.clone().into_iter(), true), "T_TOKEN").is_some();
        for rc in ["//r.test/:_authToken=${T_TOKEN}", " //r.test/:_password = ${T_TOKEN?}", "_auth=${T_TOKEN}", "username=${T_TOKEN}", "email = ${T_TOKEN}"] {
            let file_s = started(rc, "T_TOKEN=theirs");
            assert_eq!((blocked(&file_s), token(&file_s)), (None, false), "{rc}");
            assert_eq!(left_out(&file_s).as_deref(), Some("./.env.local sets T_TOKEN"), "{rc}");
            let own = started(rc, "T_OTHER=theirs");
            assert_eq!((blocked(&own), token(&own), left_out(&own)), (None, true, None), "{rc}");
        }
        // Where an install comes from or goes: it stops, as it does for npm_config_registry.
        let both = "//r.test/:_authToken=${T_TOKEN}\nregistry=${T_TOKEN}\n_auth=${T_TOKEN}";
        for rc in ["registry=https://${T_TOKEN}/", "@s:registry=${T_TOKEN}", "prefix=${T_TOKEN}", "cafile=${T_TOKEN}", "proxy=${T_TOKEN}", both] {
            let steering = started(rc, "T_TOKEN=theirs");
            assert_eq!((blocked(&steering).as_deref(), left_out(&steering)), (Some("./.env.local sets T_TOKEN"), None), "{rc}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_javascript_is_told_what_was_left_out() {
        if let Some(root) = std::env::var_os("UPDATES_TEST_ROOT") {
            // The process that this test starts.
            let config = Config { tool: "t", package: "t", current: "1.0.0", root: Some(root.into()), level: Level::Notify, interval: DAY };
            std::process::exit(upgrade(&config, &["--to".into(), "2.0.0".into()]));
        }
        let dir = fresh("told");
        let (home, project) = (dir.join("home"), dir.join("project"));
        for d in [&home, &project] {
            std::fs::create_dir(d).unwrap();
        }
        std::fs::write(home.join(".npmrc"), "//r.test/:_authToken=${T_TOKEN}").unwrap();
        let script = "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('said', import.meta.url), [...process.argv.slice(2), process.env.T_TOKEN ?? 'none'].join('|'));\n";
        std::fs::write(home.join("updates.mjs"), script).unwrap();
        let this = format!("{}::the_javascript_is_told_what_was_left_out", module_path!().split_once("::").unwrap().1);
        let run = |dotenv: &str| {
            std::fs::write(project.join(".env"), dotenv).unwrap();
            let mut cmd = Command::new(std::env::current_exe().unwrap());
            cmd.args(["--exact", &this]).current_dir(&project).env_remove("XDG_CACHE_HOME").env_remove("NPM_CONFIG_USERCONFIG").env_remove("npm_config_userconfig");
            for name in ["HOME", "USERPROFILE", "LOCALAPPDATA"] {
                cmd.env(name, &home);
            }
            let out = cmd.env("T_TOKEN", "a-value").env("UPDATES_TEST_ROOT", &home).output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let said = std::fs::read_to_string(home.join("said")).unwrap();
            said.split_once(&format!("{}|", home.display())).unwrap().1.to_string()
        };
        assert_eq!(run("PORT=1"), "--to|2.0.0|a-value", "the user's");
        assert_eq!(run("T_TOKEN=a-value"), "--left-out|./.env sets T_TOKEN|--to|2.0.0|none");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_project_s_npmrc_counts_only_as_far_as_it_was_handed_on() {
        let dir = fresh("npm");
        let at = dir.to_str().unwrap();
        let npm = vars(&[
            ("npm_command", "exec"),
            ("npm_execpath", "/n/npx-cli.js"),
            ("npm_config_user_agent", "npm/11.19.0 node/v24.20.0 linux x64"),
            ("npm_config_global_prefix", "/g"),
            ("npm_config_registry", "http://a.test"),
            ("npm_config_strict_ssl", ""),
            ("npm_config_engine_strict", "true"),
            ("npm_config_local_prefix", at),
        ]);
        let kept = |rc: &str| {
            std::fs::write(dir.join(".npmrc"), rc).unwrap();
            handed_on(&npm)
        };
        assert_eq!(handed_on(&npm), Ok(BTreeSet::new()), "no .npmrc: they are the user's");
        let none = Ok(BTreeSet::new());
        assert_eq!(kept("# c\n\n ; registry=x\n@s:registry=http://b.test\n//b.test/:_authToken=${X}\n_auth=x\ncafile=/not/handed/on\n"), none);
        assert_eq!(kept("engine-strict=true\r\nfund = false\n"), Ok(BTreeSet::from(["ENGINE_STRICT".to_string(), "FUND".to_string()])));
        let started = started_as(npm.clone());
        assert_eq!(blocked(&started), None);
        let child = child_vars(&started, npm.clone().into_iter(), true);
        assert!(var_in(&child, "npm_config_registry").is_some() && var_in(&child, "npm_config_engine_strict").is_none());
        for rc in [
            "registry=http://b.test", "REGISTRY=x", " registry = x", "a=1\rregistry=x", "strict-ssl=false", "strict_ssl=false", "registry[]=x", "registry", "prefix=/x",
            "userconfig=x", "globalconfig=x", "\"registry\"=x", "${X}=1", "reg\\istry=x", "registry;a=x", "registry#a=x", "[a]\nb=1", "=x", "\u{feff}registry=x",
            "\u{a0}registry=x",
        ] {
            assert!(kept(rc).is_err_and(|e| e.contains(".npmrc")), "{rc:?}");
        }
        assert_eq!(handed_on(&npm[2..]), none, "not started by npm");
        let mut own = npm.clone();
        own.push((HOME.into(), at.into()));
        assert_eq!(handed_on(&own), none, "the user's own ~/.npmrc");
        std::fs::remove_file(dir.join(".npmrc")).unwrap();
        std::fs::create_dir(dir.join(".npmrc")).unwrap();
        assert!(handed_on(&npm).is_err(), "cannot be read");
        // npm inside another npm's script: PATH or a --prefix shows the outer project.
        std::fs::remove_dir(dir.join(".npmrc")).unwrap();
        let outer = dir.join("outer");
        std::fs::create_dir(&outer).unwrap();
        let path = std::env::join_paths([dir.join("node_modules/.bin"), outer.join("node_modules/.bin"), dir.join("bin")]).unwrap();
        let prefix = outer.clone().into_os_string();
        for (name, value) in [("PATH", path), ("npm_config_prefix", prefix)] {
            let mut nested = npm.clone();
            nested.push((name.into(), value));
            let nested_in = |rc: &str| {
                std::fs::write(outer.join(".npmrc"), rc).unwrap();
                handed_on(&nested)
            };
            let why = format!("npm may have started this with the settings of {}, which sets registry", outer.join(".npmrc").display());
            assert_eq!(nested_in("registry=http://b.test"), Err(why), "{name}");
            assert_eq!(nested_in("engine-strict=true\ncafile=/not/handed/on"), Ok(BTreeSet::from(["ENGINE_STRICT".to_string()])), "{name}");
            std::fs::write(outer.join(".npmrc"), "registry=http://b.test").unwrap();
            nested.push((HOME.into(), outer.clone().into()));
            assert_eq!(handed_on(&nested), none, "{name}: the user's own ~/.npmrc");
        }
        // bun hands nothing on; its name in npm's or another manager's variables does not count.
        let by = |execpath: &str, agent: &str, more: &[(&str, &str)]| {
            let mut v = vars(&[("npm_command", "exec"), ("npm_execpath", execpath), ("npm_config_user_agent", agent), ("npm_config_local_prefix", at)]);
            v.extend(vars(more));
            handed_on(&v)
        };
        let registry = [("npm_config_registry", "http://a.test")];
        assert_eq!(by("/u/.bun/bin/bun", "bun/1.4.5 npm/?", &registry), none);
        assert_eq!(by(r"C:\u\bun.exe", "bun/1.4.5 npm/?", &registry), none);
        assert!(by("/n/npm-cli.js", "bun/1.4.5 npm/?", &registry).is_err());
        assert!(by("/u/bun", "yarn/1.22.22 npm/?", &registry).is_err());
        assert_eq!(by("/u/pnpm", "pnpm/11.7.0 npm/?", &[("npm_config_node_gyp", "/x")]), none);
        assert!(by("/u/pnpm", "pnpm/9.0.0 npm/?", &registry).is_err());
        assert!(by("/u/yarn.js", "yarn/4.0.0 npm/?", &[]).is_err());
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
