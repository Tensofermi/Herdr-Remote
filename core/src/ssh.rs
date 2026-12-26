//! Host verification, authentication and bounded non-interactive channels.

use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{compression, ChannelMsg, Preferred};
use tokio::time::timeout;

pub(crate) const MAX_OUTPUT: usize = 4 * 1024 * 1024;

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub herdr_path: String,
    #[serde(default)]
    pub pin: String,
    #[serde(default)]
    pub next_pin: Option<String>,
    #[serde(default)]
    pub work_dirs: crate::WorkDirs,
}

// The only path interpolated into an exec request is a verified absolute
// Herdr executable. All other user data stays outside shell commands.
fn valid_herdr(path: &str) -> bool {
    path.starts_with('/')
        && path.ends_with("/herdr")
        && path.len() <= 1024
        && path.split('/').skip(1).all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        })
}

impl Profile {
    fn validate(&self) -> Result<(), String> {
        self.work_dirs.validate()?;
        let domain = self.host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        });
        if self.host.len() > 253 || (!domain && self.host.parse::<std::net::IpAddr>().is_err()) {
            return Err("请填写服务器 IP 或域名".into());
        }
        if self.port == 0 {
            return Err("SSH 端口应在 1 到 65535 之间".into());
        }
        if self.user.is_empty()
            || self.user.len() > 128
            || self
                .user
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || c == '@')
        {
            return Err("请检查 SSH 用户名".into());
        }
        if !self.herdr_path.is_empty() && !valid_herdr(&self.herdr_path) {
            return Err(
                "Herdr 路径应为以 /herdr 结尾的绝对路径，仅支持英文、数字、点、横线和下划线".into(),
            );
        }
        Ok(())
    }
}

pub(crate) struct PinnedHost {
    expected: Option<(String, Option<String>)>,
    observed: Arc<std::sync::OnceLock<String>>,
}

impl client::Handler for PinnedHost {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        let pin = key.fingerprint(HashAlg::Sha256).to_string();
        let initial = self.observed.get_or_init(|| pin.clone());
        Ok(initial == &pin
            && self
                .expected
                .as_ref()
                .is_none_or(|(current, next)| current == &pin || next.as_ref() == Some(&pin)))
    }
}

pub(crate) struct Remote {
    pub(crate) home: String,
    pub(crate) herdr: String,
    pub(crate) work_dirs: crate::WorkDirs,
    pub(crate) reader: crate::reader::Reader,
    handle: Handle<PinnedHost>,
}
impl std::ops::Deref for Remote {
    type Target = Handle<PinnedHost>;
    fn deref(&self) -> &Self::Target {
        &self.handle
    }
}
pub(crate) type Ssh = Arc<Remote>;

pub(crate) fn ssh_error(e: russh::Error) -> String {
    format!("SSH 连接失败：{e}")
}

#[cfg(not(feature = "desktop"))]
fn parse_identity(private_key: &str) -> Result<PrivateKey, String> {
    if private_key.len() > 4096 {
        return Err("手机密钥无效".into());
    }
    let key = PrivateKey::from_openssh(private_key.as_bytes())
        .map_err(|_| "请使用本机生成的 OpenSSH Ed25519 密钥")?;
    if key.algorithm() != Algorithm::Ed25519 || key.is_encrypted() {
        return Err("只接受本机的 Ed25519 设备密钥".into());
    }
    Ok(key)
}

// Only the caller can supply key material. Never probe ~/.ssh or an agent.
#[cfg(feature = "desktop")]
fn parse_identity(private_key: &str) -> Result<PrivateKey, String> {
    const INVALID: &str = "请选择未加密的 OpenSSH Ed25519 或 RSA 私钥";
    if private_key.len() > 64 * 1024 {
        return Err(INVALID.into());
    }
    let key = if private_key.starts_with("-----BEGIN RSA PRIVATE KEY-----") {
        // Older OpenSSH versions wrote RSA identities as PKCS#1 PEM.
        russh::keys::decode_secret_key(private_key, None).map_err(|_| INVALID)?
    } else {
        PrivateKey::from_openssh(private_key.as_bytes()).map_err(|_| INVALID)?
    };
    if key.is_encrypted() {
        return Err(INVALID.into());
    }
    match key.algorithm() {
        Algorithm::Ed25519 => Ok(key),
        Algorithm::Rsa { .. }
            if key
                .public_key()
                .key_data()
                .rsa()
                .is_some_and(|k| k.key_size() >= 2048) =>
        {
            Ok(key)
        }
        Algorithm::Rsa { .. } => Err("RSA 密钥至少需要 2048 位".into()),
        _ => Err(INVALID.into()),
    }
}

#[cfg(feature = "desktop")]
fn rsa_sha2(negotiated: Option<Option<HashAlg>>) -> Result<HashAlg, String> {
    // None means absent/unrecognized server-sig-algs. Some(None) denotes
    // legacy ssh-rsa. Neither may fall through to an SHA-1 signature.
    match negotiated {
        Some(Some(hash @ (HashAlg::Sha256 | HashAlg::Sha512))) => Ok(hash),
        _ => Err("服务器未确认支持 RSA SHA-2 登录".into()),
    }
}

async fn handshake(
    profile: &Profile,
    probing: bool,
) -> Result<(Handle<PinnedHost>, String), String> {
    profile.validate()?;
    fn valid_pin(value: &str) -> bool {
        value.strip_prefix("SHA256:").is_some_and(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
        })
    }
    if !probing
        && (!valid_pin(&profile.pin)
            || profile
                .next_pin
                .as_deref()
                .is_some_and(|next| !valid_pin(next) || next == profile.pin))
    {
        return Err("请先核对服务器主机指纹".into());
    }
    let observed = Arc::new(std::sync::OnceLock::new());
    let verifier = PinnedHost {
        expected: (!probing).then(|| (profile.pin.clone(), profile.next_pin.clone())),
        observed: observed.clone(),
    };
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 3,
        nodelay: true,
        preferred: Preferred {
            host_key_certificates: Cow::Borrowed(&[]),
            compression: Cow::Borrowed(&[compression::ZLIB_LEGACY, compression::NONE]),
            ..Preferred::DEFAULT
        },
        ..Default::default()
    });
    let target = (profile.host.as_str(), profile.port);
    let handle = timeout(
        Duration::from_secs(12),
        client::connect(config, target, verifier),
    )
    .await
    .map_err(|_| "连接超时，请检查地址、端口和网络")?
    .map_err(|e| match e {
        russh::Error::UnknownKey => "主机指纹不匹配，已拒绝连接。请先独立核实新指纹",
        russh::Error::WrongServerSig => "主机签名无效，已拒绝连接",
        russh::Error::NoCommonAlgo { .. } => "SSH 算法协商失败，已拒绝连接",
        _ => "无法建立 SSH 连接，请检查主机地址、端口和网络",
    })?;
    let pin = observed.get().ok_or("服务器未提供主机指纹")?.clone();
    Ok((handle, pin))
}

/// Obtain a fingerprint without offering any credentials or opening a channel.
/// An interactive login always performs a new, pinned handshake.
pub async fn probe(profile: &Profile) -> Result<String, String> {
    let (_, fingerprint) = handshake(profile, true).await?;
    Ok(fingerprint)
}

pub async fn test_connection(
    private_key: crate::DeviceSecret,
    profile: &Profile,
) -> Result<(), String> {
    timeout(Duration::from_secs(25), authenticate(private_key, profile))
        .await
        .map_err(|_| "SSH 测试超时")??;
    Ok(())
}

pub(crate) async fn authenticate(
    private_key: crate::DeviceSecret,
    profile: &Profile,
) -> Result<(Ssh, String), String> {
    let key = parse_identity(&private_key)?;
    drop(private_key);
    let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
    let (mut ssh, _) = handshake(profile, false).await?;
    #[cfg(feature = "desktop")]
    let hash = if matches!(key.algorithm(), Algorithm::Rsa { .. }) {
        Some(rsa_sha2(
            ssh.best_supported_rsa_hash().await.map_err(ssh_error)?,
        )?)
    } else {
        None
    };
    #[cfg(not(feature = "desktop"))]
    let hash = None;
    let result = ssh
        .authenticate_publickey(
            profile.user.as_str(),
            PrivateKeyWithHashAlg::new(Arc::new(key), hash),
        )
        .await
        .map_err(ssh_error)?;
    if !result.success() {
        return Err("服务器未接受本机密钥，请确认已手动登记本机公钥".into());
    }
    let mut remote = Arc::new(Remote {
        handle: ssh,
        reader: Default::default(),
        work_dirs: profile.work_dirs.clone(),
        home: String::new(),
        herdr: String::new(),
    });
    // Herdr may be installed directly in ~/.local/bin, absent from the PATH
    // of a non-interactive SSH channel, or at a user-selected location.
    let discover = format!(
        r#"h='{}'
if [ -z "$h" ]; then
  if [ -x "$HOME/.local/bin/herdr" ]; then h="$HOME/.local/bin/herdr"; else h=$(command -v herdr || true); fi
fi
[ -f "$h" ] && [ -x "$h" ] || exit 127
printf '%s\n%s' "$HOME" "$h""#,
        profile.herdr_path
    );
    let context = side_channel(remote.clone(), discover, vec![])
        .await
        .map_err(|_| "SSH 已认证，未找到可执行的 Herdr。请检查安装位置或指定路径")?;
    let (home, herdr) = context.split_once('\n').ok_or("无法读取服务器环境")?;
    if !valid_herdr(herdr)
        || !home.starts_with('/')
        || home.chars().any(char::is_control)
        || home.split('/').any(|p| matches!(p, "." | ".."))
    {
        return Err("远端主目录或 Herdr 路径无效，请检查服务器设置".into());
    }
    let details = Arc::get_mut(&mut remote).ok_or("无法初始化连接")?;
    details.home = format!("{}/", home.trim_end_matches('/'));
    details.herdr = herdr.to_string();
    Ok((remote, fingerprint))
}

// Only internal modules supply commands. User input and image
// data travel on stdin, never as part of a shell command.
pub(crate) async fn side_channel(
    ssh: Ssh,
    command: String,
    input: Vec<u8>,
) -> Result<String, String> {
    let limit = if input.is_empty() { 15 } else { 45 };
    let out = exchange(ssh, command, input, MAX_OUTPUT, limit).await?;
    String::from_utf8(out).map_err(|_| "服务器响应不是 UTF-8 文本".to_string())
}

pub(crate) async fn exchange(
    ssh: Ssh,
    command: String,
    input: Vec<u8>,
    max_output: usize,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let channel = timeout(Duration::from_secs(10), ssh.channel_open_session())
        .await
        .map_err(|_| "打开 SSH 通道超时")?
        .map_err(ssh_error)?;
    let command = if ssh.herdr.is_empty() {
        command
    } else {
        format!("export HERDR_EXE='{}'; {command}", ssh.herdr)
    };
    let (mut rd, wr) = channel.split();
    let run = async {
        wr.exec(true, command).await.map_err(ssh_error)?;
        let write = async {
            if !input.is_empty() {
                wr.data_bytes(input).await.map_err(ssh_error)?;
            }
            wr.eof().await.map_err(ssh_error)
        };
        let read = async {
            let mut out = Vec::new();
            let mut stderr = Vec::new();
            let mut code = None;
            while let Some(msg) = rd.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        if out.len() + data.len() > max_output {
                            return Err("服务器响应过大".to_string());
                        }
                        out.extend_from_slice(&data);
                    }
                    ChannelMsg::ExtendedData { data, .. } => {
                        let n = data.len().min(2048 - stderr.len());
                        stderr.extend_from_slice(&data[..n]);
                    }
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    ChannelMsg::Failure => return Err("服务器拒绝执行请求".into()),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            if code != Some(0) {
                return Err(crate::fault::message(&stderr));
            }
            Ok(out)
        };
        let (_, text) = tokio::try_join!(write, read)?;
        Ok(text)
    };
    let result = timeout(Duration::from_secs(limit), run).await;
    let _ = timeout(Duration::from_secs(1), wr.close()).await;
    result.map_err(|_| "服务器操作超时")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::client::Handler;

    #[test]
    fn parses_device_identity_and_rejects_non_keys() {
        let (private, public) = crate::keygen("test").unwrap();
        assert_eq!(
            parse_identity(&private).unwrap().algorithm(),
            Algorithm::Ed25519
        );
        assert!(parse_identity(&public).is_err());
        assert!(parse_identity(&"x".repeat(65537)).is_err());
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn reads_an_ephemeral_openssh_rsa_identity() {
        use russh::keys::ssh_key::{
            private::{KeypairData, RsaKeypair},
            LineEnding,
        };
        let pair = RsaKeypair::random(&mut rand::rng(), 2048).unwrap();
        let key = PrivateKey::new(KeypairData::Rsa(pair), "ephemeral-test").unwrap();
        let text = key.to_openssh(LineEnding::LF).unwrap();
        let parsed = parse_identity(&text).unwrap();
        assert_eq!(parsed.public_key(), key.public_key());
        assert!(matches!(parsed.algorithm(), Algorithm::Rsa { .. }));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn rsa_requires_a_confirmed_sha2_signature() {
        assert!(rsa_sha2(None).is_err());
        assert!(rsa_sha2(Some(None)).is_err());
        for hash in [HashAlg::Sha256, HashAlg::Sha512] {
            assert_eq!(rsa_sha2(Some(Some(hash))).unwrap(), hash);
        }
    }

    #[tokio::test]
    async fn rejects_unpinned_ed25519_host_without_connecting() {
        let (_, public) = crate::keygen("untrusted-host").unwrap();
        let host = PublicKeyOrCertificate::PublicKey {
            key: russh::keys::PublicKey::from_openssh(&public).unwrap(),
            hash_alg: None,
        };
        let mut verifier = PinnedHost {
            expected: Some(("SHA256:not-the-key".into(), None)),
            observed: Arc::default(),
        };
        assert!(!verifier.check_server_key(&host).await.unwrap());
        verifier.expected = verifier.observed.get().cloned().map(|value| (value, None));
        assert!(verifier.check_server_key(&host).await.unwrap());
    }
}
