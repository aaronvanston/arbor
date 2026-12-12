//! Storage telemetry is separate from the guest list. A slow or inaccessible store must not
//! turn missing readings into zero capacity or block this round indefinitely.
use super::*;
use std::collections::BTreeMap;

#[derive(Clone, Deserialize)]
struct Mapping {
    storage: String,
    vgname: String,
    thinpool: String,
}
#[derive(Clone, Deserialize)]
struct Thin {
    vg: String,
    lv: String,
    used: Option<f64>,
    lv_size: Option<f64>,
    metadata_used: Option<f64>,
    metadata_size: Option<f64>,
}
#[derive(Clone, Deserialize)]
struct Detail {
    storage: String,
    #[serde(rename = "type")]
    backend: Option<String>,
    #[serde(default, deserialize_with = "flag")]
    enabled: Option<bool>,
    #[serde(default, deserialize_with = "flag")]
    active: Option<bool>,
    #[serde(default, deserialize_with = "flag")]
    shared: Option<bool>,
    used: Option<f64>,
    avail: Option<f64>,
    total: Option<f64>,
}

#[derive(Default, Clone)]
struct NodeStorage {
    thin: Option<(i64, Vec<Thin>)>,
    details: Option<(i64, Vec<Detail>)>,
    attempted: i64,
    detail_attempt: i64,
}
#[derive(Default, Clone)]
pub(super) struct Stores {
    mapping: Option<(i64, Vec<Mapping>)>,
    mapping_attempt: Option<i64>,
    nodes: BTreeMap<String, NodeStorage>,
}

fn ratio(used: Option<f64>, total: Option<f64>) -> Option<f64> {
    Some(used.filter(|u| *u >= 0.)? / total.filter(|t| *t > 0.)?)
}

impl Stores {
    pub fn mapping_at(&self) -> Option<i64> {
        self.mapping.as_ref().map(|(at, _)| *at)
    }

    pub async fn read(&mut self, api: &Reads<'_>, resources: &[WireResource], nodes: &[ProxmoxNode], now: i64) -> Vec<ProxmoxStorage> {
        let rows: Vec<_> = resources.iter().filter(|r| r.kind.as_deref() == Some("storage")).collect();
        let online = |name: &str| nodes.iter().any(|n| n.name == name && n.online == Some(true));
        self.nodes.retain(|name, _| online(name));
        if api.available() && self.mapping_attempt.is_none_or(|at| now - at + 5_000 >= 30 * MINUTE) {
            self.mapping_attempt = Some(now);
            self.mapping = api.optional::<Vec<Mapping>>("/storage?type=lvmthin").await.map(|rows| (now, rows));
        }
        let mut due: Vec<_> = nodes
            .iter()
            .filter(|n| n.online == Some(true))
            .filter_map(|n| {
                let at = self.nodes.entry(n.name.clone()).or_default().attempted;
                (at == 0 || now - at + 5_000 >= 5 * MINUTE).then_some((at, n.name.as_str()))
            })
            .collect();
        due.sort_unstable();
        for (_, node) in due.into_iter().take(4) {
            if !api.available() {
                break;
            }
            let cache = self.nodes.entry(node.to_string()).or_default();
            cache.attempted = now;
            cache.thin = api.optional::<Vec<Thin>>(&format!("/nodes/{node}/disks/lvmthin")).await.map(|rows| (now, rows));
            // Listing detailed status can activate a store. Don't probe known outages. PVE also
            // reports "unknown", which isn't an outage; check that only at the slower cadence.
            let on_node = || rows.iter().filter(|row| row.node.as_deref() == Some(node));
            let unavailable = on_node().any(|r| matches!(r.status.as_deref(), Some("unavailable" | "inactive")));
            let uncertain = on_node().any(|r| r.status.as_deref() == Some("unknown"))
                || cache.details.as_ref().is_some_and(|(_, stores)| stores.iter().any(|d| d.active == Some(false)));
            if !unavailable && api.available() && (!uncertain || now - cache.detail_attempt + 5_000 >= 10 * MINUTE) {
                cache.detail_attempt = now;
                cache.details = api.optional::<Vec<Detail>>(&format!("/nodes/{node}/storage")).await.map(|rows| (now, rows));
            }
        }
        let mut stores: BTreeMap<(String, Option<String>), ProxmoxStorage> = BTreeMap::new();
        for (node, cache) in &self.nodes {
            let details = cache.details.as_ref().filter(|(at, _)| now - at <= 11 * MINUTE);
            let mut entries: BTreeMap<&str, Option<&WireResource>> = BTreeMap::new();
            if let Some((_, details)) = details {
                for detail in details {
                    entries.insert(&detail.storage, None);
                }
            }
            for row in rows.iter().filter(|r| r.node.as_ref() == Some(node)) {
                if let Some(name) = &row.storage {
                    entries.insert(name, Some(row));
                }
            }
            for (name, row) in entries.into_iter().filter(|(name, _)| identifier(name)) {
                let detail = details.and_then(|(_, rows)| rows.iter().find(|d| d.storage == name));
                let shared = row.and_then(|r| r.shared).or_else(|| detail?.shared);
                let backend = row.and_then(|r| r.plugintype.clone()).or_else(|| detail?.backend.clone()).filter(|s| identifier(s));
                let detail_at = detail.and_then(|_| details.map(|(at, _)| *at));
                let reported = match row.and_then(|r| r.status.as_deref()) {
                    Some("available" | "active") => Some(true),
                    Some("unavailable" | "inactive") => Some(false),
                    _ => None,
                };
                let (active, status_at_ms) = match (reported, detail.and_then(|d| d.active)) {
                    (Some(false), _) => (Some(false), Some(now)),
                    (_, Some(false)) => (Some(false), detail_at),
                    (Some(true), _) => (Some(true), Some(now)),
                    (None, value) => (value, detail_at),
                };
                let mut used = None;
                let mut total = None;
                let mut available = None;
                let mut space_at_ms = None;
                if active == Some(true) {
                    // Reserved blocks can make PVE's actual available space smaller than total
                    // minus used. Keep the detail's own clock when it supplies the free bytes.
                    let current = row.filter(|_| reported == Some(true)).and_then(|r| r.disk.zip(r.maxdisk));
                    if let Some(detail) = detail.filter(|d| d.active == Some(true) && d.avail.is_some() && d.total.is_some()) {
                        used = detail.used.filter(|n| *n >= 0.);
                        total = detail.total.filter(|n| *n > 0.);
                        available = detail.avail.filter(|n| *n >= 0. && total.is_some_and(|max| *n <= max));
                        space_at_ms = detail_at;
                    } else if let Some((bytes, max)) = current.filter(|(bytes, max)| *bytes >= 0. && *max > 0. && bytes <= max) {
                        used = Some(bytes);
                        total = Some(max);
                        available = Some(max - bytes);
                        space_at_ms = Some(now);
                    }
                }
                let mut store = ProxmoxStorage {
                    name: name.to_string(),
                    nodes: vec![node.clone()],
                    read_node: (active == Some(true) && detail.is_some_and(|d| d.active == Some(true) && d.enabled == Some(true)))
                        .then(|| node.clone()),
                    unavailable_nodes: if active == Some(false) { vec![node.clone()] } else { Vec::new() },
                    shared,
                    active,
                    backend,
                    enabled: detail.and_then(|d| d.enabled),
                    used,
                    total,
                    available,
                    status_at_ms,
                    space_at_ms,
                    ..Default::default()
                };
                if let Some(mapping) = self.mapping.as_ref().and_then(|(_, mappings)| mappings.iter().find(|m| m.storage == name)) {
                    if let Some((at, thin)) = cache.thin.as_ref().filter(|(at, _)| now - at < 10 * MINUTE) {
                        if let Some(pool) = thin.iter().find(|t| t.vg == mapping.vgname && t.lv == mapping.thinpool) {
                            store.data = ratio(pool.used, pool.lv_size);
                            store.metadata = ratio(pool.metadata_used, pool.metadata_size);
                            store.thin_at_ms = Some(*at);
                        }
                    }
                }
                let key = (name.to_string(), (shared != Some(true)).then(|| node.clone()));
                // A shared capacity is not additive. Show a failing member ahead of a good one.
                if let Some(mut previous) = stores.remove(&key) {
                    let rank = |s: &ProxmoxStorage| (s.active != Some(false), s.active.is_some(), s.available.is_none());
                    if rank(&previous) <= rank(&store) {
                        std::mem::swap(&mut previous, &mut store);
                    }
                    if store.read_node.is_none() {
                        store.read_node = previous.read_node;
                    }
                    store.unavailable_nodes.extend(previous.unavailable_nodes);
                    store.unavailable_nodes.sort();
                    store.nodes.extend(previous.nodes);
                    store.nodes.sort();
                }
                stores.insert(key, store);
            }
        }
        stores.into_values().collect()
    }
}
