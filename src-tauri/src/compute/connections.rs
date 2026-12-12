//! A connection is the unit of scheduling, caching and attribution, not a sidebar provider.
use super::*;
use files::{Datacenter, Endpoint};
use proxmox::{ProxmoxChange, ProxmoxDatacenter};

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub(super) enum Connection {
    Boat,
    Dc(String),
}

impl Connection {
    pub fn provider(&self) -> ComputeProviderId {
        match self {
            Self::Boat => ComputeProviderId::Boat,
            Self::Dc(_) => ComputeProviderId::Proxmox,
        }
    }

    pub fn sandbox(provider: ComputeProviderId, id: &str) -> Option<Self> {
        match provider {
            ComputeProviderId::Boat => Some(Self::Boat),
            ComputeProviderId::Proxmox => Some(Self::Dc(proxmox::locator(id)?.0?.into())),
        }
    }
}

impl Live {
    pub(super) fn datacenter(dc: Datacenter, policy: ProxmoxMonitoring) -> Self {
        let mut live = Self::new(dc.endpoints[0].key.clone());
        live.cache.proxmox = Some(Box::new(proxmox::Observer::new(&dc, policy)));
        live.dc = Some(dc);
        live
    }

    pub(super) fn summary(&self) -> Option<ProxmoxDatacenter> {
        let dc = self.dc.as_ref()?;
        let observer = self.cache.proxmox.as_ref()?;
        Some(ProxmoxDatacenter {
            dc_id: dc.dc_id.clone(),
            name: dc.name.clone(),
            endpoint_ids: dc.endpoints.iter().map(|e| e.id.clone()).collect(),
            endpoint_labels: dc.endpoints.iter().filter_map(|e| Some((e.id.clone(), e.label.clone()?))).collect(),
            active_endpoint: dc.endpoints.iter().find(|e| e.key == self.key)?.id.clone(),
            conflict: observer.conflict,
            identity_confirmed: dc.cluster_id.is_some(),
            status: self.status,
            attempted_at_ms: self.attempted_at_ms,
            checked_at_ms: self.checked_at_ms,
            list_partial: self.list_partial,
            monitoring: observer.policy.clone(),
            inventory: observer.inventory.clone(),
        })
    }

    pub(super) fn endpoints(&self) -> Vec<ComputeKey> {
        let mut keys = vec![self.key.clone()];
        if let Some(dc) = &self.dc {
            keys.extend(dc.endpoints.iter().filter(|e| e.key != self.key).map(|e| e.key.clone()));
        }
        keys
    }
}

pub(super) async fn read_connection(
    provider: &dyn ComputeProvider,
    keys: &[ComputeKey],
    http: &dyn ComputeHttp,
    read_at: &HashMap<String, i64>,
    cache: &mut ProviderCache,
) -> (ComputeKey, ProviderRead) {
    // Bound total failover latency, not just each HTTP request; a dead cluster with many
    // alternates cannot hold the next scheduler tick hostage.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    for (i, key) in keys.iter().enumerate() {
        if i > 0 {
            if let Some(observer) = &mut cache.proxmox {
                observer.reset_backup_access();
            }
        }
        let api = ProviderApi::new(provider, key, http);
        let read = if provider.id() == ComputeProviderId::Boat {
            read_provider(provider, &api, read_at, cache).await
        } else {
            tokio::time::timeout_at(deadline, read_provider(provider, &api, read_at, cache)).await.unwrap_or(ProviderRead {
                list: Err(ComputeFailure::Unreachable),
                limits: None,
                key: None,
                loads: vec![],
            })
        };
        // Rate limits belong to the DC. Don't evade them via another management endpoint.
        if tokio::time::Instant::now() >= deadline
            || i + 1 == keys.len()
            || matches!(read.list, Ok(_) | Err(ComputeFailure::RateLimited { .. }))
            || cache.proxmox.as_ref().is_some_and(|o| o.conflict)
        {
            return (key.clone(), read);
        }
    }
    unreachable!("every connection has a primary endpoint")
}

impl Inner {
    pub(super) fn snapshot(&self, now: i64) -> ComputeSnapshot {
        let mut providers = Vec::new();
        for &source in PROVIDERS {
            let mut parts = self
                .providers
                .iter()
                .filter(|(id, _)| id.provider() == source.id())
                .map(|(_, live)| provider_snapshot(source, live, now));
            let Some(mut total) = parts.next() else { continue };
            for part in parts {
                use ComputeProviderStatus::{LimitsNeedScope, Ok, RateLimited, Refused, Unreachable};
                // Keep the overview banner until at least one datacenter can list guests.
                total.status = match (total.status, part.status) {
                    (Ok | LimitsNeedScope, _) | (_, Ok | LimitsNeedScope) => Ok,
                    (Refused, _) | (_, Refused) => Refused,
                    (Unreachable, _) | (_, Unreachable) => Unreachable,
                    (RateLimited, RateLimited) => RateLimited,
                };
                total.checked_at_ms = total.checked_at_ms.max(part.checked_at_ms);
                total.list_partial |= part.list_partial;
                total.datacenters.extend(part.datacenters);
                total.sandboxes.extend(part.sandboxes);
                if let Some(limit) = part.limits.into_iter().next() {
                    if let Some(existing) = total.limits.first_mut() {
                        existing.used += limit.used;
                    } else {
                        total.limits.push(limit);
                    }
                }
            }
            providers.push(total);
        }
        ComputeSnapshot { providers }
    }

    pub(super) fn resolve(&self, provider: ComputeProviderId, id: &str, now: i64) -> Result<String, String> {
        if provider == ComputeProviderId::Boat {
            return Ok(id.to_owned());
        }
        let (namespace, vmid) = proxmox::locator(id).ok_or("Use pve:<dc-id>:<vmid>.")?;
        let dcs: Vec<_> = self.providers.values().filter_map(|live| Some((live.dc.as_ref()?, live))).collect();
        let ambiguous = "Ambiguous Proxmox sandbox. Use pve:<dc-id>:<vmid> from get_compute.";
        let dc = if let Some(namespace) = namespace {
            dcs.iter().find(|(dc, _)| dc.dc_id == namespace).ok_or("This datacenter isn't connected.")?.0
        } else if let [(dc, _)] = dcs.as_slice() {
            dc
        } else {
            // A stale or incomplete namespace cannot prove the absence of a second owner.
            if dcs.iter().any(|(_, live)| {
                live.status != ComputeProviderStatus::Ok
                    || live.checked_at_ms.is_none_or(|at| at > now || now - at > 150_000)
                    || live.list_partial
                    || live.cache.incomplete()
            }) {
                return Err(ambiguous.into());
            }
            let mut owners = dcs.iter().filter(|(_, live)| live.cache.proxmox.as_ref().is_some_and(|o| o.seen.contains(&vmid)));
            let first = owners.next().ok_or(ambiguous)?.0;
            if owners.next().is_some() {
                return Err(ambiguous.into());
            }
            first
        };
        Ok(format!("pve:{}:{vmid}", dc.dc_id))
    }
}

pub(super) fn policy_for(saved: &SavedMonitoring, dc: &Datacenter) -> ProxmoxMonitoring {
    if let Some(policy) = saved.datacenters.get(&dc.dc_id) {
        if proxmox::Proxmox.key_scope(&dc.endpoints[0].key).is_some_and(|pool| policy.valid(&pool)) {
            return policy.clone();
        }
    } else if dc.migrated {
        return saved.clone().for_key(&dc.endpoints[0].key);
    }
    ProxmoxMonitoring::default()
}

fn missing() -> CommandError {
    CommandError::changed("The connection changed. Check the datacenter and try again.")
}

pub(super) fn validate_identity(dcs: &[Datacenter], current: Option<&Datacenter>, observed: &str) -> Result<(), CommandError> {
    if current.is_some_and(|dc| dc.cluster_id.as_deref().is_some_and(|id| id != observed)) {
        return Err(CommandError::changed("The cluster ID changed. Disconnect this endpoint and add it to the correct datacenter."));
    }
    if dcs.iter().filter(|d| !current.is_some_and(|c| c.dc_id == d.dc_id)).any(|d| d.cluster_id.as_deref() == Some(observed)) {
        return Err(CommandError::changed("This cluster is already connected. Add an alternate endpoint instead."));
    }
    Ok(())
}

// Pin a migrated endpoint on its first successful identity read. A failed save must not publish
// rows that might be associated with a different namespace on the next launch.
pub(super) async fn pin(dc_id: String, cluster: String) -> Result<(), String> {
    blocking(move || {
        files::update_secrets(&files::secrets_path()?, |file| {
            if file.datacenters.iter().any(|d| d.cluster_id.as_ref() == Some(&cluster) && d.dc_id != dc_id) {
                return Err("This cluster is already connected.".into());
            }
            let dc = file.datacenters.iter_mut().find(|d| d.dc_id == dc_id).ok_or("Datacenter disconnected.")?;
            dc.cluster_id = Some(cluster);
            Ok(())
        })
    })
    .await
}

fn display_name(input: &str) -> Result<String, CommandError> {
    let name = input.trim();
    if !files::valid_display_name(name) {
        return Err(CommandError::failed("Use a short name with letters, numbers, spaces, dashes or underscores."));
    }
    Ok(name.to_owned())
}

pub(super) async fn configure(
    app: tauri::AppHandle,
    change: ProxmoxChange,
    key: Option<String>,
) -> Result<ComputeSnapshot, CommandError> {
    let state = app.state::<ComputeState>();
    let round = state.rounds.lock().await;
    let dcs: Vec<_> = state.lock().providers.values().filter_map(|l| l.dc.clone()).collect();
    let old = match &change {
        ProxmoxChange::Add { .. } => None,
        ProxmoxChange::Alternate { dc_id, .. }
        | ProxmoxChange::Rename { dc_id, .. }
        | ProxmoxChange::Replace { dc_id, .. }
        | ProxmoxChange::Check { dc_id, .. }
        | ProxmoxChange::Disconnect { dc_id, .. } => Some(dcs.iter().find(|d| d.dc_id == *dc_id).ok_or_else(missing)?),
    };
    let mut dc = if let Some(old) = old {
        old.clone()
    } else {
        let ProxmoxChange::Add { name } = &change else { return Err(missing()) };
        Datacenter { dc_id: files::opaque_id()?, name: display_name(name)?, cluster_id: None, endpoints: vec![], migrated: false }
    };
    let id = Connection::Dc(dc.dc_id.clone());
    if let ProxmoxChange::Rename { name, .. } = &change {
        dc.name = display_name(name)?;
    } else if let ProxmoxChange::Disconnect { endpoint_id, .. } = &change {
        let count = dc.endpoints.len();
        dc.endpoints.retain(|e| endpoint_id.as_ref().is_some_and(|id| e.id != *id));
        if dc.endpoints.len() == count {
            return Err(missing());
        }
    } else {
        if state.lock().providers.get(&id).is_some_and(|l| l.rate_limited_until_ms > now_ms()) {
            return Err(connect_error("Proxmox", ComputeFailure::RateLimited { retry_after_secs: None }));
        }
        let label = match &change {
            ProxmoxChange::Alternate { label, .. } => {
                if dc.cluster_id.is_none() {
                    return Err(CommandError::changed("Wait for the datacenter to confirm its cluster ID first."));
                }
                label.as_deref().map(display_name).transpose()?
            }
            _ => None,
        };
        let key = match &change {
            ProxmoxChange::Check { endpoint_id, .. } =>
                dc.endpoints.iter().find(|e| e.id == *endpoint_id).ok_or_else(missing)?.key.clone(),
            ProxmoxChange::Alternate { reuse_token: true, .. } =>
                proxmox::reuse_token(&key.ok_or_else(missing)?, &dc.endpoints[0].key)?,
            _ => ComputeKey::new(&key.ok_or_else(missing)?),
        };
        let source = &proxmox::Proxmox;
        check_key_shape(&key)?;
        source.check_key(&key)?;
        let http = http_for(&app)?;
        let api = ProviderApi::new(source, &key, &http);
        let monitored = state.lock().providers.get(&id).and_then(|l| l.cache.monitoring()).is_some_and(|p| p.enabled);
        let result = proxmox::check_identity(&api, monitored).await;
        if let Err(ComputeFailure::RateLimited { retry_after_secs }) = result {
            if let Some(live) = state.lock().providers.get_mut(&id) {
                live.rate_limited_until_ms = now_ms() + retry_after_ms(retry_after_secs);
            }
        }
        let (cluster, partial) = result
            .map_err(|e| match e {
                ComputeFailure::Forbidden => CommandError::failed("Partial visibility. Allow this key to list resources."),
                other => connect_error("Proxmox", other),
            })?
            .ok_or_else(|| CommandError::failed("Partial visibility. Allow this key to read the cluster ID."))?;
        if let Err(failure) = validate_identity(&dcs, old, &cluster) {
            if matches!(change, ProxmoxChange::Check { .. }) {
                if let Some(live) = state.lock().providers.get_mut(&id) {
                    if let Some(o) = &mut live.cache.proxmox {
                        o.conflict = true;
                    }
                    live.status = ComputeProviderStatus::Unreachable;
                }
                emit_snapshot(&app);
            }
            return Err(failure);
        }
        if matches!(change, ProxmoxChange::Check { .. }) {
            if partial {
                return Err(CommandError::failed("Partial visibility. Check the key’s node and pool audit permissions."));
            }
            return Ok(state.snapshot(now_ms()));
        }
        // A migrated key may have expired before identity was pinned. Allow a rotation
        // on the same origin, never an alternate or a server change on faith.
        let rotation = matches!(change, ProxmoxChange::Replace { .. })
            && dc.endpoints.first().is_some_and(|e| source.api_base_for_key(&e.key) == source.api_base_for_key(&key));
        if !rotation && (old.is_some() && dc.cluster_id.is_none() || old.is_none() && dcs.iter().any(|d| d.cluster_id.is_none())) {
            return Err(CommandError::changed("Wait for the existing datacenter to confirm its cluster ID first."));
        }
        if dc.endpoints.first().is_some_and(|e| source.key_scope(&e.key) != source.key_scope(&key)) {
            return Err(CommandError::failed("Use the same sandbox pool for every endpoint in this datacenter."));
        }
        dc.cluster_id = Some(cluster);
        if let ProxmoxChange::Replace { endpoint_id, .. } = &change {
            dc.endpoints.iter_mut().find(|e| e.id == *endpoint_id).ok_or_else(missing)?.key = key;
        } else {
            if dc.endpoints.len() >= 8 {
                return Err(CommandError::failed("Use up to eight endpoints per datacenter."));
            }
            dc.endpoints.push(Endpoint { id: files::opaque_id()?, label, key });
        }
        for (i, endpoint) in dc.endpoints.iter().enumerate() {
            if dc.endpoints[..i].iter().any(|e| source.api_base_for_key(&e.key) == source.api_base_for_key(&endpoint.key)) {
                return Err(CommandError::changed("This endpoint is already connected. Replace its credentials instead."));
            }
        }
    }
    let saved = dc.clone();
    blocking(move || {
        files::update_secrets(&files::secrets_path()?, |file| {
            file.datacenters.retain(|d| d.dc_id != saved.dc_id);
            if !saved.endpoints.is_empty() {
                file.datacenters.push(saved);
            }
            Ok(())
        })
    })
    .await?;
    if matches!(change, ProxmoxChange::Rename { .. }) {
        // Local edits must not clear an identity conflict or wake the scheduler.
        state.lock().providers.get_mut(&id).and_then(|live| live.dc.as_mut()).ok_or_else(missing)?.name = dc.name;
        emit_snapshot(&app);
        return Ok(state.snapshot(now_ms()));
    }
    if dc.endpoints.is_empty() {
        state.lock().providers.remove(&id);
        emit_snapshot(&app);
    } else {
        let policy = policy_for(&app.state::<crate::GuiConfigState>().snapshot()?.proxmox_monitoring, &dc);
        let mut inner = state.lock();
        if let Some(live) = inner.providers.get_mut(&id) {
            if !dc.endpoints.iter().any(|e| e.key == live.key) {
                live.key = dc.endpoints[0].key.clone();
                if let Some(o) = &mut live.cache.proxmox {
                    o.reset_backup_access();
                }
            }
            if let Some(o) = &mut live.cache.proxmox {
                o.cluster_id.clone_from(&dc.cluster_id);
                o.conflict = false;
            }
            live.dc = Some(dc);
        } else {
            inner.providers.insert(id.clone(), Live::datacenter(dc, policy));
        }
    }
    drop(round);
    run_scope(&app, RoundKind::Connect, Some(id)).await;
    state.wake.notify_one();
    Ok(state.snapshot(now_ms()))
}

impl ComputeClaim {
    pub(super) fn matches(&self, sandbox: &ListedSandbox) -> bool {
        if self.sandbox_id != sandbox.id {
            return false;
        }
        if self.provider != ComputeProviderId::Proxmox {
            return true;
        }
        let Some(target) = &sandbox.proxmox_guest else { return false };
        if self.guest.as_ref().is_some_and(|bound| bound != target) {
            return false;
        }
        // Registration alone cannot distinguish two successive leases of one warm guest.
        if sandbox.ttl_unknown {
            return false;
        }
        let lease = sandbox.created_at_ms;
        if let Some(created) = self.lease_ms {
            return lease == created;
        }
        // A link can arrive before discovery (including a just-claimed standby). A later
        // registration or lease can never belong to that link. No evidence is not a match.
        lease <= self.linked_at_ms && target.rtime.is_none_or(|at| at <= self.linked_at_ms)
    }

    pub(super) fn bind(&mut self, sandbox: &ListedSandbox) {
        self.guest.clone_from(&sandbox.proxmox_guest);
        self.lease_ms = (!sandbox.ttl_unknown).then_some(sandbox.created_at_ms);
    }
}

pub(super) fn reconcile(claims: &mut Vec<ComputeClaim>, dc_id: &str, sandboxes: &[ListedSandbox], now: i64) -> bool {
    let listed: HashMap<_, _> = sandboxes.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut changed = false;
    claims.retain_mut(|claim| {
        if claim.provider != ComputeProviderId::Proxmox
            || proxmox::locator(&claim.sandbox_id).and_then(|p| p.0) != Some(dc_id)
            || claim.linked_at_ms > now
        {
            return true;
        }
        let keep = if let Some(sandbox) = listed.get(claim.sandbox_id.as_str()) {
            if claim.matches(sandbox) {
                if claim.guest.is_none() || (claim.lease_ms.is_none() && !sandbox.ttl_unknown) {
                    claim.bind(sandbox);
                    changed = true;
                }
                true
            } else {
                // A missing config isn't proof of a new lease. Withhold, but don't erase the link.
                let target = sandbox.proxmox_guest.as_ref();
                let replaced = claim.guest.as_ref().zip(target).is_some_and(|(a, b)| {
                    a.kind != b.kind
                        || a.uid.as_ref().zip(b.uid.as_ref()).is_some_and(|(x, y)| x != y)
                        || a.rtime.zip(b.rtime).is_some_and(|(x, y)| x != y)
                });
                !replaced && (sandbox.ttl_unknown || target.is_some_and(|t| t.uid.is_none() || t.rtime.is_none()))
            }
        } else {
            now - claim.linked_at_ms < CLAIM_GRACE_MS
        };
        changed |= !keep;
        keep
    });
    changed
}
