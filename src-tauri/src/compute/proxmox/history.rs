//! RRD history belongs to Proxmox. Read it on demand, outside the minute snapshot and alert loop.
use super::*;
use crate::compute::{now_ms, retry_after_ms, ComputeHttp, ComputeProviderStatus, ComputeState, Connection, Live, ProviderApi};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use ts_rs::TS;

#[derive(Clone, Copy, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProxmoxPeriod {
    Hour,
    Day,
    Week,
    Month,
}

impl ProxmoxPeriod {
    fn query(self) -> &'static str {
        match self {
            Self::Hour => "rrddata?timeframe=hour&cf=AVERAGE",
            Self::Day => "rrddata?timeframe=day&cf=AVERAGE",
            Self::Week => "rrddata?timeframe=week&cf=AVERAGE",
            Self::Month => "rrddata?timeframe=month&cf=AVERAGE",
        }
    }
}

pub(super) fn allowed_query(query: &str) -> bool {
    use ProxmoxPeriod::*;
    [Hour, Day, Week, Month].iter().any(|p| p.query() == query)
}

#[derive(Deserialize)]
struct Rrd {
    time: i64,
    cpu: Option<f64>,
    maxcpu: Option<f64>,
    memused: Option<f64>,
    iowait: Option<f64>,
    netin: Option<f64>,
    netout: Option<f64>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProxmoxSample {
    #[ts(type = "number")]
    pub at_ms: i64,
    pub cpu: Option<f64>,
    pub used_ram: Option<f64>,
    pub io_wait: Option<f64>,
    pub received: Option<f64>,
    pub sent: Option<f64>,
}

type Timeline = BTreeMap<i64, Rrd>;
// PVE's densest day and month ranges have 1,440 buckets. Bound the combined response, too.
const MAX_POINTS: usize = 2048;

// Require evidence at exactly the same time on every node, independently for each metric.
// A missing host mustn't look like the workload suddenly halved.
fn combine(timelines: &[Timeline]) -> Option<Vec<ProxmoxSample>> {
    let times: BTreeSet<_> = timelines.iter().flat_map(|s| s.keys().copied()).collect();
    if times.len() > MAX_POINTS {
        return None;
    }
    Some(
        times
            .into_iter()
            .map(|at_ms| {
                let sum = |field: fn(&Rrd) -> Option<f64>| -> Option<f64> {
                    timelines
                        .iter()
                        .map(|s| field(s.get(&at_ms)?).filter(|n| *n >= 0.))
                        .sum::<Option<f64>>()
                        .filter(|n| n.is_finite())
                };
                let cpus = sum(|r| r.maxcpu.filter(|n| *n > 0.));
                let weighted = |field: fn(&Rrd) -> Option<f64>| -> Option<f64> {
                    if let [one] = timelines {
                        return field(one.get(&at_ms)?).filter(|n| (0.0..=1.0).contains(n));
                    }
                    let total = cpus?;
                    timelines
                        .iter()
                        .map(|s| {
                            let r = s.get(&at_ms)?;
                            Some(field(r).filter(|n| (0.0..=1.0).contains(n))? * r.maxcpu? / total)
                        })
                        .sum()
                };
                ProxmoxSample {
                    at_ms,
                    cpu: weighted(|r| r.cpu),
                    used_ram: sum(|r| r.memused),
                    io_wait: weighted(|r| r.iowait),
                    received: sum(|r| r.netin),
                    sent: sum(|r| r.netout),
                }
            })
            .collect(),
    )
}

#[derive(PartialEq)]
struct Scope {
    key: ComputeKey,
    cluster_id: Option<String>,
    nodes: Vec<String>,
}

fn scope(live: &Live, node: Option<&str>) -> Option<Scope> {
    let observer = live.cache.proxmox.as_ref()?;
    let inventory = observer.inventory.as_ref()?;
    if !observer.policy.enabled
        || live.status != ComputeProviderStatus::Ok
        || !live.due(now_ms(), true)
        || (node.is_none() && (inventory.restricted || inventory.nodes.iter().any(|n| n.online.is_none())))
    {
        return None;
    }
    let nodes: Vec<_> = inventory
        .nodes
        .iter()
        .filter(|n| n.online == Some(true) && node.is_none_or(|wanted| wanted == n.name))
        .map(|n| n.name.clone())
        .collect();
    // Never silently truncate a large cluster. Individual nodes are still available.
    if nodes.is_empty() || nodes.len() > 64 {
        return None;
    }
    Some(Scope {
        key: live.key.clone(),
        cluster_id: observer.cluster_id.clone(),
        nodes,
    })
}

async fn fetch(reads: &Reads<'_>, scope: &Scope, period: ProxmoxPeriod) -> Option<Vec<ProxmoxSample>> {
    if let Some(expected) = &scope.cluster_id {
        let members = reads.optional::<Vec<inventory::Member>>("/cluster/status").await?;
        if inventory::identity(&members)?.cluster_id.as_ref() != Some(expected) {
            return None;
        }
    }
    let paths: Vec<_> = scope
        .nodes
        .iter()
        .map(|name| format!("/nodes/{name}/{}", period.query()))
        .collect();
    let mut requests = futures_util::stream::iter(paths.into_iter().map(|path| async move {
        let rows = reads.optional::<Vec<Rrd>>(&path).await?;
        if rows.len() > MAX_POINTS {
            return None;
        }
        let mut timeline = Timeline::new();
        for row in rows {
            if timeline.insert(milliseconds(Some(row.time))?, row).is_some() {
                return None;
            }
        }
        Some(timeline)
    }))
    .buffer_unordered(4);
    let mut timelines = Vec::new();
    while let Some(result) = requests.next().await {
        timelines.push(result?);
    }
    combine(&timelines)
}

pub(in crate::compute) async fn read(
    state: &ComputeState,
    http: &dyn ComputeHttp,
    dc_id: String,
    node: Option<&str>,
    period: ProxmoxPeriod,
) -> Result<Vec<ProxmoxSample>, String> {
    let id = Connection::Dc(dc_id);
    let unavailable = "History is unavailable for these nodes.";
    let selected = state
        .lock()
        .providers
        .get(&id)
        .and_then(|live| scope(live, node))
        .ok_or(unavailable)?;
    let api = ProviderApi::new(&Proxmox, &selected.key, http);
    let reads = Reads {
        api: &api,
        deadline: tokio::time::Instant::now() + Duration::from_secs(8),
        limited: Mutex::new(None),
        slots: tokio::sync::Semaphore::new(4),
    };
    let samples = fetch(&reads, &selected, period).await;
    let mut inner = state.lock();
    let live = inner.providers.get_mut(&id).ok_or(unavailable)?;
    if let Some(ComputeFailure::RateLimited { retry_after_secs }) = reads.limited.into_inner().unwrap_or_default() {
        live.rate_limited_until_ms = live.rate_limited_until_ms.max(now_ms() + retry_after_ms(retry_after_secs));
    }
    // Edits, failover and a change in membership can all race an open dashboard.
    if scope(live, node).as_ref() != Some(&selected) {
        return Err(unavailable.into());
    }
    samples.ok_or_else(|| unavailable.into())
}
