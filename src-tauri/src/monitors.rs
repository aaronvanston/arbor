//! One app-lifetime owner for the background policies. The window is a subscriber, not a
//! standby owner. A page reload, a slow launch or the last window going away doesn't move
//! a timer, retry a request, or transfer an in-flight operation to another context.
mod dispatch;
mod engine;

use crate::{
    saved_store,
    usage::{limit_history::LimitAccountRename, work::Job},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Listener, Manager};
use tokio::sync::oneshot;
use ts_rs::TS;

const EVENTS: &[&str] = &[
    "core-status-changed",
    "config-files-changed",
    "machine-health-updated",
    "automations-updated",
    "setup-changed",
    "setup-repo-keeper",
    "setup-autoline",
    "compute-updated",
    "t3-threads-updated",
    "agent-attention-updated",
    "usage-records-updated",
];

#[derive(Deserialize, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum MonitorRequest {
    Attach {
        visible: bool,
        focused: bool,
    },
    Activity {
        visible: bool,
        focused: bool,
    },
    Seen {
        at: f64,
    },
    ReadAlert {
        id: String,
    },
    RemoveAlerts {
        ids: Vec<String>,
    },
    RestoreAlerts {
        history: String,
        order: Vec<String>,
    },
    Hosts,
    Phone,
    Board,
    Ensure,
    OpenAccounts,
    List {
        quiet: bool,
    },
    Refresh {
        keys: Vec<String>,
        force: bool,
    },
    Rename {
        moves: Vec<LimitAccountRename>,
    },
    Reading {
        key: String,
        quota: Value,
        used: Option<Value>,
    },
}

enum Message {
    Stop,
    Input(Value),
    Dirty(&'static str, Arc<AtomicBool>),
    Request(MonitorRequest, oneshot::Sender<Result<Value, String>>),
}

#[derive(Default)]
pub(crate) struct Service(Mutex<Option<mpsc::Sender<Message>>>);

impl Service {
    pub(crate) fn active(&self) -> bool {
        self.0.lock().is_ok_and(|sender| sender.is_some())
    }

    fn send(&self, message: Message) -> Result<(), String> {
        let failed = || "The monitor service is unavailable".to_string();
        let sender = self.0.lock().map_err(|_| failed())?;
        sender
            .as_ref()
            .ok_or_else(failed)?
            .send(message)
            .map_err(|_| failed())
    }

    pub(crate) fn event(&self, name: &str, payload: Value) -> Result<(), String> {
        self.send(Message::Input(json!({"event": name, "payload": payload})))
    }

    pub(crate) fn stop(&self) {
        if let Some(sender) = self.0.lock().ok().and_then(|mut owner| owner.take()) {
            let _ = sender.send(Message::Stop);
        }
    }

    pub(crate) fn detach(&self) {
        let _ = self.send(Message::Input(json!({"detach":true})));
    }
}

pub(crate) fn migrated(store: &saved_store::SavedStoreState) -> bool {
    !tauri::is_dev() && store.monitors_migrated()
}

/// A packaged app can start directly in the tray after the old window-only marks have
/// moved. On the first launch the page migrates its settings first. Dev builds do not
/// evaluate anything from disk: they keep using the page's local monitors.
pub(crate) fn start(app: &AppHandle, marks: BTreeMap<String, String>) -> Result<(), String> {
    if tauri::is_dev() {
        return Err("No embedded monitors in a development build".into());
    }
    let service = app.state::<Service>();
    let mut owner = service
        .0
        .lock()
        .map_err(|_| "The monitor service is unavailable")?;
    if owner.is_some() {
        return Ok(());
    }
    let asset = app
        .asset_resolver()
        .get("monitors.js".into())
        .ok_or("No embedded monitors")?;
    let values = app
        .state::<saved_store::SavedStoreState>()
        .monitor_snapshot(marks)?;
    let (tx, rx) = mpsc::channel();
    let (ready, started) = mpsc::sync_channel(0);
    let (activate, activated) = mpsc::channel();
    let handle = app.clone();
    let replies = tx.clone();
    std::thread::Builder::new()
        .name("arbor-monitors".into())
        .spawn(move || {
            let prepared = prepare(asset.bytes(), values);
            drop(asset);
            match prepared {
                Ok((engine, first)) => {
                    // Until the receiver accepts ownership, not even the first turn's work can run.
                    if ready.send(Ok(())).is_ok() && activated.recv().is_ok() {
                        run(handle, engine, first, rx, replies);
                    }
                }
                Err(error) => {
                    let _ = ready.send(Err(error));
                }
            }
        })
        .map_err(|_| "Couldn't start the monitor thread")?;
    started
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Monitor startup timed out")??;
    for &event in EVENTS {
        let to_service = tx.clone();
        let queued = Arc::new(AtomicBool::new(false));
        app.listen(event, move |message| {
            // Most events are just invalidations. Don't copy histories or lists the monitors don't use.
            let payload = match event {
                "core-status-changed"
                | "setup-changed"
                | "setup-repo-keeper"
                | "setup-autoline"
                | "compute-updated" => {
                    serde_json::from_str::<Value>(message.payload()).unwrap_or(Value::Null)
                }
                _ => {
                    // A burst of requests needs one invalidation, not a queue of identical turns.
                    if !queued.swap(true, Ordering::Relaxed) {
                        let _ = to_service.send(Message::Dirty(event, queued.clone()));
                    }
                    return;
                }
            };
            let _ = to_service.send(Message::Input(json!({"event":event,"payload":payload})));
        });
    }
    *owner = Some(tx);
    if activate.send(()).is_err() {
        *owner = None;
        return Err("Monitor thread stopped".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn start_monitors(app: AppHandle, marks: BTreeMap<String, String>) -> bool {
    tauri::async_runtime::spawn_blocking(move || start(&app, marks).is_ok())
        .await
        .unwrap_or(false)
}

#[tauri::command]
pub(crate) async fn monitor_request(
    state: tauri::State<'_, Service>,
    request: MonitorRequest,
) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel();
    let timeout = if matches!(request, MonitorRequest::Attach { .. }) {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(120)
    };
    state.send(Message::Request(request, tx))?;
    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "Monitor request timed out")?
        .map_err(|_| "No monitor reply".to_owned())?
}

#[derive(Deserialize)]
struct Turn {
    wait: u64,
    output: Vec<Effect>,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Effect {
    Call {
        id: u64,
        command: String,
        args: Value,
    },
    Publish {
        publish: Value,
    },
    Reply {
        reply: u64,
        value: Value,
        #[serde(default)]
        failed: bool,
    },
    Fault {
        fault: bool,
    },
}

fn prepare(
    program: &[u8],
    values: BTreeMap<String, String>,
) -> Result<(engine::Engine, Turn), &'static str> {
    let mut engine =
        engine::Engine::new(std::str::from_utf8(program).map_err(|_| "Invalid monitor program")?)?;
    let first = step(&mut engine, json!({"settings":values,"network":online()}))?;
    if first
        .output
        .iter()
        .any(|effect| matches!(effect, Effect::Fault { .. }))
    {
        return Err("Monitor initialization failed");
    }
    Ok((engine, first))
}

fn step(engine: &mut engine::Engine, input: Value) -> Result<Turn, &'static str> {
    let work = Job::Monitors.start();
    let json = input.to_string();
    work.bytes(json.len() as u64);
    serde_json::from_str(&engine.step(&json)?).map_err(|_| "Invalid monitor response")
}

fn run(
    app: AppHandle,
    mut engine: engine::Engine,
    mut turn: Turn,
    rx: mpsc::Receiver<Message>,
    tx: mpsc::Sender<Message>,
) {
    // A later counter, privacy switch or pool report must never be overtaken by an
    // older one. Keep those short updates in order, separately from slow network reads.
    let (updates, mut changes) = tokio::sync::mpsc::unbounded_channel::<(u64, String, Value)>();
    let handle = app.clone();
    let replies = tx.clone();
    tauri::async_runtime::spawn(async move {
        while let Some((id, command, args)) = changes.recv().await {
            let answer = dispatch::call(handle.clone(), &command, &args).await;
            if replies.send(reply(id, answer)).is_err() {
                break;
            }
        }
    });
    let mut sequence = 0_u64;
    let mut pending = HashMap::<u64, oneshot::Sender<Result<Value, String>>>::new();
    let mut checked = Instant::now();
    loop {
        for effect in turn.output {
            match effect {
                Effect::Call { command, id, args } => {
                    let app = app.clone();
                    let tx = tx.clone();
                    // Saves are issued in order, not raced on the blocking pool. In particular the
                    // delivery receipt must never be overwritten by the original alert.
                    if command == "saved_store_set" {
                        let answer = save(&app, &args);
                        let _ = tx.send(reply(id, answer));
                    } else if command.starts_with("set_") || command == "report_working_sessions" {
                        let _ = updates.send((id, command, args));
                    } else {
                        tauri::async_runtime::spawn(async move {
                            let answer = dispatch::call(app, &command, &args).await;
                            let _ = tx.send(reply(id, answer));
                        });
                    }
                }
                Effect::Reply {
                    reply,
                    value,
                    failed,
                } => {
                    if let Some(sender) = pending.remove(&reply) {
                        let _ = sender.send(if failed {
                            Err("Monitor request failed".to_owned())
                        } else {
                            Ok(value)
                        });
                    }
                }
                Effect::Publish { publish } => {
                    let _ = app.emit_to("main", "monitor-data", publish);
                }
                Effect::Fault { fault } => {
                    if fault {
                        eprintln!("A background monitor failed");
                    }
                }
            }
        }
        let mut input = match rx.recv_timeout(Duration::from_millis(turn.wait.min(60_000))) {
            Ok(Message::Stop) => break,
            Ok(Message::Input(input)) => input,
            Ok(Message::Dirty(event, queued)) => {
                queued.store(false, Ordering::Relaxed);
                json!({"event":event})
            }
            Ok(Message::Request(request, sender)) => {
                sequence += 1;
                pending.retain(|_, sender| !sender.is_closed());
                pending.insert(sequence, sender);
                json!({"request":request,"reply":sequence})
            }
            Err(mpsc::RecvTimeoutError::Timeout) => json!({}),
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if checked.elapsed() >= Duration::from_secs(15) {
            checked = Instant::now();
            input["network"] = json!(online());
        }
        turn = step(&mut engine, input).unwrap_or_else(|error| {
            // A failed turn must not abandon the queue, re-run a mutation or start a second owner.
            eprintln!("{error}");
            Turn {
                wait: 1_000,
                output: Vec::new(),
            }
        });
    }
}

fn save(app: &AppHandle, args: &Value) -> Result<Value, crate::command_error::CommandError> {
    use crate::cli::dispatch::arg;
    saved_store::save(
        app,
        &app.state(),
        arg(args, "name")?,
        arg(args, "value")?,
        true,
    )?;
    Ok(Value::Null)
}

fn reply(id: u64, result: Result<Value, crate::command_error::CommandError>) -> Message {
    Message::Input(match result {
        Ok(value) => json!({"id":id,"result":value}),
        Err(error) => json!({"id":id,"error":error}),
    })
}

/// Like navigator.onLine, not an Internet probe. A disconnected Mac should not announce
/// every other machine down. Never send a packet to determine local connectivity.
fn online() -> bool {
    let mut list = std::ptr::null_mut();
    // SAFETY: getifaddrs gives us a list valid until freeifaddrs; inspect only non-null addresses.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return true;
        }
        let mut item = list;
        let mut found = false;
        while !item.is_null() {
            let link = &*item;
            let flags = link.ifa_flags as i32;
            if flags & libc::IFF_LOOPBACK == 0
                && flags & libc::IFF_RUNNING != 0
                && flags & libc::IFF_UP != 0
                && !link.ifa_addr.is_null()
                && matches!(
                    (*link.ifa_addr).sa_family as i32,
                    libc::AF_INET | libc::AF_INET6
                )
            {
                found = true;
                break;
            }
            item = link.ifa_next;
        }
        libc::freeifaddrs(list);
        found
    }
}

#[cfg(test)]
mod tests;
