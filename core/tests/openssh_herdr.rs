//! Linux-only test launched in a private working directory by tools/ci/openssh.py.
#![cfg(target_os = "linux")]

use herdr_core::{
    probe, test_connection, AgentTarget, DeviceSecret, Profile, RenameRequest, Sessions,
    TerminalEvents,
};
use serde_json::{json, Value};
use std::{
    env, fs,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::sleep;

#[derive(Clone, Default)]
struct Events(Arc<Mutex<Vec<u8>>>);
impl TerminalEvents for Events {
    fn data(&self, _: u64, bytes: &[u8]) -> bool {
        let mut output = self.0.lock().unwrap();
        if output.len() < 1024 * 1024 {
            output.extend_from_slice(bytes);
        }
        true
    }

    fn closed(&self, _: u64, _: String) {}
}

impl Events {
    async fn visible(&self, marker: &str) {
        for _ in 0..50 {
            if self
                .0
                .lock()
                .unwrap()
                .windows(marker.len())
                .any(|part| part == marker.as_bytes())
            {
                return;
            }
            sleep(Duration::from_millis(100)).await;
        }
        panic!("PTY did not render {marker}");
    }
}

fn device(n: usize) -> DeviceSecret {
    DeviceSecret::new(fs::read_to_string(format!("device{n}")).unwrap())
}

async fn screen(client: &Sessions, pane: &str, term: &str, marker: &str) {
    for _ in 0..50 {
        let text = client
            .read(1, pane.into(), term.into(), None, Some(50))
            .await
            .unwrap();
        if text.contains(marker) {
            return;
        }
        sleep(Duration::from_millis(100)).await;
    }
    panic!("Herdr did not display the test marker {marker}");
}

async fn panel(client: &Sessions, id: &str) -> Value {
    let response: Value = serde_json::from_str(&client.panes(1).await.unwrap()).unwrap();
    response["result"]["panes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|pane| pane["pane_id"] == id)
        .expect("missing native pane")
        .clone()
}

async fn rename(client: &Sessions, pane: &Value, name: &str) -> Value {
    let request = RenameRequest {
        pane_id: pane["pane_id"].as_str().unwrap().into(),
        terminal_id: pane["terminal_id"].as_str().unwrap().into(),
        binding: pane["binding"].as_str().unwrap().into(),
        kind: "cc".into(),
        session_id: pane["sessionId"].as_str().unwrap().into(),
        name: name.into(),
        revision: pane["nameRevision"].as_u64().unwrap().try_into().unwrap(),
    };
    serde_json::from_str(&client.rename(1, request).await.unwrap()).unwrap()
}

async fn check_names(first: &Sessions, second: &Sessions) {
    let id = env::var("TEST_ALIAS_PANE").unwrap();
    let a = panel(first, &id).await;
    let b = panel(second, &id).await;
    assert_eq!(a["updatedAt"], 1_767_225_600_123_u64);
    assert_eq!(a["nameRevision"], 0);
    assert_eq!(b["nameRevision"], 0);
    let saved = rename(first, &a, "论文实验").await;
    assert_eq!(saved["conflict"], false);
    let current = panel(second, &id).await;
    assert_eq!(current["sharedName"], "论文实验");
    assert_eq!(current["updatedAt"], a["updatedAt"]);
    assert_eq!(current["nameRevision"], saved["nameRevision"]);
    let catalog: Value =
        serde_json::from_str(&second.catalog(1, "cc".into()).await.unwrap()).unwrap();
    let session = &catalog["sessions"][0];
    assert_eq!(session["id"], current["sessionId"]);
    assert_eq!(session["sharedName"], "论文实验");
    assert_eq!(session["title"], "Original title");
    let stale = rename(second, &b, "stale").await;
    assert_eq!(stale["conflict"], true);
    assert_eq!(stale["sharedName"], "论文实验");
    assert_eq!(rename(second, &current, "").await["conflict"], false);
    // A delayed old request must not resurrect a cleared name.
    assert_eq!(rename(first, &a, "replayed").await["conflict"], true);
    let cleared = panel(first, &id).await;
    assert_eq!(cleared["sharedName"], "");
    assert_ne!(cleared["nameRevision"], saved["nameRevision"]);
    assert_eq!(cleared["binding"], a["binding"]);
}

async fn check_projects(first: &Sessions, second: &Sessions) {
    async fn call(client: &Sessions, request: Value) -> Value {
        serde_json::from_str(&client.projects(1, request).await.unwrap()).unwrap()
    }
    let id = "0123456789abcdef0123456789abcdef";
    assert!(first.projects(2, json!({"op":"read"})).await.is_err());
    assert_eq!(call(second, json!({"op":"read"})).await["revision"], 0);
    let create = json!({"op":"save","revision":0,"groups":[{"id":id,"name":"协作","members":[]}]});
    let (a, b) = tokio::join!(call(first, create.clone()), call(second, create));
    assert_ne!(a["conflict"], b["conflict"]);
    assert_eq!(a["revision"], 1);
    assert_eq!(b["groups"], a["groups"]);
    let track = json!({"op":"track","id":id});
    let original = call(second, track.clone()).await;
    assert_eq!(original["text"], "# 协作\n");
    let edit =
        |text: &str| json!({"op":"saveTrack","id":id,"revision":original["revision"],"text":text});
    let (a, b) = tokio::join!(call(first, edit("甲")), call(second, edit("乙")));
    assert_ne!(a["conflict"], b["conflict"]);
    assert_eq!(a["text"], b["text"]);
    assert_eq!(call(first, track).await["revision"], b["revision"]);
}

#[tokio::test]
#[ignore = "requires tools/ci/openssh.py with pinned Herdr and temporary OpenSSH"]
async fn openssh_herdr() {
    let home = env::current_dir().unwrap();
    assert!(home
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("herdr-ci-"));
    assert_eq!(home, std::path::Path::new(&env::var("HOME").unwrap()));
    let id = env::var("TEST_PANEL").unwrap();
    let profile = Profile {
        host: "127.0.0.1".into(),
        port: env::var("TEST_PORT").unwrap().parse().unwrap(),
        user: env::var("USER").unwrap(),
        pin: env::var("TEST_PIN").unwrap(),
        herdr_path: home.join("herdr").to_str().unwrap().into(),
        next_pin: None,
        work_dirs: Default::default(),
    };
    assert_eq!(probe(&profile).await.unwrap(), profile.pin);
    let mut wrong = profile.clone();
    wrong.pin = format!("SHA256:{}", "a".repeat(43));
    assert!(test_connection(device(1), &wrong)
        .await
        .unwrap_err()
        .contains("不匹配"));
    for n in 0..3 {
        test_connection(device(n), &profile).await.unwrap();
    }
    println!("PASS host identity and independent SSH keys");

    let first = Arc::new(Sessions::default());
    let second = Arc::new(Sessions::default());
    let screens = [Events::default(), Events::default()];
    let mut term = String::new();
    for (index, client) in [&first, &second].into_iter().enumerate() {
        client
            .open(
                screens[index].clone(),
                device(index + 1),
                90,
                30,
                1,
                profile.clone(),
            )
            .await
            .unwrap();
        let report = serde_json::to_value(client.diagnose(1).await.unwrap()).unwrap();
        for check in ["herdr", "socket"] {
            assert!(report["checks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["id"] == check && row["state"] == "ok"));
        }
        let pane = panel(client, &id).await;
        let heartbeat = client.pane_updates(1, Some(true)).await.unwrap();
        assert_eq!(
            heartbeat, "null",
            "idle Herdr subscription performed a scan"
        );
        let terminal = pane["terminal_id"].as_str().unwrap();
        screen(client, &id, terminal, "native-42").await;
        // The side channel can be ready before Herdr has attached the PTY.
        screens[index].visible("native-42").await;
        if index == 0 {
            term = terminal.into();
            let binding = pane["binding"]
                .as_str()
                .expect("expected an idle Bash prompt");
            client
                .send(
                    1,
                    id.clone(),
                    term.clone(),
                    binding.into(),
                    "echo client-$((11+20))".into(),
                    true,
                )
                .await
                .unwrap();
        } else {
            assert_eq!(terminal, term);
            screen(client, &id, terminal, "client-31").await;
        }
    }
    println!("PASS both clients share the native pane and terminal");

    check_projects(&first, &second).await;
    println!("PASS two SSH clients share project membership and detect concurrent track edits");
    check_names(&first, &second).await;
    let agent = env::var("TEST_ALIAS_PANE").unwrap();
    let pane = panel(&first, &agent).await;
    let terminal = pane["terminal_id"].as_str().unwrap().to_owned();
    let path = "~/Claude/图表 1.html".to_owned();
    fs::write("Claude/图表 1.html", b"<details/>").unwrap();
    let report = first
        .preview_file(1, agent, terminal, path.clone())
        .await
        .unwrap();
    assert_eq!(report, "data:text/html;base64,PGRldGFpbHMvPg==");
    assert!(second
        .preview_file(1, id.clone(), term.clone(), path)
        .await
        .is_err());
    println!("PASS project-only HTML over SSH and stable message time after renaming");
    assert_eq!(panel(&second, &id).await["focused"], true);
    println!("PASS two devices rename, check history, reject stale edits and clear without switching focus");

    let target = AgentTarget {
        pane_id: pane["pane_id"].as_str().unwrap().into(),
        terminal_id: pane["terminal_id"].as_str().unwrap().into(),
        agent: "claude".into(),
        binding: Some(pane["binding"].as_str().unwrap().into()),
    };
    let question =
        |t| async { serde_json::from_str::<Value>(&first.question(1, t).await.unwrap()).unwrap() };
    let card = question(target.clone()).await;
    assert_eq!(card["options"], json!(["Desktop", "Phone"]));
    let old = card["token"].as_str().unwrap();
    sleep(Duration::from_millis(300)).await;
    let refreshed = question(target.clone()).await;
    assert_eq!(refreshed["token"], old, "status redraw invalidated menu");
    first
        .answer(1, target.clone(), old.into(), json!(1))
        .await
        .unwrap();
    screen(&second, &target.pane_id, &target.terminal_id, "❯ 2. Phone").await;
    assert!(first
        .answer(1, target.clone(), old.into(), json!("enter"))
        .await
        .unwrap_err()
        .contains("question_changed"));
    let current = question(target.clone()).await;
    assert_eq!(current["selected"], 1);
    first
        .answer(
            1,
            target.clone(),
            current["token"].as_str().unwrap().into(),
            json!("enter"),
        )
        .await
        .unwrap();
    screen(&second, &target.pane_id, &target.terminal_id, "Confirmed-1").await;
    assert!(question(target.clone()).await.is_null());
    println!("PASS live choices, cursor recheck, stale confirmation rejection and targeted Enter");
    let dedicated = Events::default();
    first
        .attach(dedicated.clone(), 1, 2, target.clone(), 90, 30)
        .await
        .unwrap();
    dedicated.visible("Confirmed-1").await;
    assert_eq!(panel(&second, &id).await["focused"], true);
    first.resize(2, 64, 24).unwrap();
    assert!(second
        .attach(Events::default(), 1, 2, target.clone(), 80, 30)
        .await
        .is_err());
    first.write(2, "K".into()).await.unwrap();
    dedicated.visible("Dedicated-input").await;
    screen(
        &second,
        &target.pane_id,
        &target.terminal_id,
        "Dedicated-input",
    )
    .await;
    assert_eq!(panel(&second, &id).await["focused"], true);
    // Simulate /new in the same still-running foreground process.
    let entry = fs::read_dir(".claude/sessions")
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let original = fs::read_to_string(&entry).unwrap();
    let mut registration: Value = serde_json::from_str(&original).unwrap();
    registration["sessionId"] = json!("10000000-1234-4abc-8123-000000000002");
    fs::write(&entry, registration.to_string()).unwrap();
    for _ in 0..60 {
        if first.resize(2, 80, 24).is_err() {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    assert!(
        first.resize(2, 80, 24).is_err(),
        "old keyboard should have detached"
    );
    assert!(first.write(2, "K".into()).await.is_err());
    fs::write(entry, original).unwrap();
    println!("PASS menu timer redraw, resize, refusal to take over, detach after session change");
    first.ping(1).await.unwrap();
    println!("PASS dedicated Agent screen and keyboard with a different shared terminal focused");

    let starts = fs::metadata("python-starts").unwrap().len();
    assert!(starts > 0);
    fs::write("no-python", []).unwrap();
    for _ in 0..3 {
        assert_eq!(panel(&second, &id).await["terminal_id"], term);
    }
    let stale = second
        .read(1, id.clone(), term.clone(), Some("f".repeat(64)), Some(50))
        .await
        .unwrap_err();
    assert!(stale.contains("target_changed"));
    screen(&second, &id, &term, "client-31").await;
    assert_eq!(fs::metadata("python-starts").unwrap().len(), starts);
    println!("PASS persistent reader and stale identity rejection");

    first
        .write(
            1,
            "read -r -p \"choice-$((3+4))? \" answer; echo accepted-$answer\r".into(),
        )
        .await
        .unwrap();
    screen(&second, &id, &term, "choice-7?").await;
    screens[1].visible("choice-7?").await;
    // The control socket is unavailable while Herdr's PTY stays connected.
    let socket = ".config/herdr/herdr.sock";
    let paused = ".config/herdr/herdr.sock.paused";
    fs::rename(socket, paused).unwrap();
    let failed = second.panes(1).await;
    let answer = second.write(1, "yes-ci\r".into()).await;
    screens[1].visible("accepted-yes-ci").await;
    fs::rename(paused, socket).unwrap();
    assert!(failed.is_err());
    answer.unwrap();
    assert_eq!(panel(&second, &id).await["terminal_id"], term);
    screen(&first, &id, &term, "accepted-yes-ci").await;
    println!("PASS interactive PTY during control socket outage and recovery");

    first.close(1);
    second.close(1);
    let retained = [0, 2].map(|n| fs::read_to_string(format!("device{n}.pub")).unwrap());
    fs::write("authorized_keys", retained.concat()).unwrap();
    for n in 0..3 {
        let login = test_connection(device(n), &profile).await;
        if n == 1 {
            assert!(login.unwrap_err().contains("未接受"));
        } else {
            login.unwrap();
        }
    }
    println!("PASS revocation affected only the selected device on fresh logins");
}
