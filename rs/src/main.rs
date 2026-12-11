//! rechrome — Rust entry point.
//!
//! Installed from npm, this binary is the command users run (`rech`,
//! `rechrome`). It answers itself what it has been ported for and parity
//! cases prove (rs/parity.json), and hands every other invocation, before it
//! has printed or changed anything, to rechrome-cli.mjs, the package's
//! entry, which runs rechrome.ts under bun and answers `--version` and the
//! help itself under node.
//!
//! Native, on Linux, macOS and Windows: `rech --version`, the "not
//! connected" message, and browser commands sent to a daemon over plain
//! HTTP at an IPv4 address this machine does not run (see client.rs for what
//! goes back).
//! Where bun is not on PATH, the hand-back runs rechrome-cli.mjs under node,
//! which says that the command needs bun: only `--version` is answered here
//! then, as rechrome-cli.mjs answers it.
//!
//! Updates (README "Updates"): every invocation but `rech upgrade` first
//! starts a check in the background when one is due (update_check.rs).
//! `rech upgrade`, which checks for itself, goes to updates.mjs from here, on
//! Linux and macOS.

mod args;
mod client;
#[cfg(test)]
mod corpus;
mod env;
mod gate;
mod hints;
mod http;
mod identity;
mod js_fallback;
mod json;
mod jsstr;
mod peer;
mod redact;
mod redact_gen;
mod token;
mod unicode_gen;
// The updates template as it is: its `poll` is for long-running processes,
// which this binary is not, and `TEMPLATE` names the version it is.
#[allow(dead_code)]
mod update_check;
mod url;
mod version;
#[cfg(windows)]
mod win;
mod winpath;

use std::io::Write;
use std::path::{Path, PathBuf};

use client::Stop;
use js_fallback::HandBack;

/// The package's JavaScript entry, relative to the package root: the
/// package's `bin` (prefers bun, runs on node).
const JS_ENTRY: &str = "rechrome-cli.mjs";

/// `RECHROME_NO_NATIVE=1` hands every command back to the JavaScript: the way
/// out for a user if a ported command misbehaves.
fn native() -> bool {
    std::env::var_os("RECHROME_NO_NATIVE").is_none()
}

/// HOME as `os.homedir()` gives it, where the binary takes it as it is: an
/// absolute path that `path.join` leaves as the system reads it (no `.` or
/// `..` part, no `//`). On Windows that is USERPROFILE (libuv's
/// uv_os_homedir reads it first), a drive's path in backslashes.
fn home() -> Result<String, HandBack> {
    if cfg!(windows) {
        let home = std::env::var("USERPROFILE").map_err(|_| HandBack)?;
        return if winpath::is_plain_absolute(&home) { Ok(home) } else { Err(HandBack) };
    }
    let home = std::env::var("HOME").map_err(|_| HandBack)?;
    if home.is_empty() || !home.starts_with('/') || home.contains("//") || home.split('/').any(|part| part == "." || part == "..") {
        return Err(HandBack);
    }
    Ok(home)
}

/// One invocation: the exit code of a native answer, or `Stop::HandBack`.
fn answer(argv: &[String]) -> Result<i32, Stop> {
    // Without bun, node keeps that `--` (see node_only).
    let given = argv;
    // bun takes a `--` right after the script's path as its own: rechrome.ts
    // never sees it.
    let argv = match argv.first() {
        Some(first) if first == "--" => &argv[1..],
        _ => argv,
    };
    let root: PathBuf = js_fallback::package_root().ok_or(Stop::HandBack)?;
    let root_text = root.to_str().ok_or(Stop::HandBack)?;
    // A backslash is the separator on Windows, and nowhere else.
    if root_text.contains('?') || (!cfg!(windows) && root_text.contains('\\')) {
        return Err(Stop::HandBack);
    }
    let cwd = std::env::current_dir().map_err(|_| Stop::HandBack)?;
    let cwd = cwd.to_str().ok_or(Stop::HandBack)?.to_string();
    // On Windows a drive's path (not a UNC share, not \\?\): the env files
    // are looked for in each directory above it, as rechrome.ts walks up.
    if cfg!(windows) && !winpath::is_plain_absolute(&cwd) {
        return Err(Stop::HandBack);
    }
    let home = home()?;
    gate::startup(Path::new(&cwd), Path::new(&home), &root)?;
    if redact::find_bun().is_none() {
        return node_only(given, &root);
    }
    let cmd = argv.first().map(|a| client::lowered(a));
    match cmd.as_deref() {
        None | Some("help" | "--help" | "-h") => Err(Stop::HandBack),
        Some(c) if hints::RECH_COMMANDS.contains(&c) => Err(Stop::HandBack),
        Some("--version") => {
            let text = version::version(&root)?;
            js_fallback::commit();
            let _ = std::io::stdout().write_all(format!("{text}\n").as_bytes());
            Ok(0)
        }
        Some(_) => match client::browser_command(argv, &cwd, &home, &root) {
            Ok(code) => Ok(code),
            Err(stop) => Err(stop),
        },
    }
}

/// Without bun on PATH the hand-back starts rechrome-cli.mjs with node,
/// which prints `manifest.version` for `--version` (its first argument,
/// lowercased: node keeps a `--` before it) and says that bun is needed for
/// anything else. The version is answered here where it is a plain string.
fn node_only(argv: &[String], root: &Path) -> Result<i32, Stop> {
    if argv.first().map(|a| client::lowered(a)).as_deref() != Some("--version") {
        return Err(Stop::HandBack);
    }
    let text = version::plain(root).ok_or(Stop::HandBack)?;
    js_fallback::commit();
    let _ = std::io::stdout().write_all(format!("{text}\n").as_bytes());
    Ok(0)
}

/// SIGXFSZ, which a write past the file-size limit (`ulimit -f`) raises:
/// bun ignores it, so that the write fails with EFBIG, which rechrome.ts
/// names (`cannot write to stdout: EFBIG`, `cannot save <file>: EFBIG`) or
/// ignores (stderr). The binary ignores it too while it answers, and puts
/// back what it found before it hands back, so that the JavaScript's runtime
/// (bun, or node without bun) starts with the disposition it was given.
struct FileSizeSignal {
    #[cfg(unix)]
    before: Option<libc::sighandler_t>,
}

impl FileSizeSignal {
    fn ignore() -> FileSizeSignal {
        #[cfg(unix)]
        {
            // SAFETY: SIG_IGN installs no handler; the previous one is kept.
            let before = unsafe { libc::signal(libc::SIGXFSZ, libc::SIG_IGN) };
            FileSizeSignal { before: (before != libc::SIG_ERR).then_some(before) }
        }
        #[cfg(not(unix))]
        FileSizeSignal {}
    }
}

impl Drop for FileSizeSignal {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(before) = self.before {
            // SAFETY: puts back the disposition signal() returned.
            unsafe { libc::signal(libc::SIGXFSZ, before) };
        }
    }
}

/// `rech upgrade [--check] [--to <version>]`: the arguments after `upgrade`,
/// for update_check.rs, before anything else reads them. Its `--help` is the
/// JavaScript's.
fn upgrade_args(args: &[String]) -> Option<&[String]> {
    let (first, rest) = args.split_first()?;
    let help = rest.iter().any(|arg| arg == "--help" || arg == "-h");
    (client::lowered(first) == "upgrade" && !help).then_some(rest)
}

fn main() {
    // Arguments that are not valid UTF-8 are for the JavaScript to deal with.
    let args: Option<Vec<String>> = std::env::args_os().skip(1).map(|arg| arg.into_string().ok()).collect();
    let config = update_check::Config {
        tool: "rechrome",
        package: "rechrome",
        current: env!("CARGO_PKG_VERSION"),
        root: js_fallback::package_root(),
        level: update_check::Level::Auto,
        interval: update_check::DAY,
    };
    // `rech upgrade` checks for itself, and its install must not meet the one
    // a background check would start at level auto: no `start` for it, as
    // rechrome-cli.mjs calls no `onStart` for it. `is_upgrade` reads it as
    // bun does, a leading `--` dropped.
    let line: Vec<String> = std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
    let updates = (!update_check::is_upgrade(&line)).then(|| update_check::start(&config));
    if let Some(args) = args.filter(|_| native()) {
        // `rech upgrade` goes to updates.mjs from here on Linux and macOS; on
        // Windows it goes back to the JavaScript (one of rech's own commands).
        if let Some(rest) = upgrade_args(&args).filter(|_| cfg!(unix)) {
            std::process::exit(update_check::upgrade(&config, rest));
        }
        let file_size = FileSizeSignal::ignore();
        let outcome = js_fallback::attempt(|| match answer(&args) {
            Ok(code) => Ok(code),
            Err(Stop::Exit(code)) => Ok(code),
            Err(Stop::HandBack) => Err(HandBack),
        });
        if let Some(code) = outcome {
            let _ = std::io::stdout().flush();
            let _ = std::io::stderr().flush();
            if let Some(updates) = updates {
                updates.finish();
            }
            std::process::exit(code);
        }
        drop(file_size);
    }
    js_fallback::run(JS_ENTRY)
}
