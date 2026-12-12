//! Unpriced summaries for complete hours. Only the hour identities live in SQLite: reading history
//! never takes the writer lock or creates another copy of account or session metadata on disk.
//! The trigger changes an identity in the same transaction as its events. A reader sees the identities
//! and events in one snapshot; even a slow fill finishing after a prune cannot publish under a new id.

use super::*;
use std::sync::Arc;

pub(super) const HOUR: i64 = 3_600_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_UNPACKED: usize = 8 * 1024 * 1024;
const MAX_ENTRY: usize = MAX_BYTES / 8;
const WEEK: i64 = 7 * 24;
const MAX_ITEMS: usize = 8192;

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Kind {
    Overview,
    Breakdown,
    Analysis,
    RequestCount,
    Sessions,
}

type Key = (Kind, [u8; 32]);
#[derive(Default)]
struct Cache {
    entries: HashMap<Key, Arc<[u8]>>,
    order: std::collections::VecDeque<Key>,
    bytes: usize,
    // One oversized prefix marker per report. Retry in weekly pieces until its newest
    // hour changes, rather than trying to serialize the same oversized value every time.
    split: HashMap<Kind, [u8; 16]>,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

impl Cache {
    // FIFO, not LRU: every hit on a long range must be O(1). Skip oversize entries rather than
    // evicting the working set for a single high-cardinality range.
    fn put(&mut self, key: Key, bytes: Vec<u8>) {
        if bytes.len() > MAX_ENTRY || self.entries.contains_key(&key) {
            return;
        }
        while self.bytes + bytes.len() > MAX_BYTES || self.entries.len() >= MAX_ITEMS {
            let Some(old) = self.order.pop_front() else { break };
            if let Some(value) = self.entries.remove(&old) {
                self.bytes -= value.len();
            }
        }
        self.bytes += bytes.len();
        self.order.push_back(key);
        self.entries.insert(key, bytes.into());
    }
}

/// Only requests selected by time alone compose this way. Derive eligibility with the same builder
/// as the raw SQL so a new filter automatically takes the raw path until explicitly handled.
fn range(query: &UsageQuery) -> Option<(i64, i64)> {
    let other = UsageQuery {
        start: None,
        end: None,
        ..query.clone()
    };
    if !build_usage_filter(&other).clause.is_empty() {
        return None;
    }
    let start = query.start.as_deref().and_then(parse_timestamp_millis).unwrap_or(i64::MIN);
    let end = query.end.as_deref().and_then(parse_timestamp_millis).unwrap_or(i64::MAX);
    (end.saturating_sub(start) >= HOUR).then_some((start, end))
}

struct Limited<'a>(&'a mut Vec<u8>);
impl std::io::Write for Limited<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > MAX_UNPACKED - self.0.len() {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        // A previous entry can leave an odd capacity. Don't let geometric growth double
        // a 5 MiB scratch buffer to 10 MiB when the next entry needs only 6 MiB.
        if self.0.len() + bytes.len() > self.0.capacity() && self.0.capacity() > MAX_UNPACKED / 2 {
            self.0.reserve_exact(MAX_UNPACKED - self.0.len());
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn fold<T: Serialize + serde::de::DeserializeOwned>(
    connection: &Connection,
    query: &UsageQuery,
    kind: Kind,
    mut read: impl FnMut(&UsageSqlFilter) -> Result<T, String>,
    mut add: impl FnMut(T),
) -> Result<(), String> {
    let Some((start, end)) = range(query).filter(|_| connection.is_autocommit()) else {
        add(read(&build_usage_filter(query))?);
        return Ok(());
    };
    let tx = connection.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut statement = tx
        .prepare_cached("SELECT hour, stamp FROM usage_hour_versions WHERE hour BETWEEN ? AND ? ORDER BY hour DESC")
        .map_err(|e| format!("Failed to read usage hours: {e}"))?;
    let hours = statement
        .query_map(params![start.div_euclid(HOUR), end.div_euclid(HOUR)], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, [u8; 16]>(1)?))
        })
        .map_err(|e| e.to_string())?;
    // Today and yesterday (relative to the last selected hour) stay granular. Time ranges
    // and oversized histories use weekly pieces for the rest. Partial edges always stand
    // alone: no summary ever contains a fraction of its stamped hours.
    let mut hours = hours.peekable();
    let mut hot = None;
    let mut split = false;
    let mut packed = 0;
    let mut decoder = zstd::bulk::Decompressor::new().ok();
    let mut encoder = None;
    let mut unpacked = Vec::new();
    let mut items = 0;
    while let Some(hour) = hours.next() {
        let (hour, stamp) = hour.map_err(|e| e.to_string())?;
        let last = (hour + 1).checked_mul(HOUR).map_or(i64::MAX, |next| next - 1);
        if items >= MAX_ITEMS / 4 || packed >= MAX_BYTES / 4 {
            add(read(&UsageSqlFilter {
                clause: " WHERE timestamp_ms BETWEEN ? AND ?".into(),
                params: vec![start.into(), last.min(end).into()],
            })?);
            break;
        }
        items += 1;
        let mut first = hour.saturating_mul(HOUR);
        let mut stamps = Sha256::new();
        stamps.update(hour.to_le_bytes());
        stamps.update(stamp);
        let mut count = 1;
        let hot_since = *hot.get_or_insert(hour.div_euclid(24) * 24 - 24);
        // In a cold all-time read, walking the timestamp index for the whole database
        // causes a random table lookup per request. Scan the settled prefix in storage
        // order once. Keep recent writes out of its key, including over hour boundaries.
        let prefix = start == i64::MIN && end == i64::MAX && hour < hot_since;
        if prefix && !split {
            split = CACHE.lock().unwrap_or_else(PoisonError::into_inner).split.get(&kind) == Some(&stamp);
        }
        let sequential = prefix && !split;
        if hour < hot_since && last <= end {
            let boundary = if sequential { i64::MIN } else { hour.div_euclid(WEEK) * WEEK };
            while let Some(Ok(&(next, stamp))) = hours.peek().map(Result::as_ref) {
                if next < boundary || next.saturating_mul(HOUR) < start {
                    break;
                }
                stamps.update(next.to_le_bytes());
                stamps.update(stamp);
                count += 1;
                first = next.saturating_mul(HOUR);
                hours.next();
            }
        }
        let complete = start <= first && end >= last;
        let key = (kind, stamps.finalize().into());
        if complete {
            let cached = {
                let cache = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
                cache
                    .entries
                    .get(&key)
                    .or_else(|| match kind {
                        Kind::Overview | Kind::Analysis => cache.entries.get(&(Kind::Breakdown, key.1)),
                        _ => None,
                    })
                    .cloned()
            };
            if let Some(value) = cached.and_then(|data| {
                unpacked.clear();
                let size = zstd::zstd_safe::get_frame_content_size(&data).ok()??;
                if size > MAX_UNPACKED as u64 {
                    return None;
                }
                unpacked.reserve_exact(size as usize);
                decoder.as_mut()?.decompress_to_buffer(&data, &mut unpacked).ok()?;
                packed += data.len();
                serde_json::from_slice(&unpacked).ok()
            }) {
                work::reused(count);
                add(value);
                continue;
            }
        }
        let value = read(&UsageSqlFilter {
            // A count can stay entirely in the timestamp index; it needs no table lookups.
            clause: if sequential && kind != Kind::RequestCount {
                " NOT INDEXED WHERE timestamp_ms BETWEEN ? AND ?"
            } else {
                " WHERE timestamp_ms BETWEEN ? AND ?"
            }
            .into(),
            params: vec![first.max(start).into(), last.min(end).into()],
        })?;
        if complete {
            // Names, dimensions and keys repeat. Keep only packed bytes, not thousands of
            // individually allocated strings after the window has closed.
            unpacked.clear();
            // Stop before a giant field can allocate beyond the scratch limit. No second
            // database read on overflow: this result is still the right answer.
            let data = serde_json::to_writer(Limited(&mut unpacked), &value).ok().and_then(|()| {
                if encoder.is_none() {
                    encoder = zstd::bulk::Compressor::new(1).ok();
                }
                encoder.as_mut()?.compress(&unpacked).ok()
            });
            if let Some(data) = data.filter(|data| data.len() <= MAX_ENTRY) {
                packed += data.len();
                CACHE.lock().unwrap_or_else(PoisonError::into_inner).put(key, data);
            } else if sequential {
                CACHE.lock().unwrap_or_else(PoisonError::into_inner).split.insert(kind, stamp);
            }
        }
        add(value);
    }
    Ok(())
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Overview {
    pub(super) totals: OverviewSums,
    pub(super) hours: HashMap<String, HourSums>,
    pub(super) blocks: Option<HashMap<i64, HourSums>>,
    pub(super) by_key: HashMap<String, machines::KeyUsage>,
    pub(super) analysis: Option<UsageAnalysisAccumulator>,
    pub(super) groups: Vec<UsageCostGroup>,
}

// Pricing is not additive across hours. For example, long input changes the priority multiplier
// for the entire group. Re-form the exact groups, in the original order, before resolving prices.
impl UsageCostGroup {
    fn dimensions(&self) -> [&str; 7] {
        [
            &self.model,
            &self.alias,
            &self.service_tier,
            &self.response_service_tier,
            &self.executor_type,
            &self.provider,
            &self.auth_type,
        ]
    }

    fn combine(&mut self, other: &Self) {
        self.requests += other.requests;
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        let a = &mut self.tokens;
        let b = &other.tokens;
        a.input = a.input.saturating_add(b.input);
        a.output = a.output.saturating_add(b.output);
        a.cache_read = a.cache_read.saturating_add(b.cache_read);
        a.cache_creation = a.cache_creation.saturating_add(b.cache_creation);
        a.long_input = a.long_input.saturating_add(b.long_input);
        a.long_output = a.long_output.saturating_add(b.long_output);
        a.long_cache_read = a.long_cache_read.saturating_add(b.long_cache_read);
        a.long_cache_creation = a.long_cache_creation.saturating_add(b.long_cache_creation);
    }
}

pub(super) fn overview(connection: &Connection, query: &UsageQuery) -> Result<Overview, String> {
    let blocks = wants_five_minute_timeline(query);
    let analysis = query.include_analysis == Some(true);
    if blocks || range(query).is_none() || !connection.is_autocommit() {
        return read_overview(connection, &build_usage_filter(query), blocks, analysis);
    }
    let mut result = Overview {
        analysis: analysis.then(Default::default),
        ..Default::default()
    };
    fold(
        connection,
        query,
        if analysis { Kind::Breakdown } else { Kind::Overview },
        |filter| read_overview(connection, filter, false, analysis),
        |part| {
            let a = &mut result.totals;
            let b = part.totals;
            a.requests += b.requests;
            a.success += b.success;
            a.failure += b.failure;
            a.canceled += b.canceled;
            for (sum, value) in a.tokens.iter_mut().zip(b.tokens) {
                *sum = sum.saturating_add(value);
            }
            a.latency = a.latency.saturating_add(b.latency);
            a.tps_output = a.tps_output.saturating_add(b.tps_output);
            a.tps_time = a.tps_time.saturating_add(b.tps_time);
            a.tps_samples += b.tps_samples;
            a.first_ms = earliest(a.first_ms, b.first_ms);
            a.last_ms = a.last_ms.max(b.last_ms);
            for (hour, b) in part.hours {
                // Local hours can straddle UTC boundaries or repeat when the clocks go back.
                let a = result.hours.entry(hour).or_default();
                a.requests += b.requests;
                a.success += b.success;
                a.failure += b.failure;
                a.canceled += b.canceled;
                a.tokens = a.tokens.saturating_add(b.tokens);
                a.first_ms = earliest(a.first_ms, b.first_ms);
            }
            for (key, sums) in part.by_key {
                result.by_key.entry(key).or_default().merge(sums);
            }
            if let (Some(a), Some(b)) = (&mut result.analysis, part.analysis) {
                a.merge(b);
            }
            result.groups.extend(part.groups);
        },
    )?;
    result.groups.sort_unstable_by(|a, b| a.dimensions().cmp(&b.dimensions()));
    result.groups.dedup_by(|b, a| {
        if a.dimensions() != b.dimensions() {
            return false;
        }
        a.combine(b);
        true
    });
    Ok(result)
}

fn earliest(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    a.into_iter().chain(b).min()
}

impl UsageAnalysisAccumulator {
    fn merge(&mut self, other: Self) {
        for (ours, theirs) in self.categories.iter_mut().zip(other.categories) {
            for (key, value) in theirs {
                ours.entry(key)
                    .and_modify(|a| {
                        a.requests += value.requests;
                        a.failures += value.failures;
                        a.tokens = a.tokens.saturating_add(value.tokens);
                    })
                    .or_insert(value);
            }
        }
        for (key, (remark, display)) in other.key_labels {
            let labels = self.key_labels.entry(key).or_default();
            if remark > labels.0 {
                labels.0 = remark;
            }
            if display > labels.1 {
                labels.1 = display;
            }
        }
        for (ours, theirs) in [(&mut self.by_index, other.by_index), (&mut self.by_source, other.by_source)] {
            for (key, value) in theirs {
                ours.entry(key)
                    .and_modify(|a| {
                        if a.label < value.label {
                            a.label.clone_from(&value.label);
                        }
                        a.requests += value.requests;
                        a.failures += value.failures;
                        a.tokens = a.tokens.saturating_add(value.tokens);
                    })
                    .or_insert(value);
            }
        }
    }
}

/// The standalone breakdown doesn't need pricing, the machine map or the timeline. A full
/// overview with breakdown already contains everything it needs, under the same stamps.
pub(super) fn analysis(connection: &Connection, query: &UsageQuery) -> Result<UsageAnalysisAccumulator, String> {
    let mut result = UsageAnalysisAccumulator::default();
    fold(
        connection,
        query,
        Kind::Analysis,
        |filter| {
            let sql = format!(
                "SELECT failed != 0, canceled != 0, total_tokens, api_key_hash, {ANALYSIS_COLUMNS} FROM usage_events{}",
                filter.clause
            );
            let mut statement = connection.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let mut rows = statement
                .query(params_from_iter(filter.params.iter()))
                .map_err(|e| e.to_string())?;
            let mut analysis = UsageAnalysisAccumulator::default();
            let mut count = 0;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                analysis.add(row, 4, [0, 1, 2, 3]).map_err(|e| e.to_string())?;
                count += 1;
            }
            work::folded(count);
            Ok(Overview {
                analysis: Some(analysis),
                ..Default::default()
            })
        },
        |part| {
            if let Some(analysis) = part.analysis {
                result.merge(analysis);
            }
        },
    )?;
    Ok(result)
}

/// The unfiltered Requests page counts an index larger than the page cache on every
/// refresh. Reuse the settled count while live traffic changes only the newest hour.
pub(super) fn request_count(connection: &Connection, query: &UsageQuery, filter: &UsageSqlFilter) -> Result<usize, String> {
    let read = |filter: &UsageSqlFilter| {
        let sql = format!("SELECT COUNT(*) FROM usage_events{}", filter.clause);
        connection
            .query_row(&sql, params_from_iter(filter.params.iter()), |row| row.get::<_, i64>(0))
            .map(from_sql_i64)
            .map_err(|error| format!("Failed to count SQLite usage events: {error}"))
    };
    let mut total = 0_u64;
    if filter.clause.is_empty() {
        fold(connection, query, Kind::RequestCount, read, |count| total += count)?;
    } else {
        total = read(filter)?;
    }
    Ok(total.min(usize::MAX as u64) as usize)
}

pub(super) fn sessions(
    connection: &Connection,
    query: &UsageQuery,
    prices: &HashMap<String, ModelPrice>,
) -> Result<HashMap<String, UsageSessionTally>, String> {
    let mut groups = Vec::new();
    // Sessions are matched to machines after the entire tree is assembled.
    let query = UsageQuery {
        machine: None,
        ..query.clone()
    };
    if range(&query).is_none() || !connection.is_autocommit() {
        return load_usage_session_tallies(
            connection,
            &usage_filter_and(&build_usage_filter(&query), "session_id <> ''"),
            prices,
        );
    }
    fold(
        connection,
        &query,
        Kind::Sessions,
        |filter| read_session_groups(connection, &usage_filter_and(filter, "session_id <> ''")),
        |part| groups.extend(part),
    )?;
    groups.sort_unstable_by(|a, b| {
        a.session_id
            .cmp(&b.session_id)
            .then_with(|| a.cost.dimensions().cmp(&b.cost.dimensions()))
    });
    groups.dedup_by(|b, a| {
        if a.session_id != b.session_id || a.cost.dimensions() != b.cost.dimensions() {
            return false;
        }
        a.cost.combine(&b.cost);
        a.started_at_ms = a.started_at_ms.min(b.started_at_ms);
        a.last_active_at_ms = a.last_active_at_ms.max(b.last_active_at_ms);
        a.failures += b.failures;
        a.canceled += b.canceled;
        a.reasoning_tokens = a.reasoning_tokens.saturating_add(b.reasoning_tokens);
        if a.parent_session_id < b.parent_session_id {
            a.parent_session_id = b.parent_session_id.take();
        }
        if a.user_agent < b.user_agent {
            a.user_agent = b.user_agent.take();
        }
        if a.api_key_hash < b.api_key_hash {
            a.api_key_hash = std::mem::take(&mut b.api_key_hash);
        }
        true
    });
    let mut tallies = HashMap::new();
    add_session_groups(&mut tallies, groups, prices);
    Ok(tallies)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert(db: &Connection, hour: i64, input: i64) {
        schema::insert_request(db,
            "timestamp_ms, latency_ms, input_tokens, total_tokens, model, provider, service_tier, session_id, user_agent, api_key_hash, source, auth_index, api_key_remark",
            params![hour * HOUR + 1, 30, input, input, "gpt-5.5", "codex", "priority", "s", format!("agent-{hour}"), "k", format!("source-{hour}"), "one", format!("remark-{hour}")]);
    }

    fn snapshots(db: &Connection, query: &UsageQuery) -> (Value, Value) {
        let overview = load_usage_overview(db, query).unwrap();
        let sessions = load_usage_sessions(db, query, &GuiConfigFile::default(), 12 * HOUR).unwrap();
        (
            serde_json::to_value(overview).unwrap(),
            serde_json::to_value(sessions).unwrap(),
        )
    }

    fn compare(db: &Connection, query: &UsageQuery) {
        // An existing transaction deliberately bypasses all summaries.
        let raw = snapshots(&db.unchecked_transaction().unwrap(), query);
        assert_eq!(snapshots(db, query), raw);
        assert_eq!(snapshots(db, query), raw);
    }

    #[test]
    fn cached_hours_preserve_price_groups_labels_and_partial_edges_after_writes() {
        let db = schema::test_database();
        for hour in -1..12 {
            insert(&db, hour, if hour == 4 { 350_000 } else { 100 });
        }
        let query = UsageQuery {
            include_analysis: Some(true),
            ..Default::default()
        };
        compare(&db, &query);
        let _sample = work::Job::Overview.start();
        let before = work::thread_counts();
        snapshots(&db, &query);
        let (rows, hits) = work::thread_counts();
        assert_eq!(rows, before.0);
        assert_eq!(hits - before.1, 26);
        let stamp = |ms| DateTime::<chrono::Utc>::from_timestamp_millis(ms).map(|v| v.to_rfc3339());
        compare(
            &db,
            &UsageQuery {
                start: stamp(2),
                end: stamp(9 * HOUR + 1),
                ..query.clone()
            },
        );
        compare(
            &db,
            &UsageQuery {
                model: Some("another".into()),
                ..query.clone()
            },
        );
        insert(&db, 6, 200);
        let before = work::thread_counts();
        compare(&db, &query);
        assert_eq!(work::thread_counts().1 - before.1, 50, "only the changed hour misses");
        db.execute(
            "UPDATE usage_events SET timestamp_ms = 1, total_tokens = 700 WHERE timestamp_ms = ?",
            [4 * HOUR + 1],
        )
        .unwrap();
        compare(&db, &query);
        db.execute("DELETE FROM usage_events WHERE timestamp_ms < ?", [8 * HOUR])
            .unwrap();
        compare(&db, &query);
        let other = schema::test_database();
        insert(&other, 9, 500);
        compare(&other, &query);
    }

    #[test]
    fn settled_hours_reuse_work_across_new_requests_but_never_across_backfills() {
        let db = schema::test_database();
        let plain = UsageQuery::default();
        let breakdown = UsageQuery {
            include_analysis: Some(true),
            ..plain.clone()
        };
        let config = GuiConfigFile::default();
        for hour in [-200, -3, 0, 1, 80, 169, 420, 421] {
            insert(&db, hour, if hour == -3 { 350_000 } else { 100 });
        }
        // A plain overview lacks a breakdown. The independent, narrower projection must
        // agree with the full one, whether it ran first or has a rich cached result.
        compare(&db, &plain);
        let analysis = |query: &UsageQuery| serde_json::to_value(load_usage_analysis(&db, query, &config).unwrap()).unwrap();
        let expected = |query: &UsageQuery| {
            serde_json::to_value(
                load_usage_overview(&db.unchecked_transaction().unwrap(), query)
                    .unwrap()
                    .analysis
                    .unwrap(),
            )
            .unwrap()
        };
        assert_eq!(analysis(&plain), expected(&breakdown));
        compare(&db, &breakdown);
        insert(&db, 422, 3);
        let before = work::thread_counts();
        snapshots(&db, &breakdown);
        assert_eq!(work::thread_counts().0 - before.0, 2, "only the new row on each page");
        insert(&db, 1, 400_000);
        compare(&db, &breakdown);
        let before = work::thread_counts();
        let cached = analysis(&plain);
        assert_eq!(work::thread_counts().0, before.0);
        assert_eq!(cached, expected(&breakdown));
        compare(&db, &plain);
        let stamp = |ms| DateTime::<chrono::Utc>::from_timestamp_millis(ms).map(|v| v.to_rfc3339());
        let range = UsageQuery {
            start: stamp(-200 * HOUR + 2),
            end: stamp(421 * HOUR + 1),
            ..breakdown.clone()
        };
        compare(&db, &range);
        assert_eq!(analysis(&range), expected(&range));
        db.execute(
            "UPDATE usage_events SET timestamp_ms = ? WHERE timestamp_ms = ?",
            [409 * HOUR, 80 * HOUR + 1],
        )
        .unwrap();
        compare(&db, &breakdown);
        db.execute("DELETE FROM usage_events WHERE timestamp_ms < 0", []).unwrap();
        compare(&db, &breakdown);
        compare(&db, &range);
    }

    #[test]
    fn paging_all_requests_reuses_the_count_but_tracks_inserts_and_deletes() {
        let db = schema::test_database();
        let query = UsageQuery::default();
        let total = |query: &UsageQuery| load_usage_events(&db, query, &GuiConfigFile::default()).unwrap().total;
        for hour in [-120, 1, 99, 99] {
            insert(&db, hour, 10);
        }
        assert_eq!(total(&query), 4);
        let before = work::thread_counts().1;
        assert_eq!(total(&query), 4);
        assert_eq!(work::thread_counts().1 - before, 3);
        insert(&db, 99, 20);
        assert_eq!(total(&query), 5);
        assert_eq!(total(&UsageQuery { model: Some("another".into()), ..query.clone() }), 0);
        db.execute("DELETE FROM usage_events WHERE timestamp_ms < 0", []).unwrap();
        assert_eq!(total(&query), 4);
        db.execute("DELETE FROM usage_events", []).unwrap();
        assert_eq!(total(&query), 0);
    }

    #[test]
    fn a_late_fill_cannot_publish_pre_write_rows_under_the_new_stamps() {
        let root = std::env::temp_dir().join(format!("arbor-cache-{}-{}", std::process::id(), unique_file_stamp()));
        let db = open_usage_database_at(&root).unwrap();
        let writer = open_usage_database_at(&root).unwrap();
        insert(&db, 0, 10);
        insert(&db, 100, 20);
        let mut wrote = false;
        let mut requests = 0;
        fold(
            &db,
            &UsageQuery::default(),
            Kind::Overview,
            |filter| {
                if !wrote {
                    insert(&writer, 0, 30);
                    wrote = true;
                }
                read_overview(&db, filter, false, false)
            },
            |part| requests += part.totals.requests,
        )
        .unwrap();
        assert_eq!(requests, 2);
        assert_eq!(load_usage_overview(&db, &UsageQuery::default()).unwrap().total_requests, 3);
        drop(writer);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_oversize_prefix_returns_the_first_result_then_splits_without_rereading_hot_hours() {
        let db = schema::test_database();
        for hour in [1, WEEK + 2, 3 * WEEK] {
            insert(&db, hour, 10);
        }
        let mut attempts = Vec::new();
        let mut read = || {
            let mut queries = Vec::new();
            fold(
                &db,
                &UsageQuery::default(),
                Kind::Sessions,
                |filter| {
                    let prefix = filter.clause.contains("NOT INDEXED");
                    queries.push(prefix);
                    Ok(if prefix { "x".repeat(MAX_UNPACKED + 1) } else { "week".into() })
                },
                |_| {},
            )
            .unwrap();
            attempts.push(queries);
        };
        read();
        read();
        read();
        assert_eq!(attempts, [vec![false, true], vec![false, false], vec![]]);
    }

    #[test]
    fn two_years_of_old_hours_fit_without_displacing_the_hot_end() {
        let db = schema::test_database();
        let hours = 730 * 24;
        db.execute_batch(&format!(
            "WITH RECURSIVE seq(hour) AS (VALUES(1) UNION ALL SELECT hour+1 FROM seq WHERE hour < {hours})
             INSERT INTO usage_hour_versions SELECT hour, randomblob(16) FROM seq;"
        ))
        .unwrap();
        let mut reads = 0;
        let mut seen = Vec::new();
        let mut scans = 0;
        for _ in 0..2 {
            seen.clear();
            fold(
                &db,
                &UsageQuery::default(),
                Kind::Overview,
                |filter| {
                    reads += 1;
                    scans += usize::from(filter.clause.contains("NOT INDEXED"));
                    let [SqlValue::Integer(first), SqlValue::Integer(last)] = filter.params.as_slice() else {
                        unreachable!()
                    };
                    Ok((*first, *last))
                },
                |range| seen.push(range),
            )
            .unwrap();
            assert!(seen.len() < 160);
            assert_eq!(seen.last().unwrap().0, HOUR);
            assert_eq!(seen.first().unwrap().1, (hours + 1) * HOUR - 1);
            assert!(seen.windows(2).all(|pair| pair[0].0 == pair[1].1 + 1));
        }
        assert_eq!(reads, seen.len());
        assert_eq!(scans, 1);
    }

    #[test]
    fn an_oversize_summary_never_allocates_past_the_serialization_limit() {
        let mut data = Vec::new();
        assert!(serde_json::to_writer(Limited(&mut data), &"x".repeat(MAX_UNPACKED + 1)).is_err());
        assert!(data.len() <= MAX_UNPACKED);
        let mut data = Vec::with_capacity(MAX_UNPACKED / 2 + 1);
        data.resize(data.capacity(), 0);
        std::io::Write::write_all(&mut Limited(&mut data), &[0]).unwrap();
        assert!(data.capacity() <= MAX_UNPACKED);
    }

    #[test]
    fn cached_summaries_are_bounded_and_not_copied_on_a_duplicate_fill() {
        let mut cache = Cache::default();
        for n in 0_u64..100 {
            let key = (Kind::Overview, [n as u8; 32]);
            cache.put(key, vec![0; MAX_BYTES / 64]);
            cache.put(key, vec![1]);
        }
        assert_eq!(cache.bytes, MAX_BYTES);
        assert_eq!(cache.entries.len(), 64);
        assert_eq!(cache.order.len(), 64);
    }
}
