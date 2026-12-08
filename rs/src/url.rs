//! RECHROME_URL as rechrome.ts reads it (parseUrl, serviceUrl,
//! normalizePrefix, shareLinkParts), for the one shape the binary takes:
//! `http://` + an IPv4 address written as the URL parser writes it, an
//! optional port, a plain path, and a query and fragment of characters the
//! parser leaves as they are. Everything else (https, host names, localhost,
//! IPv6, other schemes, percent-escapes in the path, `.` segments, WebRTC
//! links) is handed back.

use crate::js_fallback::HandBack;
use crate::token;

#[derive(Clone, Debug, PartialEq)]
pub struct RechUrl {
    /// `u.hostname`.
    pub host: String,
    /// The port the URL names, `None` for none (or 80, which the parser drops).
    pub port: Option<u16>,
    /// `normalizePrefix(u.pathname)`.
    pub prefix: String,
    pub username: String,
    /// `u.search` without its `?` (empty when there is none).
    pub query: String,
    /// `u.hash` without its `#` (empty when there is none).
    pub fragment: String,
}

fn unreserved(c: u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'~' | b'-')
}

/// Characters, and %HH escapes, that the parser keeps as they are in a query
/// or a fragment of an http URL.
fn plain_component(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'%' {
            if !(b.get(i + 1).is_some_and(u8::is_ascii_hexdigit) && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit)) {
                return false;
            }
            i += 3;
            continue;
        }
        if !(unreserved(c) || matches!(c, b'!' | b'$' | b'&' | b'(' | b')' | b'*' | b'+' | b',' | b';' | b'=' | b':' | b'@' | b'/' | b'?')) {
            return false;
        }
        i += 1;
    }
    true
}

fn userinfo_part(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if !(b.get(i + 1).is_some_and(u8::is_ascii_hexdigit) && b.get(i + 2).is_some_and(u8::is_ascii_hexdigit)) {
                return false;
            }
            i += 3;
        } else if unreserved(b[i]) {
            i += 1;
        } else {
            return false;
        }
    }
    true
}

/// An IPv4 address as the URL parser serializes it.
fn canonical_ipv4(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|c| c.is_ascii_digit()) && (p.len() == 1 || !p.starts_with('0')) && p.parse::<u16>().is_ok_and(|n| n <= 255))
}

/// The strict grammar; `HandBack` for anything outside it.
pub fn parse(raw: &str) -> Result<RechUrl, HandBack> {
    let rest = raw.strip_prefix("http://").ok_or(HandBack)?;
    let (rest, fragment) = match rest.split_once('#') {
        Some((r, f)) => (r, f),
        None => (rest, ""),
    };
    let (rest, query) = match rest.split_once('?') {
        Some((r, q)) => (r, q),
        None => (rest, ""),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if !plain_component(query) || !plain_component(fragment) {
        return Err(HandBack);
    }
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    let username = match userinfo {
        Some(u) => {
            let (user, pass) = u.split_once(':').unwrap_or((u, ""));
            if !userinfo_part(user) || !userinfo_part(pass) {
                return Err(HandBack);
            }
            user.to_string()
        }
        None => String::new(),
    };
    let (host, port) = match hostport.split_once(':') {
        Some((h, p)) => {
            if p.is_empty() || p.len() > 5 || !p.bytes().all(|c| c.is_ascii_digit()) {
                return Err(HandBack);
            }
            let n: u32 = p.parse().map_err(|_| HandBack)?;
            // Port 0 reads as 80 in parseUrl but connects to 0: handed back.
            if n == 0 || n > 65535 {
                return Err(HandBack);
            }
            (h, if n == 80 { None } else { Some(n as u16) })
        }
        None => (hostport, None),
    };
    if !canonical_ipv4(host) {
        return Err(HandBack);
    }
    let stripped = path.trim_matches('/');
    let prefix = if stripped.is_empty() {
        "/".to_string()
    } else {
        for segment in stripped.split('/') {
            if segment.is_empty() || segment == "." || segment == ".." || !segment.bytes().all(unreserved) {
                return Err(HandBack);
            }
        }
        format!("/{stripped}/")
    };
    // Single-dot segments the parser would drop (`/./`, `/a/.`) never get
    // here: they fail the segment rule above, as `..` does.
    Ok(RechUrl { host: host.to_string(), port, prefix, username, query: query.to_string(), fragment: fragment.to_string() })
}

/// `URLSearchParams(text).get(name)`.
pub fn search_get(text: &str, name: &str) -> Option<String> {
    form_urlencoded::parse(text.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

impl RechUrl {
    /// `parseInt(u.port) || defaultPort`.
    pub fn port_number(&self) -> u16 {
        self.port.unwrap_or(80)
    }

    /// `u.host`.
    pub fn host_port(&self) -> String {
        match self.port {
            Some(p) => format!("{}:{p}", self.host),
            None => self.host.clone(),
        }
    }

    fn fragment_params(&self) -> &str {
        self.fragment.strip_prefix('?').unwrap_or(&self.fragment)
    }

    /// parseUrl's `param(name)`: the fragment's, else the query's.
    pub fn param(&self, name: &str) -> Option<String> {
        search_get(self.fragment_params(), name).or_else(|| search_get(&self.query, name))
    }

    /// The fragment's first `&`-part, when it has the shape of a rech1_ token.
    fn share_token(&self) -> Option<&str> {
        let token = self.fragment.split('&').next().unwrap_or("");
        token::looks_like_token(token).then_some(token)
    }

    /// shareLinkParts(url).webrtc: a link that goes through a local bridge.
    pub fn webrtc(&self) -> bool {
        if self.share_token().is_none() {
            return false;
        }
        let rest: Vec<&str> = self.fragment.split('&').skip(1).collect();
        search_get(&rest.join("&"), "via").as_deref() == Some("webrtc")
    }

    /// parseUrl's `key`: a rech1_ token's bearer, else the fragment's key,
    /// else the user name.
    pub fn key(&self) -> String {
        if let Some(bearer) = self.share_token().and_then(token::bearer_of) {
            return bearer;
        }
        search_get(self.fragment_params(), "key").unwrap_or_else(|| self.username.clone())
    }

    /// `serviceUrl(raw, route)`: the URL and the request target.
    pub fn service_url(&self, route: &str) -> Option<(String, String)> {
        let mut url = url::Url::parse(&format!("http://{}/", self.host_port())).ok()?;
        url.set_path(&format!("{}{}", self.prefix, route.trim_start_matches('/')));
        let target = url.path().to_string();
        Some((url.to_string(), target))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shape_taken() {
        let u = parse("http://user:pw@10.0.0.2:8080/a/b/?profile=x%40y#key=k&token=t").unwrap();
        assert_eq!(u.host, "10.0.0.2");
        assert_eq!(u.port, Some(8080));
        assert_eq!(u.prefix, "/a/b/");
        assert_eq!(u.key(), "k");
        assert_eq!(u.param("profile").as_deref(), Some("x@y"));
        assert_eq!(u.param("token").as_deref(), Some("t"));
        assert_eq!(u.service_url("run").unwrap(), ("http://10.0.0.2:8080/a/b/run".into(), "/a/b/run".into()));
        assert_eq!(parse("http://1.2.3.4:80").unwrap().host_port(), "1.2.3.4");
        assert_eq!(parse("http://1.2.3.4:080").unwrap().port, None);
        for bad in ["https://1.2.3.4/", "http://localhost:1/", "http://01.2.3.4/", "http://1.2.3/", "http://[::1]:1/", "http://1.2.3.4:0/", "http://1.2.3.4:65536/", "http://1.2.3.4/a//b", "http://1.2.3.4/./", "http://1.2.3.4/%41", "http://1.2.3.4/#a b", "HTTP://1.2.3.4/", "http://1.2.3.4:/"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
