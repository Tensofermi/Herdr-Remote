//! Only signed release metadata selects an installer. The webview supplies
//! neither URLs nor filenames, and never receives an unverified download.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Response, Url};
use ring::{digest, rand::SecureRandom, signature};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};

const RELEASES: &str = "https://github.com/Tensofermi/Herdr-Remote/releases";
const KEY: &str = include_str!("update_key.txt");
const INVALID: &str = "更新清单无效，已停止更新";
const NETWORK: &str = "无法从 GitHub 获取更新，请检查网络后重试";
const STORAGE: &str = "无法写入应用缓存，请检查磁盘空间和权限";
const INTEGRITY: &str = "安装包校验失败，已取消安装";
const MANIFEST_LIMIT: u64 = 32 * 1024;
const PACKAGE_LIMIT: u64 = 128 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    files: BTreeMap<String, String>,
}

fn version_number(text: &str) -> Result<[u32; 3], String> {
    let mut fields = text.split('.');
    let mut result = [0; 3];
    for part in &mut result {
        let field = fields.next().ok_or(INVALID)?;
        *part = field.parse().map_err(|_| INVALID)?;
        if field != part.to_string() {
            return Err(INVALID.into());
        }
    }
    if fields.next().is_some() {
        return Err(INVALID.into());
    }
    Ok(result)
}

fn installer(version: &str, platform: &str) -> Result<String, String> {
    let suffix = match platform {
        "android" => "arm64.apk",
        "windows" => "Windows-x64-setup.exe",
        "macos" => "universal.pkg",
        _ => return Err("当前系统不支持应用内更新".into()),
    };
    Ok(format!("Herdr-Remote-{version}-{suffix}"))
}

fn verify(bytes: &[u8], key: &str, current: &str) -> Result<Release, String> {
    let signed: Envelope = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let payload = STANDARD.decode(signed.payload).map_err(|_| INVALID)?;
    let sig = STANDARD.decode(signed.signature).map_err(|_| INVALID)?;
    let key = STANDARD.decode(key.trim()).map_err(|_| INVALID)?;
    signature::UnparsedPublicKey::new(&signature::ED25519, key)
        .verify(&payload, &sig)
        .map_err(|_| "更新清单签名不匹配，已停止更新")?;
    let release: Release = serde_json::from_slice(&payload).map_err(|_| INVALID)?;
    if version_number(&release.version)? < version_number(current)? {
        return Err("更新清单早于当前版本，已拒绝降级".into());
    }
    for platform in ["android", "windows", "macos"] {
        let filename = installer(&release.version, platform)?;
        let hash = release.files.get(&filename).ok_or(INVALID)?;
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        {
            return Err(INVALID.into());
        }
    }
    Ok(release)
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && match url.host_str() {
            Some("github.com") => url.path().starts_with("/Tensofermi/Herdr-Remote/releases/"),
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com") => true,
            _ => false,
        }
}

fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent("Herdr-Remote")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::custom(|next| {
            if next.previous().len() <= 5 && allowed(next.url()) {
                next.follow()
            } else {
                next.stop()
            }
        }))
        .build()
        .map_err(|_| NETWORK.into())
}

async fn fetch(client: &Client, url: String, seconds: u64, limit: u64) -> Result<Response, String> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(seconds))
        .send()
        .await
        .map_err(|_| NETWORK)?;
    if response.status().as_u16() != 200 {
        return Err("GitHub 暂未提供完整更新，请稍后重试".into());
    }
    if response.content_length().is_some_and(|n| n > limit) {
        return Err("更新文件过大，已停止下载".into());
    }
    Ok(response)
}

async fn latest(client: &Client, current: &str) -> Result<Release, String> {
    let url = format!("{RELEASES}/latest/download/Herdr-Remote-update.json");
    let mut response = fetch(client, url, 25, MANIFEST_LIMIT).await?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if data.len() + chunk.len() > MANIFEST_LIMIT as usize {
            return Err(INVALID.into());
        }
        data.extend_from_slice(&chunk);
    }
    verify(&data, KEY, current)
}

pub(super) async fn check(current: &str) -> Result<String, String> {
    Ok(latest(&client()?, current).await?.version)
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(out, "{b:02x}").unwrap();
    }
    out
}

fn plain_directory(path: &Path) -> Result<(), String> {
    let info = fs::symlink_metadata(path).map_err(|_| STORAGE)?;
    if !info.is_dir() || info.is_symlink() {
        return Err(STORAGE.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return Err(STORAGE.into());
        }
    }
    Ok(())
}

// The file handle drops before this guard on failure or cancellation, including on Windows.
struct Pending(PathBuf);

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(dir) = self.0.parent() {
            let _ = fs::remove_file(&self.0);
            let _ = fs::remove_dir(dir);
        }
    }
}

// Package installers may still be reading the file when handoff returns.
// Reclaim only our own old packages, never recursively delete a cache tree.
fn expire(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let dir = entry.path();
        if name.len() != 32
            || !name.bytes().all(|c| c.is_ascii_hexdigit())
            || plain_directory(&dir).is_err()
        {
            continue;
        }
        let Ok(files) = fs::read_dir(&dir) else {
            continue;
        };
        for file in files.flatten() {
            let Ok(info) = file.metadata() else { continue };
            if info.is_file()
                && file
                    .file_name()
                    .to_string_lossy()
                    .starts_with("Herdr-Remote-")
                && info
                    .modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 86400)
            {
                let _ = fs::remove_file(file.path());
            }
        }
        let _ = fs::remove_dir(dir);
    }
}

fn stage(cache: &Path, filename: &str) -> Result<(Pending, fs::File), String> {
    if !cache.is_absolute()
        || cache
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || Path::new(filename).file_name() != Some(filename.as_ref())
    {
        return Err(STORAGE.into());
    }
    fs::create_dir_all(cache).map_err(|_| STORAGE)?;
    plain_directory(cache)?;
    let root = cache.join("herdr-updates");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(error) = builder.create(&root) {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(STORAGE.into());
        }
    }
    plain_directory(&root)?;
    expire(&root);
    let mut random = [0u8; 16];
    ring::rand::SystemRandom::new()
        .fill(&mut random)
        .map_err(|_| STORAGE)?;
    let dir = root.join(hex(&random));
    builder.create(&dir).map_err(|_| STORAGE)?;
    let path = dir.join(filename);
    match fs::File::create_new(&path) {
        Ok(file) => Ok((Pending(path), file)),
        Err(_) => {
            let _ = fs::remove_dir(dir);
            Err(STORAGE.into())
        }
    }
}

pub(super) async fn download(
    current: &str,
    version: &str,
    cache: &Path,
    platform: &str,
) -> Result<PathBuf, String> {
    if version_number(version)? <= version_number(current)? {
        return Err("只能安装高于当前版本的正式版".into());
    }
    let filename = installer(version, platform)?;
    let client = client()?;
    let release = latest(&client, current).await?;
    if release.version != version {
        return Err("可用版本已变化，请重新检测更新".into());
    }
    let url = format!("{RELEASES}/download/v{version}/{filename}");
    let mut response = fetch(&client, url, 300, PACKAGE_LIMIT).await?;
    let (mut pending, mut file) = stage(cache, &filename)?;
    let mut hash = digest::Context::new(&digest::SHA256);
    let mut size = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        size += chunk.len() as u64;
        if size > PACKAGE_LIMIT {
            return Err(INTEGRITY.into());
        }
        file.write_all(&chunk).map_err(|_| STORAGE)?;
        hash.update(&chunk);
    }
    if size == 0 || hex(hash.finish().as_ref()) != release.files[&filename] {
        return Err(INTEGRITY.into());
    }
    file.sync_all().map_err(|_| STORAGE)?;
    drop(file);
    Ok(std::mem::take(&mut pending.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn stable_versions_and_release_origins_only() {
        assert!(version_number("1.10.0").unwrap() > version_number("1.9.9").unwrap());
        for bad in [
            "", "v1.0.0", "1.2", "1.2.3.4", "+1.2.3", "1.02.3", "1.2.3-rc", "1.2.3/..",
        ] {
            assert!(version_number(bad).is_err());
        }
        assert!(allowed(
            &Url::parse("https://release-assets.githubusercontent.com/download?x=1").unwrap()
        ));
        for bad in [
            "http://github.com/",
            "https://github.com/another/repo/releases/",
            "https://release-assets.githubusercontent.com.invalid/",
            "https://user@objects.githubusercontent.com/",
            "https://objects.githubusercontent.com:444/",
        ] {
            assert!(!allowed(&Url::parse(bad).unwrap()));
        }
    }

    #[test]
    fn verify_exact_bytes_before_trusting_manifest() {
        assert_eq!(STANDARD.decode(KEY.trim()).unwrap().len(), 32);
        let seed = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(seed.as_ref()).unwrap();
        let public = STANDARD.encode(pair.public_key().as_ref());
        let files: BTreeMap<_, _> = ["android", "windows", "macos"]
            .into_iter()
            .map(|p| (installer("1.2.3", p).unwrap(), "ab".repeat(32)))
            .collect();
        let body = serde_json::json!({"version":"1.2.3", "files":files}).to_string();
        let sig = STANDARD.encode(pair.sign(body.as_bytes()).as_ref());
        let envelope = |t: &str| {
            serde_json::json!({"payload": STANDARD.encode(t), "signature":sig}).to_string()
        };
        let valid = envelope(&body);
        assert_eq!(
            verify(valid.as_bytes(), &public, "1.2.3").unwrap().version,
            "1.2.3"
        );
        assert!(verify(valid.as_bytes(), &public, "1.2.4").is_err());
        assert!(verify(envelope(&(body + " ")).as_bytes(), &public, "1.0.0").is_err());
    }
}
