//! Shared Herdr TUI and an optional dedicated Agent terminal per SSH login.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::{ChannelMsg, Disconnect};
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

use crate::ssh::{authenticate, ssh_error, Ssh};

enum TermInput {
    Data(Vec<u8>, oneshot::Sender<()>),
    Resize(u32, u32),
}

enum Route {
    Login(Ssh),
    Panel(Box<Attachment>),
}

struct Attachment {
    ssh: Ssh,
    reader: crate::reader::Reader,
    target: crate::AgentTarget,
    identity: String,
}

impl Attachment {
    async fn verify(&self) -> Result<(), String> {
        let check = self.target.guard(&self.ssh, &self.reader);
        match timeout(Duration::from_secs(6), check).await {
            Ok(Ok(identity)) if identity == self.identity => Ok(()),
            _ => Err("会话已变化或无法核对，已断开专用终端，请重新打开".into()),
        }
    }
}

const CLOSED: &str = "Herdr 连接已关闭";

/// Events are delivered in order by the terminal task. Implementations should
/// avoid blocking the runtime thread. Return false when the receiver is gone.
pub trait TerminalEvents: Send + Sync + 'static {
    fn data(&self, gen: u64, data: &[u8]) -> bool;
    fn closed(&self, gen: u64, error: String);
}

struct Connection {
    // Dropping this sender cancels an in-progress login or a running PTY.
    _stop: oneshot::Sender<()>,
    input: mpsc::Sender<TermInput>,
    session: Option<(Ssh, String)>,
    parent: Option<u64>,
}

/// Own this handle in an Arc for as long as the terminal should stay connected.
#[derive(Default)]
pub struct Sessions(Mutex<HashMap<u64, Connection>>, AtomicU64);

impl Sessions {
    fn connections(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Connection>> {
        self.0.lock().unwrap_or_else(|poisoned| {
            // A panic may have interrupted a handoff. Drop the senders and
            // retire every affected generation before accepting another login.
            let mut connections = poisoned.into_inner();
            if let Some(generation) = connections.keys().max() {
                self.1.fetch_max(*generation, Ordering::SeqCst);
            }
            connections.clear();
            self.0.clear_poison();
            connections
        })
    }

    pub(crate) fn session(&self, gen: u64) -> Result<Ssh, String> {
        self.identity(gen).map(|(ssh, _)| ssh)
    }

    pub(crate) fn identity(&self, gen: u64) -> Result<(Ssh, String), String> {
        self.connections()
            .get(&gen)
            .and_then(|c| c.session.clone())
            .ok_or_else(|| CLOSED.into())
    }

    fn queue_input(&self, gen: u64, input: TermInput) -> Result<(), String> {
        let connections = self.connections();
        let c = connections
            .get(&gen)
            .filter(|c| c.session.is_some() || c.parent.is_some())
            .ok_or(CLOSED)?;
        c.input.try_send(input).map_err(|e| match e {
            mpsc::error::TrySendError::Closed(_) => CLOSED.into(),
            mpsc::error::TrySendError::Full(_) => "网络拥堵，终端输入队列已满".into(),
        })
    }

    // A slow close from an older task must never remove a new connection.
    fn remove_connection(&self, gen: u64, input: &mpsc::Sender<TermInput>) -> bool {
        let mut connections = self.connections();
        if connections
            .get(&gen)
            .is_some_and(|c| c.input.same_channel(input))
        {
            connections.retain(|id, c| *id != gen && c.parent != Some(gen));
            true
        } else {
            false
        }
    }

    /// Open a pinned SSH connection and attach to the default Herdr session.
    /// Each generation must be newer than all preceding open/close requests.
    pub async fn open(
        self: &Arc<Self>,
        events: impl TerminalEvents,
        private_key: crate::DeviceSecret,
        cols: u32,
        rows: u32,
        gen: u64,
        profile: crate::Profile,
    ) -> Result<(), String> {
        let (tx, rx) = mpsc::channel(256);
        let (stop, mut stopped) = oneshot::channel();
        {
            let mut connections = self.connections();
            // Only one terminal is active. A late open cannot
            // supersede a cancellation or a newer generation.
            if gen == 0 || gen <= self.1.fetch_max(gen, Ordering::SeqCst) {
                return Err(CLOSED.into());
            }
            connections.clear();
            connections.insert(
                gen,
                Connection {
                    _stop: stop,
                    input: tx.clone(),
                    session: None,
                    parent: None,
                },
            );
        }

        let login = async {
            let (ssh, fingerprint) = authenticate(private_key, &profile).await?;
            let mut ch = ssh.channel_open_session().await.map_err(ssh_error)?;
            ch.request_pty(
                true,
                "xterm-256color",
                cols.clamp(10, 1000),
                rows.clamp(4, 1000),
                0,
                0,
                &[],
            )
            .await
            .map_err(ssh_error)?;
            ch.exec(true, format!("exec '{}'", ssh.herdr))
                .await
                .map_err(ssh_error)?;
            let mut accepted = 0;
            while accepted < 2 {
                match ch.wait().await {
                    Some(ChannelMsg::Success) => accepted += 1,
                    Some(ChannelMsg::Failure) => {
                        return Err("服务器拒绝终端或 Herdr 启动请求".into())
                    }
                    None | Some(ChannelMsg::Close | ChannelMsg::Eof) => return Err(CLOSED.into()),
                    Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. })
                        if !events.data(gen, &data) =>
                    {
                        return Err(CLOSED.into())
                    }
                    _ => {}
                }
            }
            Ok::<_, String>((ssh, ch, fingerprint))
        };
        let opened = tokio::select! {
            _ = &mut stopped => return Err(CLOSED.into()),
            r = timeout(Duration::from_secs(30), login) => r.unwrap_or_else(|_| Err("SSH 登录超时".into())),
        };
        let (ssh, channel, fingerprint) = match opened {
            Ok(c) => c,
            Err(e) => {
                self.remove_connection(gen, &tx);
                return Err(e);
            }
        };
        {
            let mut connections = self.connections();
            let slot = connections
                .get_mut(&gen)
                .filter(|c| c.input.same_channel(&tx))
                .ok_or(CLOSED)?;
            slot.session = Some((ssh.clone(), fingerprint));
        }

        self.pump(gen, events, channel, tx, rx, stopped, Route::Login(ssh));
        Ok(())
    }

    /// Keep the shared TUI running. Dedicated PTYs use a distinct event and
    /// input generation, but no second login or takeover of another client.
    pub async fn attach(
        self: &Arc<Self>,
        events: impl TerminalEvents,
        parent: u64,
        gen: u64,
        target: crate::AgentTarget,
        cols: u32,
        rows: u32,
    ) -> Result<(), String> {
        let ssh = self.session(parent)?;
        if gen <= self.1.load(Ordering::SeqCst) {
            return Err(CLOSED.into());
        }
        let mut channel = timeout(Duration::from_secs(8), ssh.channel_open_session())
            .await
            .map_err(|_| "打开会话终端超时")?
            .map_err(ssh_error)?;
        // This reader has its own SSH channel so large history queries can't
        // hold up target verification or make it skip a heartbeat.
        let reader = crate::reader::Reader::default();
        let init = async {
            let before = target.guard(&ssh, &reader).await?;
            channel
                .request_pty(
                    true,
                    "xterm-256color",
                    cols.clamp(10, 1000),
                    rows.clamp(4, 1000),
                    0,
                    0,
                    &[],
                )
                .await
                .map_err(ssh_error)?;
            // guard validated the pane grammar. Never ask Herdr to --takeover.
            channel
                .exec(
                    true,
                    format!("exec '{}' agent attach '{}'", ssh.herdr, target.pane_id),
                )
                .await
                .map_err(ssh_error)?;
            let mut accepted = 0;
            let mut first = Vec::new();
            // Herdr 0.9.5 enters the alternate screen even when a second
            // attachment is rejected. Wait for its first full render.
            const FRAME_END: &[u8] = b"\x1b[?2026l";
            while accepted < 2 || !first.windows(FRAME_END.len()).any(|w| w == FRAME_END) {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => accepted += 1,
                    Some(ChannelMsg::Data { data }) if first.len() + data.len() <= 512 * 1024 => {
                        first.extend_from_slice(&data)
                    }
                    Some(ChannelMsg::WindowAdjusted { .. }) => {}
                    _ => {
                        return Err(
                            "无法直连此面板，请检查 Agent 是否仍在运行或已被其他设备直连"
                                .to_string(),
                        )
                    }
                }
            }
            if target.guard(&ssh, &reader).await? != before {
                return Err("终端已更换，请重新选择".into());
            }
            Ok((first, before))
        };
        let (first, identity) = match timeout(Duration::from_secs(20), init).await {
            Ok(Ok(bytes)) => bytes,
            result => {
                let _ = channel.close().await;
                return Err(result.ok().and_then(Result::err).unwrap_or_else(|| {
                    "未收到会话终端画面，请检查 Herdr 版本（适配 0.9.5）".into()
                }));
            }
        };
        let (tx, rx) = mpsc::channel(256);
        let (stop, stopped) = oneshot::channel();
        let attached = {
            let mut connections = self.connections();
            let available = connections
                .get(&parent)
                .is_some_and(|c| c.parent.is_none() && c.session.is_some());
            if available && gen > self.1.fetch_max(gen, Ordering::SeqCst) {
                connections.retain(|_, c| c.parent != Some(parent));
                connections.insert(
                    gen,
                    Connection {
                        _stop: stop,
                        input: tx.clone(),
                        session: None,
                        parent: Some(parent),
                    },
                );
                true
            } else {
                false
            }
        };
        if !attached || !events.data(gen, &first) {
            self.remove_connection(gen, &tx);
            let _ = channel.close().await;
            return Err(CLOSED.into());
        }
        let panel = Attachment {
            ssh,
            reader,
            target,
            identity,
        };
        self.pump(
            gen,
            events,
            channel,
            tx,
            rx,
            stopped,
            Route::Panel(Box::new(panel)),
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn pump(
        self: &Arc<Self>,
        gen: u64,
        events: impl TerminalEvents,
        channel: russh::Channel<russh::client::Msg>,
        tx: mpsc::Sender<TermInput>,
        mut rx: mpsc::Receiver<TermInput>,
        stopped: oneshot::Receiver<()>,
        route: Route,
    ) {
        let (mut rd, wr) = channel.split();
        let owner = Arc::downgrade(self);
        tokio::spawn(async move {
            // Drive the writer and reader independently to avoid deadlock when
            // pasting into a busy terminal. Dropping either cancels the other.
            let writer = async {
                let period = Duration::from_secs(2);
                let mut heartbeat =
                    tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let input = if let Route::Panel(panel) = &route {
                        tokio::select! {
                            _ = heartbeat.tick() => { panel.verify().await?; continue; }
                            input = rx.recv() => input,
                        }
                    } else {
                        rx.recv().await
                    };
                    match input {
                        None => break,
                        Some(TermInput::Data(bytes, written)) => {
                            if written.is_closed() {
                                continue;
                            }
                            if let Route::Panel(panel) = &route {
                                panel.verify().await?;
                                heartbeat.reset();
                            }
                            if !written.is_closed() {
                                wr.data_bytes(bytes).await.map_err(ssh_error)?;
                                let _ = written.send(());
                            }
                        }
                        Some(TermInput::Resize(w, h)) => {
                            wr.window_change(w, h, 0, 0).await.map_err(ssh_error)?
                        }
                    }
                }
                Ok::<(), String>(())
            };
            let reader = async {
                let mut error = String::from(CLOSED);
                while let Some(msg) = rd.wait().await {
                    match msg {
                        ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                            if !events.data(gen, &data) {
                                break;
                            }
                        }
                        ChannelMsg::ExitStatus { exit_status } => {
                            error = if exit_status == 0 {
                                String::new()
                            } else {
                                format!("Herdr 退出，状态码 {exit_status}")
                            };
                        }
                        ChannelMsg::Failure | ChannelMsg::Close => break,
                        _ => {}
                    }
                }
                error
            };
            let error = tokio::select! {
                _ = stopped => String::new(),
                r = writer => r.err().unwrap_or_default(),
                reason = reader => reason,
            };
            if owner
                .upgrade()
                .is_some_and(|s| s.remove_connection(gen, &tx))
            {
                events.closed(gen, error);
            }
            let _ = timeout(Duration::from_secs(1), wr.close()).await;
            if let Route::Login(ssh) = route {
                let _ = timeout(
                    Duration::from_secs(1),
                    ssh.disconnect(Disconnect::ByApplication, "", ""),
                )
                .await;
            }
        });
    }

    /// Queue UTF-8 input and wait for the SSH writer. A timeout does not prove
    /// that the remote terminal did not receive the input.
    pub async fn write(&self, gen: u64, data: String) -> Result<(), String> {
        if data.len() > 1024 * 1024 {
            return Err("单次输入不能超过 1 MiB".into());
        }
        let (tx, rx) = oneshot::channel();
        self.queue_input(gen, TermInput::Data(data.into_bytes(), tx))?;
        timeout(Duration::from_secs(12), rx)
            .await
            .map_err(|_| "终端写入超时，请先核对是否收到".to_string())?
            .map_err(|_| CLOSED.to_string())
    }

    pub fn resize(&self, gen: u64, cols: u32, rows: u32) -> Result<(), String> {
        self.queue_input(
            gen,
            TermInput::Resize(cols.clamp(10, 1000), rows.clamp(4, 1000)),
        )
    }

    /// Cancel the matching connection or login. This also prevents a delayed
    /// open call with the same generation from creating a new connection.
    pub fn close(&self, gen: u64) {
        let mut connections = self.connections();
        self.1.fetch_max(gen, Ordering::SeqCst);
        connections.retain(|id, c| *id != gen && c.parent != Some(gen));
    }

    pub async fn ping(&self, gen: u64) -> Result<(), String> {
        let ssh = self.session(gen)?;
        timeout(Duration::from_secs(8), ssh.send_ping())
            .await
            .map_err(|_| "连接探测超时")?
            .map_err(ssh_error)?;
        // russh 0.65 also wakes send_ping if the connection task drops its
        // reply sender. Do not treat that case as a successful foreground probe.
        if ssh.is_closed() || !Arc::ptr_eq(&ssh, &self.session(gen)?) {
            return Err(CLOSED.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poisoned_handoff_retires_connections_and_recovers() {
        let sessions = Sessions::default();
        let (stop, mut stopped) = oneshot::channel();
        let (input, _rx) = mpsc::channel(1);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut guard = sessions.connections();
            guard.insert(
                7,
                Connection {
                    _stop: stop,
                    input,
                    session: None,
                    parent: None,
                },
            );
            panic!("simulated handoff failure")
        }))
        .is_err());
        assert!(sessions.connections().is_empty());
        assert!(!sessions.0.is_poisoned());
        assert_eq!(sessions.1.load(Ordering::SeqCst), 7);
        assert!(matches!(
            stopped.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        sessions.close(9);
        assert_eq!(sessions.1.load(Ordering::SeqCst), 9);
    }

    fn test_profile() -> crate::Profile {
        serde_json::from_str(r#"{"host":"server.invalid","port":22,"user":"tester"}"#).unwrap()
    }
    struct NoEvents;

    impl TerminalEvents for NoEvents {
        fn data(&self, _: u64, _: &[u8]) -> bool {
            panic!("unexpected terminal output")
        }
        fn closed(&self, _: u64, _: String) {
            panic!("unexpected close event")
        }
    }

    #[tokio::test]
    async fn closed_and_stale_generations_never_reopen() {
        let sessions = Arc::new(Sessions::default());
        sessions.close(4);
        sessions.close(1);
        for gen in [0, 1, 4] {
            assert_eq!(
                sessions
                    .open(
                        NoEvents,
                        crate::DeviceSecret::default(),
                        80,
                        24,
                        gen,
                        test_profile()
                    )
                    .await
                    .unwrap_err(),
                CLOSED
            );
        }
        assert!(sessions
            .open(
                NoEvents,
                crate::DeviceSecret::default(),
                80,
                24,
                5,
                test_profile()
            )
            .await
            .is_err());
        assert!(sessions.0.lock().unwrap().is_empty());
        assert!(sessions.write(5, "x".into()).await.is_err());
        assert!(sessions.resize(5, 80, 24).is_err());
        assert!(sessions.ping(5).await.is_err());
    }
}
