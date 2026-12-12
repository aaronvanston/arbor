//! An enabled job with an included volume is coverage, not proof of a successful backup. Never
//! infer a negative from a partial scan, and never carry coverage across a guest replacement.
use super::*;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Clone, Deserialize)]
struct Job {
    id: String,
    storage: Option<String>,
    #[serde(rename = "next-run")]
    next: Option<i64>,
    #[serde(default, rename = "schedule", deserialize_with = "daily")]
    daily: bool,
    #[serde(deserialize_with = "flag")]
    enabled: Option<bool>,
}
#[derive(Deserialize)]
struct Tree {
    children: Vec<Guest>,
}
#[derive(Deserialize)]
struct Guest {
    id: u32,
    #[serde(rename = "type")]
    kind: String,
    children: Option<Vec<Volume>>,
}
#[derive(Deserialize)]
struct Volume {
    #[serde(deserialize_with = "flag")]
    included: Option<bool>,
}

// PVE silently removes inaccessible volumes from a successful listing. Only these
// three privileges affect backup visibility. Discard the path map after reducing it
// to allowed (guest, store) pairs for the current coverage scan.
#[derive(Deserialize)]
struct Privileges {
    #[serde(default, rename = "Datastore.Allocate", deserialize_with = "flag")]
    allocate: Option<bool>,
    #[serde(default, rename = "Datastore.AllocateSpace", deserialize_with = "flag")]
    space: Option<bool>,
    #[serde(default, rename = "VM.Backup", deserialize_with = "flag")]
    backup: Option<bool>,
}

#[derive(Deserialize)]
struct Permissions(HashMap<String, Privileges>);

impl Permissions {
    fn can_list(&self, id: u32, store: &str) -> bool {
        let granted = |parent: &str, path: String, privilege: fn(&Privileges) -> Option<bool>| {
            [path.as_str(), parent, "/"].into_iter().find_map(|p| self.0.get(p).and_then(privilege)) == Some(true)
        };
        granted("/storage", format!("/storage/{store}"), |p| p.allocate)
            || (granted("/storage", format!("/storage/{store}"), |p| p.space)
                && granted("/vms", format!("/vms/{id}"), |p| p.backup))
    }
}

#[derive(Default, Clone)]
pub(super) struct Coverage {
    services: Vec<ProxmoxGuestRef>,
    attempted: Option<i64>,
    pending: VecDeque<Job>,
    policies: HashMap<u32, Vec<Job>>,
    tasks: BTreeMap<String, TaskRead>,
    allowed: HashSet<(u32, String)>,
    archives: HashMap<(u32, String), ArchiveRead>,
    expected: HashMap<(u32, String), (Option<i64>, Option<i64>)>,
    covered: HashSet<u32>,
    complete: Option<i64>,
}

impl Coverage {
    pub async fn read(&mut self, api: &Reads<'_>, guests: &mut [ProxmoxGuest], now: i64) -> Option<i64> {
        let services: Vec<_> = guests.iter().filter(|g| g.role == ProxmoxRole::Service).map(|g| g.target.clone()).collect();
        if services != self.services {
            *self = Self { services, ..Default::default() };
        }
        if self.services.is_empty() {
            return None;
        }
        if self.pending.is_empty() && self.attempted.is_none_or(|at| now - at + 5_000 >= 20 * MINUTE) {
            if !api.available() {
                return None;
            }
            self.attempted = Some(now);
            self.complete = None;
            self.covered.clear();
            self.policies.clear();
            self.allowed.clear();
            let jobs = api.optional::<Vec<Job>>("/cluster/backup").await?;
            if jobs
                .iter()
                .any(|job| !identifier(&job.id) || job.enabled.is_none() || job.storage.as_ref().is_some_and(|s| !identifier(s)))
            {
                return None;
            }
            self.pending = jobs.into_iter().filter(|job| job.enabled == Some(true)).collect();
            if self.pending.is_empty() {
                self.complete = Some(now);
            }
        }
        // Bound large job lists across rounds; never read notes, volume names, or exclusion reasons.
        for _ in 0..4 {
            if !self.pending.is_empty() && !api.available() {
                return None;
            }
            let Some(job) = self.pending.pop_front() else { break };
            let id = &job.id;
            let Some(tree) = api.optional::<Tree>(&format!("/cluster/backup/{id}/included_volumes")).await else {
                self.pending.clear();
                return None;
            };
            for guest in tree.children {
                if !self.services.iter().any(|s| s.vmid == guest.id && s.kind.path() == guest.kind) {
                    continue;
                }
                let Some(volumes) = guest.children.filter(|v| v.iter().all(|disk| disk.included.is_some())) else {
                    self.pending.clear();
                    return None;
                };
                if volumes.iter().any(|v| v.included == Some(true)) {
                    self.covered.insert(guest.id);
                    let schedule = self.expected.entry((guest.id, job.id.clone())).or_default();
                    if let Some(due) = schedule.0.filter(|due| *due <= now) {
                        schedule.1 = Some(due);
                    }
                    schedule.0 = milliseconds(job.next);
                    self.policies.entry(guest.id).or_default().push(job.clone());
                }
            }
            if self.pending.is_empty() {
                self.complete = Some(now);
                self.attempted = Some(now);
                self.refresh_access(api).await;
            }
        }
        let at = self.complete?;
        self.expected.retain(|(id, job), _| self.policies.get(id).is_some_and(|jobs| jobs.iter().any(|j| j.id == *job)));
        for guest in guests.iter_mut().filter(|g| g.role == ProxmoxRole::Service) {
            guest.covered = Some(self.covered.contains(&guest.target.vmid));
        }
        Some(at)
    }
}

fn daily<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(Option::<String>::deserialize(d)?.is_some_and(|s| {
        s == "daily"
            || s.split_once(':').is_some_and(|(h, m)| {
                digits(h, 2) && digits(m, 2) && h.parse::<u8>().is_ok_and(|v| v < 24) && m.parse::<u8>().is_ok_and(|v| v < 60)
            })
    }))
}

#[derive(Deserialize)]
struct Task {
    #[serde(default, rename = "id", deserialize_with = "task_guest")]
    guest: Option<u32>,
    starttime: Option<i64>,
    endtime: Option<i64>,
    #[serde(default, rename = "status", deserialize_with = "success")]
    success: Option<bool>,
}

fn task_guest<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Id {
        Text(String),
        Number(u32),
    }
    Ok(match Option::<Id>::deserialize(d)? {
        Some(Id::Text(s)) if digits(&s, 9) => s.parse().ok(),
        Some(Id::Number(id)) => Some(id),
        _ => None,
    })
}

fn success<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    Ok(Option::<String>::deserialize(d)?.and_then(|s| match s.as_str() {
        "OK" => Some(true),
        "" | "running" | "unknown" => None,
        _ if s.starts_with("WARNINGS:") => None,
        _ => Some(false),
    }))
}

#[derive(Deserialize)]
struct Archive {
    ctime: Option<i64>,
    size: Option<f64>,
    subtype: Option<String>,
    format: Option<String>,
}

#[derive(Clone, Copy)]
struct Outcome {
    guest: Option<u32>,
    start: i64,
    end: i64,
    ok: bool,
}

#[derive(Clone, Default)]
struct TaskRead {
    attempted: i64,
    outcomes: Option<Vec<Outcome>>,
}

#[derive(Clone, Default)]
struct ArchiveRead {
    completed: i64,
    attempted: i64,
    readable: bool,
    last: Option<(i64, Option<f64>)>,
}

impl Coverage {
    async fn refresh_access(&mut self, api: &Reads<'_>) {
        if self.policies.is_empty() {
            return;
        }
        let Some(permissions) = api.optional::<Permissions>("/access/permissions").await else { return };
        for (&id, jobs) in &self.policies {
            for store in jobs.iter().filter_map(|job| job.storage.as_ref()) {
                if permissions.can_list(id, store) {
                    self.allowed.insert((id, store.clone()));
                }
            }
        }
    }

    async fn refresh_tasks(&mut self, api: &Reads<'_>, nodes: &[ProxmoxNode], now: i64) {
        self.tasks.retain(|name, _| nodes.iter().any(|n| n.name == *name && n.online == Some(true)));
        let mut due = Vec::new();
        for node in nodes.iter().filter(|n| n.online == Some(true)) {
            let at = self.tasks.entry(node.name.clone()).or_default().attempted;
            if now - at + 5000 >= 10 * MINUTE {
                due.push((at, node.name.as_str()));
            }
        }
        due.sort_unstable();
        for (_, node) in due.into_iter().take(4) {
            if !api.available() {
                break;
            }
            let since = (now / 1000 - 3 * 86400).max(0);
            let path = format!("/nodes/{node}/tasks?typefilter=vzdump&since={since}&limit=200");
            let outcomes = api.optional::<Vec<Task>>(&path).await.map(|tasks| {
                tasks
                    .into_iter()
                    .filter_map(|t| {
                        let start = milliseconds(t.starttime)?;
                        let end = milliseconds(t.endtime)?;
                        if start > end || end > now {
                            return None;
                        }
                        Some(Outcome { guest: t.guest, start, end, ok: t.success? })
                    })
                    .collect()
            });
            self.tasks.insert(node.into(), TaskRead { attempted: now, outcomes });
        }
    }

    pub async fn evidence(
        &mut self,
        api: &Reads<'_>,
        guests: &mut [ProxmoxGuest],
        nodes: &[ProxmoxNode],
        stores: &[ProxmoxStorage],
        now: i64,
    ) {
        if self.policies.is_empty() {
            return;
        }
        self.refresh_tasks(api, nodes, now).await;
        let tasks_at = self.tasks.values().map(|r| r.attempted).min().filter(|at| {
            now - at <= 15 * MINUTE
                && self.tasks.values().all(|r| r.outcomes.is_some())
                && nodes.iter().all(|n| n.online == Some(true))
        });
        let tasks: Vec<_> = self.tasks.values().flat_map(|r| r.outcomes.iter().flatten()).collect();
        let mut due = Vec::new();
        let mut active = HashSet::new();
        for guest in guests.iter_mut().filter(|g| g.covered == Some(true)) {
            let id = guest.target.vmid;
            let Some(jobs) = self.policies.get(&id) else { continue };
            let mut names: Vec<_> = jobs.iter().filter_map(|j| j.storage.clone()).collect();
            names.sort();
            names.dedup();
            let mut evidence = ProxmoxBackup { stores: names, daily: jobs.iter().any(|j| j.daily), ..Default::default() };
            // A VMID alone is not archive provenance. Tasks must have *started* in this registration.
            let Some(registered) = guest.target.rtime else {
                guest.backup = Some(evidence);
                continue;
            };
            evidence.expected_at_ms =
                jobs.iter().filter_map(|j| self.expected.get(&(id, j.id.clone()))?.1).filter(|at| *at >= registered).max();
            // A complete scan can retire an old failure even if no single-guest task remains in the window.
            if let Some(at) = tasks_at {
                evidence.tasks_at_ms = Some(at);
                let latest = tasks.iter().filter(|t| t.guest == Some(id) && t.start >= registered).max_by_key(|t| (t.end, t.ok));
                evidence.failed_at_ms = latest.filter(|o| !o.ok).map(|o| o.end);
                if jobs.iter().any(|job| job.storage.as_ref().is_none_or(|s| !self.allowed.contains(&(id, s.clone())))) {
                    evidence.last_at_ms = latest.filter(|o| o.ok).map(|o| o.end);
                }
            }
            // A bulk completion invalidates content caches, but cannot establish a guest outcome.
            let completed = tasks.iter().filter(|t| t.guest.is_none() || t.guest == Some(id)).map(|t| t.end).max().unwrap_or_default();
            for name in &evidence.stores {
                let key = (id, name.clone());
                if !self.allowed.contains(&key) {
                    continue;
                }
                let Some(store) = stores
                    .iter()
                    .find(|s| s.name == *name && (s.shared == Some(true) || guest.node.as_ref().is_some_and(|n| s.nodes.contains(n))))
                else {
                    continue;
                };
                if store.enabled != Some(true) || store.active != Some(true) || !store.unavailable_nodes.is_empty() {
                    continue;
                }
                let Some(node) = store.read_node.as_ref() else { continue };
                active.insert(key.clone());
                let previous = self.archives.entry(key.clone()).or_default();
                let at = previous.attempted;
                let interval = 30 + i64::from(id % 30);
                if completed > previous.completed || now - at + 5000 >= interval * MINUTE {
                    due.push((at, key, node, registered, guest.target.kind, completed.max(previous.completed)));
                }
            }
            guest.backup = Some(evidence);
        }
        self.archives.retain(|k, _| active.contains(k));
        due.sort_by_key(|entry| entry.0);
        for (_, key, node, registered, kind, completed) in due.into_iter().take(4) {
            if !api.available() {
                break;
            }
            let (id, name) = &key;
            let path = format!("/nodes/{node}/storage/{name}/content?content=backup&vmid={id}");
            let result = api.optional::<Vec<Archive>>(&path).await;
            let readable = result.is_some();
            let last = result
                .into_iter()
                .flatten()
                .filter_map(|a| {
                    let at = milliseconds(a.ctime)?;
                    if at < registered
                        || at > now
                        || a.subtype.as_deref().is_some_and(|t| t != kind.path())
                        || a.format.as_deref().is_some_and(|f| match kind {
                            ProxmoxGuestKind::Lxc => f == "vma" || f.starts_with("vma.") || f == "pbs-vm",
                            ProxmoxGuestKind::Qemu => f == "tar" || f.starts_with("tar.") || f == "pbs-ct",
                        })
                    {
                        return None;
                    }
                    Some((at, a.size.filter(|n| *n >= 0.)))
                })
                .max_by_key(|(at, _)| *at);
            self.archives.insert(key, ArchiveRead { attempted: now, readable, last, completed });
        }
        for guest in guests {
            let Some(e) = guest.backup.as_mut() else { continue };
            let id = guest.target.vmid;
            let reads: Vec<_> = e
                .stores
                .iter()
                .filter_map(|s| self.archives.get(&(id, s.clone())))
                .filter(|r| r.readable && now - r.attempted <= 65 * MINUTE)
                .collect();
            if reads.len() == e.stores.len() && self.policies[&id].iter().all(|j| j.storage.is_some()) {
                e.archives_at_ms = reads.iter().map(|r| r.attempted).min();
            }
            if let Some((at, size)) = reads.iter().filter_map(|r| r.last).max_by_key(|(at, _)| *at) {
                if e.last_at_ms.is_none_or(|last| at >= last) {
                    e.last_at_ms = Some(at);
                    e.size = size;
                }
                if e.failed_at_ms.is_some_and(|failure| at > failure) {
                    e.failed_at_ms = None;
                }
            }
        }
    }
}
