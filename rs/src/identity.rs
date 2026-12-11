//! The session identity (getClientIdentity, deriveIdentity, normalizeRemote,
//! projectDataDir). The key and the label must match the TypeScript byte for
//! byte, or the daemon gives the command another browser session.

use std::process::{Command, Stdio};

use crate::env::{join, Env};
use crate::js_fallback::HandBack;
use crate::jsstr::{lossy, trim, units};

#[derive(Clone, Debug, PartialEq)]
pub struct Identity {
    pub key: String,
    pub label: String,
    pub data_dir: String,
}

/// `gitOutput(args, cwd)`: stdout, trimmed, or `None` when git cannot be
/// started or prints nothing. Decoded as `new Response(stdout).text()`
/// decodes it (UTF-8, a byte order mark dropped, every malformed sequence a
/// U+FFFD): once git has run, nothing is handed back.
///
/// Bun.spawn without `env` gives the child the environment the process
/// started with, not `process.env`: what loadNearestEnv set from files
/// (a GIT_DIR, a PATH) does not reach git (bun 1.4.5 on Linux; the case
/// `identity: GIT_DIR from .rechrome/.env.local` shows it). So git gets the
/// binary's own environment here, found on its own PATH.
///
/// On Windows bun looks `git` up itself, in the command's working directory
/// first (`git_program`), and the binary starts the file it finds.
fn git_output(args: &[&str], cwd: &str) -> Option<String> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        // Not found: Bun.spawn throws, and gitOutput says null.
        let mut command = Command::new(git_program(cwd)?);
        // windowsHide: no console window for git.
        command.creation_flags(0x0800_0000);
        command
    };
    #[cfg(not(windows))]
    let mut command = Command::new("git");
    command.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    let output = command.output().ok()?;
    let bytes = output.stdout.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&output.stdout);
    let text = String::from_utf8_lossy(bytes);
    let out = lossy(trim(&units(&text)));
    (!out.is_empty()).then_some(out)
}

/// `git`, as Bun.spawn looks it up on Windows for a command run in `cwd`
/// (bun's which_for_spawn): `git.exe`, `git.cmd`, `git.bat` in `cwd`
/// (unless NoDefaultCurrentDirectoryInExePath is set), then in each
/// directory of PATH, then `git.com` in each directory of PATH, then in
/// `cwd`.
#[cfg(windows)]
fn git_program(cwd: &str) -> Option<std::path::PathBuf> {
    use std::path::Path;
    let path = std::env::var("PATH").ok().filter(|p| !p.is_empty())?;
    let in_cwd = !cwd.is_empty() && std::env::var_os("NoDefaultCurrentDirectoryInExePath").is_none();
    let look = |dir: &str, extensions: &[&str]| extensions.iter().map(|ext| Path::new(dir).join(format!("git.{ext}"))).find(|file| crate::win::program_there(file));
    let dirs: Vec<&str> = path.split(';').filter(|d| !d.is_empty()).collect();
    let usual = ["exe", "cmd", "bat"];
    (if in_cwd { look(cwd, &usual) } else { None })
        .or_else(|| dirs.iter().find_map(|dir| look(dir, &usual)))
        .or_else(|| dirs.iter().find_map(|dir| look(dir, &["com"])))
        .or_else(|| if in_cwd { look(cwd, &["com"]) } else { None })
}

/// `realpathSafe(path)` before anything has run: a real path that is not
/// UTF-8 is handed back.
fn realpath_safe(path: &str) -> Result<String, HandBack> {
    #[cfg(windows)]
    return match crate::win::realpath(path) {
        Some(Ok(real)) => Ok(real),
        Some(Err(())) => Err(HandBack),
        None => Ok(path.to_string()),
    };
    #[cfg(not(windows))]
    match std::fs::canonicalize(path) {
        Ok(real) => real.into_os_string().into_string().map_err(|_| HandBack),
        Err(_) => Ok(path.to_string()),
    }
}

/// `realpathSafe(path)` once git has run: decoded as node decodes a path
/// that is not UTF-8, never handed back.
fn realpath_lossy(path: &str) -> String {
    #[cfg(windows)]
    return match crate::win::realpath(path) {
        Some(Ok(real)) => real,
        Some(Err(())) => std::fs::canonicalize(path).map(|real| real.to_string_lossy().trim_start_matches("\\\\?\\").to_string()).unwrap_or_else(|_| path.to_string()),
        None => path.to_string(),
    };
    #[cfg(not(windows))]
    match std::fs::canonicalize(path) {
        Ok(real) => real.to_string_lossy().into_owned(),
        Err(_) => path.to_string(),
    }
}

/// `os.hostname()`.
pub fn hostname() -> Result<String, HandBack> {
    #[cfg(windows)]
    return crate::win::hostname().ok_or(HandBack);
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is writable for its whole length.
        let r = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
        if r != 0 {
            return Err(HandBack);
        }
        let end = buf.iter().position(|&b| b == 0).ok_or(HandBack)?;
        String::from_utf8(buf[..end].to_vec()).map_err(|_| HandBack)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(HandBack)
    }
}

/// A line terminator, which `.` does not match.
fn has_line_terminator(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

/// `(.+?)(?:\.git)?$` on `rest`: the group, or `None` where it fails.
fn lazy_repo(rest: &str) -> Option<&str> {
    if rest.is_empty() || has_line_terminator(rest) {
        return None;
    }
    Some(match rest.strip_suffix(".git") {
        Some(r) if !r.is_empty() => r,
        _ => rest,
    })
}

/// `normalizeRemote(remoteUrl)`.
pub fn normalize_remote(remote: &str) -> String {
    // /^git@([^:]+):(.+?)(?:\.git)?$/
    if let Some(rest) = remote.strip_prefix("git@") {
        if let Some(colon) = rest.find(':') {
            if colon > 0 {
                if let Some(repo) = lazy_repo(&rest[colon + 1..]) {
                    return format!("{}/{}", &rest[..colon], repo);
                }
            }
        }
    }
    // /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?$/
    let after_scheme = remote.strip_prefix("https://").or_else(|| remote.strip_prefix("http://"));
    if let Some(s) = after_scheme {
        let host_and_rest = |s: &str| -> Option<String> {
            let slash = s.find('/')?;
            if slash == 0 {
                return None;
            }
            let repo = lazy_repo(&s[slash + 1..])?;
            Some(format!("{}/{}", &s[..slash], repo))
        };
        let with_user = s.find(['@', '/']).filter(|&i| i > 0 && s.as_bytes()[i] == b'@').and_then(|i| host_and_rest(&s[i + 1..]));
        if let Some(found) = with_user.or_else(|| host_and_rest(s)) {
            return found;
        }
    }
    // .replace(/^[^/]*:\/\//, "").replace(/^[^@]*@/, "").replace(/\.git$/, "")
    let mut out = remote;
    if let Some(slash) = out.find('/') {
        if slash >= 1 && out.as_bytes()[slash - 1] == b':' && out.as_bytes().get(slash + 1) == Some(&b'/') {
            out = &out[slash + 2..];
        }
    }
    if let Some(at) = out.find('@') {
        out = &out[at + 1..];
    }
    out.strip_suffix(".git").unwrap_or(out).to_string()
}

/// `path.basename(p)` for an absolute path (on Windows `path.win32.basename`,
/// for any path).
pub fn basename(path: &str) -> &str {
    if cfg!(windows) {
        return crate::winpath::basename(path);
    }
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(i) => &trimmed[i + 1..],
        None => trimmed,
    }
}

/// `deriveIdentity` with `projectDataDir`.
pub fn derive(mode: &str, cwd: &str, host: &str, root: Option<&str>, remote: Option<&str>, branch: Option<&str>) -> Identity {
    let root = root.filter(|r| !r.is_empty());
    let remote = remote.filter(|r| !r.is_empty());
    let branch = branch.filter(|b| !b.is_empty());
    let key = match mode {
        "branch" => match remote {
            Some(remote) => format!("https://{remote}{}", branch.map(|b| format!("/tree/{b}")).unwrap_or_default()),
            None => format!("{host}:{cwd}"),
        },
        "cwd" => format!("cwd:{cwd}"),
        _ => format!("worktree:{}", root.unwrap_or(cwd)),
    };
    let label = if let Some(root) = root {
        format!("{}{}{}", remote.map(|r| format!("{r}#")).unwrap_or_default(), basename(root), branch.map(|b| format!("@{b}")).unwrap_or_default())
    } else if let Some(remote) = remote {
        format!("{remote}{}", branch.map(|b| format!("/tree/{b}")).unwrap_or_default())
    } else {
        format!("{host}:{cwd}")
    };
    let data_dir = join(if mode == "cwd" { cwd } else { root.unwrap_or(cwd) }, ".rechrome");
    Identity { key, label, data_dir }
}

/// `(RECH_IDENTITY || "worktree").toLowerCase()`, as far as it is compared:
/// only `branch` and `cwd` mean anything, and no code point outside ASCII
/// lowercases into either (rs/gen/unicode.mjs lists the two that lowercase
/// into ASCII at all: U+0130 and U+212A).
pub fn mode(env: &Env) -> String {
    match env.truthy("RECH_IDENTITY") {
        Some(v) if v.is_ascii() => v.to_ascii_lowercase(),
        Some(_) => "worktree-other".into(),
        None => "worktree".into(),
    }
}

/// What `getClientIdentity()` knows before it runs git: everything that can
/// hand back (the real path of the directory, the host name) is settled
/// here, so that `resolve` runs git and never hands back.
pub struct Pending {
    cwd: String,
    host: String,
    mode: String,
}

pub fn prepare(env: &Env, cwd: &str) -> Result<Pending, HandBack> {
    let real = realpath_safe(cwd)?;
    // On Windows: a drive's path as path.win32.join keeps it (not a UNC
    // share, which a junction can lead to), and a git that bun would start
    // as the binary does (an .exe; none at all is git missing, as for bun).
    #[cfg(windows)]
    {
        if !crate::winpath::is_plain_absolute(&real) {
            return Err(HandBack);
        }
        if let Some(git) = git_program(&real) {
            if !git.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
                return Err(HandBack);
            }
        }
    }
    Ok(Pending { cwd: real, host: hostname()?, mode: mode(env) })
}

impl Pending {
    /// The rest of `getClientIdentity()`: the git commands, in its order.
    pub fn resolve(&self) -> Identity {
        let mut root = None;
        let mut remote = None;
        let mut branch = None;
        if let Some(top) = git_output(&["rev-parse", "--show-toplevel"], &self.cwd) {
            let mut super_cwd = top;
            for _ in 0..16 {
                match git_output(&["rev-parse", "--show-superproject-working-tree"], &super_cwd) {
                    Some(sup) => super_cwd = sup,
                    None => break,
                }
            }
            let r = realpath_lossy(&super_cwd);
            branch = git_output(&["rev-parse", "--abbrev-ref", "HEAD"], &r);
            if branch.as_deref().is_none_or(|b| b == "HEAD") {
                branch = git_output(&["rev-parse", "--short", "HEAD"], &r);
            }
            if let Some(url) = git_output(&["remote", "get-url", "origin"], &r) {
                remote = Some(normalize_remote(&url));
            }
            root = Some(r);
        }
        derive(&self.mode, &self.cwd, &self.host, root.as_deref(), remote.as_deref(), branch.as_deref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remotes() {
        assert_eq!(normalize_remote("git@github.com:o/r.git"), "github.com/o/r");
        assert_eq!(normalize_remote("https://u:p@github.com/o/r.git"), "github.com/o/r");
        assert_eq!(normalize_remote("https://github.com/o/r"), "github.com/o/r");
        assert_eq!(normalize_remote("ssh://git@host:22/o/r.git"), "host:22/o/r");
        assert_eq!(normalize_remote("/srv/r.git"), "/srv/r");
        assert_eq!(normalize_remote("git@h:.git"), "h/.git");
        assert_eq!(normalize_remote("https://a@/x"), "a@/x");
    }

    #[cfg(not(windows))]
    #[test]
    fn identities() {
        let id = derive("worktree", "/w/sub", "h", Some("/w"), Some("g/o/r"), Some("main"));
        assert_eq!((id.key.as_str(), id.label.as_str(), id.data_dir.as_str()), ("worktree:/w", "g/o/r#w@main", "/w/.rechrome"));
        let id = derive("cwd", "/w/sub", "h", None, None, None);
        assert_eq!((id.key.as_str(), id.label.as_str(), id.data_dir.as_str()), ("cwd:/w/sub", "h:/w/sub", "/w/sub/.rechrome"));
        let id = derive("branch", "/w", "h", Some("/w"), Some("g/o/r"), Some("dev"));
        assert_eq!(id.key, "https://g/o/r/tree/dev");
    }
}
