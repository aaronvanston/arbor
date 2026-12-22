//! Compute: cloud sandboxes from a provider the user connects in Settings › Compute, shown on the Compute page with
//! their size, load, cost, auto-stop and what started them. Sandboxes are not machines: nothing here touches the
//! Machines list, Sync or host keys.
//!
//! Each provider is a first-party module behind [`ComputeProvider`], listed in [`PROVIDERS`], the way the automation
//! apps are. The trait only reads: a provider reaches its API through [`ComputeGet`], which Arbor hands it and which
//! can only GET a path on the provider's fixed base, so nothing a provider does can change anything there.
//!
//! What crosses to the webview is the normalized model below. A provider's free text (process command lines, error
//! reasons, who created a sandbox, its addresses and labels) stays in Rust: each is reduced to an enum, a yes/no or a
//! resolved machine and session before it gets here. The key never leaves Rust.

mod boat;
mod connections;
mod files;
mod proxmox;
pub(crate) use proxmox::history::{ProxmoxPeriod, ProxmoxSample};
pub(crate) use proxmox::{ProxmoxChange, ProxmoxGuestRef, ProxmoxMonitoring, SavedMonitoring};
#[cfg(test)]
mod tests;

use crate::command_error::CommandError;
use crate::usage::compute_lookup::{self, ComputeLookup, ListedMachine, SeenSession};
use connections::Connection;
use files::{ComputeClaim, ComputeKey};
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use ts_rs::TS;

/// Sent with the whole [`ComputeSnapshot`] after every round and after connect, disconnect, link and unlink. Never
/// sent while no provider is connected, except the one after a disconnect.
pub(crate) const COMPUTE_UPDATED_EVENT: &str = "compute-updated";

/// A provider Arbor can read sandboxes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeProviderId {
    Boat,
    Proxmox,
}

/// Every connected provider's sandboxes and limits. A provider with no key saved isn't in it.
#[derive(Clone, Debug, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeSnapshot {
    pub(crate) providers: Vec<ComputeProviderSnapshot>,
}

/// How the last round at a provider went.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeProviderStatus {
    Ok,
    /// The provider refused the key (401, or 403 on the list): it was revoked or has expired.
    Refused,
    /// The list reads but the key can't read the limits.
    LimitsNeedScope,
    /// The provider couldn't be reached; the last good figures stay.
    Unreachable,
    /// The provider asked Arbor to slow down; the last good figures stay.
    RateLimited,
}

/// What the key can do at the provider, where the provider says.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeKeyAccess {
    ReadOnly,
    /// It could change things there too; Arbor still only reads.
    CanWrite,
    Unknown,
}

/// What a provider can tell Arbor beyond its list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeCapabilities {
    pub(crate) limits: bool,
    /// CPU and memory for a running sandbox.
    pub(crate) load: bool,
    pub(crate) cost: bool,
    pub(crate) auto_stop: bool,
}

/// One provider in the snapshot. Times are unix ms.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeProviderSnapshot {
    pub(crate) id: ComputeProviderId,
    pub(crate) status: ComputeProviderStatus,
    pub(crate) key_access: ComputeKeyAccess,
    #[ts(type = "number | null")]
    pub(crate) key_expires_at_ms: Option<i64>,
    /// The last round whose list succeeded; null before the first.
    #[ts(type = "number | null")]
    pub(crate) checked_at_ms: Option<i64>,
    pub(crate) capabilities: ComputeCapabilities,
    pub(crate) limits: Vec<ComputeLimit>,
    /// Wallet credit in USD from this round, independent of included hours and extra-start limits.
    pub(crate) wallet_balance_dollars: Option<f64>,
    /// Whether the provider would let a sandbox start now; null when it doesn't say.
    pub(crate) can_start: Option<bool>,
    pub(crate) start_block: Option<ComputeStartBlock>,
    /// Plan hours used per hour at the current rate: the billing multipliers of the running sandboxes added up.
    pub(crate) plan_hours_per_hour: Option<f64>,
    /// When the plan hours run out at the current rate.
    #[ts(type = "number | null")]
    pub(crate) run_out_at_ms: Option<i64>,
    /// When the billing period ends and the plan hours reset.
    #[ts(type = "number | null")]
    pub(crate) period_end_ms: Option<i64>,
    /// The list stopped at Arbor's page cap, so it may be missing sandboxes (the oldest, as providers list newest
    /// first).
    pub(crate) list_partial: bool,
    pub(crate) sandboxes: Vec<ComputeSandbox>,
    pub(crate) datacenters: Vec<proxmox::ProxmoxDatacenter>,
}

/// A limit on the account, with how much of it is used.
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeLimit {
    pub(crate) kind: ComputeLimitKind,
    pub(crate) used: f64,
    /// Null when there's no cap.
    pub(crate) max: Option<f64>,
    #[ts(type = "number | null")]
    pub(crate) resets_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeLimitKind {
    ActiveSandboxes,
    StartsPerMinute,
    StartsPerHour,
    StartsPerDay,
    PlanHours,
    /// Spend beyond the plan, in dollars.
    ExtraSpend,
}

/// Why the provider would refuse to start a sandbox now, from its own reason reduced to a kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeStartBlock {
    PlanHoursGone,
    WalletEmpty,
    StartRate,
    ActiveMax,
    Other,
}

/// One sandbox. Its id, name and size name cross; nothing else of the provider's text does. Times are unix ms.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeSandbox {
    /// Start of an observed quiet interval on a managed guest, when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub(crate) idle_since_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub(crate) parked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub(crate) node: Option<String>,
    pub(crate) id: String,
    pub(crate) name: String,
    /// The provider's name for its size or type.
    pub(crate) size: String,
    pub(crate) vcpus: u32,
    pub(crate) memory_gb: f64,
    /// Plan hours each hour running costs; null when the provider doesn't say.
    pub(crate) multiplier: Option<f64>,
    pub(crate) state: ComputeSandboxState,
    pub(crate) issue: Option<ComputeIssue>,
    /// When Arbor first saw the issue.
    #[ts(type = "number | null")]
    pub(crate) issue_since_ms: Option<i64>,
    #[ts(type = "number")]
    pub(crate) created_at_ms: i64,
    /// When its current run began: a resume starts a new run of the same sandbox. A sandbox still restoring counts as
    /// just started.
    #[ts(type = "number")]
    pub(crate) started_at_ms: i64,
    /// When it stops on its own.
    #[ts(type = "number | null")]
    pub(crate) stops_at_ms: Option<i64>,
    pub(crate) auto_stop_seconds: Option<u32>,
    /// No lease read is different from a lease with auto-stop disabled.
    pub(crate) ttl_unknown: bool,
    /// Plan hours this month.
    pub(crate) month_hours: Option<f64>,
    pub(crate) month_dollars: Option<f64>,
    /// Made by the key's own user rather than a teammate. A teammate's is never linked and never forgotten.
    pub(crate) mine: bool,
    pub(crate) load: ComputeLoad,
    /// The latest 30 readings, oldest first, for the row's sparkline.
    pub(crate) points: Vec<ComputePoint>,
    /// The Arbor machine that started it, by a link Arbor recorded or the provider's label; only a name on the Machines list.
    pub(crate) machine: Option<String>,
    pub(crate) session: Option<ComputeSession>,
    /// Where the machine and session came from; only a link can be unlinked. Null when nothing names either.
    pub(crate) linked_by: Option<ComputeLinkedBy>,
    pub(crate) link_problem: Option<ComputeLinkProblem>,
    pub(crate) forgotten: Option<ComputeForgotten>,
    /// It would look forgotten but for its busy CPU. An alert already sent for it isn't over while this holds, so one
    /// working in bursts doesn't alert again each time it goes quiet.
    pub(crate) forgotten_held: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeSandboxState {
    Starting,
    Running,
    Stopping,
    Stopped,
    Error,
}

/// What's wrong with a sandbox, from the provider's health reason or error reduced to a kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeIssue {
    DiskPressure,
    MemoryPressure,
    Crashed,
    SetupFailed,
    Other,
}

/// A sandbox's latest CPU and memory, or why there's none. Fractions are 0–1.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum ComputeLoad {
    Read {
        cpu: f64,
        memory: f64,
        #[ts(type = "number")]
        at_ms: i64,
        // How many processes the provider's exec started that are still running; null when it doesn't say.
        #[ts(type = "number | null")]
        commands: Option<u32>,
        // When the newest of them began; null when there's none or the provider doesn't say.
        #[ts(type = "number | null")]
        command_started_ms: Option<i64>,
    },
    NotReadYet,
    /// Monitoring is turned off for it at the provider.
    MonitoringOff,
    /// The provider won't give load to this key, so only another key shows it.
    KeyCantRead,
    /// No reading to give: the provider doesn't give one, the sandbox's agent has no current sample, or it isn't
    /// running.
    Unavailable,
}

/// The agent session that started a sandbox, by the id a link or label gave, matched exactly against the sessions
/// Arbor records.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeSession {
    pub(crate) id: String,
    /// Arbor has seen this session. When it hasn't, the rest are empty and it never makes a sandbox forgotten.
    pub(crate) known: bool,
    /// Live by Arbor's own definition of a live session.
    pub(crate) live: bool,
    #[ts(type = "number | null")]
    pub(crate) ended_at_ms: Option<i64>,
    pub(crate) harness: Option<crate::usage::machine_health::harnesses::Harness>,
}

/// One CPU and memory reading. Fractions are 0–1.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputePoint {
    #[ts(type = "number")]
    pub(crate) at_ms: i64,
    pub(crate) cpu: f64,
    pub(crate) memory: f64,
}

/// What named a sandbox's machine and session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeLinkedBy {
    /// `link_compute_sandbox`, which `unlink_compute_sandbox` undoes.
    Link,
    /// The provider's `arbor.machine` and `arbor.session` labels, which only change at the provider.
    Label,
}

/// Why an own sandbox shows no machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeLinkProblem {
    /// No link or label names a machine.
    NotLinked,
    /// The machine named isn't on the Machines list.
    UnknownMachine,
}

/// Why a running sandbox of one's own looks forgotten.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ComputeForgotten {
    /// Its session ended a while ago and it won't stop by itself soon.
    SessionEnded,
    /// It has no auto-stop and has run for hours.
    NoAutoStop,
    /// It has run much longer than its auto-stop: something keeps extending it.
    KeptAlive,
}

// What follows is the provider's side, which never crosses to the webview.

/// An answer from the provider's API as it came. Only the provider reads the body, and only into the fields it binds.
pub(crate) struct ComputeReply {
    pub(crate) status: u16,
    /// From a 429's Retry-After.
    pub(crate) retry_after_secs: Option<u64>,
    pub(crate) body: String,
}

/// The one way a provider reaches its API: a GET of an allowed path (with its query) on the provider's base,
/// with the key filled in by Arbor. An `Err` is a request that got no answer.
pub(crate) trait ComputeGet: Sync {
    fn get<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<ComputeReply, ComputeFailure>>;
    /// Optional non-secret scope derived from the saved credential (e.g. Proxmox pool name).
    fn scope(&self) -> Option<&str> {
        None
    }
}

/// TLS & proxy transport profile for a provider's API.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ComputeTlsMode {
    /// Public HTTPS endpoint with system CA roots and configured proxy.
    Strict,
    /// Self-hosted LAN/VPN HTTPS endpoint (e.g. Proxmox VE port 8006): accepts self-signed certs and bypasses HTTP proxies.
    SelfSignedLan,
}

/// Why a provider call failed, as a kind. Provider bodies and reasons never ride along.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ComputeFailure {
    /// 401: the key is refused or expired.
    Refused,
    /// 403: the key can't read this.
    Forbidden,
    /// Monitoring is off for this sandbox (Boat's 409 `monitoring_off`).
    MonitoringOff,
    /// The load sample isn't current: the sandbox stopped, or its agent is too old to report.
    NotLive,
    RateLimited { retry_after_secs: Option<u64> },
    /// No answer, or a server error.
    Unreachable,
    /// An answer Arbor can't read.
    Unexpected,
    /// The provider has no such call, or the path isn't on its allowlist.
    Unsupported,
}

/// A reply's body when it succeeded, or the kind of failure its status says. The body of a failure is never read
/// here, so a provider's words can't ride along.
pub(crate) fn reply_body(reply: ComputeReply) -> Result<String, ComputeFailure> {
    match reply.status {
        200..=299 => Ok(reply.body),
        401 => Err(ComputeFailure::Refused),
        403 => Err(ComputeFailure::Forbidden),
        429 => Err(ComputeFailure::RateLimited { retry_after_secs: reply.retry_after_secs }),
        408 | 500..=599 => Err(ComputeFailure::Unreachable),
        _ => Err(ComputeFailure::Unexpected),
    }
}

/// A sandbox as a provider lists it, before Arbor links it to a machine and session.
#[derive(Clone, Debug)]
pub(crate) struct ListedSandbox {
    pub(crate) idle_since_ms: Option<i64>,
    pub(crate) parked: Option<bool>,
    pub(crate) proxmox_guest: Option<ProxmoxGuestRef>,
    pub(crate) node: Option<String>,
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) size: String,
    pub(crate) vcpus: u32,
    pub(crate) memory_gb: f64,
    pub(crate) multiplier: Option<f64>,
    pub(crate) state: ComputeSandboxState,
    pub(crate) issue: Option<ComputeIssue>,
    /// When the provider says the issue began; Arbor uses when it first saw it otherwise.
    pub(crate) issue_since_ms: Option<i64>,
    pub(crate) created_at_ms: i64,
    /// When the current run began (a resume starts a new one); None while it's still restoring, which counts as just
    /// started.
    pub(crate) run_started_at_ms: Option<i64>,
    pub(crate) stops_at_ms: Option<i64>,
    pub(crate) auto_stop_seconds: Option<u32>,
    /// No lease read is different from a lease with auto-stop disabled.
    pub(crate) ttl_unknown: bool,
    pub(crate) month_hours: Option<f64>,
    pub(crate) month_dollars: Option<f64>,
    pub(crate) mine: bool,
    /// Monitoring is off for it at the provider, so there's no load to ask for.
    pub(crate) monitoring_off: bool,
    /// The `arbor.machine` and `arbor.session` labels, where the provider lets them be set. Resolved, never shown.
    pub(crate) label_machine: Option<String>,
    pub(crate) label_session: Option<String>,
    /// Optional load reading already returned in the provider's list call (e.g. Proxmox cluster resources).
    pub(crate) load_hint: Option<LoadSample>,
}

/// A provider's list of sandboxes.
#[derive(Clone, Debug, Default)]
pub(crate) struct ListedSandboxes {
    pub(crate) sandboxes: Vec<ListedSandbox>,
    /// It stopped at the page cap with more to come. Links are never pruned off a partial list.
    pub(crate) partial: bool,
}

/// The account's limits as a provider reads them.
#[derive(Clone, Debug)]
pub(crate) struct ListedLimits {
    pub(crate) wallet_balance_dollars: Option<f64>,
    pub(crate) limits: Vec<ComputeLimit>,
    pub(crate) can_start: Option<bool>,
    pub(crate) start_block: Option<ComputeStartBlock>,
    pub(crate) period_end_ms: Option<i64>,
}

/// One CPU and memory reading of a running sandbox, fractions 0–1, with what its process list says of the commands
/// started in it. None means the provider doesn't say.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LoadSample {
    pub(crate) cpu: f64,
    pub(crate) memory: f64,
    /// How many running processes the provider's exec started.
    pub(crate) commands: Option<u32>,
    /// When the newest of those began, unix ms.
    pub(crate) command_started_ms: Option<i64>,
}

/// What the key can do and when it expires, where the provider says.
#[derive(Clone, Copy, Debug)]
pub(crate) struct KeyInfo {
    pub(crate) access: ComputeKeyAccess,
    pub(crate) expires_at_ms: Option<i64>,
}

/// A provider of sandboxes. Read-only: there is no call that changes anything at the provider.
pub(crate) trait ComputeProvider: Sync {
    fn id(&self) -> ComputeProviderId;
    /// Its name as shown ("Boat").
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> ComputeCapabilities;
    /// The fixed API base every [`ComputeGet`] path is on.
    fn api_base(&self) -> &'static str;
    /// Per-credential API base (for self-hosted providers whose URL is part of the saved key).
    fn api_base_for_key(&self, _key: &ComputeKey) -> Option<String> {
        Some(self.api_base().to_string())
    }
    /// Full `Authorization` header value for this provider's key.
    fn authorization(&self, key: &ComputeKey) -> Option<String> {
        Some(format!("Bearer {}", key.expose()))
    }
    /// Optional non-secret scope parsed from the saved key (e.g. Proxmox pool name).
    fn key_scope(&self, _key: &ComputeKey) -> Option<String> {
        None
    }
    /// Provider-specific key syntax check before saving/connecting.
    fn check_key(&self, _key: &ComputeKey) -> Result<(), CommandError> {
        Ok(())
    }
    fn tls_mode_for_key(&self, _key: &ComputeKey) -> ComputeTlsMode {
        ComputeTlsMode::Strict
    }
    /// Whether Arbor may GET this path (with its query) on the base. Everything a provider asks for is checked here
    /// before any request leaves.
    fn allows(&self, path: &str) -> bool;
    /// Whether text has the shape of this provider's sandbox ids, so one can go into a path or a link.
    fn sandbox_id_ok(&self, sandbox_id: &str) -> bool;
    /// The provider's own page for a sandbox, opened by "Open in <provider>".
    fn dashboard_url(&self, sandbox_id: &str) -> String;
    /// Provider page for a sandbox when the URL depends on the saved endpoint or guest type (never includes secrets).
    fn dashboard_url_for_key(&self, sandbox_id: &str, _key: Option<&ComputeKey>, _sandbox: Option<&ListedSandbox>) -> String {
        self.dashboard_url(sandbox_id)
    }
    /// Every sandbox the key can see, all pages up to a cap, with cost where the provider gives it.
    fn list<'a>(&'a self, api: &'a dyn ComputeGet, cache: &'a mut ProviderCache) -> BoxFuture<'a, Result<ListedSandboxes, ComputeFailure>>;
    fn limits<'a>(&'a self, _api: &'a dyn ComputeGet, _listed: &'a [ListedSandbox]) -> BoxFuture<'a, Result<ListedLimits, ComputeFailure>> {
        Box::pin(async { Err(ComputeFailure::Unsupported) })
    }
    /// The latest CPU and memory of a running sandbox.
    fn load<'a>(&'a self, _api: &'a dyn ComputeGet, _sandbox: &'a ListedSandbox) -> BoxFuture<'a, Result<LoadSample, ComputeFailure>> {
        Box::pin(async { Err(ComputeFailure::Unsupported) })
    }
    fn key_check<'a>(&'a self, _api: &'a dyn ComputeGet) -> BoxFuture<'a, Result<KeyInfo, ComputeFailure>> {
        Box::pin(async { Err(ComputeFailure::Unsupported) })
    }
}

/// Every provider Arbor knows, one module each.
pub(crate) const PROVIDERS: &[&dyn ComputeProvider] = &[&boat::Boat, &proxmox::Proxmox];

fn provider_by_id(id: ComputeProviderId) -> Option<&'static dyn ComputeProvider> {
    PROVIDERS.iter().copied().find(|provider| provider.id() == id)
}

// Requests.

/// Sends a GET with the provider's Authorization header. The only transport there is: nothing here can send another
/// method. Tests put canned answers behind it, so they never reach the network.
pub(crate) trait ComputeHttp: Sync {
    fn get<'a>(
        &'a self,
        url: &'a reqwest::Url,
        authorization: &'a str,
        tls_mode: ComputeTlsMode,
    ) -> BoxFuture<'a, Result<ComputeReply, ComputeFailure>>;
}

/// The most of a body Arbor reads; a list of every sandbox is far smaller.
const MAX_BODY_BYTES: usize = 16 << 20;

struct ReqwestHttp {
    strict: reqwest::Client,
    self_signed_lan: reqwest::Client,
}

impl ReqwestHttp {
    /// Redirects aren't followed, so the key never goes anywhere but the provider's own base. Public providers go
    /// through the core's proxy setting; self-hosted LAN providers bypass the proxy and allow self-signed TLS certs.
    fn new(proxy_url: &str) -> Result<ReqwestHttp, String> {
        let strict_builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .user_agent("Arbor");
        let strict = crate::core_runtime::build_http_client_with_proxy(
            strict_builder,
            proxy_url,
            "Couldn't set up Compute's requests",
        )?;
        let self_signed_lan = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .user_agent("Arbor")
            .build()
            .map_err(|error| format!("Couldn't set up local Compute requests: {error}"))?;
        Ok(ReqwestHttp { strict, self_signed_lan })
    }
}

impl ComputeHttp for ReqwestHttp {
    fn get<'a>(
        &'a self,
        url: &'a reqwest::Url,
        authorization: &'a str,
        tls_mode: ComputeTlsMode,
    ) -> BoxFuture<'a, Result<ComputeReply, ComputeFailure>> {
        Box::pin(async move {
            let client = match tls_mode {
                ComputeTlsMode::Strict => &self.strict,
                ComputeTlsMode::SelfSignedLan => &self.self_signed_lan,
            };
            // reqwest's errors name the URL and the cause; neither is kept, only that there was no answer.
            let mut response = client
                .get(url.clone())
                .header(reqwest::header::AUTHORIZATION, authorization)
                .header(reqwest::header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|_| ComputeFailure::Unreachable)?;
            let status = response.status().as_u16();
            let retry_after_secs = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            if !(200..=299).contains(&status) && url.path().starts_with("/api2/json/") {
                return Ok(ComputeReply { status, retry_after_secs, body: String::new() });
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| ComputeFailure::Unreachable)? {
                if body.len() + chunk.len() > MAX_BODY_BYTES {
                    return Err(ComputeFailure::Unexpected);
                }
                body.extend_from_slice(&chunk);
            }
            let body = String::from_utf8(body).map_err(|_| ComputeFailure::Unexpected)?;
            Ok(ComputeReply { status, retry_after_secs, body })
        })
    }
}

/// The full address for a path a provider asks for, when it's on the allowlist and stays on the provider's base:
/// same scheme, host, port and path prefix, nothing a path could steer elsewhere.
fn request_url(provider: &dyn ComputeProvider, key: &ComputeKey, path: &str) -> Option<reqwest::Url> {
    if !path.starts_with('/') || path.starts_with("//") || !provider.allows(path) {
        return None;
    }
    let api_base = provider.api_base_for_key(key)?;
    let base = reqwest::Url::parse(&api_base).ok()?;
    let url = reqwest::Url::parse(&format!("{}{path}", api_base.trim_end_matches('/'))).ok()?;
    let stays = url.scheme() == "https"
        && url.host_str() == base.host_str()
        && url.port() == base.port()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().starts_with(&format!("{}/", base.path().trim_end_matches('/')));
    stays.then_some(url)
}

/// What a provider is handed: its key and the transport, behind the allowlist.
struct ProviderApi<'a> {
    provider: &'a dyn ComputeProvider,
    key: &'a ComputeKey,
    http: &'a dyn ComputeHttp,
    scope: Option<String>,
}

impl<'a> ProviderApi<'a> {
    fn new(provider: &'a dyn ComputeProvider, key: &'a ComputeKey, http: &'a dyn ComputeHttp) -> Self {
        let scope = provider.key_scope(key);
        Self { provider, key, http, scope }
    }
}

impl ComputeGet for ProviderApi<'_> {
    fn get<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<ComputeReply, ComputeFailure>> {
        Box::pin(async move {
            let url = request_url(self.provider, self.key, path).ok_or(ComputeFailure::Unsupported)?;
            let auth = self.provider.authorization(self.key).ok_or(ComputeFailure::Refused)?;
            self.http.get(&url, &auth, self.provider.tls_mode_for_key(self.key)).await
        })
    }

    fn scope(&self) -> Option<&str> {
        self.scope.as_deref()
    }
}

// The round.

/// How often a connected provider is read.
const ROUND_EVERY: Duration = Duration::from_secs(60);
/// "Check now" right after a round returns that round.
const REFRESH_AT_MOST_EVERY: Duration = Duration::from_secs(10);
/// Repeated failures wait longer each time, up to this.
const MAX_BACKOFF_MS: i64 = 10 * 60_000;
/// A Retry-After longer than this is taken as this.
const MAX_RETRY_AFTER_MS: i64 = 60 * 60_000;
/// A round that starts this much early still counts as due, so a wait that lands a moment before isn't skipped.
const DUE_SLACK_MS: i64 = 5_000;
/// Running sandboxes whose load is read in one round, least recently read first, and how many at once.
const LOADS_PER_ROUND: usize = 24;
const LOADS_AT_ONCE: usize = 8;
/// About two hours of readings at one a minute.
const RING_POINTS: usize = 120;
/// What the row's sparkline gets.
const SPARK_POINTS: usize = 30;
/// A link to a sandbox the list doesn't have yet is kept this long: lists lag a little behind a create.
const CLAIM_GRACE_MS: i64 = 10 * 60_000;
const MAX_MACHINE_NAME: usize = 100;
const MAX_SESSION_ID: usize = 128;
const MAX_KEY_LEN: usize = 1024;

// When a running sandbox of one's own looks forgotten. Teammates' sandboxes never do.
/// Its linked session ended this long ago.
const FORGOTTEN_SESSION_ENDED_MS: i64 = 30 * 60_000;
/// It has no auto-stop and has run this long.
const FORGOTTEN_NO_AUTO_STOP_MS: i64 = 3 * 60 * 60_000;
/// It has run this many times its auto-stop: something keeps extending it.
const FORGOTTEN_KEPT_ALIVE_TIMES: i64 = 2;
/// An ended session doesn't make it forgotten when its auto-stop is due within this: it's about to stop by itself.
const FORGOTTEN_STOPS_SOON_MS: i64 = 30 * 60_000;
// A sandbox that's plainly working is never forgotten, whatever its session did: an agent waiting on a person's
// review counts as ended while its dev server or test run is still working. Busy is judged from recent readings only,
// and with too few of them (monitoring off, a key that can't read load, just started) the rules above stand.
/// Readings older than this say nothing about now.
const BUSY_WINDOW_MS: i64 = 20 * 60_000;
/// At most this many of the newest readings in that window are averaged.
const BUSY_READINGS: usize = 15;
/// Fewer readings than this can't tell busy from a passing spike.
const BUSY_MIN_READINGS: usize = 3;
/// Their mean CPU, as a fraction of the sandbox's vCPUs, at or above which it's busy.
const BUSY_CPU: f64 = 0.05;
// The snapshot judges busy from the row's sparkline points, so they must hold every reading it could average.
const _: () = assert!(SPARK_POINTS >= BUSY_READINGS);

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// What a link names for one of the user's own sandboxes, before it's checked against Arbor's machines and sessions.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Wanted {
    id: String,
    machine: Option<String>,
    session: Option<String>,
    by: ComputeLinkedBy,
}

/// A sandbox's machine and session as resolved.
#[derive(Clone, Debug, Default, PartialEq)]
struct Link {
    machine: Option<String>,
    session: Option<ComputeSession>,
    by: Option<ComputeLinkedBy>,
    problem: Option<ComputeLinkProblem>,
}

/// Private per-connection enrichment. A round reads a copy outside the state lock and lands it
/// with its list, only if the connection is still current.
#[derive(Default, Clone)]
pub(crate) struct ProviderCache {
    proxmox: Option<Box<proxmox::Observer>>,
}

impl ProviderCache {
    fn incomplete(&self) -> bool {
        self.proxmox.as_ref().is_some_and(|p| {
            p.cluster_id.is_none()
                || p.conflict
                || p.inventory
                    .as_ref()
                    .is_some_and(|dc| dc.restricted || dc.guests.iter().any(|g| g.role == proxmox::ProxmoxRole::Unclassified))
        })
    }

    fn monitoring(&self) -> Option<&ProxmoxMonitoring> {
        self.proxmox.as_ref().map(|p| &p.policy)
    }

    fn rejects_link(&self, sandbox_id: &str) -> bool {
        let vmid = proxmox::locator(sandbox_id).map(|p| p.1);
        self.proxmox.as_ref().and_then(|p| p.inventory.as_ref()).is_some_and(|dc| {
            // A claim can arrive just after a standby becomes a sandbox but before our next
            // list. Keep that pending link; wanted_links still sees only actual sandboxes.
            dc.guests.iter().any(|g| Some(g.target.vmid) == vmid && g.role != proxmox::ProxmoxRole::WarmStandby)
        })
    }
}

/// One connected provider: its key and what the rounds have read.
struct Live {
    dc: Option<files::Datacenter>,
    attempted_at_ms: Option<i64>,
    cache: ProviderCache,
    key: ComputeKey,
    status: ComputeProviderStatus,
    key_access: ComputeKeyAccess,
    key_expires_at_ms: Option<i64>,
    checked_at_ms: Option<i64>,
    /// The last good list and limits; they stay while the provider can't be read.
    sandboxes: Vec<ListedSandbox>,
    list_partial: bool,
    limits: Option<ListedLimits>,
    loads: HashMap<String, ComputeLoad>,
    /// When each sandbox's load was last asked for, to read the longest-waiting first.
    load_read_at: HashMap<String, i64>,
    rings: HashMap<String, VecDeque<ComputePoint>>,
    issue_since: HashMap<String, (ComputeIssue, i64)>,
    links: HashMap<String, Link>,
    failures: u32,
    /// No automatic round before this, after failures.
    next_try_at_ms: i64,
    /// No round at all before this: the provider said so in a Retry-After.
    rate_limited_until_ms: i64,
}

impl Live {
    fn new(key: ComputeKey) -> Live {
        Live {
            dc: None,
            attempted_at_ms: None,
            cache: ProviderCache::default(),
            key,
            status: ComputeProviderStatus::Ok,
            key_access: ComputeKeyAccess::Unknown,
            key_expires_at_ms: None,
            checked_at_ms: None,
            sandboxes: Vec::new(),
            list_partial: false,
            limits: None,
            loads: HashMap::new(),
            load_read_at: HashMap::new(),
            rings: HashMap::new(),
            issue_since: HashMap::new(),
            links: HashMap::new(),
            failures: 0,
            next_try_at_ms: 0,
            rate_limited_until_ms: 0,
        }
    }

    fn due(&self, now_ms: i64, manual: bool) -> bool {
        // Timer slack applies to Arbor's own backoff, never to a provider's Retry-After.
        !self.cache.proxmox.as_ref().is_some_and(|o| o.conflict)
            && now_ms >= self.rate_limited_until_ms
            && (manual || now_ms + DUE_SLACK_MS >= self.next_try_at_ms)
    }
}

/// Everything one round read from a provider.
#[derive(Debug)]
struct ProviderRead {
    list: Result<ListedSandboxes, ComputeFailure>,
    limits: Option<Result<ListedLimits, ComputeFailure>>,
    key: Option<Result<KeyInfo, ComputeFailure>>,
    loads: Vec<(String, Result<LoadSample, ComputeFailure>)>,
}

/// The running sandboxes whose load this round fetches over the API: those without an inline `load_hint`, read
/// longest ago (or never) first, at most [`LOADS_PER_ROUND`].
fn pick_for_load<'a>(sandboxes: &'a [ListedSandbox], read_at: &HashMap<String, i64>) -> Vec<&'a ListedSandbox> {
    let mut running: Vec<&ListedSandbox> = sandboxes
        .iter()
        .filter(|sandbox| sandbox.state == ComputeSandboxState::Running && !sandbox.monitoring_off && sandbox.load_hint.is_none())
        .collect();
    running.sort_by(|a, b| {
        let at = |sandbox: &ListedSandbox| read_at.get(&sandbox.id).copied().unwrap_or(i64::MIN);
        at(a).cmp(&at(b)).then_with(|| a.id.cmp(&b.id))
    });
    running.truncate(LOADS_PER_ROUND);
    running
}

/// Reads the list, then (when it worked) the limits, the key and the chosen sandboxes' load, at most
/// [`LOADS_AT_ONCE`] at a time. Inline `load_hint` readings from the list are taken straight away without counting
/// against [`LOADS_PER_ROUND`]. Once a load read is rate limited, the ones not yet sent aren't: they stay unread, so
/// they're first in line next round.
async fn read_provider(provider: &dyn ComputeProvider, api: &dyn ComputeGet, read_at: &HashMap<String, i64>, cache: &mut ProviderCache) -> ProviderRead {
    let listed = match provider.list(api, cache).await {
        Ok(listed) => listed,
        Err(failure) => return ProviderRead { list: Err(failure), limits: None, key: None, loads: Vec::new() },
    };
    let limits = Some(provider.limits(api, &listed.sandboxes).await);
    let key = Some(provider.key_check(api).await);
    let loads = if provider.capabilities().load {
        let mut results: Vec<(String, Result<LoadSample, ComputeFailure>)> = listed
            .sandboxes
            .iter()
            .filter(|sandbox| sandbox.state == ComputeSandboxState::Running && !sandbox.monitoring_off)
            .filter_map(|sandbox| sandbox.load_hint.map(|sample| (sandbox.id.clone(), Ok(sample))))
            .collect();
        let slow_down = AtomicBool::new(false);
        let slow_down = &slow_down;
        // Boxed before they reach the stream: a closure there trips the compiler's proof that a round is Send.
        let reads: Vec<BoxFuture<'_, Option<(String, Result<LoadSample, ComputeFailure>)>>> = pick_for_load(&listed.sandboxes, read_at)
            .into_iter()
            .map(|sandbox| -> BoxFuture<'_, _> {
                Box::pin(async move {
                    if slow_down.load(Ordering::Relaxed) {
                        return None;
                    }
                    let result = provider.load(api, sandbox).await;
                    if matches!(result, Err(ComputeFailure::RateLimited { .. })) {
                        slow_down.store(true, Ordering::Relaxed);
                    }
                    Some((sandbox.id.clone(), result))
                })
            })
            .collect();
        let fetched: Vec<_> =
            futures_util::stream::iter(reads).buffer_unordered(LOADS_AT_ONCE).filter_map(std::future::ready).collect().await;
        results.extend(fetched);
        results
    } else {
        Vec::new()
    };
    ProviderRead { list: Ok(listed), limits, key, loads }
}

/// How long to wait after the `failures`th failure in a row: a round's usual minute, doubling, up to ten minutes.
fn backoff_ms(failures: u32) -> i64 {
    let minute = ROUND_EVERY.as_millis() as i64;
    minute.saturating_mul(1_i64 << failures.saturating_sub(1).min(10)).min(MAX_BACKOFF_MS)
}

fn retry_after_ms(retry_after_secs: Option<u64>) -> i64 {
    retry_after_secs.map_or(ROUND_EVERY.as_millis() as i64, |secs| i64::try_from(secs).unwrap_or(i64::MAX).saturating_mul(1000)).min(MAX_RETRY_AFTER_MS)
}

fn push_point(ring: &mut VecDeque<ComputePoint>, point: ComputePoint) {
    ring.push_back(point);
    while ring.len() > RING_POINTS {
        ring.pop_front();
    }
}

/// Folds a round's read into what's kept. A failed list keeps the last good figures under the new status.
fn apply_read(live: &mut Live, read: ProviderRead, now_ms: i64) {
    live.attempted_at_ms = Some(now_ms);
    // A previous balance can change while sandboxes run. Only show it after a fresh limits read.
    if let Some(limits) = &mut live.limits {
        limits.wallet_balance_dollars = None;
    }
    let sandboxes = match read.list {
        Err(failure) => {
            live.failures = live.failures.saturating_add(1);
            live.next_try_at_ms = now_ms + backoff_ms(live.failures);
            live.status = match failure {
                ComputeFailure::Refused | ComputeFailure::Forbidden => ComputeProviderStatus::Refused,
                ComputeFailure::RateLimited { retry_after_secs } => {
                    live.rate_limited_until_ms = now_ms + retry_after_ms(retry_after_secs);
                    ComputeProviderStatus::RateLimited
                }
                _ => ComputeProviderStatus::Unreachable,
            };
            return;
        }
        Ok(listed) => listed,
    };
    let ListedSandboxes { sandboxes, partial } = sandboxes;
    live.failures = 0;
    live.next_try_at_ms = 0;
    live.checked_at_ms = Some(now_ms);
    let mut status = ComputeProviderStatus::Ok;
    match read.limits {
        Some(Ok(limits)) => live.limits = Some(limits),
        Some(Err(ComputeFailure::Refused | ComputeFailure::Forbidden)) => {
            live.limits = None;
            status = ComputeProviderStatus::LimitsNeedScope;
        }
        Some(Err(ComputeFailure::RateLimited { retry_after_secs })) => {
            live.rate_limited_until_ms = now_ms + retry_after_ms(retry_after_secs);
            status = ComputeProviderStatus::RateLimited;
        }
        Some(Err(ComputeFailure::Unsupported)) | None => live.limits = None,
        // A passing failure keeps the last limits.
        Some(Err(_)) => {}
    }
    match read.key {
        Some(Ok(info)) => {
            live.key_access = info.access;
            live.key_expires_at_ms = info.expires_at_ms;
        }
        Some(Err(ComputeFailure::Unsupported)) => {
            live.key_access = ComputeKeyAccess::Unknown;
            live.key_expires_at_ms = None;
        }
        _ => {}
    }
    if live.dc.is_some() {
        let previous: HashMap<_, _> = live.sandboxes.iter().map(|s| (&s.id, s)).collect();
        for sandbox in &sandboxes {
            let id = &sandbox.id;
            if previous.get(id).is_none_or(|old| {
                old.proxmox_guest != sandbox.proxmox_guest
                    || old.ttl_unknown != sandbox.ttl_unknown
                    || (!sandbox.ttl_unknown && old.created_at_ms != sandbox.created_at_ms)
            }) {
                live.links.remove(id);
                live.rings.remove(id);
                live.loads.remove(id);
                live.load_read_at.remove(id);
            }
        }
    }
    for (id, result) in read.loads {
        live.load_read_at.insert(id.clone(), now_ms);
        match result {
            Err(ComputeFailure::RateLimited { retry_after_secs }) => {
                live.rate_limited_until_ms = live.rate_limited_until_ms.max(now_ms + retry_after_ms(retry_after_secs));
                if status == ComputeProviderStatus::Ok {
                    status = ComputeProviderStatus::RateLimited;
                }
            }
            // A running sandbox whose agent can't give a current sample: say there's none rather than "not read yet"
            // forever. The stale sample itself is never kept.
            Err(ComputeFailure::NotLive) => {
                if sandboxes.iter().any(|sandbox| sandbox.id == id && sandbox.state == ComputeSandboxState::Running) {
                    live.loads.insert(id, ComputeLoad::Unavailable);
                }
            }
            Ok(sample) => {
                let (cpu, memory) = (sample.cpu.clamp(0.0, 1.0), sample.memory.clamp(0.0, 1.0));
                let reading = ComputeLoad::Read {
                    cpu,
                    memory,
                    at_ms: now_ms,
                    commands: sample.commands,
                    command_started_ms: sample.command_started_ms,
                };
                live.loads.insert(id.clone(), reading);
                push_point(live.rings.entry(id).or_default(), ComputePoint { at_ms: now_ms, cpu, memory });
            }
            Err(ComputeFailure::MonitoringOff) => {
                live.loads.insert(id, ComputeLoad::MonitoringOff);
            }
            // Told apart from a sandbox with no sample to give, so the window can say the key is what to change.
            Err(ComputeFailure::Forbidden) => {
                live.loads.insert(id, ComputeLoad::KeyCantRead);
            }
            Err(ComputeFailure::Refused | ComputeFailure::Unsupported) => {
                live.loads.insert(id, ComputeLoad::Unavailable);
            }
            // A passing failure keeps the last reading.
            Err(_) => {}
        }
    }
    for sandbox in &sandboxes {
        match sandbox.issue {
            Some(issue) => {
                let since = sandbox.issue_since_ms.unwrap_or_else(|| match live.issue_since.get(&sandbox.id) {
                    Some((seen, since)) if *seen == issue => *since,
                    _ => now_ms,
                });
                live.issue_since.insert(sandbox.id.clone(), (issue, since));
            }
            None => {
                live.issue_since.remove(&sandbox.id);
            }
        }
    }
    // A sandbox that left the list takes everything kept about it along.
    let ids: HashSet<&str> = sandboxes.iter().map(|sandbox| sandbox.id.as_str()).collect();
    live.loads.retain(|id, _| ids.contains(id.as_str()));
    live.load_read_at.retain(|id, _| ids.contains(id.as_str()));
    live.rings.retain(|id, _| ids.contains(id.as_str()));
    live.issue_since.retain(|id, _| ids.contains(id.as_str()));
    live.links.retain(|id, _| ids.contains(id.as_str()));
    live.sandboxes = sandboxes;
    live.list_partial = partial;
    // An optional enrichment can ask us to back off without losing a good resource list.
    if let Some(ComputeFailure::RateLimited { retry_after_secs }) = live.cache.proxmox.as_ref().and_then(|p| p.limited) {
        live.rate_limited_until_ms = live.rate_limited_until_ms.max(now_ms + retry_after_ms(retry_after_secs));
        status = ComputeProviderStatus::RateLimited;
    }
    live.status = status;
}

/// The ids a round's list can prune links against: only a whole list can say a sandbox is gone, so none from a failed
/// or partial one.
fn prunable_ids(read: &ProviderRead) -> Option<Vec<String>> {
    read.list
        .as_ref()
        .ok()
        .filter(|listed| !listed.partial)
        .map(|listed| listed.sandboxes.iter().map(|sandbox| sandbox.id.clone()).collect())
}

/// Drops links to sandboxes a full list no longer has, once they're old enough that the list isn't just lagging.
/// Says whether any went.
fn prune_claims(claims: &mut Vec<ComputeClaim>, provider: ComputeProviderId, listed: &HashSet<&str>, now_ms: i64) -> bool {
    let before = claims.len();
    claims.retain(|claim| claim.provider != provider || listed.contains(claim.sandbox_id.as_str()) || now_ms - claim.linked_at_ms < CLAIM_GRACE_MS);
    claims.len() != before
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_SESSION_ID && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn valid_machine_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= MAX_MACHINE_NAME && !name.chars().any(char::is_control)
}

/// What each of the user's own sandboxes is linked to: a link Arbor recorded wins over the provider's labels.
/// Teammates' sandboxes are never linked.
fn wanted_links(provider: ComputeProviderId, sandboxes: &[ListedSandbox], claims: &[ComputeClaim]) -> Vec<Wanted> {
    sandboxes
        .iter()
        .filter(|sandbox| sandbox.mine)
        .map(|sandbox| match claims.iter().find(|claim| claim.provider == provider && claim.matches(sandbox)) {
            Some(claim) => Wanted {
                id: sandbox.id.clone(),
                machine: Some(claim.machine.clone()),
                session: claim.session.clone(),
                by: ComputeLinkedBy::Link,
            },
            None => Wanted {
                id: sandbox.id.clone(),
                machine: sandbox.label_machine.as_deref().map(str::trim).filter(|name| valid_machine_name(name)).map(String::from),
                session: sandbox.label_session.as_deref().map(str::trim).filter(|id| valid_session_id(id)).map(String::from),
                by: ComputeLinkedBy::Label,
            },
        })
        .collect()
}

fn session_of(id: &str, seen: Option<&SeenSession>, now_ms: i64) -> ComputeSession {
    match seen {
        Some(seen) => {
            let live = seen.live_at(now_ms);
            ComputeSession {
                id: id.to_string(),
                known: true,
                live,
                ended_at_ms: if live { None } else { seen.last_request_ms },
                harness: seen.harness,
            }
        }
        None => ComputeSession { id: id.to_string(), known: false, live: false, ended_at_ms: None, harness: None },
    }
}

/// Each wanted link checked: the machine only when it's exactly a name on the Machines list, the session by exact id.
fn resolve_links(wanted: &[Wanted], lookup: &ComputeLookup, now_ms: i64) -> HashMap<String, Link> {
    wanted
        .iter()
        .map(|wanted| {
            let (machine, problem) = match &wanted.machine {
                None => (None, Some(ComputeLinkProblem::NotLinked)),
                Some(machine) if lookup.machines.contains(machine) => (Some(machine.clone()), None),
                Some(_) => (None, Some(ComputeLinkProblem::UnknownMachine)),
            };
            let session = wanted.session.as_deref().map(|id| session_of(id, lookup.sessions.get(id), now_ms));
            let by = (wanted.machine.is_some() || wanted.session.is_some()).then_some(wanted.by);
            (wanted.id.clone(), Link { machine, session, by, problem })
        })
        .collect()
}

/// Whether recent readings, oldest first, show a sandbox working: the newest [`BUSY_READINGS`] from the last
/// [`BUSY_WINDOW_MS`], at least [`BUSY_MIN_READINGS`] of them, averaging [`BUSY_CPU`] or more.
fn busy(readings: &[ComputePoint], now_ms: i64) -> bool {
    let (count, total) = readings
        .iter()
        .rev()
        .filter(|point| now_ms - point.at_ms <= BUSY_WINDOW_MS)
        .take(BUSY_READINGS)
        .fold((0_usize, 0.0_f64), |(count, total), point| (count + 1, total + point.cpu));
    count >= BUSY_MIN_READINGS && total / count as f64 >= BUSY_CPU
}

/// Why a sandbox looks forgotten, from its session and its recent readings (oldest first).
fn forgotten(sandbox: &ListedSandbox, session: Option<&ComputeSession>, readings: &[ComputePoint], now_ms: i64) -> Option<ComputeForgotten> {
    if !sandbox.mine || sandbox.ttl_unknown || sandbox.state != ComputeSandboxState::Running || busy(readings, now_ms) {
        return None;
    }
    // A session Arbor hasn't seen has no end it could know, so it never counts here. One that's about to stop by
    // itself isn't forgotten for its session either.
    let stops_soon = sandbox.stops_at_ms.is_some_and(|at| at - now_ms <= FORGOTTEN_STOPS_SOON_MS);
    if !stops_soon
        && session.is_some_and(|session| {
            session.known && !session.live && session.ended_at_ms.is_some_and(|ended| now_ms - ended > FORGOTTEN_SESSION_ENDED_MS)
        })
    {
        return Some(ComputeForgotten::SessionEnded);
    }
    // The current run's age, not the sandbox's: a resume starts the clock again, and one still restoring has only
    // just started.
    let Some(started) = sandbox.run_started_at_ms.filter(|started| *started > 0) else {
        return None;
    };
    let age = now_ms - started;
    match sandbox.auto_stop_seconds {
        None if age > FORGOTTEN_NO_AUTO_STOP_MS => Some(ComputeForgotten::NoAutoStop),
        Some(seconds) if age > FORGOTTEN_KEPT_ALIVE_TIMES * i64::from(seconds) * 1000 => Some(ComputeForgotten::KeptAlive),
        _ => None,
    }
}

/// Whether busy readings are all that keeps a sandbox from looking forgotten: with none, [`forgotten`] names a reason.
fn forgotten_held(sandbox: &ListedSandbox, session: Option<&ComputeSession>, readings: &[ComputePoint], now_ms: i64) -> bool {
    busy(readings, now_ms) && forgotten(sandbox, session, &[], now_ms).is_some()
}

/// Plan hours used per hour now (the running sandboxes' multipliers added up) and when the plan's hours run out at
/// that rate.
fn burn(capabilities: ComputeCapabilities, sandboxes: &[ListedSandbox], limits: Option<&ListedLimits>, now_ms: i64) -> (Option<f64>, Option<i64>) {
    if !capabilities.cost {
        return (None, None);
    }
    let rate: f64 = sandboxes
        .iter()
        .filter(|sandbox| sandbox.state == ComputeSandboxState::Running)
        .filter_map(|sandbox| sandbox.multiplier)
        .sum();
    let left = limits
        .and_then(|limits| limits.limits.iter().find(|limit| limit.kind == ComputeLimitKind::PlanHours))
        .and_then(|limit| limit.max.map(|max| (max - limit.used).max(0.0)));
    let run_out = match left {
        Some(left) if left > 0.0 && rate > 0.0 => Some(now_ms + (left / rate * 3_600_000.0).round() as i64),
        _ => None,
    };
    (Some(rate), run_out)
}

fn load_shown(capabilities: ComputeCapabilities, live: &Live, sandbox: &ListedSandbox) -> ComputeLoad {
    if !capabilities.load {
        return ComputeLoad::Unavailable;
    }
    if sandbox.monitoring_off {
        return ComputeLoad::MonitoringOff;
    }
    let kept = live.loads.get(&sandbox.id).copied();
    match sandbox.state {
        ComputeSandboxState::Running => kept.unwrap_or(ComputeLoad::NotReadYet),
        ComputeSandboxState::Starting => ComputeLoad::NotReadYet,
        _ => match kept {
            Some(ComputeLoad::MonitoringOff) => ComputeLoad::MonitoringOff,
            _ => ComputeLoad::Unavailable,
        },
    }
}

fn provider_snapshot(provider: &dyn ComputeProvider, live: &Live, now_ms: i64) -> ComputeProviderSnapshot {
    let capabilities = provider.capabilities();
    let (plan_hours_per_hour, run_out_at_ms) = burn(capabilities, &live.sandboxes, live.limits.as_ref(), now_ms);
    let sandboxes = live
        .sandboxes
        .iter()
        .map(|sandbox| {
            let link = if sandbox.mine {
                live.links.get(&sandbox.id).cloned().unwrap_or(Link { problem: Some(ComputeLinkProblem::NotLinked), ..Link::default() })
            } else {
                Link::default()
            };
            let points: Vec<ComputePoint> = live
                .rings
                .get(&sandbox.id)
                .map(|ring| ring.iter().skip(ring.len().saturating_sub(SPARK_POINTS)).copied().collect())
                .unwrap_or_default();
            let looks_forgotten = forgotten(sandbox, link.session.as_ref(), &points, now_ms);
            let held = forgotten_held(sandbox, link.session.as_ref(), &points, now_ms);
            ComputeSandbox {
                idle_since_ms: sandbox.idle_since_ms,
                parked: sandbox.parked,
                node: sandbox.node.clone(),
                id: sandbox.id.clone(),
                name: sandbox.name.clone(),
                size: sandbox.size.clone(),
                vcpus: sandbox.vcpus,
                memory_gb: sandbox.memory_gb,
                multiplier: sandbox.multiplier,
                state: sandbox.state,
                issue: sandbox.issue,
                issue_since_ms: sandbox.issue.and_then(|_| live.issue_since.get(&sandbox.id).map(|(_, since)| *since)),
                created_at_ms: sandbox.created_at_ms,
                started_at_ms: sandbox.run_started_at_ms.unwrap_or(now_ms),
                stops_at_ms: sandbox.stops_at_ms,
                auto_stop_seconds: sandbox.auto_stop_seconds,
                ttl_unknown: sandbox.ttl_unknown,
                month_hours: sandbox.month_hours,
                month_dollars: sandbox.month_dollars,
                mine: sandbox.mine,
                load: load_shown(capabilities, live, sandbox),
                points,
                forgotten: looks_forgotten,
                forgotten_held: held,
                machine: link.machine,
                session: link.session,
                linked_by: link.by,
                link_problem: link.problem,
            }
        })
        .collect();
    ComputeProviderSnapshot {
        id: provider.id(),
        status: live.status,
        key_access: live.key_access,
        key_expires_at_ms: live.key_expires_at_ms,
        checked_at_ms: live.checked_at_ms,
        capabilities,
        limits: live.limits.as_ref().map(|limits| limits.limits.clone()).unwrap_or_default(),
        wallet_balance_dollars: live.limits.as_ref().and_then(|limits| limits.wallet_balance_dollars),
        can_start: live.limits.as_ref().and_then(|limits| limits.can_start),
        start_block: live.limits.as_ref().and_then(|limits| limits.start_block),
        plan_hours_per_hour,
        run_out_at_ms,
        period_end_ms: live.limits.as_ref().and_then(|limits| limits.period_end_ms),
        list_partial: live.list_partial,
        datacenters: live.summary().into_iter().collect(),
        sandboxes,
    }
}

// State, the loop and its rounds.

#[derive(Default)]
struct Inner {
    /// Connected providers only.
    providers: BTreeMap<Connection, Live>,
    last_round: Option<Instant>,
    token: Option<CancellationToken>,
    /// Link refreshes run from rounds and from link and unlink at the same time. Each takes a ticket before it reads
    /// the links file, and only lands when no later ticket has, so links read from an older file never overwrite newer.
    links_ticket: u64,
    links_landed: u64,
}

impl Inner {
    fn take_links_ticket(&mut self) -> u64 {
        self.links_ticket += 1;
        self.links_ticket
    }

    /// Keeps links resolved under `ticket` unless a later ticket's already landed. Says whether they were kept.
    fn land_links(&mut self, ticket: u64, links: BTreeMap<Connection, HashMap<String, Link>>) -> bool {
        if ticket <= self.links_landed {
            return false;
        }
        self.links_landed = ticket;
        for (id, links) in links {
            if let Some(live) = self.providers.get_mut(&id) {
                live.links = links;
            }
        }
        true
    }
}

/// Why a round was asked for. A round waits for the one before it, so whether it's still wanted is decided once it
/// has the lock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RoundKind {
    /// The minute's timer.
    Timer,
    /// "Check now", from the window or `arbor`.
    Manual,
    /// A new connection or monitoring scope needs its first read.
    Connect,
}

impl RoundKind {
    /// Whether this round still runs, given how long ago the last one started.
    fn wanted(self, since_last: Option<Duration>) -> bool {
        let Some(since) = since_last else { return true };
        match self {
            RoundKind::Connect => true,
            RoundKind::Manual => since >= REFRESH_AT_MOST_EVERY,
            RoundKind::Timer => since.as_millis() as i64 + DUE_SLACK_MS >= ROUND_EVERY.as_millis() as i64,
        }
    }
}

/// Compute's live state: nothing about sandboxes is written anywhere but here.
#[derive(Default)]
pub(crate) struct ComputeState {
    inner: Mutex<Inner>,
    /// Wakes the loop after a connect or disconnect.
    wake: Notify,
    /// One round at a time, whoever starts it.
    rounds: tokio::sync::Mutex<()>,
}

impl ComputeState {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn snapshot(&self, now_ms: i64) -> ComputeSnapshot {
        self.lock().snapshot(now_ms)
    }

    fn connected(&self) -> bool {
        !self.lock().providers.is_empty()
    }

    /// Takes the keys saved at `path` as connected providers, not yet read. A missing file is no key and no work
    /// past one failed open.
    fn load_saved_keys(&self, path: &Path) -> Result<(), String> {
        let secrets = files::read_secrets(path)?;
        // A damaged links file cannot hide healthy providers. Migration is idempotent and can
        // retry at next launch after the file is repaired.
        if let Some(dc) = secrets.datacenters.iter().find(|dc| dc.migrated) {
            if let Err(error) = files::update_claims(&path.with_file_name(files::CLAIMS_FILE), |claims| {
                let mut changed = false;
                for claim in claims.iter_mut().filter(|c| c.provider == ComputeProviderId::Proxmox) {
                    if let Some((None, vmid)) = proxmox::locator(&claim.sandbox_id) {
                        claim.sandbox_id = format!("pve:{}:{vmid}", dc.dc_id);
                        changed = true;
                    }
                }
                changed
            }) {
                eprintln!("{error}");
            }
        }
        let mut inner = self.lock();
        if let Some(key) = secrets.keys.get(&ComputeProviderId::Boat) {
            inner.providers.insert(Connection::Boat, Live::new(key.clone()));
        }
        for dc in secrets.datacenters {
            inner.providers.insert(Connection::Dc(dc.dc_id.clone()), Live::datacenter(dc, Default::default()));
        }
        Ok(())
    }
}

async fn blocking<T: Send + 'static>(task: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task).await.map_err(|error| error.to_string())?
}

fn emit_snapshot(app: &tauri::AppHandle) {
    let snapshot = app.state::<ComputeState>().snapshot(now_ms());
    let _ = app.emit(COMPUTE_UPDATED_EVENT, snapshot);
}

fn http_for(app: &tauri::AppHandle) -> Result<ReqwestHttp, String> {
    let proxy_url = app.state::<crate::GuiConfigState>().snapshot().map(|config| config.proxy_url).unwrap_or_default();
    ReqwestHttp::new(&proxy_url)
}

/// Links each of the user's own sandboxes to its machine and session again, from the links file, the labels and
/// usage.db. Keeps the old links when usage.db can't be read, rather than calling every machine unknown.
async fn refresh_links(app: &tauri::AppHandle) {
    let state = app.state::<ComputeState>();
    let ticket = state.lock().take_links_ticket();
    let claims = match blocking(|| files::read_claims(&files::claims_path()?)).await {
        Ok(claims) => claims,
        Err(error) => {
            eprintln!("{error}");
            Vec::new()
        }
    };
    let wanted: Vec<(Connection, Vec<Wanted>)> =
        state.lock().providers.iter().map(|(id, live)| (id.clone(), wanted_links(id.provider(), &live.sandboxes, &claims))).collect();
    let mut sessions: Vec<String> =
        wanted.iter().flat_map(|(_, wanted)| wanted.iter().filter_map(|wanted| wanted.session.clone())).collect();
    sessions.sort();
    sessions.dedup();
    let needs_lookup = wanted.iter().any(|(_, wanted)| wanted.iter().any(|wanted| wanted.machine.is_some() || wanted.session.is_some()));
    let lookup = if needs_lookup {
        match compute_lookup::lookup(sessions).await {
            Ok(lookup) => lookup,
            Err(error) => {
                eprintln!("Couldn't read the machines and sessions Compute links to: {error}");
                return;
            }
        }
    } else {
        ComputeLookup::default()
    };
    let now = now_ms();
    let links = wanted.into_iter().map(|(id, wanted)| (id, resolve_links(&wanted, &lookup, now))).collect();
    state.lock().land_links(ticket, links);
}

/// Reads every connected provider that's due (all of them on "Check now", apart from one that asked Arbor to wait),
/// then sends the snapshot. Does nothing when another round finished while this one waited for it.
async fn run_round(app: &tauri::AppHandle, kind: RoundKind) {
    run_scope(app, kind, None).await;
}

// Editing one DC must not bypass another connection's failure backoff or move its polling clock.
async fn run_scope(app: &tauri::AppHandle, kind: RoundKind, scope: Option<Connection>) {
    let state = app.state::<ComputeState>();
    let _round = state.rounds.lock().await;
    let manual = kind != RoundKind::Timer;
    let now = now_ms();
    let due: Vec<_> = {
        let mut inner = state.lock();
        if !kind.wanted(inner.last_round.map(|at| at.elapsed())) {
            return;
        }
        if scope.is_none() || inner.last_round.is_none() {
            inner.last_round = Some(Instant::now());
        }
        inner
            .providers
            .iter()
            .filter(|(id, live)| scope.as_ref().is_none_or(|wanted| wanted == *id) && live.due(now, manual))
            .map(|(id, live)| (id.clone(), live.endpoints(), live.load_read_at.clone(), live.cache.clone()))
            .collect()
    };
    if !due.is_empty() {
        match http_for(app) {
            Ok(http) => {
                // Keep rounds serialized, but don't queue another provider behind slow enrichment.
                let reads = due.into_iter().filter_map(|(id, keys, read_at, mut cache)| {
                    let provider = provider_by_id(id.provider())?;
                    let http = &http;
                    Some(async move {
                        let (key, read) = connections::read_connection(provider, &keys, http, &read_at, &mut cache).await;
                        (id, key, cache, read)
                    })
                });
                let mut results = futures_util::stream::iter(reads).buffer_unordered(4);
                while let Some((id, key, cache, read)) = results.next().await {
                    let listed = if cache.incomplete() { None } else { prunable_ids(&read) };
                    let cluster = cache.proxmox.as_ref().and_then(|p| p.cluster_id.clone());
                    if let (Connection::Dc(dc_id), Some(cluster)) = (&id, &cluster) {
                        let unbound =
                            state.lock().providers.get(&id).and_then(|l| l.dc.as_ref()).is_some_and(|d| d.cluster_id.is_none());
                        if unbound && connections::pin(dc_id.clone(), cluster.clone()).await.is_err() {
                            if let Some(live) = state.lock().providers.get_mut(&id) {
                                live.status = ComputeProviderStatus::Unreachable;
                                live.attempted_at_ms = Some(now_ms());
                            }
                            continue;
                        }
                    }
                    let guests = {
                        let mut inner = state.lock();
                        let Some(live) = inner.providers.get_mut(&id) else { continue };
                        if live.cache.monitoring() != cache.monitoring() || !live.endpoints().contains(&key) {
                            continue;
                        }
                        if let Some(dc) = &mut live.dc {
                            dc.cluster_id = cluster;
                        }
                        if read.list.is_ok() {
                            live.key = key;
                        }
                        live.cache = cache;
                        // A slow endpoint or a queued read must not eat into Retry-After.
                        apply_read(live, read, now_ms());
                        let guests = live.dc.as_ref().filter(|_| listed.is_some()).map(|_| live.sandboxes.clone());
                        // A lookup started on the previous incarnation must not land on this list.
                        inner.links_landed = inner.links_ticket;
                        guests
                    };
                    if let Some(listed) = listed {
                        let pruned = blocking(move || {
                            files::update_claims(&files::claims_path()?, |claims| match &id {
                                Connection::Dc(dc) => connections::reconcile(claims, dc, guests.as_deref().unwrap_or_default(), now),
                                Connection::Boat => {
                                    prune_claims(claims, id.provider(), &listed.iter().map(String::as_str).collect(), now)
                                }
                            })
                        })
                        .await;
                        if let Err(error) = pruned {
                            eprintln!("{error}");
                        }
                    }
                }
            }
            Err(error) => eprintln!("{error}"),
        }
    }
    refresh_links(app).await;
    if state.connected() {
        emit_snapshot(app);
    }
}

/// Reads the saved keys, before any command can ask what's connected, and starts the loop. With no key saved it waits
/// without timers, requests or events until a provider is connected.
pub(crate) fn start(app: tauri::AppHandle) {
    let token = {
        let state = app.state::<ComputeState>();
        let mut inner = state.lock();
        if inner.token.is_some() {
            return;
        }
        let token = CancellationToken::new();
        inner.token = Some(token.clone());
        token
    };
    // Here, not in the loop's task: the window's first `get_compute` can arrive before a spawned task runs, and a
    // snapshot without the saved providers then hides Compute for the whole session.
    if let Err(error) = files::secrets_path().and_then(|path| app.state::<ComputeState>().load_saved_keys(&path)) {
        eprintln!("{error}");
    }
    if let Ok(config) = app.state::<crate::GuiConfigState>().snapshot() {
        set_monitoring(&app.state::<ComputeState>(), config.proxmox_monitoring);
    }
    tauri::async_runtime::spawn(run_loop(app, token));
}

pub(crate) fn stop(app: &tauri::AppHandle) {
    let state = app.state::<ComputeState>();
    let token = state.lock().token.take();
    if let Some(token) = token {
        token.cancel();
    }
    state.wake.notify_one();
}

async fn run_loop(app: tauri::AppHandle, token: CancellationToken) {
    let state = app.state::<ComputeState>();
    loop {
        if token.is_cancelled() {
            return;
        }
        let (connected, since) = {
            let inner = state.lock();
            (!inner.providers.is_empty(), inner.last_round.map(|at| at.elapsed()))
        };
        if !connected {
            tokio::select! {
                _ = state.wake.notified() => {}
                _ = token.cancelled() => return,
            }
            continue;
        }
        if let Some(since) = since.filter(|since| *since < ROUND_EVERY) {
            tokio::select! {
                _ = tokio::time::sleep(ROUND_EVERY - since) => {}
                _ = state.wake.notified() => {}
                _ = token.cancelled() => return,
            }
            continue;
        }
        run_round(&app, RoundKind::Timer).await;
    }
}

// Commands.

fn unknown_provider() -> String {
    "Arbor doesn't know that provider.".into()
}

/// What connect says when the key didn't work, as a kind the window can act on. Nothing of the key or of the
/// provider's answer is in it.
fn connect_error(name: &str, failure: ComputeFailure) -> CommandError {
    match failure {
        ComputeFailure::Refused => {
            CommandError::refused(format!("{name} refused this key. Check you copied all of it, and that it hasn't expired or been revoked."))
        }
        ComputeFailure::Forbidden => {
            CommandError::refused(format!("This key can't list sandboxes at {name}. Make one that can read them, such as a read-only key."))
        }
        ComputeFailure::RateLimited { .. } => CommandError::unreachable(format!("{name} asked Arbor to slow down. Try again in a minute.")),
        ComputeFailure::Unreachable => CommandError::unreachable(format!("Couldn't reach {name}. Check your connection and try again.")),
        ComputeFailure::MonitoringOff | ComputeFailure::NotLive | ComputeFailure::Unexpected | ComputeFailure::Unsupported => {
            CommandError::failed(format!("{name} answered in a way Arbor can't read. Try again later."))
        }
    }
}

fn check_key_shape(key: &ComputeKey) -> Result<(), CommandError> {
    let key = key.expose();
    if key.is_empty() {
        return Err(CommandError::failed("Paste a key first."));
    }
    if key.len() > MAX_KEY_LEN || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(CommandError::refused("That doesn't look like an API key. Paste the key alone, with no spaces in it."));
    }
    Ok(())
}

/// Every connected provider's sandboxes, from memory; never reaches the network.
#[tauri::command]
pub(crate) fn get_compute(app: tauri::AppHandle) -> Result<ComputeSnapshot, String> {
    Ok(app.state::<ComputeState>().snapshot(now_ms()))
}

/// Reads every connected provider now (unless a round ran in the last 10 seconds) and returns the result.
#[tauri::command]
pub(crate) async fn refresh_compute(app: tauri::AppHandle) -> Result<ComputeSnapshot, String> {
    let state = app.state::<ComputeState>();
    let recent = {
        let inner = state.lock();
        inner.providers.is_empty() || inner.last_round.is_some_and(|at| at.elapsed() < REFRESH_AT_MOST_EVERY)
    };
    if !recent {
        run_round(&app, RoundKind::Manual).await;
    }
    Ok(state.snapshot(now_ms()))
}

/// Proxmox CPU, memory, I/O wait and network history for the online nodes of a monitored datacenter, or one node.
/// Pick hour, day, week or month. Missing readings are null.
#[tauri::command]
pub(crate) async fn get_proxmox_history(
    app: tauri::AppHandle,
    dc_id: String,
    node: Option<String>,
    period: ProxmoxPeriod,
) -> Result<Vec<ProxmoxSample>, String> {
    let state = app.state::<ComputeState>();
    proxmox::history::read(&state, &http_for(&app)?, dc_id, node.as_deref(), period).await
}

/// Every CPU and memory reading Arbor holds for a sandbox, about two hours, oldest first.
#[tauri::command]
pub(crate) fn get_compute_sandbox_history(
    app: tauri::AppHandle,
    provider: ComputeProviderId,
    sandbox_id: String,
) -> Result<Vec<ComputePoint>, String> {
    let state = app.state::<ComputeState>();
    let inner = state.lock();
    Ok(inner
        .providers
        .get(&Connection::sandbox(provider, &sandbox_id).ok_or("Use a datacenter-qualified sandbox ID.")?)
        .and_then(|live| live.rings.get(&sandbox_id))
        .map(|ring| ring.iter().copied().collect())
        .unwrap_or_default())
}

/// Checks a key by reading the provider's list, and saves it only when that works.
#[tauri::command]
pub(crate) async fn connect_compute_provider(
    app: tauri::AppHandle,
    provider: ComputeProviderId,
    key: String,
) -> Result<ComputeSnapshot, CommandError> {
    if provider == ComputeProviderId::Proxmox {
        return connections::configure(app, ProxmoxChange::Add { name: "Proxmox".into() }, Some(key)).await;
    }
    let source = provider_by_id(provider).ok_or_else(|| CommandError::failed(unknown_provider()))?;
    let key = ComputeKey::new(&key);
    check_key_shape(&key)?;
    source.check_key(&key)?;
    let http = http_for(&app).map_err(CommandError::failed)?;
    source
        .list(&ProviderApi::new(source, &key, &http), &mut ProviderCache::default())
        .await
        .map_err(|failure| connect_error(source.name(), failure))?;
    let saved = key.clone();
    blocking(move || files::save_key(&files::secrets_path()?, provider, Some(&saved))).await.map_err(CommandError::failed)?;
    let state = app.state::<ComputeState>();
    state.lock().providers.insert(Connection::Boat, Live::new(key));
    run_scope(&app, RoundKind::Connect, Some(Connection::Boat)).await;
    state.wake.notify_one();
    Ok(state.snapshot(now_ms()))
}

/// Forgets a provider's key and everything read from it. Links are kept.
#[tauri::command]
pub(crate) async fn disconnect_compute_provider(
    app: tauri::AppHandle,
    provider: ComputeProviderId,
) -> Result<ComputeSnapshot, String> {
    provider_by_id(provider).ok_or_else(unknown_provider)?;
    if provider == ComputeProviderId::Proxmox {
        let state = app.state::<ComputeState>();
        let dcs: Vec<_> = state.lock().providers.values().filter_map(|l| l.dc.as_ref().map(|dc| dc.dc_id.clone())).collect();
        let [dc_id] = dcs.as_slice() else {
            return Err("Choose a datacenter in Settings › Compute.".into());
        };
        return connections::configure(app, ProxmoxChange::Disconnect { dc_id: dc_id.clone(), endpoint_id: None }, None)
            .await
            .map_err(|e| e.message);
    }
    blocking(move || files::save_key(&files::secrets_path()?, provider, None)).await?;
    let state = app.state::<ComputeState>();
    let removed = state.lock().providers.remove(&Connection::Boat).is_some();
    state.wake.notify_one();
    if removed {
        emit_snapshot(&app);
    }
    Ok(state.snapshot(now_ms()))
}

/// An opt-out made outside the window must also drop the inventory. An in-flight round with
/// the old scope can't put it back when it lands.
pub(crate) fn follow_external_monitoring(app: &tauri::AppHandle, saved: SavedMonitoring) {
    let state = app.state::<ComputeState>();
    if state.lock().providers.values().any(|l| l.dc.is_some()) {
        set_monitoring(&state, saved);
        emit_snapshot(app);
    }
}

/// Returns true when the change leaves an enabled scope without its first inventory.
fn set_monitoring(state: &ComputeState, saved: SavedMonitoring) -> bool {
    let mut inner = state.lock();
    let mut enabled = false;
    for live in inner.providers.values_mut() {
        let Some(dc) = &live.dc else { continue };
        let policy = connections::policy_for(&saved, dc);
        if live.cache.monitoring() == Some(&policy) {
            continue;
        }
        enabled |= policy.enabled;
        let mut observer = proxmox::Observer::new(dc, policy);
        observer.conflict = live.cache.proxmox.as_ref().is_some_and(|o| o.conflict);
        live.cache.proxmox = Some(Box::new(observer));
    }
    enabled
}

#[tauri::command]
pub(crate) async fn configure_proxmox(
    app: tauri::AppHandle,
    change: ProxmoxChange,
    key: Option<String>,
) -> Result<ComputeSnapshot, CommandError> {
    connections::configure(app, change, key).await
}

/// Only local policy changes. Never change a provider or put its credential in config.toml.
#[tauri::command]
pub(crate) async fn set_proxmox_monitoring(
    app: tauri::AppHandle,
    dc_id: String,
    policy: ProxmoxMonitoring,
) -> Result<ComputeSnapshot, CommandError> {
    let state = app.state::<ComputeState>();
    let round = state.rounds.lock().await;
    let scope = Connection::Dc(dc_id.clone());
    let key = state
        .lock()
        .providers
        .get(&scope)
        .map(|live| live.key.clone())
        .ok_or_else(|| CommandError::failed("Connect Proxmox first."))?;
    let pool = proxmox::Proxmox.key_scope(&key).ok_or_else(|| CommandError::failed("Check the Proxmox connection."))?;
    if !policy.valid(&pool) {
        return Err(CommandError::failed("Check the service pools, warm targets and backup exemptions. Service pools must differ from the sandbox pool."));
    }
    let handle = app.clone();
    blocking(move || {
        handle.state::<crate::GuiConfigState>()
            .update(|config| {
                config.proxmox_monitoring.datacenters.insert(dc_id, policy);
                Ok(())
            })
            .map(|_| ())
    })
    .await
    .map_err(CommandError::failed)?;
    let needs_inventory = set_monitoring(&state, app.state::<crate::GuiConfigState>().snapshot()?.proxmox_monitoring);
    emit_snapshot(&app);
    drop(round);
    if needs_inventory {
        run_scope(&app, RoundKind::Connect, Some(scope)).await;
    }
    Ok(state.snapshot(now_ms()))
}

/// The window supplies an identity, never a URL. Reject stale links after a replacement.
#[tauri::command]
pub(crate) fn open_proxmox_guest(app: tauri::AppHandle, target: ProxmoxGuestRef) -> Result<(), String> {
    let url = {
        let state = app.state::<ComputeState>();
        let inner = state.lock();
        inner.providers.get(&Connection::Dc(target.dc_id.clone())).filter(|live| live.status == ComputeProviderStatus::Ok).and_then(
            |live| {
                let inventory = live.cache.proxmox.as_ref()?.inventory.as_ref()?;
                proxmox::dashboard(&live.key, inventory, &target)
            },
        )
    }
    .ok_or_else(|| "This guest is no longer listed.".to_string())?;
    crate::system_open::open_with_system(&app, &url, None)
}

/// Opens a sandbox's page at its provider.
#[tauri::command]
pub(crate) fn open_compute_sandbox(app: tauri::AppHandle, provider: ComputeProviderId, sandbox_id: String) -> Result<(), String> {
    let source = provider_by_id(provider).ok_or_else(unknown_provider)?;
    let sandbox_id = sandbox_id.trim();
    if !source.sandbox_id_ok(sandbox_id) {
        return Err(format!("That isn't a {} sandbox id.", source.name()));
    }
    let (key, sandbox) = {
        let state = app.state::<ComputeState>();
        let inner = state.lock();
        match inner.providers.get(&Connection::sandbox(provider, sandbox_id).ok_or("Use a datacenter-qualified sandbox ID.")?) {
            Some(live) => {
                let sandbox = live.sandboxes.iter().find(|entry| entry.id == sandbox_id).cloned();
                if live.dc.is_some() && (sandbox.is_none() || live.status != ComputeProviderStatus::Ok) {
                    return Err("This sandbox is no longer available.".into());
                }
                (Some(live.key.clone()), sandbox)
            }
            None => (None, None),
        }
    };
    let url = source.dashboard_url_for_key(sandbox_id, key.as_ref(), sandbox.as_ref());
    if url.is_empty() {
        return Err(format!("{} has no dashboard URL saved.", source.name()));
    }
    crate::system_open::open_with_system(&app, &url, None)
}

/// The link a command is asked to record, checked for shape: the id, the machine's name and the session id.
fn checked_link(
    source: &dyn ComputeProvider,
    sandbox_id: &str,
    machine: &str,
    session: Option<&str>,
) -> Result<(String, String, Option<String>), String> {
    let name = source.name();
    let sandbox_id = sandbox_id.trim();
    if !source.sandbox_id_ok(sandbox_id) {
        return Err(format!("“{sandbox_id}” isn't a {name} sandbox id. Use the id {name} gave when it made the sandbox."));
    }
    let machine = machine.trim();
    if machine.is_empty() {
        return Err("Name the machine that made it with machine=<name>, as Arbor's Machines list shows it.".into());
    }
    if !valid_machine_name(machine) {
        return Err("That machine name is too long. Use the name Arbor's Machines list shows.".into());
    }
    let session = session.map(str::trim).filter(|session| !session.is_empty());
    if session.is_some_and(|session| !valid_session_id(session)) {
        return Err(format!(
            "That session id isn't one Arbor can use. Pass the agent's own session id: up to {MAX_SESSION_ID} letters, digits, dashes, dots, colons or underscores."
        ));
    }
    Ok((sandbox_id.to_string(), machine.to_string(), session.map(String::from)))
}

fn unknown_machine(machine: &str) -> String {
    format!("Arbor has no machine called “{machine}”. Use its name or its SSH host from Arbor's Machines list (`arbor machines` lists them).")
}

fn several_machines(machine: &str, fits: &[String]) -> String {
    format!("“{machine}” fits more than one machine ({}). Use the name exactly as Arbor's Machines list shows it.", fits.join(", "))
}

/// Records that a machine (and an agent session there) started a sandbox, so Compute shows it; an agent runs it
/// right after making one. It wins over a provider's label. The machine must be on the Machines list, by its name or
/// its SSH host however typed; the sandbox needn't be listed yet. Not called a claim: `arbor` never offers a command by that name, which means spending a
/// quota reset there.
#[tauri::command]
pub(crate) async fn link_compute_sandbox(
    app: tauri::AppHandle,
    provider: ComputeProviderId,
    sandbox_id: String,
    machine: String,
    session: Option<String>,
) -> Result<(), String> {
    let source = provider_by_id(provider).ok_or_else(unknown_provider)?;
    let (sandbox_id, machine, session) = checked_link(source, &sandbox_id, &machine, session.as_deref())?;
    let state = app.state::<ComputeState>();
    let sandbox_id = state.lock().resolve(provider, &sandbox_id, now_ms())?;
    let linked_at_ms = now_ms();
    let machine = match compute_lookup::listed_machine(machine.clone()).await? {
        ListedMachine::Found(listed) => listed,
        ListedMachine::Several(fits) => return Err(several_machines(&machine, &fits)),
        ListedMachine::Unknown => return Err(unknown_machine(&machine)),
    };
    let mut claim = ComputeClaim { provider, sandbox_id, machine, session, linked_at_ms, guest: None, lease_ms: None };
    if let Some(Connection::Dc(dc)) = Connection::sandbox(provider, &claim.sandbox_id) {
        let inner = state.lock();
        let live = inner.providers.get(&Connection::Dc(dc)).ok_or("Datacenter disconnected.")?;
        if live.cache.rejects_link(&claim.sandbox_id) || live.cache.proxmox.as_ref().is_some_and(|o| o.conflict) {
            return Err("Only active sandboxes in a confirmed datacenter can be linked.".into());
        }
        if let Some(sandbox) = live.sandboxes.iter().find(|s| s.id == claim.sandbox_id) {
            if claim.matches(sandbox) {
                claim.bind(sandbox);
            }
        }
    }
    blocking(move || {
        files::update_claims(&files::claims_path()?, |claims| {
            claims.retain(|kept| kept.provider != claim.provider || kept.sandbox_id != claim.sandbox_id);
            claims.push(claim);
            true
        })
    })
    .await?;
    refresh_links(&app).await;
    if app.state::<ComputeState>().connected() {
        emit_snapshot(&app);
    }
    Ok(())
}

/// Drops the link Arbor recorded for a sandbox. A provider's label, if any, still counts.
#[tauri::command]
pub(crate) async fn unlink_compute_sandbox(
    app: tauri::AppHandle,
    provider: ComputeProviderId,
    sandbox_id: String,
) -> Result<(), String> {
    provider_by_id(provider).ok_or_else(unknown_provider)?;
    let sandbox_id = app.state::<ComputeState>().lock().resolve(provider, sandbox_id.trim(), now_ms())?;
    let wanted = sandbox_id.clone();
    let removed = blocking(move || {
        let mut removed = false;
        files::update_claims(&files::claims_path()?, |claims| {
            let before = claims.len();
            claims.retain(|kept| kept.provider != provider || kept.sandbox_id != wanted);
            removed = claims.len() != before;
            removed
        })?;
        Ok(removed)
    })
    .await?;
    if !removed {
        return Err(format!("Arbor has no link for {sandbox_id}."));
    }
    refresh_links(&app).await;
    if app.state::<ComputeState>().connected() {
        emit_snapshot(&app);
    }
    Ok(())
}
