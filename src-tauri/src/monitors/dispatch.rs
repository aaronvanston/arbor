//! Only the bundled policy program calls this. Neither the CLI nor the window has a path
//! to submit a command here. Keep the CLI's allowlist and confirmation policy separate.
use crate::{
    cli::{
        bridge, commands,
        dispatch::{arg, done, plain},
    },
    command_error::CommandError,
    usage::{
        fleet,
        machine_health::{pools, runs, t3_threads, transcripts},
    },
};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

type Answer = Result<Value, CommandError>;

pub(super) async fn call(app: AppHandle, name: &str, args: &Value) -> Answer {
    match name {
        "notification_permission" => {
            let notifications = app.notification();
            let permission = if arg(args, "request")? {
                notifications.request_permission()
            } else {
                notifications.permission_state()
            };
            plain(
                permission
                    .map_err(|_| CommandError::failed("Couldn't check notification permission"))?,
            )
        }
        "notification_send" => {
            let title: String = arg(args, "title")?;
            let body: String = arg(args, "body")?;
            app.notification()
                .builder()
                .title(title)
                .body(body)
                .show()
                .map_err(|_| CommandError::failed("Couldn't send the notification"))?;
            Ok(Value::Null)
        }
        "track_event" => {
            crate::product_analytics::track_event(arg(args, "event")?);
            Ok(Value::Null)
        }
        "status_feed" => feed(arg(args, "url")?).await,
        "management_request" => {
            crate::management_api::management_request(app.state(), arg(args, "request")?).await
        }
        "install_core_version" => {
            done(crate::install_core_version(app, arg(args, "version")?).await)
        }
        "set_tray_status" => done(crate::set_tray_status(app, arg(args, "indicator")?).await),
        "set_tray_rows" => {
            done(crate::set_tray_rows(app, arg(args, "section")?, arg(args, "rows")?).await)
        }
        "set_tray_waiting" => done(crate::set_tray_waiting(app, arg(args, "count")?).await),
        "set_tray_unread" => done(crate::set_tray_unread(app, arg(args, "count")?).await),
        "get_fleet_pulse" => plain(fleet::get_fleet_pulse(app.state(), arg(args, "revision")?)),
        "set_t3_thread_titles" => {
            done(t3_threads::set_t3_thread_titles(arg(args, "enabled")?, app.state()).await)
        }
        "set_session_titles" => done(
            transcripts::set_session_titles(arg(args, "enabled")?, app.clone(), app.state()).await,
        ),
        "set_run_harnesses_off" => done(runs::set_run_harnesses_off(arg(args, "off")?).await),
        "report_working_sessions" => {
            pools::report_working_sessions(
                app.clone(),
                app.state(),
                arg(args, "counts")?,
                arg(args, "seen")?,
            );
            Ok(Value::Null)
        }
        "set_quit_guard" => {
            crate::quit_guard::set_quit_guard(app.state(), arg(args, "enabled")?);
            Ok(Value::Null)
        }
        "cli_bridge_ready" => {
            bridge::cli_bridge_ready(app.state(), arg(args, "actions")?);
            Ok(Value::Null)
        }
        "cli_respond" => {
            bridge::cli_respond(
                app.state(),
                arg(args, "id")?,
                arg(args, "result")?,
                arg(args, "error")?,
            );
            Ok(Value::Null)
        }
        name if SHARED_COMMANDS.contains(&name) => commands::call(&app, name, args)
            .await
            .unwrap_or_else(|| Err(unsupported())),
        _ => Err(unsupported()),
    }
}

// Reuse the generated argument decoding, not the whole CLI surface. In particular no
// archive contents, credential imports, browser actions or arbitrary settings commands.
const SHARED_COMMANDS: &[&str] = &[
    "system_locale",
    "get_core_status",
    "get_compute",
    "check_proxy_settings",
    "get_phone_alert_secrets",
    "send_phone_alert",
    "get_session_archive_health",
    "get_agent_latest_versions",
    "get_machine_health",
    "get_fleet_sources",
    "set_t3_threads_enabled",
    "get_live_sessions",
    "get_heavy_sessions",
    "get_session_projects",
    "list_automations",
    "get_auth_file_excluded_models",
    "get_auth_file_project_id",
    "get_extra_models",
    "record_limit_samples",
    "get_limit_trend",
    "get_capacity_report",
    "get_cache_misses",
    "get_merged_pull_requests",
    "get_usage_analysis",
    "get_usage_overview",
    "get_usage_sessions",
    "scan_setup",
    "get_setup_inventory",
    "get_setup_repo",
    "get_sync_standing",
    "keep_setup_repo_now",
    // sync.apply runs only after CLI confirmation, through the usual guarded writes.
    "apply_setup_sync",
    "apply_skill_changes",
    "apply_plugin_changes",
    "apply_codex_plugin_changes",
    "apply_mcp_changes",
    "apply_hooks",
    "apply_repo_tools",
    "undo_setup_sync",
];

#[test]
fn shared_dispatch_only_uses_registered_commands() {
    for name in SHARED_COMMANDS {
        assert!(
            commands::COMMANDS.iter().any(|cmd| cmd.name == *name),
            "{name}"
        );
    }
}

fn unsupported() -> CommandError {
    CommandError::failed("Unknown monitor command")
}

// These are the two public feeds parsed by providerStatus.ts. No arbitrary URL or redirect.
async fn feed(url: String) -> Answer {
    if !matches!(
        url.as_str(),
        "https://status.claude.com/api/v2/summary.json"
            | "https://status.openai.com/proxy/status.openai.com"
    ) {
        return Err(unsupported());
    }
    let unavailable = || CommandError::failed("The status page didn't answer");
    let mut reply = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| unavailable())?
        .get(url)
        .send()
        .await
        .map_err(|_| unavailable())?;
    if !reply.status().is_success() {
        return Err(unavailable());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = reply.chunk().await.map_err(|_| unavailable())? {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err(unavailable());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| unavailable())
}
