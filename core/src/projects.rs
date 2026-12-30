//! Project metadata and track documents shared by one remote Linux account.
//! The remote helper owns all filenames. Only validated JSON crosses IPC.
use crate::commands::{lower_hex, valid_name, valid_session_id, validate_target};
use crate::Sessions;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::Value;
use std::{collections::HashSet, sync::Arc};

const TRACK_LIMIT: usize = 128 * 1024;

fn fields(row: &Value, names: &[&str]) -> bool {
    row.as_object().is_some_and(|obj| {
        obj.len() == names.len() && names.iter().all(|name| obj.contains_key(*name))
    })
}

fn valid_member(member: &str) -> bool {
    if let Some(suffix) = member.strip_prefix("s:") {
        return suffix.split_once(':').is_some_and(|(kind, id)| {
            matches!(kind, "codex" | "claude" | "agy") && valid_session_id(id)
        });
    }
    // Accept precisely JSON.stringify([pane_id, terminal_id]). Alternate
    // whitespace or escapes would allow duplicate membership under new keys.
    member.len() <= 150
        && serde_json::from_str::<[String; 2]>(member).is_ok_and(|[pane, term]| {
            validate_target(&pane, &term).is_ok() && member == format!(r#"["{pane}","{term}"]"#)
        })
}

fn valid_groups(value: &Value) -> bool {
    let Some(groups) = value.as_array() else {
        return false;
    };
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let mut members = HashSet::new();
    groups.len() <= 256
        && groups.iter().all(|row| {
            fields(row, &["id", "name", "members"])
                && row["id"]
                    .as_str()
                    .is_some_and(|id| lower_hex(id, 32) && ids.insert(id))
                && row["name"].as_str().is_some_and(|name| {
                    !name.is_empty()
                        && name != "未分组"
                        && valid_name(name)
                        && name.chars().count() <= 48
                        && names.insert(name.to_lowercase())
                })
                && row["members"].as_array().is_some_and(|keys| {
                    keys.len() + members.len() <= 4096
                        && keys.iter().all(|key| {
                            key.as_str()
                                .is_some_and(|s| valid_member(s) && members.insert(s))
                        })
                })
        })
}

fn layout(row: &Value) -> bool {
    row["revision"]
        .as_u64()
        .is_some_and(|rev| rev <= u32::MAX.into())
        && valid_groups(&row["groups"])
}

fn track(row: &Value) -> bool {
    row["revision"]
        .as_str()
        .is_some_and(|rev| lower_hex(rev, 64))
        && row["text"]
            .as_str()
            .is_some_and(|text| text.len() <= TRACK_LIMIT)
}

fn script(request: &Value) -> Result<Vec<u8>, String> {
    let valid_id = || request["id"].as_str().is_some_and(|id| lower_hex(id, 32));
    let valid = match request["op"].as_str() {
        Some("read") => fields(request, &["op"]),
        Some("save") => fields(request, &["op", "groups", "revision"]) && layout(request),
        Some("track") => fields(request, &["op", "id"]) && valid_id(),
        Some("saveTrack") => {
            fields(request, &["op", "id", "text", "revision"]) && valid_id() && track(request)
        }
        _ => false,
    };
    if !valid {
        return Err("项目名称、成员、修订号或内容无效".into());
    }
    let bundle = concat!(
        include_str!("../remote/herdr_aliases.py"),
        "\n",
        include_str!("../remote/herdr_projects.py"),
        "\n",
    );
    let payload = STANDARD.encode(request.to_string());
    Ok(format!("{bundle}run_projects('{payload}')\n").into_bytes())
}

fn reply(request: &Value, raw: &[u8]) -> Result<String, String> {
    let error = "无法核对服务器项目数据，请重新读取";
    let row: Value = serde_json::from_slice(raw).map_err(|_| error)?;
    let conflict = row["conflict"].as_bool().ok_or(error)?;
    let valid = match request["op"].as_str() {
        Some(op @ ("read" | "save")) => {
            fields(&row, &["groups", "revision", "conflict"])
                && layout(&row)
                && (row["revision"] != 0 || row["groups"].as_array().is_some_and(Vec::is_empty))
                && if op == "read" {
                    !conflict
                } else if conflict {
                    row["revision"] != request["revision"]
                } else {
                    request["revision"]
                        .as_u64()
                        .is_some_and(|rev| row["revision"] == rev + 1)
                        && row["groups"] == request["groups"]
                }
        }
        Some(op @ ("track" | "saveTrack")) => {
            fields(&row, &["text", "revision", "conflict"])
                && track(&row)
                && if op == "track" {
                    !conflict
                } else {
                    conflict || row["text"] == request["text"]
                }
        }
        _ => false,
    };
    if !valid {
        return Err(error.into());
    }
    Ok(row.to_string())
}

impl Sessions {
    pub async fn projects(&self, gen: u64, request: Value) -> Result<String, String> {
        let ssh = self.session(gen)?;
        let raw = crate::ssh::exchange(
            ssh.clone(),
            "exec python3 -I -B -".into(),
            script(&request)?,
            1024 * 1024, // includes JSON escaping for a full 128 KiB document
            15,
        )
        .await
        .map_err(|_| "项目操作未确认，请重新读取并检查文件权限")?;
        if !Arc::ptr_eq(&ssh, &self.session(gen)?) {
            return Err("服务器连接已更换，请重新读取项目".into());
        }
        reply(&request, &raw)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "0123456789abcdef0123456789abcdef";

    fn group() -> Value {
        json!({"id": ID, "name": "研究", "members": [
            "[\"w0:pB\",\"term_1\"]", "s:agy:12345678-1234-1234-1234-123456789abc"
        ]})
    }

    #[test]
    fn validates_closed_requests_and_canonical_membership() {
        let save = |groups: Value| json!({"op":"save","revision":0,"groups":groups});
        assert!(script(&save(json!([group()]))).is_ok());
        assert!(script(&save(json!([group(), group()]))).is_err());
        for member in [
            "[\"w0:pB\", \"term_1\"]",
            "[\"w0:pB\",\"term_a_b\"]",
            "s:cx:12345678-1234-1234-1234-123456789abc",
            "s:claude:12345678-1234-1234-1234-123456789abC",
        ] {
            assert!(!valid_member(member));
        }
        let mut second = group();
        second["id"] = "f".repeat(32).into();
        second["name"] = "另一个".into();
        assert!(script(&save(json!([group(), second]))).is_err());
        second["members"] = json!([]);
        assert!(script(&save(json!([group(), second]))).is_ok());
        for name in [
            "",
            "未分组",
            " 前缀",
            "换\n行",
            "隐藏\u{202e}",
            &"界".repeat(49),
        ] {
            second["name"] = name.into();
            assert!(script(&save(json!([second]))).is_err());
        }
        for req in [
            json!({"op":"read","path":"elsewhere"}),
            json!({"op":"track","id":"../"}),
            json!({"op":"save","groups":[],"revision":4294967296u64}),
            json!({"op":"saveTrack","id":ID,"revision":"a".repeat(64),"text":"界".repeat(43691)}),
        ] {
            assert!(script(&req).is_err());
        }
    }

    #[test]
    fn rejects_invalid_replies_and_mismatched_success() {
        let request = json!({"op":"save","revision":2,"groups":[group()]});
        let check = |response: Value| reply(&request, response.to_string().as_bytes());
        assert!(check(json!({"revision":3,"groups":[group()],"conflict":false})).is_ok());
        assert!(check(json!({"revision":3,"groups":[],"conflict":true})).is_ok());
        for response in [
            json!({"revision":3,"groups":[],"conflict":false}),
            json!({"revision":2,"groups":[group()],"conflict":false}),
            json!({"revision":0,"groups":[group()],"conflict":true}),
            json!({"revision":3,"groups":[],"conflict":true,"extra":"secret"}),
        ] {
            assert!(check(response).is_err());
        }
        let request = json!({"op":"saveTrack","id":ID,"revision":"b".repeat(64),"text":"new"});
        let mut response = json!({"revision":"a".repeat(64),"text":"old","conflict":false});
        assert!(reply(&request, response.to_string().as_bytes()).is_err());
        response["conflict"] = true.into();
        assert!(reply(&request, response.to_string().as_bytes()).is_ok());
        response["revision"] = "bad".into();
        assert!(reply(&request, response.to_string().as_bytes()).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bundled_remote_script_round_trips_as_data() {
        use std::io::Write;
        use std::process::{Command, Stdio};

        let home = std::env::temp_dir().join(format!("herdr-project-test-{}", std::process::id()));
        std::fs::create_dir(&home).unwrap();
        let call = |request: Value| {
            let mut child = Command::new("python3")
                .args(["-I", "-B", "-"])
                .env("HOME", &home)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(&script(&request).unwrap())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success());
            let data = reply(&request, &output.stdout).unwrap();
            serde_json::from_str::<Value>(&data).unwrap()
        };
        assert_eq!(call(json!({"op":"read"}))["revision"], 0);
        let save = json!({"op":"save","revision":0,"groups":[group()]});
        assert_eq!(call(save.clone())["revision"], 1);
        assert_eq!(call(save)["conflict"], true);
        let track = json!({"op":"track","id":ID});
        let first = call(track.clone());
        assert_eq!(first["text"], "# 研究\n");
        let text = "'\\\n🌱\r\n".repeat(1024);
        let saved =
            call(json!({"op":"saveTrack","id":ID,"revision":first["revision"],"text":text}));
        assert_eq!(saved["text"], text);
        assert_eq!(call(track), saved);
        std::fs::remove_dir_all(&home).unwrap();
    }
}
