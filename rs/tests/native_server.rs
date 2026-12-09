//! Exercise the installed binary entry point with an empty PATH and a disposable host.
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

struct Fixture {
    home: PathBuf,
    server: Child,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.server.kill();
        let _ = self.server.wait();
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn request(addr: SocketAddr, request: &str) -> String {
    let mut socket = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    socket.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn native_listener_starts_without_js_and_enforces_authentication() {
    let reservation = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = reservation.local_addr().unwrap();
    let mut random = [0; 16];
    getrandom::getrandom(&mut random).unwrap();
    let key = format!("{:032x}", u128::from_le_bytes(random));
    let home = std::env::temp_dir().join(format!(
        "rech-native-test-{}-{}",
        std::process::id(),
        addr.port()
    ));
    let state = home.join(".rechrome");
    fs::create_dir_all(&state).unwrap();
    let cfg = serde_json::json!({"version":1,"listeners":[{"name":"local","host":"127.0.0.1","port":addr.port(),"key":key,"profiles":"*"}]});
    fs::write(state.join("listeners.json"), cfg.to_string()).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_rechrome"));
    command
        .args(["serve", "--native"])
        .env_clear()
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("PATH", &home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for var in ["SystemRoot", "TEMP", "TMP", "TMPDIR"] {
        if let Some(value) = std::env::var_os(var) {
            command.env(var, value);
        }
    }
    drop(reservation);
    let child = command.spawn().unwrap();
    let mut fixture = Fixture {
        home,
        server: child,
    };
    let until = Instant::now() + Duration::from_secs(10);
    while TcpStream::connect_timeout(&addr, Duration::from_millis(50)).is_err() {
        assert!(
            fixture.server.try_wait().unwrap().is_none(),
            "native server exited before binding"
        );
        assert!(Instant::now() < until, "native server did not bind");
        thread::sleep(Duration::from_millis(20));
    }
    let route = |auth: &str| {
        format!("GET /ping HTTP/1.1\r\nHost: localhost\r\n{auth}Connection: close\r\n\r\n")
    };
    assert!(request(addr, &route("")).starts_with("HTTP/1.1 401"));
    assert!(request(addr, &route("Authorization: Bearer stale\r\n")).starts_with("HTTP/1.1 401"));
    let auth = format!("Authorization: Bearer {key}\r\n");
    let ping = request(addr, &route(&auth));
    assert!(ping.starts_with("HTTP/1.1 200"));
    assert!(ping.contains("\"runtime\":\"rust\""));
    assert!(!ping.contains(&key));
    let body = r#"{"identity":{"key":"fixture"},"args":["unsupported"]}"#;
    let command = format!("POST /run HTTP/1.1\r\nHost: localhost\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
    assert!(request(addr, &command).starts_with("HTTP/1.1 501"));
}
