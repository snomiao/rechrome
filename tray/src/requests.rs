use super::quick_share::{QuickRequest, QuickShare};
use serde::Deserialize;
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::SystemTime;
use tray_icon::menu::{MenuId, MenuItem, Submenu};

// Deserialize only the fields displayed by the tray. Credentials stay out of menu events and argv.
#[derive(Deserialize)]
struct Config {
    version: u32,
    shares: Vec<Share>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Share {
    id: String,
    label: String,
    expires_at: Option<u64>,
    revoked_at: Option<u64>,
    devices: Vec<Device>,
}

#[derive(Deserialize)]
struct Device {
    id: String,
    name: String,
    approved: bool,
}

#[derive(Clone, PartialEq, Eq, Debug)]
struct Request {
    quick: bool,
    share_id: String,
    device_id: String,
    label: String,
}

fn pending(reader: impl Read, now: u64) -> io::Result<Vec<Request>> {
    let config: Config = serde_json::from_reader(reader)?;
    if config.version != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unknown shares format",
        ));
    }
    let mut requests = Vec::new();
    for s in config.shares {
        if s.revoked_at.is_some() || s.expires_at.is_some_and(|t| t <= now) {
            continue;
        }
        for d in s.devices.into_iter().filter(|d| !d.approved) {
            requests.push(Request {
                quick: false,
                label: format!("{} / {} ({})", s.label, d.name, d.id),
                share_id: s.id.clone(),
                device_id: d.id,
            });
        }
    }
    Ok(requests)
}

fn load() -> io::Result<Vec<Request>> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .ok_or(io::ErrorKind::NotFound)?;
    let path = PathBuf::from(home).join(".rechrome").join("shares.json");
    match File::open(path) {
        Ok(file) => {
            let now = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default();
            pending(BufReader::new(file), now.as_millis() as u64)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

struct Row {
    submenu: Submenu,
    request: Request,
    approve: MenuItem,
    deny: MenuItem,
}

pub struct Requests {
    pub menu: Submenu,
    rows: Vec<Row>,
    sent: Sender<bool>,
    results: Receiver<bool>,
    failed: bool,
}

impl Requests {
    pub fn new() -> Self {
        let (sent, results) = channel();
        Self {
            menu: Submenu::new("Connection requests (0)", false),
            rows: Vec::new(),
            sent,
            results,
            failed: false,
        }
    }

    pub fn refresh(&mut self, quick: &[QuickRequest]) -> usize {
        for ok in self.results.try_iter() {
            self.failed = !ok;
        }
        let result = load();
        let unreadable = result.is_err();
        let mut pending = result.unwrap_or_default();
        pending.extend(quick.iter().map(|r| Request {
            quick: true,
            share_id: r.invite.clone(),
            device_id: r.id.clone(),
            label: r.label.clone(),
        }));
        let count = pending.len();
        if !self.rows.iter().map(|r| &r.request).eq(&pending) {
            for row in self.rows.drain(..) {
                let _ = self.menu.remove(&row.submenu);
            }
            for request in pending {
                let approve = MenuItem::new("Approve", true, None);
                let deny = MenuItem::new("Deny", true, None);
                if let Ok(row) = Submenu::with_items(&request.label, true, &[&approve, &deny]) {
                    if self.menu.append(&row).is_ok() {
                        self.rows.push(Row {
                            submenu: row,
                            request,
                            approve,
                            deny,
                        });
                    }
                }
            }
            if count == 0 {
                self.failed = false;
            }
        }
        let label = if unreadable {
            "Connection requests unavailable".to_string()
        } else if self.failed {
            format!("Connection requests ({count}) — last decision failed")
        } else {
            format!("Connection requests ({count})")
        };
        self.menu.set_text(label);
        self.menu.set_enabled(!self.rows.is_empty());
        count
    }

    pub fn handle(&self, id: &MenuId, quick: &mut QuickShare) {
        for row in &self.rows {
            let decision = if row.approve.id() == id {
                "approve"
            } else if row.deny.id() == id {
                "deny"
            } else {
                continue;
            };
            if row.request.quick {
                quick.send(serde_json::json!({"action": decision, "invite":row.request.share_id, "id":row.request.device_id}));
                return;
            }
            let request = row.request.clone();
            let sent = self.sent.clone();
            std::thread::spawn(move || {
                let mut cmd = match (
                    std::env::var_os("RECH_TRAY_RUNTIME"),
                    std::env::var_os("RECH_TRAY_CLI"),
                ) {
                    (Some(runtime), Some(cli)) => {
                        let mut cmd = Command::new(runtime);
                        cmd.arg(cli);
                        cmd
                    }
                    _ => Command::new("rech"),
                };
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                let ok = cmd
                    .args(["tray", decision, &request.share_id, &request.device_id])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success());
                let _ = sent.send(ok);
            });
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_live_pending_requests_appear_and_keep_both_ids() {
        let s = r#"{"version":1,"shares":[
          {"id":"a","label":"qa","invite":"ignored","devices":[{"id":"1","name":"browser","approved":false},{"id":"2","name":"browser","approved":true}]},
          {"id":"b","label":"other","expiresAt":11,"devices":[{"id":"3","name":"browser","approved":false}]},
          {"id":"c","label":"expired","expiresAt":10,"devices":[{"id":"4","name":"browser","approved":false}]},
          {"id":"d","label":"revoked","revokedAt":4,"devices":[{"id":"5","name":"browser","approved":false}]}
        ]}"#;
        let rows = pending(s.as_bytes(), 10).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0],
            Request {
                quick: false,
                share_id: "a".into(),
                device_id: "1".into(),
                label: "qa / browser (1)".into()
            }
        );
        assert_eq!(rows[1].share_id, "b");
        assert_eq!(rows[1].device_id, "3");
        assert!(pending(br#"{"version":2,"shares":[]}"#.as_slice(), 10).is_err());
    }
}
