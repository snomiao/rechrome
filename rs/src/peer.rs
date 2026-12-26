//! Which rechrome the daemon runs: peer-version.ts, as far as a browser
//! command the binary answers needs it. Its POST /run carries this rech's
//! version and protocol, and the daemon's answer may carry the daemon's; when
//! they differ, the CLI says so once, and how to bring them in line
//! (rechrome.ts noteDaemonVersion, sayOnce). The binary only ever talks to a
//! daemon on another machine (client.rs), so only those words are here.

use std::path::Path;

use crate::json::Value;

/// peer-version.ts PROTOCOL.
pub const PROTOCOL: u64 = 1;

/// peer-version.ts PeerVersion.
#[derive(Debug, Default, PartialEq)]
pub struct PeerVersion {
    pub version: Option<String>,
    pub protocol: Option<u64>,
}

/// `/^[0-9A-Za-z.+-]{1,64}$/`.
fn version_text(text: &str) -> bool {
    !text.is_empty() && text.len() <= 64 && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
}

fn version_at(message: &Value, key: &str) -> Option<String> {
    match message.get(key) {
        Some(Value::Str(s)) if s.lone.is_none() && version_text(&s.text) => Some(s.text.clone()),
        _ => None,
    }
}

/// Whether an older daemon starts a version at least as new as `ours` by
/// itself, at its next quiet moment (serve.ts restartWhenQuiet).
pub fn restarts_into(answer: &Value, daemon: &PeerVersion, ours: &str) -> bool {
    version_order(daemon, ours) < 0 && version_at(answer, "restarts").and_then(|next| compare_versions(&next, ours)).is_some_and(|order| order >= 0)
}

/// peerVersionOf(message): the version fields of an answer, where
/// well-formed.
pub fn peer_version_of(message: &Value) -> PeerVersion {
    let Value::Obj(_) = message else { return PeerVersion::default() };
    let version = version_at(message, "version");
    // Number.isSafeInteger(protocol) && protocol > 0
    let protocol = match message.get("protocol") {
        Some(Value::Num(n)) if n.is_finite() && n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0 => Some(*n as u64),
        _ => None,
    };
    PeerVersion { version, protocol }
}

fn class(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

/// A released version's parts (RELEASE in peer-version.ts); None for
/// anything else, such as a checkout's 0.0.0-semantically-released.
fn release(version: &str) -> Option<(Vec<&str>, Vec<&str>)> {
    // `(?:\+[0-9A-Za-z.-]+)?$`: the first `+` starts the build, which no
    // other part may hold.
    let main = match version.split_once('+') {
        Some((main, build)) => {
            if build.is_empty() || !build.bytes().all(class) {
                return None;
            }
            main
        }
        None => version,
    };
    // `(?:-([0-9A-Za-z.-]+))?`: the core has no `-`, so the first one starts
    // the pre-release.
    let (core, pre) = match main.split_once('-') {
        Some((core, pre)) => {
            if pre.is_empty() || !pre.bytes().all(class) {
                return None;
            }
            (core, pre.split('.').collect())
        }
        None => (main, Vec::new()),
    };
    let core: Vec<&str> = core.split('.').collect();
    if core.len() != 3 || core.iter().any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    if core.iter().all(|part| *part == "0") {
        return None;
    }
    Some((core, pre))
}

/// Digits compared as the numbers they write, of any length.
fn compare_digits(a: &str, b: &str) -> i32 {
    let strip = |s: &str| -> String {
        let t = s.trim_start_matches('0');
        if t.is_empty() { "0".into() } else { t.into() }
    };
    let (x, y) = (strip(a), strip(b));
    if x.len() != y.len() {
        return if x.len() < y.len() { -1 } else { 1 };
    }
    match x.cmp(&y) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    }
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// compareVersions(a, b): semantic-version order (-1, 0, 1); None when
/// either is not a release.
pub fn compare_versions(a: &str, b: &str) -> Option<i32> {
    let (x_core, x_pre) = release(a)?;
    let (y_core, y_pre) = release(b)?;
    for i in 0..3 {
        let c = compare_digits(x_core[i], y_core[i]);
        if c != 0 {
            return Some(c);
        }
    }
    if x_pre.is_empty() || y_pre.is_empty() {
        return Some(match (x_pre.is_empty(), y_pre.is_empty()) {
            (true, true) => 0,
            (false, true) => -1,
            _ => 1,
        });
    }
    for i in 0..x_pre.len().min(y_pre.len()) {
        let (p, q) = (x_pre[i], y_pre[i]);
        let c = match (digits(p), digits(q)) {
            (true, true) => compare_digits(p, q),
            (true, false) => -1,
            (false, true) => 1,
            _ => match p.cmp(q) {
                std::cmp::Ordering::Less => -1,
                std::cmp::Ordering::Equal => 0,
                std::cmp::Ordering::Greater => 1,
            },
        };
        if c != 0 {
            return Some(c);
        }
    }
    Some(match x_pre.len().cmp(&y_pre.len()) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    })
}

/// versionOrder(peer, ours): -1 older, 1 newer, 0 the same or unknown.
pub fn version_order(peer: &PeerVersion, ours: &str) -> i32 {
    if let Some(p) = peer.protocol.filter(|p| *p != PROTOCOL) {
        return if p < PROTOCOL { -1 } else { 1 };
    }
    peer.version.as_deref().and_then(|v| compare_versions(v, ours)).unwrap_or(0)
}

/// daemonVersionNotice(daemon, ours, { local: false, where }).
pub fn daemon_version_notice(daemon: &PeerVersion, ours: &str, place: &str) -> Option<String> {
    let theirs = daemon.version.as_deref()?;
    let order = version_order(daemon, ours);
    if order == 0 {
        return None;
    }
    let fix = if order > 0 { "Update this rech: rech upgrade." } else { "Ask its owner to update it: rech upgrade, then restart its daemon." };
    let protocols = match daemon.protocol.filter(|p| *p != PROTOCOL) {
        Some(p) => format!(" They speak different protocols ({p} and {PROTOCOL}), so some commands may fail until then."),
        None => String::new(),
    };
    Some(format!("[rech] the rech daemon {place} runs rechrome {theirs}, {} than this rech ({ours}). {fix}{protocols}", if order < 0 { "older" } else { "newer" }))
}

/// sayOnce's file, ~/.rechrome/version-notices.txt: whether `key` is new
/// there. A new key is added (the last 32 kept) once the caller has said
/// its notice; a file that cannot be read counts as empty, and one that
/// cannot be written is left as it is.
pub struct Notices {
    lines: Vec<String>,
}

impl Notices {
    pub fn read(file: &Path) -> Notices {
        let lines = match std::fs::metadata(file) {
            Ok(meta) if meta.is_file() => match std::fs::read(file) {
                Ok(bytes) => String::from_utf8_lossy(&bytes).split('\n').filter(|l| !l.is_empty()).map(String::from).collect(),
                Err(_) => Vec::new(),
            },
            _ => Vec::new(),
        };
        Notices { lines }
    }

    pub fn said(&self, key: &str) -> bool {
        self.lines.iter().any(|line| line == key)
    }

    pub fn remember(mut self, file: &Path, key: &str) {
        self.lines.push(key.to_string());
        let start = self.lines.len().saturating_sub(32);
        let mut text = self.lines[start..].join("\n");
        text.push('\n');
        let _ = (|| -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                let mut builder = std::fs::DirBuilder::new();
                builder.recursive(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                builder.create(dir)?;
            }
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            std::io::Write::write_all(&mut options.open(file)?, text.as_bytes())
        })();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    #[test]
    fn versions_order_as_peer_version_ts_orders_them() {
        let order = ["1.2.3-alpha", "1.2.3-alpha.1", "1.2.3-alpha.beta", "1.2.3-beta", "1.2.3-beta.2", "1.2.3-beta.11", "1.2.3-rc.1", "1.2.3", "1.2.10", "1.10.0", "2.0.0"];
        for (i, a) in order.iter().enumerate() {
            for (j, b) in order.iter().enumerate() {
                assert_eq!(compare_versions(a, b), Some((i as i32 - j as i32).signum()), "{a} {b}");
            }
        }
        assert_eq!(compare_versions("1.2.3+build.5", "1.2.3"), Some(0));
        assert_eq!(compare_versions("01.2.3", "1.2.3"), Some(0));
        assert_eq!(compare_versions("1.2.3-12345678901234567890", "1.2.3-9"), Some(1));
        for junk in ["0.0.0-semantically-released", "unknown", "1.2", "v1.2.3", "1.2.3-", "1.2.3-a+", "1.2.3 ", "1.2.3-é", "", "1.2.3+a+b", "1..2.3"] {
            assert_eq!(compare_versions(junk, "1.2.3"), None, "{junk}");
        }
    }

    #[test]
    fn answers_and_notices() {
        let answer = |text: &str| peer_version_of(&json::parse(text).unwrap());
        assert_eq!(answer(r#"{"version":"1.60.0","protocol":1,"x":2}"#), PeerVersion { version: Some("1.60.0".into()), protocol: Some(1) });
        assert_eq!(answer(r#"{"version":160,"protocol":"1"}"#), PeerVersion::default());
        assert_eq!(answer(r#"{"version":"1\ud800","protocol":1.5}"#), PeerVersion::default());
        assert_eq!(answer(r#"{"protocol":1e0}"#).protocol, Some(1));
        assert_eq!(answer(r#"["1.60.0"]"#), PeerVersion::default());
        let older = PeerVersion { version: Some("1.59.0".into()), protocol: Some(1) };
        assert_eq!(
            daemon_version_notice(&older, "1.60.0", "at 100.64.0.5:13776").unwrap(),
            "[rech] the rech daemon at 100.64.0.5:13776 runs rechrome 1.59.0, older than this rech (1.60.0). Ask its owner to update it: rech upgrade, then restart its daemon."
        );
        let newer = PeerVersion { version: Some("2.0.0".into()), protocol: Some(2) };
        assert_eq!(
            daemon_version_notice(&newer, "1.60.0", "at h:1").unwrap(),
            "[rech] the rech daemon at h:1 runs rechrome 2.0.0, newer than this rech (1.60.0). Update this rech: rech upgrade. They speak different protocols (2 and 1), so some commands may fail until then."
        );
        assert_eq!(daemon_version_notice(&older, "0.0.0-semantically-released", "at h:1"), None);
        assert_eq!(daemon_version_notice(&PeerVersion::default(), "1.60.0", "at h:1"), None);
    }

    #[test]
    fn notices_are_remembered() {
        let dir = std::env::temp_dir().join(format!("rechrome-notices-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join(".rechrome").join("version-notices.txt");
        assert!(!Notices::read(&file).said("a 1 2"));
        Notices::read(&file).remember(&file, "a 1 2");
        assert!(Notices::read(&file).said("a 1 2"));
        for i in 0..40 {
            Notices::read(&file).remember(&file, &format!("k{i} 1 2"));
        }
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text.lines().count(), 32);
        assert!(text.ends_with("k39 1 2\n") && !text.contains("a 1 2"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
