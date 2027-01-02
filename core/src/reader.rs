//! Lazily open one read-only interpreter per authenticated SSH connection.
//! Mutations, PTY and diagnostics never share this stream.

use crate::ssh::{ssh_error, Ssh, MAX_OUTPUT};
use russh::{client, Channel, ChannelMsg};
use std::time::Duration;
use tokio::{sync::Mutex, time::timeout};

#[derive(Default)]
pub(crate) struct Reader(Mutex<Option<Stream>>);

struct Stream {
    channel: Option<Channel<client::Msg>>,
    sequence: u64,
}

impl Drop for Stream {
    fn drop(&mut self) {
        // russh Channel does not close the remote process on drop. In
        // particular a cancelled request must never leave a reusable stream.
        if let (Ok(runtime), Some(channel)) =
            (tokio::runtime::Handle::try_current(), self.channel.take())
        {
            runtime.spawn(async move {
                let _ = channel.close().await;
            });
        }
    }
}

fn bootstrap() -> Vec<u8> {
    // All values are fixed source strings from this build. No request or
    // server value is interpolated into the bootstrap or the command.
    let sources = serde_json::json!({
        "identity": crate::commands::IDENTITY,
        "read": crate::commands::ACTION,
        "panes": crate::commands::MANAGEMENT,
        "history": include_str!("../remote/herdr_history.py"),
    });
    let worker = include_str!("../remote/herdr_reader.py");
    format!("sources = {sources}\n{worker}").into_bytes()
}

const BROKEN: &str = "读取通道已中断，请刷新 [reader_closed]";
const INVALID: &str = "读取响应不匹配，已丢弃 [reader_frame]";

impl Stream {
    async fn start(ssh: &Ssh) -> Result<Self, String> {
        let stream = Self {
            channel: Some(ssh.channel_open_session().await.map_err(ssh_error)?),
            sequence: 0,
        };
        let channel = stream.channel.as_ref().ok_or(BROKEN)?;
        let bundle = bootstrap();
        let command = format!(
            "export HERDR_EXE='{}'; exec python3 -I -B -u -c 'import sys;exec(compile(sys.stdin.buffer.read({}),\"reader.py\",\"exec\"))'",
            ssh.herdr, bundle.len()
        );
        channel.exec(true, command).await.map_err(ssh_error)?;
        channel.data_bytes(bundle).await.map_err(ssh_error)?;
        Ok(stream)
    }

    async fn request(
        &mut self,
        op: &str,
        args: &[&str],
        work_dirs: &crate::WorkDirs,
    ) -> Result<(bool, String), String> {
        let channel = self.channel.as_mut().ok_or(BROKEN)?;
        self.sequence += 1;
        let mut request = serde_json::json!({"id":self.sequence, "op":op, "args":args});
        if matches!(op, "panes" | "probe") {
            request["workDirs"] = serde_json::json!(work_dirs);
        }
        channel
            .data_bytes(format!("{request}\n").into_bytes())
            .await
            .map_err(ssh_error)?;
        let mut frame = Vec::new();
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    if frame.len() + data.len() > MAX_OUTPUT {
                        return Err("读取响应过大 [reader_limit]".into());
                    }
                    frame.extend_from_slice(&data);
                    if data.contains(&b'\n') {
                        return decode(self.sequence, frame);
                    }
                }
                ChannelMsg::Eof
                | ChannelMsg::Close
                | ChannelMsg::Failure
                | ChannelMsg::ExitSignal { .. }
                | ChannelMsg::ExitStatus { .. } => break,
                _ => {}
            }
        }
        Err(BROKEN.into())
    }
}

fn decode(id: u64, frame: Vec<u8>) -> Result<(bool, String), String> {
    let line = String::from_utf8(frame).map_err(|_| INVALID)?;
    let line = line
        .strip_suffix('\n')
        .filter(|s| !s.contains('\n'))
        .ok_or(INVALID)?;
    let (header, payload) = line.split_once(' ').ok_or(INVALID)?;
    if header == format!("+{id}") {
        Ok((true, payload.into()))
    } else if header == format!("-{id}") {
        Ok((false, payload.into()))
    } else {
        Err(INVALID.into())
    }
}

impl Reader {
    pub(crate) async fn query(
        &self,
        ssh: &Ssh,
        operation: &str,
        args: &[&str],
    ) -> Result<String, String> {
        let op = match operation {
            "panes" | "probe" | "read" | "question" | "guard" => operation,
            "history" | "outline" => "history",
            _ => return Err(INVALID.into()),
        };
        timeout(Duration::from_secs(40), async {
            let mut slot = self.0.lock().await;
            let mut stream = match slot.take() {
                Some(stream) => stream,
                None => Stream::start(ssh).await?,
            };
            let (ok, payload) = stream.request(op, args, &ssh.work_dirs).await?;
            let result = if ok && matches!(op, "read" | "guard") {
                Ok(serde_json::from_str::<String>(&payload).map_err(|_| INVALID)?)
            } else if ok && op == "question" {
                Ok(payload)
            } else if ok && op == "probe" {
                // No change is the only shortcut. A changed list must pass
                // exactly the same validation as an explicit refresh.
                if payload == "null" {
                    Ok(payload)
                } else {
                    Ok(crate::contract::validate("panes", payload)?)
                }
            } else if ok {
                Ok(crate::contract::validate(operation, payload)?)
            } else {
                Err(crate::fault::message(payload.as_bytes()))
            };
            *slot = Some(stream);
            result
        })
        .await
        .map_err(|_| "读取超时，请刷新 [reader_timeout]")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_single_matching_response_is_consumed() {
        assert_eq!(
            decode(7, b"+7 {}\n".to_vec()).unwrap(),
            (true, "{}".to_owned())
        );
        assert!(!decode(7, b"-7 {}\n".to_vec()).unwrap().0);
        for bad in ["+8 {}\n", "+7 {}\n+7 {}\n", "banner\n", "+7 {}"] {
            assert!(decode(7, bad.as_bytes().to_vec()).is_err());
        }
    }
}
