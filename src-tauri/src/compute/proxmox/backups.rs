//! An enabled job with an included volume is coverage, not proof of a successful backup. Never
//! infer a negative from a partial scan, and never carry coverage across a guest replacement.
use super::*;
use std::collections::{HashSet, VecDeque};

#[derive(Deserialize)]
struct Job {
    id: String,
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

#[derive(Default, Clone)]
pub(super) struct Coverage {
    services: Vec<ProxmoxGuestRef>,
    attempted: Option<i64>,
    pending: VecDeque<String>,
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
            let jobs = api.optional::<Vec<Job>>("/cluster/backup").await?;
            if jobs.iter().any(|job| !identifier(&job.id) || job.enabled.is_none()) {
                return None;
            }
            self.pending = jobs.into_iter().filter(|job| job.enabled == Some(true)).map(|job| job.id).collect();
            if self.pending.is_empty() {
                self.complete = Some(now);
            }
        }
        // Bound large job lists across rounds; never read notes, volume names, or exclusion reasons.
        for _ in 0..4 {
            if !self.pending.is_empty() && !api.available() {
                return None;
            }
            let Some(id) = self.pending.pop_front() else { break };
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
                }
            }
            if self.pending.is_empty() {
                self.complete = Some(now);
                self.attempted = Some(now);
            }
        }
        let at = self.complete?;
        for guest in guests.iter_mut().filter(|g| g.role == ProxmoxRole::Service) {
            guest.covered = Some(self.covered.contains(&guest.target.vmid));
        }
        Some(at)
    }
}
