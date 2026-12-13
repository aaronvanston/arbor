//! In-memory totals belong to this monitored inventory, never to a guest name or reused VMID.
use super::*;

// USD per machine hour at https://docs.boat.dev/pricing (December 2026).
// Compare to the smallest CPU/RAM fit. Disk, plan limits and credits are separate.
fn hourly(cpus: u32, ram: f64) -> Option<f64> {
    if cpus == 0 || ram <= 0.0 {
        return None;
    }
    [(2, 4., 0.018), (4, 8., 0.036), (8, 16., 0.072), (16, 32., 0.200)]
        .into_iter()
        .find(|&(c, m, _)| cpus <= c && ram <= m)
        .map(|(_, _, rate)| rate)
}

pub(super) fn observe(previous: Option<&ProxmoxInventory>, rows: &[ListedSandbox], now: i64) -> ProxmoxSandboxUsage {
    let previous = previous.filter(|dc| dc.resources_at_ms <= now && dc.sandbox_usage.is_some());
    let prior = previous.and_then(|dc| dc.sandbox_usage.as_ref());
    // End-of-interval sampling misses very short jobs. Don't fill sleep or outage gaps.
    let elapsed = previous.map_or(0, |dc| now.saturating_sub(dc.resources_at_ms));
    let elapsed = if elapsed > 90_000 { 0 } else { elapsed };
    let mut total = ProxmoxSandboxUsage {
        since_ms: prior.map_or(now, |p| p.since_ms),
        observed_ms: prior.map_or(0, |p| p.observed_ms) + elapsed,
        sandbox_hours: prior.map_or(0., |p| p.sandbox_hours),
        unmatched_hours: prior.map_or(0., |p| p.unmatched_hours),
        cloud_dollars: prior.map_or(0., |p| p.cloud_dollars),
        ..Default::default()
    };
    let mut cpu = (0., 0.);
    let mut ram = (0., 0.);
    let mut complete = true;
    for row in rows.iter().filter(|row| row.state == ComputeSandboxState::Running) {
        total.running += 1;
        let ms = row.run_started_at_ms.map_or(0, |start| now.saturating_sub(start).clamp(0, elapsed));
        let hours = ms as f64 / 3_600_000.;
        total.sandbox_hours += hours;
        if let Some(rate) = hourly(row.vcpus, row.memory_gb) {
            total.hourly_dollars += rate;
            total.cloud_dollars += hours * rate;
        } else {
            total.unmatched += 1;
            total.unmatched_hours += hours;
        }
        if let Some(load) = &row.load_hint {
            let cores = f64::from(row.vcpus);
            complete &= cores > 0. && row.memory_gb > 0.;
            cpu.0 += cores * load.cpu;
            cpu.1 += cores;
            ram.0 += row.memory_gb * load.memory;
            ram.1 += row.memory_gb;
        } else {
            complete = false;
        }
    }
    if complete && total.running > 0 {
        total.cpu_share = Some(cpu.0 / cpu.1);
        total.ram_share = Some(ram.0 / ram.1);
    }
    total
}

#[test]
fn price_requires_both_dimensions_and_a_known_size() {
    assert_eq!(hourly(1, 4.), Some(0.018));
    assert_eq!(hourly(2, 8.), Some(0.036));
    assert_eq!(hourly(8, 8.), Some(0.072));
    assert_eq!(hourly(8, 17.), Some(0.200));
    assert_eq!(hourly(0, 4.), None);
    assert_eq!(hourly(4, 0.), None);
    assert_eq!(hourly(4, 33.), None);
    assert_eq!(hourly(17, 3.), None);
}
