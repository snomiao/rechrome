#![allow(dead_code)]
//! JSON as the TypeScript reads and writes it: `JSON.parse`, `String(value)`
//! (what a template literal does), and `JSON.stringify`.
//!
//! JavaScriptCore's JSON.parse takes any depth of nesting (5,000,000 levels
//! were tried), and so does `parse` here: it keeps its own stack, and so does
//! dropping a value. What bun does with a value recursively ends somewhere
//! deeper with a RangeError (String() of nested arrays near 4,300 levels,
//! JSON.stringify near 40,000, by the stack): `js_string` and `pretty` go to
//! `MAX_NEST` levels only, and say `None` beyond.
//!
//! A string that had a lone surrogate (`"\ud800"`) cannot be held in a Rust
//! `String`: its text has U+FFFD in that place, which is what bun writes for
//! it on a stream, and its UTF-16 code units are kept beside it, so that it
//! can be written back as JSON.stringify writes it.

use std::collections::HashMap;

/// How deep `js_string` and `pretty` go: well within what bun does on every
/// system the port is proven on.
pub const MAX_NEST: usize = 1000;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct JsStr {
    pub text: String,
    /// The UTF-16 code units, for a string with a lone surrogate only.
    pub lone: Option<Vec<u16>>,
}

impl JsStr {
    pub fn plain(text: impl Into<String>) -> JsStr {
        JsStr { text: text.into(), lone: None }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(JsStr),
    Arr(Vec<Value>),
    /// In the order the keys first appeared; a key given twice keeps its
    /// first place and its last value, as `JSON.parse` leaves it.
    Obj(Vec<(JsStr, Value)>),
}

/// Dropping a value nested a million levels deep must not use a million
/// frames of the stack.
impl Drop for Value {
    fn drop(&mut self) {
        let mut stack: Vec<Value> = match self {
            Value::Arr(items) if !items.is_empty() => std::mem::take(items),
            Value::Obj(entries) if !entries.is_empty() => std::mem::take(entries).into_iter().map(|(_, v)| v).collect(),
            _ => return,
        };
        while let Some(mut value) = stack.pop() {
            match &mut value {
                Value::Arr(items) => stack.append(items),
                Value::Obj(entries) => stack.extend(std::mem::take(entries).into_iter().map(|(_, v)| v)),
                _ => {}
            }
        }
    }
}

impl Value {
    /// `value[key]` for an object's own key; `None` for a key it lacks or a
    /// value that is not an object (callers that look into other values
    /// decide first).
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Obj(entries) => entries.iter().find(|(k, _)| k.lone.is_none() && k.text == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// Takes `key` out of an object.
    pub fn take(&mut self, key: &str) -> Option<Value> {
        match self {
            Value::Obj(entries) => {
                let i = entries.iter().position(|(k, _)| k.lone.is_none() && k.text == key)?;
                Some(entries.remove(i).1)
            }
            _ => None,
        }
    }

    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Str(s) if s.lone.is_none() => Some(&s.text),
            _ => None,
        }
    }

    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Num(n) => *n != 0.0 && !n.is_nan(),
            Value::Str(s) => !s.text.is_empty(),
            Value::Arr(_) | Value::Obj(_) => true,
        }
    }
}

/// `JSON.parse(text)`, or `None` where it throws.
pub fn parse(text: &str) -> Option<Value> {
    Parser { s: text.as_bytes(), i: 0, text }.document().map(|(value, _)| value)
}

/// `parse`, and whether an object in it had a key twice (bun warns about
/// that in a package.json or tsconfig.json).
pub fn parse_noting_duplicates(text: &str) -> Option<(Value, bool)> {
    Parser { s: text.as_bytes(), i: 0, text }.document()
}

struct Parser<'a> {
    s: &'a [u8],
    i: usize,
    text: &'a str,
}

/// A container whose end has not been read yet.
enum Open {
    Arr(Vec<Value>),
    /// The entries so far, an index of their keys once there are many, and
    /// the key of the value being read.
    Obj(Vec<(JsStr, Value)>, Option<HashMap<JsStr, usize>>, JsStr),
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.s.len() && matches!(self.s[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }

    fn eat(&mut self, word: &[u8]) -> bool {
        if self.s.get(self.i..).is_some_and(|rest| rest.starts_with(word)) {
            self.i += word.len();
            true
        } else {
            false
        }
    }

    /// The whole text as one value, without recursion.
    fn document(&mut self) -> Option<(Value, bool)> {
        let mut open: Vec<Open> = Vec::new();
        let mut duplicates = false;
        loop {
            self.ws();
            let mut value = match *self.s.get(self.i)? {
                b'[' => {
                    self.i += 1;
                    self.ws();
                    if self.eat(b"]") {
                        Value::Arr(Vec::new())
                    } else {
                        open.push(Open::Arr(Vec::new()));
                        continue;
                    }
                }
                b'{' => {
                    self.i += 1;
                    self.ws();
                    if self.eat(b"}") {
                        Value::Obj(Vec::new())
                    } else {
                        let key = self.key()?;
                        open.push(Open::Obj(Vec::new(), None, key));
                        continue;
                    }
                }
                b'"' => Value::Str(self.string()?),
                b't' if self.eat(b"true") => Value::Bool(true),
                b'f' if self.eat(b"false") => Value::Bool(false),
                b'n' if self.eat(b"null") => Value::Null,
                b'-' | b'0'..=b'9' => self.number()?,
                _ => return None,
            };
            // The value is whole: it goes into the container it is in, and
            // every container that ends after it is whole too.
            loop {
                self.ws();
                match open.last_mut() {
                    None => return (self.i == self.s.len()).then_some((value, duplicates)),
                    Some(Open::Arr(items)) => {
                        items.push(value);
                        if self.eat(b",") {
                            break;
                        }
                        if !self.eat(b"]") {
                            return None;
                        }
                        let Some(Open::Arr(items)) = open.pop() else { return None };
                        value = Value::Arr(items);
                    }
                    Some(Open::Obj(entries, index, key)) => {
                        let key = std::mem::replace(key, JsStr::plain(""));
                        if insert(entries, index, key, value) {
                            duplicates = true;
                        }
                        if self.eat(b",") {
                            self.ws();
                            let next = self.key()?;
                            if let Some(Open::Obj(_, _, key)) = open.last_mut() {
                                *key = next;
                            }
                            break;
                        }
                        if !self.eat(b"}") {
                            return None;
                        }
                        let Some(Open::Obj(entries, _, _)) = open.pop() else { return None };
                        value = Value::Obj(entries);
                    }
                }
            }
        }
    }

    /// `"key" :`
    fn key(&mut self) -> Option<JsStr> {
        if self.s.get(self.i) != Some(&b'"') {
            return None;
        }
        let key = self.string()?;
        self.ws();
        self.eat(b":").then_some(key)
    }

    fn number(&mut self) -> Option<Value> {
        let start = self.i;
        let digits = |p: &mut Self| {
            let from = p.i;
            while p.i < p.s.len() && p.s[p.i].is_ascii_digit() {
                p.i += 1;
            }
            p.i - from
        };
        if self.s.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        match self.s.get(self.i) {
            Some(b'0') => self.i += 1,
            Some(b'1'..=b'9') => {
                digits(self);
            }
            _ => return None,
        }
        if self.s.get(self.i) == Some(&b'.') {
            self.i += 1;
            if digits(self) == 0 {
                return None;
            }
        }
        if matches!(self.s.get(self.i), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.s.get(self.i), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if digits(self) == 0 {
                return None;
            }
        }
        // Rust rounds a decimal to the nearest double as JavaScript does, and
        // takes one too large for a double as infinity, as JSON.parse does.
        self.text.get(start..self.i)?.parse::<f64>().ok().map(Value::Num)
    }

    fn hex4(&mut self) -> Option<u16> {
        let digits = self.text.get(self.i..self.i + 4)?;
        if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.i += 4;
        u16::from_str_radix(digits, 16).ok()
    }

    fn string(&mut self) -> Option<JsStr> {
        self.i += 1;
        let mut text = String::new();
        let mut units: Option<Vec<u16>> = None;
        let push = |text: &mut String, units: &mut Option<Vec<u16>>, c: char| {
            text.push(c);
            if let Some(units) = units {
                let mut buf = [0u16; 2];
                units.extend_from_slice(c.encode_utf16(&mut buf));
            }
        };
        loop {
            // A run of plain characters at once.
            let from = self.i;
            while self.i < self.s.len() && !matches!(self.s[self.i], b'"' | b'\\' | 0..=0x1f) {
                self.i += 1;
            }
            if self.i > from {
                let run = self.text.get(from..self.i)?;
                text.push_str(run);
                if let Some(units) = &mut units {
                    units.extend(run.encode_utf16());
                }
            }
            match *self.s.get(self.i)? {
                b'"' => {
                    self.i += 1;
                    return Some(JsStr { text, lone: units });
                }
                b'\\' => {
                    self.i += 1;
                    let e = *self.s.get(self.i)?;
                    self.i += 1;
                    let c = match e {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let unit = self.hex4()?;
                            if (0xD800..0xDC00).contains(&unit) && self.s.get(self.i..).is_some_and(|rest| rest.starts_with(b"\\u")) {
                                let save = self.i;
                                self.i += 2;
                                match self.hex4() {
                                    Some(low) if (0xDC00..0xE000).contains(&low) => {
                                        let c = 0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00);
                                        push(&mut text, &mut units, char::from_u32(c)?);
                                        continue;
                                    }
                                    _ => self.i = save,
                                }
                            }
                            match char::from_u32(u32::from(unit)) {
                                Some(c) => c,
                                None => {
                                    // A lone surrogate: from here on the
                                    // code units are kept too.
                                    let all = units.get_or_insert_with(|| text.encode_utf16().collect());
                                    all.push(unit);
                                    text.push('\u{FFFD}');
                                    continue;
                                }
                            }
                        }
                        _ => return None,
                    };
                    push(&mut text, &mut units, c);
                }
                _ => return None,
            }
        }
    }
}

/// Puts `key: value` into an object being read; says whether the key was
/// there already.
fn insert(entries: &mut Vec<(JsStr, Value)>, index: &mut Option<HashMap<JsStr, usize>>, key: JsStr, value: Value) -> bool {
    let found = match index {
        Some(map) => map.get(&key).copied(),
        None => entries.iter().position(|(k, _)| *k == key),
    };
    if let Some(i) = found {
        entries[i].1 = value;
        return true;
    }
    if let Some(map) = index {
        map.insert(key.clone(), entries.len());
    }
    entries.push((key, value));
    if index.is_none() && entries.len() > 16 {
        *index = Some(entries.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect());
    }
    false
}

/// `String(n)` for a number (Number::toString): the fewest digits that read
/// back as `n`, the nearest of them to `n`, and of two as near the even one.
pub fn number_text(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if n == 0.0 {
        return "0".into();
    }
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        return format!("{}", n as i64);
    }
    let (digits, exponent) = shortest_digits(n.abs());
    let k = digits.len() as i32;
    let point = exponent + 1;
    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat((-point) as usize))
    } else {
        let sign = if point - 1 < 0 { '-' } else { '+' };
        let mantissa = if k == 1 { digits.clone() } else { format!("{}.{}", &digits[..1], &digits[1..]) };
        format!("{mantissa}e{sign}{}", (point - 1).abs())
    };
    if n < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// The digits of `x` (finite, above 0) that Number::toString writes, and the
/// power of ten of the first. Rust's shortest digits are the nearest ones;
/// where two are as near (which takes 16 digits or more, and an exact value
/// ending in 5 one digit further), JavaScript takes the even one and Rust
/// may take the other.
fn shortest_digits(x: f64) -> (String, i32) {
    let split = |text: &str| -> (String, i32) {
        let (mantissa, exponent) = text.split_once('e').unwrap_or((text, "0"));
        (mantissa.chars().filter(|c| *c != '.').collect(), exponent.parse().unwrap_or(0))
    };
    let (digits, exponent) = split(&format!("{x:e}"));
    let k = digits.len();
    if k < 16 {
        return (digits, exponent);
    }
    // Every double has at most 767 significant digits: these are exact.
    let (mut exact, exact_exponent) = split(&format!("{x:.800e}"));
    while exact.len() > 1 && exact.ends_with('0') {
        exact.pop();
    }
    if exact_exponent != exponent || exact.len() != k + 1 || !exact.ends_with('5') {
        return (digits, exponent);
    }
    let lower = exact[..k].to_string();
    let Some(upper) = increment(&lower) else { return (digits, exponent) };
    let reads_back = |d: &str| format!("{d}e{}", exponent - k as i32 + 1).parse::<f64>().ok() == Some(x);
    let even = |d: &str| d.as_bytes()[k - 1].is_multiple_of(2);
    let mut chosen = match (reads_back(&lower), reads_back(&upper)) {
        (true, true) if even(&lower) => lower,
        (true, true) => upper,
        (true, false) => lower,
        (false, true) => upper,
        (false, false) => digits,
    };
    while chosen.len() > 1 && chosen.ends_with('0') {
        chosen.pop();
    }
    (chosen, exponent)
}

/// A string of decimal digits plus one, of the same length (`None` for all
/// nines).
fn increment(digits: &str) -> Option<String> {
    let mut bytes = digits.as_bytes().to_vec();
    for b in bytes.iter_mut().rev() {
        if *b == b'9' {
            *b = b'0';
        } else {
            *b += 1;
            return String::from_utf8(bytes).ok();
        }
    }
    None
}

/// `String(value)`, or `None` for arrays nested deeper than `MAX_NEST`.
pub fn js_string(value: &Value) -> Option<String> {
    js_string_at(value, 0)
}

fn js_string_at(value: &Value, depth: usize) -> Option<String> {
    Some(match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Num(n) => number_text(*n),
        Value::Str(s) => s.text.clone(),
        Value::Obj(_) => "[object Object]".into(),
        // Array.prototype.join: null and undefined items are empty.
        Value::Arr(items) => {
            if depth >= MAX_NEST {
                return None;
            }
            let mut out = String::new();
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                if *item != Value::Null {
                    out.push_str(&js_string_at(item, depth + 1)?);
                }
            }
            out
        }
    })
}

/// A string as `JSON.stringify` writes it.
pub fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        escape(&mut out, c);
    }
    out.push('"');
    out
}

/// A string as `JSON.stringify` writes it, a lone surrogate as `\udxxx`.
pub fn quote_js(s: &JsStr) -> String {
    let Some(units) = &s.lone else { return quote(&s.text) };
    let mut out = String::with_capacity(units.len() + 2);
    out.push('"');
    for item in char::decode_utf16(units.iter().copied()) {
        match item {
            Ok(c) => escape(&mut out, c),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

fn escape(out: &mut String, c: char) {
    match c {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        '\u{8}' => out.push_str("\\b"),
        '\u{c}' => out.push_str("\\f"),
        '\n' => out.push_str("\\n"),
        '\r' => out.push_str("\\r"),
        '\t' => out.push_str("\\t"),
        c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
        c => out.push(c),
    }
}

/// `JSON.stringify(value, null, 2)` from `level` on, or `None` for
/// containers nested deeper than `MAX_NEST`.
pub fn pretty(value: &Value, level: usize) -> Option<String> {
    let pad = |n: usize| "  ".repeat(n);
    Some(match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Num(n) if !n.is_finite() => "null".into(),
        Value::Num(n) => number_text(*n),
        Value::Str(s) => quote_js(s),
        Value::Arr(items) if items.is_empty() => "[]".into(),
        Value::Obj(entries) if entries.is_empty() => "{}".into(),
        _ if level >= MAX_NEST => return None,
        Value::Arr(items) => {
            let mut parts = Vec::new();
            for item in items {
                parts.push(format!("{}{}", pad(level + 1), pretty(item, level + 1)?));
            }
            format!("[\n{}\n{}]", parts.join(",\n"), pad(level))
        }
        Value::Obj(entries) => {
            let mut parts = Vec::new();
            for (key, item) in own_keys_order(entries) {
                parts.push(format!("{}{}: {}", pad(level + 1), quote_js(key), pretty(item, level + 1)?));
            }
            format!("{{\n{}\n{}}}", parts.join(",\n"), pad(level))
        }
    })
}

/// The order JavaScript keeps an object's keys in: array indices first, in
/// ascending order, then the others as they were added.
fn own_keys_order(entries: &[(JsStr, Value)]) -> Vec<(&JsStr, &Value)> {
    let index = |key: &JsStr| -> Option<u64> {
        let key = key.text.as_str();
        let canonical = key == "0" || (!key.is_empty() && !key.starts_with('0') && key.len() <= 10 && key.bytes().all(|b| b.is_ascii_digit()));
        canonical.then(|| key.parse::<u64>().ok()).flatten().filter(|n| *n < 4_294_967_295)
    };
    let mut indices: Vec<(u64, &JsStr, &Value)> = entries.iter().filter_map(|(k, v)| index(k).map(|n| (n, k, v))).collect();
    indices.sort_by_key(|(n, _, _)| *n);
    let mut out: Vec<(&JsStr, &Value)> = indices.into_iter().map(|(_, k, v)| (k, v)).collect();
    out.extend(entries.iter().filter(|(k, _)| index(k).is_none()).map(|(k, v)| (k, v)));
    out
}

/// How deep `value` nests (a scalar 0, `[]` 1), without recursion.
#[cfg(test)]
fn depth(value: &Value) -> usize {
    let mut deepest = 0;
    let mut stack = vec![(value, 0usize)];
    while let Some((value, level)) = stack.pop() {
        match value {
            Value::Arr(items) => {
                deepest = deepest.max(level + 1);
                stack.extend(items.iter().map(|v| (v, level + 1)));
            }
            Value::Obj(entries) => {
                deepest = deepest.max(level + 1);
                stack.extend(entries.iter().map(|(_, v)| (v, level + 1)));
            }
            _ => {}
        }
    }
    deepest
}

/// `String.prototype.trim`: JavaScript's white space and line terminators.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n'
                | '\u{b}'
                | '\u{c}'
                | '\r'
                | ' '
                | '\u{a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(k: &str) -> JsStr {
        JsStr::plain(k)
    }

    #[test]
    fn parses_as_json_parse_does() {
        assert_eq!(parse(" {\"a\":1,\"a\":2,\"b\":[true,null]} "), Some(Value::Obj(vec![(key("a"), Value::Num(2.0)), (key("b"), Value::Arr(vec![Value::Bool(true), Value::Null]))])));
        for bad in ["", "{", "{\"a\":1,}", "[1,]", "01", "1.", ".5", "+1", "'x'", "\"\t\"", "{a:1}", "\u{feff}{}", "nul", "1 2", "\"\\x\"", "[", "[1", "{\"a\"", "{\"a\":", "{\"a\":1", "[1}", "{\"a\":1]", "]", "[]]", "{,}", "[,1]", "tru", "-", "-a", "1e", "1e+", "\"\\u12\"", "\"\\ud800\\u12\""] {
            assert_eq!(parse(bad), None, "{bad:?}");
        }
        assert_eq!(parse("1e400"), Some(Value::Num(f64::INFINITY)));
        assert_eq!(parse("-0"), Some(Value::Num(-0.0)));
        let s = parse("\"\\ud83d\\ude00\\ud800x\"").unwrap();
        assert_eq!(s, Value::Str(JsStr { text: "\u{1F600}\u{FFFD}x".into(), lone: Some(vec![0xD83D, 0xDE00, 0xD800, 0x78]) }));
        assert_eq!(parse("\"a\\u00e9\\n\""), Some(Value::Str(JsStr::plain("aé\n"))));
        assert_eq!(parse_noting_duplicates("{\"a\":{\"b\":1,\"b\":2}}").map(|(_, d)| d), Some(true));
        assert_eq!(parse_noting_duplicates("{\"a\":{\"b\":1},\"b\":2}").map(|(_, d)| d), Some(false));
        // Many keys, one of them twice, past the index.
        let many: Vec<String> = (0..40).map(|i| format!("\"k{i}\":{i}")).collect();
        let text = format!("{{{},\"k3\":\"again\"}}", many.join(","));
        let (value, twice) = parse_noting_duplicates(&text).unwrap();
        assert!(twice);
        assert_eq!(value.get("k3"), Some(&Value::Str(JsStr::plain("again"))));
        assert_eq!(value.get("k39"), Some(&Value::Num(39.0)));
    }

    #[test]
    fn any_depth_is_read_and_dropped() {
        for n in [1, 200, 201, 300, 100_000, 2_000_000] {
            let text = format!("{}{}", "[".repeat(n), "]".repeat(n));
            let value = parse(&text).unwrap();
            assert_eq!(depth(&value), n);
            assert_eq!(js_string(&value).is_some(), n <= MAX_NEST, "{n}");
            assert_eq!(pretty(&value, 0).is_some(), n <= MAX_NEST, "{n}");
        }
        let text = format!("{{\"a\":{}1{}}}", "{\"b\":".repeat(500_000), "}".repeat(500_000));
        assert_eq!(depth(&parse(&text).unwrap()), 500_001);
        assert_eq!(parse(&format!("{}1{}", "[".repeat(1000), "]".repeat(999))), None);
        assert_eq!(js_string(&parse(&format!("{}{}", "[".repeat(MAX_NEST), "]".repeat(MAX_NEST))).unwrap()).as_deref(), Some(""));
    }

    #[test]
    fn numbers_read_as_javascript_writes_them() {
        for (n, text) in [
            (1.5, "1.5"),
            (-0.5, "-0.5"),
            (1e21, "1e+21"),
            (1e300, "1e+300"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123456789012.5, "123456789012.5"),
            (2.0f64.powi(53) - 1.0, "9007199254740991"),
            (-1e-7, "-1e-7"),
            (0.1, "0.1"),
            (100.0, "100"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1.0000000000000002, "1.0000000000000002"),
            (123456789.125, "123456789.125"),
            (9007199254740992.0, "9007199254740992"),
            (2f64.powi(60), "1152921504606847000"),
            (2f64.powi(60) + 256.0, "1152921504606847200"),
            (-123456789012345680000.0, "-123456789012345680000"),
            (2f64.powi(68), "295147905179352830000"),
            (2f64.powi(90), "1.2379400392853803e+27"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (-0.0000001234, "-1.234e-7"),
            (4.35, "4.35"),
            (18446744073709551617.0, "18446744073709552000"),
        ] {
            assert_eq!(number_text(n), text, "{n:?}");
        }
        // Two shortest forms as near: JavaScript takes the even digit.
        for (n, text) in [("1459077941253781.25", "1459077941253781.2"), ("1459077941253781.75", "1459077941253781.8")] {
            assert_eq!(number_text(n.parse().unwrap()), text, "{n}");
        }
    }

    #[test]
    fn strings_and_values() {
        assert_eq!(quote("a\"\\\n\u{1}\u{7f}é\u{2028}"), "\"a\\\"\\\\\\n\\u0001\u{7f}é\u{2028}\"");
        assert_eq!(js_string(&parse("[1,[2,null],\"x\",{}]").unwrap()).as_deref(), Some("1,2,,x,[object Object]"));
        assert_eq!(pretty(&parse("{\"a\":[],\"b\":{},\"c\":[1,{\"d\":null}]}").unwrap(), 0).as_deref(), Some("{\n  \"a\": [],\n  \"b\": {},\n  \"c\": [\n    1,\n    {\n      \"d\": null\n    }\n  ]\n}"));
        assert_eq!(pretty(&parse("{\"b\":1,\"10\":2,\"2\":3,\"01\":4,\"a\":5}").unwrap(), 0).as_deref(), Some("{\n  \"2\": 3,\n  \"10\": 2,\n  \"b\": 1,\n  \"01\": 4,\n  \"a\": 5\n}"));
        assert_eq!(pretty(&parse("{\"x\\udc00\":\"a\\ud800\\ud83d\\ude00\\u0001\"}").unwrap(), 0).as_deref(), Some("{\n  \"x\\udc00\": \"a\\ud800😀\\u0001\"\n}"));
        assert_eq!(pretty(&parse("[1e400,-0,0.30000000000000004]").unwrap(), 0).as_deref(), Some("[\n  null,\n  0,\n  0.30000000000000004\n]"));
        assert_eq!(js_trim("\u{feff} a b\u{3000}\r\n"), "a b");
        assert_eq!(js_trim("\u{85}x"), "\u{85}x");
        let mut obj = parse("{\"a\":1,\"b\":[2]}").unwrap();
        assert_eq!(obj.take("b"), Some(Value::Arr(vec![Value::Num(2.0)])));
        assert_eq!(obj.take("b"), None);
        assert_eq!(obj, Value::Obj(vec![(key("a"), Value::Num(1.0))]));
    }
}
