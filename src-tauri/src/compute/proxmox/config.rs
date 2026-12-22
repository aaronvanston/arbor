//! Only validated structured fields survive parsing a description. In particular no tags, notes,
//! addresses, cloud-init fields or free-form errors enter the cache.
use super::*;
use serde::Deserializer;
use std::collections::HashMap;

#[derive(Clone, Debug, Default, Deserialize)]
pub(super) struct PveBoxMeta {
    #[serde(skip)]
    pub idle_since: Option<i64>,
    #[serde(skip)]
    pub parked: bool,
    pub created_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub warm: Option<bool>,
    pub env: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
struct Build {
    name: Option<String>,
    built_at: Option<i64>,
    commit: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct Description {
    meta: Option<PveBoxMeta>,
    build: Option<Build>,
    invalid: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct WireGuestConfig {
    #[serde(default, deserialize_with = "description")]
    description: Description,
    #[serde(default, deserialize_with = "flag")]
    pub onboot: Option<bool>,
    #[serde(default, deserialize_with = "store_name")]
    rootfs: Option<String>,
    #[serde(default, deserialize_with = "store_name")]
    scsi0: Option<String>,
    #[serde(default, deserialize_with = "store_name")]
    virtio0: Option<String>,
    #[serde(default, deserialize_with = "store_name")]
    sata0: Option<String>,
}

// Keep only the storage ID, never a volume path, mount options or guest configuration.
fn store_name<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Option::<String>::deserialize(d)?.and_then(|v| {
        let (name, _) = v.split_once(':')?;
        identifier(name).then(|| name.to_string())
    }))
}

impl WireGuestConfig {
    pub fn template_store(&self) -> Option<String> {
        let mut stores = [&self.rootfs, &self.scsi0, &self.virtio0, &self.sata0].into_iter().flatten();
        let first = stores.next()?;
        stores.all(|s| s == first).then(|| first.clone())
    }
    pub fn meta(&self) -> Option<&PveBoxMeta> {
        self.description.meta.as_ref()
    }
    pub fn contradictory(&self) -> bool {
        self.description.invalid || self.description.build.is_some()
    }
    pub fn build(&self) -> (Option<String>, Option<i64>, Option<String>) {
        let Some(build) = &self.description.build else { return (None, None, None) };
        (build.name.clone(), milliseconds(build.built_at), build.commit.clone())
    }
}

// The JSON and the separate standby fields can appear in either order. Never let a
// later value silently change which pool a guest counts toward or whether it's claimed.
fn conflicts<T: PartialEq>(field: &mut Option<T>, value: Option<T>) -> bool {
    let Some(value) = value else { return false };
    if let Some(previous) = field {
        return *previous != value;
    }
    *field = Some(value);
    false
}

fn description<'de, D: Deserializer<'de>>(d: D) -> Result<Description, D::Error> {
    #[derive(Deserialize)]
    struct Activity {
        since: i64,
        parked: bool,
    }
    let mut parsed = Description::default();
    let raw = Option::<String>::deserialize(d)?.unwrap_or_default();
    for line in raw.lines().map(str::trim) {
        if let Some(json) = line.strip_prefix("pvebox-meta:") {
            let Ok(meta) = serde_json::from_str::<PveBoxMeta>(json) else {
                parsed.invalid = true;
                continue;
            };
            let fields = parsed.meta.get_or_insert_default();
            if fields.created_at.is_some()
                || milliseconds(meta.created_at).is_none()
                || meta.expires_at.is_some_and(|at| at != 0 && (Some(at) <= meta.created_at || milliseconds(Some(at)).is_none()))
            {
                parsed.invalid = true;
                continue;
            }
            // Only the JSON establishes a lease, never a plain created_at= or expires_at= line.
            fields.created_at = meta.created_at;
            fields.expires_at = meta.expires_at;
            parsed.invalid |= conflicts(&mut fields.env, meta.env.filter(|name| valid_pool(name)));
            parsed.invalid |= conflicts(&mut fields.warm, meta.warm);
        } else if let Some(env) = line.strip_prefix("env=").filter(|name| valid_pool(name)) {
            let fields = parsed.meta.get_or_insert_default();
            parsed.invalid |= conflicts(&mut fields.env, Some(env.to_owned()));
        } else if let Some(warm) = line.strip_prefix("warm=").and_then(|value| value.parse::<bool>().ok()) {
            let fields = parsed.meta.get_or_insert_default();
            parsed.invalid |= conflicts(&mut fields.warm, Some(warm));
        } else if let Some(json) = line.strip_prefix("pvebox-env:") {
            let Ok(mut build) = serde_json::from_str::<Build>(json) else {
                parsed.invalid = true;
                continue;
            };
            build.name = build.name.filter(|name| valid_pool(name));
            build.commit = build.commit.filter(|s| (4..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit()));
            parsed.build = Some(build);
        }
    }
    // Activity is advisory. Ignore malformed or duplicate hints without losing lease data.
    let mut hints = raw.lines().filter_map(|line| line.trim().strip_prefix("sandbox-activity:"));
    if let (Some(line), None, Some(meta)) = (hints.next(), hints.next(), parsed.meta.as_mut()) {
        if let Ok(hint) = serde_json::from_str::<Activity>(line) {
            if meta.created_at.is_some_and(|start| start <= hint.since) && milliseconds(Some(hint.since)).is_some() {
                meta.idle_since = Some(hint.since);
                meta.parked = hint.parked;
            }
        }
    }
    Ok(parsed)
}

#[derive(Clone)]
struct Cached {
    attempted: i64,
    signature: (Option<String>, Option<String>, bool, bool, Option<String>),
    config: Option<WireGuestConfig>,
    was_warm: bool,
}

#[derive(Default, Clone)]
pub(super) struct Configs(HashMap<ProxmoxGuestRef, Cached>);

impl Configs {
    // A failed revalidation is not evidence of a claim. Never turn the same standby into a
    // sandbox merely because its metadata-only warm marker couldn't be read this time.
    pub fn was_warm(&self, target: &ProxmoxGuestRef) -> bool {
        self.0.get(target).is_some_and(|entry| entry.was_warm)
    }

    pub fn get(&self, target: &ProxmoxGuestRef, now: i64, template: bool) -> Option<(&WireGuestConfig, i64)> {
        let entry = self.0.get(target)?;
        if now - entry.attempted > (if template { 60 } else { 5 }) * MINUTE {
            return None;
        }
        Some((entry.config.as_ref()?, entry.attempted))
    }

    pub async fn refresh(&mut self, api: &Reads<'_>, guests: &[(ProxmoxGuestRef, &WireResource)], pool: &str, now: i64) {
        let mut pending = Vec::new();
        let mut kept = HashMap::new();
        for (target, row) in guests {
            let Some(node) = row.node.as_deref().filter(|s| valid_node(s)) else { continue };
            let template = row.template == Some(1);
            let sandbox = row.pool.as_deref() == Some(pool) && !template;
            // A claim can change the name and warm tag without changing VMID, uid, rtime or uptime.
            let signature = (
                row.node.clone(),
                row.pool.clone().filter(|s| valid_pool(s)),
                template,
                row.warm,
                row.name.clone().filter(|s| identifier(s)),
            );
            let cached = self.0.remove(target).filter(|c| c.signature == signature);
            let entry = cached.unwrap_or(Cached { attempted: 0, signature, config: None, was_warm: false });
            let age = now - entry.attempted;
            let interval = if entry.config.is_none() {
                1
            } else if template {
                30
            } else if sandbox {
                2
            } else {
                5
            };
            if entry.attempted == 0 || age + 5_000 >= interval * MINUTE {
                let path = format!("/nodes/{node}/{}/{}/config", target.kind.path(), target.vmid);
                pending.push((entry.attempted, sandbox, row.status.as_deref() != Some("running"), target, path));
            }
            kept.insert(target.clone(), entry);
        }
        self.0 = kept;
        // Reserve slots for both groups. Oldest attempt first, including failures, so even a
        // permanently unreadable guest can't monopolize a slot. Unused slots go to either group.
        pending.sort_by_key(|(at, _, stopped, target, _)| (*at, *stopped, target.vmid));
        let (mut leases, mut infrastructure): (Vec<_>, Vec<_>) = pending.into_iter().partition(|(_, sandbox, ..)| *sandbox);
        let mut extra = leases.split_off(leases.len().min(32));
        extra.extend(infrastructure.split_off(infrastructure.len().min(16)));
        extra.sort_by_key(|(at, _, stopped, target, _)| (*at, *stopped, target.vmid));
        let reads: Vec<BoxFuture<'_, _>> = infrastructure
            .into_iter()
            .chain(leases)
            .chain(extra)
            .take(MAX_CONFIG_READS)
            .map(|(_, _, _, target, path)| -> BoxFuture<'_, _> {
                Box::pin(async move { (target, api.optional::<WireGuestConfig>(&path).await) })
            })
            .collect();
        let mut stream = futures_util::stream::iter(reads).buffer_unordered(CONFIG_READS_AT_ONCE);
        while let Some((target, config)) = stream.next().await {
            if let Some(entry) = self.0.get_mut(target) {
                if let Some(cfg) = &config {
                    entry.was_warm = cfg.meta().and_then(|m| m.warm) == Some(true);
                }
                entry.config = config;
                entry.attempted = now;
            }
        }
    }
}

#[cfg(test)]
mod activity_tests {
    use super::*;

    #[test]
    fn activity_requires_one_valid_interval_bound_to_this_lease() {
        let parse = |lines: &str| {
            let description = format!("pvebox-meta:{{\"created_at\":100}}\n{lines}");
            let cfg: WireGuestConfig = serde_json::from_value(serde_json::json!({"description": description})).unwrap();
            cfg.meta().unwrap().clone()
        };
        let valid = r#"sandbox-activity:{"since":101,"parked":true,"note":"SECRET"}"#;
        assert!(parse(valid).parked);
        assert_eq!(parse(valid).idle_since, Some(101));
        assert!(!format!("{:?}", parse(valid)).contains("SECRET"));
        assert_eq!(parse(&format!("{valid}\n{valid}")).idle_since, None);
        assert_eq!(parse(&valid.replace("101", "99")).idle_since, None);
        assert_eq!(parse("sandbox-activity:broken").created_at, Some(100));
    }
}
