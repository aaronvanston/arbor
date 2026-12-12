//! The only infrastructure fields that can cross into the window. Null means not observed.
use super::{parse_key, valid_pool, ComputeKey, ComputePoint};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;

/// Bind consent to the origin, not the token. Replacing a key on the same endpoint keeps the
/// policy; pointing the connection at a different server never broadens its reads by default.
#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct SavedMonitoring {
    endpoint: String,
    #[serde(flatten)]
    pub(crate) policy: ProxmoxMonitoring,
}

pub(super) fn endpoint(key: &ComputeKey) -> String {
    let origin = parse_key(key.expose()).map(|p| p.origin).unwrap_or_default();
    format!("{:x}", Sha256::digest(origin))
}

impl SavedMonitoring {
    pub(crate) fn new(key: &ComputeKey, policy: ProxmoxMonitoring) -> Self {
        Self { endpoint: endpoint(key), policy }
    }

    pub(crate) fn for_key(self, key: &ComputeKey) -> ProxmoxMonitoring {
        if self.endpoint == endpoint(key) && parse_key(key.expose()).is_some_and(|k| self.policy.valid(k.pool)) {
            self.policy
        } else {
            ProxmoxMonitoring::default()
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ProxmoxMonitoring {
    pub enabled: bool,
    pub service_pools: Vec<String>,
    pub warm_targets: Vec<ProxmoxWarmTarget>,
    pub backup_exemptions: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub(crate) struct ProxmoxWarmTarget {
    pub environment: String,
    pub count: u16,
}

impl ProxmoxMonitoring {
    pub(crate) fn valid(&self, sandbox_pool: &str) -> bool {
        self.service_pools.len() <= 64
            && self.warm_targets.len() <= 64
            && self.backup_exemptions.len() <= 512
            && self.service_pools.iter().all(|p| valid_pool(p) && p != sandbox_pool)
            && self.warm_targets.iter().enumerate().all(|(i, t)| {
                valid_pool(&t.environment)
                    && (1..=999).contains(&t.count)
                    && !self.warm_targets[..i].iter().any(|earlier| earlier.environment == t.environment)
            })
            && self.backup_exemptions.iter().all(|id| (1..=999_999_999).contains(id))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProxmoxGuestKind {
    Lxc,
    Qemu,
}

impl ProxmoxGuestKind {
    pub(super) fn path(self) -> &'static str {
        match self {
            Self::Lxc => "lxc",
            Self::Qemu => "qemu",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxGuestRef {
    pub dc_id: String,
    pub kind: ProxmoxGuestKind,
    pub vmid: u32,
    pub uid: Option<String>,
    #[ts(type = "number | null")]
    pub rtime: Option<i64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProxmoxRole {
    Template,
    WarmStandby,
    Sandbox,
    Service,
    OtherPersistent,
    Unclassified,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProxmoxWarning {
    MissingPool,
    ConflictingMetadata,
    NotTemplate,
    UnknownState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProxmoxPower {
    Running,
    Stopped,
    Unknown,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxGuest {
    pub target: ProxmoxGuestRef,
    pub name: String,
    pub node: Option<String>,
    pub role: ProxmoxRole,
    pub warning: Option<ProxmoxWarning>,
    pub power: ProxmoxPower,
    pub uptime_seconds: Option<f64>,
    pub cpu: Option<f64>,
    pub points: Vec<ComputePoint>,
    pub used_ram: Option<f64>,
    pub allocated_ram: Option<f64>,
    pub root_used: Option<f64>,
    pub root_total: Option<f64>,
    pub onboot: Option<bool>,
    #[ts(type = "number | null")]
    pub config_at_ms: Option<i64>,
    pub environment: Option<String>,
    #[ts(type = "number | null")]
    pub built_at_ms: Option<i64>,
    pub commit: Option<String>,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<i64>,
    pub covered: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxNode {
    pub name: String,
    pub online: Option<bool>,
    pub cpu: Option<f64>,
    pub used_ram: Option<f64>,
    pub available_ram: Option<f64>,
    pub allocated_ram: Option<f64>,
    pub running_guests: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxStorage {
    pub name: String,
    pub backend: Option<String>,
    pub nodes: Vec<String>,
    pub unavailable_nodes: Vec<String>,
    pub shared: Option<bool>,
    pub enabled: Option<bool>,
    pub active: Option<bool>,
    pub used: Option<f64>,
    pub available: Option<f64>,
    pub total: Option<f64>,
    #[ts(type = "number | null")]
    pub status_at_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub space_at_ms: Option<i64>,
    pub data: Option<f64>,
    pub metadata: Option<f64>,
    #[ts(type = "number | null")]
    pub thin_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxInventory {
    pub dc_id: String,
    pub cluster_id: Option<String>,
    pub name: Option<String>,
    pub clustered: Option<bool>,
    pub quorate: Option<bool>,
    #[ts(type = "number")]
    pub resources_at_ms: i64,
    #[ts(type = "number | null")]
    pub status_at_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub mapping_at_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub backups_at_ms: Option<i64>,
    pub restricted: bool,
    pub nodes: Vec<ProxmoxNode>,
    pub storage: Vec<ProxmoxStorage>,
    /// Sandboxes have a single projection: the existing Compute list.
    pub guests: Vec<ProxmoxGuest>,
}
