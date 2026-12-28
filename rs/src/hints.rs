//! The regular expressions run() applies to a command's output, matched by
//! hand on UTF-16 code units, with JavaScript's meaning of `^` and `$` under
//! `m` (line terminators \n, \r, U+2028, U+2029), of `\s` and `\w` (ASCII
//! without `u`), and of `i` without `u` (ASCII letters only).

use crate::jsstr::{ascii_ci_at, ascii_ci_find, find, is_line_terminator, is_space, lower_for_ascii, units};

/// rechrome.ts RECH_COMMANDS, in its order.
pub const RECH_COMMANDS: [&str; 22] = ["serve", "status", "listener", "listeners", "profile", "profiles", "share", "connect", "session", "sessions", "signal", "bridge", "client-daemon", "setup", "tray", "provision-profile", "uninstall", "ui", "admin", "upgrade", "computer", "computers"];

fn line_start(text: &[u16], at: usize) -> bool {
    at == 0 || is_line_terminator(text[at - 1])
}

/// `/^Unknown command: (\S+)/m`, the group.
fn unknown_command(text: &[u16]) -> Option<&[u16]> {
    let lead = units("Unknown command: ");
    let mut from = 0;
    while let Some(at) = find(text, &lead, from) {
        from = at + 1;
        if !line_start(text, at) {
            continue;
        }
        let start = at + lead.len();
        let end = text[start..].iter().position(|&u| is_space(u)).map_or(text.len(), |i| start + i);
        if end > start {
            return Some(&text[start..end]);
        }
    }
    None
}

/// `[...output.matchAll(/^ {2}([a-z][a-z0-9-]+) /gm)].map(m => m[1])`.
fn browser_commands(text: &[u16]) -> Vec<Vec<u16>> {
    let lower = |u: u16| (0x61..=0x7A).contains(&u);
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() {
        if line_start(text, at) && text.len() > at + 3 && text[at] == 0x20 && text[at + 1] == 0x20 && lower(text[at + 2]) {
            let start = at + 2;
            let mut end = start + 1;
            while end < text.len() && (lower(text[end]) || (0x30..=0x39).contains(&text[end]) || text[end] == 0x2D) {
                end += 1;
            }
            if end > start + 1 && end < text.len() && text[end] == 0x20 {
                out.push(text[start..end].to_vec());
                at = end + 1;
                continue;
            }
        }
        at += 1;
    }
    out
}

/// editDistance, over UTF-16 code units.
fn edit_distance(a: &[u16], b: &[u16]) -> usize {
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut diagonal = row[0];
        row[0] = i;
        for j in 1..=b.len() {
            let above = row[j];
            row[j] = (row[j] + 1).min(row[j - 1] + 1).min(diagonal + usize::from(a[i - 1] != b[j - 1]));
            diagonal = above;
        }
    }
    row[b.len()]
}

/// `unknownCommandHint(output)`.
pub fn unknown_command_hint(output: &[u16]) -> Option<Vec<u16>> {
    let unknown = unknown_command(output)?;
    let mut candidates: Vec<Vec<u16>> = Vec::new();
    for c in RECH_COMMANDS.iter().map(|c| units(c)).chain(["audio", "focus"].into_iter().map(units)).chain(browser_commands(output)) {
        if !candidates.contains(&c) {
            candidates.push(c);
        }
    }
    let lowered = lower_for_ascii(unknown);
    let mut best: Option<(usize, &Vec<u16>)> = None;
    for c in &candidates {
        let d = edit_distance(&lowered, c);
        if best.is_none_or(|(bd, _)| d < bd) {
            best = Some((d, c));
        }
    }
    let threshold = (unknown.len() / 3).max(1);
    let best = best.filter(|(d, _)| *d <= threshold).map(|(_, c)| c);
    let mut out = units("rech: unknown command \"");
    out.extend_from_slice(unknown);
    out.extend(units("\"."));
    if let Some(best) = best {
        out.extend(units(" Did you mean \""));
        out.extend_from_slice(best);
        out.extend(units("\"?"));
    }
    out.extend(units("\n  rech --help       rechrome commands (setup, status, profile, share, connect, listener…)\n  rech pw --help    browser commands (open, click, screenshot…)"));
    Some(out)
}

fn is_word(u: u16) -> bool {
    u < 0x80 && ((u as u8).is_ascii_alphanumeric() || u == 0x5F)
}

/// `/^(?:the )?browser '[^'\r\n]*' is not open\b/im.test(text)`.
pub fn missing_session(text: &[u16]) -> bool {
    let at_browser = |at: usize| -> bool {
        if !ascii_ci_at(text, at, "browser '") {
            return false;
        }
        let mut i = at + 9;
        while i < text.len() && text[i] != 0x27 && text[i] != 0x0D && text[i] != 0x0A {
            i += 1;
        }
        if !ascii_ci_at(text, i, "' is not open") {
            return false;
        }
        let end = i + 13;
        end == text.len() || !is_word(text[end])
    };
    (0..text.len()).any(|at| line_start(text, at) && (at_browser(at) || (ascii_ci_at(text, at, "the ") && at_browser(at + 4))))
}

/// `[ \t]+open \[params\][ \t]*(?:\r?\n|$)` at `at` (with `$` under `m`): the
/// end of the match.
fn open_params_tail(text: &[u16], at: usize) -> Option<usize> {
    let blank = |u: u16| u == 0x20 || u == 0x09;
    let mut i = at;
    while i < text.len() && blank(text[i]) {
        i += 1;
    }
    if i == at {
        return None;
    }
    let lit = units("open [params]");
    if text.get(i..i + lit.len()) != Some(&lit[..]) {
        return None;
    }
    i += lit.len();
    while i < text.len() && blank(text[i]) {
        i += 1;
    }
    if text.get(i..i + 2) == Some(&[0x0D, 0x0A]) {
        return Some(i + 2);
    }
    if text.get(i) == Some(&0x0A) {
        return Some(i + 1);
    }
    if i == text.len() || is_line_terminator(text[i]) {
        return Some(i);
    }
    None
}

/// `/^[ \t]*playwright-cli(?:[ \t]+-s=[^\r\n]+)?[ \t]+open \[params\][ \t]*(?:\r?\n|$)/gm` at `at`.
fn vendor_suggestion_at(text: &[u16], at: usize) -> Option<usize> {
    let blank = |u: u16| u == 0x20 || u == 0x09;
    let mut i = at;
    while i < text.len() && blank(text[i]) {
        i += 1;
    }
    let lit = units("playwright-cli");
    if text.get(i..i + lit.len()) != Some(&lit[..]) {
        return None;
    }
    i += lit.len();
    // The optional group, greedy: [ \t]+-s= then [^\r\n]+ as long as it goes,
    // giving back one unit at a time until the rest matches.
    let mut j = i;
    while j < text.len() && blank(text[j]) {
        j += 1;
    }
    if j > i && text.get(j..j + 3) == Some(&[0x2D, 0x73, 0x3D]) {
        let start = j + 3;
        let mut end = start;
        while end < text.len() && text[end] != 0x0D && text[end] != 0x0A {
            end += 1;
        }
        let mut q = end;
        while q > start {
            if let Some(m) = open_params_tail(text, q) {
                return Some(m);
            }
            q -= 1;
        }
    }
    open_params_tail(text, i)
}

/// `text.replace(vendorSuggestion, "")`.
pub fn remove_vendor_suggestion(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    let mut copied = 0;
    while at <= text.len() {
        if line_start(text, at) {
            if let Some(end) = vendor_suggestion_at(text, at) {
                out.extend_from_slice(&text[copied..at]);
                copied = end;
                at = if end > at { end } else { at + 1 };
                continue;
            }
        }
        at += 1;
    }
    out.extend_from_slice(&text[copied.min(text.len())..]);
    out
}

/// `/reload the .*extension/i.test(text)`.
pub fn reload_the_extension(text: &[u16]) -> bool {
    let mut from = 0;
    while let Some(at) = ascii_ci_find(text, "reload the ", from) {
        from = at + 1;
        let mut i = at + 11;
        loop {
            if ascii_ci_at(text, i, "extension") {
                return true;
            }
            if i >= text.len() || is_line_terminator(text[i]) {
                break;
            }
            i += 1;
        }
    }
    false
}

/// `/Extension connection timeout/i.test(text)`.
pub fn extension_timeout_ci(text: &[u16]) -> bool {
    ascii_ci_find(text, "Extension connection timeout", 0).is_some()
}

/// The hint's `hintArg(value, placeholder)`.
pub fn hint_arg(value: &str, placeholder: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '+' | '-');
    if !value.is_empty() && value.chars().all(plain) {
        return value.to_string();
    }
    if !value.is_empty() && value.chars().all(|c| plain(c) || c == ' ') {
        return format!("\"{value}\"");
    }
    placeholder.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jsstr::lossy;

    fn hint(text: &str) -> Option<String> {
        unknown_command_hint(&units(text)).map(|u| lossy(&u))
    }

    #[test]
    fn hints() {
        assert_eq!(hint("x\nUnknown command: clik\n  click <ref> \n").unwrap().lines().next(), Some("rech: unknown command \"clik\". Did you mean \"click\"?"));
        assert_eq!(hint("Unknown command: zzzzzzzz").unwrap().lines().next(), Some("rech: unknown command \"zzzzzzzz\"."));
        assert_eq!(hint("Unknown command:  x"), None);
        assert!(missing_session(&units("x\nThe browser 'a' is NOT open.")));
        assert!(!missing_session(&units("browser 'a' is not opened")));
        assert_eq!(lossy(&remove_vendor_suggestion(&units("a\n  playwright-cli -s=x open [params]\nb\nplaywright-cli open [params]"))), "a\nb\n");
        assert_eq!(lossy(&remove_vendor_suggestion(&units("playwright-cli -s=a open [params] open [params]\r\nz"))), "z");
        assert!(reload_the_extension(&units("please Reload the Bridge Extension")));
        assert!(!reload_the_extension(&units("reload the\nextension")));
        assert_eq!(hint_arg("a b", "<p>"), "\"a b\"");
        assert_eq!(hint_arg("a'b", "<p>"), "<p>");
    }
}
