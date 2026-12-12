//! The session archive: a byte-for-byte copy of every agent session
//! transcript, every version of it, kept in a store on another drive.
//!
//! The store (chunks, journal, growing tails) is a folder the user picks on
//! another drive. The index, archive.db, lives in the app's own folder with
//! the authoritative copies of the growing tails. Every few minutes a pass
//! lists this Mac's agent homes and keeps whatever changed, then does the same
//! for each machine on the Machines page over SSH (see `remote`). Nothing is written
//! to a store until its store.json, mount point and disk say it's the one
//! Arbor was set up with; while it's away, passes wait. After a pass has
//! kept everything, it takes in old backups the user chose (see `imports`)
//! and counts the tokens in what's new (see `tokens`).

pub(crate) mod analytics;
pub(crate) mod chunker;
pub(crate) mod classify;
pub(crate) mod codec;
pub(crate) mod export;
pub(crate) mod identity;
pub(crate) mod imports;
pub(crate) mod index;
pub(crate) mod ingest;
pub(crate) mod journal;
pub(crate) mod layouts;
pub(crate) mod lister;
pub(crate) mod query;
pub(crate) mod recovered;
pub(crate) mod remote;
pub(crate) mod sha;
pub(crate) mod standing;
pub(crate) mod store;
pub(crate) mod tokens;
pub(crate) mod trim;

use super::*;
use std::collections::{HashMap, HashSet};
use ts_rs::TS;
use self::ingest::{PassOptions, PassReport, Places};
use self::store::{check_folder, FolderCheck, FolderKind, Store};
use tauri_plugin_opener::OpenerExt;

const INDEX_DIR_NAME: &str = "session-archive";
const FIRST_PASS_AFTER: Duration = Duration::from_secs(60);
const PASS_EVERY: Duration = Duration::from_secs(5 * 60);
/// When a pass stopped at its share, the next starts this soon.
const CATCH_UP_AFTER: Duration = Duration::from_secs(5);
const PASS_MAX_BYTES: u64 = 2 << 30;
const PASS_MAX_TIME: Duration = Duration::from_secs(3 * 60);
/// Each other machine's homes are kept after this Mac's, in a share of their own.
const FLEET_MAX_BYTES: u64 = 1 << 30;
const FLEET_MAX_TIME: Duration = Duration::from_secs(2 * 60);
/// Old backups are taken in, after the machines' homes, in shares of their own.
const IMPORT_MAX_BYTES: u64 = 2 << 30;
const IMPORT_MAX_TIME: Duration = Duration::from_secs(3 * 60);
/// Counting tokens reads back from the store, in shares of its own.
const COUNT_MAX_BYTES: u64 = 2 << 30;
const COUNT_MAX_TIME: Duration = Duration::from_secs(2 * 60);
/// So does reading them into the analytics tables.
const ANALYTICS_MAX_BYTES: u64 = 2 << 30;
const ANALYTICS_MAX_TIME: Duration = Duration::from_secs(2 * 60);
const READ_RATE: u64 = 100_000_000;
const GENTLE_READ_RATE: u64 = 30_000_000;
const LIST_TIMEOUT: Duration = Duration::from_secs(120);
/// Include machines waiting to hand off a completed listing in the limit.
const LISTINGS_AT_ONCE: usize = 3;
/// A machine that failed this many times in a row waits longest between tries: a pass's interval doubled each time
/// after the first, up to this.
const RETRY_AT_MOST: Duration = Duration::from_secs(60 * 60);
/// A try due within this of a pass's start is made in that pass, so one due at the next pass isn't put off by a second.
const RETRY_SLACK_MS: i64 = 60_000;
const RUNS_KEPT_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    root: Option<String>,
    mount_point: Option<String>,
    /// The archive was put on this Mac's own disk, where the index is, on purpose. Otherwise finding it there means
    /// its drive is gone and something else took its place.
    own_disk: bool,
    paused: bool,
    gentle: bool,
    /// Only this Mac's homes are kept, not the other machines': the All machines value, which a
    /// machine's own value below overrides.
    skip_other_machines: bool,
    /// Machines kept (true) or skipped (false) whatever All machines says, by normalized name.
    machines: BTreeMap<String, bool>,
    /// Projects kept or skipped whatever their machine says, by lowercase `owner/name`.
    projects: BTreeMap<String, ArchiveProjectKeep>,
    /// The kept transcripts are also read into tables in the store, for `arbor query`.
    analytics: bool,
    analytics_detail: ArchiveAnalyticsDetail,
    /// Claude Code's homes may delete sessions after this many days, once the archive holds them (`trim`). Off when
    /// None.
    trim_days: Option<u32>,
}

/// How much of what was said the analytics tables hold.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ArchiveAnalyticsDetail {
    /// Prompts, replies, thinking, commands and tool output, with everything counted from them.
    #[default]
    Everything,
    /// Names, ids, counts, sizes and times only.
    Numbers,
}

impl ArchiveAnalyticsDetail {
    fn detail(self) -> session_tables::Detail {
        match self {
            ArchiveAnalyticsDetail::Everything => session_tables::Detail::Everything,
            ArchiveAnalyticsDetail::Numbers => session_tables::Detail::Numbers,
        }
    }
}

/// A project's own values: on every machine, and on one machine (by normalized name), which wins.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ArchiveProjectKeep {
    all: Option<bool>,
    machines: BTreeMap<String, bool>,
}

impl ArchiveProjectKeep {
    fn at(&self, machine: &str) -> Option<bool> {
        self.machines.get(&normalize_machine_name(machine)).copied().or(self.all)
    }

    fn is_empty(&self) -> bool {
        self.all.is_none() && self.machines.is_empty()
    }
}

/// Which of a machine's sessions a pass keeps: all but `except`, or (when the machine itself isn't
/// kept) only `except`. A session whose project isn't known yet, and a home's other files, follow
/// the machine.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct SessionFilter {
    pub(crate) keep_rest: bool,
    pub(crate) except: HashSet<String>,
}

impl SessionFilter {
    pub(crate) fn everything() -> Self {
        Self { keep_rest: true, except: HashSet::new() }
    }

    pub(crate) fn keeps(&self, session_id: Option<&str>) -> bool {
        self.keep_rest != session_id.is_some_and(|id| self.except.contains(id))
    }
}

impl Settings {
    /// Whether another machine's homes are kept: its own value, else All machines'.
    fn keeps(&self, machine: &str) -> bool {
        self.machines.get(&normalize_machine_name(machine)).copied().unwrap_or(!self.skip_other_machines)
    }

    /// Whether any other machine could be kept, so a pass lists them at all.
    fn keeps_any(&self) -> bool {
        !self.skip_other_machines || self.machines.values().any(|keep| *keep) || self.projects.values().any(|project| project.all == Some(true) || project.machines.values().any(|keep| *keep))
    }

    /// Whether a pass lists `machine` at all: it's kept, or a project on it is.
    fn lists(&self, machine: &str) -> bool {
        self.keeps(machine) || self.projects.values().any(|project| project.at(machine) == Some(true))
    }

    /// Which of `machine`'s sessions are kept, from each session's repository as usage.db has it
    /// (`sessions`: session id, machine, `owner/name`). Nearest wins: the project on the machine,
    /// the project, then the machine (this Mac always).
    fn session_filter(&self, machine: &str, this_mac: bool, sessions: &[(String, String, String)]) -> SessionFilter {
        let keep_rest = this_mac || self.keeps(machine);
        if self.projects.is_empty() {
            return SessionFilter { keep_rest, except: HashSet::new() };
        }
        let key = normalize_machine_name(machine);
        let except = sessions
            .iter()
            .filter(|(_, on, _)| normalize_machine_name(on) == key)
            .filter(|(_, _, repository)| self.projects.get(&repository.to_ascii_lowercase()).and_then(|project| project.at(machine)).is_some_and(|keep| keep != keep_rest))
            .map(|(id, _, _)| id.to_ascii_lowercase())
            .collect();
        SessionFilter { keep_rest, except }
    }
}

/// Every session usage.db knows a repository for: its id, machine and `owner/name`. Only read when
/// a project has a value of its own.
fn project_sessions() -> Result<Vec<(String, String, String)>, String> {
    let db = crate::usage::open_usage_database()?;
    let mut statement = db
        .prepare("SELECT session_id, machine, repository_url FROM usage_session_transcripts WHERE repository_url != ''")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
        .map_err(|error| error.to_string())?;
    let mut sessions = Vec::new();
    for row in rows {
        let (id, machine, url) = row.map_err(|error| error.to_string())?;
        if let Some(repository) = super::transcripts::repository_name(&url) {
            sessions.push((id, machine, repository));
        }
    }
    Ok(sessions)
}

#[derive(Clone, Default)]
struct Runtime {
    running: bool,
    last_pass_at: Option<i64>,
    next_pass_at: Option<i64>,
    last_complete: bool,
    last_error: Option<String>,
    /// When passes started failing, for as long as they keep failing. Not kept across restarts.
    failing_since: Option<i64>,
    /// Machines whose last tries failed, by name: how many in a row, when the next is due, and the last error. Not
    /// kept across restarts, so a restart tries every machine once.
    retries: BTreeMap<String, Retry>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Retry {
    failures: u32,
    at: i64,
    error: String,
}

/// How long after its latest failure a machine is tried again: at the next pass after the first, then twice as long
/// each time, up to [`RETRY_AT_MOST`].
fn retry_after(failures: u32) -> i64 {
    let every = PASS_EVERY.as_millis() as i64;
    let most = RETRY_AT_MOST.as_millis() as i64;
    match failures {
        0 | 1 => 0,
        n => every.saturating_mul(1_i64 << (n - 2).min(16)).min(most),
    }
}

impl Runtime {
    /// Whether a machine is waiting out its retry at `now`.
    fn waiting(&self, machine: &str, now: i64) -> Option<&Retry> {
        self.retries.get(machine).filter(|retry| retry.at > now + RETRY_SLACK_MS)
    }
}

#[derive(Default)]
pub(crate) struct ArchiveState {
    runtime: Mutex<Runtime>,
    wake: tokio::sync::Notify,
}

impl ArchiveState {
    fn runtime(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.runtime.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn index_dir() -> Result<PathBuf, String> {
    Ok(core_base_dir()?.join(INDEX_DIR_NAME))
}

fn make_private_dir(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path).map_err(|error| format!("Couldn't make {}: {error}", path.display()))
}

fn open_index(dir: &Path) -> Result<Connection, String> {
    make_private_dir(dir)?;
    index::open(&dir.join("archive.db"))
}

fn settings(db: &Connection) -> Result<Settings, String> {
    Ok(index::get_meta(db, "settings")?.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
}

fn save_settings(db: &Connection, settings: &Settings) -> Result<(), String> {
    let _writes = index::lock_writes();
    index::set_meta(db, "settings", &serde_json::to_string(settings).map_err(|error| error.to_string())?)
}

fn device(path: &Path) -> Option<u64> {
    store::volume(path).dev
}

/// Why the store can't be written to right now, as the status names it.
#[derive(Debug, PartialEq, Eq)]
enum Away {
    Missing,
    Foreign,
}

/// Opens the store Arbor was set up with, after checking it is that store: the same archive,
/// on the same mount point, and not on the disk the index is on unless it was put there.
fn open_main(settings: &Settings, archive_id: &str, index_dev: Option<u64>) -> Result<Store, (Away, String)> {
    let root = settings.root.as_deref().map(PathBuf::from).ok_or((Away::Missing, "No archive folder is set".to_string()))?;
    let check = check_folder(&root, index_dev);
    match check.kind {
        FolderKind::Archive if check.archive_id.as_deref() == Some(archive_id) => {}
        FolderKind::Archive | FolderKind::NotEmpty => return Err((Away::Foreign, "The archive folder holds a different archive".into())),
        _ => return Err((Away::Missing, "The archive's drive isn't connected".into())),
    }
    if settings.mount_point.is_some() && check.mount_point != settings.mount_point {
        return Err((Away::Foreign, "A different drive is where the archive's drive was".into()));
    }
    if !settings.own_disk && index_dev.is_some() && device(&root) == index_dev {
        return Err((Away::Foreign, "The archive folder is on this Mac's own disk".into()));
    }
    Store::open(&root, archive_id).map_err(|error| (Away::Foreign, error))
}

/// The name this Mac's sources are filed under, kept the same once chosen.
fn this_machine(app: &tauri::AppHandle, db: &Connection) -> Result<String, String> {
    if let Some(name) = index::get_meta(db, "thisMachine")? {
        return Ok(name);
    }
    let name = {
        let state = app.state::<MachineHealthState>();
        let inner = state.lock();
        inner.series.values().find(|series| series.local && series.host.enabled).map(|series| series.host.machine.clone()).or_else(|| inner.local_names.first().cloned()).unwrap_or_else(|| "this-mac".into())
    };
    let _writes = index::lock_writes();
    index::set_meta(db, "thisMachine", &name)?;
    Ok(name)
}

#[derive(Clone, Debug, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ArchiveStore")]
pub(crate) struct StoreStatus {
    root: String,
    /// The drive is plugged in and the folder holds this archive.
    connected: bool,
    mount_point: Option<String>,
    free_bytes: Option<u64>,
    /// The drive doesn't enforce owners and modes, so anyone on the Mac can read it.
    noowners: bool,
    /// The last time a pass reached the store, which says how long a missing drive has been away.
    last_seen_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ArchiveSource")]
pub(crate) struct SourceStatus {
    machine: String,
    /// The agent home, with the home folder as `~`.
    label: String,
    agent: String,
    files: u64,
    kept: u64,
    gone: u64,
    /// Claude Code's cleanupPeriodDays for the home, when it sets one.
    retention_days: Option<u32>,
    /// Where a Claude Code home stands with trimming on; None when it's off.
    trim: Option<trim::HomeTrim>,
}

/// How keeping another machine's sessions went last time.
#[derive(Clone, Debug, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ArchiveMachineRun")]
pub(crate) struct MachineRun {
    machine: String,
    at: i64,
    /// Everything it listed was kept.
    complete: bool,
    /// Why it couldn't be listed or read, when it couldn't.
    error: Option<String>,
    /// The last time it went without an error.
    last_ok_at: Option<i64>,
    /// When it's tried again, while it's waiting longer than the next pass after failing several times in a row.
    retry_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ArchiveTotals")]
pub(crate) struct Totals {
    sessions: u64,
    versions: u64,
    files: u64,
    stored_bytes: u64,
    raw_bytes: u64,
    growing: u64,
    pending_bytes: u64,
}

/// Where the archive stands, as the status names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ArchiveCondition {
    /// No archive is set up.
    Off,
    Ok,
    /// The last pass didn't get through everything.
    CatchingUp,
    Paused,
    MainMissing,
    Foreign,
    Error,
}

/// The analytics tables: whether they're kept up, and what the last pass left them as. Counts and sizes only.
#[derive(Clone, Debug, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveAnalyticsStatus {
    enabled: bool,
    detail: ArchiveAnalyticsDetail,
    /// The query engine is on this Mac. Turning analytics on fetches it.
    engine_ready: bool,
    /// How much that download is, or nothing when there's no engine for this kind of machine.
    engine_bytes: Option<u64>,
    rows: u64,
    bytes: u64,
    /// Kept transcripts with something still to read, or nothing before the first pass has said.
    versions_left: Option<u64>,
    /// Kept transcripts that couldn't be read and are left out for now. They're tried again, less and less often.
    set_aside: u64,
    /// The tables are waiting for a pass to remove them.
    resetting: bool,
    last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveStatus {
    state: ArchiveCondition,
    archive_id: Option<String>,
    main: Option<StoreStatus>,
    sources: Vec<SourceStatus>,
    /// The other machines' last passes.
    machines: Vec<MachineRun>,
    /// Old backups taken in, or being taken in.
    imports: Vec<imports::ImportStatus>,
    totals: Totals,
    running: bool,
    last_pass_at: Option<i64>,
    next_pass_at: Option<i64>,
    last_error: Option<String>,
    /// When passes started failing, while they still are; since Arbor started at the earliest.
    failing_since: Option<i64>,
    paused: bool,
    gentle: bool,
    /// The other machines on the Machines page are kept too: the All machines value.
    other_machines: bool,
    /// Machines with a value of their own, by normalized name: kept (true) or skipped (false).
    machine_overrides: BTreeMap<String, bool>,
    /// Projects with a value of their own, by lowercase `owner/name`.
    project_overrides: BTreeMap<String, ArchiveProjectKeep>,
    /// noowners: the drive doesn't enforce who can read the archive. own-disk: it's on this Mac's own disk, so it
    /// doesn't outlive the disk it backs up.
    #[ts(type = "Array<\"noowners\" | \"own-disk\">")]
    warnings: Vec<&'static str>,
    analytics: ArchiveAnalyticsStatus,
    /// The days Claude Code's homes are trimmed to once the archive holds their sessions; None when that's off.
    trim_days: Option<u32>,
}

fn count(db: &Connection, sql: &str) -> Result<u64, String> {
    db.query_row(sql, [], |row| row.get::<_, Option<i64>>(0)).map(|value| value.unwrap_or(0).max(0) as u64).map_err(|error| error.to_string())
}

fn totals(db: &Connection) -> Result<Totals, String> {
    let (stored_bytes, raw_bytes) = db
        .query_row("SELECT COALESCE(SUM(zlen), 0), COALESCE(SUM(len), 0) FROM chunks", [], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|error| error.to_string())?;
    let (growing, pending_bytes) = db
        .query_row("SELECT COUNT(*), COALESCE(SUM(tail_len), 0) FROM versions WHERE state = 'growing'", [], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|error| error.to_string())?;
    Ok(Totals {
        sessions: count(db, "SELECT COUNT(*) FROM sessions WHERE agent != 'side'")?,
        versions: count(db, "SELECT COUNT(*) FROM versions")?,
        files: count(db, "SELECT COUNT(*) FROM files WHERE version_id IS NOT NULL")?,
        stored_bytes,
        raw_bytes,
        growing,
        pending_bytes,
    })
}

fn sources(db: &Connection, settings: &Settings, writable: &trim::Writable) -> Result<Vec<SourceStatus>, String> {
    let standings: HashMap<i64, trim::HomeTrim> =
        trim_plans(db, settings, index::now_ms(), writable)?.into_iter().filter_map(|(home, standing, _)| Some((home.source_id, standing?))).collect();
    let mut statement = db
        .prepare(
            "SELECT s.machine, s.label, s.agent, s.retention_days,
               COUNT(f.file_id) FILTER (WHERE f.state IN ('live', 'unreachable')),
               COUNT(f.file_id) FILTER (WHERE f.state IN ('live', 'unreachable') AND f.version_id IS NOT NULL),
               COUNT(f.file_id) FILTER (WHERE f.state = 'gone'), s.source_id
             FROM sources s LEFT JOIN files f USING (source_id) WHERE s.kind = 'home' GROUP BY s.source_id ORDER BY s.machine, s.label",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok(SourceStatus {
                machine: row.get(0)?,
                label: row.get(1)?,
                agent: row.get(2)?,
                retention_days: row.get::<_, Option<i64>>(3)?.and_then(|days| u32::try_from(days).ok()),
                files: row.get::<_, i64>(4)? as u64,
                kept: row.get::<_, i64>(5)? as u64,
                gone: row.get::<_, i64>(6)? as u64,
                trim: standings.get(&row.get::<_, i64>(7)?).cloned(),
            })
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|error| error.to_string())
}

/// Each machine's last pass, other than this Mac's, which the status row speaks for.
fn machine_runs(db: &Connection) -> Result<Vec<MachineRun>, String> {
    let this = index::get_meta(db, "thisMachine")?.unwrap_or_default();
    let mut statement = db
        .prepare(
            "SELECT r.machine, COALESCE(r.finished_at, r.started_at), COALESCE(r.complete, 0), r.error,
               (SELECT MAX(o.finished_at) FROM runs o WHERE o.machine = r.machine AND o.error IS NULL)
             FROM runs r WHERE r.run_id IN (SELECT MAX(run_id) FROM runs GROUP BY machine) AND r.machine != ?1 ORDER BY r.machine",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([this], |row| Ok(MachineRun { machine: row.get(0)?, at: row.get(1)?, complete: row.get::<_, i64>(2)? != 0, error: row.get(3)?, last_ok_at: row.get(4)?, retry_at: None }))
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|error| error.to_string())
}

fn main_last_seen(db: &Connection) -> Result<Option<i64>, String> {
    let Some(store_id) = index::get_meta(db, "mainStoreId")? else {
        return Ok(None);
    };
    db.query_row("SELECT last_seen_at FROM stores WHERE store_id = ?1", [store_id], |row| row.get::<_, Option<i64>>(0))
        .optional()
        .map(Option::flatten)
        .map_err(|error| error.to_string())
}

/// Notes that a pass reached the main store, so a missing drive can say since when.
fn saw_main(db: &Connection, store: &Store, at: i64) -> Result<(), String> {
    let _writes = index::lock_writes();
    db.execute("UPDATE stores SET last_seen_at = ?1 WHERE store_id = ?2", params![at, store.info().store_id])
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Status for alerts and progress checks. No totals, per-file standings or analytics scans.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveHealth {
    state: ArchiveCondition,
    last_seen_at: Option<i64>,
    last_error: Option<String>,
    failing_since: Option<i64>,
    running: bool,
    next_pass_at: Option<i64>,
}

fn condition(settings: &Settings, archive_id: Option<&str>, runtime: &Runtime, index_dev: Option<u64>) -> ArchiveCondition {
    let away = match (&settings.root, archive_id) {
        (Some(_), Some(id)) => open_main_check(settings, id, index_dev),
        _ => None,
    };
    match (&settings.root, away, settings.paused) {
        (None, _, _) => ArchiveCondition::Off,
        (Some(_), _, true) => ArchiveCondition::Paused,
        (Some(_), Some(Away::Missing), _) => ArchiveCondition::MainMissing,
        (Some(_), Some(Away::Foreign), _) => ArchiveCondition::Foreign,
        _ if runtime.last_error.is_some() => ArchiveCondition::Error,
        _ if !runtime.last_complete => ArchiveCondition::CatchingUp,
        _ => ArchiveCondition::Ok,
    }
}

fn health_from(db: &Connection, runtime: &Runtime, index_dev: Option<u64>) -> Result<ArchiveHealth, String> {
    Ok(ArchiveHealth {
        state: condition(&settings(db)?, index::get_meta(db, "archiveId")?.as_deref(), runtime, index_dev),
        last_seen_at: main_last_seen(db)?,
        last_error: runtime.last_error.clone(),
        failing_since: runtime.failing_since,
        running: runtime.running,
        next_pass_at: runtime.next_pass_at,
    })
}

#[cfg(test)]
pub(crate) fn bench_standing(db: &Connection, full: bool) -> Result<ArchiveCondition, String> {
    let runtime = Runtime::default();
    if full {
        Ok(status_from(db, &runtime, None, &trim::Writable::default())?.state)
    } else {
        Ok(health_from(db, &runtime, None)?.state)
    }
}

/// The archive's condition and pass times, without recounting the archive.
#[tauri::command]
pub(crate) async fn get_session_archive_health(app: tauri::AppHandle) -> Result<ArchiveHealth, String> {
    let runtime = app.state::<ArchiveState>().runtime().clone();
    blocking(move || {
        let _work = crate::usage::work::Job::ArchiveHealth.start();
        let dir = index_dir()?;
        health_from(&open_index(&dir)?, &runtime, device(&dir))
    }).await
}

/// `writable` is the Claude Code homes Arbor may trim (`trim_writable`), for their standings.
fn status_from(db: &Connection, runtime: &Runtime, index_dev: Option<u64>, writable: &trim::Writable) -> Result<ArchiveStatus, String> {
    let settings = settings(db)?;
    let archive_id = index::get_meta(db, "archiveId")?;
    let last_seen_at = main_last_seen(db)?;
    let main = settings.root.as_ref().map(|root| {
        let check = check_folder(Path::new(root), None);
        let connected = check.kind == FolderKind::Archive && check.archive_id.is_some() && check.archive_id == archive_id;
        StoreStatus {
            root: root.clone(),
            connected,
            mount_point: check.mount_point.filter(|_| connected),
            free_bytes: check.free_bytes.filter(|_| connected),
            noowners: check.noowners && connected,
            last_seen_at,
        }
    });
    let state = condition(&settings, archive_id.as_deref(), runtime, index_dev);
    let mut warnings = Vec::new();
    if main.as_ref().is_some_and(|main| main.noowners) {
        warnings.push("noowners");
    }
    if main.is_some() && settings.own_disk {
        warnings.push("own-disk");
    }
    Ok(ArchiveStatus {
        state,
        archive_id,
        main,
        sources: sources(db, &settings, writable)?,
        machines: machine_runs(db)?
            .into_iter()
            .map(|run| MachineRun { retry_at: runtime.waiting(&run.machine, index::now_ms()).map(|retry| retry.at), ..run })
            .collect(),
        imports: imports::statuses(db)?,
        totals: totals(db)?,
        running: runtime.running,
        last_pass_at: runtime.last_pass_at,
        next_pass_at: runtime.next_pass_at,
        last_error: runtime.last_error.clone(),
        failing_since: runtime.failing_since,
        paused: settings.paused,
        gentle: settings.gentle,
        other_machines: !settings.skip_other_machines,
        machine_overrides: settings.machines.clone(),
        project_overrides: settings.projects.clone(),
        warnings,
        analytics: analytics_status(db, &settings)?,
        trim_days: settings.trim_days,
    })
}

fn analytics_status(db: &Connection, settings: &Settings) -> Result<ArchiveAnalyticsStatus, String> {
    let standing = analytics::standing(db)?;
    Ok(ArchiveAnalyticsStatus {
        enabled: settings.analytics,
        detail: settings.analytics_detail,
        engine_ready: analytics::engine().is_some(),
        engine_bytes: analytics::engine_download_bytes(),
        rows: standing.as_ref().map_or(0, |standing| standing.rows),
        bytes: standing.as_ref().map_or(0, |standing| standing.bytes),
        versions_left: standing.as_ref().map(|standing| standing.versions_left),
        set_aside: standing.as_ref().map_or(0, |standing| standing.set_aside),
        resetting: index::get_meta(db, "analyticsReset")?.is_some(),
        last_error: standing.and_then(|standing| standing.error),
    })
}

/// The same checks as `open_main`, without taking the store's lock.
fn open_main_check(settings: &Settings, archive_id: &str, index_dev: Option<u64>) -> Option<Away> {
    let root = PathBuf::from(settings.root.as_deref()?);
    let check = check_folder(&root, index_dev);
    match check.kind {
        FolderKind::Archive if check.archive_id.as_deref() == Some(archive_id) => {}
        FolderKind::Archive | FolderKind::NotEmpty => return Some(Away::Foreign),
        _ => return Some(Away::Missing),
    }
    if settings.mount_point.is_some() && check.mount_point != settings.mount_point {
        return Some(Away::Foreign);
    }
    (!settings.own_disk && index_dev.is_some() && device(&root) == index_dev).then_some(Away::Foreign)
}

async fn blocking<T: Send + 'static>(task: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task).await.map_err(|error| error.to_string())?
}

async fn current_status(app: &tauri::AppHandle) -> Result<ArchiveStatus, String> {
    let runtime = app.state::<ArchiveState>().runtime().clone();
    let app = app.clone();
    blocking(move || {
        let _work = crate::usage::work::Job::ArchiveStatus.start();
        let dir = index_dir()?;
        let db = open_index(&dir)?;
        let writable = trim_writable(&app, trim::machines(&db)?);
        status_from(&db, &runtime, device(&dir), &writable)
    })
    .await
}

/// What the archive can say about agent homes on `machine` before the clean-up sets one aside: its condition, whether
/// the machine's homes are kept at all, and for each home (by its whole path) how many of its session files it has
/// safely. Counts and times only.
pub(crate) async fn home_standings(app: &tauri::AppHandle, machine: &str, local: bool, roots: Vec<String>) -> Result<(ArchiveCondition, bool, Vec<standing::HomeCounts>), String> {
    let condition = get_session_archive_health(app.clone()).await?.state;
    let machine = machine.to_string();
    blocking(move || {
        let db = open_index(&index_dir()?)?;
        // This Mac's homes are filed under the name it was first given, and always kept.
        let (name, kept) = if local {
            (index::get_meta(&db, "thisMachine")?.unwrap_or(machine), true)
        } else {
            let kept = settings(&db)?.keeps(&machine);
            (machine, kept)
        };
        let counts = roots.iter().map(|root| standing::home_counts(&db, &name, root)).collect::<Result<_, _>>()?;
        Ok((condition, kept, counts))
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_session_archive_status(app: tauri::AppHandle) -> Result<ArchiveStatus, String> {
    current_status(&app).await
}

/// Every token counted in the kept transcripts so far, on every machine or on `machine`.
#[tauri::command]
pub(crate) async fn get_lifetime_tokens(machine: Option<String>) -> Result<tokens::LifetimeTokens, String> {
    blocking(move || tokens::lifetime(&open_index(&index_dir()?)?, machine.as_deref())).await
}

/// Puts the kept sessions a request picks back together in a new or empty folder: one folder per session, with its
/// files as the agent wrote them and a session.json naming its machine, project and branch. request: {out: full path
/// to a new or empty folder, project?: owner/name or name, machine?: name, since?: ms since the epoch, allVersions?:
/// also every older version}.
#[tauri::command]
pub(crate) async fn export_session_archive(request: export::ArchiveExportRequest) -> Result<export::ArchiveExport, String> {
    blocking(move || {
        let dir = index_dir()?;
        let db = open_index(&dir)?;
        let settings = settings(&db)?;
        let (Some(root), Some(archive_id)) = (settings.root.clone(), index::get_meta(&db, "archiveId")?) else {
            return Err("There's no archive yet".into());
        };
        match open_main_check(&settings, &archive_id, device(&dir)) {
            Some(Away::Missing) => return Err("The archive's drive isn't connected".into()),
            Some(Away::Foreign) => return Err("The archive folder holds a different archive".into()),
            None => {}
        }
        // Without usage.db every session still exports, untagged; only a project can't be found.
        let tags = match crate::usage::open_usage_database().and_then(|usage| export::session_tags(&usage)) {
            Ok(tags) => tags,
            Err(error) if request.project.is_some() => return Err(format!("Couldn't read which project each session worked on: {error}")),
            Err(_) => Default::default(),
        };
        let root = PathBuf::from(root);
        let reader = export::Reader { store_root: root.clone() };
        export::run(&db, &reader, &tags, &request, &[root, dir])
    })
    .await
}

/// The archive's own folders, which are never looked in for a backup to import.
fn archive_folders(db: &Connection, dir: &Path) -> Result<Vec<PathBuf>, String> {
    Ok([Some(dir.to_path_buf()), settings(db)?.root.map(PathBuf::from)].into_iter().flatten().collect())
}

/// Machines a backup could have come from: this Mac, then the others Arbor watches.
fn known_machines(app: &tauri::AppHandle, this: &str) -> Vec<String> {
    let mut names = vec![this.to_string()];
    let state = app.state::<MachineHealthState>();
    let inner = state.lock();
    for series in inner.series.values().filter(|series| series.host.enabled) {
        if !names.contains(&series.host.machine) {
            names.push(series.host.machine.clone());
        }
    }
    names
}

fn import_plan(app: &tauri::AppHandle, path: &str) -> Result<(imports::Plan, String), String> {
    let dir = index_dir()?;
    let db = open_index(&dir)?;
    if index::get_meta(&db, "archiveId")?.is_none() {
        return Err("Set up the archive first.".into());
    }
    let machine = this_machine(app, &db)?;
    let plan = imports::plan(&db, Path::new(path.trim()), &archive_folders(&db, &dir)?, &machine)?;
    Ok((plan, machine))
}

/// Looks in a folder for agent homes to import, and says what importing it would take in.
#[tauri::command]
pub(crate) async fn preview_session_import(app: tauri::AppHandle, path: String) -> Result<imports::ImportPreview, String> {
    let handle = app.clone();
    let (plan, machine) = blocking(move || import_plan(&handle, &path)).await?;
    let listing = list_import(&machine, plan.new_roots()).await?;
    let machines = known_machines(&app, &machine);
    blocking(move || imports::preview(&open_index(&index_dir()?)?, &plan, &listing, machines)).await
}

/// Imports the new agent homes in a folder, filed under the machine they came from.
#[tauri::command]
pub(crate) async fn add_session_import(app: tauri::AppHandle, path: String, machine: String) -> Result<ArchiveStatus, String> {
    let handle = app.clone();
    blocking(move || {
        let (plan, _) = import_plan(&handle, &path)?;
        imports::add(&open_index(&index_dir()?)?, &plan, &machine).map(|_| ())
    })
    .await?;
    app.state::<ArchiveState>().wake.notify_one();
    current_status(&app).await
}

/// Stops an import that hasn't finished; what it kept stays kept.
#[tauri::command]
pub(crate) async fn cancel_session_import(app: tauri::AppHandle, id: i64) -> Result<ArchiveStatus, String> {
    blocking(move || imports::cancel(&open_index(&index_dir()?)?, id)).await?;
    current_status(&app).await
}

#[tauri::command]
pub(crate) async fn check_session_archive_folder(path: String) -> Result<FolderCheck, String> {
    blocking(move || Ok(check_folder(Path::new(path.trim()), device(&index_dir()?)))).await
}

/// Makes a new archive in an empty folder, for an index that has none yet. `index_dev` is the disk the index is on,
/// which the archive notes when it's put there too.
fn create_in(dir: &Path, root: &Path, machine: &str, index_dev: Option<u64>) -> Result<(), String> {
    let db = open_index(dir)?;
    if index::get_meta(&db, "archiveId")?.is_some() {
        return Err("This Mac already keeps an archive. To move it, use the folder it's in now.".into());
    }
    let archive_id = store::random_id();
    let store = Store::create(root, &archive_id, machine, index_dev)?;
    register(&db, &store, &archive_id, machine, index_dev)
}

/// Points the index at an archive that's already there: the one it was using, moved, or one
/// made before the index existed.
fn use_in(dir: &Path, root: &Path, machine: &str, index_dev: Option<u64>) -> Result<(), String> {
    let db = open_index(dir)?;
    let check = check_folder(root, index_dev);
    let Some(archive_id) = check.archive_id.filter(|_| check.kind == FolderKind::Archive) else {
        return Err("That folder isn't an archive.".into());
    };
    if index::get_meta(&db, "archiveId")?.is_some_and(|ours| ours != archive_id) {
        return Err("That's a different archive from the one this Mac keeps.".into());
    }
    let store = Store::open(root, &archive_id)?;
    register(&db, &store, &archive_id, machine, index_dev)
}

fn register(db: &Connection, store: &Store, archive_id: &str, machine: &str, index_dev: Option<u64>) -> Result<(), String> {
    let volume = store::volume(store.root());
    let root = store.root().to_string_lossy().into_owned();
    let now = index::now_ms();
    {
        let _writes = index::lock_writes();
        let transaction = db.unchecked_transaction().map_err(|error| error.to_string())?;
        index::set_meta(&transaction, "archiveId", archive_id)?;
        index::set_meta(&transaction, "mainStoreId", &store.info().store_id)?;
        transaction
            .execute(
                "INSERT INTO stores(store_id, role, machine, root, mount_point, dev, added_at, last_seen_at) VALUES(?1, 'main', ?2, ?3, ?4, ?5, ?6, ?6)
                 ON CONFLICT(store_id) DO UPDATE SET root = excluded.root, mount_point = excluded.mount_point, dev = excluded.dev, last_seen_at = excluded.last_seen_at",
                params![store.info().store_id, machine, root, volume.mount_point, volume.dev.map(|dev| dev as i64), now],
            )
            .map_err(|error| error.to_string())?;
        journal::emit(&transaction, serde_json::json!({"t": "open", "archive": archive_id, "store": store.info().store_id, "root": root}))?;
        transaction.commit().map_err(|error| error.to_string())?;
    }
    let mut settings = settings(db)?;
    settings.root = Some(root);
    settings.own_disk = index_dev.is_some() && volume.dev == index_dev;
    settings.mount_point = volume.mount_point;
    save_settings(db, &settings)?;
    journal::flush(db, store)?;
    Ok(())
}

fn set_up(app: &tauri::AppHandle, path: String, create: bool) -> Result<(), String> {
    let dir = index_dir()?;
    let root = PathBuf::from(path.trim());
    if !root.is_absolute() {
        return Err("Choose a folder.".into());
    }
    let machine = this_machine(app, &open_index(&dir)?)?;
    if create {
        create_in(&dir, &root, &machine, device(&dir))
    } else {
        use_in(&dir, &root, &machine, device(&dir))
    }
}

#[tauri::command]
pub(crate) async fn create_session_archive(app: tauri::AppHandle, path: String) -> Result<ArchiveStatus, String> {
    let handle = app.clone();
    blocking(move || set_up(&handle, path, true)).await?;
    app.state::<ArchiveState>().wake.notify_one();
    current_status(&app).await
}

#[tauri::command]
pub(crate) async fn use_session_archive(app: tauri::AppHandle, path: String) -> Result<ArchiveStatus, String> {
    let handle = app.clone();
    blocking(move || set_up(&handle, path, false)).await?;
    app.state::<ArchiveState>().wake.notify_one();
    current_status(&app).await
}

#[tauri::command]
pub(crate) async fn run_session_archive_now(app: tauri::AppHandle) -> Result<(), String> {
    app.state::<ArchiveState>().wake.notify_one();
    Ok(())
}

async fn change_settings(app: &tauri::AppHandle, change: impl FnOnce(&mut Settings) + Send + 'static) -> Result<ArchiveStatus, String> {
    blocking(move || {
        let db = open_index(&index_dir()?)?;
        let mut settings = settings(&db)?;
        change(&mut settings);
        save_settings(&db, &settings)
    })
    .await?;
    current_status(app).await
}

#[tauri::command]
pub(crate) async fn set_session_archive_paused(app: tauri::AppHandle, paused: bool) -> Result<ArchiveStatus, String> {
    let status = change_settings(&app, move |settings| settings.paused = paused).await?;
    if !paused {
        app.state::<ArchiveState>().wake.notify_one();
    }
    Ok(status)
}

#[tauri::command]
pub(crate) async fn save_session_archive_settings(app: tauri::AppHandle, gentle: bool, other_machines: bool) -> Result<ArchiveStatus, String> {
    let status = change_settings(&app, move |settings| {
        settings.gentle = gentle;
        settings.skip_other_machines = !other_machines;
    })
    .await?;
    if other_machines {
        app.state::<ArchiveState>().wake.notify_one();
    }
    Ok(status)
}

/// Lets Claude Code delete each kept home's sessions after `days`, but only while the archive holds every one old
/// enough to go, and keeps everything otherwise; leaving `days` out turns it off and puts back the homes Arbor trimmed. Arbor
/// changes only each home's cleanupPeriodDays, backed up first and on Sync › Repo › History, and deletes nothing
/// itself.
#[tauri::command]
pub(crate) async fn set_session_archive_trim(app: tauri::AppHandle, days: Option<u32>) -> Result<ArchiveStatus, String> {
    if let Some(days) = days.filter(|days| !trim::TRIM_DAYS_RANGE.contains(days)) {
        return Err(format!("Sessions can be trimmed to between {} and {} days, not {days}", trim::TRIM_DAYS_RANGE.start(), trim::TRIM_DAYS_RANGE.end()));
    }
    let status = change_settings(&app, move |settings| settings.trim_days = days).await?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move { apply_trim(&app).await });
    Ok(status)
}

/// Turns the analytics tables on or off and says how much of what was said they hold. On fetches the query engine
/// first, if it isn't here, through the proxy set in Settings when there is one. Off stops the tables being kept up
/// and leaves them where they are; a new detail makes them again.
#[tauri::command]
pub(crate) async fn set_session_archive_analytics(app: tauri::AppHandle, enabled: bool, detail: ArchiveAnalyticsDetail) -> Result<ArchiveStatus, String> {
    if enabled {
        let proxy_url = app.state::<crate::GuiConfigState>().snapshot()?.proxy_url;
        analytics::install_engine(&crate::http_client(&proxy_url)?).await?;
    }
    let status = change_settings(&app, move |settings| {
        settings.analytics = enabled;
        settings.analytics_detail = detail;
    })
    .await?;
    if enabled {
        app.state::<ArchiveState>().wake.notify_one();
    }
    Ok(status)
}

/// Runs one SELECT over the archive's analytics tables and answers with its rows: at most `limit` (200 unless said, 10,000 at most), with long text cut short unless `full`. Only a SELECT is ever run. The tables: read_session_analytics_tables.
///
/// The answer can hold what was said in a session, so only the command line asks; the window never does.
#[tauri::command]
pub(crate) async fn read_session_analytics(sql: String, limit: Option<u32>, full: Option<bool>) -> Result<query::AnalyticsAnswer, String> {
    blocking(move || {
        let dir = index_dir()?;
        let db = open_index(&dir)?;
        let settings = settings(&db)?;
        let away = match (&settings.root, index::get_meta(&db, "archiveId")?) {
            (Some(_), Some(id)) => open_main_check(&settings, &id, device(&dir)).map(|_| "The archive's drive isn't connected, so its analytics tables can't be read"),
            _ => Some("There's no session archive yet, so there are no analytics tables. Settings › Session Archive sets one up"),
        };
        if let Some(away) = away {
            return Err(away.to_string());
        }
        let engine = analytics::engine().ok_or("The query engine isn't on this Mac. Turning analytics on in Settings › Session Archive downloads it")?;
        let root = PathBuf::from(settings.root.unwrap_or_default()).join(analytics::FOLDER);
        if root.join("manifest.json").is_file() && !analytics::current(&root, settings.analytics_detail.detail()) {
            return Err("The analytics tables are from before a change to what they hold. They're made again at the archive's next check, with analytics on".into());
        }
        query::ask(&root, engine.program(), &sql, limit, full.unwrap_or(false))
    })
    .await
}

/// Every analytics table a query can name, with its columns and what each holds.
#[tauri::command]
pub(crate) fn read_session_analytics_tables() -> Vec<query::AnalyticsTable> {
    query::tables()
}

/// Questions worth asking of the analytics tables, each with the SELECT that answers it: speed and cost by model,
/// tool error rates, how agents use the shell, who started the work, how linked pull requests ended up, and more.
/// Run one with read_session_analytics, as it is or changed.
#[tauri::command]
pub(crate) fn read_session_analytics_queries() -> Vec<query::AnalyticsQuery> {
    query::saved()
}

/// Removes the analytics tables on the next pass. With analytics on they're then made again from the kept
/// transcripts; with it off they're gone until it's turned on. The kept transcripts are untouched either way.
#[tauri::command]
pub(crate) async fn clear_session_archive_analytics(app: tauri::AppHandle) -> Result<ArchiveStatus, String> {
    blocking(|| analytics::ask_reset(&open_index(&index_dir()?)?)).await?;
    app.state::<ArchiveState>().wake.notify_one();
    current_status(&app).await
}

/// Gives one machine its own value, keeping its sessions (true) or not (false) whatever All
/// machines says, or with `None` puts it back on All machines' value.
#[tauri::command]
pub(crate) async fn set_session_archive_machine(app: tauri::AppHandle, machine: String, keep: Option<bool>) -> Result<ArchiveStatus, String> {
    let key = normalize_machine_name(&machine);
    if key.is_empty() {
        return Err("That machine has no name to keep it under".into());
    }
    let status = change_settings(&app, move |settings| match keep {
        Some(keep) => {
            settings.machines.insert(key, keep);
        }
        None => {
            settings.machines.remove(&key);
        }
    })
    .await?;
    if keep == Some(true) {
        app.state::<ArchiveState>().wake.notify_one();
    }
    Ok(status)
}

/// Gives a project its own value, on every machine (`machine` None) or on one: its sessions kept
/// (true) or not (false) whatever the machine says, or with `None` puts it back on what it
/// inherits. Not keeping them stops new copies; what's already kept stays.
#[tauri::command]
pub(crate) async fn set_session_archive_project(app: tauri::AppHandle, project: String, machine: Option<String>, keep: Option<bool>) -> Result<ArchiveStatus, String> {
    let key = project.trim().to_ascii_lowercase();
    if !key.contains('/') {
        return Err("That project has no owner/name to keep it under".into());
    }
    let machine = machine.map(|machine| normalize_machine_name(&machine));
    if machine.as_deref() == Some("") {
        return Err("That machine has no name to keep it under".into());
    }
    let status = change_settings(&app, move |settings| {
        let entry = settings.projects.entry(key.clone()).or_default();
        match (&machine, keep) {
            (Some(machine), Some(keep)) => {
                entry.machines.insert(machine.clone(), keep);
            }
            (Some(machine), None) => {
                entry.machines.remove(machine);
            }
            (None, keep) => entry.all = keep,
        }
        if entry.is_empty() {
            settings.projects.remove(&key);
        }
    })
    .await?;
    if keep == Some(true) {
        app.state::<ArchiveState>().wake.notify_one();
    }
    Ok(status)
}

#[tauri::command]
pub(crate) async fn reveal_session_archive(app: tauri::AppHandle) -> Result<(), String> {
    let root = blocking(|| settings(&open_index(&index_dir()?)?).map(|settings| settings.root)).await?.ok_or("There's no archive yet")?;
    if !Path::new(&root).is_dir() {
        return Err("The archive's drive isn't connected".into());
    }
    app.opener().reveal_item_in_dir(&root).map_err(|error| error.to_string())
}

/// Lists this Mac's agent homes, or the homes a script names, through the same script every machine uses.
async fn list_with(machine: &str, script: &str) -> Result<lister::Listing, String> {
    list_on(&Machine::this_mac(machine), script).await
}

/// Lists a machine's agent homes with a lister script.
async fn list_on(machine: &Machine, script: &str) -> Result<lister::Listing, String> {
    let stdout = run_checked(machine, MachineOp::ArchiveList, script, LIST_TIMEOUT)
        .await
        .map_err(|error| format!("Couldn't list the agent homes: {error}"))?;
    let _work = crate::usage::work::Job::ArchiveListing.start();
    _work.bytes(stdout.len() as u64);
    let listing = lister::parse(&stdout);
    if !listing.ended {
        return Err("The list of agent homes stopped short".into());
    }
    Ok(listing)
}

/// Lists an import's roots: copied homes through the script, other layouts here.
async fn list_import(machine: &str, roots: Vec<imports::ImportRoot>) -> Result<lister::Listing, String> {
    let homes = imports::home_roots(&roots);
    let mut listing = if homes.is_empty() { lister::Listing { ended: true, ..lister::Listing::default() } } else { list_with(machine, &lister::roots_script(&homes)).await? };
    blocking(move || {
        imports::list_layouts(&roots, &mut listing);
        imports::confine(&mut listing);
        Ok(listing)
    })
    .await
}

/// This Mac's homes as a pass finds them: listed, failed to list, or not tried this pass, waiting out a retry after
/// failing, with the error that keeps the archive saying so.
enum Local {
    Listed(lister::Listing),
    Failed(String),
    Waiting(String),
}

/// A normal pass discovers everything. Short retries only revisit unfinished work; a machine
/// or backup can add new versions, so either also asks the two readers to check their cursors.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PassPlan {
    /// None for a full discovery, including this Mac; otherwise just these machines.
    fleet: Option<Vec<String>>,
    imports: bool,
    counting: bool,
    analytics: bool,
}

impl PassPlan {
    fn discovery() -> Self {
        Self { fleet: None, imports: true, counting: true, analytics: true }
    }

    fn after(report: &PassReport) -> Option<Self> {
        if report.budget_spent {
            // The local share ended before the other sources had a turn.
            return Some(Self::discovery());
        }
        let sources = !report.fleet_left.is_empty() || report.imports_left;
        (sources || report.counting_left || report.analytics_left).then(|| Self {
            fleet: Some(report.fleet_left.clone()),
            imports: report.imports_left,
            counting: sources || report.counting_left,
            analytics: sources || report.analytics_left,
        })
    }

    fn lists_homes(&self) -> bool {
        self.fleet.as_ref().is_none_or(|machines| !machines.is_empty())
    }
}

struct PassInput {
    app: tauri::AppHandle,
    machine: String,
    listing: Option<Local>,
    plan: PassPlan,
    /// Where other machines' fetches and the imports' listings run from the pass's thread.
    runtime: tokio::runtime::Handle,
}

/// Why a machine's pass failed: it couldn't be listed or read, or it stopped answering partway. None when it went.
fn failure_of(result: &Result<PassReport, String>) -> Option<String> {
    match result {
        Err(error) => Some(error.clone()),
        Ok(report) if report.lost => Some(report.first_failure.clone().unwrap_or_else(|| "It stopped answering partway".into())),
        Ok(_) => None,
    }
}

/// Notes how a machine's pass went, for the status and to say since when a machine has failed.
fn note_run(db: &Connection, machine: &str, started: i64, result: &Result<PassReport, String>) {
    let finished = index::now_ms();
    let _writes = index::lock_writes();
    let (report, error) = match result {
        Ok(report) => (report.clone(), report.first_failure.clone()),
        Err(error) => (PassReport::default(), Some(error.clone())),
    };
    let _ = db.execute(
        "INSERT INTO runs(machine, started_at, finished_at, complete, files_listed, files_changed, bytes_read, bytes_new, error) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![machine, started, finished, report.complete, report.files_listed as i64, report.files_changed as i64, report.bytes_read as i64, report.bytes_new as i64, error],
    );
}

/// Keeps each other machine's sessions, one machine at a time, each in a share of its own, in the order their
/// listings come in, so a slow machine is kept last rather than holding up the rest. A machine that couldn't be listed
/// or stopped answering is noted in its own run and doesn't make the archive look like it's failing. Returns whether
/// one has more to keep, and how each went.
fn fleet_pass(db: &Connection, places: &Places, fleet: impl IntoIterator<Item = (Machine, Result<lister::Listing, String>)>, options: &PassOptions, filter: &dyn Fn(&str) -> SessionFilter, runtime: &tokio::runtime::Handle, stop: &dyn Fn() -> bool) -> (Vec<String>, Vec<(String, Option<String>)>) {
    let mut left = Vec::new();
    let mut tried = Vec::new();
    for (machine, listed) in fleet {
        if stop() {
            return (left, tried);
        }
        let started = index::now_ms();
        let result = listed.and_then(|listing| {
            let mut fetch = remote::ShellFetch::on(machine.clone(), runtime.clone());
            let mut files = remote::RemoteFiles::new(&mut fetch, remote::SIZES, options.bytes_per_second);
            let machine_options = PassOptions {
                machine: machine.name().to_string(),
                user_home: listing.home.clone(),
                limits: options.limits,
                bytes_per_second: options.bytes_per_second,
                max_bytes: FLEET_MAX_BYTES,
                max_time: FLEET_MAX_TIME,
                import: false,
                sessions: filter(machine.name()),
            };
            ingest::run_pass_from(db, places, &listing, &machine_options, &mut files, stop)
        });
        // A file changing during a read or a machine going away waits for the next discovery.
        if result.as_ref().is_ok_and(|report| report.budget_spent) {
            left.push(machine.name().to_string());
        }
        tried.push((machine.name().to_string(), failure_of(&result)));
        note_run(db, machine.name(), started, &result);
    }
    (left, tried)
}

/// Runs the pass on a thread of its own at utility priority, so it gives way to everything
/// the user is doing.
fn run_pass_thread(input: PassInput, token: CancellationToken) -> Result<Option<PassReport>, String> {
    let _work = crate::usage::work::Job::ArchivePass.start();
    let PassInput { app, machine, listing, plan, runtime } = input;
    #[cfg(target_os = "macos")]
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
    let dir = index_dir()?;
    let db = open_index(&dir)?;
    let settings = settings(&db)?;
    let Some(archive_id) = index::get_meta(&db, "archiveId")? else {
        return Ok(None);
    };
    if settings.paused || settings.root.is_none() {
        return Ok(None);
    }
    let store = open_main(&settings, &archive_id, device(&dir)).map_err(|(_, error)| error)?;
    saw_main(&db, &store, index::now_ms())?;
    // Tails an older Arbor also kept on this Mac's disk move to the store, the one place for them.
    ingest::drop_local_tails(&db, &dir.join("pending"), &store)?;
    let places = Places { store };
    // Lines left from a pass that stopped before its flush go first.
    journal::flush(&db, &places.store)?;
    // A project the user chose to keep or leave out is found by its sessions' ids in usage.db. If
    // that can't be read, every session follows its machine: kept rather than lost.
    let sessions = if !plan.lists_homes() || settings.projects.is_empty() { Vec::new() } else { project_sessions().unwrap_or_default() };
    let filter = |name: &str| settings.session_filter(name, name == machine, &sessions);
    let options = PassOptions {
        machine: machine.clone(),
        user_home: std::env::var("HOME").ok(),
        limits: classify::LIMITS,
        bytes_per_second: if settings.gentle { GENTLE_READ_RATE } else { READ_RATE },
        max_bytes: PASS_MAX_BYTES,
        max_time: PASS_MAX_TIME,
        import: false,
        sessions: filter(&machine),
    };
    let started = index::now_ms();
    // This Mac's homes failing to list, or waiting to be tried again, is this Mac's trouble, which the archive still
    // says, but the other machines, backups and counting go on.
    let mut result = match listing {
        Some(Local::Listed(listing)) => {
            let mut result = ingest::run_pass(&db, &places, &listing, &options, &|| token.is_cancelled());
            note_run(&db, &machine, started, &result);
            let failure = failure_of(&result);
            if let Ok(report) = &mut result {
                report.machines.push((machine.clone(), failure));
            }
            result
        }
        Some(Local::Failed(error)) => {
            note_run(&db, &machine, started, &Err(error.clone()));
            Ok(PassReport { complete: true, first_failure: Some(error.clone()), machines: vec![(machine.clone(), Some(error))], ..PassReport::default() })
        }
        Some(Local::Waiting(error)) => Ok(PassReport { complete: true, first_failure: Some(error), ..PassReport::default() }),
        None => Ok(PassReport { complete: true, ..PassReport::default() }),
    };
    // Don't launch remote scripts or list backups for a pass that won't reach them. A file
    // changing while read keeps this Mac's run incomplete for trimming, but mustn't starve others.
    if let Some(report) = result.as_mut().ok().filter(|report| !report.budget_spent && !token.is_cancelled()) {
        if plan.lists_homes() && settings.keeps_any() {
            let mut fleet = other_machines_listed(&app, &settings, plan.fleet.as_deref(), &runtime);
            let listings = std::iter::from_fn(|| fleet.blocking_recv());
            let (fleet_left, tried) = fleet_pass(&db, &places, listings, &options, &filter, &runtime, &|| token.is_cancelled());
            report.fleet_left = fleet_left;
            report.machines.extend(tried);
        }
        if plan.imports {
            // Old backups are taken in whole: their sessions aren't in usage.db to be told apart.
            let import_options = PassOptions { max_bytes: IMPORT_MAX_BYTES, max_time: IMPORT_MAX_TIME, sessions: SessionFilter::everything(), ..options };
            let imported = imports::pending(&db).and_then(|pending| {
                let here = pending.into_iter().filter(|import| Path::new(&import.path).is_dir()).collect();
                let list = |import: &imports::PendingImport| runtime.block_on(list_import(&machine, import.roots.clone()));
                imports::run(&db, &places, here, list, &import_options, &|| token.is_cancelled())
            });
            match imported {
                Ok(left) => report.imports_left = left,
                Err(error) => {
                    report.first_failure.get_or_insert(error);
                }
            }
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs());
        if plan.counting {
            let _work = crate::usage::work::Job::Archive.start();
            let count_options = tokens::CountOptions { bytes_per_second: options.bytes_per_second, max_bytes: COUNT_MAX_BYTES, max_time: COUNT_MAX_TIME, now };
            // A version that couldn't be counted is tried again later; it doesn't make the archive
            // itself look like it's failing.
            let counted = tokens::count_pass(&db, &places, &count_options, &|| token.is_cancelled());
            let failure = match &counted {
                Ok(count) => count.first_failure.clone(),
                Err(error) => Some(error.clone()),
            };
            let _ = tokens::note_failure(&db, failure.as_deref());
            report.counting_left = counted.is_ok_and(|count| !count.complete);
        }
        // The tables come last and from the store alone, so they never hold the archive up. Without the engine
        // there's nothing to make them with: turning analytics on fetches it.
        let tables = places.store.root().join(analytics::FOLDER);
        if plan.analytics {
            if let Err(error) = analytics::reset_if_asked(&db, &tables) {
                report.first_failure.get_or_insert(error);
            }
        }
        if let Some(engine) = Some(()).filter(|()| plan.analytics && settings.analytics).and_then(|()| analytics::engine()) {
            let _work = crate::usage::work::Job::Archive.start();
            let extract_options = analytics::ExtractOptions {
                detail: settings.analytics_detail.detail(),
                bytes_per_second: options.bytes_per_second,
                max_bytes: ANALYTICS_MAX_BYTES,
                max_time: ANALYTICS_MAX_TIME,
                merge_at: analytics::MERGE_AT,
                now,
            };
            let extracted = analytics::AnalyticsSession::open(&tables, extract_options.detail).and_then(|mut session| {
                let mut report = session.extract_pass(&db, &places, &engine, &extract_options, &|| token.is_cancelled())?;
                // The proxy's own requests follow, from usage.db: ids, names and numbers.
                let started = std::time::Instant::now();
                let copied = crate::usage::open_usage_database().and_then(|usage| {
                    let mut pricer = crate::usage::proxy_rows::Pricer::load(&usage)?;
                    let prices_fingerprint = pricer.fingerprint();
                    let mut next = |after: u64, limit: u32| crate::usage::proxy_rows::proxy_requests(&usage, &mut pricer, after, limit);
                    let mut proxy = session.proxy_pass(&engine, analytics::MERGE_AT, &prices_fingerprint, &mut next, &|| token.is_cancelled() || started.elapsed() >= ANALYTICS_MAX_TIME)?;
                    // Then how the pull requests the sessions link to stand, from what GitHub has said of them,
                    // and a question to GitHub about the ones it hasn't been asked about lately: a repository and
                    // a number each, as the Projects view asks.
                    let linked = session.linked_pull_requests()?;
                    if !linked.is_empty() && !token.is_cancelled() {
                        let checks = crate::usage::pull_requests::check_rows(&usage, extract_options.detail == session_tables::Detail::Everything)?;
                        (proxy.table_rows, proxy.table_bytes) = session.pull_request_pass(&engine, analytics::MERGE_AT, &checks)?;
                        crate::usage::pull_requests::check_linked(&usage, &linked, index::now_ms())?;
                    }
                    Ok(proxy)
                });
                match copied {
                    Ok(proxy) => {
                        (report.table_rows, report.table_bytes) = (proxy.table_rows, proxy.table_bytes);
                        report.complete &= proxy.complete;
                    }
                    Err(error) => {
                        report.first_failure.get_or_insert(error);
                    }
                }
                Ok(report)
            });
            let _ = analytics::note(&db, &extracted);
            report.analytics_left = extracted.is_ok_and(|extract| !extract.complete);
        }
    }
    let flushed = journal::flush(&db, &places.store);
    {
        let _writes = index::lock_writes();
        if plan.fleet.is_none() {
            let _ = db.execute("DELETE FROM runs WHERE started_at < ?1", [index::now_ms() - RUNS_KEPT_MS]);
        }
        let _ = db.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
    }
    flushed?;
    result.map(Some)
}

async fn run_once(app: &tauri::AppHandle, token: &CancellationToken, plan: PassPlan) -> Result<Option<PassReport>, String> {
    let ready = {
        let app = app.clone();
        blocking(move || {
            let db = open_index(&index_dir()?)?;
            let settings = settings(&db)?;
            if settings.root.is_none() || settings.paused || index::get_meta(&db, "archiveId")?.is_none() {
                return Ok(None);
            }
            this_machine(&app, &db).map(Some)
        }).await?
    };
    let Some(machine) = ready else {
        return Ok(None);
    };
    let listing = if plan.fleet.is_none() {
        let this_mac = agent_homes::this_mac_name(&app.state::<MachineHealthState>().lock());
        // Until Arbor has looked for this Mac's homes, a pass would miss the ones it's about to find.
        if !agent_homes::looked_at(&this_mac) {
            return Ok(None);
        }
        let waiting = app.state::<ArchiveState>().runtime().waiting(&machine, index::now_ms()).map(|retry| retry.error.clone());
        Some(match waiting {
            Some(error) => Local::Waiting(error),
            None => match list_with(&machine, &lister::list_script(&this_mac)).await {
                Ok(listing) => Local::Listed(listing),
                Err(error) => Local::Failed(error.replacen("Couldn't list the agent homes", "Couldn't list this Mac's agent homes", 1)),
            },
        })
    } else {
        None
    };
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let token = token.clone();
    let input = PassInput { app: app.clone(), machine, listing, plan, runtime: tokio::runtime::Handle::current() };
    std::thread::Builder::new()
        .name("arbor-session-archive".into())
        .spawn(move || {
            let _ = sender.send(run_pass_thread(input, token));
        })
        .map_err(|error| format!("Couldn't start the archive pass: {error}"))?;
    receiver.await.map_err(|_| "The archive pass stopped unexpectedly".to_string())?
}

/// List only eligible machines, a few at a time. A full queue stops new listings, so a fast
/// fleet and a slow store can't put the directory trees of every machine in memory at once.
fn other_machines_listed(app: &tauri::AppHandle, settings: &Settings, only: Option<&[String]>, runtime: &tokio::runtime::Handle) -> tokio::sync::mpsc::Receiver<(Machine, Result<lister::Listing, String>)> {
    use futures_util::stream::{self, StreamExt};
    let now = index::now_ms();
    let waiting: HashSet<String> = {
        let state = app.state::<ArchiveState>();
        let pass = state.runtime();
        pass.retries.keys().filter(|name| pass.waiting(name, now).is_some()).cloned().collect()
    };
    let machines: Vec<Machine> = {
        let state = app.state::<MachineHealthState>();
        let inner = state.lock();
        inner
            .series
            .values()
            .filter(|series| !series.local && shell::runs_scripts(series) && settings.lists(&series.host.machine))
            .filter(|series| only.is_none_or(|names| names.contains(&series.host.machine)))
            .filter(|series| agent_homes::looked_at(&series.host.machine) && !waiting.contains(&series.host.machine))
            .map(Machine::listed)
            .collect()
    };
    let (sender, receiver) = tokio::sync::mpsc::channel(1);
    runtime.spawn(stream::iter(machines).for_each_concurrent(LISTINGS_AT_ONCE, move |machine| {
        let sender = sender.clone();
        async move {
            if sender.is_closed() {
                return;
            }
            let listing = list_on(&machine, &lister::list_script(machine.name())).await;
            let _ = sender.send((machine, listing)).await;
        }
    }));
    receiver
}

/// What Sync's last scans let Arbor trim on each of `machines`: the Claude Code homes it lists there, unless a managed
/// policy sets cleanupPeriodDays. `apply_trim` writes only to these, and the standings say so.
fn trim_writable(app: &tauri::AppHandle, machines: Vec<String>) -> trim::Writable {
    let state = app.state::<MachineHealthState>();
    let inner = state.lock();
    trim::Writable::new(machines.into_iter().filter_map(|machine| {
        let (_, setup) = super::setup::covered_machine(&inner, &machine).ok()?;
        let homes = setup.leave_to_policy(&machine, super::setup::ItemKind::Setting, &["cleanupPeriodDays"]).is_ok().then(|| {
            setup.agent_homes().into_iter().filter(|(agent, _)| *agent == super::setup::HomeAgent::Claude).map(|(_, path)| path.to_string()).collect()
        });
        Some((machine, homes))
    }))
}

/// Each Claude Code home's standing with trimming, and what to write there (`trim::plan`).
fn trim_plans(db: &Connection, settings: &Settings, now: i64, writable: &trim::Writable) -> Result<Vec<(trim::Home, Option<trim::HomeTrim>, Option<trim::Want>)>, String> {
    // With no archive there's nothing to vouch for a home, so trimming is off and Arbor's own are put back.
    let days = settings.trim_days.filter(|_| settings.root.is_some());
    let this = index::get_meta(db, "thisMachine")?.unwrap_or_default();
    let mut machines: HashMap<String, trim::MachineKept> = HashMap::new();
    let mut plans = Vec::new();
    for home in trim::homes(db)? {
        let kept = match machines.get(&home.machine) {
            Some(kept) => *kept,
            None => {
                let keeps = !settings.paused && (home.machine == this || settings.keeps(&home.machine));
                let kept = trim::machine_kept(db, &home.machine, keeps, now - trim::FRESH_RUN_MS)?;
                machines.insert(home.machine.clone(), kept);
                kept
            }
        };
        let unkept = match days {
            Some(days) if kept.confirmed && home.managed() => trim::unkept_before(db, home.source_id, trim::must_be_kept_before(days, now))?,
            _ => 0,
        };
        let (standing, want) = trim::plan(&home, days, kept, unkept, writable.access(&home));
        plans.push((home, standing, want));
    }
    Ok(plans)
}

/// A machine a trim write failed on isn't tried again until this long after.
const TRIM_REST: Duration = Duration::from_secs(30 * 60);
static TRIM_RESTING: Mutex<BTreeMap<String, i64>> = Mutex::new(BTreeMap::new());
/// One trim at a time: after a pass, or straight after the setting changes.
static TRIMMING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The new settings.json for a home whose cleanupPeriodDays Arbor sets to `want`, or None to leave it. It's read
/// again here, so a value set by hand since the listing is left alone: only one that's missing, keeps sessions for
/// years, or is `trimmed` (the days Arbor set) is changed.
fn trim_edit(content: Option<&str>, want: trim::Want, trimmed: Option<u32>) -> Result<Option<String>, String> {
    super::attention::set_claude_setting(content, "cleanupPeriodDays", want.days().into(), |current| {
        let days = current.and_then(serde_json::Value::as_u64);
        let managed = current.is_none() || days.is_some_and(|days| days >= u64::from(trim::KEEP_AT_LEAST_DAYS) || Some(days) == trimmed.map(u64::from));
        let done = match want {
            trim::Want::Trim(target) => days == Some(u64::from(target)),
            trim::Want::Keep => days.is_some_and(|days| days >= u64::from(trim::KEEP_AT_LEAST_DAYS)),
        };
        !managed || done
    })
}

/// Brings each Claude Code home's cleanupPeriodDays in line with trimming: the setting's days where the archive holds
/// everything old enough to go, keeping everything where it can't say, and keeping everything again where Arbor
/// trimmed and trimming is off. Each write is a guarded one, backed up and on Sync › Repo › History. Failures are
/// tried again after a rest.
async fn apply_trim(app: &tauri::AppHandle) {
    let _one = TRIMMING.lock().await;
    let scans = app.clone();
    let plans = blocking(move || {
        let db = open_index(&index_dir()?)?;
        let settings = settings(&db)?;
        let writable = trim_writable(&scans, trim::machines(&db)?);
        trim_plans(&db, &settings, index::now_ms(), &writable)
    })
    .await;
    let plans = match plans {
        Ok(plans) => plans,
        Err(error) => {
            eprintln!("Couldn't work out which agent homes to trim: {error}");
            return;
        }
    };
    let mut by_machine: BTreeMap<String, Vec<(trim::Home, trim::Want)>> = BTreeMap::new();
    for (home, _, want) in plans {
        if let Some(want) = want {
            by_machine.entry(home.machine.clone()).or_default().push((home, want));
        }
    }
    let now = index::now_ms();
    for (machine, wants) in by_machine {
        if TRIM_RESTING.lock().unwrap_or_else(PoisonError::into_inner).get(&machine).is_some_and(|until| *until > now) {
            continue;
        }
        // Only homes the setup scan knows as Claude Code's, where no managed policy sets the days.
        let found = {
            let state = app.state::<MachineHealthState>();
            let inner = state.lock();
            super::setup::covered_machine(&inner, &machine).ok().filter(|(_, setup)| setup.leave_to_policy(&machine, super::setup::ItemKind::Setting, &["cleanupPeriodDays"]).is_ok()).map(|(target, setup)| {
                let known = setup.agent_homes();
                let wants: Vec<(trim::Home, trim::Want)> =
                    wants.into_iter().filter(|(home, _)| known.iter().any(|(agent, path)| *agent == super::setup::HomeAgent::Claude && *path == home.label)).collect();
                (target, wants)
            })
        };
        let Some((target, wants)) = found else { continue };
        let mut groups: BTreeMap<(trim::Want, Option<u32>), Vec<trim::Home>> = BTreeMap::new();
        for (home, want) in wants {
            groups.entry((want, home.trimmed)).or_default().push(home);
        }
        let mut failed = false;
        for ((want, trimmed), homes) in groups {
            let labels: Vec<String> = homes.iter().map(|home| home.label.clone()).collect();
            let edits = super::attention::edit_claude_settings(|| &target, &labels, super::guarded_writes::ChangeKind::TrimSessions, |content| trim_edit(content, want, trimmed), true).await;
            let edits = match edits {
                Ok(edits) => edits,
                Err(error) => {
                    eprintln!("Couldn't trim the agent homes on {machine}: {error}");
                    failed = true;
                    continue;
                }
            };
            let noted = blocking(move || {
                let db = open_index(&index_dir()?)?;
                let mut failed = false;
                for edit in edits {
                    match (edit.error, homes.iter().find(|home| home.label == edit.home)) {
                        (None, Some(home)) => trim::note_written(&db, home.source_id, want)?,
                        _ => failed = true,
                    }
                }
                Ok(failed)
            })
            .await;
            failed |= noted.unwrap_or(true);
        }
        let mut resting = TRIM_RESTING.lock().unwrap_or_else(PoisonError::into_inner);
        if failed {
            resting.insert(machine, now + TRIM_REST.as_millis() as i64);
        } else {
            resting.remove(&machine);
        }
    }
}

/// A user request always reconciles all sources. Continuing the readers between discoveries
/// must not postpone discovery, or turn five-second catch-ups into five-second home scans.
fn next_pass(pending: Option<PassPlan>, until_discovery: Duration) -> (PassPlan, Duration) {
    match pending {
        Some(plan) if CATCH_UP_AFTER < until_discovery => (plan, CATCH_UP_AFTER),
        _ => (PassPlan::discovery(), until_discovery),
    }
}

pub(crate) async fn run_loop(app: tauri::AppHandle, token: CancellationToken) {
    let mut discovery_at = tokio::time::Instant::now() + FIRST_PASS_AFTER;
    let mut pending = None;
    loop {
        let (mut plan, delay) = next_pass(pending, discovery_at.saturating_duration_since(tokio::time::Instant::now()));
        let state = app.state::<ArchiveState>();
        state.runtime().next_pass_at = Some(index::now_ms() + delay.as_millis() as i64);
        tokio::select! {
            () = token.cancelled() => break,
            () = tokio::time::sleep(delay) => {}
            () = state.wake.notified() => plan = PassPlan::discovery(),
        }
        state.runtime().running = true;
        let discovery = plan.fleet.is_none();
        let trim = plan.lists_homes();
        let outcome = run_once(&app, &token, plan).await;
        pending = record_outcome(&mut state.runtime(), outcome, index::now_ms(), discovery);
        if trim {
            apply_trim(&app).await;
        }
        if discovery {
            discovery_at = tokio::time::Instant::now() + PASS_EVERY;
        }
    }
}

/// Notes how a pass went, and any work that can continue before the next discovery.
fn record_outcome(runtime: &mut Runtime, outcome: Result<Option<PassReport>, String>, now: i64, discovery: bool) -> Option<PassPlan> {
    runtime.running = false;
    let catch_up = match outcome {
        Ok(Some(report)) => {
            for (machine, failure) in &report.machines {
                let Some(error) = failure else {
                    runtime.retries.remove(machine);
                    continue;
                };
                let failures = runtime.retries.get(machine).map_or(0, |retry| retry.failures) + 1;
                runtime.retries.insert(machine.clone(), Retry { failures, at: now + retry_after(failures), error: error.clone() });
            }
            let next = PassPlan::after(&report);
            // A reader or another machine finishing says nothing about this Mac's homes, in
            // particular whether a failed listing has recovered or an incomplete run is safe.
            if discovery {
                runtime.last_pass_at = Some(now);
                runtime.last_complete = report.complete;
            }
            if discovery || report.first_failure.is_some() {
                runtime.last_error = report.first_failure;
            }
            next
        }
        Ok(None) => {
            runtime.last_error = None;
            None
        }
        Err(error) => {
            runtime.last_error = Some(error);
            None
        }
    };
    // The first failure in a row starts the clock; a pass without one stops it.
    runtime.failing_since = runtime.last_error.as_ref().map(|_| runtime.failing_since.unwrap_or(now));
    catch_up
}

#[cfg(test)]
mod tests {
    use super::store::tests::temp_dir;
    use super::*;

    #[test]
    fn a_machines_own_value_overrides_all_machines() {
        let mut settings = Settings { skip_other_machines: true, ..Settings::default() };
        assert!(!settings.keeps("cedar-02"));
        assert!(!settings.keeps_any());
        settings.machines.insert(normalize_machine_name("Cedar 02"), true);
        // Names compare loosely, as everywhere machines are matched.
        assert!(settings.keeps("cedar-02"));
        assert!(settings.keeps_any());
        assert!(!settings.keeps("ci-01"));
        settings.skip_other_machines = false;
        settings.machines.insert("ci01".into(), false);
        assert!(!settings.keeps("ci-01"));
        assert!(settings.keeps("lab-box"));
        // An archive saved before machines had values of their own reads as none.
        let old: Settings = serde_json::from_str(r#"{"root":"/Volumes/Backup","skipOtherMachines":true}"#).unwrap();
        assert!(old.machines.is_empty() && !old.keeps("ci-01"));
    }

    #[test]
    fn a_projects_own_value_wins_over_its_machine_nearest_first() {
        let sessions: Vec<(String, String, String)> = [("A1", "Cedar 02", "Cam/Arbor"), ("B1", "cedar-02", "acme/web"), ("A2", "ci-01", "cam/arbor"), ("C1", "mini", "acme/secret")]
            .iter()
            .map(|(id, machine, repository)| (id.to_string(), machine.to_string(), repository.to_string()))
            .collect();
        let mut settings = Settings::default();
        // No project values: every machine's sessions follow the machine, with nothing looked up.
        assert_eq!(settings.session_filter("cedar-02", false, &sessions), SessionFilter::everything());

        // A project left out everywhere: its sessions go, on every machine, this Mac's too.
        settings.projects.insert("acme/secret".into(), ArchiveProjectKeep { all: Some(false), ..Default::default() });
        let mini = settings.session_filter("mini", true, &sessions);
        assert!(!mini.keeps(Some("c1")) && mini.keeps(Some("a1")) && mini.keeps(None));

        // Kept everywhere but on one machine, where the machine's own value for the project wins.
        let arbor = ArchiveProjectKeep { all: Some(true), machines: BTreeMap::from([(normalize_machine_name("ci-01"), false)]) };
        settings.projects.insert("cam/arbor".into(), arbor);
        assert!(!settings.session_filter("ci-01", false, &sessions).keeps(Some("a2")));

        // A machine that isn't kept still lists, for a project kept on it, and keeps only that
        // project's sessions: not the rest, nor sessions whose project isn't known yet.
        settings.skip_other_machines = true;
        assert!(!settings.keeps("cedar-02") && settings.lists("cedar-02") && settings.keeps_any());
        let cedar = settings.session_filter("cedar-02", false, &sessions);
        assert!(cedar.keeps(Some("a1")) && !cedar.keeps(Some("b1")) && !cedar.keeps(Some("unknown")) && !cedar.keeps(None));

        // Saved settings from before projects had values read as none.
        let old: Settings = serde_json::from_str(r#"{"root":"/Volumes/Backup","machines":{"ci01":false}}"#).unwrap();
        assert!(old.projects.is_empty());
    }

    #[test]
    fn an_archive_is_made_once_and_then_only_used() {
        let base = temp_dir("archive-setup");
        let dir = base.join("app/session-archive");
        let root = base.join("drive/archive.noindex");
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        create_in(&dir, &root, "mini", None).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let db = open_index(&dir).unwrap();
        let archive_id = index::get_meta(&db, "archiveId").unwrap().unwrap();
        let saved = settings(&db).unwrap();
        assert_eq!(saved.root.as_deref(), Some(root.to_string_lossy().as_ref()));
        // A second archive for the same index is refused.
        let other = base.join("drive/other.noindex");
        assert!(create_in(&dir, &other, "mini", None).is_err());
        // The same archive, moved, is used again.
        let moved = base.join("drive/moved.noindex");
        fs::rename(&root, &moved).unwrap();
        use_in(&dir, &moved, "mini", None).unwrap();
        assert_eq!(settings(&db).unwrap().root.as_deref(), Some(moved.to_string_lossy().as_ref()));
        assert_eq!(open_main(&settings(&db).unwrap(), &archive_id, None).map(|_| ()).map_err(|(away, _)| away), Ok(()));
        // Another archive isn't.
        let foreign_dir = base.join("app2");
        let foreign = base.join("drive/foreign.noindex");
        create_in(&foreign_dir, &foreign, "air", None).unwrap();
        assert!(use_in(&dir, &foreign, "mini", None).is_err());
        // Away: the folder gone is a missing drive; another archive in its place is foreign.
        let mut away = settings(&db).unwrap();
        away.root = Some(base.join("unplugged/archive.noindex").to_string_lossy().into_owned());
        assert_eq!(open_main_check(&away, &archive_id, None), Some(Away::Missing));
        away.root = Some(foreign.to_string_lossy().into_owned());
        assert_eq!(open_main_check(&away, &archive_id, None), Some(Away::Foreign));
        away.root = Some(moved.to_string_lossy().into_owned());
        away.mount_point = Some("/Volumes/somewhere-else".into());
        assert_eq!(open_main_check(&away, &archive_id, None), Some(Away::Foreign));
        // Found on the index's own disk when it was put on another drive, it's refused; put there on purpose, it's used.
        away.mount_point = None;
        assert_eq!(open_main_check(&away, &archive_id, device(&dir)), Some(Away::Foreign));
        use_in(&dir, &moved, "mini", device(&dir)).unwrap();
        let own = settings(&db).unwrap();
        assert!(own.own_disk);
        assert_eq!(open_main_check(&own, &archive_id, device(&dir)), None);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn the_status_says_where_things_stand_and_nothing_a_session_says() {
        let base = temp_dir("archive-status");
        let dir = base.join("app/session-archive");
        let db = open_index(&dir).unwrap();
        let off = status_from(&db, &Runtime::default(), None, &trim::Writable::default()).unwrap();
        assert_eq!((off.state, off.main.is_none()), (ArchiveCondition::Off, true));
        let root = base.join("drive/archive.noindex");
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        create_in(&dir, &root, "mini", None).unwrap();
        let catching_up = status_from(&db, &Runtime::default(), None, &trim::Writable::default()).unwrap();
        assert_eq!(catching_up.state, ArchiveCondition::CatchingUp);
        assert!(catching_up.main.as_ref().unwrap().connected);
        let ok = status_from(&db, &Runtime { last_complete: true, ..Runtime::default() }, None, &trim::Writable::default()).unwrap();
        assert_eq!(ok.state, ArchiveCondition::Ok);
        assert!(!ok.warnings.contains(&"own-disk"));
        // Put on this Mac's own disk on purpose, it keeps working and says so.
        let mut own = settings(&db).unwrap();
        own.own_disk = true;
        save_settings(&db, &own).unwrap();
        let on_own_disk = status_from(&db, &Runtime { last_complete: true, ..Runtime::default() }, device(&dir), &trim::Writable::default()).unwrap();
        assert_eq!((on_own_disk.state, on_own_disk.warnings.contains(&"own-disk")), (ArchiveCondition::Ok, true));
        own.own_disk = false;
        save_settings(&db, &own).unwrap();
        let failing = status_from(&db, &Runtime { last_complete: true, last_error: Some("x".into()), ..Runtime::default() }, None, &trim::Writable::default()).unwrap();
        assert_eq!(failing.state, ArchiveCondition::Error);
        let mut paused = settings(&db).unwrap();
        paused.paused = true;
        save_settings(&db, &paused).unwrap();
        assert_eq!(status_from(&db, &Runtime::default(), None, &trim::Writable::default()).unwrap().state, ArchiveCondition::Paused);
        paused.paused = false;
        save_settings(&db, &paused).unwrap();
        // A pass that reaches the store notes when, so a missing drive can say how long it's been away.
        let registered = catching_up.main.as_ref().unwrap().last_seen_at.unwrap();
        let store = open_main(&settings(&db).unwrap(), &catching_up.archive_id.clone().unwrap(), None).unwrap();
        saw_main(&db, &store, registered + 60_000).unwrap();
        drop(store);
        fs::rename(&root, base.join("drive/elsewhere")).unwrap();
        let missing = status_from(&db, &Runtime::default(), None, &trim::Writable::default()).unwrap();
        assert_eq!(missing.state, ArchiveCondition::MainMissing);
        let main = missing.main.unwrap();
        assert!(!main.connected);
        assert_eq!(main.last_seen_at, Some(registered + 60_000));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn each_other_machine_is_kept_on_its_own_and_says_how_it_went_without_a_word_of_a_session() {
        use super::ingest::tests::{walk, Fixture, SECRET_TEXT, SID};
        use super::lister::{list_script, parse, tests::run_list};
        let fixture = Fixture::new("fleet");
        fixture.write(&format!(".claude/projects/-home-me-app/{SID}.jsonl"), &format!("{{\"sessionId\":\"{SID}\",\"text\":\"{SECRET_TEXT}\"}}\n"));
        index::set_meta(&fixture.db, "thisMachine", "mini").unwrap();
        let listing = parse(&run_list("sh", &fixture.home, &list_script("")));
        assert!(!listing.roots.is_empty());
        let options = PassOptions {
            machine: "mini".into(),
            user_home: None,
            limits: classify::LIMITS,
            bytes_per_second: 1 << 40,
            max_bytes: 1 << 40,
            max_time: Duration::from_secs(600),
            import: false,
            sessions: SessionFilter::everything(),
        };
        // This Mac's own run is the status row's to report, not a machine's.
        note_run(&fixture.db, "mini", 1, &Err("The archive's drive isn't connected".into()));
        let runtime = remote::tests::runtime();
        // Both "machines" are this Mac's shell reading temp files; one couldn't be listed.
        let fleet = vec![(Machine::this_mac("air"), Err("ssh: connect to host air port 22: Operation timed out".to_string())), (Machine::this_mac("cedar"), Ok(listing))];
        let (left, tried) = fleet_pass(&fixture.db, &fixture.places, fleet, &options, &|_| SessionFilter::everything(), runtime.handle(), &|| false);
        assert!(left.is_empty(), "nothing left to keep");
        assert_eq!(tried, [("air".to_string(), Some("ssh: connect to host air port 22: Operation timed out".to_string())), ("cedar".to_string(), None)]);
        journal::flush(&fixture.db, &fixture.places.store).unwrap();

        let status = status_from(&fixture.db, &Runtime::default(), None, &trim::Writable::default()).unwrap();
        let machines: Vec<(&str, bool, Option<&str>, bool)> = status.machines.iter().map(|run| (run.machine.as_str(), run.complete, run.error.as_deref(), run.last_ok_at.is_some())).collect();
        assert_eq!(machines, [("air", false, Some("ssh: connect to host air port 22: Operation timed out"), false), ("cedar", true, None, true)]);
        let cedar: Vec<(&str, &str, u64)> = status.sources.iter().map(|source| (source.machine.as_str(), source.label.as_str(), source.kept)).collect();
        assert_eq!(cedar, [("cedar", "~/.claude", 1)]);

        // Of a session, only its bytes are kept, and only in the store's chunks and tails.
        let secret = SECRET_TEXT.as_bytes();
        let contains = |bytes: &[u8]| bytes.windows(secret.len()).any(|window| window == secret);
        assert!(!serde_json::to_string(&status).unwrap().contains(SECRET_TEXT));
        let health = health_from(&fixture.db, &Runtime::default(), None).unwrap();
        assert_eq!(health.state, status.state);
        let payload = serde_json::to_string(&health).unwrap();
        assert!(!payload.contains(SECRET_TEXT) && !payload.contains(SID));
        assert!(!payload.contains("sources") && !payload.contains("totals"));
        fixture.db.execute_batch("PRAGMA wal_checkpoint(PASSIVE);").unwrap();
        for path in [fixture.db_path.clone(), fixture.db_path.with_extension("db-wal")] {
            assert!(!fs::read(&path).is_ok_and(|bytes| contains(&bytes)), "{}", path.display());
        }
        for path in walk(&fixture.places.store.root().join("journal")) {
            assert!(!contains(&fs::read(&path).unwrap()), "{}", path.display());
        }
        let _ = fs::remove_dir_all(&fixture.base);
    }

    #[test]
    fn a_machine_that_keeps_failing_is_tried_less_and_less_often_and_on_its_own() {
        const MINUTE: i64 = 60_000;
        assert_eq!([1, 2, 3, 4, 5, 6, 40].map(retry_after), [0, 5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE, 60 * MINUTE, 60 * MINUTE]);
        let mut runtime = Runtime::default();
        let timed_out = || Some("Couldn't list the agent homes: Timed out after 120s".to_string());
        let pass = |machines: Vec<(&str, Option<String>)>| {
            Ok(Some(PassReport { complete: true, machines: machines.into_iter().map(|(name, failure)| (name.to_string(), failure)).collect(), ..PassReport::default() }))
        };
        // ci-01 times out while cedar-02 is kept: the pass isn't failing, and ci-01 is tried at the next pass.
        assert!(record_outcome(&mut runtime, pass(vec![("ci-01", timed_out()), ("cedar-02", None)]), 0, true).is_none());
        assert_eq!((runtime.last_error.as_deref(), runtime.failing_since), (None, None));
        assert!(runtime.waiting("ci-01", 5 * MINUTE).is_none());
        // A second failure in a row waits a pass more, a third twice that.
        let _ = record_outcome(&mut runtime, pass(vec![("ci-01", timed_out())]), 5 * MINUTE, true);
        assert!(runtime.waiting("ci-01", 10 * MINUTE - 2 * MINUTE).is_some());
        assert!(runtime.waiting("ci-01", 10 * MINUTE).is_none());
        let _ = record_outcome(&mut runtime, pass(vec![("ci-01", timed_out())]), 10 * MINUTE, true);
        assert_eq!(runtime.waiting("ci-01", 15 * MINUTE).map(|retry| (retry.failures, retry.at)), Some((3, 20 * MINUTE)));
        assert!(runtime.waiting("cedar-02", 15 * MINUTE).is_none());
        // Once it's kept again, it's let go.
        let _ = record_outcome(&mut runtime, pass(vec![("ci-01", None)]), 20 * MINUTE, true);
        assert!(runtime.retries.is_empty());
    }

    #[test]
    fn this_mac_failing_to_list_is_the_archives_trouble_but_not_a_pass_to_hurry() {
        let mut runtime = Runtime::default();
        let error = "Couldn't list this Mac's agent homes: Timed out after 120s".to_string();
        let failed = Ok(Some(PassReport { complete: true, first_failure: Some(error.clone()), machines: vec![("mini".into(), Some(error.clone()))], ..PassReport::default() }));
        assert!(record_outcome(&mut runtime, failed, 1_000, true).is_none(), "the next pass comes at its usual time");
        assert_eq!((runtime.last_error.as_deref(), runtime.failing_since), (Some(error.as_str()), Some(1_000)));
        assert_eq!(runtime.retries.get("mini").map(|retry| retry.error.as_str()), Some(error.as_str()));
        // Waiting out its retry, the pass still says why.
        let waiting = Ok(Some(PassReport { complete: true, first_failure: Some(error.clone()), ..PassReport::default() }));
        let _ = record_outcome(&mut runtime, waiting, 2_000, true);
        assert_eq!((runtime.last_error.as_deref(), runtime.failing_since), (Some(error.as_str()), Some(1_000)));
        assert_eq!(runtime.retries.get("mini").map(|retry| retry.failures), Some(1), "a pass that didn't try isn't another failure");
    }

    #[test]
    fn a_short_retry_only_runs_unfinished_work_and_never_defers_discovery() {
        let complete = PassReport { complete: true, ..PassReport::default() };
        let counting = PassReport { counting_left: true, ..complete.clone() };
        let next = PassPlan::after(&counting).unwrap();
        assert!(!next.lists_homes() && !next.imports && !next.analytics && next.counting);
        let analytics = PassReport { analytics_left: true, ..complete.clone() };
        let next = PassPlan::after(&analytics).unwrap();
        assert!(!next.lists_homes() && !next.imports && !next.counting && next.analytics);
        let (retry, delay) = next_pass(Some(next), PASS_EVERY);
        assert_eq!(delay, CATCH_UP_AFTER);
        assert!(!retry.lists_homes());
        let left = Duration::from_secs(2);
        assert_eq!(next_pass(Some(retry), left), (PassPlan::discovery(), left));
        assert_eq!(next_pass(None, left), (PassPlan::discovery(), left));

        let import = PassReport { imports_left: true, ..complete.clone() };
        let next = PassPlan::after(&import).unwrap();
        assert!(next.imports && !next.lists_homes() && next.counting && next.analytics);
        let fleet = PassReport { fleet_left: vec!["cedar".into()], ..complete };
        let next = PassPlan::after(&fleet).unwrap();
        assert!(next.lists_homes() && !next.imports && next.counting && next.analytics);
        assert_eq!(next.fleet, Some(vec!["cedar".into()]));
        let spent = PassReport { budget_spent: true, ..PassReport::default() };
        assert_eq!(PassPlan::after(&spent), Some(PassPlan::discovery()));
        assert!(PassPlan::after(&PassReport { complete: false, ..PassReport::default() }).is_none(), "a file changing mid-read waits");
    }

    #[test]
    fn a_derived_retry_cannot_vouch_for_a_missing_or_incomplete_home() {
        let mut runtime = Runtime::default();
        let local = PassReport { complete: false, first_failure: Some("x".into()), counting_left: true, ..PassReport::default() };
        assert!(record_outcome(&mut runtime, Ok(Some(local)), 1_000, true).is_some());
        let done = PassReport { complete: true, ..PassReport::default() };
        assert!(record_outcome(&mut runtime, Ok(Some(done)), 2_000, false).is_none());
        assert_eq!((runtime.last_pass_at, runtime.last_complete), (Some(1_000), false));
        assert_eq!((runtime.last_error.as_deref(), runtime.failing_since), (Some("x"), Some(1_000)));
    }

    #[test]
    fn failing_is_timed_from_the_first_failure_in_a_row() {
        let mut runtime = Runtime::default();
        let finished = |complete| Ok(Some(PassReport { complete, ..PassReport::default() }));
        assert!(record_outcome(&mut runtime, finished(true), 1_000, true).is_none());
        assert_eq!((runtime.last_pass_at, runtime.failing_since), (Some(1_000), None));
        assert!(record_outcome(&mut runtime, Err("The archive's drive isn't connected".into()), 2_000, true).is_none());
        assert!(record_outcome(&mut runtime, Err("The archive's drive isn't connected".into()), 3_000, true).is_none());
        assert_eq!((runtime.last_pass_at, runtime.failing_since), (Some(1_000), Some(2_000)));
        // A pass that kept going but couldn't read a file is still failing.
        let partial = Ok(Some(PassReport { complete: false, budget_spent: true, first_failure: Some("x".into()), ..PassReport::default() }));
        assert!(record_outcome(&mut runtime, partial, 4_000, true).is_some());
        assert_eq!(runtime.failing_since, Some(2_000));
        assert!(record_outcome(&mut runtime, finished(true), 5_000, true).is_none());
        assert_eq!((runtime.last_error.as_deref(), runtime.failing_since), (None, None));
        // Tokens still to count bring the next pass forward, without looking like trouble.
        assert!(record_outcome(&mut runtime, Ok(Some(PassReport { complete: true, counting_left: true, ..PassReport::default() })), 5_500, true).is_some());
        assert_eq!((runtime.last_complete, runtime.failing_since), (true, None));
        // So do transcripts still to read into the analytics tables.
        assert!(record_outcome(&mut runtime, Ok(Some(PassReport { complete: true, analytics_left: true, ..PassReport::default() })), 5_600, true).is_some());
        // Paused or not set up: nothing's failing.
        let _ = record_outcome(&mut runtime, Err("x".into()), 6_000, true);
        let _ = record_outcome(&mut runtime, Ok(None), 7_000, true);
        assert_eq!(runtime.failing_since, None);
    }
}
