//! Plain HTTP/1.1 over a TCP socket, for the one transport the binary takes
//! (http:// to an IPv4 address). What can go wrong is told apart by whether
//! the request can have reached the daemon: a connection that never opened
//! or a request that could not be written is `NotSent`, and the caller may
//! still hand back.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub enum Fetch {
    /// Nothing reached the daemon.
    NotSent,
    /// The request was sent and no answer came before the deadline.
    Timeout,
    /// The request was sent and the connection ended before an answer began
    /// (fetch rejects: bun's own words follow).
    NoAnswer,
    /// The request was sent and the answer broke off (reset, a deadline in
    /// the middle of the body, a framing the binary does not read).
    Broken,
    Response { status: u16, headers: Vec<(String, String)>, body: Vec<u8> },
}

pub struct Request<'a> {
    pub host: &'a str,
    pub port: u16,
    /// `Host:` as the URL names it.
    pub host_header: &'a str,
    pub method: &'a str,
    pub target: &'a str,
    pub headers: Vec<(&'a str, String)>,
    pub body: Option<&'a [u8]>,
    /// None: wait as long as it takes (bun's fetch without a signal).
    pub deadline: Option<Instant>,
}

fn remaining(deadline: Option<Instant>) -> Result<Option<Duration>, ()> {
    match deadline {
        None => Ok(None),
        Some(d) => {
            let now = Instant::now();
            if now >= d {
                Err(())
            } else {
                Ok(Some(d - now))
            }
        }
    }
}

pub fn fetch(req: &Request) -> Fetch {
    let Ok(ip) = req.host.parse::<std::net::Ipv4Addr>() else { return Fetch::NotSent };
    let addr = SocketAddr::from((ip, req.port));
    let stream = match remaining(req.deadline) {
        Err(()) => return Fetch::NotSent,
        Ok(None) => TcpStream::connect(addr),
        Ok(Some(left)) => TcpStream::connect_timeout(&addr, left),
    };
    let Ok(mut stream) = stream else { return Fetch::NotSent };
    let mut head = format!("{} {} HTTP/1.1\r\nHost: {}\r\n", req.method, req.target, req.host_header);
    for (name, value) in &req.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = req.body {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("Connection: close\r\n\r\n");
    let mut bytes = head.into_bytes();
    if let Some(body) = req.body {
        bytes.extend_from_slice(body);
    }
    match remaining(req.deadline) {
        Err(()) => return Fetch::NotSent,
        Ok(left) => {
            let _ = stream.set_write_timeout(left);
        }
    }
    if stream.write_all(&bytes).is_err() || stream.flush().is_err() {
        return Fetch::NotSent;
    }
    read_response(&mut stream, req.deadline)
}

/// Reads into `buf` until it has more than `have` bytes; false at the end of
/// the stream. Err(true) for the deadline, Err(false) for a broken stream.
fn fill(stream: &mut TcpStream, buf: &mut Vec<u8>, deadline: Option<Instant>) -> Result<bool, bool> {
    let left = remaining(deadline).map_err(|()| true)?;
    let _ = stream.set_read_timeout(left);
    let mut chunk = [0u8; 65536];
    match stream.read(&mut chunk) {
        Ok(0) => Ok(false),
        Ok(n) => {
            buf.extend_from_slice(&chunk[..n]);
            Ok(true)
        }
        Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => Err(true),
        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => Ok(true),
        Err(_) => Err(false),
    }
}

fn read_response(stream: &mut TcpStream, deadline: Option<Instant>) -> Fetch {
    let mut buf = Vec::new();
    let (status, headers, body_start) = loop {
        let mut parsed = [httparse::EMPTY_HEADER; 128];
        let mut response = httparse::Response::new(&mut parsed);
        match response.parse(&buf) {
            Ok(httparse::Status::Complete(n)) => {
                let status = response.code.unwrap_or(0);
                let headers: Vec<(String, String)> = response.headers.iter().map(|h| (h.name.to_ascii_lowercase(), String::from_utf8_lossy(h.value).into_owned())).collect();
                if (100..200).contains(&status) {
                    return Fetch::Broken;
                }
                break (status, headers, n);
            }
            Ok(httparse::Status::Partial) => match fill(stream, &mut buf, deadline) {
                Ok(true) => {}
                Ok(false) => return Fetch::NoAnswer,
                Err(true) => return Fetch::Timeout,
                Err(false) => return Fetch::NoAnswer,
            },
            Err(_) => return Fetch::Broken,
        }
    };
    let header = |name: &str| headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.trim().to_string());
    let mut body = buf.split_off(body_start);
    let more = |stream: &mut TcpStream, body: &mut Vec<u8>| fill(stream, body, deadline);
    if let Some(te) = header("transfer-encoding") {
        if !te.eq_ignore_ascii_case("chunked") {
            return Fetch::Broken;
        }
        let mut out = Vec::new();
        let mut at = 0;
        loop {
            // A chunk-size line.
            let line_end = loop {
                if let Some(i) = body[at..].windows(2).position(|w| w == b"\r\n") {
                    break at + i;
                }
                match more(stream, &mut body) {
                    Ok(true) => {}
                    _ => return Fetch::Broken,
                }
            };
            let line = String::from_utf8_lossy(&body[at..line_end]).to_string();
            let size_text = line.split(';').next().unwrap_or("").trim();
            let Ok(size) = usize::from_str_radix(size_text, 16) else { return Fetch::Broken };
            at = line_end + 2;
            if size == 0 {
                break;
            }
            let Some(end) = at.checked_add(size) else { return Fetch::Broken };
            let Some(next) = end.checked_add(2) else { return Fetch::Broken };
            while body.len() < next {
                match more(stream, &mut body) {
                    Ok(true) => {}
                    _ => return Fetch::Broken,
                }
            }
            if &body[end..next] != b"\r\n" {
                return Fetch::Broken;
            }
            out.extend_from_slice(&body[at..end]);
            at = next;
        }
        return Fetch::Response { status, headers, body: out };
    }
    if let Some(length) = header("content-length") {
        let Ok(length) = length.parse::<usize>() else { return Fetch::Broken };
        while body.len() < length {
            match more(stream, &mut body) {
                Ok(true) => {}
                _ => return Fetch::Broken,
            }
        }
        body.truncate(length);
        return Fetch::Response { status, headers, body };
    }
    if status == 204 || status == 304 {
        return Fetch::Response { status, headers, body: Vec::new() };
    }
    loop {
        match more(stream, &mut body) {
            Ok(true) => {}
            Ok(false) => break,
            Err(_) => return Fetch::Broken,
        }
    }
    Fetch::Response { status, headers, body }
}

/// Can a TCP connection be opened (the TypeScript's probe after a timeout:
/// `net.createConnection({ host, port, timeout: 3000 })`)?
pub fn probe(host: &str, port: u16) -> bool {
    let Ok(ip) = host.parse::<std::net::Ipv4Addr>() else { return false };
    TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_millis(3000)).is_ok()
}
