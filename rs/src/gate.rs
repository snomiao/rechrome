//! What bun does before rechrome.ts starts, as far as the binary imitates
//! it, and the startup gate: every invocation where the JavaScript would see
//! more of bun than the binary reproduces is handed back before anything is
//! printed. The rule and `quiet_for_bun` are the ones rustify's ledgers
//! describe as "what bun does before the program" (bun 1.4).

use std::fs;
use std::io::{ErrorKind, IsTerminal};
use std::path::{Path, PathBuf};

use crate::js_fallback::HandBack;
use crate::json::{self, Value};

/// The variables bun, its allocator, its Unicode library or yargs read for
/// themselves (on Windows, where a name is matched in any letters, in any
/// letters).
pub fn bun_variable(name: &str) -> bool {
    let upper;
    let name = if cfg!(windows) {
        upper = name.to_ascii_uppercase();
        upper.as_str()
    } else {
        name
    };
    (name.starts_with("BUN_") && !name.starts_with("BUN_INSTALL")) || ["NODE_", "MIMALLOC_", "ICU_", "SIMDUTF_", "YARGS_"].iter().any(|p| name.starts_with(p))
}

/// Variables bun's fetch may route a connection through.
pub fn proxy_variable(name: &str) -> bool {
    matches!(name.to_ascii_uppercase().as_str(), "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY" | "NO_PROXY" | "WS_PROXY" | "WSS_PROXY")
}

/// The startup gate (checked before anything else on every native path).
/// `home` is HOME as rechrome reads it (`os.homedir()`); `root` the package.
pub fn startup(cwd: &Path, home: &Path, root: &Path) -> Result<(), HandBack> {
    // Stdout or stderr a terminal: bun colours console.error there.
    if std::io::stdout().is_terminal() || std::io::stderr().is_terminal() {
        return Err(HandBack);
    }
    // On Windows, anything but a pipe or a regular file open for writing
    // and for synchronous I/O (see win::plain_output).
    #[cfg(windows)]
    if !crate::win::plain_output(false) || !crate::win::plain_output(true) {
        return Err(HandBack);
    }
    // Stdout or stderr in non-blocking mode (a pipe a parent shares with
    // other writers, or a terminal set so): when it cannot take the text at
    // once, bun waits and writes all of it, where write_all would give up.
    // Handed back, whatever the stream is.
    if non_blocking(1) || non_blocking(2) {
        return Err(HandBack);
    }
    // Stdout or stderr open for reading only (`1</dev/null`, `1<file`): a
    // write fails with EBADF, which Rust's std::io::stdout() takes as
    // success, where rechrome.ts names it and exits 1. Handed back.
    if read_only(1) || read_only(2) {
        return Err(HandBack);
    }
    for (name, value) in std::env::vars_os() {
        let (Some(name), Some(_)) = (name.to_str(), value.to_str()) else { return Err(HandBack) };
        if bun_variable(name) {
            return Err(HandBack);
        }
    }
    // FORCE_COLOR makes bun colour console.error on a pipe too (any value
    // but 0 and a few others, bun 1.4.5): handed back, whatever its value.
    if std::env::var_os("FORCE_COLOR").is_some() {
        return Err(HandBack);
    }
    // bun loads these from the current directory; NODE_ENV went back above.
    for name in [".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local", ".env.test", ".env.test.local", "bunfig.toml"] {
        if exists(&cwd.join(name))? {
            return Err(HandBack);
        }
    }
    let mut bunfigs: Vec<PathBuf> = vec![home.join(".bunfig.toml")];
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
        bunfigs.push(Path::new(&xdg).join(".bunfig.toml"));
    }
    // bun looks in $XDG_CONFIG_HOME, then $HOME, which on Windows is not
    // the home rechrome reads (USERPROFILE).
    if cfg!(windows) {
        if let Some(bun_home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
            bunfigs.push(Path::new(&bun_home).join(".bunfig.toml"));
        }
    }
    for file in bunfigs {
        if exists(&file)? {
            return Err(HandBack);
        }
    }
    for dir in cwd.ancestors() {
        for name in ["package.json", "tsconfig.json", "jsconfig.json"] {
            let file = dir.join(name);
            if !exists(&file)? {
                continue;
            }
            // A link to nothing, or anything but a regular file (a FIFO, a
            // device such as /dev/zero, a directory): handed back before it
            // is opened.
            let bytes = read_regular(&file)?.ok_or(HandBack)?;
            if !quiet_for_bun(&bytes, name) {
                return Err(HandBack);
            }
        }
    }
    // rechrome.ts watches <package>/.env.local while it runs.
    if exists(&root.join(".env.local"))? {
        return Err(HandBack);
    }
    Ok(())
}

#[cfg(unix)]
fn stdout_stat() -> Option<libc::stat> {
    // SAFETY: fstat only fills the struct it is given.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    (unsafe { libc::fstat(1, &mut st) } == 0).then_some(st)
}

#[cfg(unix)]
pub fn stdout_is_socket() -> bool {
    stdout_stat().is_some_and(|st| st.st_mode & libc::S_IFMT == libc::S_IFSOCK)
}

#[cfg(not(unix))]
pub fn stdout_is_socket() -> bool {
    false
}

/// Whether stdout is a device other than a terminal or /dev/null (/dev/full,
/// a serial line): a write there may fail with an error other than EPIPE,
/// where rechrome.ts dies with bun's own report. Handed back before a
/// browser command sends anything.
#[cfg(unix)]
pub fn stdout_device() -> bool {
    use std::os::unix::fs::MetadataExt;
    let Some(st) = stdout_stat() else { return false };
    if st.st_mode & libc::S_IFMT != libc::S_IFCHR {
        return false;
    }
    #[allow(clippy::unnecessary_cast)]
    let rdev = st.st_rdev as u64;
    fs::metadata("/dev/null").map_or(true, |null| null.rdev() != rdev)
}

#[cfg(not(unix))]
pub fn stdout_device() -> bool {
    false
}

/// Whether `fd` is open with O_NONBLOCK set (an fd fcntl cannot read is
/// left to what the binary did before: closed streams are cases of their own).
#[cfg(unix)]
fn non_blocking(fd: i32) -> bool {
    // SAFETY: F_GETFL only reads the descriptor's status flags.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    flags >= 0 && flags & libc::O_NONBLOCK != 0
}

#[cfg(not(unix))]
fn non_blocking(_fd: i32) -> bool {
    false
}

/// Whether `fd` is open for reading only.
#[cfg(unix)]
fn read_only(fd: i32) -> bool {
    // SAFETY: F_GETFL only reads the descriptor's status flags.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    flags >= 0 && flags & libc::O_ACCMODE == libc::O_RDONLY
}

#[cfg(not(unix))]
fn read_only(_fd: i32) -> bool {
    false
}

/// Whether anything is at `path` (a dangling link counts).
pub fn exists(path: &Path) -> Result<bool, HandBack> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(false),
        Err(_) => Err(HandBack),
    }
}

/// The bytes of `path` where it is a regular file (symbolic links
/// followed), `None` where nothing is there (or a link leads nowhere), and
/// `HandBack` for anything else: a FIFO, a device, a socket or a directory is
/// never opened, so that nothing a writer sends into it is taken from bun or
/// rechrome.ts, and nothing waits on it. The file is opened without waiting
/// (O_NONBLOCK) and checked again once open, for one swapped in between.
pub fn read_regular(path: &Path) -> Result<Option<Vec<u8>>, HandBack> {
    use std::io::Read;
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err(HandBack),
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return Ok(None),
        Err(_) => return Err(HandBack),
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    let mut file = options.open(path).map_err(|_| HandBack)?;
    if !file.metadata().map_err(|_| HandBack)?.is_file() {
        return Err(HandBack);
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| HandBack)?;
    Ok(Some(bytes))
}

/// A file bun reads without a word, by what bun 1.4.0 was seen to warn
/// about, and narrower where that was not tried: strict JSON (bun reads
/// comments and trailing commas too, but says nothing about what JSON.parse
/// takes) with no key twice in any object (bun warns about that), and
/// - in a package.json: no "type" other than "module" or "commonjs", no
///   "exports" or "imports" of any shape, and a "browser" object only of
///   strings and booleans;
/// - in a tsconfig.json or jsconfig.json: no "extends" (bun reads that file
///   too), and in compilerOptions a jsxFactory and jsxFragmentFactory that
///   are dotted names, an importsNotUsedAsValues of remove, preserve or
///   error, and paths an object of arrays of strings with at most one `*`
///   in each pattern and substitution, every substitution relative (./ or
///   ../) unless baseUrl is a string.
fn quiet_for_bun(bytes: &[u8], name: &str) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else { return false };
    let Some((value, twice)) = json::parse_noting_duplicates(text) else { return false };
    if twice {
        return false;
    }
    if name == "package.json" {
        if let Some(kind) = value.get("type") {
            if !matches!(kind.as_str(), Some("module" | "commonjs")) {
                return false;
            }
        }
        if value.has("exports") || value.has("imports") {
            return false;
        }
        if let Some(Value::Obj(mappings)) = value.get("browser") {
            if !mappings.iter().all(|(_, v)| matches!(v, Value::Str(_) | Value::Bool(_))) {
                return false;
            }
        }
        return true;
    }
    if value.has("extends") {
        return false;
    }
    let Some(options @ Value::Obj(_)) = value.get("compilerOptions") else { return true };
    for key in ["jsxFactory", "jsxFragmentFactory"] {
        if let Some(v) = options.get(key) {
            if !v.as_str().is_some_and(dotted_name) {
                return false;
            }
        }
    }
    if let Some(v) = options.get("importsNotUsedAsValues") {
        if !matches!(v.as_str(), Some("remove" | "preserve" | "error")) {
            return false;
        }
    }
    if let Some(paths) = options.get("paths") {
        let Value::Obj(patterns) = paths else { return false };
        let base_url = matches!(options.get("baseUrl"), Some(Value::Str(_)));
        for (pattern, substitutions) in patterns {
            let Value::Arr(substitutions) = substitutions else { return false };
            if pattern.lone.is_some() || pattern.text.matches('*').count() > 1 {
                return false;
            }
            for substitution in substitutions {
                let Some(text) = substitution.as_str() else { return false };
                if text.matches('*').count() > 1 || !(base_url || text.starts_with("./") || text.starts_with("../")) {
                    return false;
                }
            }
        }
    }
    true
}

/// `a`, `React.createElement`: names of ASCII letters, digits, `_` and `$`,
/// not starting with a digit, joined by dots.
fn dotted_name(text: &str) -> bool {
    text.split('.').all(|part| {
        let mut chars = part.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only regular files are opened.
    #[cfg(unix)]
    #[test]
    fn only_regular_files_are_read() {
        let dir = std::env::temp_dir().join(format!("rechrome-regular-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("d")).unwrap();
        fs::write(dir.join("f"), "x").unwrap();
        std::os::unix::fs::symlink(dir.join("f"), dir.join("to-f")).unwrap();
        std::os::unix::fs::symlink("/dev/zero", dir.join("zero")).unwrap();
        std::os::unix::fs::symlink(dir.join("nothing"), dir.join("dangling")).unwrap();
        let fifo = std::ffi::CString::new(dir.join("fifo").to_str().unwrap()).unwrap();
        // SAFETY: a valid C string.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(read_regular(&dir.join("f")).unwrap(), Some(b"x".to_vec()));
        assert_eq!(read_regular(&dir.join("to-f")).unwrap(), Some(b"x".to_vec()));
        assert_eq!(read_regular(&dir.join("missing")).unwrap(), None);
        assert_eq!(read_regular(&dir.join("dangling")).unwrap(), None);
        assert_eq!(read_regular(&dir.join("f").join("below")).unwrap(), None);
        for name in ["d", "zero", "fifo"] {
            assert!(read_regular(&dir.join(name)).is_err(), "{name}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    /// What bun 1.4.0 says nothing about, and what it warns about.
    #[test]
    fn files_bun_reads_quietly() {
        let dir = std::env::temp_dir().join(format!("rechrome-quiet-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let quiet = |name: &str, text: &str| {
            let file = dir.join(name);
            fs::write(&file, text).unwrap();
            quiet_for_bun(&read_regular(&file).unwrap().unwrap(), name)
        };
        for (name, text) in [
            ("package.json", r#"{"name":"x","type":"module","browser":{"./a.js":"./b.js","fs":false}}"#),
            ("package.json", r#"{"browser":5,"main":5,"sideEffects":"x","workspaces":5}"#),
            ("package.json", "[]"),
            ("tsconfig.json", r#"{"compilerOptions":{"strict":true,"paths":{"@/*":["./src/*"]},"jsxFactory":"React.createElement","importsNotUsedAsValues":"remove"}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"baseUrl":"","paths":{"@/*":["src/*"]}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":5}"#),
            ("jsconfig.json", "null"),
        ] {
            assert!(quiet(name, text), "{name} {text}");
        }
        for (name, text) in [
            ("package.json", r#"{"type":"Module"}"#),
            ("package.json", r#"{"type":null}"#),
            ("package.json", r#"{"exports":{}}"#),
            ("package.json", r#"{"browser":{"a":5}}"#),
            ("package.json", r#"{"browser":{"a":null}}"#),
            ("package.json", r#"{"type":"module","type":"module"}"#),
            ("package.json", r#"{"a":{"b":1,"b":1}}"#),
            ("package.json", "{bad"),
            ("tsconfig.json", r#"{"compilerOptions":{"paths":{"a":5}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"paths":{"@/*":["src/*"]}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"baseUrl":5,"paths":{"@/*":["src/*"]}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"paths":{"a*b*":["./x"]}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"paths":{"a":["./x/*/*"]}}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"jsxFactory":"a b"}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"jsxFragmentFactory":"a..b"}}"#),
            ("tsconfig.json", r#"{"compilerOptions":{"importsNotUsedAsValues":"Remove"}}"#),
            ("tsconfig.json", r#"{"extends":"./base.json"}"#),
            ("tsconfig.json", r#"{"compilerOptions":{},"compilerOptions":{}}"#),
            ("jsconfig.json", "// c
{}"),
        ] {
            assert!(!quiet(name, text), "{name} {text}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
