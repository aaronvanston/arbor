use super::*;
use crate::compute::{push_point, SPARK_POINTS};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
struct Member {
    #[serde(rename = "type")]
    kind: String,
    name: Option<String>,
    #[serde(rename = "cluster-id")]
    cluster_id: Option<String>,
    #[serde(default, deserialize_with = "flag")]
    online: Option<bool>,
    #[serde(default, deserialize_with = "flag")]
    quorate: Option<bool>,
}

fn classify(
    row: &WireResource,
    config: Option<&config::WireGuestConfig>,
    pool: &str,
    policy: &ProxmoxMonitoring,
) -> (ProxmoxRole, Option<ProxmoxWarning>) {
    use ProxmoxRole::*;
    if row.template == Some(1) {
        return (Template, None);
    }
    let Some(assigned) = row.pool.as_deref().filter(|s| valid_pool(s)) else {
        return (Unclassified, Some(ProxmoxWarning::MissingPool));
    };
    let service = policy.service_pools.iter().any(|p| p == assigned);
    let meta = config.and_then(|cfg| cfg.meta());
    let warm = meta.and_then(|m| m.warm);
    let standby = row.warm || warm == Some(true);
    if row.template.is_some_and(|v| v > 1)
        || config.is_some_and(|cfg| cfg.contradictory())
        || (row.warm && warm == Some(false))
        || (assigned == pool && service)
        || (assigned != pool && (standby || meta.is_some_and(|m| m.created_at.is_some())))
    {
        return (Unclassified, Some(ProxmoxWarning::ConflictingMetadata));
    }
    if assigned == pool {
        if standby {
            return (WarmStandby, None);
        }
        if !matches!(row.status.as_deref(), Some("running" | "stopped" | "paused" | "suspended")) {
            return (Unclassified, Some(ProxmoxWarning::UnknownState));
        }
        return (Sandbox, None);
    }
    if assigned == "templates" {
        return (Unclassified, Some(ProxmoxWarning::NotTemplate));
    }
    (if service { Service } else { OtherPersistent }, None)
}

fn metric(value: Option<f64>) -> Option<f64> {
    value.filter(|n| n.is_finite() && *n >= 0.0)
}

fn nodes(rows: &[WireResource], members: &[Member], restricted: bool) -> Vec<ProxmoxNode> {
    let mut nodes = BTreeMap::new();
    for row in rows.iter().filter(|r| r.kind.as_deref() == Some("node")) {
        let Some(name) = row.node.clone().filter(|s| valid_node(s)) else { continue };
        let used_ram = metric(row.mem);
        let available_ram =
            metric(row.maxmem).zip(used_ram).filter(|(max, used)| *max > 0. && max >= used).map(|(max, used)| max - used);
        nodes.insert(
            name.clone(),
            ProxmoxNode {
                name,
                used_ram,
                available_ram,
                cpu: metric(row.cpu),
                online: match row.status.as_deref() {
                    Some("online") => Some(true),
                    Some("offline") => Some(false),
                    _ => None,
                },
                ..Default::default()
            },
        );
    }
    for member in members.iter().filter(|m| m.kind == "node") {
        let Some(name) = member.name.clone().filter(|s| valid_node(s)) else { continue };
        let node = nodes.entry(name.clone()).or_insert_with(|| ProxmoxNode { name, ..Default::default() });
        if member.online.is_some() {
            node.online = member.online;
        }
    }
    for node in nodes.values_mut() {
        if node.online != Some(true) || node.used_ram.is_none() || restricted {
            continue;
        }
        node.running_guests = Some(0);
        node.allocated_ram = Some(0.);
    }
    for row in rows.iter().filter(|r| r.template != Some(1) && matches!(r.kind.as_deref(), Some("lxc" | "qemu"))) {
        let Some(node) = row.node.as_ref().and_then(|name| nodes.get_mut(name)) else { continue };
        match row.status.as_deref() {
            Some("running") => {
                node.running_guests = node.running_guests.map(|n| n + 1);
                node.allocated_ram = node.allocated_ram.zip(metric(row.maxmem)).map(|(sum, mem)| sum + mem);
            }
            Some("stopped") => (),
            _ => {
                node.running_guests = None;
                node.allocated_ram = None;
            }
        }
    }
    nodes.into_values().collect()
}

type History = HashMap<ProxmoxGuestRef, VecDeque<ComputePoint>>;

/// Partition once, before attribution, load sampling and sandbox limits can see any guest.
fn project_guests(
    guests: Vec<(ProxmoxGuestRef, &WireResource)>,
    configs: &config::Configs,
    pool: &str,
    policy: &ProxmoxMonitoring,
    previous: &mut History,
    now: i64,
) -> (Vec<ListedSandbox>, Vec<ProxmoxGuest>) {
    let mut sandboxes = Vec::new();
    let mut infrastructure = Vec::new();
    let mut history = HashMap::new();
    for (target, row) in guests {
        let cached = configs.get(&target, now, row.template == Some(1));
        let config = cached.map(|(cfg, _)| cfg);
        let (role, warning) =
            if row.pool.as_deref() == Some(pool) && row.template != Some(1) && config.is_none() && configs.was_warm(&target) {
                (ProxmoxRole::WarmStandby, None)
            } else {
                classify(row, config, pool, policy)
            };
        let meta = config.and_then(|cfg| cfg.meta());
        if role == ProxmoxRole::Sandbox {
            if let Some(mut sandbox) = listed_from(row, meta.unwrap_or(&PveBoxMeta::default()), now) {
                sandbox.proxmox_guest = Some(target);
                sandboxes.push(sandbox);
            }
            continue;
        }
        if !policy.enabled {
            continue;
        }
        let power = match row.status.as_deref() {
            Some("running") => ProxmoxPower::Running,
            Some("stopped") => ProxmoxPower::Stopped,
            _ => ProxmoxPower::Unknown,
        };
        let cpu = metric(row.cpu);
        let used_ram = metric(row.mem);
        let allocated_ram = metric(row.maxmem).filter(|max| *max > 0.);
        let mut points = Vec::new();
        if role == ProxmoxRole::Service {
            let mut ring = previous.remove(&target).unwrap_or_default();
            if let (ProxmoxPower::Running, Some(cpu), Some(used), Some(max)) = (power, cpu, used_ram, allocated_ram) {
                push_point(&mut ring, ComputePoint { at_ms: now, cpu: fraction(cpu), memory: fraction(used / max) });
            }
            points.extend(ring.iter().skip(ring.len().saturating_sub(SPARK_POINTS)).copied());
            history.insert(target.clone(), ring);
        }
        let (environment, built_at_ms, commit) = match role {
            ProxmoxRole::Template => config.map(|c| c.build()).unwrap_or_default(),
            ProxmoxRole::WarmStandby => (meta.and_then(|m| m.env.clone()), None, None),
            _ => (None, None, None),
        };
        let root_used = metric(row.disk).filter(|used| target.kind == ProxmoxGuestKind::Lxc || *used > 0.);
        infrastructure.push(ProxmoxGuest {
            name: row.name.clone().filter(|s| identifier(s)).unwrap_or_else(|| target.vmid.to_string()),
            target,
            node: row.node.clone().filter(|s| valid_node(s)),
            role,
            warning,
            power,
            uptime_seconds: metric(row.uptime),
            cpu,
            points,
            used_ram,
            allocated_ram,
            root_used,
            root_total: metric(row.maxdisk).filter(|n| *n > 0.),
            onboot: config.and_then(|c| c.onboot),
            config_at_ms: cached.map(|(_, at)| at),
            environment,
            built_at_ms,
            commit,
            expires_at_ms: milliseconds(meta.and_then(|m| m.expires_at)),
            covered: None,
        });
    }
    *previous = history;
    sandboxes.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then_with(|| a.id.cmp(&b.id)));
    infrastructure.sort_by_key(|g| g.target.vmid);
    (sandboxes, infrastructure)
}

/// Owned by one connected credential. A failed list never replaces the previous inventory.
#[derive(Clone, Default)]
pub(crate) struct Observer {
    pub(crate) policy: ProxmoxMonitoring,
    pub(crate) inventory: Option<ProxmoxInventory>,
    fallback_id: String,
    cluster_id: Option<String>,
    configs: config::Configs,
    storage: storage::Stores,
    backups: backups::Coverage,
    history: History,
    pub(crate) limited: Option<ComputeFailure>,
}

impl Observer {
    pub(crate) fn new(key: &ComputeKey, policy: ProxmoxMonitoring) -> Self {
        Self { policy, fallback_id: endpoint(key), ..Default::default() }
    }

    pub(crate) async fn read(&mut self, api: &dyn ComputeGet, now: i64) -> Result<ListedSandboxes, ComputeFailure> {
        self.limited = None;
        let pool = api.scope().unwrap_or(DEFAULT_POOL);
        let enabled = self.policy.enabled;
        let path = if enabled { "/cluster/resources" } else { "/cluster/resources?type=vm" };
        let body = reply_body(api.get(path).await?)?;
        let rows = serde_json::from_str::<PveEnvelope<Vec<WireResource>>>(&body).map_err(|_| ComputeFailure::Unexpected)?.data;
        drop(body);
        let reads = Reads {
            api,
            deadline: tokio::time::Instant::now() + Duration::from_secs(10),
            limited: Mutex::new(None),
            slots: tokio::sync::Semaphore::new(CONFIG_READS_AT_ONCE),
        };
        let members = if enabled { reads.optional::<Vec<Member>>("/cluster/status").await.unwrap_or_default() } else { vec![] };
        let cluster = members.iter().find(|m| m.kind == "cluster");
        let status = cluster.or_else(|| members.first().filter(|m| members.len() == 1 && m.kind == "node"));
        if let Some(id) = status.and_then(|s| s.cluster_id.as_ref()).filter(|s| identifier(s)) {
            if self.cluster_id.as_ref() != Some(id) {
                self.storage = Default::default();
                self.backups = Default::default();
                self.cluster_id = Some(id.clone());
            }
        }
        let dc_id = self.cluster_id.clone().unwrap_or_else(|| self.fallback_id.clone());
        let mut partial = false;
        let mut seen = HashSet::new();
        let mut ambiguous = HashSet::new();
        let mut guests: Vec<_> = rows
            .iter()
            .filter_map(|row| {
                let kind = match row.kind.as_deref()? {
                    "lxc" => ProxmoxGuestKind::Lxc,
                    "qemu" => ProxmoxGuestKind::Qemu,
                    _ => return None,
                };
                let Some(vmid) = row.vmid.filter(|n| (1..=999_999_999).contains(n)) else {
                    partial = true;
                    return None;
                };
                if !seen.insert(vmid) {
                    ambiguous.insert(vmid);
                    partial = true;
                    return None;
                }
                if !enabled && (row.pool.as_deref() != Some(pool) || row.template == Some(1) || row.warm) {
                    return None;
                }
                let uid = row.uid.clone().filter(|s| identifier(s));
                Some((ProxmoxGuestRef { dc_id: dc_id.clone(), vmid, kind, uid, rtime: row.rtime.filter(|r| *r > 0) }, row))
            })
            .collect();
        // Conflicting locators (for example during migration) cannot authorize config reads,
        // attribution or links for either row. A partial list cannot prune claims.
        if !ambiguous.is_empty() {
            guests.retain(|(target, _)| !ambiguous.contains(&target.vmid));
        }
        let restricted = partial
            || status.is_none()
            || !rows.iter().any(|r| r.kind.as_deref() == Some("node"))
            || guests.iter().any(|(_, row)| row.template != Some(1) && !row.pool.as_deref().is_some_and(valid_pool));
        let nodes = if enabled { nodes(&rows, &members, restricted) } else { Vec::new() };
        let storage = async {
            if enabled {
                self.storage.read(&reads, &rows, &nodes, now).await
            } else {
                Vec::new()
            }
        };
        let project = async {
            self.configs.refresh(&reads, &guests, pool, now).await;
            let (sandboxes, mut infrastructure) = project_guests(guests, &self.configs, pool, &self.policy, &mut self.history, now);
            let backups_at_ms = self.backups.read(&reads, &mut infrastructure, now).await;
            (sandboxes, infrastructure, backups_at_ms)
        };
        let ((sandboxes, infrastructure, backups_at_ms), storage) = tokio::join!(project, storage);
        if enabled {
            self.inventory = Some(ProxmoxInventory {
                dc_id,
                cluster_id: self.cluster_id.clone(),
                name: status.and_then(|s| s.name.clone()).filter(|n| identifier(n)),
                clustered: status.map(|_| cluster.is_some()),
                quorate: cluster.and_then(|c| c.quorate),
                resources_at_ms: now,
                status_at_ms: status.map(|_| now),
                mapping_at_ms: self.storage.mapping_at(),
                backups_at_ms,
                restricted,
                nodes,
                storage,
                guests: infrastructure,
            });
        }
        self.limited = reads.limited.into_inner().unwrap_or_default();
        Ok(ListedSandboxes { sandboxes, partial })
    }
}
