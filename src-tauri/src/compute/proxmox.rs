//! Proxmox VE: sandboxes in a Proxmox cluster's `sandboxes` pool, read with a Proxmox API token.
//!
//! Connection string pasted into Settings › Compute (stored only in compute-secrets.json, never sent to the webview):
//!   `https://<host>[:<port>]|<user>@<realm>!<tokenid>=<secret>[|<pool>]`
//!
//! Optional `PVEAPIToken=` prefix on the token segment is tolerated. When `<pool>` is omitted, Arbor reads only the
//! `sandboxes` pool so infrastructure VMs (e.g. `core`) and golden templates (`template: 1`) never appear here.
//!
//! Only read-only GETs are permitted, and serde binds strictly the numeric/enum fields Compute displays; SSH keys,
//! cloud-init payloads, network addresses, and free-text notes are skipped on deserialization.

use super::{
    reply_body, ComputeCapabilities, ComputeFailure, ComputeGet, ComputeKey, ComputeLimit, ComputeLimitKind,
    ComputeProvider, ComputeProviderId, ComputeSandboxState, ComputeStartBlock, ComputeTlsMode, ListedLimits,
    ListedSandbox, ListedSandboxes, LoadSample,
};
use futures_util::future::BoxFuture;
use serde::Deserialize;

const DEFAULT_POOL: &str = "sandboxes";
/// Reserve headroom (2 GiB) before marking a Proxmox cluster unable to start another sandbox.
const MIN_FREE_RAM_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Cap per-round `/config` reads so a huge pool can't fan out unbounded requests.
const MAX_CONFIG_READS: usize = 48;

pub(crate) struct Proxmox;

struct ParsedKey<'a> {
    origin: String,
    token: &'a str,
    pool: &'a str,
}

fn valid_pool(pool: &str) -> bool {
    !pool.is_empty()
        && pool.len() <= 64
        && pool.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_node(node: &str) -> bool {
    !node.is_empty()
        && node.len() <= 63
        && node.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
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
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    if !matches!(url.path(), "" | "/" | "/api2/json" | "/api2/json/") {
        return None;
    }
    let host = url.host_str()?;
    let origin = match url.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    };

    let token = raw_token.strip_prefix("PVEAPIToken=").unwrap_or(raw_token);
    let (token_id, secret) = token.split_once('=')?;
    let (user_realm, token_name) = token_id.split_once('!')?;
    let (user, realm) = user_realm.split_once('@')?;
    if user.is_empty() || realm.is_empty() || token_name.is_empty() || secret.is_empty() {
        return None;
    }
    if !token.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }

    Some(ParsedKey { origin, token, pool })
}

/// Proxmox sandbox ids in Arbor: `pve:<vmid>` where `<vmid>` is 1–9 ASCII digits (matches `eden-box`).
pub(crate) fn is_sandbox_id(id: &str) -> bool {
    id.strip_prefix("pve:")
        .is_some_and(|rest| !rest.is_empty() && rest.len() <= 9 && rest.bytes().all(|b| b.is_ascii_digit()))
}

/// Strictly read-only Proxmox endpoints Arbor may GET.
pub(crate) fn allows(path: &str) -> bool {
    match path {
        "/cluster/resources?type=vm" | "/cluster/resources?type=node" => true,
        _ => {
            if path.contains('?') {
                return false;
            }
            let Some(rest) = path.strip_prefix("/nodes/") else {
                return false;
            };
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() != 4 || parts[3] != "config" {
                return false;
            }
            let (node, kind, vmid) = (parts[0], parts[1], parts[2]);
            valid_node(node)
                && matches!(kind, "lxc" | "qemu")
                && !vmid.is_empty()
                && vmid.len() <= 9
                && vmid.bytes().all(|b| b.is_ascii_digit())
        }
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
    #[serde(default)]
    maxcpu: Option<u32>,
    #[serde(default)]
    cpu: Option<f64>,
    #[serde(default)]
    mem: Option<u64>,
    #[serde(default)]
    maxmem: Option<u64>,
    #[serde(default)]
    uptime: Option<u64>,
}

#[derive(Deserialize)]
struct WireGuestConfig {
    #[serde(default)]
    description: Option<String>,
}

/// Only timestamps from the `pvebox-meta:` JSON line; free-text notes are never bound.
#[derive(Default, Deserialize)]
struct PveBoxMeta {
    #[serde(default)]
    created_at: Option<i64>,
    #[serde(default)]
    expires_at: Option<i64>,
}

fn parse_pvebox_meta(description: Option<&str>) -> PveBoxMeta {
    let Some(desc) = description else {
        return PveBoxMeta::default();
    };
    for line in desc.lines() {
        if let Some(json) = line.trim().strip_prefix("pvebox-meta:") {
            if let Ok(meta) = serde_json::from_str::<PveBoxMeta>(json.trim()) {
                return meta;
            }
        }
    }
    PveBoxMeta::default()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn fraction(value: f64) -> f64 {
    if value.is_finite() { value.clamp(0.0, 1.0) } else { 0.0 }
}

fn listed_from(row: &WireResource, meta: PveBoxMeta, now_ms: i64) -> Option<ListedSandbox> {
    let vmid = row.vmid?;
    let kind = row.kind.as_deref()?;
    if !matches!(kind, "lxc" | "qemu") {
        return None;
    }
    let node = row.node.as_deref().unwrap_or("pve");
    let state = state_of(row.status.as_deref().unwrap_or("stopped"));
    let running = state == ComputeSandboxState::Running;
    let maxmem = row.maxmem.unwrap_or(0);
    let memory_gb = (maxmem as f64) / (1024.0 * 1024.0 * 1024.0);
    let kind_label = if kind == "qemu" { "kvm" } else { "lxc" };
    let uptime_ms = row.uptime.unwrap_or(0).saturating_mul(1000) as i64;
    let run_started_at_ms = if running && uptime_ms > 0 {
        Some(now_ms.saturating_sub(uptime_ms))
    } else if running {
        Some(now_ms)
    } else {
        None
    };
    let created_at_ms = meta
        .created_at
        .filter(|s| *s > 0)
        .map(|s| s.saturating_mul(1000))
        .or(run_started_at_ms)
        .unwrap_or(0);
    let expires_ms = meta.expires_at.filter(|s| *s > 0).map(|s| s.saturating_mul(1000));
    let auto_stop_seconds = match (meta.created_at, meta.expires_at) {
        (Some(c), Some(e)) if e > c => u32::try_from(e - c).ok(),
        _ => None,
    };
    let load_hint = if running && maxmem > 0 {
        Some(LoadSample {
            cpu: fraction(row.cpu.unwrap_or(0.0)),
            memory: fraction(row.mem.unwrap_or(0) as f64 / maxmem as f64),
            commands: None,
            command_started_ms: None,
        })
    } else {
        None
    };

    Some(ListedSandbox {
        id: format!("pve:{vmid}"),
        name: row.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| format!("sb-{vmid}")),
        size: format!("{kind_label} · {node}"),
        vcpus: row.maxcpu.unwrap_or(0),
        memory_gb,
        multiplier: None,
        state,
        issue: None,
        issue_since_ms: None,
        created_at_ms,
        run_started_at_ms,
        stops_at_ms: if running { expires_ms } else { None },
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

    fn key_shape_ok(&self, key: &ComputeKey) -> bool {
        parse_key(key.expose()).is_some()
    }

    fn tls_mode(&self) -> ComputeTlsMode {
        ComputeTlsMode::SelfSignedLan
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

    fn dashboard_url_for_key(&self, _sandbox_id: &str, key: Option<&ComputeKey>) -> String {
        match key.and_then(|k| parse_key(k.expose())) {
            Some(parsed) => format!("{}/#v1:0:=pool/{}", parsed.origin, parsed.pool),
            None => String::new(),
        }
    }

    fn list<'a>(&'a self, api: &'a dyn ComputeGet) -> BoxFuture<'a, Result<ListedSandboxes, ComputeFailure>> {
        Box::pin(async move {
            let pool = api.scope().unwrap_or(DEFAULT_POOL);
            let body = reply_body(api.get("/cluster/resources?type=vm").await?)?;
            let env: PveEnvelope<Vec<WireResource>> =
                serde_json::from_str(&body).map_err(|_| ComputeFailure::Unexpected)?;
            let now = now_ms();

            let matched: Vec<WireResource> = env
                .data
                .into_iter()
                .filter(|r| {
                    r.template != Some(1)
                        && r.pool.as_deref() == Some(pool)
                        && matches!(r.kind.as_deref(), Some("lxc" | "qemu"))
                        && r.vmid.is_some()
                })
                .collect();

            let mut sandboxes = Vec::with_capacity(matched.len());
            for (idx, row) in matched.iter().enumerate() {
                let meta = if idx < MAX_CONFIG_READS {
                    if let (Some(node), Some(kind), Some(vmid)) = (row.node.as_deref(), row.kind.as_deref(), row.vmid) {
                        let cfg_path = format!("/nodes/{node}/{kind}/{vmid}/config");
                        match api.get(&cfg_path).await.and_then(reply_body) {
                            Ok(cfg_body) => serde_json::from_str::<PveEnvelope<WireGuestConfig>>(&cfg_body)
                                .map(|c| parse_pvebox_meta(c.data.description.as_deref()))
                                .unwrap_or_default(),
                            Err(_) => PveBoxMeta::default(),
                        }
                    } else {
                        PveBoxMeta::default()
                    }
                } else {
                    PveBoxMeta::default()
                };
                if let Some(sb) = listed_from(row, meta, now) {
                    sandboxes.push(sb);
                }
            }
            sandboxes.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then_with(|| a.id.cmp(&b.id)));
            Ok(ListedSandboxes { sandboxes, partial: false })
        })
    }

    fn limits<'a>(&'a self, api: &'a dyn ComputeGet) -> BoxFuture<'a, Result<ListedLimits, ComputeFailure>> {
        Box::pin(async move {
            let pool = api.scope().unwrap_or(DEFAULT_POOL);
            let nodes_body = reply_body(api.get("/cluster/resources?type=node").await?)?;
            let nodes_env: PveEnvelope<Vec<WireResource>> =
                serde_json::from_str(&nodes_body).map_err(|_| ComputeFailure::Unexpected)?;
            let vms_body = reply_body(api.get("/cluster/resources?type=vm").await?)?;
            let vms_env: PveEnvelope<Vec<WireResource>> =
                serde_json::from_str(&vms_body).map_err(|_| ComputeFailure::Unexpected)?;

            let active = vms_env
                .data
                .iter()
                .filter(|r| {
                    r.template != Some(1)
                        && r.pool.as_deref() == Some(pool)
                        && r.status.as_deref() == Some("running")
                })
                .count() as f64;

            let can_start = nodes_env.data.iter().any(|n| {
                n.status.as_deref() == Some("online")
                    && n.maxmem.unwrap_or(0).saturating_sub(n.mem.unwrap_or(0)) >= MIN_FREE_RAM_BYTES
            });

            Ok(ListedLimits {
                limits: vec![ComputeLimit {
                    kind: ComputeLimitKind::ActiveSandboxes,
                    used: active,
                    max: None,
                    resets_at_ms: None,
                }],
                can_start: Some(can_start),
                start_block: if can_start { None } else { Some(ComputeStartBlock::ActiveMax) },
                period_end_ms: None,
            })
        })
    }

    fn load<'a>(&'a self, _api: &'a dyn ComputeGet, sandbox: &'a ListedSandbox) -> BoxFuture<'a, Result<LoadSample, ComputeFailure>> {
        Box::pin(async move { sandbox.load_hint.ok_or(ComputeFailure::NotLive) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proxmox_connection_keys_and_rejects_bad_shapes() {
        let p = parse_key("https://10.77.50.203:8006|pvebox@pve!agent=11111111-2222-3333-4444-555555555555").unwrap();
        assert_eq!(p.origin, "https://10.77.50.203:8006");
        assert_eq!(p.token, "pvebox@pve!agent=11111111-2222-3333-4444-555555555555");
        assert_eq!(p.pool, "sandboxes");

        let custom = parse_key("https://pve-03.home.arpa:8006/api2/json|PVEAPIToken=pvebox@pve!arbor=secret-xyz|agents").unwrap();
        assert_eq!(custom.origin, "https://pve-03.home.arpa:8006");
        assert_eq!(custom.token, "pvebox@pve!arbor=secret-xyz");
        assert_eq!(custom.pool, "agents");

        for bad in [
            "boat_abc123",
            "http://10.77.50.203:8006|pvebox@pve!agent=secret",
            "https://user:pass@10.77.50.203:8006|pvebox@pve!agent=secret",
            "https://10.77.50.203:8006/other|pvebox@pve!agent=secret",
            "https://10.77.50.203:8006|not-a-pve-token",
            "https://10.77.50.203:8006|pvebox@pve!agent=secret|bad/pool",
            "https://10.77.50.203:8006|pvebox@pve!agent=secret|",
        ] {
            assert!(parse_key(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn allowlist_permits_only_read_only_cluster_and_guest_config_paths() {
        for ok in [
            "/cluster/resources?type=vm",
            "/cluster/resources?type=node",
            "/nodes/pve-03/lxc/500/config",
            "/nodes/pve-02/qemu/501/config",
        ] {
            assert!(allows(ok), "{ok}");
        }
        for bad in [
            "/cluster/resources?type=storage",
            "/access/users",
            "/pools/core",
            "/nodes/pve-03/lxc/500/status/stop",
            "/nodes/pve-03/lxc/500/config?x=1",
            "/nodes/../access/lxc/500/config",
            "/nodes/pve-03/openvz/500/config",
            "/nodes/pve-03/qemu/abc/config",
        ] {
            assert!(!allows(bad), "{bad}");
        }
    }

    #[test]
    fn sandbox_id_shape_matches_eden_box() {
        assert!(is_sandbox_id("pve:500"));
        assert!(is_sandbox_id("pve:9001"));
        assert!(!is_sandbox_id("500"));
        assert!(!is_sandbox_id("bx_23456789"));
        assert!(!is_sandbox_id("pve:"));
        assert!(!is_sandbox_id("pve:500/stop"));
    }

    #[test]
    fn meta_reads_only_timestamps_and_drops_free_text_notes() {
        let desc = "Managed by pvebox\npvebox-meta:{\"created_at\":1700000000,\"expires_at\":1700007200,\"note\":\"SECRET_TEXT\"}\n";
        let meta = parse_pvebox_meta(Some(desc));
        assert_eq!(meta.created_at, Some(1700000000));
        assert_eq!(meta.expires_at, Some(1700007200));
    }

    #[test]
    fn listed_maps_lxc_and_kvm_with_load_and_ttl() {
        let row: WireResource = serde_json::from_str(
            r#"{"vmid":500,"type":"lxc","node":"pve-03","name":"eden-mini-01-feat","status":"running",
                "pool":"sandboxes","template":0,"maxcpu":8,"cpu":0.25,"mem":4294967296,"maxmem":17179869184,"uptime":600}"#,
        )
        .unwrap();
        let meta = PveBoxMeta { created_at: Some(1_799_999_400), expires_at: Some(1_800_006_600) };
        let sb = listed_from(&row, meta, 1_800_000_000_000).unwrap();
        assert_eq!(sb.id, "pve:500");
        assert_eq!(sb.name, "eden-mini-01-feat");
        assert_eq!(sb.size, "lxc · pve-03");
        assert_eq!(sb.vcpus, 8);
        assert_eq!(sb.memory_gb, 16.0);
        assert_eq!(sb.state, ComputeSandboxState::Running);
        assert_eq!(sb.auto_stop_seconds, Some(7200));
        assert_eq!(sb.stops_at_ms, Some(1_800_006_600_000));
        let load = sb.load_hint.unwrap();
        assert_eq!(load.cpu, 0.25);
        assert_eq!(load.memory, 0.25);
    }
}
