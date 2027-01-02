//! Validated Herdr operations. Polling uses a connection-scoped reader.

use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::ssh::{side_channel, Ssh};
use crate::Sessions;

const MAX_IMAGE: usize = 4 * 1024 * 1024;

/// Request a fresh agent or resume an existing session. The 32-character
/// lowercase hex request ID correlates a pending launch with its pane.
pub struct LaunchRequest {
    pub request_id: String,
    pub workspace_id: String,
    pub kind: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

/// Rename a verified conversation. An empty name clears it, advancing the
/// revision so a concurrent editor cannot silently revive the old value.
pub struct RenameRequest {
    pub pane_id: String,
    pub terminal_id: String,
    pub binding: String,
    pub kind: String,
    pub session_id: String,
    pub name: String,
    pub revision: u32,
}

/// Omit all four navigation options for the latest messages. At most one of
/// outline, around, before or after can be active.
pub struct HistoryRequest {
    pub pane_id: String,
    pub terminal_id: String,
    pub binding: String,
    pub limit: u32,
    pub outline: Option<bool>,
    pub around: Option<String>,
    pub before: Option<String>,
    pub after: Option<String>,
}

// All remote helpers share this exact identity resolver. Keep namespaces
// independent and treat request bytes solely as base64-encoded JSON data.
pub(crate) const IDENTITY: &str = concat!(
    include_str!("../remote/providers/codex.py"),
    "\n",
    include_str!("../remote/providers/claude.py"),
    "\n",
    include_str!("../remote/providers/agy.py"),
    "\n",
    include_str!("../remote/herdr_identity.py"),
);

pub(crate) const MANAGEMENT: &str = concat!(
    include_str!("../remote/herdr_aliases.py"),
    "\n",
    include_str!("../remote/herdr_manage.py"),
);

pub(crate) fn with_identity(body: &[u8]) -> Vec<u8> {
    let library = STANDARD.encode(IDENTITY);
    let mut script = format!("identity=dict(__name__='herdr_identity')\nexec(compile(__import__('base64').b64decode('{library}'),'herdr_identity.py','exec'),identity)\n").into_bytes();
    script.extend_from_slice(body);
    script
}

fn check_binding(binding: &str) -> Result<(), String> {
    if lower_hex(binding, 64) {
        Ok(())
    } else {
        Err("请重新选择已确认身份的终端".into())
    }
}

pub(crate) fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// Only the authenticated device's fingerprint can identify an owner. No
// command string, remote path or ownership credential comes from the caller.
async fn manage(
    state: &Sessions,
    gen: u64,
    mut request: serde_json::Value,
    needs_catalog: bool,
) -> Result<String, String> {
    let (ssh, device) = state.identity(gen)?;
    request["device"] = device.into();
    request["workDirs"] = serde_json::json!(&ssh.work_dirs);
    let catalog = if needs_catalog {
        STANDARD.encode(include_bytes!("../remote/herdr_catalog.py"))
    } else {
        String::new()
    };
    let models = if matches!(request["op"].as_str(), Some("models" | "launch")) {
        STANDARD.encode(include_bytes!("../remote/herdr_models.py"))
    } else {
        String::new()
    };
    let operation = request["op"].as_str().ok_or("缺少操作类型")?;
    let payload = STANDARD.encode(request.to_string());
    let mut script = with_identity(MANAGEMENT.as_bytes());
    script.extend_from_slice(format!("\nrun('{payload}', '{catalog}', '{models}')\n").as_bytes());
    let response = side_channel(ssh, "exec python3 -I -B -".into(), script).await?;
    state.session(gen)?;
    crate::contract::validate_reply(operation, response, Some(&request))
}

fn check_kind(kind: &str) -> Result<(), String> {
    if !matches!(kind, "gm" | "cc" | "cx") {
        return Err("不支持的会话类型".into());
    }
    Ok(())
}

pub(crate) fn valid_session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

pub(crate) fn valid_name(name: &str) -> bool {
    name.len() <= 64 * 4
        && name.trim() == name
        && name.chars().count() <= 64
        && !name.chars().any(|ch| {
            ch.is_control()
                || matches!(
                    ch,
                    '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                )
        })
}

fn valid_pane(id: &str) -> bool {
    fn part(s: &str, prefix: char) -> bool {
        s.strip_prefix(prefix).is_some_and(|v| {
            !v.is_empty() && v.len() <= 32 && v.bytes().all(|b| b.is_ascii_alphanumeric())
        })
    }
    id.split_once(':')
        .is_some_and(|(w, p)| part(w, 'w') && part(p, 'p'))
}

pub(crate) fn validate_target(pane: &str, terminal: &str) -> Result<(), String> {
    if !valid_pane(pane)
        || !terminal.strip_prefix("term_").is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix.len() <= 64
                && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
        })
    {
        return Err("无效的面板或终端编号，请刷新列表".into());
    }
    Ok(())
}

fn validate_text(text: String, prompt: bool) -> Result<String, String> {
    if text.len() > 128 * 1024 {
        return Err("单次发送不能超过 128 KiB".into());
    }
    let text = text.replace("\r\n", "\n");
    if text.is_empty()
        || text
            .chars()
            .any(|ch| ch.is_control() && ch != '\n' && !(prompt && ch == '\t'))
    {
        return Err("消息为空或含终端控制字符，请检查输入".into());
    }
    Ok(text)
}

fn valid_key(key: &str) -> bool {
    matches!(
        key,
        "enter"
            | "esc"
            | "tab"
            | "up"
            | "down"
            | "left"
            | "right"
            | "ctrl+c"
            | "backspace"
            | "pageup"
            | "pagedown"
    )
}

pub(crate) const ACTION: &str = concat!(
    include_str!("../remote/herdr_action.py"),
    "\n",
    include_str!("../remote/herdr_questions.py"),
);

#[derive(serde::Deserialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AgentTarget {
    pub pane_id: String,
    pub terminal_id: String,
    pub agent: String,
    pub binding: Option<String>,
}

impl AgentTarget {
    fn validate(&self) -> Result<(), String> {
        validate_target(&self.pane_id, &self.terminal_id)?;
        if !matches!(self.agent.as_str(), "codex" | "claude" | "agy") {
            return Err("请选择受支持的助手终端".into());
        }
        if let Some(binding) = &self.binding {
            check_binding(binding)?;
        }
        Ok(())
    }
    fn request(&self, operation: &str) -> serde_json::Value {
        serde_json::json!({"action":operation,"pane":self.pane_id,"terminal":self.terminal_id,
                           "binding":self.binding,"agent":self.agent})
    }
    fn args(&self) -> [&str; 4] {
        [
            &self.pane_id,
            &self.terminal_id,
            &self.agent,
            self.binding.as_deref().unwrap_or_default(),
        ]
    }
    pub(crate) async fn guard(
        &self,
        ssh: &Ssh,
        reader: &crate::reader::Reader,
    ) -> Result<String, String> {
        self.validate()?;
        let identity = reader.query(ssh, "guard", &self.args()).await?;
        check_binding(&identity)?;
        Ok(identity)
    }
}

impl Sessions {
    pub async fn question(&self, gen: u64, target: AgentTarget) -> Result<String, String> {
        target.validate()?;
        let ssh = self.session(gen)?;
        let data = ssh.reader.query(&ssh, "question", &target.args()).await?;
        self.session(gen)?;
        Ok(data)
    }
    pub async fn answer(
        &self,
        gen: u64,
        target: AgentTarget,
        token: String,
        value: serde_json::Value,
    ) -> Result<(), String> {
        target.validate()?;
        check_binding(&token)?;
        let draft = value.get("draft").and_then(|v| v.as_str());
        if !(draft.is_some_and(|s| {
            value.as_object().is_some_and(|obj| obj.len() == 1)
                && !s.trim().is_empty()
                && s.len() <= 2048
                && !s.chars().any(char::is_control)
        }) || value.as_u64().is_some_and(|n| n < 16)
            || matches!(
                value.as_str(),
                Some(
                    "open"
                        | "back"
                        | "up"
                        | "down"
                        | "left"
                        | "right"
                        | "esc"
                        | "enter"
                        | "tab"
                        | "space"
                        | "y"
                        | "n"
                )
            ))
        {
            return Err("无效的提问操作".into());
        }
        let mut request = target.request("answer");
        request["token"] = token.into();
        request["value"] = value;
        action(self.session(gen)?, request).await?;
        self.session(gen)?;
        Ok(())
    }
}

async fn action(ssh: Ssh, request: serde_json::Value) -> Result<String, String> {
    let mut script = with_identity(ACTION.as_bytes());
    let data = STANDARD.encode(request.to_string());
    script.extend_from_slice(format!("\nrun('{data}')\n").as_bytes());
    side_channel(ssh, "exec python3 -I -B -".into(), script).await
}

async fn agent_action(
    ssh: Ssh,
    pane: &str,
    terminal: &str,
    binding: &str,
    operation: &str,
    value: &str,
) -> Result<(), String> {
    validate_target(pane, terminal)?;
    check_binding(binding)?;
    action(
        ssh,
        serde_json::json!({
            "pane": pane, "terminal": terminal, "binding": binding,
            "action": operation, "value": value,
        }),
    )
    .await?;
    Ok(())
}

fn history_options(
    outline: Option<bool>,
    around: Option<&str>,
    before: Option<&str>,
    after: Option<&str>,
) -> Result<String, String> {
    let mut options = if outline == Some(true) {
        " outline".to_owned()
    } else {
        String::new()
    };
    for (mode, token) in [("around", around), ("before", before), ("after", after)] {
        if let Some(id) = token {
            if !options.is_empty() || !lower_hex(id, 64) {
                return Err("历史定位参数无效，请刷新提问目录".into());
            }
            options = format!(" {mode} {id}");
        }
    }
    Ok(options)
}

fn decode_jpeg(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > MAX_IMAGE.div_ceil(3) * 4 {
        return Err("图片不能超过 4 MiB".into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| "图片编码无效")?;
    if bytes.len() > MAX_IMAGE
        || !bytes.starts_with(&[0xff, 0xd8, 0xff])
        || !bytes.ends_with(&[0xff, 0xd9])
    {
        return Err("请上传不超过 4 MiB 的 JPEG 图片".into());
    }
    Ok(bytes)
}

impl Sessions {
    /// Quota queries start independent CLI processes. Never hold the history
    /// reader lock, issue terminal input or interpolate WebView text into code.
    pub async fn quota(&self, gen: u64, mode: String) -> Result<String, String> {
        let call = match mode.as_str() {
            "cache" => "run_quota('cache')",
            "auto" => "run_quota('auto')",
            "refresh" => "run_quota('refresh')",
            _ => return Err("未知的额度操作".into()),
        };
        let ssh = self.session(gen)?;
        let bundle = concat!(
            include_str!("../remote/herdr_aliases.py"),
            "\n",
            include_str!("../remote/herdr_quota_providers.py"),
            "\n",
            include_str!("../remote/herdr_quota.py"),
            "\n",
        );
        let response = crate::ssh::exchange(
            ssh,
            "exec python3 -I -B -".into(),
            [bundle, call].concat().into_bytes(),
            16 * 1024,
            if mode == "cache" { 8 } else { 45 },
        )
        .await
        .map_err(|_| "暂时无法获取账号额度")?;
        self.session(gen)?;
        let result = String::from_utf8(response).map_err(|_| "无法解析账号额度")?;
        crate::contract::validate("quota", result)
    }

    pub async fn panes(&self, gen: u64) -> Result<String, String> {
        self.pane_updates(gen, None).await
    }

    /// An event probe may return JSON null when the list has not changed.
    pub async fn pane_updates(&self, gen: u64, probe: Option<bool>) -> Result<String, String> {
        let (ssh, device) = self.identity(gen)?;
        let op = if probe == Some(true) {
            "probe"
        } else {
            "panes"
        };
        let payload = ssh.reader.query(&ssh, op, &[&device]).await?;
        self.session(gen)?;
        Ok(payload)
    }

    pub async fn catalog(&self, gen: u64, kind: String) -> Result<String, String> {
        check_kind(&kind)?;
        manage(
            self,
            gen,
            serde_json::json!({"op":"catalog","kind":kind}),
            true,
        )
        .await
    }

    pub async fn models(&self, gen: u64, kind: String) -> Result<String, String> {
        check_kind(&kind)?;
        manage(
            self,
            gen,
            serde_json::json!({"op":"models","kind":kind}),
            false,
        )
        .await
    }

    pub async fn launch(&self, gen: u64, request: LaunchRequest) -> Result<String, String> {
        let LaunchRequest {
            request_id,
            workspace_id,
            kind,
            session_id,
            model,
            effort,
        } = request;
        check_kind(&kind)?;
        if !lower_hex(&request_id, 32) {
            return Err("启动请求编号无效".into());
        }
        if model
            .iter()
            .chain(effort.iter())
            .any(|s| s.is_empty() || s.len() > 256 || s.chars().any(char::is_control))
        {
            return Err("模型或强度无效，请重新选择".into());
        }
        if !workspace_id.strip_prefix('w').is_some_and(|s| {
            !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_alphanumeric())
        }) {
            return Err("无效的工作区，请刷新列表".into());
        }
        if session_id
            .as_deref()
            .is_some_and(|id| !valid_session_id(id))
        {
            return Err("无效的会话编号，请刷新列表".into());
        }
        manage(
            self,
            gen,
            serde_json::json!({
                "op":"launch", "requestId":request_id, "kind":kind,
                "workspace":workspace_id, "session":session_id,
                "model":model, "effort":effort
            }),
            session_id.is_some(),
        )
        .await
    }

    pub async fn rename(&self, gen: u64, request: RenameRequest) -> Result<String, String> {
        let RenameRequest {
            pane_id,
            terminal_id,
            binding,
            kind,
            session_id,
            name,
            revision,
        } = request;
        check_kind(&kind)?;
        check_binding(&binding)?;
        validate_target(&pane_id, &terminal_id)?;
        if !valid_session_id(&session_id) {
            return Err("请重新选择已确认身份的会话".into());
        }
        if !valid_name(&name) {
            return Err("共享名称最多 64 个字符，请去除首尾空格、换行和控制字符".into());
        }
        manage(
            self,
            gen,
            serde_json::json!({
                "op":"rename", "pane":pane_id, "terminal":terminal_id, "binding":binding,
                "kind":kind, "session":session_id, "name":name, "revision":revision
            }),
            false,
        )
        .await
    }

    pub async fn finish(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: String,
    ) -> Result<(), String> {
        check_binding(&binding)?;
        validate_target(&pane_id, &terminal_id)?;
        manage(
            self,
            gen,
            serde_json::json!({
                "op":"finish", "binding":binding, "pane":pane_id, "terminal":terminal_id
            }),
            false,
        )
        .await?;
        Ok(())
    }

    pub async fn read(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: Option<String>,
        lines: Option<u32>,
    ) -> Result<String, String> {
        validate_target(&pane_id, &terminal_id)?;
        if let Some(b) = &binding {
            check_binding(b)?;
        }
        let count = lines.unwrap_or(500).clamp(1, 10_000).to_string();
        let args = [
            pane_id.as_str(),
            terminal_id.as_str(),
            binding.as_deref().unwrap_or_default(),
            &count,
        ];
        let ssh = self.session(gen)?;
        let text = ssh.reader.query(&ssh, "read", &args).await?;
        self.session(gen)?;
        Ok(text)
    }

    pub async fn check(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: Option<String>,
        focused: bool,
    ) -> Result<(), String> {
        validate_target(&pane_id, &terminal_id)?;
        if let Some(b) = &binding {
            check_binding(b)?;
        }
        action(
            self.session(gen)?,
            serde_json::json!({
                "action":"check", "pane":pane_id, "terminal":terminal_id,
                "binding":binding, "focused":focused
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn send(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: String,
        text: String,
        enter: bool,
    ) -> Result<(), String> {
        let value = validate_text(text, enter)?;
        let action = if enter { "prompt" } else { "paste" };
        agent_action(
            self.session(gen)?,
            &pane_id,
            &terminal_id,
            &binding,
            action,
            &value,
        )
        .await
    }

    pub async fn key(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: String,
        key: String,
    ) -> Result<(), String> {
        if !valid_key(&key) {
            return Err("不支持的终端按键".into());
        }
        agent_action(
            self.session(gen)?,
            &pane_id,
            &terminal_id,
            &binding,
            "key",
            &key,
        )
        .await
    }

    pub async fn focus(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        binding: String,
    ) -> Result<(), String> {
        agent_action(
            self.session(gen)?,
            &pane_id,
            &terminal_id,
            &binding,
            "focus",
            "",
        )
        .await
    }

    pub async fn history(&self, gen: u64, request: HistoryRequest) -> Result<String, String> {
        let HistoryRequest {
            pane_id,
            terminal_id,
            binding,
            limit,
            outline,
            around,
            before,
            after,
        } = request;
        validate_target(&pane_id, &terminal_id)?;
        check_binding(&binding)?;
        let limit = limit.clamp(1, 500);
        let options = history_options(
            outline,
            around.as_deref(),
            before.as_deref(),
            after.as_deref(),
        )?;
        let operation = if outline.unwrap_or_default() {
            "outline"
        } else {
            "history"
        };
        let count = limit.to_string();
        let mut args = vec![pane_id.as_str(), terminal_id.as_str(), &count, &binding];
        args.extend(options.split_ascii_whitespace());
        let ssh = self.session(gen)?;
        let payload = ssh.reader.query(&ssh, operation, &args).await?;
        self.session(gen)?;
        Ok(payload)
    }

    pub async fn upload(&self, gen: u64, data: String) -> Result<String, String> {
        let ssh = self.session(gen)?;
        let bytes = decode_jpeg(&data)?;
        drop(data);
        // The filename is generated on the host. Check for truncated transfers,
        // and only return the final path after the byte count has been verified.
        let command = format!(
            r#"set -eu
umask 077
dir="$HOME/.claudedeck-images"
test ! -L "$dir"
mkdir -p -- "$dir"
chmod 700 -- "$dir"
f=$(mktemp "$dir/phone-XXXXXXXXXXXX.jpg")
trap 'rm -f -- "$f"' EXIT
cat > "$f"
test "$(wc -c < "$f")" -eq {}
trap - EXIT
printf '%s\n' "$f""#,
            bytes.len()
        );
        let output = side_channel(ssh.clone(), command, bytes).await?;
        let path = output.trim();
        let name = path
            .strip_prefix(ssh.home.as_str())
            .and_then(|s| s.strip_prefix(".claudedeck-images"))
            .and_then(|s| s.strip_prefix("/phone-"))
            .and_then(|s| s.strip_suffix(".jpg"))
            .ok_or("服务器返回了无效的图片路径")?;
        if name.len() != 12 || !name.bytes().all(|c| c.is_ascii_alphanumeric()) {
            return Err("服务器返回了无效的图片路径".into());
        }
        Ok(path.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_options_are_exclusive_and_never_interpolate_unchecked_ids() {
        let id = "a".repeat(64);
        assert_eq!(history_options(None, None, None, None).unwrap(), "");
        assert_eq!(
            history_options(Some(true), None, None, None).unwrap(),
            " outline"
        );
        assert_eq!(
            history_options(Some(false), Some(&id), None, None).unwrap(),
            format!(" around {id}")
        );
        assert!(history_options(Some(true), None, Some(&id), None).is_err());
        assert!(history_options(None, Some(&id), None, Some(&id)).is_err());
        assert!(history_options(None, None, Some(&id[..63]), None).is_err());
        assert!(history_options(None, None, None, Some(&"A".repeat(64))).is_err());
        let bad = format!("{};", &id[..63]);
        assert!(history_options(None, Some(&bad), None, None).is_err());
    }

    #[test]
    fn launch_uses_fixed_wrappers_and_lowercase_uuids() {
        for kind in ["gm", "cc", "cx"] {
            assert!(check_kind(kind).is_ok());
        }
        for kind in ["", "bash", "cc --help", "cx;", "gm\n"] {
            assert!(check_kind(kind).is_err());
        }
        assert!(check_binding(&"a".repeat(64)).is_ok());
        assert!(check_binding(&"a".repeat(63)).is_err());
        assert!(!lower_hex(&"A".repeat(32), 32));
        let id = "01234567-89ab-4cde-8123-000000000000";
        assert!(valid_session_id(id));
        assert!(!valid_session_id(&id.to_uppercase()));
        assert!(!valid_session_id(&id.replace('-', "_")));
        assert!(!valid_session_id(&format!("{id};")));
    }

    #[test]
    fn names_are_single_line_unicode_and_empty_clears() {
        assert!(valid_name(""));
        assert!(valid_name("阅读 · 研究 👩‍💻"));
        assert!(valid_name(&"🧭".repeat(64)));
        assert!(!valid_name(&"🧭".repeat(65)));
        for invalid in [
            " a",
            "a　",
            "a\tb",
            "a\u{061c}",
            "\u{202e}abc",
            "a\u{2069}",
            "a\u{2028}b",
            "a\nb",
        ] {
            assert!(!valid_name(invalid));
        }
    }

    #[test]
    fn strict_pane_tokens() {
        for id in ["w4:pQ", "w4:p3", "w4:pE", "wA2:pz"] {
            assert!(valid_pane(id));
        }
        for id in [
            "", "w:p1", "w1:p", "w1:p:2", "w1:p3\n", "w1:p3 a", "w1:p3;id", "w1:p３",
        ] {
            assert!(!valid_pane(id));
        }
    }

    #[test]
    fn input_is_bound_to_explicit_terminal() {
        assert!(validate_target("w4:pE", "term_L9t2D3w4Mp8iOo").is_ok());
        for id in ["", "term_", "term_1;id", "term_$(id)", "term_A\n", "t3"] {
            assert!(validate_target("w4:pQ", id).is_err());
        }
        assert!(validate_target("w4:pQ;id", "term_0123").is_err());
        assert!(valid_key("ctrl+c"));
        for key in ["", "ctrl+x", "enter enter", "Enter", "tab\n"] {
            assert!(!valid_key(key));
        }
        assert_eq!(validate_text("中\r\n文".into(), true).unwrap(), "中\n文");
        assert_eq!(
            validate_text("all:\n\tmake".into(), true).unwrap(),
            "all:\n\tmake"
        );
        assert!(validate_text("\tmake".into(), false).is_err());
        for s in ["", "x\r", "\x1b[201~", "\x00", "\x7f", "\u{009b}"] {
            assert!(validate_text(s.into(), true).is_err());
        }
        assert!(validate_text("x".repeat(128 * 1024 + 1), true).is_err());
    }

    #[test]
    fn reject_malformed_images_and_excess_bytes() {
        assert!(decode_jpeg("bad!").is_err());
        assert!(decode_jpeg("AAAA").is_err());
        let mut image = vec![0xff; MAX_IMAGE];
        image[1] = 0xd8;
        image[MAX_IMAGE - 1] = 0xd9;
        assert_eq!(
            decode_jpeg(&STANDARD.encode(&image)).unwrap().len(),
            MAX_IMAGE
        );
        image.push(0xd9);
        assert!(decode_jpeg(&STANDARD.encode(image)).is_err());
    }
}
