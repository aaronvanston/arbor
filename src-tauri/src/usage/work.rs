//! Process-lifetime counters. Only a fixed job name and numbers leave this module. CPU time is
//! exclusive to each worker job. Compare deltas with the whole native process, never system load.
use super::*;
use std::{cell::Cell, time::Instant};

#[derive(Clone, Copy, Eq, PartialEq, Ord, PartialOrd, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Job {
    Process,
    Monitors,
    Overview,
    Requests,
    MachineSessions,
    CollectorCheck,
    ArchivePass,
    ArchiveListing,
    ArchiveHealth,
    ArchiveStatus,
    RemoteThreads,
    Attention,
    Transcripts,
    HealthRead,
    Analysis,
    Sessions,
    Fleet,
    Tray,
    Live,
    IdleCheck,
    Collector,
    Archive,
    Threads,
    Health,
}

#[derive(Clone, Copy, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkCounter {
    job: Job,
    calls: u64,
    wall_us: u64,
    cpu_us: u64,
    /// Events folded into pricing groups or analysis (not the number of results).
    rows: u64,
    /// Source bytes processed where available.
    bytes: u64,
    hours_reused: u64,
}

static COUNTERS: Mutex<std::collections::BTreeMap<Job, WorkCounter>> =
    Mutex::new(std::collections::BTreeMap::new());

#[tauri::command]
pub(crate) fn get_work_counters() -> Vec<WorkCounter> {
    static FIRST: LazyLock<Instant> = LazyLock::new(Instant::now);
    let mut counters: Vec<_> = COUNTERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .values()
        .copied()
        .collect();
    // A process sample includes uninstrumented work, including async dispatch and IPC. Only
    // compare deltas: a long-running job posts its CPU when it finishes, not at every sample.
    if let Some(cpu_us) = clock_us(libc::CLOCK_PROCESS_CPUTIME_ID) {
        counters.push(WorkCounter {
            job: Job::Process,
            calls: 0,
            wall_us: FIRST.elapsed().as_micros() as u64,
            cpu_us,
            rows: 0,
            bytes: 0,
            hours_reused: 0,
        });
    }
    counters
}

fn clock_us(clock: libc::clockid_t) -> Option<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: time is a live, writable timespec for the entire call.
    if unsafe { libc::clock_gettime(clock, &mut time) } != 0 {
        return None;
    }
    Some(time.tv_sec as u64 * 1_000_000 + time.tv_nsec as u64 / 1_000)
}

thread_local! {
    // Nested scopes on the same worker charge their own CPU before the caller finishes.
    static CHARGED: Cell<u64> = const { Cell::new(0) };
    static ROWS: Cell<u64> = const { Cell::new(0) };
    static HITS: Cell<u64> = const { Cell::new(0) };
}
pub(super) fn folded(rows: u64) {
    ROWS.set(ROWS.get().wrapping_add(rows));
}
pub(super) fn reused(hours: u64) {
    HITS.set(HITS.get().wrapping_add(hours));
}

// A timer must not cross an await: both samples have to be on the same worker thread.
pub(crate) struct Measurement {
    job: Job,
    started: Instant,
    cpu: Option<u64>,
    charged: u64,
    rows: u64,
    hits: u64,
    bytes: Cell<u64>,
    _local: std::marker::PhantomData<std::rc::Rc<()>>,
}

impl Job {
    pub(crate) fn start(self) -> Measurement {
        Measurement {
            job: self,
            started: Instant::now(),
            cpu: clock_us(libc::CLOCK_THREAD_CPUTIME_ID),
            charged: CHARGED.get(),
            rows: ROWS.get(),
            hits: HITS.get(),
            bytes: Cell::new(0),
            _local: std::marker::PhantomData,
        }
    }
}
impl Measurement {
    pub(crate) fn bytes(&self, count: u64) {
        self.bytes.set(self.bytes.get().saturating_add(count));
    }
}
fn charge_cpu(total: u64, charged_at_start: u64) -> u64 {
    let cpu = total.saturating_sub(CHARGED.get().wrapping_sub(charged_at_start));
    CHARGED.set(CHARGED.get().wrapping_add(cpu));
    cpu
}

impl Drop for Measurement {
    fn drop(&mut self) {
        let total = self
            .cpu
            .zip(clock_us(libc::CLOCK_THREAD_CPUTIME_ID))
            .map_or(0, |(start, end)| end.saturating_sub(start));
        let cpu = charge_cpu(total, self.charged);
        let elapsed = self.started.elapsed().as_micros() as u64;
        let mut totals = COUNTERS.lock().unwrap_or_else(PoisonError::into_inner);
        let counter = totals.entry(self.job).or_insert(WorkCounter {
            job: self.job,
            calls: 0,
            wall_us: 0,
            cpu_us: 0,
            rows: 0,
            bytes: 0,
            hours_reused: 0,
        });
        counter.calls += 1;
        counter.cpu_us += cpu;
        counter.wall_us += elapsed;
        counter.rows += ROWS.get().wrapping_sub(self.rows);
        counter.hours_reused += HITS.get().wrapping_sub(self.hits);
        counter.bytes += self.bytes.get();
    }
}

#[cfg(test)]
pub(super) fn thread_counts() -> (u64, u64) {
    (ROWS.get(), HITS.get())
}

#[test]
fn process_samples_are_cumulative_and_contain_only_measurements() {
    let sample = || {
        get_work_counters()
            .into_iter()
            .find(|c| c.job == Job::Process)
            .unwrap()
    };
    let before = sample();
    let after = sample();
    assert!(after.cpu_us >= before.cpu_us && after.wall_us >= before.wall_us);
    assert_eq!(
        after.calls + after.rows + after.bytes + after.hours_reused,
        0
    );
}

#[test]
fn a_worker_charges_nested_jobs_only_once() {
    let parent = CHARGED.get();
    let child = CHARGED.get();
    assert_eq!(charge_cpu(20, CHARGED.get()), 20);
    assert_eq!(charge_cpu(50, child), 30);
    assert_eq!(charge_cpu(15, CHARGED.get()), 15);
    assert_eq!(charge_cpu(100, parent), 35);
    assert_eq!(CHARGED.get().wrapping_sub(parent), 100);
}
