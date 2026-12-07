#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! The rechrome settings window. Its page (ui/) reaches this machine's daemon only through the
//! `api` command below: Rust reads the management key from ~/.rechrome/listeners.json and adds it
//! to each request, so the key never enters the webview, a browser, its history or its storage, and
//! no browser tab, extension or DevTools session can reach this window.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

struct Daemon {
    base: String,
    key: String,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

fn is_loopback_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else { return false };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.contains('@') {
        return false;
    }
    if authority == "[::1]" || authority.starts_with("[::1]:") {
        return true;
    }
    let host = authority.split(':').next().unwrap_or("");
    let octets: Vec<&str> = host.split('.').collect();
    host == "localhost"
        || (octets.len() == 4 && octets[0] == "127" && octets.iter().all(|o| !o.is_empty() && o.len() <= 3 && o.chars().all(|c| c.is_ascii_digit())))
}

/// The local management listener: the only one that serves the management API.
fn daemon() -> Result<Daemon, String> {
    let path = home().ok_or("No home folder")?.join(".rechrome").join("listeners.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|e| format!("Can't read {}: {e}. Set this machine up first: rech setup", path.display()))?;
    let config: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    let listener = config["listeners"]
        .as_array()
        .and_then(|ls| ls.iter().find(|l| l["profiles"] == "*"))
        .ok_or("No local management listener in ~/.rechrome/listeners.json; run rech setup")?;
    let host = listener["host"].as_str().unwrap_or("127.0.0.1");
    if !(host.starts_with("127.") || host == "::1") {
        return Err("The management listener isn't on loopback; refusing to send its key.".into());
    }
    let port = listener["port"].as_u64().ok_or("The management listener has no port")?;
    let mut prefix = listener["prefix"].as_str().unwrap_or("/").to_string();
    if !prefix.ends_with('/') {
        prefix.push('/');
    }
    let host = if host.contains(':') { format!("[{host}]") } else { host.to_string() };
    // RECH_UI_TARGET: a development API on this machine (scripts/ui-dev-api.ts), same key.
    let base = match std::env::var("RECH_UI_TARGET") {
        Ok(t) if is_loopback_url(&t) => format!("{}/", t.trim_end_matches('/')),
        Ok(_) => return Err("RECH_UI_TARGET must be a loopback http URL".into()),
        Err(_) => format!("http://{host}:{port}{prefix}"),
    };
    let key = listener["key"].as_str().ok_or("The management listener has no key")?.to_string();
    Ok(Daemon { base, key })
}

/// A plain API path, optionally with a plain query string (the Audit tab's filters: audit?share=…).
fn valid_path(path: &str) -> bool {
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    !route.is_empty()
        && path.len() < 512
        && !path.starts_with('/')
        && !path.contains("..")
        && route.chars().all(|c| c.is_ascii_alphanumeric() || "/-_.@%".contains(c))
        && query.chars().all(|c| c.is_ascii_alphanumeric() || "-_.@%=&+".contains(c))
}

fn call(method: &str, path: &str, body: Option<Value>) -> Result<Value, Value> {
    let fail = |status: u16, error: String| json!({ "status": status, "error": error });
    if !["GET", "POST", "PATCH", "DELETE"].contains(&method) {
        return Err(fail(400, format!("Unsupported method {method}")));
    }
    if !valid_path(path) {
        return Err(fail(400, "Bad API path".into()));
    }
    let d = daemon().map_err(|e| fail(0, e))?;
    let request = ureq::request(method, &format!("{}api/{path}", d.base))
        .set("authorization", &format!("Bearer {}", d.key))
        .timeout(Duration::from_secs(120));
    let response = match body {
        Some(b) => request.send_json(b),
        None if method == "POST" || method == "PATCH" => request.send_json(json!({})),
        None => request.call(),
    };
    match response {
        Ok(r) => r.into_json::<Value>().map_err(|e| fail(502, format!("Unexpected reply from the daemon: {e}"))),
        Err(ureq::Error::Status(code, r)) => {
            let reply: Value = r.into_json().unwrap_or(Value::Null);
            let error = reply["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("HTTP {code}"));
            Err(fail(code, error))
        }
        Err(e) => Err(fail(0, format!("Can't reach the rechrome daemon at {}: {e}. Start it with: rech serve daemon", d.base))),
    }
}

/// The page's only way out: one management API call, run off the UI thread.
#[tauri::command]
async fn api(method: String, path: String, body: Option<Value>) -> Result<Value, Value> {
    tauri::async_runtime::spawn_blocking(move || call(&method, &path, body))
        .await
        .map_err(|e| json!({ "status": 0, "error": e.to_string() }))?
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![api])
        .run(tauri::generate_context!())
        .expect("the rechrome settings window failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_api_paths_reach_the_daemon() {
        assert!(valid_path("state"));
        assert!(valid_path("shares/a1b2/devices/d1/approve"));
        assert!(valid_path("profiles/me%40example.com"));
        assert!(!valid_path("../files/x"));
        assert!(!valid_path("/run"));
        assert!(valid_path("audit?share=a1b2&profile=me%40example.com&limit=100"));
        assert!(!valid_path("audit?x=1#y"));
        assert!(!valid_path("audit?x=1/../run"));
        assert!(!valid_path("audit?x=a b"));
        assert!(!valid_path("?x=1"));
        assert!(!valid_path(""));
    }

    #[test]
    fn the_key_only_goes_to_loopback() {
        assert!(is_loopback_url("http://127.0.0.1:13775"));
        assert!(is_loopback_url("http://localhost:5174"));
        assert!(!is_loopback_url("https://example.com"));
        assert!(!is_loopback_url("http://192.168.1.2:13775"));
        assert!(!is_loopback_url("http://127.evil.example:80"));
        assert!(!is_loopback_url("http://127.0.0.1@evil.example/"));
        assert!(is_loopback_url("http://[::1]:13775/"));
    }
}
