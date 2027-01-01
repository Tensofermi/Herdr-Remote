//! Validate SSH replies before they reach either WebView. Keep the original
//! JSON (including new provider fields) except for broken display metadata.
//! Never include raw payloads or serde errors in error messages.
//! These definitions generate ui/direct/wire.generated.ts for all clients.
use crate::commands::{lower_hex, valid_name, valid_session_id, validate_target};
use serde::{de::DeserializeOwned, Deserialize};
use std::collections::HashSet;

// Serde also accepts positional arrays for structs. Flattening requires named
// fields, matching what the clients actually read with JSON.parse.
#[derive(Deserialize)]
struct Object<T> {
    #[serde(flatten)]
    fields: T,
}

// Quota is a closed contract. Reject unrecognized keys at every level.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StrictObject<T> {
    #[serde(flatten)]
    fields: T,
}

fn matches<T: DeserializeOwned>(payload: &str, check: impl FnOnce(T) -> bool) -> bool {
    serde_json::from_str::<Object<T>>(payload).is_ok_and(|row| check(row.fields))
}

#[cfg(test)]
#[path = "wire_types.rs"]
mod wire_types;

// The same field and variant names drive Serde and the client types. Keep
// wire aliases explicit for mixed snake_case / camelCase replies. The emitter
// only exists in tests and imposes no extra parsing cost in the app.
macro_rules! wire {
    (
        $(enum $name:ident { $($variant:ident => $tag:literal),+ $(,)? })+
        $(struct $row:ident { $($(#[serde(rename = $alias:literal)])? $key:ident: $ty:ty,)+ })+
    ) => {
        $(
            #[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq)]
            enum $name { $(#[serde(rename = $tag)] $variant),+ }
            #[cfg(test)]
            impl wire_types::Type for $name {
                fn name() -> String { stringify!($name).to_owned() }
            }
        )+
        $(
            #[derive(Deserialize)]
            #[allow(dead_code)] // Some fields only need type checks.
            struct $row { $($(#[serde(rename = $alias)])? $key: $ty,)+ }
            #[cfg(test)]
            impl wire_types::Type for $row {
                fn name() -> String { stringify!($row).to_owned() }
            }
        )+

        #[cfg(test)]
        fn typescript() -> String {
            let mut out = String::from(
                "// Generated from core/src/contract.rs. Do not edit by hand.\n\
                 // cargo test --manifest-path core/Cargo.toml contract::wire_types::write -- --ignored\n"
            );
            $(
                let union = [$(stringify!($tag)),+].join(" | ");
                out.push_str(&format!("\nexport type {} = {union};\n", stringify!($name)));
            )+
            $(
                out.push_str(&format!("\nexport type {} = {{\n", stringify!($row)));
                $(wire_types::field::<$ty>(&mut out, stringify!($key), &[$($alias)?]);)+
                out.push_str("};\n");
            )+
            out
        }
    };
}

wire! {
    enum LaunchState { Ready => "ready", NotSent => "not_sent", Unconfirmed => "unconfirmed" }
    enum Role { User => "user", Assistant => "assistant", Activity => "activity" }
    enum Kind { Cx => "cx", Cc => "cc", Gm => "gm" }
    enum QuotaSource { Codex => "codex", Agy => "agy", Claude => "claude" }
    enum QuotaGroup {
        Codex => "codex", Gemini => "gemini", Shared => "agy_shared",
        Claude => "claude", Opus => "opus", Sonnet => "sonnet", Oauth => "oauth"
    }
    enum QuotaError {
        Missing => "missing", Login => "login", Timeout => "timeout",
        Unavailable => "unavailable", Unsupported => "unsupported"
    }

    // Do not forward extra fields from a provider or a cached snapshot to the WebView.
    struct QuotaRow {
        group: QuotaGroup,
        #[serde(rename = "windowMinutes")]
        window_minutes: u32,
        remaining: f64,
        #[serde(rename = "resetsAt")]
        resets_at: Option<u64>,
    }
    struct QuotaProvider {
        id: QuotaSource,
        #[serde(rename = "updatedAt")]
        updated_at: Option<u64>,
        error: Option<QuotaError>,
        rows: Vec<StrictObject<QuotaRow>>,
    }
    struct QuotaReport {
        #[serde(rename = "checkedAt")]
        checked_at: Option<u64>,
        providers: Vec<StrictObject<QuotaProvider>>,
    }

    // Missing or null provider metadata must not hide an ordinary shell,
    // an unknown agent or a pane awaiting identity.
    struct Pane {
        pane_id: String,
        terminal_id: String,
        tab_id: String,
        workspace_id: Option<String>,
        focused: Option<bool>,
        agent: Option<String>,
        agent_status: Option<String>,
        just_finished: Option<bool>,
        terminal_title_stripped: Option<String>,
        cwd: Option<String>,
        revision: Option<u64>,
        can_close: Option<bool>,
        close_reason: Option<String>,
        shell: Option<bool>,
        shell_ready: Option<bool>,
        binding: Option<String>,
        managed: Option<Kind>,
        #[serde(rename = "processBinding")]
        process_binding: Option<String>,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        #[serde(rename = "updatedAt")]
        updated_at: Option<u64>, // Latest public message in Unix milliseconds, display only.
        #[serde(rename = "sharedName")]
        shared_name: Option<String>,
        #[serde(rename = "nameRevision")]
        name_revision: Option<u32>,
        #[serde(rename = "requestId")]
        request_id: Option<String>,
        #[serde(rename = "launchState")]
        launch_state: Option<LaunchState>,
        #[serde(rename = "identityReason")]
        identity_reason: Option<String>,
    }
    struct PaneResult {
        panes: Vec<Object<Pane>>,
        watching: Option<bool>,
    }
    struct PaneList {
        result: Object<PaneResult>,
    }
    struct Session {
        id: String,
        title: String,
        updated: i64,
        busy: Option<bool>,
        #[serde(rename = "paneId")]
        pane_id: Option<String>,
        #[serde(rename = "terminalId")]
        terminal_id: Option<String>,
        #[serde(rename = "sharedName")]
        shared_name: Option<String>,
        #[serde(rename = "nameRevision")]
        name_revision: Option<u32>,
    }
    struct RenameResult {
        #[serde(rename = "sharedName")]
        shared_name: String,
        #[serde(rename = "nameRevision")]
        name_revision: u32,
        conflict: bool,
    }
    struct Catalog {
        sessions: Vec<Object<Session>>,
        warning: Option<String>,
    }
    struct Model {
        id: String,
        name: String,
        efforts: Vec<String>,
        #[serde(rename = "requiresEffort")]
        requires_effort: Option<bool>,
        fallback: Option<bool>,
    }
    struct Models {
        models: Vec<Object<Model>>,
    }
    struct Receipt {
        #[serde(rename = "paneId")]
        pane_id: String,
        #[serde(rename = "terminalId")]
        terminal_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        state: LaunchState,
        pending: Option<bool>,
    }
    struct Part {
        id: String,
        index: u32,
        count: u32,
    }
    struct Message {
        id: String,
        role: Role,
        text: String,
        part: Option<Object<Part>>,
    }
    struct History {
        messages: Vec<Object<Message>>,
        more: bool,
        newer: Option<bool>,
        limited: Option<bool>,
        snapshot: Option<String>,
        warning: Option<String>,
    }
    struct Prompt {
        id: String,
        text: String,
    }
    struct Outline {
        prompts: Vec<Object<Prompt>>,
        limited: bool,
        warning: Option<String>,
    }
}

fn quota(report: QuotaReport) -> bool {
    use QuotaGroup as G;
    const LAST: u64 = 253_402_300_799;
    let Some(checked) = report.checked_at else {
        return report.providers.is_empty();
    };
    let mut sources = HashSet::new();
    (1..=LAST).contains(&checked)
        && report.providers.len() == 3
        && report.providers.iter().all(|provider| {
            let p = &provider.fields;
            let mut windows = HashSet::new();
            sources.insert(p.id)
                && p.rows.len() <= 16
                && p.updated_at.is_none() == p.rows.is_empty()
                && p.updated_at.is_none_or(|at| (1..=checked).contains(&at))
                && (p.error.is_some() || p.updated_at == Some(checked))
                && p.rows.iter().all(|row| {
                    let r = &row.fields;
                    matches!(
                        (p.id, r.group),
                        (QuotaSource::Codex, G::Codex)
                            | (QuotaSource::Agy, G::Gemini | G::Shared)
                            | (
                                QuotaSource::Claude,
                                G::Claude | G::Opus | G::Sonnet | G::Oauth
                            )
                    ) && windows.insert((r.group, r.window_minutes))
                        && (1..=525_600).contains(&r.window_minutes)
                        && (0.0..=100.0).contains(&r.remaining)
                        && r.resets_at.is_none_or(|at| (1..=LAST).contains(&at))
                })
        })
}

fn name_fields(name: Option<&str>, revision: Option<u32>) -> bool {
    match (name, revision) {
        (None, None) => true,
        (Some(s), Some(v)) => valid_name(s) && (v != 0 || s.is_empty()),
        _ => false,
    }
}

fn pane_update(
    at: u64,
    session: Option<&str>,
    binding: Option<&str>,
    process: Option<&str>,
) -> bool {
    (1..=253_402_300_799_999).contains(&at)
        && session.is_some()
        && matches!((binding, process), (Some(a), Some(b)) if a != b)
}

// Only on a malformed list, retry validation without damaged display
// metadata. Never repair identities or turn a bad list into an empty one.
fn without_bad_metadata(payload: &str, path: &str) -> Option<String> {
    let mut data: serde_json::Value = serde_json::from_str(payload).ok()?;
    let mut changed = false;
    for row in data.pointer_mut(path)?.as_array_mut()? {
        let fields = row.as_object_mut()?;
        if path == "/result/panes"
            && fields.get("updatedAt").is_some_and(|at| {
                let text = |key: &str| fields.get(key).and_then(|value| value.as_str());
                !at.is_null()
                    && !at.as_u64().is_some_and(|n| {
                        pane_update(
                            n,
                            text("sessionId"),
                            text("binding"),
                            text("processBinding"),
                        )
                    })
            })
        {
            fields.remove("updatedAt");
            changed = true;
        }
        if !fields.contains_key("sharedName") && !fields.contains_key("nameRevision") {
            continue;
        }
        let name = fields.get("sharedName").and_then(|v| v.as_str());
        let revision = fields
            .get("nameRevision")
            .and_then(|v| v.as_u64())
            .and_then(|v| v.try_into().ok());
        let valid = name.is_some()
            && name_fields(name, revision)
            && (path == "/sessions"
                || ["binding", "sessionId"]
                    .iter()
                    .all(|key| fields.get(*key).is_some_and(|v| v.is_string())));
        if !valid {
            fields.remove("sharedName");
            fields.remove("nameRevision");
            changed = true;
        }
    }
    changed.then(|| data.to_string())
}

fn panes(list: PaneList) -> bool {
    let mut ids = HashSet::new();
    list.result.fields.panes.iter().all(|row| {
        let p = &row.fields;
        validate_target(&p.pane_id, &p.terminal_id).is_ok()
            && ids.insert(&p.pane_id)
            && !p.tab_id.is_empty()
            && p.binding
                .iter()
                .chain(&p.process_binding)
                .all(|s| lower_hex(s, 64))
            && p.session_id.as_deref().is_none_or(valid_session_id)
            && p.updated_at.is_none_or(|at| {
                pane_update(
                    at,
                    p.session_id.as_deref(),
                    p.binding.as_deref(),
                    p.process_binding.as_deref(),
                )
            })
            && name_fields(p.shared_name.as_deref(), p.name_revision)
            && (p.name_revision.is_none() || (p.session_id.is_some() && p.binding.is_some()))
            && p.request_id.as_deref().is_none_or(|id| lower_hex(id, 32))
    })
}

fn catalog(list: Catalog) -> bool {
    list.sessions.iter().all(|row| {
        let s = &row.fields;
        valid_session_id(&s.id)
            && name_fields(s.shared_name.as_deref(), s.name_revision)
            && match (&s.pane_id, &s.terminal_id) {
                (Some(pane), Some(terminal)) => validate_target(pane, terminal).is_ok(),
                (None, None) => true, // Includes externally reserved sessions.
                _ => false,
            }
    })
}

fn models(list: Models) -> bool {
    list.models.iter().all(|row| {
        let m = &row.fields;
        !m.id.is_empty()
            && !m.name.is_empty()
            && (m.requires_effort != Some(true) || !m.efforts.is_empty())
            && m.efforts.iter().all(|v| !v.is_empty())
    })
}

fn launch(receipt: Receipt) -> bool {
    validate_target(&receipt.pane_id, &receipt.terminal_id).is_ok()
        && lower_hex(&receipt.request_id, 32)
        && receipt
            .pending
            .is_none_or(|p| p != matches!(receipt.state, LaunchState::Ready))
}

fn history(page: History) -> bool {
    page.messages.iter().all(|row| {
        let m = &row.fields;
        lower_hex(&m.id, 64)
            && m.part.as_ref().is_none_or(|fragment| {
                let part = &fragment.fields;
                lower_hex(&part.id, 64)
                    && part.index < part.count
                    && (part.index != 0 || part.id == m.id)
            })
    })
}

fn outline(index: Outline) -> bool {
    index
        .prompts
        .iter()
        .all(|row| lower_hex(&row.fields.id, 64))
}

/// A launch receipt may be lost after the server has already created a pane.
/// Never describe a schema mismatch as proof that an action did not run.
pub(crate) fn validate(operation: &str, payload: String) -> Result<String, String> {
    validate_reply(operation, payload, None)
}

pub(crate) fn validate_reply(
    operation: &str,
    payload: String,
    request: Option<&serde_json::Value>,
) -> Result<String, String> {
    let (valid, error) = match operation {
        "quota" => (
            serde_json::from_str::<StrictObject<QuotaReport>>(&payload)
                .is_ok_and(|r| quota(r.fields)),
            "无法核对账号额度 [quota_schema]",
        ),
        "panes" => (
            matches(&payload, panes),
            "终端列表格式不兼容，请运行连接自检 [panes_schema]",
        ),
        "catalog" => (
            matches(&payload, catalog),
            "历史会话列表格式不兼容，请运行连接自检 [catalog_schema]",
        ),
        "rename" => (
            matches(&payload, |r: RenameResult| {
                name_fields(Some(&r.shared_name), Some(r.name_revision))
                    && request.is_none_or(|req| {
                        if r.conflict {
                            req["revision"] != r.name_revision
                        } else {
                            req["name"] == r.shared_name
                                && r.name_revision
                                    .checked_sub(1)
                                    .is_some_and(|v| req["revision"] == v)
                        }
                    })
            }),
            "无法核对共享名称，请刷新查看保存结果 [rename_schema]",
        ),
        "models" => (
            matches(&payload, models),
            "模型列表格式不兼容，请检查助手版本 [models_schema]",
        ),
        "launch" => (
            matches(&payload, launch),
            "无法核对启动回执，请先刷新列表，避免重复启动 [launch_schema]",
        ),
        "history" => (
            matches(&payload, history),
            "对话记录格式不兼容，可切换到终端查看 [history_schema]",
        ),
        "outline" => (
            matches(&payload, outline),
            "提问目录格式不兼容，请运行连接自检 [outline_schema]",
        ),
        // Current finish returns {} and no other data.
        "finish" => (
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&payload)
                .is_ok_and(|obj| obj.is_empty()),
            "无法核对关闭结果，请刷新终端列表 [finish_schema]",
        ),
        _ => return Err("无法核对未知操作的响应 [unknown_contract]".into()),
    };
    if valid {
        Ok(payload)
    } else {
        let path = match operation {
            "panes" => "/result/panes",
            "catalog" => "/sessions",
            _ => return Err(error.into()),
        };
        if let Some(clean) = without_bad_metadata(&payload, path) {
            return validate(operation, clean);
        }
        Err(error.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn accepted(op: &str, data: Value) {
        let payload = format!(" {}\n", data);
        assert_eq!(validate(op, payload.clone()).unwrap(), payload);
    }

    fn rejected(op: &str, data: Value) {
        let err = validate(op, data.to_string()).unwrap_err();
        assert!(err.ends_with(&format!("[{op}_schema]")));
        assert!(!err.contains("private"));
    }

    #[test]
    fn quota_only_accepts_bounded_windows_from_the_right_account() {
        accepted("quota", json!({"checkedAt":null, "providers":[]}));
        let valid = json!({"checkedAt":200, "providers":[
            {"id":"codex","updatedAt":200,"error":null,"rows":[
                {"group":"codex","remaining":93.25,"windowMinutes":10080,"resetsAt":300}]},
            {"id":"agy","updatedAt":120,"error":"timeout","rows":[
                {"group":"agy_shared","remaining":0,"windowMinutes":300,"resetsAt":null}]},
            {"id":"claude","updatedAt":null,"error":"missing","rows":[]}
        ]});
        accepted("quota", valid.clone());
        for (path, value) in [
            ("/checkedAt", json!(null)),
            ("/providers/1/id", json!("codex")),
            ("/providers/1/updatedAt", json!(210)),
            ("/providers/1/rows/0/group", json!("claude")),
            ("/providers/0/rows/0/remaining", json!(100.01)),
            ("/providers/0/rows/0/windowMinutes", json!(0)),
            ("/providers/2/error", json!("private")),
        ] {
            let mut bad = valid.clone();
            *bad.pointer_mut(path).unwrap() = value;
            rejected("quota", bad);
        }
        for path in ["", "/providers/1", "/providers/1/rows/0"] {
            let mut bad = valid.clone();
            bad.pointer_mut(path).unwrap()["private"] = json!("private");
            rejected("quota", bad);
        }
    }

    // The production helper runs on Linux. Feed its current Python output
    // through the actual Rust decoder so a renamed field fails CI directly.
    #[cfg(target_os = "linux")]
    #[test]
    fn adapters_and_client_agree() {
        let run = std::process::Command::new("python3")
            .args(["-I", "-B", "tests/wire_fixtures.py"])
            .output()
            .unwrap();
        assert!(run.status.success(), "offline fixture generation failed");
        let data = String::from_utf8(run.stdout).unwrap();
        let mut operations = HashSet::new();
        for line in data.lines() {
            let (op, payload) = line.split_once(' ').unwrap();
            operations.insert(op);
            assert_eq!(validate(op, payload.into()).unwrap(), payload);
        }
        assert_eq!(
            operations,
            HashSet::from([
                "history", "outline", "catalog", "models", "panes", "launch", "finish", "rename",
                "quota"
            ])
        );
    }

    #[test]
    fn broken_names_drop_only_the_bad_pair_and_never_repair_identity() {
        let row = json!({"id":"aaaaaaaa-bbbb-cccc-dddd-001122334455", "title":"original",
            "updated":1, "sharedName":"研究", "nameRevision":3});
        let broken = json!({"id":"aaaaaaaa-bbbb-cccc-dddd-001122334456", "title":"other",
            "updated":2, "sharedName":"private\nname", "nameRevision":4});
        let list = json!({"sessions":[row, broken]});
        let clean = validate("catalog", list.to_string()).unwrap();
        assert!(!clean.contains("private"));
        let data: Value = serde_json::from_str(&clean).unwrap();
        assert_eq!(data["sessions"][0], row);
        assert_eq!(data["sessions"][1]["title"], "other");
        assert!(data["sessions"][1].get("nameRevision").is_none());

        let mut pane = json!({"pane_id":"w4:pA","terminal_id":"term_abc","tab_id":"w4:t7",
            "sharedName":"private", "nameRevision":4});
        let panes = |p: &Value| validate("panes", json!({"result":{"panes":[p]}}).to_string());
        assert!(!panes(&pane).unwrap().contains("sharedName"));
        pane["binding"] = json!("a".repeat(64));
        pane["sessionId"] = row["id"].clone();
        assert!(panes(&pane).unwrap().contains("sharedName"));
        for revision in [
            json!(-1),
            json!(4294967296u64),
            json!("1"),
            Value::Null,
            json!(0),
        ] {
            pane["nameRevision"] = revision;
            assert!(!panes(&pane).unwrap().contains("sharedName"));
        }
        pane["binding"] = json!("invalid");
        assert!(panes(&pane).is_err());
    }

    #[test]
    fn rename_receipts_match_the_edit_or_report_a_conflict() {
        let request = json!({"name":"研究", "revision":4});
        let valid = |name: &str, revision: u32, conflict: bool| {
            let data = json!({"sharedName":name,"nameRevision":revision,"conflict":conflict});
            validate_reply("rename", data.to_string(), Some(&request)).is_ok()
        };
        assert!(valid("研究", 5, false));
        assert!(valid("其他", 6, true));
        assert!(valid("", 0, true));
        assert!(!valid("研究", 4, false));
        assert!(!valid("研究", 4, true));
        assert!(!valid("其他", 5, false));
        assert!(!valid("a\nb", 5, true));
        rejected("rename", json!({"sharedName":"private","nameRevision":1}));
    }

    #[test]
    fn optional_metadata_and_warnings_are_typed() {
        for (op, mut data) in [
            ("catalog", json!({"sessions":[]})),
            ("history", json!({"messages":[],"more":false,"newer":null})),
            ("outline", json!({"prompts":[],"limited":false})),
        ] {
            accepted(op, data.clone());
            data["warning"] = Value::Null;
            accepted(op, data.clone());
            data["warning"] = json!("codex_history_schema");
            accepted(op, data.clone());
            data["warning"] = json!({"trace":"private"});
            rejected(op, data);
        }
    }

    #[test]
    fn pane_updates_are_optional_and_do_not_repair_identity() {
        let pane = json!({"pane_id":"w4:pA","terminal_id":"term_abc","tab_id":"w4:t7",
            "agent":"codex","binding":"a".repeat(64),"processBinding":"b".repeat(64),
            "sessionId":"aaaaaaaa-bbbb-cccc-dddd-001122334455","sharedName":"title","nameRevision":1});
        let list = |p: &Value| json!({"result":{"panes":[p]}});
        let mut row = pane.clone();
        for at in [Value::Null, json!(1_800_000_000_123u64)] {
            row["updatedAt"] = at;
            accepted("panes", list(&row));
        }
        for at in [
            json!(-1),
            json!(0),
            json!(1.5),
            json!("private"),
            json!(253_402_300_800_000u64),
        ] {
            row["updatedAt"] = at;
            let clean = validate("panes", list(&row).to_string()).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&clean).unwrap(), list(&pane));
        }
        row["updatedAt"] = json!(1_800_000_000_123u64);
        row["binding"] = row["processBinding"].clone();
        assert!(!validate("panes", list(&row).to_string())
            .unwrap()
            .contains("updatedAt"));
        row["binding"] = json!("invalid");
        rejected("panes", list(&row));
    }

    #[test]
    fn panes_allow_unbound_shells_and_additive_fields() {
        let pane = json!({"pane_id":"w4:pA","terminal_id":"term_abc","tab_id":"w4:t7",
            "agent":null,"cwd":null,"future":{"new":true}});
        accepted("panes", json!({"result":{"panes":[pane]}}));
        accepted("panes", json!({"result":{"panes":[]}}));
        rejected("panes", json!({"result":{"panes":[],"watching":"true"}}));
        rejected(
            "panes",
            json!({"result":{"panes":[{"pane_id":"w4:pA","terminal_id":"term_abc",
                "tab_id":"w4:t7","just_finished":1}]}}),
        );
        rejected("panes", json!({"result":{"panes":[pane,pane]}}));
        rejected(
            "panes",
            json!({"result":{"panes":[["w4:pA","term_abc","w4:t7"]]}}),
        );
        for (key, value) in [
            ("can_close", json!("private")),
            ("binding", json!("bad")),
            ("pane_id", json!("w1:p1 x")),
            ("terminal_id", json!("")),
            ("agent", json!({"name":"x"})),
            ("identityReason", json!(false)),
            ("launchState", json!("unknown")),
            ("managed", json!("unknown")),
        ] {
            let mut bad = pane.clone();
            bad[key] = value;
            rejected("panes", json!({"result":{"panes":[bad]}}));
        }
    }

    #[test]
    fn timeline_and_outline_are_not_interchangeable() {
        let id = "a".repeat(64);
        let outline = json!({"prompts":[{"id":id,"text":"Q"}],"limited":false});
        accepted("outline", outline.clone());
        rejected("history", outline);
        let mut history = json!({"messages":[{"id":id,"text":"A","role":"assistant",
            "part":{"id":id,"index":0,"count":3}}],"more":true});
        accepted("history", history.clone());
        rejected("outline", history.clone());
        history["messages"][0]["part"]["index"] = json!(3);
        rejected("history", history);
        rejected(
            "history",
            json!({"messages":[{"id":id,"text":"x","role":"private"}],"more":false}),
        );
        rejected(
            "history",
            json!({"messages":[{"id":id,"text":{},"role":"user"}],"more":false}),
        );
        rejected(
            "outline",
            json!({"prompts":[{"id":id,"text":false}],"limited":false}),
        );
        rejected("history", json!({"messages":[],"more":"false"}));
    }

    #[test]
    fn catalog_models_and_launch_are_checked_before_use() {
        let mut row = json!({"id":"aaaaaaaa-bbbb-cccc-dddd-001122334455",
            "title":"example","busy":true,"updated":1,"paneId":null,"terminalId":null});
        accepted("catalog", json!({"sessions":[row]}));
        row["paneId"] = json!("w4:pA");
        rejected("catalog", json!({"sessions":[row]}));
        accepted(
            "models",
            json!({"models":[{"id":"test","name":"Demo","efforts":[]}]}),
        );
        rejected(
            "models",
            json!({"models":[{"id":"test","name":"Demo","efforts":[7]}]}),
        );
        rejected(
            "models",
            json!({"models":[{"id":"test","name":"Demo","efforts":[],"requiresEffort":true}]}),
        );
        let mut launch = json!({"paneId":"w4:pA","terminalId":"term_abc","requestId":"b".repeat(32),
            "state":"unconfirmed","pending":true});
        accepted("launch", launch.clone());
        launch["state"] = json!("ready");
        rejected("launch", launch);
        rejected("finish", json!({"error":"private"}));
        assert!(validate("private", "private".into())
            .unwrap_err()
            .ends_with("[unknown_contract]"));
    }
}
