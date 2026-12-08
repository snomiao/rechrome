//! rechrome — Rust entry point.
//!
//! Installed from npm, this binary is the command users run (`rech`,
//! `rechrome`). It answers itself what it has been ported for and parity
//! cases prove (rs/parity.json), and hands every other invocation, before it
//! has printed or changed anything, to rechrome-cli.mjs, the package's
//! entry, which runs rechrome.ts under bun and answers `--version` and the
//! help itself under node.
//!
//! Native, on Linux and macOS: `rech --version`, the "not connected"
//! message, and browser commands sent to a daemon over plain HTTP at an IPv4
//! address this machine does not run (see client.rs for what goes back).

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
mod redact;
mod redact_gen;
mod token;
mod unicode_gen;
mod url;
mod version;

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
/// `..` part, no `//`).
fn home() -> Result<String, HandBack> {
    let home = std::env::var("HOME").map_err(|_| HandBack)?;
    if home.is_empty() || !home.starts_with('/') || home.contains("//") || home.split('/').any(|part| part == "." || part == "..") {
        return Err(HandBack);
    }
    Ok(home)
}

/// One invocation: the exit code of a native answer, or `Stop::HandBack`.
fn answer(argv: &[String]) -> Result<i32, Stop> {
    // bun takes a `--` right after the script's path as its own: rechrome.ts
    // never sees it.
    let argv = match argv.first() {
        Some(first) if first == "--" => &argv[1..],
        _ => argv,
    };
    let root: PathBuf = js_fallback::package_root().ok_or(Stop::HandBack)?;
    let root_text = root.to_str().ok_or(Stop::HandBack)?;
    if root_text.contains('?') || root_text.contains('\\') {
        return Err(Stop::HandBack);
    }
    let cwd = std::env::current_dir().map_err(|_| Stop::HandBack)?;
    let cwd = cwd.to_str().ok_or(Stop::HandBack)?.to_string();
    let home = home()?;
    gate::startup(Path::new(&cwd), Path::new(&home), &root)?;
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

fn main() {
    // Arguments that are not valid UTF-8 are for the JavaScript to deal with.
    let args: Option<Vec<String>> = std::env::args_os().skip(1).map(|arg| arg.into_string().ok()).collect();
    // Windows: every invocation goes back in this release.
    if let Some(args) = args.filter(|_| native() && cfg!(unix)) {
        let outcome = js_fallback::attempt(|| match answer(&args) {
            Ok(code) => Ok(code),
            Err(Stop::Exit(code)) => Ok(code),
            Err(Stop::HandBack) => Err(HandBack),
        });
        if let Some(code) = outcome {
            let _ = std::io::stdout().flush();
            let _ = std::io::stderr().flush();
            std::process::exit(code);
        }
    }
    js_fallback::run(JS_ENTRY)
}
