//! The Mac close button hides immediately. Only that close (or a silent launch) gives
//! the page a ticket to release its webview. Opening cancels the ticket synchronously,
//! even if the old page is still draining saves. All actual window changes run on AppKit.
use crate::{cli::bridge::BridgeState, main_window, monitors::Service, MainWindowSizeState};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub(crate) struct WindowLife(Mutex<Life>);

#[derive(Default)]
struct Life {
    generation: u32,
    closed: Option<u32>,
    retiring: bool,
    open_after: bool,
    history: Option<String>,
    placement: Option<Placement>,
    ready: HashSet<String>,
    // Latest navigation of each kind wins while the cold page is mounting.
    waiting: HashMap<String, (Instant, Value)>,
}

// Monitor coordinates can be negative, and unplugging a display between close and
// reopen must not strand the title bar. Coordinates only live for this run.
#[derive(Clone, Copy)]
struct Placement {
    origin: tauri::PhysicalPosition<i32>,
    maximized: bool,
}

fn reachable(point: tauri::PhysicalPosition<i32>, area: &tauri::PhysicalRect<i32, u32>) -> bool {
    let x = i64::from(point.x) - i64::from(area.position.x);
    let y = i64::from(point.y) - i64::from(area.position.y);
    x >= 0
        && y >= 0
        && x + 120 <= i64::from(area.size.width)
        && y + 40 <= i64::from(area.size.height)
}

impl Life {
    fn close(&mut self) -> u32 {
        self.generation = self.generation.wrapping_add(1);
        self.closed = Some(self.generation);
        self.generation
    }
    fn open(&mut self) -> bool {
        self.closed = None;
        self.open_after = self.retiring;
        !self.retiring
    }
    fn retire(&mut self, ticket: u32, history: String) -> bool {
        if self.retiring || self.closed != Some(ticket) {
            return false;
        }
        self.retiring = true;
        self.history = Some(history);
        true
    }
    fn gone(&mut self) -> bool {
        self.closed = None;
        self.retiring = false;
        self.ready.clear();
        std::mem::take(&mut self.open_after)
    }
    fn action(&mut self, event: &str, payload: Value) -> Option<Value> {
        if !self.retiring && self.ready.contains(event) {
            return Some(payload);
        }
        self.waiting.insert(event.into(), (Instant::now(), payload));
        None
    }
    fn listening(&mut self, event: String) -> Option<Value> {
        if self.retiring {
            return None;
        }
        self.ready.insert(event.clone());
        if event == "window-closed" {
            return self.closed.map(Value::from);
        }
        let (when, mut payload) = self.waiting.remove(&event)?;
        if event == "quit-guard-armed" {
            let left = payload["windowMs"]
                .as_u64()?
                .saturating_sub(when.elapsed().as_millis() as u64);
            if left <= 300 {
                return None;
            }
            payload["windowMs"] = Value::from(left);
        }
        Some(payload)
    }
}

impl WindowLife {
    fn with<T>(&self, change: impl FnOnce(&mut Life) -> T) -> T {
        change(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
    pub(crate) fn loading(&self) {
        self.with(|life| life.ready.clear());
    }
    pub(crate) fn opening(&self) -> bool {
        self.with(Life::open)
    }
}

pub(crate) fn closed(app: &AppHandle) {
    main_window::settle_launch_show(app);
    let ticket = app.state::<WindowLife>().with(Life::close);
    let _ = app.emit_to("main", "window-closed", ticket);
}

#[cfg(target_os = "macos")]
pub(crate) fn action(app: &AppHandle, event: &'static str, payload: impl serde::Serialize) {
    let Ok(payload) = serde_json::to_value(payload) else {
        return;
    };
    crate::show_main_window(app);
    let deliver = app
        .state::<WindowLife>()
        .with(|life| life.action(event, payload));
    if let Some(value) = deliver {
        let _ = app.emit_to("main", event, value);
    }
}

/// First paint is not readiness: the boot screen paints before any of these listeners exist.
#[tauri::command]
pub(crate) fn window_listening(app: AppHandle, event: String) {
    if !matches!(
        event.as_str(),
        "tray-action" | "app-menu-action" | "quit-guard-armed" | "window-closed"
    ) {
        return;
    }
    let waiting = app
        .state::<WindowLife>()
        .with(|life| life.listening(event.clone()));
    if let Some(value) = waiting {
        let _ = app.emit_to("main", &event, value);
    }
}

#[tauri::command]
pub(crate) fn window_history(state: tauri::State<'_, WindowLife>) -> Option<String> {
    state.with(|life| life.history.take())
}

#[tauri::command]
pub(crate) async fn release_window(app: AppHandle, ticket: u32, history: String) -> bool {
    if !cfg!(target_os = "macos")
        || !app.state::<Service>().active()
        || !app.state::<BridgeState>().is_ready()
        || history.len() > 256 * 1024
    {
        return false;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let main = app.clone();
    if app
        .run_on_main_thread(move || {
            let _ = tx.send(release(&main, ticket, history));
        })
        .is_err()
    {
        return false;
    }
    rx.await.unwrap_or(false)
}

fn release(app: &AppHandle, ticket: u32, history: String) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    if window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(true) {
        return false;
    }
    let life = app.state::<WindowLife>();
    if !life.with(|life| life.retire(ticket, history)) {
        return false;
    }
    let placement = if app.state::<main_window::CompactLaunch>().is_compact()
        || window.is_fullscreen().unwrap_or(true)
    {
        None
    } else {
        window.outer_position().ok().map(|origin| Placement {
            origin,
            maximized: window.is_maximized().unwrap_or(false),
        })
    };
    life.with(|life| life.placement = placement);
    if window.destroy().is_err() {
        life.with(|life| {
            life.retiring = false;
            life.history = None;
        });
        return false;
    }
    true
}

#[cfg(target_os = "macos")]
pub(crate) fn destroyed(app: &AppHandle) {
    app.state::<Service>().detach();
    crate::usage::machine_health::t3_threads::window_focus(false);
    if app.state::<WindowLife>().with(Life::gone) {
        // Let the runtime finish removing the old native window before reusing its label.
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            crate::show_main_window(&app);
        });
    }
}

pub(crate) fn create(app: &AppHandle, hidden: bool) -> Result<(), String> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or("No main window template")?;
    config.url = tauri::WebviewUrl::App(
        if hidden {
            "index.html?boot=background"
        } else {
            "index.html"
        }
        .into(),
    );
    if let Some(size) = app.state::<MainWindowSizeState>().snapshot()? {
        config.width = f64::from(size.width);
        config.height = f64::from(size.height);
    }
    config.visible = false;
    config.focus = false;
    let window = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| builder.build())
        .map_err(|error| error.to_string())?;
    let placement = app.state::<WindowLife>().with(|life| life.placement.take());
    if let Some(saved) = placement {
        if window.available_monitors().is_ok_and(|displays| {
            displays
                .iter()
                .any(|monitor| reachable(saved.origin, monitor.work_area()))
        }) {
            let _ = window.set_position(saved.origin);
        }
    }
    crate::zoom::apply_saved_zoom(app);
    let _ = crate::restore_main_window_size(app);
    if placement.is_some_and(|saved| saved.maximized) {
        let _ = window.maximize();
    }
    main_window::configure_initial_main_window(app, hidden)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_removed_display_does_not_strand_the_window() {
        let area = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(-1600, 30),
            size: tauri::PhysicalSize::new(1600, 1200),
        };
        assert!(reachable(tauri::PhysicalPosition::new(-1600, 30), &area));
        assert!(!reachable(tauri::PhysicalPosition::new(120, 300), &area));
        assert!(!reachable(tauri::PhysicalPosition::new(-900, 1220), &area));
    }

    #[test]
    fn only_the_latest_explicit_close_can_drop_a_window() {
        let mut life = Life::default();
        assert!(!life.retire(0, "covered".into()));
        let old = life.close();
        assert!(life.open());
        assert!(!life.retire(old, "reopened".into()));
        let ticket = life.close();
        assert!(!life.retire(old, "closed again".into()));
        assert!(life.retire(ticket, "last view".into()));
        assert!(!life.retire(ticket, "twice".into()));
        assert!(!life.open());
        assert!(!life.open());
        assert!(life.gone());
        assert!(!life.gone());
        assert_eq!(life.history.as_deref(), Some("last view"));
    }

    #[test]
    fn a_cold_click_waits_for_its_own_listener_not_first_paint() {
        let mut life = Life::default();
        assert!(life.listening("tray-action".into()).is_none());
        let ticket = life.close();
        assert!(life.retire(ticket, "view".into()));
        assert!(life.action("tray-action", Value::from("cam-mbp")).is_none());
        assert!(life.listening("tray-action".into()).is_none());
        life.gone();
        assert!(life.listening("app-menu-action".into()).is_none());
        assert_eq!(
            life.listening("tray-action".into()),
            Some(Value::from("cam-mbp"))
        );
        assert!(life.listening("tray-action".into()).is_none());
        assert_eq!(
            life.action("tray-action", Value::from("next")),
            Some(Value::from("next"))
        );
    }
}
