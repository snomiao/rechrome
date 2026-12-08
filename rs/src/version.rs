//! `rech --version`: rechromeVersion(), the version in the package.json
//! beside rechrome.ts.

use std::path::Path;

use crate::js_fallback::HandBack;
use crate::json::{self, Value};

/// `JSON.parse(readFileSync(package.json, "utf8")).version ?? "unknown"`,
/// "unknown" where that throws. A version that is not a string, which
/// console.log would format, is handed back.
pub fn version(root: &Path) -> Result<String, HandBack> {
    // Not a regular file (a FIFO, a device, a directory): handed back
    // before it is opened.
    let Some(bytes) = crate::gate::read_regular(&root.join("package.json"))? else { return Ok("unknown".into()) };
    let text = String::from_utf8(bytes).map_err(|_| HandBack)?;
    let Some(value) = json::parse(&text) else { return Ok("unknown".into()) };
    match value {
        Value::Obj(_) => match value.get("version") {
            None | Some(Value::Null) => Ok("unknown".into()),
            Some(Value::Str(s)) => Ok(s.text.clone()),
            Some(_) => Err(HandBack),
        },
        _ => Ok("unknown".into()),
    }
}

/// `JSON.parse(readFileSync(package.json, "utf8")).version` where that is a
/// string without a lone surrogate, as rechrome-cli.mjs reads it under node;
/// None for anything else (node would throw, or print something else).
pub fn plain(root: &Path) -> Option<String> {
    let bytes = crate::gate::read_regular(&root.join("package.json")).ok()??;
    let text = String::from_utf8(bytes).ok()?;
    match json::parse(&text)?.get("version") {
        Some(Value::Str(s)) if s.lone.is_none() => Some(s.text.clone()),
        _ => None,
    }
}
