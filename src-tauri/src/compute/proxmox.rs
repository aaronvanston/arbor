//! Proxmox VE: sandbox leases and, only by opt-in, the datacenter's read-only inventory.
//!
//! Connection string pasted into Settings › Compute (stored only in compute-secrets.json, never sent to the webview):
//!   `https://<host>[:<port>]|<user>@<realm>!<tokenid>=<secret>[|<pool>]`
//!
//! The pool defaults to `sandboxes`. It alone can supply sandbox rows; infrastructure never enters attribution.
//!
//! Only allowlisted GETs are permitted. Serde reduces descriptions to structured metadata; SSH keys,
//! cloud-init payloads, network addresses, and free-text notes are skipped on deserialization. Self-signed TLS certs
//! and proxy bypass apply only to private/LAN/VPN endpoints; public HTTPS hosts keep strict TLS and proxy settings.

use super::{
    reply_body, ComputeCapabilities, ComputeFailure, ComputeGet, ComputeKey, ComputeLimit, ComputeLimitKind, ComputePoint,
    ComputeProvider, ComputeProviderId, ComputeSandboxState, ComputeTlsMode, ListedLimits, ListedSandbox, ListedSandboxes, LoadSample,
    ProviderCache,
};
use crate::command_error::CommandError;
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde::{Deserialize, Deserializer};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;
use std::time::Duration;

mod backups;
mod config;
pub(super) mod history;
mod inventory;
mod model;
mod storage;
mod usage;

use config::PveBoxMeta;
pub(super) use inventory::{check_identity, Observer};
pub(crate) use model::*;

const MINUTE: i64 = 60_000;
const DEFAULT_POOL: &str = "sandboxes";
/// Cap per-round `/config` reads so a huge pool can't fan out unbounded requests, and bound concurrency.
const MAX_CONFIG_READS: usize = 48;
const CONFIG_READS_AT_ONCE: usize = 8;

pub(crate) struct Proxmox;

struct ParsedKey<'a> {
    origin: String,
    token: &'a str,
    pool: &'a str,
    tls_mode: ComputeTlsMode,
}

enum ParsedHost<'a> {
    Ipv4(Ipv4Addr),
    Ipv6(Ipv6Addr),
    Domain(&'a str),
}

fn classify_host(host: &str) -> Option<ParsedHost<'_>> {
    if host.is_empty() {
        return None;
    }
    if let Some(inner) = host.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        return inner.parse::<Ipv6Addr>().ok().map(ParsedHost::Ipv6);
    }
    if let Ok(v4) = host.parse::<Ipv4Addr>() {
        return Some(ParsedHost::Ipv4(v4));
    }
    if host.starts_with('.') || host.contains("..") {
        return None;
    }
    Some(ParsedHost::Domain(host))
}

fn ipv4_rejected(ip: Ipv4Addr) -> bool {
    ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast() || ip.is_link_local()
}

fn ipv4_is_lan(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    // Loopback, RFC 1918 private ranges, and RFC 6598 CGNAT (Tailscale / VPNs).
    ip.is_loopback() || ip.is_private() || (a == 100 && (64..=127).contains(&b))
}

fn ipv6_rejected(ip: Ipv6Addr) -> bool {
    ip.is_unspecified() || ip.is_multicast() || ip.to_ipv4_mapped().is_some_and(ipv4_rejected)
}

fn ipv6_is_lan(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return ipv4_is_lan(v4);
    }
    let first = ip.segments()[0];
    let unique_local = (first & 0xfe00) == 0xfc00;
    let link_local = (first & 0xffc0) == 0xfe80;
    ip.is_loopback() || unique_local || link_local
}

fn domain_is_lan(domain: &str) -> bool {
    let name = domain.trim_end_matches('.');
    if name.is_empty() {
        return false;
    }
    if !name.contains('.') {
        return true;
    }
    const LAN_SUFFIXES: &[&str] = &[".lan", ".local", ".home", ".home.arpa", ".internal", ".localdomain", ".ts.net"];
    LAN_SUFFIXES.iter().any(|suffix| name.len() > suffix.len() && name[name.len() - suffix.len()..].eq_ignore_ascii_case(suffix))
}

pub(super) fn valid_pool(pool: &str) -> bool {
    !pool.is_empty() && pool.len() <= 64 && pool.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_node(node: &str) -> bool {
    !node.is_empty() && node.len() <= 63 && node.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Parses `https://<host>[:<port>]|<user>@<realm>!<tokenid>=<secret>[|<pool>]`.
fn parse_key(raw: &str) -> Option<ParsedKey<'_>> {
    let mut parts = raw.trim().split('|');
    let raw_url = parts.next()?.trim();
    let raw_token = parts.next()?.trim();
    let pool = match parts.next() {
        Some(p) if !p.is_empty() => p.trim(),
        Some(_) => return None,
        None => DEFAULT_POOL,
    };
    if parts.next().is_some() || !valid_pool(pool) {
        return None;
    }

    let url = reqwest::Url::parse(raw_url).ok()?;
    if url.scheme() != "https"
        || url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return None;
    }
    if !matches!(url.path(), "" | "/" | "/api2/json" | "/api2/json/") {
        return None;
    }
    let host = classify_host(url.host_str()?)?;
    let is_lan = match host {
        ParsedHost::Ipv4(ip) => {
            if ipv4_rejected(ip) {
                return None;
            }
            ipv4_is_lan(ip)
        }
        ParsedHost::Ipv6(ip) => {
            if ipv6_rejected(ip) {
                return None;
            }
            ipv6_is_lan(ip)
        }
        ParsedHost::Domain(domain) => domain_is_lan(domain),
    };
    let origin = url.origin().ascii_serialization();
    if !origin.starts_with("https://") {
        return None;
    }
    let tls_mode = if is_lan { ComputeTlsMode::SelfSignedLan } else { ComputeTlsMode::Strict };

    let token = raw_token.strip_prefix("PVEAPIToken=").unwrap_or(raw_token);
    let (token_id, secret) = token.split_once('=')?;
    let (user_realm, token_name) = token_id.split_once('!')?;
    let (user, realm) = user_realm.split_once('@')?;
    if user.is_empty() || realm.is_empty() || token_name.is_empty() || secret.is_empty() {
        return None;
    }
    if [user, realm, token_name].iter().any(|part| part.contains(['@', '!', '='])) {
        return None;
    }
    if !token.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }

    Some(ParsedKey { origin, token, pool, tls_mode })
}

/// The caller supplies only the new origin. Neither the saved token nor its scope leaves Rust.
pub(super) fn reuse_token(host: &str, primary: &ComputeKey) -> Result<ComputeKey, CommandError> {
    let invalid = || CommandError::failed("Enter an HTTPS host URL without credentials, a path or a query.");
    let host = host.trim();
    if !host.starts_with("https://") || host.contains(['|', '\\', '@']) || !host.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid());
    }
    let saved = parse_key(primary.expose()).ok_or_else(|| CommandError::failed("Replace the primary endpoint’s token first."))?;
    let key = ComputeKey::new(&format!("{host}|{}|{}", saved.token, saved.pool));
    parse_key(key.expose()).ok_or_else(invalid)?;
    Ok(key)
}

pub(super) fn locator(id: &str) -> Option<(Option<&str>, u32)> {
    let tail = id.strip_prefix("pve:")?;
    let (dc, number) = match tail.split_once(':') {
        Some((dc, number)) if valid_pool(dc) => (Some(dc), number),
        Some(_) => return None,
        None => (None, tail),
    };
    if !digits(number, 9) || number.starts_with('0') {
        return None;
    }
    Some((dc, number.parse().ok()?))
}

pub(crate) fn is_sandbox_id(id: &str) -> bool {
    locator(id).is_some()
}

/// Strictly read-only Proxmox endpoints Arbor may GET.
pub(crate) fn allows(path: &str) -> bool {
    if matches!(
        path,
        "/access/permissions"
            | "/cluster/status"
            | "/cluster/resources"
            | "/cluster/resources?type=vm"
            | "/storage?type=lvmthin"
            | "/cluster/backup"
    ) {
        return true;
    }
    match path.split('/').collect::<Vec<_>>().as_slice() {
        ["", "cluster", "backup", id, "included_volumes"] => identifier(id),
        ["", "nodes", node, query] if query.starts_with("rrddata?") => valid_node(node) && history::allowed_query(query),
        ["", "nodes", node, query] if query.starts_with("tasks?") => {
            valid_node(node)
                && query.strip_prefix("tasks?typefilter=vzdump&since=").and_then(|q| q.split_once("&limit=")).is_some_and(
                    |(since, limit)| {
                        digits(since, 11) && digits(limit, 3) && limit.parse::<u32>().is_ok_and(|n| (1..=200).contains(&n))
                    },
                )
        }
        ["", "nodes", node, "storage", store, query] => {
            valid_node(node)
                && identifier(store)
                && query.strip_prefix("content?content=backup&vmid=").is_some_and(|id| digits(id, 9) && !id.starts_with('0'))
        }
        ["", "nodes", node, "storage"] | ["", "nodes", node, "disks", "lvmthin"] => valid_node(node),
        ["", "nodes", node, "lxc" | "qemu", vmid, "config"] => {
            valid_node(node) && !vmid.is_empty() && vmid.len() <= 9 && vmid.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    }
}

fn digits(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_digit())
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('.')
        && !s.contains("..")
        && s.parse::<Ipv4Addr>().is_err()
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn milliseconds(seconds: Option<i64>) -> Option<i64> {
    seconds.filter(|s| (1..=253_402_300_799).contains(s)).map(|s| s * 1000)
}

/// PVE encodes booleans both as JSON booleans and as 0/1.
fn flag<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Flag {
        Boolean(bool),
        Number(u8),
    }
    Ok(match Option::<Flag>::deserialize(d)? {
        Some(Flag::Boolean(value)) => Some(value),
        Some(Flag::Number(n @ 0..=1)) => Some(n == 1),
        _ => None,
    })
}

/// Enrichment is best effort, with a shared deadline and back-pressure across all sources.
struct Reads<'a> {
    api: &'a dyn ComputeGet,
    deadline: tokio::time::Instant,
    limited: Mutex<Option<ComputeFailure>>,
    slots: tokio::sync::Semaphore,
}

impl Reads<'_> {
    fn available(&self) -> bool {
        self.limited.lock().is_ok_and(|limited| limited.is_none()) && tokio::time::Instant::now() < self.deadline
    }

    async fn optional<T: serde::de::DeserializeOwned>(&self, path: &str) -> Option<T> {
        let _slot = self.slots.acquire().await.ok()?;
        if !self.available() {
            return None;
        }
        let deadline = self.deadline.min(tokio::time::Instant::now() + Duration::from_secs(3));
        let result = tokio::time::timeout_at(deadline, self.api.get(path)).await.ok()?.and_then(reply_body);
        if let Err(failure @ ComputeFailure::RateLimited { .. }) = result {
            *self.limited.lock().ok()? = Some(failure);
        }
        serde_json::from_str::<PveEnvelope<T>>(&result.ok()?).ok().map(|reply| reply.data)
    }
}

fn state_of(status: &str) -> ComputeSandboxState {
    match status {
        "running" => ComputeSandboxState::Running,
        "stopped" | "paused" | "suspended" => ComputeSandboxState::Stopped,
        _ => ComputeSandboxState::Error,
    }
}

#[derive(Deserialize)]
struct PveEnvelope<T> {
    data: T,
}

#[derive(Deserialize)]
struct WireResource {
    id: Option<String>,
    #[serde(default)]
    vmid: Option<u32>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    node: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    pool: Option<String>,
    #[serde(default)]
    template: Option<u8>,
    /// Proxmox returns fractional `cpulimit` as a float on LXC guests, so bind as `f64` to avoid breaking the cluster parse.
    #[serde(default)]
    maxcpu: Option<f64>,
    #[serde(default)]
    cpu: Option<f64>,
    #[serde(default)]
    mem: Option<f64>,
    #[serde(default)]
    maxmem: Option<f64>,
    #[serde(default)]
    uptime: Option<f64>,
    #[serde(default)]
    #[serde(rename = "tags", deserialize_with = "warm_tag")]
    warm: bool,
    uid: Option<String>,
    rtime: Option<i64>,
    disk: Option<f64>,
    maxdisk: Option<f64>,
    storage: Option<String>,
    plugintype: Option<String>,
    #[serde(default, deserialize_with = "flag")]
    shared: Option<bool>,
}

/// True for idling warm standby pool guests (tagged `warm`), excluded just like templates until claimed.
fn is_warm_standby(tags: Option<&str>) -> bool {
    tags.is_some_and(|raw| raw.split([';', ',', ' ']).any(|tag| tag.trim().eq_ignore_ascii_case("warm")))
}

fn warm_tag<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(is_warm_standby(Option::<String>::deserialize(d)?.as_deref()))
}

fn fraction(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn non_neg_u64(value: Option<f64>) -> u64 {
    value.filter(|v| v.is_finite() && *v >= 0.0).map_or(0, |v| v.round().min(u64::MAX as f64) as u64)
}

fn vcpus_of(value: Option<f64>) -> u32 {
    value.filter(|v| v.is_finite() && *v >= 0.0).map_or(0, |v| v.round().min(f64::from(u32::MAX)) as u32)
}

fn listed_from(dc_id: &str, row: &WireResource, meta: &PveBoxMeta, now_ms: i64) -> Option<ListedSandbox> {
    let vmid = row.vmid?;
    let kind = row.kind.as_deref()?;
    if !matches!(kind, "lxc" | "qemu") {
        return None;
    }
    let node = row.node.as_deref().filter(|s| valid_node(s)).unwrap_or("pve");
    let state = state_of(row.status.as_deref()?);
    let running = state == ComputeSandboxState::Running;
    let maxmem = non_neg_u64(row.maxmem);
    let mem = non_neg_u64(row.mem);
    let memory_gb = (maxmem as f64) / (1024.0 * 1024.0 * 1024.0);
    let kind_label = if kind == "qemu" { "kvm" } else { "lxc" };
    let uptime_ms = i64::try_from(non_neg_u64(row.uptime)).unwrap_or(i64::MAX).saturating_mul(1000);
    let meta_created_ms = meta.created_at.filter(|s| *s > 0).map(|s| s.saturating_mul(1000));
    let run_started_at_ms = if running && uptime_ms > 0 {
        let by_uptime = now_ms.saturating_sub(uptime_ms);
        // Warm-claimed containers keep the pre-booted LXC's uptime while updating `pvebox-meta.created_at`
        // to the claim time; clamping to `max(by_uptime, meta_created_ms)` reflects the sandbox's true age.
        Some(meta_created_ms.map_or(by_uptime, |created| by_uptime.max(created)))
    } else if running {
        Some(meta_created_ms.unwrap_or(now_ms))
    } else {
        // Stopped guests keep their recorded creation time so they don't read as "0m" old.
        meta_created_ms
    };
    let created_at_ms = meta_created_ms.or(run_started_at_ms).unwrap_or(0);
    let expires_ms = meta.expires_at.filter(|s| *s > 0).map(|s| s.saturating_mul(1000));
    let auto_stop_seconds = match (meta.created_at, meta.expires_at) {
        (Some(c), Some(e)) if c > 0 && e > c => e.checked_sub(c).and_then(|secs| u32::try_from(secs).ok()),
        _ => None,
    };
    let load_hint = if running && maxmem > 0 && row.mem.is_some() && row.cpu.is_some() {
        Some(LoadSample {
            cpu: fraction(row.cpu.unwrap_or(0.0)),
            memory: fraction(mem as f64 / maxmem as f64),
            commands: None,
            command_started_ms: None,
        })
    } else {
        None
    };

    let idle_since_ms = milliseconds(meta.idle_since).filter(|at| {
        kind == "lxc" && *at <= now_ms && meta_created_ms.is_some_and(|start| *at >= start)
            && (!running || run_started_at_ms.is_some_and(|start| *at >= start))
    });
    let parked = (idle_since_ms.is_some() && meta.parked && row.status.as_deref() == Some("stopped")).then_some(true);
    Some(ListedSandbox {
        idle_since_ms,
        parked,
        proxmox_guest: None,
        node: row.node.clone().filter(|s| valid_node(s)),
        ttl_unknown: meta_created_ms.is_none(),
        id: format!("pve:{dc_id}:{vmid}"),
        name: row.name.clone().filter(|n| identifier(n)).unwrap_or_else(|| format!("sb-{vmid}")),
        size: format!("{kind_label} · {node}"),
        vcpus: vcpus_of(row.maxcpu),
        memory_gb,
        multiplier: None,
        state,
        issue: None,
        issue_since_ms: None,
        created_at_ms,
        run_started_at_ms,
        stops_at_ms: if running || parked.is_some() { expires_ms } else { None },
        auto_stop_seconds,
        month_hours: None,
        month_dollars: None,
        mine: true,
        monitoring_off: false,
        label_machine: None,
        label_session: None,
        load_hint,
    })
}

impl ComputeProvider for Proxmox {
    fn id(&self) -> ComputeProviderId {
        ComputeProviderId::Proxmox
    }

    fn name(&self) -> &'static str {
        "Proxmox"
    }

    fn capabilities(&self) -> ComputeCapabilities {
        ComputeCapabilities { limits: true, load: true, cost: false, auto_stop: true }
    }

    fn api_base(&self) -> &'static str {
        ""
    }

    fn api_base_for_key(&self, key: &ComputeKey) -> Option<String> {
        parse_key(key.expose()).map(|parsed| format!("{}/api2/json", parsed.origin))
    }

    fn authorization(&self, key: &ComputeKey) -> Option<String> {
        parse_key(key.expose()).map(|parsed| format!("PVEAPIToken={}", parsed.token))
    }

    fn key_scope(&self, key: &ComputeKey) -> Option<String> {
        parse_key(key.expose()).map(|parsed| parsed.pool.to_string())
    }

    fn check_key(&self, key: &ComputeKey) -> Result<(), CommandError> {
        if parse_key(key.expose()).is_some() {
            Ok(())
        } else {
            Err(CommandError::failed("Check the HTTPS host URL, API token ID, secret and sandbox pool."))
        }
    }

    fn tls_mode_for_key(&self, key: &ComputeKey) -> ComputeTlsMode {
        parse_key(key.expose()).map_or(ComputeTlsMode::Strict, |parsed| parsed.tls_mode)
    }

    fn allows(&self, path: &str) -> bool {
        allows(path)
    }

    fn sandbox_id_ok(&self, sandbox_id: &str) -> bool {
        is_sandbox_id(sandbox_id)
    }

    fn dashboard_url(&self, _sandbox_id: &str) -> String {
        String::new()
    }

    fn dashboard_url_for_key(&self, sandbox_id: &str, key: Option<&ComputeKey>, sandbox: Option<&ListedSandbox>) -> String {
        let Some(parsed) = key.and_then(|k| parse_key(k.expose())) else {
            return String::new();
        };
        if let Some(target) = sandbox.filter(|s| s.id == sandbox_id).and_then(|s| s.proxmox_guest.as_ref()) {
            return guest_url(&parsed.origin, target);
        }
        format!("{}/#v1:0:=pool/{}", parsed.origin, parsed.pool)
    }

    fn list<'a>(
        &'a self,
        api: &'a dyn ComputeGet,
        cache: &'a mut ProviderCache,
    ) -> BoxFuture<'a, Result<ListedSandboxes, ComputeFailure>> {
        Box::pin(async move {
            let observer = cache.proxmox.get_or_insert_with(Default::default);
            observer.read(api, super::now_ms()).await
        })
    }

    fn limits<'a>(
        &'a self,
        _api: &'a dyn ComputeGet,
        listed: &'a [ListedSandbox],
    ) -> BoxFuture<'a, Result<ListedLimits, ComputeFailure>> {
        Box::pin(async move {
            // Observed memory headroom is not a placement decision from the scheduler.
            let active = listed.iter().filter(|sandbox| sandbox.state != ComputeSandboxState::Stopped).count() as f64;
            Ok(ListedLimits {
                wallet_balance_dollars: None,
                limits: vec![ComputeLimit { kind: ComputeLimitKind::ActiveSandboxes, used: active, max: None, resets_at_ms: None }],
                can_start: None,
                start_block: None,
                period_end_ms: None,
            })
        })
    }

    fn load<'a>(&'a self, _api: &'a dyn ComputeGet, sandbox: &'a ListedSandbox) -> BoxFuture<'a, Result<LoadSample, ComputeFailure>> {
        Box::pin(async move { sandbox.load_hint.ok_or(ComputeFailure::NotLive) })
    }
}

fn guest_url(origin: &str, target: &ProxmoxGuestRef) -> String {
    format!("{origin}/#v1:0:={}/{}", target.kind.path(), target.vmid)
}

pub(super) fn dashboard(key: &ComputeKey, inventory: &ProxmoxInventory, target: &ProxmoxGuestRef) -> Option<String> {
    if inventory.dc_id != target.dc_id || !inventory.guests.iter().any(|guest| guest.target == *target) {
        return None;
    }
    Some(guest_url(&parse_key(key.expose())?.origin, target))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proxmox_connection_keys_and_rejects_bad_shapes() {
        let p = parse_key("https://10.0.0.10:8006|auditor@pve!arbor=11111111-2222-3333-4444-555555555555").unwrap();
        assert_eq!(p.origin, "https://10.0.0.10:8006");
        assert_eq!(p.token, "auditor@pve!arbor=11111111-2222-3333-4444-555555555555");
        assert_eq!(p.pool, "sandboxes");
        assert_eq!(p.tls_mode, ComputeTlsMode::SelfSignedLan);

        let custom = parse_key("https://pve-01.home.arpa:8006/api2/json|PVEAPIToken=auditor@pve!arbor=secret-xyz|agents").unwrap();
        assert_eq!(custom.origin, "https://pve-01.home.arpa:8006");
        assert_eq!(custom.token, "auditor@pve!arbor=secret-xyz");
        assert_eq!(custom.pool, "agents");
        assert_eq!(custom.tls_mode, ComputeTlsMode::SelfSignedLan);

        // IPv6 literals keep brackets in the origin and classify LAN/loopback vs public correctly.
        let v6_lan = parse_key("https://[fd00::10]:8006|auditor@pve!arbor=secret-xyz").unwrap();
        assert_eq!(v6_lan.origin, "https://[fd00::10]:8006");
        assert_eq!(v6_lan.tls_mode, ComputeTlsMode::SelfSignedLan);
        let v6_loop = parse_key("https://[::1]:8006|auditor@pve!arbor=secret-xyz").unwrap();
        assert_eq!(v6_loop.origin, "https://[::1]:8006");
        assert_eq!(v6_loop.tls_mode, ComputeTlsMode::SelfSignedLan);
        // Tailscale / CGNAT IPv4 and .ts.net domains are treated as LAN/VPN.
        assert_eq!(parse_key("https://100.80.1.2:8006|auditor@pve!arbor=secret").unwrap().tls_mode, ComputeTlsMode::SelfSignedLan);
        assert_eq!(
            parse_key("https://pve.tail1234.ts.net:8006|auditor@pve!arbor=secret").unwrap().tls_mode,
            ComputeTlsMode::SelfSignedLan
        );
        // Public hosts never disable TLS certificate verification or bypass the proxy.
        assert_eq!(parse_key("https://pve.example.com:8006|auditor@pve!arbor=secret").unwrap().tls_mode, ComputeTlsMode::Strict);
        assert_eq!(parse_key("https://203.0.113.10:8006|auditor@pve!arbor=secret").unwrap().tls_mode, ComputeTlsMode::Strict);
        assert_eq!(parse_key("https://[2001:db8::1]:8006|auditor@pve!arbor=secret").unwrap().tls_mode, ComputeTlsMode::Strict);

        for bad in [
            "boat_abc123",
            "http://10.0.0.10:8006|auditor@pve!arbor=secret",
            "https://user:pass@10.0.0.10:8006|auditor@pve!arbor=secret",
            "https://10.0.0.10:8006/other|auditor@pve!arbor=secret",
            "https://10.0.0.10:0|auditor@pve!arbor=secret",
            "https://0.0.0.0:8006|auditor@pve!arbor=secret",
            "https://[::]:8006|auditor@pve!arbor=secret",
            "https://169.254.169.254:8006|auditor@pve!arbor=secret",
            "https://[::ffff:169.254.169.254]:8006|auditor@pve!arbor=secret",
            "https://224.0.0.1:8006|auditor@pve!arbor=secret",
            "https://10.0.0.10:8006|not-a-pve-token",
            "https://10.0.0.10:8006|a@b@pve!arbor=secret",
            "https://10.0.0.10:8006|auditor@pve!arbor=secret|bad/pool",
            "https://10.0.0.10:8006|auditor@pve!arbor=secret|",
        ] {
            assert!(parse_key(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn allowlist_permits_only_read_only_cluster_and_guest_config_paths() {
        for ok in [
            "/cluster/resources?type=vm",
            "/cluster/status",
            "/cluster/resources",
            "/storage?type=lvmthin",
            "/access/permissions",
            "/cluster/backup",
            "/cluster/backup/job-1/included_volumes",
            "/nodes/node-a/tasks?typefilter=vzdump&since=1723321000&limit=200",
            "/nodes/node-a/storage/vault/content?content=backup&vmid=500",
            "/nodes/node-a/storage",
            "/nodes/node-a/disks/lvmthin",
            "/nodes/pve-01/lxc/500/config",
            "/nodes/pve-02/qemu/501/config",
        ] {
            assert!(allows(ok), "{ok}");
        }
        for bad in [
            "/cluster/resources?type=storage",
            "/cluster/backup/../included_volumes",
            "/cluster/backup/%2f/included_volumes",
            "/cluster/backup/job/included_volumes?x",
            "/nodes/node-a/storage/nas/content",
            "/nodes/node-a/storage/../content?content=backup&vmid=500",
            "/nodes/node-a/storage/nas/content?content=backup&vmid=500&notes=1",
            "/nodes/node-a/storage/nas/content?content=backup&vmid=-5",
            "/nodes/node-a/tasks/123/log",
            "/nodes/node-a/tasks?typefilter=vzdump&since=0&limit=201",
            "/nodes/node-a/tasks?typefilter=vzdump&since=-1&limit=2",
            "/nodes/node-a/tasks?typefilter=all&since=10&limit=1",
            "/nodes/node-a/tasks?typefilter=vzdump&since=1&limit=1&start=5",
            "/storage/fast",
            "/nodes/node-a/disks/lvmthin/",
            "/access/users",
            "/access/permissions?userid=other",
            "/access/permissions/",
            "/pools/infra",
            "/nodes/pve-01/lxc/500/status/stop",
            "/nodes/pve-01/lxc/500/config?x=1",
            "/nodes/../access/lxc/500/config",
            "/nodes/pve-01/openvz/500/config",
            "/nodes/pve-01/qemu/abc/config",
        ] {
            assert!(!allows(bad), "{bad}");
        }
    }

    #[test]
    fn sandbox_id_shape_accepts_only_pve_vmids() {
        assert!(is_sandbox_id("pve:lab:500"));
        assert!(!is_sandbox_id("pve:lab:500:extra"));
        assert!(is_sandbox_id("pve:500"));
        assert!(is_sandbox_id("pve:9001"));
        assert!(!is_sandbox_id("500"));
        assert!(!is_sandbox_id("bx_23456789"));
        assert!(!is_sandbox_id("pve:"));
        assert!(!is_sandbox_id("pve:0"));
        assert!(!is_sandbox_id("pve:lab:0500"));
        assert!(!is_sandbox_id("pve:500/stop"));
        assert!(!is_sandbox_id("pve:1234567890"));
    }

    #[test]
    fn meta_merges_standby_fields_with_timestamps_and_drops_free_text_notes() {
        let cfg: config::WireGuestConfig = serde_json::from_str(
            r#"{"description":"env=demo\npvebox-meta:{\"created_at\":1700000000,\"expires_at\":1700007200,\"note\":\"SECRET_TEXT\"}\nwarm=true\n","sshkeys":"ssh-ed25519 SECRET_SSH"}"#,
        )
        .unwrap();
        let meta = cfg.meta().unwrap();
        assert_eq!(meta.created_at, Some(1700000000));
        assert_eq!(meta.expires_at, Some(1700007200));
        assert_eq!(meta.env.as_deref(), Some("demo"));
        assert_eq!(meta.warm, Some(true));
        assert!(!format!("{cfg:?}").contains("SECRET"));
    }

    #[test]
    fn listed_maps_lxc_and_kvm_with_load_ttl_fractional_cpu_and_stopped_age() {
        let row: WireResource = serde_json::from_str(
            r#"{"vmid":500,"type":"lxc","node":"pve-01","name":"cam-mbp-feat","status":"running",
                "pool":"sandboxes","template":0,"maxcpu":7.6,"cpu":0.25,"mem":4294967296,"maxmem":17179869184,"uptime":600}"#,
        )
        .unwrap();
        let meta = PveBoxMeta { created_at: Some(1_799_999_400), expires_at: Some(1_800_006_600), ..Default::default() };
        let sb = listed_from("lab", &row, &meta, 1_800_000_000_000).unwrap();
        assert_eq!(sb.id, "pve:lab:500");
        assert_eq!(sb.name, "cam-mbp-feat");
        assert_eq!(sb.size, "lxc · pve-01");
        assert_eq!(sb.vcpus, 8);
        assert_eq!(sb.memory_gb, 16.0);
        assert_eq!(sb.state, ComputeSandboxState::Running);
        assert_eq!(sb.auto_stop_seconds, Some(7200));
        assert_eq!(sb.stops_at_ms, Some(1_800_006_600_000));
        let load = sb.load_hint.unwrap();
        assert_eq!(load.cpu, 0.25);
        assert_eq!(load.memory, 0.25);

        // Stopped guest retains its recorded creation timestamp instead of falling back to now.
        let stopped_row: WireResource = serde_json::from_str(
            r#"{"vmid":501,"type":"qemu","node":"pve-02","name":"ci-01-build","status":"stopped",
                "pool":"sandboxes","template":0,"maxcpu":4,"cpu":0.0,"mem":0,"maxmem":8589934592,"uptime":0}"#,
        )
        .unwrap();
        let stopped = listed_from("lab", &stopped_row, &meta, 1_800_000_000_000).unwrap();
        assert_eq!(stopped.state, ComputeSandboxState::Stopped);
        assert_eq!(stopped.size, "kvm · pve-02");
        assert_eq!(stopped.run_started_at_ms, Some(1_799_999_400_000));
        assert_eq!(stopped.stops_at_ms, None);
        assert!(stopped.load_hint.is_none());

        // Non-positive created_at never produces a bogus auto_stop_seconds.
        let bad_meta = PveBoxMeta { created_at: Some(0), expires_at: Some(1_800_006_600), ..Default::default() };
        assert_eq!(listed_from("lab", &row, &bad_meta, 1_800_000_000_000).unwrap().auto_stop_seconds, None);
    }

    #[test]
    fn skips_warm_standbys_and_clamps_warm_claimed_start_time() {
        assert!(is_warm_standby(Some("env-eden;net-open;pvebox;warm")));
        assert!(is_warm_standby(Some("warm")));
        assert!(!is_warm_standby(Some("env-eden;net-open;pvebox")));
        assert!(!is_warm_standby(Some("warming")));
        assert!(!is_warm_standby(None));

        // Claimed from a 9-hour-old warm standby 10s ago with a 15m TTL: run_started_at_ms reflects claim time.
        let claimed_row: WireResource = serde_json::from_str(
            r#"{"vmid":502,"type":"lxc","node":"node-c","name":"feat-check","status":"running",
                "pool":"sandboxes","template":0,"tags":"env-base;net-open;pvebox","maxcpu":2,"cpu":0.02,"mem":1073741824,"maxmem":4294967296,"uptime":32400}"#,
        )
        .unwrap();
        let now = 1_800_000_000_000_i64;
        let claim_sec = 1_799_999_990_i64;
        let meta = PveBoxMeta { created_at: Some(claim_sec), expires_at: Some(claim_sec + 900), ..Default::default() };
        let sb = listed_from("lab", &claimed_row, &meta, now).unwrap();
        assert_eq!(sb.run_started_at_ms, Some(claim_sec * 1000));
        assert_eq!(sb.auto_stop_seconds, Some(900));
    }
}
