//! Only the structured, user-facing portion of a helper failure crosses IPC.
//! Unstructured stderr can contain paths, environment or transcript content.

use serde::Deserialize;

#[derive(Deserialize)]
struct Fault {
    code: String,
    message: String,
}

pub(crate) fn message(bytes: &[u8]) -> String {
    if let Ok(fault) = serde_json::from_slice::<Fault>(bytes) {
        if (1..=48).contains(&fault.code.len())
            && fault
                .code
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            && (1..=200).contains(&fault.message.chars().count())
            && !fault.message.chars().any(char::is_control)
        {
            return format!("{} [{}]", fault.message, fault.code);
        }
    }
    "服务器未返回有效回执，请先刷新并运行服务器自检 [remote_failed]".into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_bounded_public_message_survives() {
        let reply = br#"{"code":"agent_changed","message":"Refresh","detail":"sensitive"}"#;
        assert_eq!(message(reply), "Refresh [agent_changed]");
        for bad in [
            "Traceback: sensitive",
            r#"{"code":"Bad!","message":"sensitive"}"#,
            r#"{"code":"bad","message":"\nsensitive"}"#,
        ] {
            assert!(message(bad.as_bytes()).ends_with("[remote_failed]"));
        }
    }
}
