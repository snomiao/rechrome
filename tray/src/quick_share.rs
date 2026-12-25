//! Quick Share's local helper owns request rooms. The tray exchanges menu commands and public
//! display data with it over anonymous pipes. Only a public invitation may reach the clipboard.
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};
use tray_icon::menu::{MenuId, MenuItem, Submenu};

#[derive(Debug, Deserialize, Default, PartialEq)]
struct State {
    profiles: Vec<String>,
    transports: Vec<String>,
    via: String,
    requests: Vec<QuickRequest>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct QuickRequest {
    pub invite: String,
    pub id: String,
    pub label: String,
}

#[derive(Deserialize)]
struct Message {
    state: Option<State>,
    invite: Option<String>,
    error: Option<String>,
}

struct Service {
    child: Child,
    input: ChildStdin,
    output: Receiver<Message>,
}

impl Service {
    fn start() -> std::io::Result<Self> {
        let mut command = match (
            std::env::var_os("RECH_TRAY_RUNTIME"),
            std::env::var_os("RECH_TRAY_CLI"),
        ) {
            (Some(runtime), Some(entry)) => {
                let mut cmd = Command::new(runtime);
                cmd.arg(entry);
                cmd
            }
            _ => Command::new("rech"),
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .args(["tray", "quick-service"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let input = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (send, output) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(message) = serde_json::from_str(&line) {
                    if send.send(message).is_err() {
                        break;
                    }
                }
            }
        });
        Ok(Self {
            child,
            input,
            output,
        })
    }
}

pub struct QuickShare {
    pub menu: Submenu,
    pub settings: Submenu,
    notice: MenuItem,
    actions: Vec<(MenuItem, Value)>,
    state: State,
    service: Option<Service>,
    retry: Instant,
}

impl QuickShare {
    pub fn new() -> Self {
        let menu = Submenu::new("Quick Share", true);
        let notice = MenuItem::new("Loading registered profiles…", false, None);
        let _ = menu.append(&notice);
        Self {
            menu,
            settings: Submenu::new("Quick Share transport", false),
            notice,
            actions: vec![],
            state: State::default(),
            service: None,
            retry: Instant::now(),
        }
    }

    pub fn requests(&self) -> &[QuickRequest] {
        &self.state.requests
    }

    fn set_state(&mut self, state: State) {
        if self.state.profiles != state.profiles
            || self.state.transports != state.transports
            || self.state.via != state.via
        {
            for (item, action) in self.actions.drain(..) {
                let menu = if action["action"] == "invite" {
                    &self.menu
                } else {
                    &self.settings
                };
                let _ = menu.remove(&item);
            }
            self.notice.set_text(if state.profiles.is_empty() {
                "Register a profile with rech setup"
            } else {
                "Copy a 7-day request invitation"
            });
            for profile in &state.profiles {
                let item = MenuItem::new(profile, true, None);
                let _ = self.menu.append(&item);
                self.actions
                    .push((item, json!({"action":"invite", "profile":profile})));
            }
            for via in &state.transports {
                let label = if via == &state.via {
                    format!("✓ {via}")
                } else {
                    via.clone()
                };
                let item = MenuItem::new(label, true, None);
                let _ = self.settings.append(&item);
                self.actions
                    .push((item, json!({"action":"transport", "via":via})));
            }
            self.settings.set_enabled(!state.transports.is_empty());
        }
        self.state = state;
    }

    pub fn refresh(&mut self, copy: impl Fn(&str) -> bool) {
        if self
            .service
            .as_mut()
            .is_some_and(|s| matches!(s.child.try_wait(), Ok(Some(_)) | Err(_)))
        {
            self.service = None;
            self.set_state(State::default());
            self.notice
                .set_text("Quick Share unavailable — reconnecting");
        }
        if self.service.is_none() && Instant::now() >= self.retry {
            self.retry = Instant::now() + Duration::from_secs(5);
            self.service = Service::start().ok();
        }
        let messages: Vec<_> = self
            .service
            .iter()
            .flat_map(|s| s.output.try_iter())
            .collect();
        for message in messages {
            if let Some(state) = message.state {
                self.set_state(state);
            }
            if let Some(url) = message.invite {
                self.notice.set_text(if copy(&url) {
                    "Request invitation copied"
                } else {
                    "Could not copy invitation — try again"
                });
            }
            if let Some(reason) = message.error {
                self.notice.set_text(reason);
            }
        }
    }

    pub fn send(&mut self, action: Value) {
        let ok = self
            .service
            .as_mut()
            .is_some_and(|s| writeln!(&mut s.input, "{action}").is_ok());
        if !ok {
            self.notice.set_text("Quick Share unavailable — try again");
        }
    }

    pub fn handle(&mut self, id: &MenuId) {
        if let Some((_, action)) = self.actions.iter().find(|(item, _)| item.id() == id) {
            self.send(action.clone());
        }
    }
}
