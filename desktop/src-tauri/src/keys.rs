//! The WebView selects a source. Paths, private keys and OS credentials stay here.
use russh::keys::{Algorithm, PrivateKey};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
#[path = "keys/keychain.rs"]
mod store;
#[cfg(windows)]
#[path = "keys/credentials.rs"]
mod store;

#[cfg(not(any(windows, target_os = "macos")))]
mod store {
    pub(super) fn read() -> Result<Option<super::Secret>, String> {
        Ok(None)
    }
    pub(super) fn add_if_absent(_: &str) -> Result<(), String> {
        Err("本机密钥仅支持 Windows 和 macOS".into())
    }
}

type Secret = Zeroizing<String>;
const IDENTITY: &str = "com.tensofermi.herdrromote.ssh.ed25519";
#[cfg(any(windows, target_os = "macos"))]
const SPEECH: &str = "com.tensofermi.herdrromote.deepseek.tts";
const ACCOUNT: &str = "herdr-romote";
const INVALID: &str = "本机密钥不可用，已保留原凭据";
const UNAVAILABLE: &str = "无法访问系统凭据库，请检查解锁状态和应用授权";
const MISSING: &str = "尚未生成本机密钥";
const MAX_SIZE: u64 = 64 * 1024;

#[cfg(any(windows, target_os = "macos"))]
pub(crate) use store::{clear_speech_key, read_speech_key, write_speech_key};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum KeySource {
    #[serde(rename = "system")]
    Ed25519,
    Rsa,
    Device,
}

#[derive(Default, Serialize)]
pub(crate) struct PublicKeys {
    system: Vec<&'static str>,
    public: Option<String>,
}

fn regular(path: &Path, directory: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}

// Revalidate the exact source on every login. An unavailable or encrypted key
// must never redirect authentication to another file, including on reconnect.
fn system_path(home: &Path, source: KeySource) -> Option<(&'static str, PathBuf)> {
    let name = match source {
        KeySource::Ed25519 => "id_ed25519",
        KeySource::Rsa => "id_rsa",
        KeySource::Device => return None,
    };
    let folder = home.join(".ssh");
    if !regular(&folder, true) {
        return None;
    }
    let path = folder.join(name);
    regular(&path, false).then_some((name, path))
}

// Listing only inspects metadata for the two fixed names.
fn discover(home: &Path) -> Vec<&'static str> {
    [KeySource::Ed25519, KeySource::Rsa]
        .into_iter()
        .filter_map(|source| system_path(home, source).map(|(name, _)| name))
        .collect()
}

fn read_system(home: &Path, source: KeySource) -> Result<Secret, String> {
    let (_, path) = system_path(home, source).ok_or("所选 SSH 密钥不可用，请重新选择")?;
    let file = File::open(path).map_err(|_| "无法读取系统 SSH 密钥，请检查文件权限")?;
    let meta = file.metadata().map_err(|_| "无法检查系统 SSH 密钥")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_SIZE {
        return Err("系统 SSH 密钥文件为空或超过 64 KiB".into());
    }
    let mut private = Secret::default();
    file.take(MAX_SIZE + 1)
        .read_to_string(&mut private)
        .map_err(|_| "无法读取系统 SSH 密钥")?;
    if private.is_empty() || private.len() > MAX_SIZE as usize {
        return Err("系统 SSH 密钥文件大小无效".into());
    }
    Ok(private)
}

fn public(private: &str) -> Result<String, String> {
    let key = PrivateKey::from_openssh(private.as_bytes()).map_err(|_| INVALID)?;
    if key.is_encrypted() || key.algorithm() != Algorithm::Ed25519 {
        return Err(INVALID.into());
    }
    key.public_key().to_openssh().map_err(|_| INVALID.into())
}

pub(crate) fn list() -> Result<PublicKeys, String> {
    let system = dirs::home_dir()
        .map(|dir| discover(&dir))
        .unwrap_or_default();
    describe(system, store::read())
}

fn describe(
    system: Vec<&'static str>,
    device: Result<Option<Secret>, String>,
) -> Result<PublicKeys, String> {
    let public = match device.and_then(|key| key.map(|k| public(&k)).transpose()) {
        Ok(public) => public,
        // A locked keychain must not prevent use of an independent system key.
        // Generation checks the store again and never replaces an unreadable key.
        Err(_) if !system.is_empty() => None,
        Err(error) => return Err(error),
    };
    Ok(PublicKeys { system, public })
}

// Public comments are visible on the host. Never infer a name from the OS
// login, hostname or user profile.
fn device_comment(label: &str, date: time::Date) -> Result<String, String> {
    let label = label.trim();
    if label.chars().count() > 32
        || !label
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.".contains(c))
    {
        return Err("设备名限 32 个字以内，可使用中英文、数字、点、横线或下划线".into());
    }
    let label = if label.is_empty() { "desktop" } else { label };
    Ok(format!("{ACCOUNT}-{}-{label}-{date}", std::env::consts::OS))
}

pub(crate) fn generate(device_name: Option<String>) -> Result<String, String> {
    ensure_device_key(
        device_name.as_deref().unwrap_or_default(),
        store::read,
        store::add_if_absent,
    )
}

// A key written by another instance during generation wins. Return only
// the public half of the key actually persisted by the credential manager.
fn ensure_device_key(
    label: &str,
    read: impl Fn() -> Result<Option<Secret>, String>,
    add: impl FnOnce(&str) -> Result<(), String>,
) -> Result<String, String> {
    if let Some(existing) = read()? {
        return public(&existing);
    }
    let comment = device_comment(label, time::OffsetDateTime::now_utc().date())?;
    let (private, _) = herdr_core::keygen(&comment)?;
    add(&private)?;
    public(&read()?.ok_or(INVALID)?)
}

pub(crate) fn for_connection(source: KeySource) -> Result<Secret, String> {
    match source {
        KeySource::Ed25519 | KeySource::Rsa => {
            read_system(&dirs::home_dir().ok_or("无法确定用户主目录")?, source)
        }
        KeySource::Device => {
            let private = store::read()?.ok_or(MISSING)?;
            public(&private)?;
            Ok(private)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn public_comment_is_dated_and_cannot_inject_another_key() {
        let date = time::Date::from_calendar_date(2026, time::Month::May, 2).unwrap();
        assert!(device_comment("轻薄本", date)
            .unwrap()
            .ends_with("-轻薄本-2026-05-02"));
        for bad in ["desk\nssh-ed25519", "foo bar", "a@b", "a\tB"] {
            assert!(device_comment(bad, date).is_err());
        }
    }

    #[test]
    fn generate_reads_back_the_stored_identity_and_never_replaces_it() {
        let store = RefCell::new(None::<Secret>);
        let read = || Ok(store.borrow().clone());
        let first = ensure_device_key("office", read, |key| {
            store.replace(Some(Secret::new(key.to_owned())));
            Ok(())
        })
        .unwrap();
        assert!(first.starts_with("ssh-ed25519 "));
        assert!(first.contains(" herdr-romote-"));
        let second = ensure_device_key("office", read, |_| panic!("must not overwrite")).unwrap();
        assert_eq!(first, second);
    }

    #[test]
    fn denied_or_corrupt_storage_is_not_treated_as_absence() {
        assert!(
            ensure_device_key("", || Err("locked".into()), |_| panic!("must not write")).is_err()
        );
        assert!(ensure_device_key(
            "",
            || Ok(Some(Secret::new("broken".into()))),
            |_| panic!("must not write"),
        )
        .is_err());
        assert!(ensure_device_key("", || Ok(None), |_| Ok(())).is_err());
    }

    #[test]
    fn locked_store_does_not_block_system_source() {
        let keys = describe(vec!["id_rsa"], Err("locked".into())).unwrap();
        assert_eq!(keys.system, ["id_rsa"]);
        assert!(keys.public.is_none());
        assert!(describe(vec![], Err("locked".into())).is_err());
    }

    #[test]
    fn racing_creator_returns_the_persisted_public_key() {
        let (other, expected) = herdr_core::keygen("another-process").unwrap();
        let store = RefCell::new(None::<Secret>);
        let result = ensure_device_key(
            "",
            || Ok(store.borrow().clone()),
            |_| {
                store.replace(Some(other));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(result, expected);
    }

    #[test]
    fn system_discovery_is_limited_to_two_basenames_in_a_fake_home() {
        let home = std::env::temp_dir().join(format!("herdr-key-test-{}", std::process::id()));
        fs::create_dir(&home).unwrap();
        let ssh = home.join(".ssh");
        fs::create_dir(&ssh).unwrap();
        let unrelated = ssh.join("other");
        let ed = ssh.join("id_ed25519");
        let rsa = ssh.join("id_rsa");
        fs::write(&unrelated, "unrelated").unwrap();
        assert!(discover(&home).is_empty());
        fs::write(&rsa, "fixture").unwrap();
        assert_eq!(discover(&home), ["id_rsa"]);
        assert!(read_system(&home, KeySource::Ed25519).is_err());
        assert_eq!(
            read_system(&home, KeySource::Rsa).unwrap().as_str(),
            "fixture"
        );
        fs::write(&ed, [0xff]).unwrap();
        // Invalid UTF-8 is detected only when explicitly opening the source.
        assert_eq!(discover(&home), ["id_ed25519", "id_rsa"]);
        assert!(read_system(&home, KeySource::Ed25519).is_err());
        assert_eq!(
            read_system(&home, KeySource::Rsa).unwrap().as_str(),
            "fixture"
        );
        fs::write(&ed, vec![b'x'; MAX_SIZE as usize + 1]).unwrap();
        assert!(read_system(&home, KeySource::Ed25519).is_err());
        assert_eq!(fs::read_to_string(&rsa).unwrap(), "fixture");
        fs::remove_file(rsa).unwrap();
        fs::write(&ed, "replacement").unwrap();
        assert!(read_system(&home, KeySource::Rsa).is_err());
        assert!(read_system(&home, KeySource::Device).is_err());
        for file in [ed, unrelated] {
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(ssh).unwrap();
        fs::remove_dir(home).unwrap();
    }
}
