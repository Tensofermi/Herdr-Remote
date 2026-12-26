//! Only fixed check IDs and short, non-interactive results cross the UI boundary.
use crate::{commands::with_identity, ssh::side_channel, Sessions};
use serde::{Deserialize, Serialize};

const CHECKS: [&str; 11] = [
    "herdr",
    "socket",
    "codex",
    "claude",
    "agy",
    "agy_presence",
    "agy_transcript",
    "shell",
    "gm",
    "cc",
    "cx",
];
const INVALID: &str = "自检报告格式不兼容，请确认客户端版本 [diagnostic_schema]";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Diagnostics {
    version: u8,
    checks: Vec<Check>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Check {
    id: String,
    state: Status,
    code: String,
    message: String,
    #[serde(skip_deserializing)]
    detail: &'static str,
    #[serde(skip_deserializing)]
    remedy: &'static str,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ok,
    Warn,
    Error,
    Unknown,
}

// Do not display even plausible-looking strings from the remote process. Match
// the whole check, including severity, then use only locally authored text.
type Guidance = (Status, &'static str, &'static str, &'static str);

#[rustfmt::skip]
fn guidance(id: &str, code: &str) -> Option<Guidance> {
    use Status::*;
    Some(match (id, code) {
        ("herdr", "known_version") => (Ok, "Herdr 0.9.5",
            "版本与当前适配基准一致。", "若会话列表仍为空，请查看面板接口的结果。"),
        ("herdr", "untested_version") => (Warn, "Herdr 版本与适配基准不同",
            "客户端按 0.9.5 的面板接口测试，其他版本可能也能正常工作。",
            "先核对面板接口和实际会话列表，出现差异时请记录双方版本。"),
        ("herdr", "missing_executable") => (Error, "找不到 Herdr 程序",
            "当前连接配置未指向可用的 Herdr 程序。",
            "确认服务器上已安装 Herdr，并在连接设置中核对可执行程序位置。"),
        ("herdr", "version_unknown") => (Unknown, "未能识别 Herdr 版本",
            "版本查询超时、执行失败或返回了无法识别的版本号。",
            "请在同一 SSH 账号下核对程序版本，再查看面板接口结果。"),
        ("socket", "snapshot_ok") => (Ok, "默认会话可读取",
            "已核对本机服务进程的归属和面板快照的必要字段。",
            "面板数量和实际工作不符时，请确认所用账号与默认会话。"),
        ("socket", "socket_unavailable") => (Error, "找不到默认会话接口",
            "当前账号下未找到默认会话的本地套接字。",
            "确认 SSH 登录账号，并检查该账号是否已启动 Herdr 默认会话。"),
        ("socket", "not_running") => (Error, "默认会话没有监听",
            "本地套接字存在，但连接被拒绝。",
            "先检查 Herdr 是否仍在运行，确认服务状态后再重试。"),
        ("socket", "socket_denied") => (Error, "无权访问默认会话",
            "系统拒绝当前账号连接本地套接字。",
            "请使用启动该会话的 SSH 账号连接，并核对访问权限。"),
        ("socket", "socket_unresponsive") => (Error, "面板接口没有正常响应",
            "读取默认会话时连接中断、超时或出现系统错误。",
            "稍后重试，持续失败时请从 SSH 检查 Herdr 的运行状态。"),
        ("socket", "snapshot_unverified") => (Error, "无法核对会话快照",
            "本地服务身份或返回的面板字段与预期不符。",
            "请核对运行 Herdr 的账号和版本，确认连接到预期的默认会话。"),
        ("shell" | "agy_presence", "snapshot_missing") => (Unknown, "暂时无法检查面板",
            "本次没有取得可信的默认会话快照。",
            "先处理面板接口提示的问题，然后重新自检。"),
        ("shell", "prompt_ok") => (Ok, "识别到空闲 Bash 提示符",
            "至少一个普通面板通过了前台进程和提示符校验。",
            "发送或关闭前仍会重新核对目标面板的状态。"),
        ("shell", "no_shell") => (Unknown, "未找到普通终端",
            "当前快照中没有可供检查的普通终端面板。",
            "有空闲 Bash 面板时再检查，无需退出正在工作的助手。"),
        ("shell", "prompt_unverified") => (Unknown, "未确认空闲 Bash 提示符",
            "抽查的面板可能正在工作、使用其他 Shell，或提示符样式无法识别。",
            "请在侧栏「终端」查看实际画面，等 Bash 空闲后再试。"),
        ("codex", "schema_ok") => (Ok, "会话与历史数据表字段齐全",
            "当前样本包含识别会话和读取历史所需的数据表与字段。",
            "若只有个别对话缺失，可在终端核对工作目录和会话状态。"),
        ("codex", "other_layout") => (Warn, "发现其他版本的 Codex 数据库",
            "预期的数据库缺失，但发现了其他版本的同类文件。",
            "请核对 Codex 版本并检查客户端更新，保留原数据库及文件名。"),
        ("codex", "no_sample") => (Unknown, "未找到 Codex 数据库",
            "在当前账号下未找到会话和历史数据库。",
            "确认账号和 Codex 数据目录，在该账号产生会话记录后重试。"),
        ("codex", "state_missing") => (Unknown, "缺少 Codex 会话数据库",
            "找到了历史数据库，但缺少用于定位当前会话的索引。",
            "核对账号和 Codex 数据目录，等会话完成初始化后再试。"),
        ("codex", "history_missing") => (Unknown, "缺少 Codex 历史数据库",
            "会话索引可读，但当前布局中没有用于读取消息的历史库。",
            "在 Codex 保存一轮对话后重试，仍缺失时请核对版本及数据目录。"),
        ("codex", "schema_changed") => (Warn, "Codex 数据表与当前适配不符",
            "会话索引或历史记录缺少必要的数据表或字段，可能影响身份确认或消息读取。",
            "先从「终端」查看会话，核对 Codex 版本并检查客户端更新。请保留原库。"),
        ("claude", "registration_ok") => (Ok, "会话登记样本字段齐全",
            "样本具备进程、启动时间、会话标识和工作目录字段。",
            "单个会话未识别时，请核对其前台进程和工作目录。"),
        ("claude", "no_sample") => (Unknown, "未找到 Claude 会话登记",
            "当前账号下没有可供抽查的登记文件，Claude 可能尚未运行。",
            "在默认会话中打开 Claude 并等待初始化完成后再试。"),
        ("claude", "registration_invalid") => (Unknown, "暂时无法解码会话登记",
            "登记文件不是完整可读的 JSON，可能仍在写入。",
            "等 Claude 启动完成后重试，持续出现时请检查版本与文件完整性。"),
        ("claude", "registration_changed") => (Warn, "Claude 会话登记格式不匹配",
            "登记文件可解码，但进程、启动时间、工作目录或会话标识字段不符合预期。",
            "核对 Claude Code 和客户端版本，通过「终端」确认实际会话。"),
        ("agy", "schema_ok") => (Ok, "会话数据表字段齐全",
            "抽查的数据表符合预期，存在工作区元数据时也会核对其结构。",
            "若历史列表中找不到某次对话，请核对工作目录及会话状态。"),
        ("agy", "no_sample") => (Unknown, "未找到 AGY 会话数据库",
            "未找到当前活跃会话或可供抽查的本地数据库文件。",
            "核对登录账号和 AGY 数据目录，保存一轮会话后再试。"),
        ("agy", "schema_changed") => (Warn, "AGY 会话数据库格式不匹配",
            "会话标识、工作区或步骤记录缺少恢复对话所需的数据表或字段。",
            "请核对 AGY 版本并检查客户端更新，暂时从「终端」继续工作。"),
        ("agy", "metadata_changed") => (Warn, "AGY 工作区元数据格式不匹配",
            "数据表可读，但无法解码工作区记录或其中两处目录标识不一致，可能影响历史恢复。",
            "确认会话关联的工作区，核对 AGY 与客户端版本。请保留原始记录。"),
        ("agy" | "codex", "schema_empty") => (Unknown, "数据库尚未初始化",
            "找到了数据库文件，但内容为空或尚未建立数据表。",
            "等助手完成初始化并保存一轮会话后再试。"),
        ("agy" | "codex", "database_unavailable") => (Unknown, "数据库暂时无法只读打开",
            "数据库可能正忙，或缺少读取正在写入的数据库所需的配套文件。",
            "待写入完成再试。若持续失败，请检查账号权限和数据库配套文件是否齐全。"),
        ("agy" | "codex", "database_invalid") => (Warn, "无法识别数据库文件格式",
            "文件可访问，但 SQLite 无法读取其结构，尚无法判断具体字段是否兼容。",
            "请保留原文件，先核对数据来源、助手版本与数据库完整性。"),
        ("agy_presence", "lock_verified") => (Ok, "已确认 AGY 活跃会话锁",
            "抽查到的 AGY 前台进程可对应到唯一的会话锁。",
            "切换会话后可重新自检以核对当前状态。"),
        ("agy_presence", "not_running") => (Unknown, "没有检测到运行中的 AGY 面板",
            "默认会话快照未标记任何 AGY 面板，本次没有检查进程锁。",
            "在默认会话中运行 AGY 后重试，或先在「终端」确认实际状态。"),
        ("agy_presence", "no_sample") => (Unknown, "未找到 AGY 会话锁记录",
            "面板中检测到 AGY，但未找到可用的进程锁文件。",
            "请等 AGY 初始化完成，确认当前账号与数据目录后重试。"),
        ("agy_presence", "lock_unverified") => (Unknown, "未确认 AGY 活跃会话锁",
            "存在锁文件，但抽查的前台进程无法对应到唯一的会话。",
            "请在「终端」确认当前会话并稍后重试。保留现有锁文件。"),
        ("agy_transcript", "transcript_ok") => (Ok, "对话样本包含可识别的消息",
            "抽查到至少一条拥有完整消息字段的已完成记录。",
            "最新回复尚未出现时，请等待写入完成再刷新。"),
        ("agy_transcript", "no_sample") => (Unknown, "未找到 AGY 对话文件",
            "当前会话或抽查的记录目录中缺少对话文件。",
            "确认 AGY 已保存对话并使用预期的数据目录，再重新自检。"),
        ("agy_transcript", "no_message") => (Unknown, "样本中暂无已完成消息",
            "对话文件存在，在抽查范围内未识别到已完成的用户消息或助手回复。",
            "待一轮对话完成后再试，可先在「终端」查看实时输出。"),
        ("agy_transcript", "transcript_invalid") => (Unknown, "暂时无法解码对话记录",
            "抽查的消息行未能解码为完整的 JSON，文件可能仍在写入。",
            "稍后重新检查，持续失败时请核对 AGY 版本和文件完整性。"),
        ("agy_transcript", "transcript_changed") => (Warn, "AGY 消息格式与预期不符",
            "样本可解码，但消息结构、完成状态或正文字段与适配格式不符。",
            "请核对 AGY 版本并检查客户端更新，可从「终端」继续查看对话。"),
        ("gm" | "cc" | "cx", "declaration_seen") => (Ok, "发现 Bash 函数声明",
            "仅静态检查了启动文件中的函数名，未执行启动脚本或助手。",
            "若启动失败，请在同一账号的交互式 Bash 中核对函数是否已加载。"),
        ("gm" | "cc" | "cx", "no_sample") => (Unknown, "未找到 Bash 启动文件",
            "当前登录账号下没有用于静态检查的 Bash 启动文件。",
            "核对 SSH 账号，以及交互式 Bash 实际使用的启动配置。"),
        ("gm" | "cc" | "cx", "not_observed") => (Unknown, "未识别到 Bash 函数声明",
            "仅检查了直接声明，其他文件加载的函数或动态定义不会被识别。",
            "请在交互式 Bash 中核对对应函数是否已加载。"),
        ("gm" | "cc" | "cx" | "agy" | "agy_transcript" | "claude", "sample_limit") =>
            (Unknown, "样本超出只读检查范围",
             "单条记录或配置文件过大，已跳过检查以免将截断内容误判为格式变化。",
             "请从「终端」查看实际会话，或使用较小的会话样本重新检查。"),
        (_, "unreadable") => (Unknown, "访问权限或安全校验未通过",
            "当前账号无法安全访问所需文件或程序，尚未判定格式兼容性。",
            "请核对登录账号、文件归属、访问权限和链接类型，无需放宽全局权限。"),
        (_, "unavailable") => (Unknown, "暂时无法完成此项检查",
            "抽查过程意外中断，未取得可验证的结果。",
            "请稍后重新检查，若持续失败请记录此项名称及错误码。"),
        _ => return None,
    })
}

impl Diagnostics {
    fn parse(data: &str) -> Result<Self, String> {
        if data.len() > 16384 {
            return Err(INVALID.into());
        }
        let mut report: Self = serde_json::from_str(data).map_err(|_| INVALID)?;
        if report.version != 1
            || report.checks.len() != CHECKS.len()
            || CHECKS
                .iter()
                .any(|id| !report.checks.iter().any(|c| c.id == *id))
        {
            return Err(INVALID.into());
        }
        for check in &mut report.checks {
            let (state, message, detail, remedy) =
                guidance(&check.id, &check.code).ok_or(INVALID)?;
            if check.state != state
                || check.message.is_empty()
                || check.message.len() > 768
                || check.message.chars().any(char::is_control)
            {
                return Err(INVALID.into());
            }
            check.message = message.into();
            check.detail = detail;
            check.remedy = remedy;
        }
        Ok(report)
    }
}

impl Sessions {
    pub async fn diagnose(&self, gen: u64) -> Result<Diagnostics, String> {
        let data = side_channel(
            self.session(gen)?,
            "exec python3 -I -B -".into(),
            with_identity(include_bytes!("../remote/herdr_diagnose.py")),
        )
        .await?;
        // Never attach a late result to a replacement connection.
        self.session(gen)?;
        Diagnostics::parse(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> serde_json::Value {
        let codes = [
            "known_version",
            "snapshot_ok",
            "schema_ok",
            "registration_ok",
            "schema_ok",
            "lock_verified",
            "transcript_ok",
            "prompt_ok",
            "declaration_seen",
            "declaration_seen",
            "declaration_seen",
        ];
        let checks: Vec<_> = CHECKS
            .iter()
            .zip(codes)
            .map(|(id, code)| {
                json!({"id":id,"state":"ok","code":code,"message":"private server text"})
            })
            .collect();
        json!({"version":1,"checks":checks})
    }

    #[test]
    fn report_requires_one_result_per_component_and_never_echoes_bad_data() {
        let data = sample();
        assert!(Diagnostics::parse(&data.to_string()).is_ok());
        for (key, value) in [
            ("id", "socket"),
            ("state", "complete"),
            ("state", "warn"),
            ("code", "@bad"),
            ("code", "snapshot_ok"),
            ("code", "unknown_private_message"),
            ("message", "private\ntraceback"),
            ("detail", "private"),
            ("remedy", "private"),
            ("secret", "token"),
        ] {
            let mut bad = data.clone();
            bad["checks"][0][key] = json!(value);
            assert_eq!(Diagnostics::parse(&bad.to_string()).err().unwrap(), INVALID);
        }
        assert!(Diagnostics::parse(r#"{"version":1,"checks":[]}"#).is_err());
    }

    #[test]
    fn only_fixed_local_explanations_reach_the_ui() {
        let mut data = sample();
        for (index, state, code) in [
            (1, "error", "not_running"),
            (2, "unknown", "history_missing"),
            (3, "unknown", "unreadable"),
            (4, "warn", "metadata_changed"),
            (5, "unknown", "snapshot_missing"),
            (6, "warn", "transcript_changed"),
            (7, "unknown", "no_shell"),
            (8, "unknown", "no_sample"),
        ] {
            data["checks"][index]["state"] = json!(state);
            data["checks"][index]["code"] = json!(code);
        }
        let report = Diagnostics::parse(&data.to_string()).unwrap();
        let client = serde_json::to_value(report).unwrap();
        assert!(!client.to_string().contains("private"));
        for check in client["checks"].as_array().unwrap() {
            for key in ["message", "detail", "remedy"] {
                assert!(!check[key].as_str().unwrap().is_empty());
            }
        }
        assert!(client["checks"][4]["detail"]
            .as_str()
            .unwrap()
            .contains("工作区"));
    }
}
