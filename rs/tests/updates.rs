//! Updates (README "Updates"), through the binary: `rechrome upgrade --check`
//! asks the registry npm_config_registry names, and in CI nothing starts a
//! check or writes its state. Linux and macOS only: on Windows every
//! invocation goes to the JavaScript in this release.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

/// A registry on 127.0.0.1 whose `latest` of rechrome is 9.9.9 and whose
/// other versions are themselves; its URL, and the paths it was asked for.
fn registry() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&asked);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let path = line.split(' ').nth(1).unwrap_or("").to_string();
            let mut header = String::new();
            while reader.read_line(&mut header).is_ok_and(|n| n > 2) {
                header.clear();
            }
            log.lock().unwrap().push(path.clone());
            let body = match path.strip_prefix("/rechrome/") {
                Some("latest") => r#"{"version":"9.9.9"}"#.to_string(),
                Some(version) => format!(r#"{{"version":"{version}"}}"#),
                None => "{}".to_string(),
            };
            let _ = write!(
                reader.get_mut(),
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (url, asked)
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("rechrome-updates-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The binary with a cache of its own and our registry, without CI, NODE_ENV
/// or a switch of the user's.
fn rechrome(home: &Path, registry: &str) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_rechrome"));
    for key in ["CI", "GITHUB_ACTIONS", "NODE_ENV", "NO_UPDATE_NOTIFIER", "RECHROME_NO_UPDATE_NOTIFIER", "RECHROME_UPDATES", "RECHROME_NO_NATIVE", "NPM_CONFIG_REGISTRY", "PNPM_HOME", "BUN_INSTALL_GLOBAL_DIR"] {
        cmd.env_remove(key);
    }
    cmd.env("HOME", home).env("XDG_CACHE_HOME", home.join("cache")).env("npm_config_registry", registry).current_dir(home);
    cmd
}

#[test]
fn upgrade_check_asks_the_registry_npm_config_registry_names() {
    let (url, asked) = registry();
    let home = temp_dir("check");
    // The package is this checkout: updates.mjs is there.
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let out = rechrome(&home, &url).env("RECHROME_PACKAGE_ROOT", package).args(["upgrade", "--check"]).output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        stdout,
        format!("rechrome 9.9.9 is available (this is {version}).\nUpdate it where it was installed (a checkout).\n"),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(*asked.lock().unwrap(), ["/rechrome/latest".to_string(), format!("/rechrome/{version}")]);
}

#[test]
fn in_ci_nothing_is_checked_or_written() {
    let (url, _asked) = registry();
    let home = temp_dir("ci");
    // An installed copy: a project's dependency, which a check looks at but
    // never installs into.
    let package = home.join("project").join("node_modules").join("rechrome");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"rechrome","version":"1.0.0","bin":{"rech":"./rechrome-cli.mjs"}}"#).unwrap();
    std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("../updates.mjs"), package.join("updates.mjs")).unwrap();
    std::fs::write(package.join("rechrome-cli.mjs"), "#!/usr/bin/env node\nconsole.log('js');\n").unwrap();
    std::fs::set_permissions(package.join("rechrome-cli.mjs"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let state = home.join("cache").join("rechrome").join("update-check.txt");

    let out = rechrome(&home, &url).env("RECHROME_PACKAGE_ROOT", &package).env("CI", "true").arg("--version").output().unwrap();
    assert!(out.stderr.is_empty(), "{}", String::from_utf8_lossy(&out.stderr));
    assert!(!state.exists(), "CI=true wrote {}", state.display());

    // Without CI the same command starts a check: the state records it.
    rechrome(&home, &url).env("RECHROME_PACKAGE_ROOT", &package).arg("--version").output().unwrap();
    let text = std::fs::read_to_string(&state).unwrap_or_default();
    assert!(text.lines().any(|line| line.starts_with("attempted=")), "{text:?}");
}
