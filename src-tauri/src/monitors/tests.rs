//! Run the actual, minified program against the same system library as the app. No webview,
//! Tauri instance, files belonging to a user, network, or real command dispatch.
use super::*;
use std::collections::VecDeque;

const START_MS: i64 = 1_736_503_200_000;

struct Harness {
    engine: engine::Engine,
    files: Vec<Value>,
    compute: Value,
    calls: Vec<(String, Value)>,
    updates: Vec<Value>,
    replies: Vec<u64>,
}

impl Harness {
    fn new() -> Self {
        let bundle = std::fs::read_to_string("target/test-monitors.js").unwrap();
        let clock = format!("let now = {START_MS}; Date.now = () => now;");
        let tick = "const run = arborMonitors.turn; arborMonitors = {turn(input) { if (input) now += JSON.parse(input).advance || 0; return run(input); }};";
        let engine = engine::Engine::new(&format!("{clock}\n{bundle}\n{tick}")).unwrap();
        Self {
            engine,
            files: vec![],
            compute: json!({"providers":[]}),
            calls: vec![],
            updates: vec![],
            replies: vec![],
        }
    }

    fn answers(&self, command: &str) -> Vec<&Value> {
        self.calls
            .iter()
            .filter_map(|(name, args)| (name == command).then_some(args))
            .collect()
    }

    fn drive(&mut self, input: Value) {
        let mut queue = VecDeque::from([input]);
        let mut count = 0;
        while let Some(input) = queue.pop_front() {
            count += 1;
            assert!(count < 100, "monitor didn't settle");
            let turn = step(&mut self.engine, input).unwrap();
            for effect in turn.output {
                match effect {
                    Effect::Fault { .. } => panic!("monitor failed after {:?}", self.calls.last()),
                    Effect::Reply { reply, failed, .. } => {
                        assert!(!failed);
                        self.replies.push(reply);
                    }
                    Effect::Publish { publish } => self.updates.push(publish),
                    Effect::Call { id, command, args } => {
                        let result = match command.as_str() {
                            "system_locale" => json!({"locale":"en-US","hourCycle":"h12"}),
                            "get_core_status" => json!({"running":true,"ready":true}),
                            "get_machine_health" => json!({"machines":[]}),
                            "get_live_sessions" => {
                                json!({"sessions":[],"running":0,"costPerHour":0,"requests":0,"pricedRequests":0,"userAgents":[]})
                            }
                            "get_fleet_sources" => {
                                json!({"revision":1,"thisMachine":"cam-mbp","t3Enabled":true,"t3Found":true,"t3":[],"sessions":[],"attention":{"items":[],"reporting":[]}})
                            }
                            "list_automations" => json!({"automations":[],"scans":[]}),
                            "get_compute" => self.compute.clone(),
                            "management_request" => {
                                let request = &args["request"];
                                if request["method"] == "PATCH"
                                    && request["path"] == "/auth-files/status"
                                {
                                    let body = &request["body"];
                                    let file = self
                                        .files
                                        .iter_mut()
                                        .find(|file| file["name"] == body["name"])
                                        .unwrap();
                                    file["disabled"] = body["disabled"].clone();
                                }
                                json!({"files":self.files})
                            }
                            "notification_permission" => json!("granted"),
                            "get_heavy_sessions" => json!([]),
                            "get_agent_latest_versions" => json!({}),
                            _ => Value::Null,
                        };
                        self.calls.push((command, args));
                        queue.push_back(json!({"id":id,"result":result}));
                    }
                }
            }
        }
    }
}

#[test]
fn packaged_policies_keep_working_across_cold_windows() {
    // Plain cargo test needs no JS toolchain. verify:rust always builds the program first.
    if std::env::var_os("ARBOR_TEST_MONITORS").is_none() {
        return;
    }
    let mut h = Harness::new();
    h.drive(json!({"settings":{"arbor.compute.connected.v1":"[\"boat\"]"}}));
    h.drive(json!({"advance":1600}));
    let ready = h.answers("cli_bridge_ready");
    assert_eq!(ready.len(), 1);
    let actions = ready[0]["actions"].as_array().unwrap();
    for action in [
        "accounts.cap",
        "routing.auto",
        "sync.apply",
        "alerts.list",
        "core.install",
    ] {
        assert!(actions.iter().any(|a| a["name"] == action), "{action}");
    }
    for command in [
        "get_compute",
        "report_working_sessions",
        "set_tray_rows",
        "management_request",
    ] {
        assert!(!h.answers(command).is_empty(), "{command}");
    }
    assert!(h.updates.is_empty());
    let attach = json!({"request":{"kind":"attach","visible":true,"focused":true},"reply":4});
    h.drive(attach.clone());
    assert!(h
        .updates
        .iter()
        .any(|u| u["name"] == "board" && u["data"]["sources"]["thisMachine"] == "cam-mbp"));
    h.drive(json!({"detach":true}));
    h.updates.clear();
    // A preference change while no page exists must still take effect.
    h.drive(json!({"event":"saved-store-changed","payload":{"name":"arbor.preferences.v1","value":"{\"quitGuard\":false}"}}));
    assert_eq!(
        h.answers("set_quit_guard").last().unwrap()["enabled"],
        false
    );
    let trouble = json!({"event":"setup-repo-keeper","payload":{"enabled":true,"problem":"network","running":false}});
    h.drive(trouble.clone());
    h.drive(trouble.clone());
    assert_eq!(h.answers("notification_send").len(), 1);
    assert_eq!(h.answers("set_tray_unread").last().unwrap()["count"], 1);
    h.drive(json!({"event":"cli-request","payload":{"id":"cli-1","action":"alerts.list","args":{},"confirm":false}}));
    assert_eq!(
        h.answers("cli_respond").last().unwrap()["result"]["alerts"][0]["kind"],
        "setupRepo"
    );
    h.drive(json!({"event":"cli-request","payload":{"id":"cli-2","action":"alerts.seen","args":{},"confirm":false}}));
    assert!(h.answers("cli_respond").last().unwrap()["error"].is_object());
    assert!(h.updates.is_empty());
    for _ in 0..20 {
        h.drive(attach.clone());
        assert_eq!(h.updates.iter().filter(|u| u["name"] == "board").count(), 1);
        h.drive(json!({"detach":true}));
        h.updates.clear();
    }
    h.drive(attach);
    assert_eq!(h.replies, vec![4; 22]);
    assert_eq!(h.answers("cli_bridge_ready").len(), 1);
    assert!(h.updates.iter().any(|u| u["name"] == "quotas"));
    h.drive(trouble);
    assert!(
        !h.updates.iter().any(|u| u["alerts"].is_array()),
        "no duplicate on reopen"
    );
}

#[test]
fn a_windowless_compute_monitor_distinguishes_network_resume_from_endpoint_backoff() {
    if std::env::var_os("ARBOR_TEST_MONITORS").is_none() {
        return;
    }
    let mut h = Harness::new();
    let snapshot = |at: i64| {
        json!({"providers":[{
            "id":"proxmox", "status":"unreachable", "limits":[], "sandboxes":[],
            "checkedAtMs":null, "keyExpiresAtMs":null, "datacenters":[{
                "dcId":"lab", "name":"Lab", "status":"unreachable", "attemptedAtMs":at,
                "checkedAtMs":null, "inventory":null, "monitoring":{"enabled":true}
            }]
        }]})
    };
    let mut now = START_MS + 1600;
    h.compute = snapshot(now);
    h.drive(json!({"settings":{"arbor.compute.connected.v1":"[\"proxmox\"]"}}));
    h.drive(json!({"advance":1600}));
    assert_eq!(h.answers("get_compute").len(), 1);

    // Neither the offline attempt nor the first one on reconnect starts the five-minute
    // streak. A normal endpoint backoff, even ten minutes, must not reset it like sleep.
    for (minutes, online, alerts) in [
        (5, false, 0),
        (5, true, 0),
        (1, true, 0),
        (4, true, 0),
        (10, true, 1),
        (10, true, 1),
    ] {
        let advance = minutes * 60_000;
        now += advance;
        h.drive(json!({"advance":advance, "network":online, "event":"compute-updated", "payload":snapshot(now)}));
        assert_eq!(h.answers("notification_send").len(), alerts, "at {now}");
    }
    assert!(h.updates.is_empty());
    assert!(h.answers("saved_store_set").iter().any(|args| {
        args["name"] == "arbor.compute.alerted.v1"
            && args["value"] == r#"["proxmox:infrastructure:lab:dc:lab:endpoint:warning"]"#
    }));
}

#[test]
fn a_closed_dashboard_still_enforces_a_cap_once() {
    if std::env::var_os("ARBOR_TEST_MONITORS").is_none() {
        return;
    }
    let mut h = Harness::new();
    h.files
        .push(json!({"provider":"claude", "name":"cam.json", "auth_index":"1"}));
    h.drive(json!({"settings":{}}));
    h.drive(json!({"advance":1600}));
    for (action, args) in [
        ("accounts.cap", json!({"account":"cam.json", "percent":20})),
        ("routing.auto", json!({"provider":"claude","on":true})),
    ] {
        h.drive(json!({"event":"cli-request","payload":{"id":action,"action":action,"args":args,"confirm":false}}));
        assert_eq!(
            h.answers("cli_respond").last().unwrap()["error"],
            Value::Null
        );
    }
    let reading = json!({"request":{"kind":"reading","key":"cam.json::1","quota":{
        "status":"success","fetchedAt":1736503202000_i64,"rows":[{"label":"5h","remainingPercent":5,
        "windowMs":18000000,"resetAtMs":1736513200000_i64}]},"used":null},"reply":42});
    h.drive(reading.clone());
    h.drive(reading);
    assert!(h.updates.is_empty());
    assert_eq!(h.files[0]["disabled"], true);
    assert_eq!(
        h.answers("management_request")
            .iter()
            .filter(|args| args["request"]["path"] == "/auth-files/status")
            .count(),
        1
    );
    assert_eq!(h.answers("notification_send").len(), 1);
    assert_eq!(h.answers("set_tray_unread").last().unwrap()["count"], 1);
    assert!(!h.answers("record_limit_samples").is_empty());
    h.drive(json!({"request":{"kind":"attach","visible":true,"focused":true},"reply":43}));
    assert!(h
        .updates
        .iter()
        .any(|u| u["name"] == "accounts" && u["data"]["disabled"][0]["name"] == "cam.json"));
    assert_eq!(h.answers("notification_send").len(), 1);
}
