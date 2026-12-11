//! rechrome.ts scrubs a command's stdout and stderr with redact.ts unless
//! RECH_REDACT is "0". The binary does not carry the 224 rules. It checks,
//! for each rule, a condition the rule needs before it can match anything;
//! where none holds, `redact(text).text` is `text` (findSecrets finds
//! nothing and redact returns its input), so the text is passed on as it is.
//! Otherwise the strings go to redact-stdio.ts, which runs the same redact.ts
//! under the same bun, and its answer is used.
//!
//! The conditions (each a superset of what its rule can match):
//! - a gitleaks rule: one of its keywords in `text.toLowerCase()`. The
//!   keywords are ASCII, and the only code points whose lower case holds
//!   ASCII are listed in `unicode_gen.rs` (U+0130, U+212A): with either in the
//!   text the helper runs; without, the ASCII lower case finds the same.
//! - url-secret-param: `[?&]<name>=`, ASCII letters in any case (a regex
//!   with `i` but not `u` folds no other code point into ASCII).
//! - sk-key: `sk-`.
//! - otp-code: code, otp, pin or passcode in any ASCII case, or one of its
//!   Japanese words, and six ASCII digits in a row.
//!
//! rs/gen/redact-gate.ts --check fails when the rules change.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::json::{self, Value};
use crate::jsstr::{ascii_ci_find, contains, find, js_units, quote_ascii, units};
use crate::redact_gen::{GITLEAKS_KEYWORDS, OWN_RULES};
use crate::unicode_gen::LOWER_SPECIAL;

const URL_PARAMS: [&str; 12] = ["access_token", "token", "key", "api_key", "apikey", "secret", "client_secret", "password", "passwd", "pwd", "sig", "signature"];
const OTP_WORDS: [&str; 4] = ["code", "otp", "pin", "passcode"];
const OTP_WORDS_JA: [&str; 4] = ["\u{30B3}\u{30FC}\u{30C9}", "\u{8A8D}\u{8A3C}", "\u{78BA}\u{8A8D}\u{756A}\u{53F7}", "\u{30EF}\u{30F3}\u{30BF}\u{30A4}\u{30E0}"];

/// Can any rule of redact.ts change `text`?
pub fn may_redact(text: &[u16]) -> bool {
    // Written for the three rules of OWN_RULES listed in redact_gen.rs.
    const _: () = assert!(OWN_RULES == 3);
    if text.is_empty() {
        return false;
    }
    // A code point whose lower case holds ASCII: let redact.ts decide.
    let special: Vec<Vec<u16>> = LOWER_SPECIAL.iter().filter(|(_, lower)| lower.iter().any(|&u| u < 0x80)).map(|(cp, _)| units(&char::from_u32(*cp).map(String::from).unwrap_or_default())).collect();
    if special.iter().any(|s| find(text, s, 0).is_some()) {
        return true;
    }
    let lower: Vec<u16> = text.iter().map(|&u| if u < 0x80 { u16::from((u as u8).to_ascii_lowercase()) } else { u }).collect();
    if GITLEAKS_KEYWORDS.iter().any(|k| contains(&lower, k)) {
        return true;
    }
    if contains(text, "sk-") {
        return true;
    }
    for name in URL_PARAMS {
        for lead in ["?", "&"] {
            if ascii_ci_find(text, &format!("{lead}{name}="), 0).is_some() {
                return true;
            }
        }
    }
    let word = OTP_WORDS.iter().any(|w| ascii_ci_find(text, w, 0).is_some()) || OTP_WORDS_JA.iter().any(|w| contains(text, w));
    let six_digits = text.windows(6).any(|w| w.iter().all(|&u| (0x30..=0x39).contains(&u)));
    word && six_digits
}

/// Finds `bun` as the command's `#!/usr/bin/env bun` line would: on PATH.
/// On Windows as the hand-back starts it (js_fallback's find_program): in
/// each directory of PATH, with each extension of PATHEXT a program can be
/// started from (.com, .exe, .bat, .cmd), in small letters.
pub fn find_bun() -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    #[cfg(windows)]
    {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".to_string());
        let extensions: Vec<String> = pathext.split(';').filter(|ext| [".com", ".exe", ".bat", ".cmd"].iter().any(|known| ext.eq_ignore_ascii_case(known))).map(str::to_ascii_lowercase).collect();
        return std::env::split_paths(&path).filter(|dir| !dir.as_os_str().is_empty()).find_map(|dir| extensions.iter().map(|ext| dir.join(format!("bun{ext}"))).find(|file| file.is_file()));
    }
    #[cfg(not(windows))]
    std::env::split_paths(&path).map(|dir| dir.join("bun")).find(|file| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            file.is_file()
        }
    })
}

/// `redact(s).text` (with its try/catch) for each string, by redact-stdio.ts
/// in the package; `None` if the helper fails.
pub fn redact_all(bun: &Path, root: &Path, texts: &[Vec<u16>]) -> Option<Vec<Vec<u16>>> {
    let input = format!("[{}]", texts.iter().map(|t| quote_ascii(t)).collect::<Vec<_>>().join(","));
    let mut command = Command::new(bun);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window for the helper.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .arg("--no-env-file")
        .arg(root.join("redact-stdio.ts"))
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()).is_ok());
    let output = child.wait_with_output().ok()?;
    if !writer.join().ok()? || !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let value = json::parse(&text)?;
    let Value::Arr(items) = &value else { return None };
    if items.len() != texts.len() {
        return None;
    }
    items.iter().map(|v| if let Value::Str(s) = v { Some(js_units(s)) } else { None }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_passes_unchanged() {
        for clean in ["", "ok\n", "Clicked\n", "- button [ref=e5]\n", "1234567 apples", "open\n"] {
            assert!(!may_redact(&units(clean)), "{clean:?}");
        }
        for maybe in ["the key", "x?TOKEN=abcdefgh", "sk-", "Code: 123456", "\u{78BA}\u{8A8D}\u{756A}\u{53F7} 123456", "\u{212A}", "API", "a=b&Pwd=1"] {
            assert!(may_redact(&units(maybe)), "{maybe:?}");
        }
    }
}
