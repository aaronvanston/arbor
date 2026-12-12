//! Unpriced summaries for complete hours. Only the hour identities live in SQLite: reading history
//! never takes the writer lock or creates another copy of account or session metadata on disk.
//! The trigger changes an identity in the same transaction as its events. A reader sees the identities
//! and events in one snapshot; even a slow fill finishing after a prune cannot publish under a new id.

use super::*;
use std::sync::Arc;

pub(super) const HOUR: i64 = 3_600_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_UNPACKED: usize = 512 * 1024;
const MAX_ITEMS: usize = 8192;

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Kind {
    Overview,
    Sessions,
}

type Key = (Kind, [u8; 16]);
#[derive(Default)]
struct Cache {
    entries: HashMap<Key, Arc<[u8]>>,
    order: std::collections::VecDeque<Key>,
    bytes: usize,
}

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);

impl Cache {
    // FIFO, not LRU: every hit on a long range must be O(1). Skip oversize entries rather than
    // evicting the working set for a single high-cardinality hour.
    fn put(&mut self, key: Key, bytes: Vec<u8>) {
        if bytes.len() > MAX_BYTES / 16 || self.entries.contains_key(&key) {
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
    // A very long history must not flush the hot end as it streams through the cache. Give each
    // report half the space and read the older tail with one query instead of one per old hour.
    let mut packed = 0;
    let mut decoder = zstd::bulk::Decompressor::new().ok();
    let mut encoder = None;
    let mut unpacked = Vec::new();
    for (index, hour) in hours.enumerate() {
        let (hour, stamp) = hour.map_err(|e| e.to_string())?;
        let first = hour.saturating_mul(HOUR);
        let last = (hour + 1).checked_mul(HOUR).map_or(i64::MAX, |next| next - 1);
        if index >= MAX_ITEMS / 2 || packed >= MAX_BYTES / 2 {
            add(read(&UsageSqlFilter {
                clause: " WHERE timestamp_ms BETWEEN ? AND ?".into(),
                params: vec![start.into(), last.min(end).into()],
            })?);
            break;
        }
        let complete = start <= first && end >= last;
        let key = (kind, stamp);
        if complete {
            let cached = CACHE.lock().unwrap_or_else(PoisonError::into_inner).entries.get(&key).cloned();
            if let Some(value) = cached.and_then(|data| {
                unpacked.clear();
                unpacked.reserve(MAX_UNPACKED);
                decoder.as_mut()?.decompress_to_buffer(&data, &mut unpacked).ok()?;
                packed += data.len();
                serde_json::from_slice(&unpacked).ok()
            }) {
                work::reused();
                add(value);
                continue;
            }
        }
        let value = read(&UsageSqlFilter {
            clause: " WHERE timestamp_ms BETWEEN ? AND ?".into(),
            params: vec![first.max(start).into(), last.min(end).into()],
        })?;
        if complete {
            // Names, dimensions and keys repeat. Keep only packed bytes, not thousands of
            // individually allocated strings after the window has closed.
            unpacked.clear();
            // Stop serializing a high-cardinality hour once it cannot fit, even if a single
            // giant field is responsible. Such hours are always read directly.
            let mut limit = Limited(&mut unpacked);
            if serde_json::to_writer(&mut limit, &value).is_ok() {
                if encoder.is_none() {
                    encoder = zstd::bulk::Compressor::new(1).ok();
                }
                if let Some(data) = encoder.as_mut().and_then(|compressor| compressor.compress(&unpacked).ok()) {
                    packed += data.len();
                    CACHE.lock().unwrap_or_else(PoisonError::into_inner).put(key, data);
                }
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
        Kind::Overview,
        |filter| read_overview(connection, filter, false, true),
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
        (serde_json::to_value(overview).unwrap(), serde_json::to_value(sessions).unwrap())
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
        db.execute("DELETE FROM usage_events WHERE timestamp_ms < ?", [8 * HOUR]).unwrap();
        compare(&db, &query);
        let other = schema::test_database();
        insert(&other, 9, 500);
        compare(&other, &query);
    }

    #[test]
    fn old_hours_are_read_in_one_tail_without_displacing_the_hot_end() {
        let db = schema::test_database();
        let hours = MAX_ITEMS / 2 + 100;
        db.execute_batch(&format!(
            "WITH RECURSIVE seq(hour) AS (VALUES(1) UNION ALL SELECT hour+1 FROM seq WHERE hour < {hours})
             INSERT INTO usage_hour_versions SELECT hour, randomblob(16) FROM seq;"
        ))
        .unwrap();
        let mut reads = 0;
        let mut seen = Vec::new();
        for _ in 0..2 {
            seen.clear();
            fold(
                &db,
                &UsageQuery::default(),
                Kind::Overview,
                |filter| {
                    reads += 1;
                    let [SqlValue::Integer(first), SqlValue::Integer(last)] = filter.params.as_slice() else {
                        unreachable!()
                    };
                    Ok((*first, *last))
                },
                |range| seen.push(range),
            )
            .unwrap();
            assert_eq!(seen.len(), MAX_ITEMS / 2 + 1);
            assert_eq!(seen.last(), Some(&(i64::MIN, 101 * HOUR - 1)));
            assert!(seen.windows(2).all(|pair| pair[0].0 == pair[1].1 + 1));
        }
        assert_eq!(reads, MAX_ITEMS / 2 + 2);
    }

    #[test]
    fn an_oversize_summary_never_allocates_past_the_serialization_limit() {
        let mut data = Vec::new();
        assert!(serde_json::to_writer(Limited(&mut data), &"x".repeat(MAX_UNPACKED + 1)).is_err());
        assert!(data.len() <= MAX_UNPACKED);
    }

    #[test]
    fn cached_summaries_are_bounded_and_not_copied_on_a_duplicate_fill() {
        let mut cache = Cache::default();
        for n in 0_u64..100 {
            let key = (Kind::Overview, (n as u128).to_le_bytes());
            cache.put(key, vec![0; MAX_BYTES / 64]);
            cache.put(key, vec![1]);
        }
        assert_eq!(cache.bytes, MAX_BYTES);
        assert_eq!(cache.entries.len(), 64);
        assert_eq!(cache.order.len(), 64);
    }
}
