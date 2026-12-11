//! Where rechrome.ts takes its settings from: the inherited environment, then
//! for each directory from the current one up to `/` its
//! `.rechrome/.env.local` and its `.env.local`, then `~/.rechrome/.env.local`
//! (loadNearestEnv). The first to set a key wins. The gate has already handed
//! back every invocation where bun itself loaded `.env` files, so every
//! inherited key counts as inherited (bunAutoloadedKeys finds none).

use std::collections::HashMap;
use std::path::Path;

use crate::js_fallback::HandBack;
use crate::jsstr::{is_line_terminator, is_space, lossy, trim, units};

/// `process.env` after loadNearestEnv.
#[derive(Clone, Debug, Default)]
pub struct Env {
    pub vars: HashMap<String, String>,
    /// Keys a file set, in the order they were set.
    pub from_files: Vec<String>,
}

impl Env {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.vars.get(key).map(String::as_str)
    }

    /// `process.env[key]` as a condition: set and not empty.
    pub fn truthy(&self, key: &str) -> Option<&str> {
        self.get(key).filter(|v| !v.is_empty())
    }
}

/// One line of an env file as the loader's regex reads it:
/// `/^\s*([^#=\s][^#=]*?)\s*=\s*(.*?)\s*$/`.
pub fn parse_line(line: &[u16]) -> Option<(Vec<u16>, Vec<u16>)> {
    let start = line.iter().position(|&u| !is_space(u))?;
    let first = line[start];
    if first == u16::from(b'#') || first == u16::from(b'=') {
        return None;
    }
    let eq = start + line[start..].iter().position(|&u| u == u16::from(b'='))?;
    if line[start..eq].contains(&u16::from(b'#')) {
        return None;
    }
    let mut key_end = eq;
    while key_end > start + 1 && is_space(line[key_end - 1]) {
        key_end -= 1;
    }
    let value = trim(&line[eq + 1..]);
    if value.iter().any(|&u| is_line_terminator(u)) {
        return None;
    }
    Some((line[start..key_end].to_vec(), value.to_vec()))
}

/// `value.replace(/^["']|["']$/g, "")`.
pub fn unquote(value: &[u16]) -> Vec<u16> {
    let quote = |u: u16| u == u16::from(b'"') || u == u16::from(b'\'');
    let mut v = value;
    if v.first().is_some_and(|&u| quote(u)) {
        v = &v[1..];
    }
    if v.last().is_some_and(|&u| quote(u)) {
        v = &v[..v.len() - 1];
    }
    v.to_vec()
}

/// The text of an env file as `Bun.file(path).text().catch(() => "")` gives
/// it, or `HandBack` where bun's decoding is not reproduced, and for
/// anything at `path` that is not a regular file (a FIFO, a device, a
/// directory), before it is opened.
fn read_env_file(path: &Path) -> Result<String, HandBack> {
    let Some(bytes) = crate::gate::read_regular(path)? else { return Ok(String::new()) };
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Err(HandBack);
    }
    String::from_utf8(bytes).map_err(|_| HandBack)
}

/// The variables the binary reads from `process.env`. On Windows, where a
/// variable's name is matched in any letters, a name that is one of these
/// in other letters (`rechrome_url`) goes back to the JavaScript: what bun
/// makes of it is not reproduced.
#[cfg_attr(not(windows), allow(dead_code))]
pub const READ_NAMES: [&str; 8] = ["RECHROME_URL", "RECH_IDENTITY", "RECH_REDACT", "RECHROME_PROFILE", "PLAYWRIGHT_MCP_PROFILE_DIRECTORY", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_SANDBOX", "RECH_NO_CLIENT_DAEMON"];

/// On Windows, the names of the environment (inherited, then from files):
/// handed back where two of them are one variable for Windows (they differ
/// only in letter case), where one is not ASCII (Windows compares those by
/// rules not reproduced here), or where one spells a name the binary reads
/// in other letters. What is left reads the same in any letters.
#[derive(Default)]
struct Names {
    #[cfg(windows)]
    seen: std::collections::HashMap<String, String>,
}

impl Names {
    #[cfg(windows)]
    fn add(&mut self, name: &str) -> Result<(), HandBack> {
        if !name.is_ascii() {
            return Err(HandBack);
        }
        let upper = name.to_ascii_uppercase();
        if upper != name && READ_NAMES.contains(&upper.as_str()) {
            return Err(HandBack);
        }
        match self.seen.get(&upper) {
            Some(earlier) if earlier != name => Err(HandBack),
            _ => {
                self.seen.insert(upper, name.to_string());
                Ok(())
            }
        }
    }

    #[cfg(not(windows))]
    fn add(&mut self, _name: &str) -> Result<(), HandBack> {
        Ok(())
    }
}

pub fn load(cwd: &str, home: &str) -> Result<Env, HandBack> {
    let mut env = Env::default();
    let mut names = Names::default();
    for (name, value) in std::env::vars_os() {
        let (Ok(name), Ok(value)) = (name.into_string(), value.into_string()) else { return Err(HandBack) };
        // Windows' own per-drive working directories (`=C:`) are not variables.
        if cfg!(windows) && name.starts_with('=') {
            continue;
        }
        names.add(&name)?;
        env.vars.insert(name, value);
    }
    let mut files: Vec<String> = Vec::new();
    let mut dir = Path::new(cwd);
    loop {
        let d = dir.to_str().ok_or(HandBack)?;
        files.push(join(&join(d, ".rechrome"), ".env.local"));
        files.push(join(d, ".env.local"));
        match dir.parent() {
            Some(parent) => dir = parent,
            None => break,
        }
    }
    files.push(join(&join(home, ".rechrome"), ".env.local"));
    for file in files {
        let text = read_env_file(Path::new(&file))?;
        for line in text.split('\n') {
            let Some((key, value)) = parse_line(&units(line)) else { continue };
            let key = lossy(&key);
            if env.vars.contains_key(&key) {
                continue;
            }
            names.add(&key)?;
            let value = lossy(&unquote(&value));
            if key.contains('\0') || value.contains('\0') {
                return Err(HandBack);
            }
            env.from_files.push(key.clone());
            env.vars.insert(key, value);
        }
    }
    Ok(env)
}

/// `path.join(a, b)` for an absolute, normalized `a` and a plain name `b`
/// (on Windows `path.win32.join`, for any `a`).
pub fn join(a: &str, b: &str) -> String {
    if cfg!(windows) {
        return crate::winpath::join(a, b);
    }
    if a.ends_with('/') {
        format!("{a}{b}")
    } else {
        format!("{a}/{b}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(text: &str) -> Option<(String, String)> {
        parse_line(&units(text)).map(|(k, v)| (lossy(&k), lossy(&v)))
    }

    #[test]
    fn lines_as_the_regex_reads_them() {
        assert_eq!(line("A=1"), Some(("A".into(), "1".into())));
        assert_eq!(line("  A b  =  x y \r"), Some(("A b".into(), "x y".into())));
        assert_eq!(line("#A=1"), None);
        assert_eq!(line("=1"), None);
        assert_eq!(line("A#=1"), None);
        assert_eq!(line("A=1#x"), Some(("A".into(), "1#x".into())));
        assert_eq!(line("A=a\rb"), None);
        assert_eq!(line("A=a\u{2028}"), Some(("A".into(), "a".into())));
        assert_eq!(line("A=\u{2028}a"), Some(("A".into(), "a".into())));
        assert_eq!(line("A"), None);
        assert_eq!(line("\u{feff}A=1"), Some(("A".into(), "1".into())));
        assert_eq!(line("A\r=1"), Some(("A".into(), "1".into())));
        assert_eq!(line("A=b=c"), Some(("A".into(), "b=c".into())));
        assert_eq!(lossy(&unquote(&units("\"x'"))), "x");
        assert_eq!(lossy(&unquote(&units("\""))), "");
        assert_eq!(lossy(&unquote(&units("''x"))), "'x");
    }
}
