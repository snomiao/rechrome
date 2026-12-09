//! Plain HTTP/1.1 over a TCP socket, for the one transport the binary takes
//! (http:// to an IPv4 address), read as bun's fetch reads it (checked
//! against bun 1.4.5). What can go wrong is told apart by whether the request
//! can have reached the daemon: a connection that never opened is `NotSent`
//! or `Refused`, and the caller may still hand back. Once it is open,
//! everything is an answer (a request that cannot be written fails as bun's
//! fetch does when the connection closes).

use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

pub enum Fetch {
    /// No connection was made: nothing reached the daemon.
    NotSent,
    /// The connection was refused: nothing reached the daemon (bun's
    /// ECONNREFUSED).
    Refused,
    /// The deadline passed before the answer's head was in.
    Timeout,
    /// The request was sent and fetch() rejects with this message, as bun
    /// words it.
    Rejected(String),
    /// The request was sent and the answer's head is one the binary does not
    /// read.
    Unreadable,
    /// The answer: its status, its headers (names in lower case) and its
    /// body, `Err` where reading the body fails (res.text() rejects).
    Response { status: u16, headers: Vec<(String, String)>, body: Result<Vec<u8>, ()> },
}

pub struct Request<'a> {
    pub host: &'a str,
    pub port: u16,
    /// `Host:` as the URL names it.
    pub host_header: &'a str,
    /// The URL as fetch() was given it, for bun's messages.
    pub url: &'a str,
    pub method: &'a str,
    pub target: &'a str,
    pub headers: Vec<(&'a str, String)>,
    pub body: Option<&'a [u8]>,
    /// None: wait as long as it takes (bun's fetch without a signal).
    pub deadline: Option<Instant>,
    /// At most this long for the TCP connection, after which the request
    /// counts as not sent (the caller can still hand back).
    pub connect_cap: Option<Duration>,
}

/// bun's text after a fetch() failure it names with `code`.
fn fetching(code: &str, url: &str) -> String {
    format!("{code} fetching \"{url}\". For more information, pass `verbose: true` in the second argument to fetch()")
}

/// bun's message for a connection closed before the answer's head was in.
pub const ECONNRESET: &str = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

/// bun's message for a refused connection.
pub const ECONNREFUSED: &str = "ECONNREFUSED: Unable to connect. Is the computer able to access the url?";

/// The most header lines bun takes in an answer.
const MAX_HEADERS: usize = 256;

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
    match connect(req) {
        Ok(stream) => send(stream, req),
        Err(failed) => failed,
    }
}

/// The connection fetch() opens for `req`, or how that failed (`NotSent`,
/// `Refused`, `Timeout`): nothing has reached the daemon either way.
pub fn connect(req: &Request) -> Result<TcpStream, Fetch> {
    let Ok(ip) = req.host.parse::<std::net::Ipv4Addr>() else { return Err(Fetch::NotSent) };
    let addr = SocketAddr::from((ip, req.port));
    let left = match remaining(req.deadline) {
        Err(()) => return Err(Fetch::Timeout),
        Ok(left) => left,
    };
    let (limit, capped) = match (left, req.connect_cap) {
        (Some(l), Some(c)) if c < l => (Some(c), true),
        (None, Some(c)) => (Some(c), true),
        (l, _) => (l, false),
    };
    let stream = match limit {
        None => TcpStream::connect(addr),
        Some(limit) => TcpStream::connect_timeout(&addr, limit),
    };
    match stream {
        Ok(stream) => Ok(stream),
        Err(e) if e.kind() == ErrorKind::ConnectionRefused => Err(Fetch::Refused),
        // The fetch's own signal fired while it was still connecting.
        Err(e) if e.kind() == ErrorKind::TimedOut && !capped && req.deadline.is_some() => Err(Fetch::Timeout),
        Err(_) => Err(Fetch::NotSent),
    }
}

/// `req` over a connection `connect` opened, and the answer.
pub fn send(mut stream: TcpStream, req: &Request) -> Fetch {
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
    // From here the daemon may have seen (a part of) the request: whatever
    // happens is an answer of fetch's, never `NotSent`.
    match remaining(req.deadline) {
        Err(()) => return Fetch::Timeout,
        Ok(left) => {
            let _ = stream.set_write_timeout(left);
        }
    }
    if let Err(e) = stream.write_all(&bytes).and_then(|()| stream.flush()) {
        return match e.kind() {
            ErrorKind::WouldBlock | ErrorKind::TimedOut => Fetch::Timeout,
            _ => Fetch::Rejected(ECONNRESET.into()),
        };
    }
    read_response(&mut stream, req.deadline, req.url)
}

/// How a read went: more bytes, the end of the stream, the deadline, a
/// connection the peer closed (reset), or another failure.
enum Got {
    More,
    End,
    Deadline,
    Reset,
    Failed,
}

/// Reads more of the stream into `buf`.
fn fill(stream: &mut TcpStream, buf: &mut Vec<u8>, deadline: Option<Instant>) -> Got {
    let Ok(left) = remaining(deadline) else { return Got::Deadline };
    let _ = stream.set_read_timeout(left);
    let mut chunk = [0u8; 65536];
    match stream.read(&mut chunk) {
        Ok(0) => Got::End,
        Ok(n) => {
            buf.extend_from_slice(&chunk[..n]);
            Got::More
        }
        Err(e) => match e.kind() {
            ErrorKind::WouldBlock | ErrorKind::TimedOut => Got::Deadline,
            ErrorKind::Interrupted => Got::More,
            ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::UnexpectedEof | ErrorKind::BrokenPipe => Got::Reset,
            _ => Got::Failed,
        },
    }
}

/// The tokens of a list-valued header, given once or more: trimmed, the
/// empty ones left out.
pub fn tokens(headers: &[(String, String)], name: &str) -> Vec<String> {
    headers
        .iter()
        .filter(|(n, _)| n == name)
        .flat_map(|(_, v)| v.split(',').map(|t| t.trim_matches([' ', '\t']).to_string()).collect::<Vec<_>>())
        .filter(|t| !t.is_empty())
        .collect()
}

fn read_response(stream: &mut TcpStream, deadline: Option<Instant>, url: &str) -> Fetch {
    let mut buf = Vec::new();
    let (status, headers, body_start) = loop {
        let mut parsed = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut response = httparse::Response::new(&mut parsed);
        match response.parse(&buf) {
            Ok(httparse::Status::Complete(n)) => {
                let status = response.code.unwrap_or(0);
                let headers: Vec<(String, String)> = response.headers.iter().map(|h| (h.name.to_ascii_lowercase(), String::from_utf8_lossy(h.value).into_owned())).collect();
                if status == 101 {
                    return Fetch::Rejected(fetching("UnrequestedUpgrade", url));
                }
                // An informational answer (100 Continue, 103 Early Hints):
                // bun reads on to the final one.
                if (100..200).contains(&status) {
                    buf.drain(..n);
                    continue;
                }
                break (status, headers, n);
            }
            Ok(httparse::Status::Partial) => match fill(stream, &mut buf, deadline) {
                Got::More => {}
                Got::End | Got::Reset => return Fetch::Rejected(ECONNRESET.into()),
                Got::Deadline => return Fetch::Timeout,
                Got::Failed => return Fetch::Unreadable,
            },
            Err(httparse::Error::TooManyHeaders) => return Fetch::Rejected(fetching("Malformed_HTTP_Response", url)),
            Err(_) => return Fetch::Unreadable,
        }
    };
    let mut body = buf.split_off(body_start);
    let transfer = tokens(&headers, "transfer-encoding");
    let chunked = transfer.last().is_some_and(|t| t.eq_ignore_ascii_case("chunked"));
    if !chunked && !transfer.iter().all(|t| t.eq_ignore_ascii_case("identity")) {
        return Fetch::Rejected(fetching("UnsupportedTransferEncoding", url));
    }
    let lengths: Vec<&str> = headers.iter().filter(|(n, _)| n == "content-length").map(|(_, v)| v.trim_matches([' ', '\t'])).collect();
    if !chunked && lengths.windows(2).any(|w| w[0] != w[1]) {
        return Fetch::Unreadable;
    }
    let length = match lengths.first() {
        Some(text) if !chunked => match text.parse::<usize>() {
            Ok(n) if text.bytes().all(|b| b.is_ascii_digit()) => Some(n),
            _ => return Fetch::Unreadable,
        },
        _ => None,
    };
    let body = if chunked {
        read_chunked(stream, body, deadline)
    } else if let Some(length) = length {
        loop {
            if body.len() >= length {
                body.truncate(length);
                break Ok(body);
            }
            match fill(stream, &mut body, deadline) {
                Got::More => {}
                _ => break Err(()),
            }
        }
    } else if status == 204 || status == 304 {
        Ok(Vec::new())
    } else {
        loop {
            match fill(stream, &mut body, deadline) {
                Got::More => {}
                Got::End => break Ok(body),
                _ => break Err(()),
            }
        }
    };
    Fetch::Response { status, headers, body }
}

/// A chunked body, from what has been read of it so far.
fn read_chunked(stream: &mut TcpStream, mut body: Vec<u8>, deadline: Option<Instant>) -> Result<Vec<u8>, ()> {
    let mut out = Vec::new();
    let mut at = 0;
    loop {
        // A chunk-size line.
        let line_end = loop {
            if let Some(i) = body[at..].windows(2).position(|w| w == b"\r\n") {
                break at + i;
            }
            match fill(stream, &mut body, deadline) {
                Got::More => {}
                _ => return Err(()),
            }
        };
        let line = String::from_utf8_lossy(&body[at..line_end]).to_string();
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| ())?;
        at = line_end + 2;
        if size == 0 {
            return Ok(out);
        }
        let end = at.checked_add(size).ok_or(())?;
        let next = end.checked_add(2).ok_or(())?;
        while body.len() < next {
            match fill(stream, &mut body, deadline) {
                Got::More => {}
                _ => return Err(()),
            }
        }
        if &body[end..next] != b"\r\n" {
            return Err(());
        }
        out.extend_from_slice(&body[at..end]);
        at = next;
    }
}

/// The body as bun's fetch hands it on: decoded by the one coding the
/// Content-Encoding header names (gzip, x-gzip, deflate, br or zstd, in any
/// case, "identity" and empty tokens left out); left as it is when it names
/// none, more than one or another. `None`: the binary cannot say what bun
/// makes of it (bun fails on a body its coding does not decode).
pub fn decode_body(headers: &[(String, String)], body: &[u8]) -> Option<Vec<u8>> {
    let codings: Vec<String> = tokens(headers, "content-encoding").into_iter().filter(|t| !t.eq_ignore_ascii_case("identity")).collect();
    let [coding] = codings.as_slice() else { return Some(body.to_vec()) };
    let coding = coding.to_ascii_lowercase();
    if !matches!(coding.as_str(), "gzip" | "x-gzip" | "deflate" | "br" | "zstd") {
        return Some(body.to_vec());
    }
    if body.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    match coding.as_str() {
        "gzip" | "x-gzip" => {
            // Members one after another; bytes after a member that do not
            // start another are left unread.
            let mut rest = body;
            loop {
                let mut decoder = flate2::bufread::GzDecoder::new(&mut rest);
                decoder.read_to_end(&mut out).ok()?;
                drop(decoder);
                match rest {
                    [] => break,
                    [0x1f, 0x8b, ..] => continue,
                    [0x1f] | [0x1f, ..] => return None,
                    _ => break,
                }
            }
        }
        "deflate" => {
            // zlib-wrapped when the first two bytes are a zlib header, raw
            // otherwise; what follows the stream is left unread.
            let zlib = body.len() >= 2 && body[0] & 0x0f == 8 && (u16::from(body[0]) << 8 | u16::from(body[1])) % 31 == 0;
            if zlib {
                flate2::bufread::ZlibDecoder::new(body).read_to_end(&mut out).ok()?;
            } else {
                flate2::bufread::DeflateDecoder::new(body).read_to_end(&mut out).ok()?;
            }
        }
        "br" => {
            brotli_decompressor::Decompressor::new(body, 4096).read_to_end(&mut out).ok()?;
        }
        _ => {
            // zstd: frames one after another, to the last byte.
            let mut rest = body;
            while !rest.is_empty() {
                let mut decoder = ruzstd::decoding::StreamingDecoder::new(&mut rest).ok()?;
                decoder.read_to_end(&mut out).ok()?;
            }
        }
    }
    Some(out)
}

/// Can a TCP connection be opened (the TypeScript's probe after a timeout:
/// `net.createConnection({ host, port, timeout: 3000 })`)?
pub fn probe(host: &str, port: u16) -> bool {
    let Ok(ip) = host.parse::<std::net::Ipv4Addr>() else { return false };
    TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_millis(3000)).is_ok()
}
