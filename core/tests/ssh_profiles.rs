//! Real SSH on loopback. Only the remote Herdr program is simulated.
//! The stub never executes a command or touches the machine's SSH settings.
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use herdr_core::{keygen, probe, test_connection, Profile, Sessions, TerminalEvents};
use russh::keys::{HashAlg, PrivateKey, PublicKey};
use russh::server::{self, Auth, Msg, Server as _, Session};
use russh::{Channel, ChannelId, Error, Pty};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Default)]
struct State {
    authorized: HashSet<String>,
    auth_requests: usize,
    shells: usize,
    reject_terminal: bool,
    pane_requests: usize,
}

#[derive(Clone)]
struct Stub {
    user: &'static str,
    executable: &'static str,
    state: Arc<Mutex<State>>,
    pty: Option<ChannelId>,
}

impl server::Server for Stub {
    type Handler = Self;
    fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for Stub {
    type Error = Error;

    async fn auth_none(&mut self, _: &str) -> Result<Auth, Error> {
        self.state.lock().unwrap().auth_requests += 1;
        Ok(Auth::reject())
    }

    async fn auth_publickey_offered(
        &mut self,
        _: &str,
        _: server::PublicKeyOffer<'_>,
    ) -> Result<Auth, Error> {
        self.state.lock().unwrap().auth_requests += 1;
        Ok(Auth::Accept)
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth, Error> {
        let fingerprint = key.public_key.fingerprint(HashAlg::Sha256).to_string();
        let mut state = self.state.lock().unwrap();
        state.auth_requests += 1;
        Ok(
            if user == self.user && state.authorized.contains(&fingerprint) {
                Auth::Accept
            } else {
                Auth::reject()
            },
        )
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut Session,
    ) -> Result<(), Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        id: ChannelId,
        _: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Error> {
        self.pty = Some(id);
        session.channel_success(id)
    }

    async fn shell_request(&mut self, id: ChannelId, session: &mut Session) -> Result<(), Error> {
        self.state.lock().unwrap().shells += 1;
        session.channel_failure(id)
    }

    async fn exec_request(
        &mut self,
        id: ChannelId,
        bytes: &[u8],
        session: &mut Session,
    ) -> Result<(), Error> {
        let command = String::from_utf8_lossy(bytes);
        if self.pty == Some(id) {
            if self.state.lock().unwrap().reject_terminal
                || command != format!("exec '{}'", self.executable)
            {
                return session.channel_failure(id);
            }
            session.channel_success(id)?;
            return session.data(id, b"Continue? [y/n]".to_vec());
        }
        // A failing side-channel query must not take down the interactive PTY.
        if command.starts_with(&format!("export HERDR_EXE='{}';", self.executable)) {
            self.state.lock().unwrap().pane_requests += 1;
            return session.channel_failure(id);
        }
        session.channel_success(id)?;
        let requested = command.lines().next().unwrap_or_default();
        if requested == format!("h='{}'", self.executable)
            || (requested == "h=''" && self.executable == "/usr/bin/herdr")
        {
            session.data(
                id,
                format!("/srv/{}\n{}", self.user, self.executable).into_bytes(),
            )?;
            session.exit_status_request(id, 0)?;
        } else {
            session.exit_status_request(id, 127)?;
        }
        session.eof(id)?;
        session.close(id)
    }

    async fn data(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Error> {
        if self.pty == Some(id) {
            session.data(id, data.to_vec())?;
        }
        Ok(())
    }
}

async fn start(user: &'static str, executable: &'static str) -> (Profile, Arc<Mutex<State>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let host = PrivateKey::from_openssh(keygen("host").unwrap().0.as_bytes()).unwrap();
    let profile = Profile {
        host: "127.0.0.1".into(),
        port: listener.local_addr().unwrap().port(),
        user: user.into(),
        herdr_path: String::new(),
        work_dirs: Default::default(),
        next_pin: None,
        pin: host.public_key().fingerprint(HashAlg::Sha256).to_string(),
    };
    let config = Arc::new(server::Config {
        keys: vec![host],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let state = Arc::<Mutex<State>>::default();
    let mut stub = Stub {
        user,
        executable,
        state: state.clone(),
        pty: None,
    };
    tokio::spawn(async move { stub.run_on_socket(config, &listener).await.unwrap() });
    (profile, state)
}

fn device(name: &str) -> (herdr_core::DeviceSecret, String) {
    let (secret, line) = keygen(name).unwrap();
    let public = PublicKey::from_openssh(&line).unwrap();
    assert_eq!(public.algorithm(), russh::keys::Algorithm::Ed25519);
    (secret, public.fingerprint(HashAlg::Sha256).to_string())
}

#[tokio::test]
async fn profiles_pin_before_authentication_and_revoke_one_device_independently() {
    let (a, first) = start("alice", "/usr/bin/herdr").await;
    let (b, second) = start("bob", "/usr/bin/herdr").await;
    assert_ne!(a.port, b.port);
    assert_ne!(a.pin, b.pin);
    let devices = ["android", "windows", "mac"].map(device);
    for (profile, server, foreign_pin) in [(&a, &first, &b.pin), (&b, &second, &a.pin)] {
        let mut untrusted = profile.clone();
        untrusted.pin.clear();
        assert_eq!(probe(&untrusted).await.unwrap(), profile.pin);
        assert!(test_connection(devices[0].0.clone(), &untrusted)
            .await
            .unwrap_err()
            .contains("请先核对"));
        untrusted.pin = foreign_pin.clone();
        assert!(test_connection(devices[0].0.clone(), &untrusted)
            .await
            .unwrap_err()
            .contains("指纹不匹配"));
        untrusted.next_pin = Some("SHA256:bad".into());
        assert!(test_connection(devices[0].0.clone(), &untrusted)
            .await
            .is_err());
        untrusted.pin.clear();
        untrusted.next_pin = Some(profile.pin.clone());
        assert!(test_connection(devices[0].0.clone(), &untrusted)
            .await
            .is_err());
        assert_eq!(server.lock().unwrap().auth_requests, 0);

        for (_, fingerprint) in &devices {
            assert!(server
                .lock()
                .unwrap()
                .authorized
                .insert(fingerprint.clone()));
        }
        for (secret, _) in &devices {
            test_connection(secret.clone(), profile).await.unwrap();
        }
        let mut rotating = profile.clone();
        rotating.next_pin = Some(foreign_pin.clone());
        test_connection(devices[0].0.clone(), &rotating)
            .await
            .unwrap();
        rotating.pin = foreign_pin.clone();
        rotating.next_pin = Some(profile.pin.clone());
        test_connection(devices[0].0.clone(), &rotating)
            .await
            .unwrap();
        rotating.next_pin = None;
        let before = server.lock().unwrap().auth_requests;
        assert!(test_connection(devices[0].0.clone(), &rotating)
            .await
            .is_err());
        assert_eq!(server.lock().unwrap().auth_requests, before);
        assert!(before > 0);
    }
    let wrong_user = Profile {
        user: b.user.clone(),
        ..a.clone()
    };
    assert!(test_connection(devices[0].0.clone(), &wrong_user)
        .await
        .unwrap_err()
        .contains("未接受"));
    assert!(first.lock().unwrap().authorized.remove(&devices[1].1));
    for (index, (secret, _)) in devices.iter().enumerate() {
        let login = test_connection(secret.clone(), &a).await;
        if index == 1 {
            assert!(login.unwrap_err().contains("未接受"));
        } else {
            login.unwrap();
        }
        test_connection(secret.clone(), &b).await.unwrap();
    }
}

struct Events(mpsc::UnboundedSender<(u64, Vec<u8>)>);
impl TerminalEvents for Events {
    fn data(&self, gen: u64, bytes: &[u8]) -> bool {
        self.0.send((gen, bytes.to_vec())).is_ok()
    }
    fn closed(&self, _: u64, _: String) {}
}

#[tokio::test]
async fn custom_herdr_pty_survives_failed_pane_query_and_never_falls_back_to_shell() {
    let path = "/opt/tools/bin/herdr";
    let (mut profile, server) = start("carol", path).await;
    let (secret, fingerprint) = device("client");
    server.lock().unwrap().authorized.insert(fingerprint);
    let error = test_connection(secret.clone(), &profile).await.unwrap_err();
    assert!(error.contains("未找到可执行的 Herdr"), "{error}");
    profile.herdr_path = path.to_owned();
    test_connection(secret.clone(), &profile).await.unwrap();

    let sessions = Arc::new(Sessions::default());
    let (tx, mut rx) = mpsc::unbounded_channel();
    sessions
        .open(
            Events(tx.clone()),
            secret.clone(),
            80,
            24,
            1,
            profile.clone(),
        )
        .await
        .unwrap();
    async fn next(rx: &mut mpsc::UnboundedReceiver<(u64, Vec<u8>)>) -> (u64, Vec<u8>) {
        tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }
    assert_eq!(next(&mut rx).await, (1, b"Continue? [y/n]".to_vec()));
    assert!(sessions.panes(1).await.is_err());
    assert_eq!(server.lock().unwrap().pane_requests, 1);
    sessions.write(1, "y\r".into()).await.unwrap();
    assert_eq!(next(&mut rx).await, (1, b"y\r".to_vec()));
    sessions.close(1);
    server.lock().unwrap().reject_terminal = true;
    let error = sessions
        .open(Events(tx), secret, 80, 24, 2, profile)
        .await
        .unwrap_err();
    assert!(error.contains("拒绝终端"), "{error}");
    assert!(sessions.write(2, "y\r".into()).await.is_err());
    assert_eq!(server.lock().unwrap().shells, 0);
}
