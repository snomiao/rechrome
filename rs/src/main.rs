//! Unported commands use the package entry, which prefers Bun and can run on Node.
mod js_fallback;

fn main() {
    js_fallback::run("rechrome-cli.mjs");
}
