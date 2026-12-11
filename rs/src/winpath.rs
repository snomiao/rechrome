//! node's `path.win32`, as rechrome.ts's `join`, `basename` and `resolve`
//! work on Windows (bun's path module answers as node's does): the paths the
//! binary prints there (the project's `.rechrome`, a download's
//! destination) and the label's base name. Plain string functions, so that
//! they are tested on every system. Separators and the drive's colon are
//! ASCII, so slicing a UTF-8 string where node slices its UTF-16 one gives
//! the same text.

/// `/` or `\`.
fn is_sep(b: u8) -> bool {
    b == b'/' || b == b'\\'
}

/// A drive letter.
fn is_device_root(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

/// normalizeString(path, allowAboveRoot, "\\", isPathSeparator).
fn normalize_string(path: &str, allow_above_root: bool) -> String {
    let bytes = path.as_bytes();
    let mut res = String::new();
    let mut last_segment_length = 0usize;
    let mut last_slash: isize = -1;
    let mut dots: i32 = 0;
    let mut code = 0u8;
    let mut i = 0usize;
    while i <= bytes.len() {
        if i < bytes.len() {
            code = bytes[i];
        } else if is_sep(code) {
            break;
        } else {
            code = b'/';
        }
        if is_sep(code) {
            if last_slash == i as isize - 1 || dots == 1 {
                // nothing
            } else if dots == 2 {
                if res.len() < 2 || last_segment_length != 2 || !res.ends_with("..") {
                    if res.len() > 2 {
                        match res.rfind('\\') {
                            None => {
                                res.clear();
                                last_segment_length = 0;
                            }
                            Some(at) => {
                                res.truncate(at);
                                last_segment_length = (res.len() as isize - 1 - res.rfind('\\').map_or(-1isize, |p| p as isize)) as usize;
                            }
                        }
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    } else if !res.is_empty() {
                        res.clear();
                        last_segment_length = 0;
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    }
                }
                if allow_above_root {
                    res.push_str(if res.is_empty() { ".." } else { "\\.." });
                    last_segment_length = 2;
                }
            } else {
                let segment = &path[(last_slash + 1) as usize..i];
                if !res.is_empty() {
                    res.push('\\');
                }
                res.push_str(segment);
                last_segment_length = (i as isize - last_slash - 1) as usize;
            }
            last_slash = i as isize;
            dots = 0;
        } else if code == b'.' && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        i += 1;
    }
    res
}

/// The root of `path` as `path.win32.normalize` reads it: its device
/// (`C:`, `\\server\share`), where the rest starts, whether it is absolute,
/// and, for a UNC root with nothing after it, the whole normalized answer.
struct Root {
    device: Option<String>,
    end: usize,
    absolute: bool,
    whole: Option<String>,
}

fn root_of(path: &str) -> Root {
    let b = path.as_bytes();
    let len = b.len();
    let mut root = Root { device: None, end: 0, absolute: false, whole: None };
    if len == 0 {
        return root;
    }
    if is_sep(b[0]) {
        root.absolute = true;
        if len > 1 && is_sep(b[1]) {
            let mut j = 2;
            let mut last = j;
            while j < len && !is_sep(b[j]) {
                j += 1;
            }
            if j < len && j != last {
                let first = &path[last..j];
                last = j;
                while j < len && is_sep(b[j]) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && !is_sep(b[j]) {
                        j += 1;
                    }
                    if j == len {
                        root.whole = Some(format!("\\\\{first}\\{}\\", &path[last..]));
                        return root;
                    }
                    if j != last {
                        root.device = Some(format!("\\\\{first}\\{}", &path[last..j]));
                        root.end = j;
                    }
                }
            }
        } else {
            root.end = 1;
        }
    } else if len > 1 && is_device_root(b[0]) && b[1] == b':' {
        root.device = Some(path[..2].to_string());
        root.end = 2;
        if len > 2 && is_sep(b[2]) {
            root.absolute = true;
            root.end = 3;
        }
    }
    root
}

/// `path.win32.normalize(path)`.
pub fn normalize(path: &str) -> String {
    let b = path.as_bytes();
    if b.is_empty() {
        return ".".into();
    }
    if b.len() == 1 {
        return if b[0] == b'/' { "\\".into() } else { path.into() };
    }
    let root = root_of(path);
    if let Some(whole) = root.whole {
        return whole;
    }
    let mut tail = if root.end < b.len() { normalize_string(&path[root.end..], !root.absolute) } else { String::new() };
    if tail.is_empty() && !root.absolute {
        tail = ".".into();
    }
    if !tail.is_empty() && is_sep(b[b.len() - 1]) {
        tail.push('\\');
    }
    match root.device {
        None if root.absolute => format!("\\{tail}"),
        None => tail,
        Some(device) if root.absolute => format!("{device}\\{tail}"),
        Some(device) => format!("{device}{tail}"),
    }
}

/// `path.win32.join(a, b)`.
pub fn join(a: &str, b: &str) -> String {
    let parts: Vec<&str> = [a, b].into_iter().filter(|p| !p.is_empty()).collect();
    let Some(first) = parts.first() else { return ".".into() };
    let mut joined = parts.join("\\");
    // A joined path must not start with two separators that the first part
    // did not give it as a UNC root.
    let f = first.as_bytes();
    let mut needs_replace = true;
    let mut slashes = 0usize;
    if is_sep(f[0]) {
        slashes += 1;
        if f.len() > 1 && is_sep(f[1]) {
            slashes += 1;
            if f.len() > 2 {
                if is_sep(f[2]) {
                    slashes += 1;
                } else {
                    needs_replace = false;
                }
            }
        }
    }
    if needs_replace {
        let j = joined.as_bytes();
        while slashes < j.len() && is_sep(j[slashes]) {
            slashes += 1;
        }
        if slashes >= 2 {
            joined = format!("\\{}", &joined[slashes..]);
        }
    }
    normalize(&joined)
}

/// `path.win32.basename(path)`.
pub fn basename(path: &str) -> &str {
    let b = path.as_bytes();
    let mut start = 0usize;
    if b.len() >= 2 && is_device_root(b[0]) && b[1] == b':' {
        start = 2;
    }
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    let mut i = b.len();
    while i > start {
        i -= 1;
        if is_sep(b[i]) {
            if !matched_slash {
                start = i + 1;
                break;
            }
        } else if end.is_none() {
            matched_slash = false;
            end = Some(i + 1);
        }
    }
    match end {
        None => "",
        Some(end) => &path[start..end],
    }
}

/// `path.win32.dirname(path)`.
pub fn dirname(path: &str) -> &str {
    let b = path.as_bytes();
    let len = b.len();
    if len == 0 {
        return ".";
    }
    if len == 1 {
        return if is_sep(b[0]) { path } else { "." };
    }
    let mut root_end: Option<usize> = None;
    let mut offset = 0usize;
    if is_sep(b[0]) {
        root_end = Some(1);
        offset = 1;
        if is_sep(b[1]) {
            let mut j = 2;
            let mut last = j;
            while j < len && !is_sep(b[j]) {
                j += 1;
            }
            if j < len && j != last {
                last = j;
                while j < len && is_sep(b[j]) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && !is_sep(b[j]) {
                        j += 1;
                    }
                    if j == len {
                        return path;
                    }
                    if j != last {
                        root_end = Some(j + 1);
                        offset = j + 1;
                    }
                }
            }
        }
    } else if is_device_root(b[0]) && b[1] == b':' {
        let end = if len > 2 && is_sep(b[2]) { 3 } else { 2 };
        root_end = Some(end);
        offset = end;
    }
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    let mut i = len;
    while i > offset {
        i -= 1;
        if is_sep(b[i]) {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end.or(root_end) {
        None => ".",
        Some(end) => &path[..end],
    }
}

/// `path.win32.resolve(dir, target)` for an absolute `dir` (a drive's or a
/// UNC path): an absolute `target` on its own, one that starts at the root
/// (`\x`) on `dir`'s device, any other after `dir`. `None` for a target on
/// another drive without its own root (`D:x`), which resolve would look up
/// in that drive's working directory.
pub fn resolve(dir: &str, target: &str) -> Option<String> {
    let t = root_of(target);
    if t.whole.is_some() || (t.absolute && t.device.is_some()) {
        return Some(normalize(target));
    }
    let d = root_of(dir);
    if t.absolute {
        // `\x`: on the device of `dir`.
        let device = d.device.or_else(|| d.whole.as_ref().map(|w| w.trim_end_matches('\\').to_string()))?;
        return Some(normalize(&format!("{device}{target}")));
    }
    if let Some(device) = &t.device {
        // `C:x`: relative to `dir` only when `dir` is on that drive.
        let same = d.device.as_deref().is_some_and(|dd| dd.eq_ignore_ascii_case(device));
        if !same {
            return None;
        }
        return Some(join(dir, &target[2..]));
    }
    Some(join(dir, target))
}

/// A path as rechrome may print it after `join` without a change: a drive's
/// absolute path (`C:\a\b`, or the root `C:\`), backslashes only, no empty,
/// `.` or `..` part. The binary takes HOME and the working directory on
/// Windows only in this form.
pub fn is_plain_absolute(path: &str) -> bool {
    let b = path.as_bytes();
    if b.len() < 3 || !is_device_root(b[0]) || b[1] != b':' || b[2] != b'\\' || path.contains('/') {
        return false;
    }
    let rest = &path[3..];
    rest.is_empty() || rest.split('\\').all(|part| !part.is_empty() && part != "." && part != "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What node's path.win32 gives for the same calls (node 24).
    #[test]
    fn as_node_path_win32() {
        for (input, out) in [
            ("C:\\a\\b", "C:\\a\\b"),
            ("C:/a//b/", "C:\\a\\b\\"),
            ("C:\\a\\..\\..\\b", "C:\\b"),
            ("C:", "C:."),
            ("C:a\\..\\..", "C:.."),
            ("\\\\server\\share", "\\\\server\\share\\"),
            ("//server/share/x/../y", "\\\\server\\share\\y"),
            ("/a/./b", "\\a\\b"),
            ("a/../../b", "..\\b"),
            ("", "."),
            ("/", "\\"),
            ("\\", "\\"),
        ] {
            assert_eq!(normalize(input), out, "normalize({input:?})");
        }
        for (a, b, out) in [
            ("C:\\w", ".rechrome", "C:\\w\\.rechrome"),
            ("C:\\", ".rechrome", "C:\\.rechrome"),
            ("D:/a/b", ".rechrome", "D:\\a\\b\\.rechrome"),
            ("C:\\w\\.rechrome\\output", "..", "C:\\w\\.rechrome"),
            ("\\\\srv\\sh\\d", "x", "\\\\srv\\sh\\d\\x"),
            ("//a", "b", "\\\\a\\b\\"),
            ("C:\\w", "", "C:\\w"),
        ] {
            assert_eq!(join(a, b), out, "join({a:?}, {b:?})");
        }
        for (input, out) in [
            ("a.png", "a.png"),
            ("downloads/report.pdf", "report.pdf"),
            ("x\\y.png", "y.png"),
            ("C:x.png", "x.png"),
            ("dir/a:b", "a:b"),
            ("C:\\", ""),
            ("a/", "a"),
            ("/", ""),
            ("..", ".."),
            ("\\\\srv\\sh", "sh"),
        ] {
            assert_eq!(basename(input), out, "basename({input:?})");
        }
        for (input, out) in [("C:\\a\\b", "C:\\a"), ("C:\\a", "C:\\"), ("C:\\", "C:\\"), ("\\\\s\\h\\x", "\\\\s\\h\\"), ("a", ".")] {
            assert_eq!(dirname(input), out, "dirname({input:?})");
        }
        assert_eq!(resolve("C:\\w\\.rechrome", "..\\x").as_deref(), Some("C:\\w\\x"));
        assert_eq!(resolve("C:\\w", "D:\\y\\.\\z").as_deref(), Some("D:\\y\\z"));
        assert_eq!(resolve("C:\\w", "\\y").as_deref(), Some("C:\\y"));
        assert_eq!(resolve("C:\\w", "D:y"), None);
        assert!(is_plain_absolute("C:\\Users\\me"));
        assert!(is_plain_absolute("C:\\"));
        for bad in ["C:", "C:/x", "C:\\x\\", "C:\\x\\\\y", "C:\\.\\x", "\\\\s\\h", "/x", "C:\\a\\..\\b"] {
            assert!(!is_plain_absolute(bad), "{bad:?}");
        }
    }
}
