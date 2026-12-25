//! The Rust copies against rechrome.ts's own functions: rs/gen/corpus.json holds
//! inputs and what bun answered for them (rs/gen/corpus.ts, `--check` in the parity
//! command), and every entry must come out the same here.

use crate::json::{self, JsStr, Value};
use crate::jsstr::{js_units, lossy};
use crate::{args, env, hints, identity, redact, token, url};

fn corpus() -> Value {
    json::parse(include_str!("../gen/corpus.json")).expect("corpus.json")
}

fn entries<'a>(c: &'a Value, kind: &str) -> &'a [Value] {
    match c.get(kind) {
        Some(Value::Arr(items)) => items,
        _ => panic!("corpus has no {kind}"),
    }
}

fn item(v: &Value, i: usize) -> &Value {
    match v {
        Value::Arr(items) => &items[i],
        _ => panic!("not an entry"),
    }
}

fn s(v: &Value) -> &JsStr {
    match v {
        Value::Str(s) => s,
        other => panic!("not a string: {other:?}"),
    }
}

/// A string without lone surrogates, as the Rust functions on &str take it.
fn plain(v: &Value) -> Option<String> {
    let s = s(v);
    s.lone.is_none().then(|| s.text.clone())
}

fn opt_str(v: Option<&Value>) -> Option<String> {
    match v {
        None | Some(Value::Null) => None,
        Some(v) => Some(s(v).text.clone()),
    }
}

fn strings(v: &Value) -> Vec<String> {
    match v {
        Value::Arr(items) => items.iter().map(|x| s(x).text.clone()).collect(),
        _ => panic!("not a list"),
    }
}

#[test]
fn rech_commands() {
    let c = corpus();
    let want = strings(&entries(&c, "rech_commands")[0]);
    assert_eq!(hints::RECH_COMMANDS.to_vec(), want);
}

#[test]
fn env_lines() {
    let c = corpus();
    for e in entries(&c, "env_line") {
        let line = js_units(s(item(e, 0)));
        let got = env::parse_line(&line).map(|(k, v)| (lossy(&k), lossy(&env::unquote(&v))));
        let want = match item(e, 1) {
            Value::Null => None,
            pair => Some((s(item(pair, 0)).text.clone(), s(item(pair, 1)).text.clone())),
        };
        assert_eq!(got, want, "{:?}", lossy(&line));
    }
}

#[test]
fn remotes_and_schemes() {
    let c = corpus();
    for e in entries(&c, "remote") {
        let Some(remote) = plain(item(e, 0)) else { continue };
        assert_eq!(identity::normalize_remote(&remote), s(item(e, 1)).text, "{remote:?}");
    }
    for e in entries(&c, "scheme") {
        let Some(target) = plain(item(e, 0)) else { continue };
        assert_eq!(args::with_default_scheme(&target), s(item(e, 1)).text, "{target:?}");
    }
}

#[test]
fn command_word() {
    let c = corpus();
    for e in entries(&c, "command") {
        let a = strings(item(e, 0));
        assert_eq!(args::normalize_command_args(&a), strings(item(e, 1)), "{a:?}");
        let operand = match item(e, 2) {
            Value::Num(n) => (*n >= 0.0).then_some(*n as usize),
            _ => panic!(),
        };
        assert_eq!(args::operand_index(&a), operand, "{a:?}");
    }
}

#[test]
fn argument_handling() {
    let c = corpus();
    for e in entries(&c, "args") {
        let a = strings(item(e, 0));
        let sep = match item(e, 1) {
            Value::Num(n) if *n < 0.0 => None,
            Value::Num(n) => Some(*n as usize),
            _ => panic!(),
        };
        assert_eq!(args::separator_index(&a), sep, "{a:?}");
        assert_eq!(args::normalize_command_args(&a), strings(item(e, 2)), "{a:?}");
        let extracted = item(e, 3);
        match args::extract_global_profile(&a) {
            Ok((rest, selector)) => {
                assert_eq!(rest, strings(extracted.get("args").unwrap()), "{a:?}");
                assert_eq!(selector, opt_str(extracted.get("selector")), "{a:?}");
            }
            Err(message) => assert_eq!(Some(message), opt_str(extracted.get("error")), "{a:?}"),
        }
        let isolated = item(e, 4);
        if let Value::Str(_) = isolated {
            continue; // bare --isolate: random
        }
        match args::apply_isolate(&a, || unreachable!()) {
            Ok(rest) => assert_eq!(rest, strings(isolated), "{a:?}"),
            Err(message) => assert_eq!(Some(message), opt_str(isolated.get("error")), "{a:?}"),
        }
    }
}

#[test]
fn output_hints() {
    let c = corpus();
    for e in entries(&c, "hint") {
        let out = js_units(s(item(e, 0)));
        let want = match item(e, 1) {
            Value::Null => None,
            v => Some(js_units(s(v))),
        };
        assert_eq!(hints::unknown_command_hint(&out), want, "{:?}", lossy(&out));
    }
    for e in entries(&c, "output") {
        let t = js_units(s(item(e, 0)));
        assert_eq!(hints::missing_session(&t), matches!(item(e, 1), Value::Bool(true)), "missing {:?}", lossy(&t));
        assert_eq!(hints::remove_vendor_suggestion(&t), js_units(s(item(e, 2))), "vendor {:?}", lossy(&t));
        assert_eq!(hints::reload_the_extension(&t), matches!(item(e, 3), Value::Bool(true)), "reload {:?}", lossy(&t));
        assert_eq!(hints::extension_timeout_ci(&t), matches!(item(e, 4), Value::Bool(true)), "bridge {:?}", lossy(&t));
    }
}

#[test]
fn tokens_and_urls() {
    let c = corpus();
    for e in entries(&c, "bearer") {
        let t = s(item(e, 0)).text.clone();
        assert_eq!(token::bearer_of(&t), opt_str(Some(item(e, 1))), "{t}");
    }
    let mut taken = 0;
    for e in entries(&c, "url") {
        let raw = s(item(e, 0)).text.clone();
        let want = item(e, 1);
        let Ok(u) = url::parse(&raw) else { continue };
        assert!(want.get("error").is_none(), "{raw} is taken but parseUrl throws");
        taken += 1;
        assert_eq!(u.key(), s(want.get("key").unwrap()).text, "{raw}");
        assert_eq!(u.prefix, s(want.get("prefix").unwrap()).text, "{raw}");
        assert_eq!(u.host, s(want.get("host").unwrap()).text, "{raw}");
        assert_eq!(Some(&Value::Num(f64::from(u.port_number()))), want.get("port"), "{raw}");
        assert_eq!(u.param("profile"), opt_str(want.get("profile")), "{raw}");
        assert_eq!(u.param("extension_id"), opt_str(want.get("extensionId")), "{raw}");
        assert_eq!(u.param("token"), opt_str(want.get("token")), "{raw}");
        assert_eq!(u.param("user_data_dir"), opt_str(want.get("userDataDir")), "{raw}");
        assert_eq!(u.param("load_extension"), opt_str(want.get("loadExtension")), "{raw}");
        assert_eq!(Some(&Value::Bool(u.webrtc())), want.get("webrtc"), "{raw}");
        assert_eq!(u.service_url("run").map(|(s, _)| s), opt_str(want.get("run")), "{raw}");
    }
    assert!(taken >= 150, "only {taken} URLs of the corpus are in the shape the binary takes");
}

#[test]
fn redaction_gate_is_a_superset() {
    let c = corpus();
    let mut clean = 0;
    for e in entries(&c, "redact") {
        let t = js_units(s(item(e, 0)));
        let changes = matches!(item(e, 1), Value::Bool(true));
        let gate = redact::may_redact(&t);
        assert!(gate || !changes, "redact.ts changes {:?}, but the binary would pass it through", lossy(&t));
        if !gate {
            clean += 1;
        }
    }
    // The gate has to pass something through, or it proves nothing about speed.
    assert!(clean > 0);
}

/// A text of rs/gen/redact-samples.ts: pieces, and [piece, times].
fn unpack(v: &Value) -> Vec<u16> {
    let Value::Arr(pieces) = v else { panic!("not a text") };
    let mut out = Vec::new();
    for piece in pieces {
        match piece {
            Value::Arr(run) => {
                let Value::Num(times) = run[1] else { panic!("not a run") };
                out.extend(js_units(s(&run[0])).repeat(times as usize));
            }
            one => out.extend(js_units(s(one))),
        }
    }
    out
}

/// Every rule that finds something in the text by redact.ts must be one the
/// binary would ask it about. Returns the rules of both.
fn gate_holds(e: &Value) -> (usize, usize) {
    let t = unpack(item(e, 0));
    let finds = strings(item(e, 1));
    let Some(gate) = redact::may_redact_by(&t) else { return (finds.len(), usize::MAX) };
    for id in &finds {
        assert!(gate.contains(&id.as_str()), "{id} of redact.ts finds something in {:?}, but the binary rules it out", lossy(&t));
    }
    assert_eq!(redact::may_redact(&t), !gate.is_empty());
    (finds.len(), gate.len())
}

#[test]
fn redaction_gate_rule_by_rule() {
    let c = corpus();
    let (mut nothing, mut clean) = (0, 0);
    for e in entries(&c, "redact_rule") {
        let (finds, gate) = gate_holds(e);
        nothing += usize::from(finds == 0);
        clean += usize::from(gate == 0);
    }
    // Every other text of these is a near miss: most of them must pass without bun.
    assert!(nothing > 500 && clean * 10 > nothing * 7, "{clean} of {nothing} texts redact.ts leaves alone pass without it");
}

/// As many texts as rs/gen/redact-fuzz.ts wrote to $RECHROME_REDACT_FUZZ.
#[test]
#[ignore = "needs a file of rs/gen/redact-fuzz.ts"]
fn redaction_gate_on_random_texts() {
    let file = std::env::var("RECHROME_REDACT_FUZZ").expect("RECHROME_REDACT_FUZZ names the file");
    let text = std::fs::read_to_string(file).expect("the file");
    let (mut all, mut found, mut clean, mut spent) = (0, 0, 0, 0);
    for line in text.lines() {
        let (finds, gate) = gate_holds(&json::parse(line).expect("a line of redact-fuzz.ts"));
        all += 1;
        found += usize::from(finds > 0);
        clean += usize::from(gate == 0);
        spent += usize::from(gate == usize::MAX);
    }
    assert!(all > 0);
    println!("{all} texts: redact.ts finds something in {found}, the binary passes {clean} without it, {spent} over the budget");
}
