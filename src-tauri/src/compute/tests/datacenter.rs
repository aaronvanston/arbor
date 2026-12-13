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
    let live = Live::datacenter(
        files::Datacenter {
            dc_id: "lab".into(),
            name: "Lab".into(),
            cluster_id: None,
            migrated: true,
            endpoints: vec![files::Endpoint { id: "primary".into(), label: None, key }],
        },
        policy,
    );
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

fn leased_config(http: &ProxmoxFakeHttp) {
    config(http, 500, r#"pvebox-meta:{"created_at":1799980000,"expires_at":1800010000,"note":"SECRET"}"#);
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
    let standby = &snap.datacenters[0].inventory.as_ref().unwrap().guests[0];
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
    assert_eq!(sandbox.id, "pve:lab:505");
    assert!(sandbox.ttl_unknown);
    assert_eq!(sandbox.forgotten, None);
    assert_eq!(sandbox.started_at_ms, NOW - 25_000_000);
    assert_eq!(sandbox.stops_at_ms, None);
    let dc = snap.datacenters[0].inventory.clone().unwrap();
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
    leased_config(&http);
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
    assert_eq!(ttl("pve:lab:500").stops_at_ms, Some(1_800_010_000_000));
    assert!(!ttl("pve:lab:501").ttl_unknown);
    assert_eq!(ttl("pve:lab:501").forgotten, Some(ComputeForgotten::NoAutoStop));
    assert!(ttl("pve:lab:502").ttl_unknown);
    assert_eq!(ttl("pve:lab:502").forgotten, None);
    let dc = snap.datacenters[0].inventory.as_ref().unwrap();
    assert_eq!((dc.clustered, dc.quorate), (Some(false), None));
    assert_eq!(live.cache.proxmox.as_ref().unwrap().cluster_id.as_deref(), Some("dc-a"));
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
    for id in ["pve:lab:201", "pve:lab:9100", "pve:lab:300"] {
        assert!(live.cache.rejects_link(id));
    }
    assert!(!live.cache.rejects_link("pve:lab:500"));
    assert!(!live.cache.rejects_link("pve:lab:602"), "a just-claimed warm guest may have a pending link");
    assert!(!live.cache.rejects_link("pve:lab:999"));
    assert!(wanted.iter().all(|w| matches!(w.id.as_str(), "pve:lab:500" | "pve:lab:501" | "pve:lab:502")));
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
    let dc = first.datacenters[0].inventory.clone().unwrap();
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
    let second = round(&http, &mut live, 1).datacenters[0].inventory.clone().unwrap();
    assert_eq!(http.asked(), ["/cluster/resources", "/cluster/status"]);
    assert_eq!(second.guests[0].points.len(), 2);
    assert_eq!(second.guests[0].config_at_ms, Some(NOW));
    assert_eq!(second.storage[0].thin_at_ms, Some(NOW));
    assert_eq!(second.resources_at_ms, NOW + MINUTE);
    http.answer("/nodes/node-a/disks/lvmthin", 500, "SECRET");

    let later = round(&http, &mut live, 5).datacenters[0].inventory.clone().unwrap();
    assert_eq!(later.storage[0].metadata, None);
    assert_eq!(later.mapping_at_ms, Some(NOW));
    assert_eq!(later.status_at_ms, Some(NOW + 5 * MINUTE));
    assert_eq!(later.backups_at_ms, Some(NOW));
    let mut replaced = guest(201, "core");
    replaced["rtime"] = json!(NOW);
    resources(&http, vec![replaced]);
    http.answer("/cluster/backup", 403, "SECRET");
    let replacement = round(&http, &mut live, 6).datacenters[0].inventory.clone().unwrap();
    assert_eq!(replacement.guests[0].points.len(), 1);
    assert_eq!(replacement.guests[0].covered, None);
    assert_eq!(replacement.guests[0].config_at_ms, Some(NOW + 6 * MINUTE));
    http.answer("/cluster/resources", 595, "SECRET");
    let stale = round(&http, &mut live, 7);
    assert_eq!(stale.status, ComputeProviderStatus::Unreachable);
    assert_eq!(stale.datacenters[0].inventory.clone().unwrap().resources_at_ms, NOW + 6 * MINUTE);
}

#[test]
fn clustered_members_and_shared_storage_are_not_summed_or_probed_when_unavailable() {
    let (http, mut live) = setup();
    http.answer("/cluster/status",200,r#"{"data":[{"type":"cluster","cluster-id":"dc-b","name":"Lab","quorate":0},{"type":"node","name":"node-a","online":1},{"type":"node","name":"node-b","online":1},{"type":"node","name":"node-c","online":0}]}"#);
    let store =
        |node, status| json!({"type":"storage","node":node,"storage":"nas-backup","shared":1,"status":status,"disk":15,"maxdisk":100});
    resources(&http, vec![store("node-a", "available"), store("node-b", "unavailable")]);
    let dc = round(&http, &mut live, 0).datacenters[0].inventory.clone().unwrap();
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
    let dc = round(&http, &mut live, 0).datacenters[0].inventory.clone().unwrap();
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
    let id = Connection::Dc("lab".into());
    let mut saved = SavedMonitoring::new(&live.key, live.cache.monitoring().unwrap().clone());
    let state = ComputeState::default();
    state.lock().providers.insert(id.clone(), live);
    assert!(!set_monitoring(&state, saved.clone()));
    assert!(state.snapshot(NOW).providers[0].datacenters[0].inventory.is_some());

    saved.policy.service_pools.push("web".into());
    assert!(set_monitoring(&state, saved.clone()));
    assert!(state.snapshot(NOW).providers[0].datacenters[0].inventory.is_none());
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
    let dc = failed.datacenters[0].inventory.clone().unwrap();
    assert_eq!(dc.guests[0].role, ProxmoxRole::WarmStandby);
    assert_eq!(dc.guests[0].config_at_ms, None);
    let pending = ComputeClaim {
        provider: ComputeProviderId::Proxmox,
        sandbox_id: "pve:lab:500".into(),
        machine: "cam-mbp".into(),
        session: None,
        linked_at_ms: NOW + 2 * MINUTE,
        guest: None,
        lease_ms: None,
    };
    let links = wanted_links(ComputeProviderId::Proxmox, &live.sandboxes, std::slice::from_ref(&pending));
    assert!(links.iter().all(|w| w.machine.is_none()));
    let mut claimed = guest(500, "jobs");
    claimed["name"] = json!("build-a");
    resources(&http, vec![claimed]);
    config(&http, 500, r#"pvebox-meta:{"created_at":1800000120,"warm":false,"expires_at":1800003720}"#);
    let claim = round(&http, &mut live, 3);
    assert!(claim.datacenters[0].inventory.clone().unwrap().guests.is_empty());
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
    let initial = round(&http, &mut live, 0).datacenters[0].inventory.clone().unwrap();
    assert_eq!(http.asked().iter().filter(|p| p.ends_with("/included_volumes")).count(), 4);
    assert_eq!(initial.guests[0].covered, None);
    let failure = round(&http, &mut live, 1).datacenters[0].inventory.clone().unwrap();
    assert_eq!(failure.backups_at_ms, None);
    assert_eq!(failure.guests[0].covered, None);
    assert!(!format!("{failure:?}").contains("SECRET"));
    http.answer("/cluster/backup/job-5/included_volumes", 200, r#"{"data":{"children":[]}}"#);
    assert_eq!(round(&http, &mut live, 20).datacenters[0].inventory.clone().unwrap().backups_at_ms, None);
    let complete = round(&http, &mut live, 21).datacenters[0].inventory.clone().unwrap();
    assert_eq!(complete.backups_at_ms, Some(NOW + 21 * MINUTE));
    assert_eq!(complete.guests[0].covered, Some(false));
}

#[test]
fn an_unknown_storage_status_is_not_an_outage_and_cached_details_are_not_fresh_evidence() {
    let (http, mut live) = setup();
    resources(&http, vec![json!({"type":"storage","node":"node-a","storage":"nas","shared":1,"status":"unknown"})]);
    let first = round(&http, &mut live, 0).datacenters[0].inventory.clone().unwrap();
    assert_eq!(first.storage[0].active, None);
    assert_eq!(first.storage[0].available, None);
    http.answer("/nodes/node-a/storage", 200, r#"{"data":[{"storage":"nas","enabled":1,"active":0,"shared":1,"avail":0}]}"#);
    let second = round(&http, &mut live, 5).datacenters[0].inventory.clone().unwrap();
    assert_eq!(second.storage[0].active, None);
    let down = round(&http, &mut live, 10).datacenters[0].inventory.clone().unwrap();
    assert_eq!(down.storage[0].active, Some(false));
    assert_eq!(down.storage[0].available, None);
    assert_eq!(down.storage[0].unavailable_nodes, ["node-a"]);
    let same = round(&http, &mut live, 15).datacenters[0].inventory.clone().unwrap();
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
    assert!(snapshot.datacenters[0].inventory.clone().unwrap().restricted);
    assert_eq!(http.asked(), ["/cluster/resources", "/cluster/status"]);
    assert!(!live.due(NOW + 1_000, true));
}

#[test]
fn an_omitted_guest_pool_is_not_partial_visibility_but_a_malformed_one_is() {
    for (pool, partial) in [(None, false), (Some("bad/pool"), true)] {
        let (http, mut live) = setup();
        let mut row = json!({"type":"lxc","vmid":201,"node":"node-a","status":"running","maxmem":100});
        if let Some(pool) = pool {
            row["pool"] = json!(pool);
        }
        http.answer("/cluster/resources?type=vm", 200, json!({"data":[row]}).to_string());
        resources(&http, vec![row]);
        let api = ProviderApi::new(&proxmox::Proxmox, &live.key, &http);
        for monitored in [false, true] {
            let check = tauri::async_runtime::block_on(proxmox::check_identity(&api, monitored)).unwrap();
            assert_eq!(check, Some(("dc-a".into(), partial)));
        }
        let snapshot = round(&http, &mut live, 0);
        assert_eq!(snapshot.list_partial, partial);
        let dc = snapshot.datacenters[0].inventory.as_ref().unwrap();
        assert_eq!(dc.restricted, partial);
        assert_eq!(dc.guests[0].role, ProxmoxRole::Unclassified);
        assert_eq!(dc.guests[0].warning, Some(ProxmoxWarning::MissingPool));
        assert_eq!(dc.nodes[0].running_guests, (!partial).then_some(1));
    }
}

#[test]
fn a_duplicate_locator_cannot_silently_win_a_role_or_a_link() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(500, "jobs"), guest(500, "core")]);
    let snapshot = round(&http, &mut live, 0);
    assert!(snapshot.sandboxes.is_empty());
    assert!(snapshot.datacenters[0].inventory.clone().unwrap().restricted);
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
    let dc = round(&http, &mut live, 1).datacenters[0].inventory.clone().unwrap();
    assert_eq!(dc.storage[0].available, Some(12.));
    assert_eq!(dc.storage[0].space_at_ms, Some(NOW));
    assert_eq!(dc.storage[0].status_at_ms, Some(NOW + MINUTE));
}

#[test]
fn the_provider_reports_the_worst_failure_only_when_no_datacenter_can_list() {
    use ComputeProviderStatus::{LimitsNeedScope, Ok, RateLimited, Refused, Unreachable};
    for (east, west, expected) in [
        (Unreachable, Unreachable, Unreachable),
        (Unreachable, Refused, Refused),
        (Refused, Unreachable, Refused),
        (RateLimited, Unreachable, Unreachable),
        (RateLimited, RateLimited, RateLimited),
        (Ok, Unreachable, Ok),
        (Refused, LimitsNeedScope, Ok),
    ] {
        let mut inner = Inner::default();
        for (id, status) in [("east", east), ("west", west)] {
            let (_, mut live) = setup();
            live.dc.as_mut().unwrap().dc_id = id.into();
            live.cache.proxmox.as_mut().unwrap().policy.enabled = false;
            live.status = status;
            inner.providers.insert(Connection::Dc(id.into()), live);
        }
        let provider = &inner.snapshot(NOW).providers[0];
        assert_eq!(provider.status, expected);
        assert_eq!(provider.datacenters[0].status, east);
        assert_eq!(provider.datacenters[1].status, west);
    }
}

#[test]
fn overlapping_vmids_are_separate_namespaces_and_reuse_cannot_inherit_links() {
    let mut inner = Inner::default();
    let provider = ComputeProviderId::Proxmox;
    for id in ["east", "west"] {
        let (http, mut live) = setup();
        live.dc.as_mut().unwrap().dc_id = id.into();
        live.cache.proxmox.as_mut().unwrap().dc_id = id.into();
        http.answer("/cluster/status", 200, json!({"data":[{"type":"node","name":"node-a","cluster-id":id,"online":1}]}).to_string());
        resources(&http, vec![guest(500, "jobs")]);
        leased_config(&http);
        round(&http, &mut live, 0);
        inner.providers.insert(Connection::Dc(id.into()), live);
    }
    let snap = inner.snapshot(NOW);
    assert_eq!(snap.providers.len(), 1);
    assert_eq!(snap.providers[0].datacenters.len(), 2);
    assert_eq!(snap.providers[0].sandboxes.len(), 2);
    assert!(inner.resolve(provider, "pve:500", NOW).unwrap_err().contains("Ambiguous"));
    assert_eq!(inner.resolve(provider, "pve:east:500", NOW).unwrap(), "pve:east:500");
    let mut claims: Vec<_> = ["east", "west"]
        .into_iter()
        .map(|id| ComputeClaim { provider, ..claim(&format!("pve:{id}:500"), "cam-mbp", Some("session"), NOW) })
        .collect();
    let mut east = inner.providers[&Connection::Dc("east".into())].sandboxes.clone();
    assert!(connections::reconcile(&mut claims, "east", &east, NOW));
    assert!(claims[0].matches(&east[0]));
    for field in ["uid", "rtime", "lease"] {
        let mut next = east[0].clone();
        let target = next.proxmox_guest.as_mut().unwrap();
        match field {
            "uid" => target.uid = Some("new".into()),
            "rtime" => target.rtime = Some(NOW + 1),
            _ => next.created_at_ms = NOW + 1,
        }
        assert!(!claims[0].matches(&next));
        let mut copy = claims.clone();
        connections::reconcile(&mut copy, "east", &[next], NOW + 2);
        assert_eq!(copy, claims[1..]);
    }
    east[0].ttl_unknown = true;
    assert!(!claims[0].matches(&east[0]));
    assert!(!connections::reconcile(&mut claims, "east", &east, NOW + CLAIM_GRACE_MS));
    connections::reconcile(&mut claims, "east", &[], NOW + CLAIM_GRACE_MS);
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].sandbox_id, "pve:west:500");
    let east = inner.providers.get_mut(&Connection::Dc("east".into())).unwrap();
    east.cache.proxmox.as_mut().unwrap().seen.clear();
    assert_eq!(inner.resolve(provider, "pve:500", NOW).unwrap(), "pve:west:500");
    assert!(inner.resolve(provider, "pve:500", NOW + 3 * MINUTE).is_err());
    let east = inner.providers.get_mut(&Connection::Dc("east".into())).unwrap();
    east.list_partial = true;
    assert!(inner.resolve(provider, "pve:500", NOW).is_err());
    let east = inner.providers.get_mut(&Connection::Dc("east".into())).unwrap();
    east.list_partial = false;
    east.rate_limited_until_ms = NOW + MINUTE;
    assert!(!east.due(NOW, true));
    east.status = ComputeProviderStatus::RateLimited;
    assert!(inner.providers[&Connection::Dc("west".into())].due(NOW, true));
    assert!(inner.resolve(provider, "pve:500", NOW).is_err());
    inner.providers.remove(&Connection::Dc("east".into()));
    assert_eq!(inner.resolve(provider, "pve:500", NOW).unwrap(), "pve:west:500");
}

#[test]
fn endpoint_failover_never_sums_lists_or_merges_changed_clusters() {
    struct Pair(ProxmoxFakeHttp, ProxmoxFakeHttp);
    impl ComputeHttp for Pair {
        fn get<'a>(
            &'a self,
            url: &'a reqwest::Url,
            auth: &'a str,
            tls: ComputeTlsMode,
        ) -> BoxFuture<'a, Result<ComputeReply, ComputeFailure>> {
            if url.host_str() == Some("lab.example.com") {
                self.0.get(url, auth, tls)
            } else {
                self.1.get(url, auth, tls)
            }
        }
    }
    let (primary, mut live) = setup();
    let backup =
        ProxmoxFakeHttp::new("https://second.example.com/api2/json", "PVEAPIToken=read@lab!local=SECRET", ComputeTlsMode::Strict);
    let alternate = ComputeKey::new("https://second.example.com|read@lab!local=SECRET|jobs");
    let dc = live.dc.as_mut().unwrap();
    dc.endpoints.push(files::Endpoint { id: "alt".into(), label: Some("Secondary".into()), key: alternate.clone() });
    dc.cluster_id = Some("lab-cluster".into());
    assert!(connections::validate_identity(std::slice::from_ref(dc), None, "lab-cluster").is_err());
    assert!(connections::validate_identity(&[], Some(dc), "other").is_err());
    live.cache.proxmox.as_mut().unwrap().cluster_id = dc.cluster_id.clone();
    primary.answer("/cluster/resources", 500, "SECRET");
    backup.answer("/cluster/status", 200, r#"{"data":[{"type":"cluster","cluster-id":"lab-cluster"}]}"#);
    resources(&backup, vec![guest(500, "jobs")]);
    let http = Pair(primary, backup);
    let run = |live: &mut Live| {
        tauri::async_runtime::block_on(connections::read_connection(
            &proxmox::Proxmox,
            &live.endpoints(),
            &http,
            &live.load_read_at,
            &mut live.cache,
        ))
    };
    let (key, read) = run(&mut live);
    assert_eq!(key, alternate);
    assert_eq!(read.list.unwrap().sandboxes.len(), 1);
    live.key = key;
    http.0.asked.lock().unwrap().clear();
    assert_eq!(run(&mut live).1.list.unwrap().sandboxes.len(), 1);
    assert!(http.0.asked().is_empty());
    http.1.answer("/cluster/resources", 429, "SECRET");
    assert!(matches!(run(&mut live).1.list, Err(ComputeFailure::RateLimited { .. })));
    assert!(http.0.asked().is_empty());
    resources(&http.1, vec![guest(900, "jobs")]);
    http.1.answer("/cluster/status", 200, r#"{"data":[{"type":"node","cluster-id":"other"}]}"#);
    assert!(run(&mut live).1.list.is_err());
    assert!(live.summary().unwrap().conflict);
    assert!(!live.due(NOW, true));
    assert!(!http.1.asked().iter().any(|p| p.ends_with("/900/config")));
}

#[test]
fn discovery_lists_only_service_pool_candidates_and_user_supplied_labels() {
    let (http, mut live) = setup();
    resources(
        &http,
        vec![
            guest(201, "core"),
            guest(202, "jobs"),
            guest(203, "web"),
            json!({"type":"pool","pool":"core"}),
            json!({"type":"pool","id":"pool/empty"}),
            json!({"type":"pool","pool":"templates"}),
            json!({"type":"pool","pool":"jobs"}),
            json!({"type":"pool","pool":"SECRET/path"}),
            json!({"type":"storage","pool":"SECRET"}),
        ],
    );
    let snap = round(&http, &mut live, 0);
    let dc = &snap.datacenters[0];
    assert_eq!(dc.inventory.as_ref().unwrap().available_pools, ["core", "empty", "web"]);
    assert!(dc.endpoint_labels.is_empty());
    let alt = proxmox::reuse_token("https://secondary.example.com:8006", &live.key).unwrap();
    assert_eq!(alt.expose(), "https://secondary.example.com:8006|read@pve!local=SECRET_TOKEN|jobs");
    for invalid in
        ["http://secondary.example.com", "https://a.example.com|a@b!c=d", "https://a.example.com?x", "https://user@a.example.com"]
    {
        assert!(proxmox::reuse_token(invalid, &live.key).is_err());
    }
    live.dc.as_mut().unwrap().endpoints.push(files::Endpoint { id: "alt".into(), label: Some("West".into()), key: alt });
    let summary = live.summary().unwrap();
    assert_eq!(summary.endpoint_labels["alt"], "West");
    let output = serde_json::to_string(&summary).unwrap();
    for private in ["SECRET", "example.com", "read@pve"] {
        assert!(!output.contains(private));
    }
}

#[test]
fn auditor_uses_single_guest_tasks_and_never_treats_filtered_archives_as_empty() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(201, "core")]);
    http.answer("/nodes/node-a/storage", 200, r#"{"data":[{"storage":"vault","shared":1,"active":1,"enabled":1}]}"#);
    http.answer("/cluster/backup", 200, r#"{"data":[{"id":"day","storage":"vault","schedule":"daily","enabled":1}]}"#);
    http.answer(
        "/cluster/backup/day/included_volumes",
        200,
        r#"{"data":{"children":[{"id":201,"type":"lxc","children":[{"included":1}]}]}}"#,
    );
    let content = "/nodes/node-a/storage/vault/content?content=backup&vmid=201";
    http.answer(content, 200, r#"{"data":[]}"#);
    let permissions = "/access/permissions";
    http.answer(
        permissions,
        200,
        r#"{"data":{"/":{"Datastore.Audit":1,"VM.Audit":true,"notes":"SECRET"},"/storage/other":{"Datastore.Allocate":1}}}"#,
    );
    let read = |live: &mut Live, minute, tasks| {
        http.answer(
            &format!("/nodes/node-a/tasks?typefilter=vzdump&since={}&limit=200", (NOW + minute * MINUTE) / 1000 - 259200),
            200,
            json!({"data":tasks}).to_string(),
        );
        let snap = round(&http, live, minute);
        assert!(!serde_json::to_string(&snap).unwrap().contains("SECRET"));
        snap.datacenters[0].inventory.as_ref().unwrap().guests[0].backup.clone().unwrap()
    };
    let ok = json!([
        {"id":201,"starttime":1799998000,"endtime":1799998500,"status":"SECRET"},
        {"id":"201","starttime":1799999000,"endtime":1799999100,"status":"OK"},
        {"id":201,"starttime":1600000000,"endtime":1799999200,"status":"SECRET"},
        {"id":202,"starttime":1799999300,"endtime":1799999400,"status":"SECRET"},
        {"id":"","starttime":1799999500,"endtime":1799999600,"status":"SECRET"}
    ]);
    let first = read(&mut live, 0, ok.clone());
    assert_eq!(first.tasks_at_ms, Some(NOW));
    assert_eq!(first.last_at_ms, Some(1_799_999_100_000));
    assert_eq!((first.size, first.archives_at_ms, first.failed_at_ms), (None, None, None));
    let failure = read(&mut live, 10, json!([{"id":"201","starttime":1800000100,"endtime":1800000200,"status":"SECRET"}]));
    assert_eq!(failure.failed_at_ms, Some(1_800_000_200_000));
    assert_eq!((failure.last_at_ms, failure.archives_at_ms), (None, None));
    assert_eq!(http.asked().iter().filter(|s| *s == permissions).count(), 1);
    http.answer(permissions, 403, "SECRET");
    assert_eq!(read(&mut live, 20, json!([])).archives_at_ms, None);
    http.answer(permissions, 200, r#"{"data":{"/":{"Datastore.AllocateSpace":1},"/vms/202":{"VM.Backup":1}}}"#);
    assert_eq!(read(&mut live, 40, ok.clone()).archives_at_ms, None);
    assert!(!http.asked().iter().any(|s| s.contains("/content?")));
    http.answer(permissions, 200, r#"{"data":{"/storage/vault":{"Datastore.AllocateSpace":1},"/vms/201":{"VM.Backup":true}}}"#);
    let visible = read(&mut live, 60, ok.clone());
    assert_eq!(visible.archives_at_ms, Some(NOW + 60 * MINUTE));
    assert_eq!(visible.last_at_ms, None);
    http.answer(permissions, 200, r#"{"data":{"/":{"Datastore.Audit":1}}}"#);
    let revoked = read(&mut live, 80, ok);
    assert_eq!(revoked.archives_at_ms, None);
    assert_eq!(revoked.last_at_ms, first.last_at_ms);
    assert_eq!(http.asked().iter().filter(|s| *s == content).count(), 1);
}

#[test]
fn a_backup_format_must_match_the_guest_even_without_a_subtype() {
    let (http, mut live) = setup();
    http.answer("/access/permissions", 200, r#"{"data":{"/storage/vault":{"Datastore.Allocate":true}}}"#);
    let mut vm = guest(202, "core");
    vm["type"] = json!("qemu");
    resources(&http, vec![guest(201, "core"), vm]);
    http.answer("/nodes/node-a/storage", 200, r#"{"data":[{"storage":"vault","shared":1,"active":1,"enabled":1}]}"#);
    http.answer("/cluster/backup", 200, r#"{"data":[{"id":"daily","enabled":1,"storage":"vault"}]}"#);
    http.answer(
        "/cluster/backup/daily/included_volumes",
        200,
        json!({"data":{"children":[
            {"id":201,"type":"lxc","children":[{"included":1}]},
            {"id":202,"type":"qemu","children":[{"included":1}]}
        ]}}).to_string(),
    );
    for (id, kind, valid, other, pbs) in [
        (201, "lxc", "tar.zst", "vma.zst", "pbs-vm"),
        (202, "qemu", "vma.zst", "tar.zst", "pbs-ct"),
    ] {
        http.answer(
            &format!("/nodes/node-a/storage/vault/content?content=backup&vmid={id}"),
            200,
            json!({"data":[
                {"ctime":1799999000,"format":valid},
                {"ctime":1799999100,"format":other},
                {"ctime":1799999200,"format":other,"subtype":kind},
                {"ctime":1799999300,"format":pbs}
            ]}).to_string(),
        );
    }
    let snapshot = round(&http, &mut live, 0);
    let guests = &snapshot.datacenters[0].inventory.as_ref().unwrap().guests;
    assert_eq!(guests.len(), 2);
    for guest in guests {
        assert_eq!(guest.backup.as_ref().unwrap().last_at_ms, Some(1_799_999_000_000));
    }
}

#[test]
fn retained_backups_are_scoped_to_registration_and_bulk_tasks_do_not_accuse_a_guest() {
    let (http, mut live) = setup();
    http.answer("/access/permissions", 200, r#"{"data":{"/":{"Datastore.Allocate":1}}}"#);
    let store = |status| json!({"type":"storage","node":"node-a","storage":"vault","status":status,"shared":1});
    resources(&http, vec![guest(201, "core"), store("available")]);
    http.answer("/nodes/node-a/storage", 200, r#"{"data":[{"storage":"vault","shared":1,"active":1,"enabled":1}]}"#);
    http.answer(
        "/cluster/backup",
        200,
        r#"{"data":[{"id":"daily","schedule":"daily","enabled":1,"storage":"vault","notes":"SECRET"}]}"#,
    );
    http.answer(
        "/cluster/backup/daily/included_volumes",
        200,
        r#"{"data":{"children":[{"id":201,"type":"lxc","children":[{"included":1}]}]}}"#,
    );
    let content = "/nodes/node-a/storage/vault/content?content=backup&vmid=201";
    http.answer(
        content,
        200,
        json!({"data":[
            {"ctime":1600000000,"size":5},
            {"ctime":1799999900,"subtype":"qemu","size":999},
            {"ctime":1799999000,"size":45,"format":"tar.zst","subtype":"lxc","notes":"SECRET"}
        ]}).to_string(),
    );
    let tasks =
        |minutes| format!("/nodes/node-a/tasks?typefilter=vzdump&since={}&limit=200", (NOW + minutes * MINUTE) / 1000 - 259200);
    http.answer(&tasks(0), 200, r#"{"data":[{"id":"","starttime":1799999800,"endtime":1799999900,"status":"SECRET"}]}"#);
    let read = |live: &mut Live, minute| {
        let snap = round(&http, live, minute);
        assert!(!serde_json::to_string(&snap).unwrap().contains("SECRET"));
        snap.datacenters[0].inventory.as_ref().unwrap().guests[0].backup.clone().unwrap()
    };
    let first = read(&mut live, 0);
    assert_eq!(first.tasks_at_ms, Some(NOW));
    assert_eq!(first.failed_at_ms, None);
    assert_eq!(first.last_at_ms, Some(1799999000000));
    assert_eq!(first.size, Some(45.));
    assert!(first.daily);
    read(&mut live, 1);
    assert_eq!(http.asked().iter().filter(|s| *s == content).count(), 1);
    http.answer(&tasks(10), 200, r#"{"data":[{"id":"201","starttime":1800000100,"endtime":1800000300,"status":"SECRET_FAILURE"}]}"#);
    assert_eq!(read(&mut live, 10).failed_at_ms, Some(1800000300000));
    assert_eq!(http.asked().iter().filter(|s| *s == content).count(), 2);
    http.answer(&tasks(20),200,r#"{"data":[{"id":"201","starttime":1800000100,"endtime":1800000300,"status":"SECRET_FAILURE"},{"id":201,"starttime":1800000400,"endtime":1800000500,"status":"OK"}]}"#);
    assert_eq!(read(&mut live, 20).failed_at_ms, None);
    resources(&http, vec![guest(201, "core"), store("inactive")]);
    let missing = read(&mut live, 65);
    assert_eq!(missing.archives_at_ms, None);
    assert_eq!(missing.tasks_at_ms, None);
    assert_eq!(http.asked().iter().filter(|s| *s == content).count(), 3);
    // After the failed task leaves the three-day window, even bulk-only or empty
    // scans provide fresh evidence that there is no known failed run for this guest.
    let later = 3 * 24 * 60 + 10;
    http.answer(&tasks(later), 200, r#"{"data":[{"id":"","starttime":1800259200,"endtime":1800259300,"status":"OK"}]}"#);
    http.answer(&tasks(later + 10), 200, r#"{"data":[]}"#);
    for minute in [later, later + 10] {
        let evidence = read(&mut live, minute);
        assert_eq!(evidence.tasks_at_ms, Some(NOW + minute * MINUTE));
        assert_eq!(evidence.failed_at_ms, None);
    }
    assert!(!http.asked().iter().any(|p| p.contains("/log")));
}

#[test]
fn a_lost_identity_read_keeps_the_last_list_and_checks_only_the_chosen_scope() {
    let (http, mut live) = setup();
    resources(&http, vec![guest(500, "jobs")]);
    let first = round(&http, &mut live, 0);
    assert_eq!(first.sandboxes[0].id, "pve:lab:500");
    http.answer("/cluster/status", 403, "SECRET");
    resources(&http, vec![guest(501, "jobs")]);
    let stale = round(&http, &mut live, 1);
    assert_ne!(stale.status, ComputeProviderStatus::Ok);
    assert_eq!(stale.checked_at_ms, Some(NOW));
    assert_eq!(stale.sandboxes[0].id, first.sandboxes[0].id);
    assert!(!http.asked().iter().any(|p| p.ends_with("501/config")));
    let api = ProviderApi::new(&proxmox::Proxmox, &live.key, &http);
    let check = |enabled| tauri::async_runtime::block_on(proxmox::check_identity(&api, enabled));
    http.answer("/cluster/resources?type=vm", 200, r#"{"data":[]}"#);
    assert_eq!(check(false).unwrap(), None);
    http.answer("/cluster/status", 200, r#"{"data":[{"type":"node","cluster-id":"dc-a"}]}"#);
    http.answer("/cluster/resources", 200, r#"{"data":[]}"#);
    assert_eq!(check(false).unwrap(), Some(("dc-a".into(), false)));
    assert_eq!(check(true).unwrap(), Some(("dc-a".into(), true)));
    http.answer("/cluster/resources", 401, "SECRET");
    assert!(matches!(check(true), Err(ComputeFailure::Refused)));
}

#[test]
fn a_shared_backup_store_is_read_once_and_another_dc_never_supplies_evidence() {
    for (index, time) in [1799999000, 1799999500].into_iter().enumerate() {
        let (http, mut live) = setup();
        http.answer("/access/permissions", 200, r#"{"data":{"/storage":{"Datastore.AllocateSpace":1},"/vms":{"VM.Backup":true}}}"#);
        let id = format!("dc-{index}");
        live.dc.as_mut().unwrap().dc_id.clone_from(&id);
        live.cache.proxmox.as_mut().unwrap().dc_id.clone_from(&id);
        http.answer(
            "/cluster/status",
            200,
            json!({"data":[{"type":"cluster","cluster-id":id},
            {"type":"node","name":"node-a","online":1},{"type":"node","name":"node-b","online":1}]})
            .to_string(),
        );
        resources(&http, vec![guest(500, "core"), json!({"type":"node","node":"node-b","status":"online"})]);
        http.answer("/cluster/backup", 200, r#"{"data":[{"id":"day","storage":"vault","enabled":1}]}"#);
        http.answer(
            "/cluster/backup/day/included_volumes",
            200,
            r#"{"data":{"children":[{"id":500,"type":"lxc","children":[{"included":1}]}]}}"#,
        );
        for node in ["node-a", "node-b"] {
            http.answer(&format!("/nodes/{node}/storage"), 200, r#"{"data":[{"storage":"vault","active":1,"enabled":1,"shared":1}]}"#);
            http.answer(
                &format!("/nodes/{node}/storage/vault/content?content=backup&vmid=500"),
                200,
                json!({"data":[{"ctime":time,"notes":"SECRET"}]}).to_string(),
            );
        }
        let dc = round(&http, &mut live, 0).datacenters[0].inventory.clone().unwrap();
        assert_eq!(dc.dc_id, id);
        assert_eq!(dc.guests[0].backup.as_ref().unwrap().last_at_ms, Some(i64::from(time) * 1000));
        assert_eq!(http.asked().iter().filter(|p| p.contains("/content?")).count(), 1);
        assert!(!serde_json::to_string(&dc).unwrap().contains("SECRET"));
    }
}

#[test]
fn pooled_history_weights_each_sample_and_leaves_missing_metrics_unknown() {
    let (http, mut live) = setup();
    http.answer("/cluster/resources", 200, json!({"data":[
        {"type":"node","node":"node-a","status":"online","maxcpu":4,"cpu":0.4,"mem":80,"maxmem":100},
        {"type":"node","node":"node-b","status":"online","maxcpu":12,"cpu":0.2,"mem":70,"maxmem":100},
        {"type":"node","node":"node-c","status":"offline","maxcpu":64},
        {"type":"lxc","node":"node-a","vmid":400,"pool":"core","status":"running","maxcpu":2.5,"maxmem":140,"mem":28,"cpu":0.4},
        {"type":"qemu","node":"node-a","vmid":401,"status":"stopped","maxcpu":8,"maxmem":40},
        {"type":"lxc","node":"node-a","vmid":402,"template":1,"maxcpu":8,"maxmem":80}
    ]}).to_string());
    let snap = round(&http, &mut live, 0);
    let first = &snap.datacenters[0].inventory.as_ref().unwrap().nodes[0];
    assert_eq!(first.logical_cpus, Some(4.));
    assert_eq!(first.allocated_cpus, Some(2.5));
    assert_eq!(first.allocated_ram, Some(140.));
    assert_eq!(first.pools.len(), 1);
    let pool = &first.pools[0];
    assert_eq!(pool.name.as_deref(), Some("core"));
    assert_eq!(pool.running, 1);
    assert_eq!(pool.busy_cpus, Some(1.));
    assert_eq!(pool.allocated_cpus, Some(2.5));
    assert_eq!(pool.used_ram, Some(28.));
    assert_eq!(pool.allocated_ram, Some(140.));
    let state = ComputeState::default();
    let id = Connection::Dc("lab".into());
    state.lock().providers.insert(id.clone(), live);
    let read = |name| tauri::async_runtime::block_on(proxmox::history::read(&state, &http, "lab".into(), name, ProxmoxPeriod::Day));
    let path = "/nodes/node-a/rrddata?timeframe=day&cf=AVERAGE";
    http.answer(path, 200, json!({"data":[
        {"time":1800000060,"cpu":1,"maxcpu":4,"iowait":0.25,"memused":10,"netin":8,"netout":0,"notes":"SECRET"},
        {"time":1800000000,"maxcpu":4,"cpu":0,"memused":9},
        {"time":1800000120,"cpu":0.5,"maxcpu":4,"memused":11}
    ]}).to_string());
    http.answer("/nodes/node-b/rrddata?timeframe=day&cf=AVERAGE", 200, json!({"data":[
        {"time":1800000060,"cpu":0,"maxcpu":12,"iowait":0,"memused":14,"netin":12,"netout":0},
        {"time":1800000120,"maxcpu":12,"memused":-1}
    ]}).to_string());
    let points = read(None).unwrap();
    assert_eq!(points.len(), 3);
    assert_eq!(points[0].cpu, None);
    assert_eq!(points[1].at_ms, 1_800_000_060_000);
    assert_eq!(points[1].cpu, Some(0.25));
    assert_eq!(points[1].io_wait, Some(0.0625));
    assert_eq!(points[1].used_ram, Some(24.));
    assert_eq!(points[1].received, Some(20.));
    assert_eq!(points[1].sent, Some(0.));
    assert_eq!(points[2].cpu, None);
    assert_eq!(points[2].used_ram, None);
    assert!(!serde_json::to_string(&points).unwrap().contains("SECRET"));
    assert_eq!(read(Some("node-a")).unwrap()[0].cpu, Some(0.));
    let before = http.asked();
    for name in ["node-c", "unlisted", "../node-a"] {
        assert!(read(Some(name)).is_err());
    }
    assert_eq!(http.asked(), before);
    assert!(!before.iter().any(|p| p.starts_with("/nodes/node-c/rrddata")));
    assert!(!proxmox::allows("/nodes/node-a/rrddata?timeframe=day&cf=AVERAGE&extra=1"));
    assert!(!proxmox::allows("/nodes/../rrddata?timeframe=week&cf=AVERAGE"));
    http.answer(path, 429, "");
    assert!(read(Some("node-a")).is_err());
    assert!(!state.lock().providers[&id].due(now_ms(), true));
}

#[test]
fn history_requires_monitoring_and_the_pinned_cluster_even_after_a_good_inventory() {
    let (http, mut live) = setup();
    resources(&http, vec![]);
    round(&http, &mut live, 0);
    let state = ComputeState::default();
    let id = Connection::Dc("lab".into());
    state.lock().providers.insert(id.clone(), live);
    let read = || tauri::async_runtime::block_on(proxmox::history::read(&state, &http, "lab".into(), None, ProxmoxPeriod::Hour));
    http.answer("/cluster/status", 200, json!({"data":[{"type":"cluster","cluster-id":"other"}]}).to_string());
    assert!(read().is_err());
    assert!(!http.asked().iter().any(|p| p.contains("rrddata")));
    state.lock().providers.get_mut(&id).unwrap().cache.proxmox.as_mut().unwrap().policy.enabled = false;
    let before = http.asked();
    assert!(read().is_err());
    assert_eq!(http.asked(), before);
}

#[test]
fn sandbox_usage_excludes_services_and_standbys_and_counts_only_observed_intervals() {
    let (http, mut live) = setup();
    let mut job = guest(500, "jobs");
    job["maxcpu"] = json!(4);
    job["maxmem"] = json!(8_u64 << 30);
    job["mem"] = json!(2_u64 << 30);
    let mut warm = guest(501, "jobs");
    warm["tags"] = json!("warm");
    resources(&http, vec![job, warm, guest(200, "core")]);
    leased_config(&http);
    config(&http, 501, "warm=true");
    config(&http, 200, "");
    let mut sample = |minute| {
        round(&http, &mut live, minute);
        live.cache.proxmox.as_ref().unwrap().inventory.as_ref().unwrap().sandbox_usage.clone().unwrap()
    };
    let first = sample(0);
    assert_eq!(first.running, 1);
    assert_eq!(first.observed_ms, 0);
    assert_eq!(first.hourly_dollars, 0.036);
    assert_eq!(first.cpu_share, Some(0.1));
    assert_eq!(first.ram_share, Some(0.25));
    let next = sample(1);
    assert_eq!(next.observed_ms, MINUTE);
    assert!((next.cloud_dollars - 0.0006).abs() < 1e-9);
    assert_eq!(sample(6).observed_ms, MINUTE);
    resources(&http, vec![]);
    let after = sample(7);
    assert_eq!(after.observed_ms, 2 * MINUTE);
    assert_eq!(after.running, 0);
    assert_eq!(after.cloud_dollars, next.cloud_dollars);
    assert_eq!(after.cpu_share, None);
}
