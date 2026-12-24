//! rechrome.ts scrubs a command's stdout and stderr with redact.ts unless
//! RECH_REDACT is "0". The binary never redacts: where no rule can match,
//! `redact(text).text` is `text` (findSecrets finds nothing and redact returns
//! its input), so the text is passed on as it is. Otherwise the strings go to
//! redact-stdio.ts, which runs the same redact.ts under bun, and its answer is
//! used.
//!
//! So `may_redact` may say "maybe" too often (that costs a start of bun) and
//! must never say "no" to a text redact.ts changes (that prints a secret). It
//! does what redact.ts does up to the point where a rule matches, and is wider
//! wherever it differs:
//! - a text of 4096 or more units is cut at the same long runs of base64
//!   characters, and each piece is tested for itself, its ends being ends of
//!   text for `^`, `$` and `\b`;
//! - a rule counts only when one of its keywords is in the piece's lower case;
//! - then its expression is run over the UTF-16 units, as JavaScript does: a
//!   nondeterministic automaton, so that a match exists exactly where a
//!   backtracking engine that tries everything would find one, in time
//!   proportional to the text. redact_gen.rs holds the expressions, written by
//!   rs/gen/redact-gate.ts from the rules redact.ts loads; what each unit of
//!   text matches under them was asked of bun, one code unit at a time;
//! - where every match has its secret in the same group, every span that group
//!   could have is held against the rule's entropy, stopwords and `^[...]+$`
//!   allowlists. The other allowlists are left to redact.ts;
//! - a text that takes more than `BUDGET` steps is a "maybe".
//!
//! rs/gen/redact-gate.ts --check fails when redact.ts or its rules change; the
//! corpus (rs/gen/corpus.ts, corpus.rs) holds this against redact.ts rule by
//! rule, and rs/gen/redact-fuzz.ts does with as many random texts as asked for.

use std::cell::OnceCell;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::json::{self, Value};
use crate::jsstr::{js_units, quote_ascii};
use crate::redact_gen::{KEYWORDS, RULES};
use crate::unicode_gen::LOWER_SPECIAL;

/// A set of UTF-16 code units: a bit for each below 0x80, ranges for the rest.
pub struct Set {
    pub ascii: u128,
    pub rest: &'static [(u16, u16)],
}

impl Set {
    fn has(&self, unit: u16) -> bool {
        if unit < 0x80 {
            self.ascii >> unit & 1 == 1
        } else {
            self.rest.iter().any(|&(a, b)| (a..=b).contains(&unit))
        }
    }
}

/// An expression. Whether a repetition is greedy does not matter: only whether
/// there is a match is asked.
pub enum Node {
    One(&'static Set),
    /// These units, exactly.
    Lit(&'static str),
    /// These units, ASCII letters in either case.
    Ci(&'static str),
    Seq(&'static [Node]),
    Alt(&'static [Node]),
    Rep(&'static Node, u16, u16),
    /// `^`, `$` (without `m`), `\b`, `\B`.
    Start,
    End,
    Word,
    NotWord,
    /// A lookahead or lookbehind of one unit: is there one, in the set?
    Next(&'static Set, bool),
    Prev(&'static Set, bool),
}

/// No maximum.
pub const MANY: u16 = u16::MAX;

pub enum Test {
    /// Not translated: the keywords decide. No rule needs it today.
    #[allow(dead_code)]
    KeywordOnly,
    Matches(Node),
    /// The match is `before`, `secret`, `after`, and redact.ts drops it when the
    /// secret has less than this entropy, holds only units of one `not_all` set, or
    /// has one of the `stop` words (small ASCII letters) in its lower case.
    Secret { before: Node, secret: Node, after: Node, entropy: f64, not_all: &'static [&'static Set], stop: &'static [&'static str] },
}

pub struct Rule {
    pub id: &'static str,
    /// Places in KEYWORDS; none: the rule runs on every text.
    pub keywords: &'static [u8],
    pub test: Test,
}

/// Steps of all the automata together, for one text, before the answer is
/// "maybe": tens of milliseconds. An ordinary page takes less than one step per
/// unit, the texts of `hard_texts_end` take many.
const BUDGET: usize = 2_000_000;

/// The text took more than `BUDGET` steps.
struct Spent;

#[derive(Clone, Copy)]
enum Unit {
    Exact(u16),
    /// An ASCII letter, given in small letters, in either case.
    Letter(u16),
    In(&'static Set),
}

impl Unit {
    fn has(self, unit: u16) -> bool {
        match self {
            Unit::Exact(u) => u == unit,
            Unit::Letter(u) => unit < 0x80 && unit | 0x20 == u,
            Unit::In(set) => set.has(unit),
        }
    }
}

#[derive(Clone, Copy)]
enum Inst {
    /// Takes a unit and goes to the next instruction.
    Take(Unit),
    /// Goes to both.
    Split(u32, u32),
    Jump(u32),
    Start,
    End,
    Word(bool),
    Next(&'static Set, bool),
    Prev(&'static Set, bool),
    Match,
}

struct Program {
    insts: Vec<Inst>,
    /// By instruction, what follows it, once it has been asked for.
    follows: Vec<OnceCell<Follow>>,
}

/// What an instruction leads to without taking a unit.
#[derive(Default)]
struct Follow {
    /// The takes among them, each with the ASCII units it accepts and whether it
    /// may accept others.
    takes: Vec<(u128, bool, u32)>,
    /// All those units together.
    ascii: u128,
    other: bool,
    /// The program's end is among them.
    end: bool,
    /// An assertion is among them, so that it depends on where the text is
    /// (here every one of them holds).
    asserts: bool,
}

impl Program {
    fn new(nodes: &[&'static Node]) -> Program {
        let mut p = Program { insts: Vec::new(), follows: Vec::new() };
        for node in nodes {
            p.add(node);
        }
        p.insts.push(Inst::Match);
        p.follows.resize_with(p.insts.len(), OnceCell::new);
        p
    }

    fn here(&self) -> u32 {
        self.insts.len() as u32
    }

    fn add(&mut self, node: &'static Node) {
        match *node {
            Node::One(set) => self.insts.push(Inst::Take(Unit::In(set))),
            Node::Lit(text) => self.insts.extend(text.encode_utf16().map(|u| Inst::Take(Unit::Exact(u)))),
            Node::Ci(text) => self.insts.extend(text.bytes().map(|b| Inst::Take(if b.is_ascii_lowercase() { Unit::Letter(u16::from(b)) } else { Unit::Exact(u16::from(b)) }))),
            Node::Seq(nodes) => nodes.iter().for_each(|n| self.add(n)),
            Node::Alt(nodes) => {
                let mut ends = Vec::new();
                for (i, n) in nodes.iter().enumerate() {
                    if i + 1 == nodes.len() {
                        self.add(n);
                        break;
                    }
                    let split = self.here() as usize;
                    self.insts.push(Inst::Split(self.here() + 1, 0));
                    self.add(n);
                    ends.push(self.here() as usize);
                    self.insts.push(Inst::Jump(0));
                    self.insts[split] = Inst::Split(split as u32 + 1, self.here());
                }
                for end in ends {
                    self.insts[end] = Inst::Jump(self.here());
                }
            }
            Node::Rep(node, min, max) => {
                for _ in 0..min {
                    self.add(node);
                }
                if max == MANY {
                    let split = self.here();
                    self.insts.push(Inst::Split(split + 1, 0));
                    self.add(node);
                    self.insts.push(Inst::Jump(split));
                    self.insts[split as usize] = Inst::Split(split + 1, self.here());
                    return;
                }
                let mut splits = Vec::new();
                for _ in min..max {
                    splits.push(self.here() as usize);
                    self.insts.push(Inst::Split(self.here() + 1, 0));
                    self.add(node);
                }
                for split in splits {
                    self.insts[split] = Inst::Split(split as u32 + 1, self.here());
                }
            }
            Node::Start => self.insts.push(Inst::Start),
            Node::End => self.insts.push(Inst::End),
            Node::Word => self.insts.push(Inst::Word(true)),
            Node::NotWord => self.insts.push(Inst::Word(false)),
            Node::Next(set, is) => self.insts.push(Inst::Next(set, is)),
            Node::Prev(set, is) => self.insts.push(Inst::Prev(set, is)),
        }
    }
}

impl Program {
    fn follow(&self, from: u32) -> &Follow {
        self.follows[from as usize].get_or_init(|| {
            let mut f = Follow::default();
            let mut takes = Vec::new();
            (f.end, f.asserts) = self.walk(from, None, &mut Marks::new(self), &mut takes);
            for i in takes {
                if let Inst::Take(unit) = self.insts[i as usize] {
                    let (ascii, other) = unit.spread();
                    f.takes.push((ascii, other, i));
                    f.ascii |= ascii;
                    f.other |= other;
                }
            }
            f
        })
    }

    /// Adds to `takes` what `from` leads to without taking a unit. `text` and a
    /// place in it decide the assertions; without it every one of them holds.
    /// Whether the program's end is among them, and whether an assertion is.
    fn walk(&self, from: u32, text: Option<(&[u16], usize)>, seen: &mut Marks, takes: &mut Vec<u32>) -> (bool, bool) {
        let (mut end, mut asserts) = (false, false);
        seen.clear();
        let mut stack = vec![from];
        while let Some(i) = stack.pop() {
            if !seen.mark(i) {
                continue;
            }
            let holds = match self.insts[i as usize] {
                Inst::Take(_) => {
                    takes.push(i);
                    continue;
                }
                Inst::Split(a, b) => {
                    stack.extend([a, b]);
                    continue;
                }
                Inst::Jump(to) => {
                    stack.push(to);
                    continue;
                }
                Inst::Match => {
                    end = true;
                    continue;
                }
                Inst::Start => text.is_none_or(|(_, at)| at == 0),
                Inst::End => text.is_none_or(|(t, at)| at == t.len()),
                Inst::Word(is) => text.is_none_or(|(t, at)| (is_word(before(t, at)) != is_word(t.get(at).copied())) == is),
                Inst::Next(set, is) => text.is_none_or(|(t, at)| t.get(at).is_some_and(|&u| set.has(u)) == is),
                Inst::Prev(set, is) => text.is_none_or(|(t, at)| before(t, at).is_some_and(|u| set.has(u)) == is),
            };
            asserts = true;
            if holds {
                stack.push(i + 1);
            }
        }
        (end, asserts)
    }
}

/// A set of instructions that is quickly emptied.
struct Marks {
    round: Vec<u32>,
    now: u32,
}

impl Marks {
    fn new(p: &Program) -> Marks {
        Marks { round: vec![0; p.insts.len()], now: 1 }
    }

    fn clear(&mut self) {
        self.now += 1;
    }

    /// Adds one; false if it was there.
    fn mark(&mut self, i: u32) -> bool {
        std::mem::replace(&mut self.round[i as usize], self.now) != self.now
    }
}

fn before(text: &[u16], at: usize) -> Option<u16> {
    at.checked_sub(1).map(|i| text[i])
}

/// `\w` for `\b`: without the `u` flag no other letter counts, under `i` either.
fn is_word(unit: Option<u16>) -> bool {
    unit.is_some_and(|u| u < 0x80 && ((u as u8).is_ascii_alphanumeric() || u == 0x5F))
}

/// Calls `at_end` with every position where a match of `p` ends that starts at
/// `start`, or anywhere if there is none; until it says true.
fn run(p: &Program, text: &[u16], start: Option<usize>, steps: &mut usize, mut at_end: impl FnMut(usize, &mut usize) -> Result<bool, Spent>) -> Result<bool, Spent> {
    *steps += 16;
    let starts = start.is_none().then(|| Starts::new(p));
    let mut at = start.unwrap_or(0);
    // Where the automaton is: the instructions after the takes that led here.
    let mut now: Vec<u32> = Vec::new();
    let mut next: Vec<u32> = Vec::new();
    let (mut marks, mut seen) = (Marks::new(p), Marks::new(p));
    let mut takes = Vec::new();
    if start.is_some() {
        now.push(0);
    }
    loop {
        if let Some(starts) = &starts {
            if now.is_empty() {
                // Nothing is under way: on to where a match can start.
                let Some(i) = starts.find(text, at) else { return Ok(false) };
                at = i;
                now.push(0);
            } else if starts.possible(text, at) {
                now.push(0);
            }
        }
        let mut end = false;
        takes.clear();
        for &i in &now {
            let follow = p.follow(i);
            if follow.asserts {
                end |= p.walk(i, Some((text, at)), &mut seen, &mut takes).0;
                *steps += follow.takes.len();
            } else {
                end |= follow.end;
            }
        }
        if end && at_end(at, steps)? {
            return Ok(true);
        }
        *steps += now.len();
        if *steps > BUDGET {
            return Err(Spent);
        }
        let Some(&unit) = text.get(at) else { return Ok(false) };
        next.clear();
        marks.clear();
        let mut go = |i: u32| {
            if marks.mark(i + 1) {
                next.push(i + 1);
            }
        };
        for &i in &takes {
            if matches!(p.insts[i as usize], Inst::Take(u) if u.has(unit)) {
                go(i);
            }
        }
        for &i in &now {
            let follow = p.follow(i);
            if follow.asserts {
                continue;
            }
            if unit < 0x80 {
                if follow.ascii >> unit & 1 == 1 {
                    *steps += follow.takes.len() / 8;
                    follow.takes.iter().filter(|(ascii, ..)| ascii >> unit & 1 == 1).for_each(|&(.., i)| go(i));
                }
            } else if follow.other {
                *steps += follow.takes.len() / 8;
                follow.takes.iter().filter(|&&(_, other, i)| other && matches!(p.insts[i as usize], Inst::Take(u) if u.has(unit))).for_each(|&(.., i)| go(i));
            }
        }
        std::mem::swap(&mut now, &mut next);
        at += 1;
        if now.is_empty() && starts.is_none() {
            return Ok(false);
        }
    }
}

/// Where a match can start, by its first two units.
struct Starts {
    /// By the first unit, those the second can be; one more for all outside ASCII.
    seconds: Vec<(u128, bool)>,
    /// A match may take no unit, or only one: it can start anywhere.
    anywhere: bool,
}

impl Starts {
    fn new(p: &Program) -> Starts {
        let first = p.follow(0);
        let mut anywhere = first.end;
        let mut seconds = vec![(0, false); 0x81];
        for &(ascii, other, i) in &first.takes {
            let second = p.follow(i + 1);
            anywhere |= second.end;
            for (u, to) in seconds.iter_mut().enumerate() {
                if if u < 0x80 { ascii >> u & 1 == 1 } else { other } {
                    to.0 |= second.ascii;
                    to.1 |= second.other;
                }
            }
        }
        Starts { seconds, anywhere }
    }

    fn pair(&self, a: u16, b: u16) -> bool {
        let (ascii, other) = self.seconds[usize::from(a.min(0x80))];
        if b < 0x80 { ascii >> b & 1 == 1 } else { other }
    }

    fn possible(&self, text: &[u16], at: usize) -> bool {
        self.anywhere || text.get(at..at + 2).is_some_and(|w| self.pair(w[0], w[1]))
    }

    fn find(&self, text: &[u16], from: usize) -> Option<usize> {
        if self.anywhere {
            return (from <= text.len()).then_some(from);
        }
        text.get(from..)?.windows(2).position(|w| self.pair(w[0], w[1])).map(|i| from + i)
    }
}

impl Unit {
    /// The ASCII units it has, and whether it has any other.
    fn spread(self) -> (u128, bool) {
        match self {
            Unit::Exact(u) if u < 0x80 => (1 << u, false),
            Unit::Exact(_) => (0, true),
            Unit::Letter(u) => (1 << u | 1 << (u & !0x20), false),
            Unit::In(set) => (set.ascii, !set.rest.is_empty()),
        }
    }
}

/// Could this rule find something in `text`, its keywords aside?
fn may_match(test: &'static Test, text: &[u16], steps: &mut usize) -> Result<bool, Spent> {
    match test {
        Test::KeywordOnly => Ok(true),
        Test::Matches(node) => run(&Program::new(&[node]), text, None, steps, |_, _| Ok(true)),
        Test::Secret { before, secret, after, entropy, not_all, stop } => {
            if !run(&Program::new(&[before, secret, after]), text, None, steps, |_, _| Ok(true))? {
                return Ok(false);
            }
            // There is a match. Is there one whose secret redact.ts would keep?
            let (secret, after) = (Program::new(&[secret]), Program::new(&[after]));
            run(&Program::new(&[before]), text, None, steps, |from, steps| {
                let mut seen = Secret::new(not_all.len());
                let mut upto = from;
                run(&secret, text, Some(from), steps, |to, steps| {
                    for &unit in &text[upto..to] {
                        seen.push(unit, not_all);
                    }
                    *steps += to - upto;
                    upto = to;
                    Ok(seen.kept(*entropy) && run(&after, text, Some(to), steps, |_, _| Ok(true))? && !stopped(&text[from..to], stop, steps))
                })
            })
        }
    }
}

/// What redact.ts asks of a secret, kept up unit by unit.
struct Secret {
    counts: [u32; 0x80],
    len: u32,
    other: bool,
    outside: Vec<bool>,
}

impl Secret {
    fn new(sets: usize) -> Secret {
        Secret { counts: [0; 0x80], len: 0, other: false, outside: vec![false; sets] }
    }

    fn push(&mut self, unit: u16, not_all: &[&Set]) {
        self.len += 1;
        match self.counts.get_mut(usize::from(unit)) {
            Some(n) => *n += 1,
            None => self.other = true,
        }
        for (outside, set) in self.outside.iter_mut().zip(not_all) {
            *outside |= !set.has(unit);
        }
    }

    fn kept(&self, entropy: f64) -> bool {
        // shannon() counts code points, not units: outside ASCII, let it decide.
        self.outside.iter().all(|&o| o) && (self.other || self.shannon() + 1e-6 >= entropy)
    }

    fn shannon(&self) -> f64 {
        let len = f64::from(self.len);
        self.counts.iter().filter(|&&n| n > 0).map(|&n| f64::from(n) / len).map(|p| -p * p.log2()).sum()
    }
}

/// Has the secret a stopword? What is not ASCII matches none.
fn stopped(secret: &[u16], stop: &[&str], steps: &mut usize) -> bool {
    let lower: Vec<u8> = secret.iter().map(|&u| if u < 0x80 { (u as u8).to_ascii_lowercase() } else { 0xFF }).collect();
    *steps += lower.len() * (1 + stop.len() / 16);
    (0..lower.len()).any(|at| stop[stop.partition_point(|w| w.as_bytes()[0] < lower[at])..].iter().take_while(|w| w.as_bytes()[0] == lower[at]).any(|w| lower[at..].starts_with(w.as_bytes())))
}

/// Which of KEYWORDS are in `text.toLowerCase()`.
fn keywords_in(text: &[u16]) -> [bool; KEYWORDS.len()] {
    // The lower case as far as ASCII goes: any other unit is 0xFF, how many
    // there are does not matter.
    let mut lower: Vec<u8> = Vec::with_capacity(text.len() + 1);
    for &unit in text {
        if unit < 0x80 {
            lower.push((unit as u8).to_ascii_lowercase());
        } else if let Some((_, to)) = LOWER_SPECIAL.iter().find(|(cp, _)| *cp == u32::from(unit)) {
            lower.extend(to.iter().map(|&u| if u < 0x80 { u as u8 } else { 0xFF }));
        } else {
            lower.push(0xFF);
        }
    }
    let mut found = [false; KEYWORDS.len()];
    // By its first byte, the bytes a keyword can go on with.
    let mut seconds = [0u128; 0x80];
    let mut single = [false; 0x80];
    let mut lists: Vec<Vec<usize>> = vec![Vec::new(); 0x80];
    for (i, keyword) in KEYWORDS.iter().enumerate() {
        let bytes = keyword.as_bytes();
        let first = usize::from(bytes[0]);
        lists[first].push(i);
        match bytes.get(1) {
            Some(second) => seconds[first] |= 1 << second,
            None => single[first] = true,
        }
    }
    lower.push(0xFF);
    for (at, pair) in lower.windows(2).enumerate() {
        let first = usize::from(pair[0]);
        if first < 0x80 && (single[first] || pair[1] < 0x80 && seconds[first] >> pair[1] & 1 == 1) {
            for &i in &lists[first] {
                let keyword = KEYWORDS[i].as_bytes();
                if !found[i] && keyword.get(1).is_none_or(|&second| second == pair[1]) {
                    found[i] = lower[at..].starts_with(keyword);
                }
            }
        }
    }
    found
}

/// The text between the runs of base64 characters redact.ts does not scan
/// (OPAQUE_RUN).
fn pieces(text: &[u16]) -> Vec<&[u16]> {
    const LONG: usize = 4096;
    if text.len() < LONG {
        return vec![text];
    }
    let opaque = |u: u16| u < 0x80 && ((u as u8).is_ascii_alphanumeric() || b"+/=_-".contains(&(u as u8)));
    let mut out = Vec::new();
    let (mut piece, mut at) = (0, 0);
    while at < text.len() {
        let run = text[at..].iter().position(|&u| !opaque(u)).unwrap_or(text.len() - at);
        if run >= LONG {
            out.push(&text[piece..at]);
            piece = at + run;
        }
        at += run + 1;
    }
    out.push(&text[piece.min(text.len())..]);
    out
}

/// The rules that could find something in `text`; only the first if `one` is
/// enough.
fn candidates(text: &[u16], one: bool) -> Result<Vec<&'static str>, Spent> {
    let mut steps = 0;
    let mut out = Vec::new();
    for piece in pieces(text) {
        if piece.is_empty() {
            continue;
        }
        let found = keywords_in(piece);
        for rule in RULES {
            if !rule.keywords.is_empty() && !rule.keywords.iter().any(|&k| found[usize::from(k)]) {
                continue;
            }
            if may_match(&rule.test, piece, &mut steps)? {
                out.push(rule.id);
                if one {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

/// Can any rule of redact.ts change `text`?
pub fn may_redact(text: &[u16]) -> bool {
    candidates(text, true).map_or(true, |rules| !rules.is_empty())
}

/// Every rule that could, for the tests; `None` for a text over the budget.
#[cfg(test)]
pub fn may_redact_by(text: &[u16]) -> Option<Vec<&'static str>> {
    candidates(text, false).ok()
}

/// Finds `bun` as the command's `#!/usr/bin/env bun` line would: on PATH.
/// On Windows as the hand-back starts it (js_fallback's find_program): in
/// each directory of PATH, with each extension of PATHEXT a program can be
/// started from (.com, .exe, .bat, .cmd), in small letters.
pub fn find_bun() -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    #[cfg(windows)]
    {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".to_string());
        let extensions: Vec<String> = pathext.split(';').filter(|ext| [".com", ".exe", ".bat", ".cmd"].iter().any(|known| ext.eq_ignore_ascii_case(known))).map(str::to_ascii_lowercase).collect();
        return std::env::split_paths(&path).filter(|dir| !dir.as_os_str().is_empty()).find_map(|dir| extensions.iter().map(|ext| dir.join(format!("bun{ext}"))).find(|file| file.is_file()));
    }
    #[cfg(not(windows))]
    std::env::split_paths(&path).map(|dir| dir.join("bun")).find(|file| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            file.is_file()
        }
    })
}

/// `redact(s).text` (with its try/catch) for each string, by redact-stdio.ts
/// in the package; `None` if the helper fails.
pub fn redact_all(bun: &Path, root: &Path, texts: &[Vec<u16>]) -> Option<Vec<Vec<u16>>> {
    let input = format!("[{}]", texts.iter().map(|t| quote_ascii(t)).collect::<Vec<_>>().join(","));
    let mut command = Command::new(bun);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window for the helper.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .arg("--no-env-file")
        .arg(root.join("redact-stdio.ts"))
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()).is_ok());
    let output = child.wait_with_output().ok()?;
    if !writer.join().ok()? || !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let value = json::parse(&text)?;
    let Value::Arr(items) = &value else { return None };
    if items.len() != texts.len() {
        return None;
    }
    items.iter().map(|v| if let Value::Str(s) = v { Some(js_units(s)) } else { None }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jsstr::units;

    #[test]
    fn what_passes_unchanged() {
        for clean in [
            "", "ok\n", "Clicked\n", "- button [ref=e5]\n", "1234567 apples", "open\n",
            "the key", "API", "sk-", "x?TOKEN=abc", "a=b&Pwd=1", "\u{212A}", "\u{130}stanbul, key", "Code: 1234567", "code 12345",
            "They keep the API keys, tokens and passwords: see the author's page.",
            "- link \"API keys\" [ref=e7]:\n  - /url: /settings/api-keys",
            "Authentication: straightforward", "key: aaaaaaaaaaaaaaa1", "key: something-54",
        ] {
            assert_eq!(may_redact_by(&units(clean)), Some(Vec::new()), "{clean:?}");
            assert!(!may_redact(&units(clean)));
        }
        for (maybe, rule) in [
            ("x?TOKEN=abcdefgh", "url-secret-param"),
            ("a=b&Pwd=1\u{17F}3456", "url-secret-param"),
            ("Code: 123456", "otp-code"),
            ("\u{78BA}\u{8A8D}\u{756A}\u{53F7} 123456", "otp-code"),
            ("key: SOMETHIN\u{17F}-54321 key: q8Zr2mXw7LpT4nKc", "generic-api-key"),
            ("\u{212A} is the key: q8Zr2mXw7LpT4nKc", "generic-api-key"),
        ] {
            assert_eq!(may_redact_by(&units(maybe)), Some(vec![rule]), "{maybe:?}");
            assert!(may_redact(&units(maybe)));
        }
    }

    #[test]
    fn long_runs_are_cut_out() {
        let run = "A".repeat(4096);
        for (text, maybe) in [
            (format!("code 1234{run}56"), false),
            (format!("code 123456{run}"), false), // the run takes the digits with it
            (format!("code 123456 {run}"), true),
            (format!("{run} code 123456"), true),
            (format!("code {run} 123456"), false),
        ] {
            assert_eq!(may_redact(&units(&text)), maybe, "{}", &text[..12]);
        }
        // "token=" is part of the run: 4095 units of it are text, 4096 are not.
        assert!(may_redact(&units(&format!("?token={}", "A".repeat(4089)))));
        assert!(!may_redact(&units(&format!("?token={}", "A".repeat(4090)))));
        assert_eq!(pieces(&units(&format!("a.{run}"))), [&units("a.")[..], &[]]);
        assert_eq!(pieces(&units(&"A.".repeat(3000))).len(), 1);
    }

    /// `\b` as JavaScript has it without `u`: `_` is part of a word, no letter
    /// outside ASCII is.
    #[test]
    fn word_boundaries() {
        let key = format!("AK{}", "IAQ3EGRTVWXYZ2345B");
        let long = "aB3_dE5-gH7".repeat(7)[..73].to_string();
        let ends_in_a_line = format!("sk-proj-{long}_T3Blbk{}{long}_", "FJ");
        for (text, maybe) in [
            (key.clone(), true),
            (format!("\u{E9}{key}\u{17F}"), true),
            (format!("\u{212A}{key}\u{D55C}"), true),
            (format!("_{key}"), false),
            (format!("{key}_"), false),
            (format!("{ends_in_a_line} "), true),
        ] {
            assert_eq!(may_redact(&units(&text)), maybe, "{text}");
        }
    }

    /// The table has only these two; `keywords_in` looks at single units.
    #[test]
    fn special_lower_case_is_in_one_unit() {
        assert!(LOWER_SPECIAL.iter().all(|(cp, _)| *cp < 0x10000));
        let found = keywords_in(&units("\u{212A}EY x\u{130}?"));
        assert!(KEYWORDS.iter().zip(found).all(|(k, f)| f == ["key", "ey"].contains(k)));
    }

    /// Texts made to keep every automaton busy end in a "maybe" soon.
    #[test]
    fn hard_texts_end() {
        for unit in ["key=", "key ", "k", "data: a:\n", "curl -H \"", "secret kind: data: ", "sk-a.", "a:=\"' "] {
            may_redact(&units(&unit.repeat(1_000_000 / unit.len())));
        }
    }
}
