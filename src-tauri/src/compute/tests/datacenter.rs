//! All inventory tests run through the real allowlist with a canned transport.
use super::*;
use crate::compute::proxmox::{self, ProxmoxPower, ProxmoxRole, ProxmoxWarning};
use serde_json::json;

const MINUTE: i64 = 60_000;
const ORIGIN: &str = "https://lab.example.com:8006";

fn setup() -> (ProxmoxFakeHttp, Live) {
    let key = ComputeKey::new(&format!("{ORIGIN}|read@pve!local=SECRET_TOKEN|jobs"));
    let http = ProxmoxFakeHttp::new(&format!("{ORIGIN}/api2/json"), "PVEAPIToken=read@pve!local=SECRET_TOKEN", ComputeTlsMode::Strict);
    let policy = ProxmoxMonitoring { enabled: true, service_pools: vec!["core".into()], ..Default::default() };
    let mut live = Live::new(key.clone());
    live.cache.proxmox = Some(Box::new(proxmox::Observer::new(&key, policy)));
    http.answer(
        "/cluster/status",
        200,
        json!({"data":[{"type":"node","name":"node-a","online":1,"cluster-id":"dc-a","ip":"192.0.2.17"}]}).to_string(),
    );
    (http, live)
}

fn round(http: &ProxmoxFakeHttp, live: &mut Live, minute: i64) -> ComputeProviderSnapshot {
    let now = NOW + minute * MINUTE;
    let provider = provider_by_id(ComputeProviderId::Proxmox).unwrap();
    let api = ProviderApi::new(provider, &live.key, http);
    let list = tauri::async_runtime::block_on(live.cache.proxmox.as_mut().unwrap().read(&api, now));
    let limits = list.as_ref().ok().map(|rows| tauri::async_runtime::block_on(provider.limits(&api, &rows.sandboxes)));
    let read = ProviderRead { list, limits, key: None, loads: vec![] };
    assert!(!format!("{read:?}").contains("SECRET"));
    apply_read(live, read, now);
    provider_snapshot(provider, live, now)
}

fn resources(http: &ProxmoxFakeHttp, mut guests: Vec<serde_json::Value>) {
    guests.push(json!({"type":"node","node":"node-a","status":"online","cpu":0.5,"mem":900,"maxmem":1000}));
    http.answer("/cluster/resources", 200, json!({"data":guests}).to_string());
}

fn guest(id: u32, pool: &str) -> serde_json::Value {
    json!({"type":"lxc","vmid":id,"name":format!("guest-{id}"),"uid":format!("uid-{id}"),"rtime":1700000000123_i64,
        "pool":pool,"node":"node-a","status":"running","tags":"arbitrary-SECRET","uptime":25000,"mem":85,"maxmem":100,"cpu":0.1})
}

fn config(http: &ProxmoxFakeHttp, id: u32, line: &str) {
    http.answer(&format!("/nodes/node-a/lxc/{id}/config"), 200, json!({"data":{
        "onboot":1,"description":format!("SECRET_NOTES\n{line}"),"ipconfig0":"192.0.2.18","sshkeys":"SECRET_SSH","password":"SECRET_PASS"
    }}).to_string());
}

#[test]
fn a_standby_reads_only_its_environment_warm_marker_and_lease_from_the_description() {
    let (http, mut live) = setup();
    // No warm tag: the description alone must establish that this isn't a claimed sandbox.
    resources(&http, vec![guest(600, "jobs")]);
    config(
        &http,
        600,
        r#"managed_by=pvebox
network=open
created_at=1797046197
expires_at=1797132597
template=9010
env=demo
workspace=/home/agent/SECRET_WORKSPACE
warm=true
note=warm standby pool (demo) SECRET_NOTE
pvebox-meta:{"created_at":1797046197,"expires_at":1797132597}"#,
    );
    let snap = round(&http, &mut live, 0);
    assert!(snap.sandboxes.is_empty());
    let standby = &snap.inventory.as_ref().unwrap().guests[0];
    assert_eq!(standby.role, ProxmoxRole::WarmStandby);
    assert_eq!(standby.environment.as_deref(), Some("demo"));
    assert_eq!(standby.expires_at_ms, Some(1_797_132_597_000));
    let serialized = serde_json::to_string(&snap).unwrap();
    for private in ["SECRET", "note", "workspace", "/home/agent", "managed_by", "network=", "pvebox-meta"] {
        assert!(!serialized.contains(private), "{private}");
    }
}

#[test]
fn contradictory_standby_fields_never_authorize_attribution_and_plain_fields_never_establish_a_lease() {
    let (http, mut live) = setup();
    resources(&http, (500..=506).map(|id| guest(id, "jobs")).collect());
    config(&http, 500, "env=demo\nenv=other\nwarm=true");
    config(&http, 501, "warm=true\nwarm=false");
    config(&http, 502, "env=demo\npvebox-meta:{\"created_at\":1797046197,\"env\":\"other\"}");
    config(&http, 503, "pvebox-meta:{\"created_at\":1797046197,\"warm\":true}\nwarm=false");
    config(&http, 504, "env=demo\nwarm=true\nenv=demo\nwarm=true\nexpires_at=1797132597");
    config(&http, 505, "env=demo\nwarm=false\ncreated_at=1799999999\nexpires_at=1800000001");
    config(&http, 506, "env=SECRET/path\nwarm=true");
    let snap = round(&http, &mut live, 0);
    assert_eq!(snap.sandboxes.len(), 1);
    let sandbox = &snap.sandboxes[0];
    assert_eq!(sandbox.id, "pve:505");
    assert!(sandbox.ttl_unknown);
    assert_eq!(sandbox.forgotten, None);
    assert_eq!(sandbox.started_at_ms, NOW - 25_000_000);
    assert_eq!(sandbox.stops_at_ms, None);
    let dc = snap.inventory.unwrap();
    for guest in &dc.guests[..4] {
        assert_eq!(guest.warning, Some(ProxmoxWarning::ConflictingMetadata));
    }
    assert_eq!(dc.guests[4].environment.as_deref(), Some("demo"));
    assert_eq!(dc.guests[4].expires_at_ms, None);
    assert_eq!(dc.guests[5].environment, None);
}

#[test]
fn one_projection_per_guest_and_nothing_private_in_the_snapshot_or_its_diagnostics() {
    let (http, mut live) = setup();
    let mut template = guest(9100, "jobs");
    template["template"] = json!(1);
    let mut tag = guest(601, "jobs");
    tag["tags"] = json!("SECRET_TAG;warm");
    let mut missing = guest(300, "core");
    missing["pool"] = json!(null);
    let mut vm = guest(202, "core");
    vm["type"] = json!("qemu");
    vm["disk"] = json!(0);
    let mut stopped = guest(603, "jobs");
    stopped["tags"] = json!("warm");
    stopped["status"] = json!("stopped");
    resources(
        &http,
        vec![
            guest(500, "jobs"),
            guest(501, "jobs"),
            guest(502, "jobs"),
            guest(503, "jobs"),
            guest(201, "core"),
            vm,
            missing,
            guest(301, "other"),
            guest(302, "templates"),
            guest(303, "core"),
            tag,
            guest(602, "jobs"),
            stopped,
            template,
        ],
    );
    config(&http, 500, r#"pvebox-meta:{"created_at":1799980000,"expires_at":1800010000,"note":"SECRET"}"#);
    config(&http, 501, r#"pvebox-meta:{"created_at":1799980000,"expires_at":null}"#);
    http.answer("/nodes/node-a/lxc/502/config", 403, "SECRET_BODY");
    config(&http, 503, "pvebox-meta:{malformed SECRET");
    config(&http, 201, "env=demo\nwarm=1\nnote=warm=true");
    config(&http, 303, r#"pvebox-meta:{"created_at":1799980000,"warm":true}"#);
    config(&http, 602, r#"pvebox-meta:{"created_at":1799980000,"warm":true,"env":"base","ip":"192.0.2.19"}"#);
    config(&http, 9100, r#"pvebox-env:{"name":"base","commit":"SECRET_COMMIT","built_at":1799992000,"notes":"SECRET"}"#);
    http.answer(
        "/cluster/backup",
        200,
        r#"{"data":[{"enabled":1,"id":"daily","notes-template":"SECRET_JOB"},{"enabled":0,"id":"old"}]}"#,
    );
    http.answer("/cluster/backup/daily/included_volumes", 200, r#"{"data":{"children":[{"id":201,"type":"lxc","children":[{"included":true,"name":"SECRET_DISK"}]},{"id":202,"type":"qemu","children":[{"included":0,"reason":"SECRET"}]}]}}"#);
    let snap = round(&http, &mut live, 0);
    assert_eq!(snap.sandboxes.len(), 3);
    assert_eq!(snap.limits[0].used, 3.);
    let ttl = |id: &str| snap.sandboxes.iter().find(|s| s.id == id).unwrap();
    assert_eq!(ttl("pve:500").stops_at_ms, Some(1_800_010_000_000));
    assert!(!ttl("pve:501").ttl_unknown);
    assert_eq!(ttl("pve:501").forgotten, Some(ComputeForgotten::NoAutoStop));
    assert!(ttl("pve:502").ttl_unknown);
    assert_eq!(ttl("pve:502").forgotten, None);
    let dc = snap.inventory.as_ref().unwrap();
    assert_eq!((dc.clustered, dc.quorate), (Some(false), None));
    assert_eq!(dc.cluster_id.as_deref(), Some("dc-a"));
    let find = |id| dc.guests.iter().find(|g| g.target.vmid == id).unwrap();
    assert_eq!(find(201).role, ProxmoxRole::Service);
    assert_eq!(find(201).onboot, Some(true));
    assert_eq!(find(201).target.uid.as_deref(), Some("uid-201"));
    assert_eq!(find(201).target.rtime, Some(1_700_000_000_123));
    assert_eq!(find(201).covered, Some(true));
    assert_eq!(find(202).covered, Some(false));
    assert_eq!(find(202).root_used, None);
    assert!(!http.asked().iter().any(|p| p.contains("/old/")));
    assert_eq!(find(301).role, ProxmoxRole::OtherPersistent);
    assert_eq!(find(302).warning, Some(ProxmoxWarning::NotTemplate));
    assert_eq!(find(300).warning, Some(ProxmoxWarning::MissingPool));
    for id in [303, 503] {
        assert_eq!(find(id).role, ProxmoxRole::Unclassified);
    }
    for id in [601, 602, 603] {
        assert_eq!(find(id).role, ProxmoxRole::WarmStandby);
    }
    assert_eq!(find(602).environment.as_deref(), Some("base"));
    assert_eq!(find(603).power, ProxmoxPower::Stopped);
    assert_eq!(find(9100).role, ProxmoxRole::Template);
    assert_eq!(find(9100).built_at_ms, Some(1_799_992_000_000));
    assert_eq!(find(9100).commit, None);
    let target = find(202).target.clone();
    assert_eq!(proxmox::dashboard(&live.key, dc, &target), Some(format!("{ORIGIN}/#v1:0:=qemu/202")));
    assert_eq!(proxmox::dashboard(&live.key, dc, &ProxmoxGuestRef { dc_id: "different".into(), ..target.clone() }), None);
    assert_eq!(proxmox::dashboard(&live.key, dc, &ProxmoxGuestRef { rtime: None, ..target }), None);
    let wanted = wanted_links(ComputeProviderId::Proxmox, &live.sandboxes, &[]);
    assert_eq!(wanted.len(), 3);
    assert!(live.cache.incomplete());
    for id in ["pve:201", "pve:9100", "pve:300"] {
        assert!(live.cache.rejects_link(id));
    }
    assert!(!live.cache.rejects_link("pve:500"));
    assert!(!live.cache.rejects_link("pve:602"), "a just-claimed warm guest may have a pending link");
    assert!(!live.cache.rejects_link("pve:999"));
    assert!(wanted.iter().all(|w| matches!(w.id.as_str(), "pve:500" | "pve:501" | "pve:502")));
    let kept = format!("{snap:?}{}", serde_json::to_string(&snap).unwrap());
    for secret in ["SECRET", "192.0.2.", "lab.example.com", "arbitrary-", "pvebox-meta", "pvebox-env"] {
        assert!(!kept.contains(secret), "{secret}");
    }
}

#[test]
fn separate_clocks_limits_and_cache_invalidation() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(201, "core"), guest(500, "jobs")]);
    config(&http, 201, "");
    config(&http, 500, "");
    http.answer(
        "/nodes/node-a/storage",
        200,
        r#"{"data":[{"storage":"fast","type":"lvmthin","active":1,"enabled":1,"shared":0,"avail":40,"used":60,"total":100}]}"#,
    );
    http.answer("/storage?type=lvmthin", 200, r#"{"data":[{"storage":"fast","thinpool":"pool-a","vgname":"group-a"}]}"#);
    http.answer("/nodes/node-a/disks/lvmthin",200,r#"{"data":[{"vg":"group-b","lv":"pool-a","used":1,"lv_size":10},{"vg":"group-a","lv":"pool-a","used":81,"lv_size":100,"metadata_used":7,"metadata_size":10}]}"#);
    http.answer("/cluster/backup", 200, r#"{"data":[]}"#);
    let first = round(&http, &mut live, 0);
    assert_eq!(first.can_start, None);
    let dc = first.inventory.unwrap();
    let node = &dc.nodes[0];
    assert_eq!(
        (node.used_ram, node.available_ram, node.allocated_ram, node.running_guests),
        (Some(900.), Some(100.), Some(200.), Some(2))
    );
    assert_eq!(dc.storage[0].data, Some(0.81));
    assert_eq!(dc.storage[0].metadata, Some(0.7));
    assert_eq!(dc.storage[0].available, Some(40.));
    assert_eq!(dc.guests[0].covered, Some(false));
    http.asked.lock().unwrap().clear();
    let second = round(&http, &mut live, 1).inventory.unwrap();
    assert_eq!(http.asked(), ["/cluster/resources", "/cluster/status"]);
    assert_eq!(second.guests[0].points.len(), 2);
    assert_eq!(second.guests[0].config_at_ms, Some(NOW));
    assert_eq!(second.storage[0].thin_at_ms, Some(NOW));
    assert_eq!(second.resources_at_ms, NOW + MINUTE);
    http.answer("/nodes/node-a/disks/lvmthin", 500, "SECRET");
    http.answer("/cluster/status", 403, "SECRET");
    let later = round(&http, &mut live, 5).inventory.unwrap();
    assert_eq!(later.storage[0].metadata, None);
    assert_eq!(later.mapping_at_ms, Some(NOW));
    assert_eq!(later.status_at_ms, None);
    assert!(later.restricted);
    assert_eq!(later.backups_at_ms, Some(NOW));
    let mut replaced = guest(201, "core");
    replaced["rtime"] = json!(NOW);
    resources(&http, vec![replaced]);
    http.answer("/cluster/backup", 403, "SECRET");
    let replacement = round(&http, &mut live, 6).inventory.unwrap();
    assert_eq!(replacement.guests[0].points.len(), 1);
    assert_eq!(replacement.guests[0].covered, None);
    assert_eq!(replacement.guests[0].config_at_ms, Some(NOW + 6 * MINUTE));
    http.answer("/cluster/resources", 595, "SECRET");
    let stale = round(&http, &mut live, 7);
    assert_eq!(stale.status, ComputeProviderStatus::Unreachable);
    assert_eq!(stale.inventory.unwrap().resources_at_ms, NOW + 6 * MINUTE);
}

#[test]
fn clustered_members_and_shared_storage_are_not_summed_or_probed_when_unavailable() {
    let (http, mut live) = setup();
    http.answer("/cluster/status",200,r#"{"data":[{"type":"cluster","cluster-id":"dc-b","name":"Lab","quorate":0},{"type":"node","name":"node-a","online":1},{"type":"node","name":"node-b","online":1},{"type":"node","name":"node-c","online":0}]}"#);
    let store =
        |node, status| json!({"type":"storage","node":node,"storage":"nas-backup","shared":1,"status":status,"disk":15,"maxdisk":100});
    resources(&http, vec![store("node-a", "available"), store("node-b", "unavailable")]);
    let dc = round(&http, &mut live, 0).inventory.unwrap();
    assert_eq!((dc.clustered, dc.quorate), (Some(true), Some(false)));
    assert_eq!(dc.nodes[2].online, Some(false));
    assert_eq!(dc.storage.len(), 1);
    assert_eq!(dc.storage[0].nodes, ["node-a", "node-b"]);
    assert_eq!(dc.storage[0].active, Some(false));
    assert!(!http.asked().iter().any(|p| p == "/nodes/node-b/storage" || p.starts_with("/nodes/node-c/")));
}

#[test]
fn rotating_configs_reach_services_templates_and_the_tail_even_with_failure() {
    let (http, mut live) = setup();
    let mut rows: Vec<_> = (500..600).map(|id| guest(id, "jobs")).collect();
    rows.push(guest(801, "core"));
    let mut template = guest(9100, "jobs");
    template["template"] = json!(1);
    rows.push(template);
    resources(&http, rows);
    config(&http, 801, "");
    config(&http, 9100, r#"pvebox-env:{"name":"base","commit":"d00d123"}"#);
    let dc = round(&http, &mut live, 0).inventory.unwrap();
    assert_eq!(dc.guests[0].onboot, Some(true));
    assert_eq!(dc.guests[1].commit.as_deref(), Some("d00d123"));
    assert_eq!(http.asked().iter().filter(|p| p.ends_with("/config")).count(), 48);
    round(&http, &mut live, 1);
    round(&http, &mut live, 2);
    assert!(http.asked().iter().any(|p| p.ends_with("/599/config")));
    assert!(http.most_open.load(Ordering::SeqCst) <= 8);
}

#[test]
fn only_new_enabled_scopes_need_an_immediate_read_and_retry_after_still_applies() {
    let (http, mut live) = setup();
    resources(&http, vec![]);
    http.answer("/cluster/status", 429, "SECRET");
    round(&http, &mut live, 0);
    let id = ComputeProviderId::Proxmox;
    let mut saved = SavedMonitoring::new(&live.key, live.cache.monitoring().unwrap().clone());
    let state = ComputeState::default();
    state.lock().providers.insert(id, live);
    assert!(!set_monitoring(&state, saved.clone()));
    assert!(state.snapshot(NOW).providers[0].inventory.is_some());

    saved.policy.service_pools.push("web".into());
    assert!(set_monitoring(&state, saved.clone()));
    assert!(state.snapshot(NOW).providers[0].inventory.is_none());
    assert!(RoundKind::Connect.wanted(Some(Duration::from_secs(1))));
    assert!(!state.lock().providers[&id].due(NOW + MINUTE - 1, true));
    assert!(state.lock().providers[&id].due(NOW + MINUTE, true));

    saved.policy.enabled = false;
    assert!(!set_monitoring(&state, saved.clone()));
    saved.policy.enabled = true;
    assert!(set_monitoring(&state, saved));
}

#[test]
fn consent_follows_token_rotation_but_not_a_different_origin_or_an_overlapping_pool() {
    let (_, live) = setup();
    let saved = SavedMonitoring::new(&live.key, live.cache.proxmox.unwrap().policy);
    let text = toml::to_string(&saved).unwrap();
    assert!(!text.contains("SECRET") && !text.contains("lab.example.com"));
    let rotated = ComputeKey::new(&format!("{ORIGIN}|read@pve!new=SECRET|jobs"));
    assert!(saved.clone().for_key(&rotated).enabled);
    let different = ComputeKey::new("https://other.example.com:8006|read@pve!new=SECRET|jobs");
    assert_eq!(saved.clone().for_key(&different), ProxmoxMonitoring::default());
    let overlap = ComputeKey::new(&format!("{ORIGIN}|read@pve!new=SECRET|core"));
    assert_eq!(saved.for_key(&overlap), ProxmoxMonitoring::default());
}

#[test]
fn failed_metadata_is_not_a_claim_and_a_real_claim_invalidates_a_standby_immediately() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(500, "jobs"), guest(501, "jobs")]);
    config(&http, 500, r#"pvebox-meta:{"created_at":1799980000,"warm":true,"env":"base"}"#);
    config(&http, 501, "unrelated text");
    let initial = round(&http, &mut live, 0);
    assert_eq!(initial.sandboxes.len(), 1);
    assert!(initial.sandboxes[0].ttl_unknown);
    assert_eq!(initial.sandboxes[0].forgotten, None);
    http.answer("/nodes/node-a/lxc/500/config", 403, "SECRET");
    let failed = round(&http, &mut live, 2);
    assert_eq!(failed.sandboxes.len(), 1);
    let dc = failed.inventory.unwrap();
    assert_eq!(dc.guests[0].role, ProxmoxRole::WarmStandby);
    assert_eq!(dc.guests[0].config_at_ms, None);
    let pending = ComputeClaim {
        provider: ComputeProviderId::Proxmox,
        sandbox_id: "pve:500".into(),
        machine: "cam-mbp".into(),
        session: None,
        linked_at_ms: NOW + 2 * MINUTE,
    };
    let links = wanted_links(ComputeProviderId::Proxmox, &live.sandboxes, std::slice::from_ref(&pending));
    assert!(links.iter().all(|w| w.machine.is_none()));
    let mut claimed = guest(500, "jobs");
    claimed["name"] = json!("build-a");
    resources(&http, vec![claimed]);
    config(&http, 500, r#"pvebox-meta:{"created_at":1800000120,"warm":false,"expires_at":1800003720}"#);
    let claim = round(&http, &mut live, 3);
    assert!(claim.inventory.unwrap().guests.is_empty());
    assert_eq!(claim.sandboxes[0].started_at_ms, 1_800_000_120_000);
    assert_eq!(claim.sandboxes[0].auto_stop_seconds, Some(3600));
    let links = wanted_links(ComputeProviderId::Proxmox, &live.sandboxes, &[pending]);
    assert_eq!(links[0].machine.as_deref(), Some("cam-mbp"));
}

#[test]
fn only_complete_enabled_job_scans_can_establish_coverage() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(201, "core")]);
    config(&http, 201, "");
    let jobs: Vec<_> = (1..=5).map(|id| json!({"id":format!("job-{id}"),"enabled":1})).collect();
    http.answer("/cluster/backup", 200, json!({"data":jobs}).to_string());
    for id in 1..=4 {
        http.answer(&format!("/cluster/backup/job-{id}/included_volumes"), 200, r#"{"data":{"children":[]}}"#);
    }
    http.answer("/cluster/backup/job-5/included_volumes", 403, "SECRET_BACKUP_NOTES");
    let initial = round(&http, &mut live, 0).inventory.unwrap();
    assert_eq!(http.asked().iter().filter(|p| p.ends_with("/included_volumes")).count(), 4);
    assert_eq!(initial.guests[0].covered, None);
    let failure = round(&http, &mut live, 1).inventory.unwrap();
    assert_eq!(failure.backups_at_ms, None);
    assert_eq!(failure.guests[0].covered, None);
    assert!(!format!("{failure:?}").contains("SECRET"));
    http.answer("/cluster/backup/job-5/included_volumes", 200, r#"{"data":{"children":[]}}"#);
    assert_eq!(round(&http, &mut live, 20).inventory.unwrap().backups_at_ms, None);
    let complete = round(&http, &mut live, 21).inventory.unwrap();
    assert_eq!(complete.backups_at_ms, Some(NOW + 21 * MINUTE));
    assert_eq!(complete.guests[0].covered, Some(false));
}

#[test]
fn an_unknown_storage_status_is_not_an_outage_and_cached_details_are_not_fresh_evidence() {
    let (http, mut live) = setup();
    resources(&http, vec![json!({"type":"storage","node":"node-a","storage":"nas","shared":1,"status":"unknown"})]);
    let first = round(&http, &mut live, 0).inventory.unwrap();
    assert_eq!(first.storage[0].active, None);
    assert_eq!(first.storage[0].available, None);
    http.answer("/nodes/node-a/storage", 200, r#"{"data":[{"storage":"nas","enabled":1,"active":0,"shared":1,"avail":0}]}"#);
    let second = round(&http, &mut live, 5).inventory.unwrap();
    assert_eq!(second.storage[0].active, None);
    let down = round(&http, &mut live, 10).inventory.unwrap();
    assert_eq!(down.storage[0].active, Some(false));
    assert_eq!(down.storage[0].available, None);
    assert_eq!(down.storage[0].unavailable_nodes, ["node-a"]);
    let same = round(&http, &mut live, 15).inventory.unwrap();
    assert_eq!(same.storage[0].status_at_ms, Some(NOW + 10 * MINUTE));
    assert_eq!(http.asked().iter().filter(|p| *p == "/nodes/node-a/storage").count(), 2);
}

#[test]
fn an_optional_rate_limit_preserves_the_list_and_stops_new_requests() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(500, "jobs"), guest(201, "core")]);
    http.answer("/cluster/status", 429, "SECRET");
    let snapshot = round(&http, &mut live, 0);
    assert_eq!(snapshot.status, ComputeProviderStatus::RateLimited);
    assert_eq!(snapshot.sandboxes.len(), 1);
    assert!(snapshot.sandboxes[0].ttl_unknown);
    assert!(snapshot.inventory.unwrap().restricted);
    assert_eq!(http.asked(), ["/cluster/resources", "/cluster/status"]);
    assert!(!live.due(NOW + 1_000, true));
}

#[test]
fn a_duplicate_locator_cannot_silently_win_a_role_or_a_link() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(500, "jobs"), guest(500, "core")]);
    let snapshot = round(&http, &mut live, 0);
    assert!(snapshot.sandboxes.is_empty());
    assert!(snapshot.inventory.unwrap().restricted);
    assert!(live.cache.incomplete());
    assert!(!http.asked().iter().any(|p| p.ends_with("/500/config")));
}

#[test]
fn reserved_storage_space_keeps_its_own_observation_time() {
    let (http, mut live) = setup();
    resources(&http, vec![json!({"type":"storage","node":"node-a","storage":"nas","status":"available","disk":80,"maxdisk":100})]);
    http.answer(
        "/nodes/node-a/storage",
        200,
        r#"{"data":[{"storage":"nas","enabled":1,"active":1,"shared":1,"avail":12,"used":80,"total":100}]}"#,
    );
    round(&http, &mut live, 0);
    let dc = round(&http, &mut live, 1).inventory.unwrap();
    assert_eq!(dc.storage[0].available, Some(12.));
    assert_eq!(dc.storage[0].space_at_ms, Some(NOW));
    assert_eq!(dc.storage[0].status_at_ms, Some(NOW + MINUTE));
}
