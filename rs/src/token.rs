//! The rech1_ token format (token.ts) and the bearer derived from a token
//! (secret.ts bearerOf): what a rech1_ link authenticates with over HTTP.

use hkdf::Hkdf;
use sha2::Sha256;

const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const KINDS: [&str; 4] = ["invite", "reusable", "device", "admin"];
const BODY_LEN: usize = 22;
const SUM_LEN: usize = 6;
const SECRET_BYTES: usize = 16;

fn is_b58(c: u8) -> bool {
    ALPHABET.contains(&c)
}

/// The parts of `^rech1_(?:(kind)_)?(B58{22})(B58{6})$` (EXACT), on a token
/// already trimmed.
fn exact(token: &str) -> Option<(Option<&'static str>, &str, &str)> {
    let rest = token.strip_prefix("rech1_")?;
    let (kind, rest) = match KINDS.iter().find(|k| rest.strip_prefix(**k).is_some_and(|r| r.starts_with('_'))) {
        Some(k) => (Some(*k), &rest[k.len() + 1..]),
        None => (None, rest),
    };
    if rest.len() != BODY_LEN + SUM_LEN || !rest.bytes().all(is_b58) {
        return None;
    }
    Some((kind, &rest[..BODY_LEN], &rest[BODY_LEN..]))
}

/// `looksLikeToken`: the shape, whether or not the checksum holds. The caller
/// trims (only ASCII reaches here).
pub fn looks_like_token(text: &str) -> bool {
    exact(text).is_some()
}

/// `unbase58(text, length)`.
fn unbase58(text: &str, length: usize) -> Option<Vec<u8>> {
    // Big-endian bytes, one more than needed to see leftover bits.
    let mut n = vec![0u8; length + 1];
    for c in text.bytes() {
        let digit = ALPHABET.iter().position(|&a| a == c)? as u32;
        let mut carry = digit;
        for byte in n.iter_mut().rev() {
            let v = u32::from(*byte) * 58 + carry;
            *byte = (v & 0xff) as u8;
            carry = v >> 8;
        }
        if carry != 0 {
            return None;
        }
    }
    (n[0] == 0).then(|| n[1..].to_vec())
}

/// `base58(bytes, width)`.
fn base58(bytes: &[u8], width: usize) -> Option<String> {
    let mut n = bytes.to_vec();
    let mut digits = Vec::new();
    while n.iter().any(|&b| b != 0) {
        let mut rem = 0u32;
        for byte in n.iter_mut() {
            let v = (rem << 8) | u32::from(*byte);
            *byte = (v / 58) as u8;
            rem = v % 58;
        }
        digits.push(ALPHABET[rem as usize]);
    }
    if digits.len() > width {
        return None;
    }
    digits.resize(width, b'1');
    digits.reverse();
    String::from_utf8(digits).ok()
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in bytes {
        let mut x = (c ^ u32::from(b)) & 0xff;
        for _ in 0..8 {
            x = if x & 1 != 0 { 0xedb8_8320 ^ (x >> 1) } else { x >> 1 };
        }
        c = x ^ (c >> 8);
    }
    c ^ 0xffff_ffff
}

/// The secret of a token whose checksum holds (`parseToken(...).ok`).
fn secret_of(token: &str) -> Option<Vec<u8>> {
    let (kind, body, sum) = exact(token)?;
    let secret = unbase58(body, SECRET_BYTES)?;
    let sum = unbase58(sum, 4)?;
    let mut covered = Vec::new();
    if let Some(kind) = kind {
        covered.extend_from_slice(kind.as_bytes());
        covered.push(b'_');
    }
    covered.extend_from_slice(&secret);
    (crc32(&covered).to_be_bytes().as_slice() == sum.as_slice()).then_some(secret)
}

/// `bearerOf(token)`, or `None` where it throws (a damaged token).
pub fn bearer_of(token: &str) -> Option<String> {
    let secret = secret_of(token)?;
    let hk = Hkdf::<Sha256>::new(Some(&[]), &secret);
    let mut okm = [0u8; 24];
    hk.expand(b"rech/bearer", &mut okm).ok()?;
    Some(format!("rb_{}", base58(&okm, 33)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_shapes() {
        assert_eq!(base58(&[0, 0, 1], 4).as_deref(), Some("1112"));
        assert_eq!(unbase58("1112", 3), Some(vec![0, 0, 1]));
        assert_eq!(unbase58("zzzzzz", 4), None);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert!(!looks_like_token("rech1_short"));
        // Written by token.ts formatToken and secret.ts bearerOf under bun.
        for t in ["rech1_1NmYDJfwYj6ttvjUabHmAs1eFBfU", "rech1_device_1NmYDJfwYj6ttvjUabHmAs66BBBz", "rech1_invite_1NmYDJfwYj6ttvjUabHmAs4RLiQt"] {
            assert_eq!(bearer_of(t).as_deref(), Some("rb_6CbBMBmMgLkHcrcE13AGNrq5dw67zA1Wv"), "{t}");
        }
        assert_eq!(bearer_of("rech1_device_1NmYDJfwYj6ttvjUabHmAs1eFBfU"), None);
        assert!(looks_like_token("rech1_device_1NmYDJfwYj6ttvjUabHmAs1eFBfU"));
    }
}
