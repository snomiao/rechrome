//! JavaScript strings as the TypeScript sees them: UTF-16 code units, with
//! its white space, its `trim`, its line terminators and `JSON.stringify`.
//! What depends on Unicode data comes from `unicode_gen.rs`, which bun wrote
//! (rs/gen/unicode.mjs), never from Rust's own tables.

use crate::json::JsStr;
use crate::unicode_gen::{JS_SPACE, LOWER_SPECIAL};

pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// The code units of a string `JSON.parse` gave.
pub fn js_units(s: &JsStr) -> Vec<u16> {
    s.lone.clone().unwrap_or_else(|| units(&s.text))
}

/// As bun writes a string to a stream: a lone surrogate becomes U+FFFD.
pub fn lossy(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `/\s/`.
pub fn is_space(unit: u16) -> bool {
    JS_SPACE.binary_search(&unit).is_ok()
}

/// What `.` does not match and what `^` and `$` stop at under `m`.
pub fn is_line_terminator(unit: u16) -> bool {
    matches!(unit, 0x0A | 0x0D | 0x2028 | 0x2029)
}

/// `String.prototype.trim`.
pub fn trim(units: &[u16]) -> &[u16] {
    let start = units.iter().position(|&u| !is_space(u)).unwrap_or(units.len());
    let end = units.iter().rposition(|&u| !is_space(u)).map_or(start, |i| i + 1);
    &units[start..end.max(start)]
}

/// `trim` for text that is known to be well formed.
pub fn trim_str(text: &str) -> String {
    lossy(trim(&units(text)))
}

/// `JSON.stringify(string)`.
pub fn quote(units: &[u16]) -> String {
    let mut out = String::with_capacity(units.len() + 2);
    out.push('"');
    for c in char::decode_utf16(units.iter().copied()) {
        match c {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

pub fn quote_str(text: &str) -> String {
    quote(&units(text))
}

/// `JSON.stringify(string)` with every unit outside ASCII escaped, for a
/// child that reads it back with `JSON.parse` (the same string).
pub fn quote_ascii(units: &[u16]) -> String {
    let mut out = String::with_capacity(units.len() + 2);
    out.push('"');
    for &u in units {
        match u {
            0x22 => out.push_str("\\\""),
            0x5C => out.push_str("\\\\"),
            0x20..=0x7E => out.push(u as u8 as char),
            _ => out.push_str(&format!("\\u{u:04x}")),
        }
    }
    out.push('"');
    out
}

/// A placeholder for a code unit that is not ASCII and not in
/// `LOWER_SPECIAL`: it lowercases to as many units, none of them ASCII, and
/// it is compared only with ASCII text.
pub const NOT_ASCII: u16 = 0xFFFF;

/// `toLowerCase()` as far as a comparison with ASCII text can tell: ASCII
/// lowercased, the special code points as bun lowercases them, every other
/// unit as `NOT_ASCII` (the same length as bun's lower case).
pub fn lower_for_ascii(units: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(units.len());
    for c in char::decode_utf16(units.iter().copied()) {
        match c {
            Ok(c) if c.is_ascii() => out.push(c.to_ascii_lowercase() as u16),
            Ok(c) => match LOWER_SPECIAL.iter().find(|(cp, _)| *cp == c as u32) {
                Some((_, lower)) => out.extend(lower.iter().map(|&u| if u < 0x80 { u } else { NOT_ASCII })),
                None => out.extend(std::iter::repeat_n(NOT_ASCII, c.len_utf16())),
            },
            Err(_) => out.push(NOT_ASCII),
        }
    }
    out
}

pub fn find(hay: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return (from <= hay.len()).then_some(from);
    }
    if hay.len() < needle.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()] == *needle)
}

pub fn contains(hay: &[u16], needle: &str) -> bool {
    find(hay, &units(needle), 0).is_some()
}

/// Does `needle` (ASCII) occur at `at`, ASCII letters in any case? The
/// matching of a non-unicode `/i` regex: it never folds a unit outside ASCII
/// into ASCII.
pub fn ascii_ci_at(hay: &[u16], at: usize, needle: &str) -> bool {
    let n = needle.as_bytes();
    at + n.len() <= hay.len() && n.iter().enumerate().all(|(i, &b)| hay[at + i] < 0x80 && (hay[at + i] as u8).eq_ignore_ascii_case(&b))
}

pub fn ascii_ci_find(hay: &[u16], needle: &str, from: usize) -> Option<usize> {
    let n = needle.len();
    if hay.len() < n {
        return None;
    }
    (from..=hay.len() - n).find(|&i| ascii_ci_at(hay, i, needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strings() {
        assert_eq!(lossy(trim(&units("\u{feff} a b\u{3000}\r\n"))), "a b");
        assert_eq!(lossy(trim(&units("\u{85}x"))), "\u{85}x");
        assert_eq!(trim(&units(" \t ")), &[] as &[u16]);
        assert_eq!(quote(&[0x61, 0xD800, 0x22, 0x1, 0xE9]), "\"a\\ud800\\\"\\u0001é\"");
        assert_eq!(quote_ascii(&[0x61, 0xD800, 0xE9, 0x0A]), "\"a\\ud800\\u00e9\\u000a\"");
        assert_eq!(lower_for_ascii(&units("AbÇ\u{130}\u{212A}😀")), vec![0x61, 0x62, NOT_ASCII, 0x69, NOT_ASCII, 0x6B, NOT_ASCII, NOT_ASCII]);
        assert!(ascii_ci_at(&units("xOPEN"), 1, "open"));
        assert!(!ascii_ci_at(&units("\u{131}"), 0, "i"));
    }
}
