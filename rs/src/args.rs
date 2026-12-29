//! rech's own handling of a browser command's arguments, before they go to
//! the daemon: rechSeparatorIndex (`pw`, `playwright`, `--`),
//! extractGlobalProfileArg, applyIsolateArg, normalizeCommandArgs and
//! withDefaultScheme.

use crate::jsstr::{lossy, lower_for_ascii, units};

pub fn separator_index(args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--" || a == "pw" || a == "playwright" {
            return Some(i);
        }
        if a == "--profile" {
            i += 2;
            continue;
        }
        if a.starts_with("--profile=") || a == "--isolate" || a == "--isolated" || a.starts_with("--isolate=") || a.starts_with("--isolated=") {
            i += 1;
            continue;
        }
        return None;
    }
    None
}

pub const PROFILE_ERROR: &str = "--profile requires a value (e.g. --profile you@gmail.com)";

/// `extractGlobalProfileArg(args)`: the rest and the selector, or the error.
pub fn extract_global_profile(args: &[String]) -> Result<(Vec<String>, Option<String>), String> {
    let mut rest = args.to_vec();
    let mut selector = None;
    let mut i = 0;
    while i < rest.len() && rest[i].starts_with('-') {
        if rest[i] == "--profile" {
            let value = rest.get(i + 1).cloned().unwrap_or_default();
            if value.is_empty() || value.starts_with("--") {
                return Err(PROFILE_ERROR.into());
            }
            selector = Some(value);
            rest.drain(i..i + 2);
            continue;
        }
        if let Some(value) = rest[i].strip_prefix("--profile=") {
            if value.is_empty() {
                return Err(PROFILE_ERROR.into());
            }
            selector = Some(value.to_string());
            rest.remove(i);
            continue;
        }
        i += 1;
    }
    Ok((rest, selector))
}

/// `applyIsolateArg(args)`, with `random` the 16 hex digits of a throwaway
/// session.
pub fn apply_isolate(args: &[String], random: impl FnOnce() -> String) -> Result<Vec<String>, String> {
    if let Some(end) = args.iter().position(|s| s == "--").filter(|end| matches!(args[..*end].iter().find(|s| !s.starts_with('-')).map(String::as_str), Some("type" | "fill" | "paste"))) {
        let mut prefix = apply_isolate(&args[..end], random)?;
        prefix.extend_from_slice(&args[end..]);
        return Ok(prefix);
    }
    let Some(idx) = args.iter().position(|a| a == "--isolate" || a == "--isolated" || a.starts_with("--isolate=") || a.starts_with("--isolated=")) else {
        return Ok(args.to_vec());
    };
    let flag = &args[idx];
    let mut rest: Vec<String> = args.iter().enumerate().filter(|(i, _)| *i != idx).map(|(_, a)| a.clone()).collect();
    let Some(eq) = flag.find('=') else {
        rest.push(format!("-s=iso-{}", random()));
        return Ok(rest);
    };
    let name = &flag[eq + 1..];
    if name.is_empty() || name.len() > 60 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(format!("--isolate=<name> takes 1-60 letters, digits, '-' or '_' (got \"{name}\")"));
    }
    if rest.iter().any(|a| a.starts_with("-s=")) {
        return Err("Pass --isolate=<name> or -s=<session>, not both.".into());
    }
    rest.push(format!("-s=iso_{name}"));
    Ok(rest)
}

/// The CLI's options without a value (editor-input.ts BOOLEAN_OPTIONS).
const BOOLEAN_OPTIONS: [&str; 35] = [
    "headed", "mobile", "persistent", "no-tab-group", "close-tabs", "submit", "boxes", "all", "clear", "full-page", "hires", "omit-background",
    "httpOnly", "secure", "static", "global", "with-deps", "dry-run", "list", "force", "only-shell", "no-shell", "cursor", "annotate", "kill", "hide", "help", "json", "raw", "version", "keep-tabs",
    "fg", "foreground", "bg", "background",
];

/// `/^--?[^-]/`
fn is_option(word: &str) -> bool {
    let rest = word.strip_prefix("--").or_else(|| word.strip_prefix('-'));
    rest.is_some_and(|r| !r.is_empty() && !r.starts_with('-'))
}

/// `isOption(word)`: `-100` and `-.5` are words, the CLI's short options are letters.
fn is_flag(word: &str) -> bool {
    (word.len() > 2 && word.starts_with("--")) || (word.starts_with('-') && word.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic))
}

/// `takesNext(option, next)`: whether the CLI takes `next` for the option's value.
fn takes_next(option: &str, next: Option<&String>) -> bool {
    if !is_flag(option) || option.contains('=') || (option.starts_with("--no-") && option.len() > 5) {
        return false;
    }
    let Some(next) = next.filter(|n| n.as_str() != "--" && !is_option(n)) else { return false };
    match option.strip_prefix("--") {
        None if option == "-g" => next == "true" || next == "false",
        Some(name) if BOOLEAN_OPTIONS.contains(&name) => next == "true" || next == "false",
        _ => true,
    }
}

/// `wordIndex(argv, from)`: the first word that is neither an option nor an option's value.
fn word_index(args: &[String], from: usize) -> Option<usize> {
    let mut i = from;
    while i < args.len() {
        if args[i] == "--" {
            return (i + 1 < args.len()).then_some(i + 1);
        }
        if !is_flag(&args[i]) {
            return Some(i);
        }
        i += if takes_next(&args[i], args.get(i + 1)) { 2 } else { 1 };
    }
    None
}

/// The options a command has that moves to the front (editor-input.ts MOVES);
/// `Some(true)`: with a value.
fn moves(command: &str, option: &str) -> Option<bool> {
    match (command, option) {
        ("open" | "goto" | "tab-new" | "tab-select" | "tabs" | "focus" | "close", "raw" | "json") => Some(false),
        ("open" | "goto" | "tab-new" | "tab-select", "fg" | "foreground" | "bg" | "background") => Some(false),
        ("open", "headed" | "mobile" | "persistent") | ("close", "keep-tabs") => Some(false),
        ("open", "browser" | "config" | "device" | "idle-timeout" | "profile") | ("open" | "goto", "wait" | "timeout") => Some(true),
        _ => None,
    }
}

/// `wantsFile(argv)`: whether a command failed when its file didn't arrive.
/// After any other (`click`, `open`) the action is done.
pub fn wants_file(args: &[String]) -> bool {
    // A word that starts like a session option but isn't one goes to the CLI, which refuses it.
    let own: Vec<String> = args.iter().filter(|a| !a.starts_with("-s=")).cloned().collect();
    let word = word_index(&own, 0).map(|at| own[at].as_str());
    matches!(word, Some("screenshot" | "snapshot" | "pdf" | "record" | "read-headers" | "state-save" | "tracing-stop" | "video-stop"))
        || args.iter().any(|a| a == "--filename" || a.starts_with("--filename="))
}

/// `commandFirst(argv)`: `--raw close` -> `close --raw`, for the commands
/// rech acts on by their first word, and only when the command has every option
/// in front of it. A session option in front stays there.
pub fn command_first(args: &[String]) -> Vec<String> {
    let as_is = || args.to_vec();
    let lead = args.iter().take_while(|arg| arg.starts_with("-s=")).count();
    let Some(at) = word_index(args, lead).filter(|&at| at > lead) else { return as_is() };
    let command = args[at].as_str();
    // `onlyPrints` and `namesCliSession`.
    let stays = |a: &String| matches!(a.as_str(), "--help" | "-h" | "--version" | "-v" | "-s" | "--session") || a.starts_with("--session=");
    if !matches!(command, "open" | "goto" | "tab-new" | "tab-select" | "tabs" | "focus" | "close") || args.iter().take_while(|a| *a != "--").any(stays) {
        return as_is();
    }
    let mut i = lead;
    while i < at {
        if !args[i].starts_with("-s=") {
            let Some(option) = args[i].strip_prefix("--") else { return as_is() };
            let (name, value) = option.split_once('=').map_or((option, false), |(name, _)| (name, true));
            let (name, no) = name.strip_prefix("no-").map_or((name, false), |name| (name, true));
            let next = takes_next(&args[i], args.get(i + 1));
            match moves(command, name) {
                Some(true) if !no && (value || next) => {}
                Some(false) if !value && !next => {}
                _ => return as_is(),
            }
            i += usize::from(next);
        }
        i += 1;
    }
    let mut out = args[..lead].to_vec();
    out.push(args[at].clone());
    out.extend_from_slice(&args[lead..at]);
    out.extend_from_slice(&args[at + 1..]);
    out
}

/// `operandIndex(argv)`: a command's first operand (the address of `open`),
/// skipping options and their values.
pub fn operand_index(args: &[String]) -> Option<usize> {
    word_index(args, 1)
}

pub fn normalize_command_args(args: &[String]) -> Vec<String> {
    let mut all = command_first(args);
    let lead = all.iter().take_while(|a| a.starts_with("-s=")).count();
    let mut normalized = all.split_off(lead);
    // `-s=a list` stays the CLI's own list.
    if lead == 0 && matches!(normalized.first().map(String::as_str), Some("tabs" | "list")) {
        normalized[0] = "tab-list".into();
    }
    if matches!(normalized.first().map(String::as_str), Some("open" | "goto" | "tab-new")) {
        if let Some(i) = operand_index(&normalized) {
            normalized[i] = with_default_scheme(&normalized[i]);
        }
    }
    all.append(&mut normalized);
    all
}

fn is_letter(c: u8) -> bool {
    c.is_ascii_alphabetic()
}

/// `withDefaultScheme(target)`.
pub fn with_default_scheme(target: &str) -> String {
    let b = target.as_bytes();
    // /^[./\\~]/ and /^[a-z]:[\\/]/i: a file path.
    if matches!(b.first(), Some(b'.' | b'/' | b'\\' | b'~')) || (b.len() >= 3 && is_letter(b[0]) && b[1] == b':' && matches!(b[2], b'\\' | b'/')) {
        return target.to_string();
    }
    // /^[a-z][a-z0-9+.-]*:/i
    let scheme = b.first().is_some_and(|&c| is_letter(c)) && {
        let end = b.iter().position(|&c| !(c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-'))).unwrap_or(b.len());
        b.get(end) == Some(&b':')
    };
    // /^[^/:]+:\d+(\/|$|[?#])/
    let host_port = {
        let end = b.iter().position(|&c| c == b'/' || c == b':').unwrap_or(b.len());
        end > 0 && b.get(end) == Some(&b':') && {
            let digits = b[end + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            digits > 0 && matches!(b.get(end + 1 + digits), None | Some(b'/' | b'?' | b'#'))
        }
    };
    if scheme && !host_port {
        return target.to_string();
    }
    // /^(\[[^\]]*\]|[^/:?#]*)/, lowercased.
    let host: &str = if b.first() == Some(&b'[') && target[1..].contains(']') {
        &target[..target[1..].find(']').map_or(0, |i| i + 2)]
    } else {
        let end = target.find(['/', ':', '?', '#']).unwrap_or(target.len());
        &target[..end]
    };
    let lower = lossy(&lower_for_ascii(&units(host)));
    let loopback = lower == "localhost" || lower == "[::1]" || is_127(&lower);
    if loopback {
        format!("http://{target}")
    } else {
        format!("https://{target}")
    }
}

/// `/^127(\.\d{1,3}){3}$/`.
fn is_127(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts[0] == "127" && parts[1..].iter().all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|c| c.is_ascii_digit()))
}

/// Parse editor arguments before forwarding. An explicit -- protects option-shaped data all the
/// way to the browser. Unrelated browser commands retain their original argv.
pub fn editor_wire(argv: &[String]) -> Result<Vec<String>, ()> {
    use clap::{Arg, ArgAction, Command};
    let mut args = Vec::new();
    let mut sessions = Vec::new();
    let mut literal = false;
    for item in argv {
        if item == "--" { literal = true; }
        if !literal && item.strip_prefix("-s=").is_some_and(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) {
            sessions.push(item.clone());
        } else {
            args.push(item.clone());
        }
    }
    let Some(cmd) = args.first().map(String::as_str) else { return Ok(argv.to_vec()) };
    if !matches!(cmd, "type" | "fill" | "paste") { return Ok(argv.to_vec()); }
    let mut protected = false;
    let input = args.iter().skip(1).map(|a| {
        if a == "--" { protected = true; }
        // Use an internal prefix for literal leading-dash Markdown, just as the TS parser does.
        if a.starts_with('\u{1}') || (!protected && (a == "-" || a.strip_prefix('-').is_some_and(|v| v.starts_with(char::is_whitespace)))) {
            format!("\u{1}{a}")
        } else { a.clone() }
    });
    let flag = if cmd == "paste" { "markdown" } else { "submit" };
    let matches = Command::new("editor").no_binary_name(true).disable_help_flag(true).disable_version_flag(true)
        .arg(Arg::new(flag).long(flag).action(ArgAction::SetTrue))
        .arg(Arg::new("values").required(true).num_args(if cmd == "fill" { 2 } else { 1 }))
        .try_get_matches_from(input).map_err(|_| ())?;
    let values: Vec<String> = matches.get_many::<String>("values").ok_or(())?
        .map(|s| s.strip_prefix('\u{1}').unwrap_or(s).to_string()).collect();
    sessions.push(cmd.to_string());
    if matches.get_flag(flag) { sessions.push(format!("--{flag}")); }
    if values.iter().any(|s| s.starts_with('-')) { sessions.push("--".into()); }
    sessions.extend(values);
    Ok(sessions)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn editor_preserves_options_and_literal_text() {
        assert_eq!(editor_wire(&v(&["-s=qa","type","- Markdown"])), Ok(v(&["-s=qa","type","--","- Markdown"])));
        assert_eq!(editor_wire(&v(&["fill","ref","--","-s=literal"])), Ok(v(&["fill","--","ref","-s=literal"])));
        assert!(editor_wire(&v(&["type","--wrong","text"])).is_err());
        assert_eq!(editor_wire(&v(&["paste","--markdown","42"])), Ok(v(&["paste","--markdown","42"])));
    }

    #[test]
    fn commands_for_a_file() {
        for (args, want) in [(&["screenshot"][..], true), (&["-s=a", "--raw", "snapshot"], true), (&["--raw", "-s=a", "pdf"], true), (&["read-headers", "--seconds=5"], true), (&["read-cookie"], false), (&["eval", "1", "--filename=x"], true), (&["click", "snapshot"], false), (&["--wait", "snapshot", "eval"], false), (&["open", "x.com"], false), (&["--", "pdf"], true), (&[], false)] {
            assert_eq!(wants_file(&v(args)), want, "{args:?}");
        }
    }

    #[test]
    fn options_and_words() {
        assert_eq!(operand_index(&v(&["mousewheel", "-100", "0"])), Some(1));
        assert_eq!(operand_index(&v(&["mousewheel", "--raw", "-.5"])), Some(2));
        assert_eq!(word_index(&v(&["-g", "snapshot"]), 0), Some(1));
        assert_eq!(command_first(&v(&["-1", "close"])), v(&["-1", "close"]));
        assert_eq!(command_first(&v(&["--mobile", "open", "https://a.test"])), v(&["open", "--mobile", "https://a.test"]));
        assert_eq!(command_first(&v(&["--device", "iPhone 15", "open", "x"])), v(&["open", "--device", "iPhone 15", "x"]));
    }

    #[test]
    fn schemes() {
        for (t, want) in [("hello.com", "https://hello.com"), ("localhost:3000", "http://localhost:3000"), ("https://x", "https://x"), ("./a", "./a"), ("c:\\x", "c:\\x"), ("about:blank", "about:blank"), ("x:80/a", "https://x:80/a"), ("127.0.0.1", "http://127.0.0.1"), ("[::1]:5", "http://[::1]:5"), ("LOCALHOST", "http://LOCALHOST"), ("[x", "https://[x")] {
            assert_eq!(with_default_scheme(t), want, "{t}");
        }
        assert_eq!(normalize_command_args(&v(&["open", "--profile", "p", "x.com"])), v(&["open", "--profile", "p", "https://x.com"]));
        assert_eq!(normalize_command_args(&v(&["open", "--headed", "x.com"])), v(&["open", "--headed", "https://x.com"]));
        assert_eq!(normalize_command_args(&v(&["tabs"])), v(&["tab-list"]));
    }

    #[test]
    fn flags() {
        assert_eq!(separator_index(&v(&["--profile", "x", "pw", "a"])), Some(2));
        assert_eq!(separator_index(&v(&["open", "--"])), None);
        assert_eq!(extract_global_profile(&v(&["--profile=a", "--x", "--profile", "b", "open"])), Ok((v(&["--x", "open"]), Some("b".into()))));
        assert!(extract_global_profile(&v(&["--profile"])).is_err());
        assert_eq!(apply_isolate(&v(&["open", "--isolate=n"]), String::new), Ok(v(&["open", "-s=iso_n"])));
        assert_eq!(apply_isolate(&v(&["--isolated", "open"]), || "ab".into()), Ok(v(&["open", "-s=iso-ab"])));
        assert!(apply_isolate(&v(&["--isolate=", "open"]), String::new).is_err());
    }
}
