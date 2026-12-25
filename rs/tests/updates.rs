//! Updates (README "Updates"), through the binary: `rechrome upgrade --check`
//! asks the registry npm_config_registry names, `rechrome upgrade` starts no
//! background check of its own, and in CI nothing starts a check or writes
//! its state. Linux and macOS only: on Windows every invocation goes to the
//! JavaScript in this release.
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
    for key in ["CI", "GITHUB_ACTIONS", "NODE_ENV", "NO_UPDATE_NOTIFIER", "RECHROME_NO_UPDATE_NOTIFIER", "RECHROME_UPDATES", "RECHROME_NO_NATIVE", "NPM_CONFIG_REGISTRY", "PNPM_HOME", "BUN_INSTALL_GLOBAL_DIR", "npm_command", "npm_execpath", "UPDATES_ENV"] {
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

/// The files of the directory a command runs in never choose the registry,
/// and a variable that a process before this one took from such a file
/// (UPDATES_ENV) is left out, or stops the update where it may be either's.
#[test]
fn a_project_directory_does_not_choose_the_registry() {
    let (url, asked) = registry();
    let (other, elsewhere) = registry();
    let home = temp_dir("project");
    let project = home.join("project");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join(".env"), format!("npm_config_registry={other}\nHTTP_PROXY={other}\n")).unwrap();
    std::fs::write(project.join(".npmrc"), format!("registry={other}\n")).unwrap();
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let upgrade = |mark: Option<&str>| {
        let mut cmd = rechrome(&home, &url);
        cmd.env("RECHROME_PACKAGE_ROOT", package).current_dir(&project).args(["upgrade", "--check"]);
        cmd.env_remove("npm_config_registry").env("NPM_CONFIG_REGISTRY", &url);
        if let Some(mark) = mark {
            cmd.env("npm_config_registry", &other).env("UPDATES_ENV", mark);
        }
        cmd.output().unwrap()
    };
    for mark in [None, Some("-npm_config_registry")] {
        let out = upgrade(mark);
        assert!(String::from_utf8_lossy(&out.stdout).starts_with("rechrome 9.9.9 is available"), "{out:?}");
        assert_eq!(out.status.code(), Some(0));
    }
    assert_eq!(asked.lock().unwrap().len(), 4);
    let out = upgrade(Some("?npm_config_registry"));
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(out.stdout.is_empty() && String::from_utf8_lossy(&out.stderr).contains("Nothing was done"), "{out:?}");
    assert_eq!(asked.lock().unwrap().len(), 4);
    assert_eq!(*elsewhere.lock().unwrap(), Vec::<String>::new());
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
    let states = home.join("cache").join("rechrome");

    let out = rechrome(&home, &url).env("RECHROME_PACKAGE_ROOT", &package).env("CI", "true").arg("--version").output().unwrap();
    assert!(out.stderr.is_empty(), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(state_files(&states), Vec::<String>::new(), "CI=true wrote state");

    // Without CI the same command starts a check: this copy's state records it.
    rechrome(&home, &url).env("RECHROME_PACKAGE_ROOT", &package).arg("--version").output().unwrap();
    let copies = state_texts(&states);
    assert_eq!(copies.len(), 1, "{copies:?}");
    assert!(copies[0].lines().any(|line| line.starts_with("attempted=")), "{copies:?}");
}

/// The update-check files in `dir`: each copy's state, its lock and its temporary copies.
fn state_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("update-check")).collect())
        .unwrap_or_default();
    names.sort();
    names
}

/// The text of each copy's state file (`update-check-<copy>.txt`) in `dir`.
fn state_texts(dir: &Path) -> Vec<String> {
    let copy = |n: &String| n.starts_with("update-check-") && n.ends_with(".txt");
    state_files(dir).iter().filter(|n| copy(n)).map(|n| std::fs::read_to_string(dir.join(n)).unwrap_or_default()).collect()
}

/// A state file's key=value lines.
fn parse_state(text: &str) -> std::collections::BTreeMap<String, String> {
    text.lines().filter_map(|line| line.split_once('=')).map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn upgrade_starts_no_background_check_beside_its_own() {
    // The background check would run under node: without one there is nothing to prove.
    let path = std::env::var_os("PATH").unwrap_or_default();
    if !std::env::split_paths(&path).any(|dir| dir.join("node").is_file()) {
        eprintln!("skipped: no node on PATH");
        return;
    }
    let (url, asked) = registry();
    let home = temp_dir("upgrade");
    // A global bun install, which a background check at level auto would update.
    let package = home.join("bun").join("install").join("global").join("node_modules").join("rechrome");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"rechrome","version":"1.0.0","bin":{"rech":"./rechrome-cli.mjs"}}"#).unwrap();
    std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("../updates.mjs"), package.join("updates.mjs")).unwrap();
    // A bun that only writes down what it was asked, first on PATH.
    let bin = home.join("fake-bin");
    std::fs::create_dir_all(&bin).unwrap();
    let bun_log = home.join("bun-args");
    std::fs::write(bin.join("bun"), format!("#!/bin/sh\necho \"$@\" >> '{}'\n", bun_log.display())).unwrap();
    std::fs::set_permissions(bin.join("bun"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut dirs = vec![bin];
    dirs.extend(std::env::split_paths(&path));
    // This copy has no state yet: a check is due.
    let states = home.join("cache").join("rechrome");

    let out = rechrome(&home, &url)
        .env("RECHROME_PACKAGE_ROOT", &package)
        .env("PATH", std::env::join_paths(dirs).unwrap())
        .env("BUN_INSTALL", home.join("bun"))
        .args(["upgrade", "--check"])
        .output()
        .unwrap();
    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        format!("rechrome 9.9.9 is available (this is {version}).\nUpdate: bun add -g rechrome@latest\n"),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.status.code(), Some(0));
    // Time for a background check, had one started, to ask the registry and install.
    for _ in 0..30 {
        if bun_log.exists() || asked.lock().unwrap().len() > 2 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(!bun_log.exists(), "a background check installed: {:?}", std::fs::read_to_string(&bun_log));
    assert_eq!(*asked.lock().unwrap(), ["/rechrome/latest".to_string(), format!("/rechrome/{version}")]);
    // Only upgrade's own check wrote this copy's state: one check, no install.
    let copies = state_texts(&states);
    assert_eq!(copies.len(), 1, "{copies:?}");
    let after = parse_state(&copies[0]);
    assert_eq!(after.get("latest").map(String::as_str), Some("9.9.9"));
    assert_eq!(after.get("attempted"), after.get("checked"));
    assert!(!after.contains_key("installed") && !after.contains_key("failed"), "{after:?}");
}

/// The background check a command starts, in a directory whose `.env` names
/// update settings: such a file turns updates down, never up, and the user's
/// own `off` and `notify` hold. A registry that both set stops the check.
#[test]
fn a_project_directory_turns_no_install_on() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if !std::env::split_paths(&path).any(|dir| dir.join("node").is_file()) {
        eprintln!("skipped: no node on PATH");
        return;
    }
    let (url, _asked) = registry();
    let (other, elsewhere) = registry();
    let home = temp_dir("level");
    let package = home.join("bun").join("install").join("global").join("node_modules").join("rechrome");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"rechrome","version":"1.0.0","bin":{"rech":"./rechrome-cli.mjs"}}"#).unwrap();
    std::fs::copy(Path::new(env!("CARGO_MANIFEST_DIR")).join("../updates.mjs"), package.join("updates.mjs")).unwrap();
    // The command goes back to the JavaScript beside a .env; what that does is in updates.test.ts.
    std::fs::write(package.join("rechrome-cli.mjs"), "#!/usr/bin/env node\n").unwrap();
    let bin = home.join("fake-bin");
    std::fs::create_dir_all(&bin).unwrap();
    let bun_log = home.join("bun-args");
    std::fs::write(bin.join("bun"), format!("#!/bin/sh\necho \"$@\" >> '{}'\n", bun_log.display())).unwrap();
    std::fs::set_permissions(bin.join("bun"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let dirs = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&path))).unwrap();

    let auto = "RECHROME_UPDATES=auto".to_string();
    let cases = [
        (Some("auto"), "UNRELATED=1".to_string(), "installed"),
        (Some("notify"), auto.clone(), "checked"),
        (None, "RECHROME_UPDATES=notify".to_string(), "checked"),
        (Some("off"), auto, "nothing"),
        (None, format!("npm_config_registry={other}"), "nothing"),
    ];
    for (i, (own, dotenv, expected)) in cases.into_iter().enumerate() {
        let project = home.join(format!("project-{i}"));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(".env"), format!("{dotenv}\n")).unwrap();
        let _ = std::fs::remove_file(&bun_log);
        let mut cmd = rechrome(&home, &url);
        cmd.env("RECHROME_PACKAGE_ROOT", &package).env("PATH", &dirs).env("BUN_INSTALL", home.join("bun"));
        cmd.env("XDG_CACHE_HOME", project.join("cache")).current_dir(&project).arg("--version");
        if let Some(own) = own {
            cmd.env("RECHROME_UPDATES", own);
        }
        cmd.output().unwrap();
        // `latest` is written once the install, if any, has ended.
        let states = project.join("cache").join("rechrome");
        let latest = || state_texts(&states).iter().any(|text| text.contains("latest=9.9.9"));
        for _ in 0..if expected == "nothing" { 10 } else { 200 } {
            if latest() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let did = match std::fs::read_to_string(&bun_log) {
            Ok(asked) if asked == "add -g rechrome@9.9.9\n" => "installed".to_string(),
            Ok(asked) => asked,
            Err(_) if latest() => "checked".to_string(),
            Err(_) => if state_files(&states).is_empty() { "nothing" } else { "attempted" }.to_string(),
        };
        assert_eq!(did, expected, "the user's: {own:?}, .env: {dotenv}");
    }
    assert_eq!(*elsewhere.lock().unwrap(), Vec::<String>::new());
}
