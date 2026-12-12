//! A navigation can leave the entire old WebKit heap and drawing surfaces alive. Once closed to
//! the tray, stage a fresh, hidden window instead. It loads the monitor code but cannot run it until
//! the old page hands over. Never destroy the last window, or a window that has since been reopened.
use super::*;
use std::sync::atomic::AtomicU64;
use tauri::utils::config::WindowConfig;
use tokio::sync::oneshot;

const FIRST: &str = "main";
const OTHER: &str = "main-rest";
const WAIT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub(crate) struct RestState {
    other: AtomicBool,
    compact: AtomicBool,
    sequence: AtomicU64,
    pending: Mutex<Option<Pending>>,
}

struct Pending {
    id: u64,
    label: &'static str,
    ready: Option<oneshot::Sender<()>>,
    handoff: Option<oneshot::Sender<String>>,
}

// A monitor-only page needs no large Retina backing surfaces. WebKit may also keep the
// previous process around for a while. Restore the user's size only when they reopen.
fn compact_config(config: &mut WindowConfig) {
    config.width = f64::from(MIN_MAIN_WINDOW_WIDTH);
    config.height = f64::from(MIN_MAIN_WINDOW_HEIGHT);
    config.visible = false;
    config.focus = false;
}

impl RestState {
    pub(crate) fn silent_start(&self, config: &mut WindowConfig, saved: &mut Option<SavedWindowSize>) {
        saved.get_or_insert_with(|| normalized_saved_window_size(config.width.round() as u32, config.height.round() as u32));
        compact_config(config);
        self.compact.store(true, Ordering::SeqCst);
    }

    pub(crate) fn is_compact(&self) -> bool {
        self.compact.load(Ordering::SeqCst)
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn take_compact(&self) -> bool {
        self.compact.swap(false, Ordering::SeqCst)
    }

    fn label(&self) -> &'static str {
        if self.other.load(Ordering::SeqCst) {
            OTHER
        } else {
            FIRST
        }
    }

    fn stage(&self, label: &'static str) -> Option<(u64, oneshot::Receiver<()>)> {
        let mut pending = self.pending.lock().ok()?;
        if pending.is_some() || label == self.label() {
            return None;
        }
        let id = self.sequence.fetch_add(1, Ordering::SeqCst) + 1;
        let (ready, loaded) = oneshot::channel();
        *pending = Some(Pending {
            id,
            label,
            ready: Some(ready),
            handoff: None,
        });
        Some((id, loaded))
    }

    fn ready(&self, label: &str, id: u64) -> Option<oneshot::Receiver<String>> {
        let mut pending = self.pending.lock().ok()?;
        let next = pending.as_mut().filter(|next| next.id == id && next.label == label)?;
        let (handoff, received) = oneshot::channel();
        next.ready.take()?.send(()).ok()?;
        next.handoff = Some(handoff);
        Some(received)
    }

    fn take(&self, id: u64) -> Option<Pending> {
        let mut pending = self.pending.lock().ok()?;
        pending.take_if(|next| next.id == id)
    }
}

pub(crate) fn active<R: tauri::Runtime>(manager: &impl Manager<R>) -> &'static str {
    manager.try_state::<RestState>().map_or(FIRST, |state| state.label())
}

pub(crate) fn is_app_window(label: &str) -> bool {
    matches!(label, FIRST | OTHER)
}

fn closed(window: &tauri::WebviewWindow) -> bool {
    window.label() == active(window)
        && !window.state::<RestState>().is_compact()
        && !window.is_visible().unwrap_or(true)
        && !window.is_minimized().unwrap_or(true)
        && !window.is_fullscreen().unwrap_or(true)
        && !window.is_maximized().unwrap_or(true)
}

fn discard(app: &tauri::AppHandle, id: u64) {
    if let Some(next) = app.state::<RestState>().take(id) {
        if next.label != active(app) {
            if let Some(window) = app.get_webview_window(next.label) {
                let _ = window.destroy();
            }
        }
    }
}

/// Only a closed window can request a replacement. Keep the old window the target of all actions
/// until the new page reaches `await_window_handoff`, including while its scripts are loading.
#[tauri::command]
pub(crate) async fn prepare_window_rest(window: tauri::WebviewWindow) -> Option<u64> {
    if !cfg!(target_os = "macos") || !closed(&window) {
        return None;
    }
    let app = window.app_handle();
    let state = app.state::<RestState>();
    let label = if window.label() == FIRST { OTHER } else { FIRST };
    let mut config = app.config().app.windows.first()?.clone();
    if app.get_webview_window(label).is_some() {
        return None;
    }
    let (id, loaded) = state.stage(label)?;
    config.label = label.into();
    compact_config(&mut config);
    config.url = tauri::WebviewUrl::App(format!("index.html?boot=background&standby={id}").into());
    let new = tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|builder| builder.build());
    let Ok(new) = new else {
        discard(app, id);
        return None;
    };
    // Stay on the same display; the size is restored in logical points on reveal.
    let placed = window.outer_position().and_then(|position| new.set_position(position));
    if placed.is_err() || !matches!(tokio::time::timeout(WAIT, loaded).await, Ok(Ok(()))) || !closed(&window) {
        discard(app, id);
        return None;
    }
    // The old page could fail or reload after preparation but before returning the carry.
    let cleanup = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(WAIT).await;
        discard(&cleanup, id);
    });
    Some(id)
}

#[tauri::command]
pub(crate) async fn await_window_handoff(window: tauri::WebviewWindow, id: u64) -> Option<String> {
    let received = window.state::<RestState>().ready(window.label(), id)?;
    received.await.ok()
}

/// Run on the window thread so Show from the tray, Dock or menu can't race the final visibility
/// check. A declined or expired transfer never affects the original page or the bridge.
#[tauri::command]
pub(crate) async fn finish_window_rest(window: tauri::WebviewWindow, id: u64, carry: Option<String>) -> bool {
    let (answer, finished) = oneshot::channel();
    let app = window.app_handle().clone();
    if app
        .run_on_main_thread(move || {
            let _ = answer.send(transfer(window, id, carry));
        })
        .is_err()
    {
        discard(&app, id);
        return false;
    }
    finished.await.unwrap_or(false)
}

fn transfer(window: tauri::WebviewWindow, id: u64, carry: Option<String>) -> bool {
    let app = window.app_handle();
    if window.label() != active(app) {
        return false;
    }
    let Some(carry) = carry.filter(|s| s.len() <= 512 * 1024 && closed(&window)) else {
        discard(app, id);
        return false;
    };
    let state = app.state::<RestState>();
    let Some(next) = state.take(id) else {
        return false;
    };
    let Some(new) = app.get_webview_window(next.label) else {
        return false;
    };
    let bridge = app.state::<cli::bridge::BridgeState>();
    let transferred = next.handoff.is_some_and(|sender| {
        if sender.is_closed() {
            return false;
        }
        let Some(size) = window
            .inner_size()
            .ok()
            .zip(window.scale_factor().ok())
            .and_then(|(size, scale)| logical_window_size_from_physical(&size, scale))
        else {
            return false;
        };
        bridge.handoff(|| {
            if app.state::<MainWindowSizeState>().replace(size).is_err() || window.destroy().is_err() {
                return false;
            }
            state.compact.store(true, Ordering::SeqCst);
            state.other.store(next.label == OTHER, Ordering::SeqCst);
            let _ = sender.send(carry);
            true
        })
    });
    if !transferred {
        let _ = new.destroy();
    }
    transferred
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_monitor_window_never_saves_its_small_size_over_the_users() {
        for prior in [None, Some(SavedWindowSize { width: 1840, height: 920 })] {
            let mut config = WindowConfig {
                width: 1280.,
                height: 800.,
                ..Default::default()
            };
            let state = RestState::default();
            let mut saved = prior;
            assert!(!state.is_compact());
            state.silent_start(&mut config, &mut saved);
            assert!(state.is_compact());
            assert!(!config.visible && !config.focus);
            assert_eq!(
                (config.width, config.height),
                (f64::from(MIN_MAIN_WINDOW_WIDTH), f64::from(MIN_MAIN_WINDOW_HEIGHT))
            );
            assert_eq!(saved.unwrap(), prior.unwrap_or(SavedWindowSize { width: 1280, height: 800 }));
            assert!(state.take_compact());
            assert!(!state.take_compact());
        }
    }

    #[tokio::test]
    async fn only_the_staged_window_can_wait_and_only_the_incumbent_runs_until_transfer() {
        let state = RestState::default();
        assert!(state.stage(FIRST).is_none());
        let (id, mut loaded) = state.stage(OTHER).unwrap();
        assert!(state.stage(OTHER).is_none());
        assert!(state.ready(FIRST, id).is_none());
        assert!(state.ready(OTHER, id + 1).is_none());
        assert_eq!(loaded.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        let mut carry = state.ready(OTHER, id).unwrap();
        assert!(state.ready(OTHER, id).is_none());
        loaded.await.unwrap();
        assert_eq!(state.label(), FIRST);
        assert_eq!(carry.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        let next = state.take(id).unwrap();
        next.handoff.unwrap().send("history".to_string()).unwrap();
        assert_eq!(carry.await.unwrap(), "history");
        assert!(state.take(id).is_none());
    }

    #[tokio::test]
    async fn cancellation_unblocks_the_standby_and_a_late_timeout_cannot_discard_its_successor() {
        let state = RestState::default();
        let (first, _loaded) = state.stage(OTHER).unwrap();
        let waiting = state.ready(OTHER, first).unwrap();
        drop(state.take(first));
        assert!(waiting.await.is_err());
        let (second, loaded) = state.stage(OTHER).unwrap();
        assert!(state.take(first).is_none());
        drop(state.take(second));
        assert!(loaded.await.is_err());
        assert_eq!(state.label(), FIRST);
    }
}
