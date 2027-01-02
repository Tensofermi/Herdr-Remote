//! Attachment transfers. Only a constant bootstrap and the embedded
//! script length go into the command. Requests and file bytes travel on stdin.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;

use crate::ssh::exchange;
use crate::Sessions;

const SCRIPT: &[u8] = include_bytes!("../remote/herdr_files.py");
#[cfg(any(feature = "desktop", test))]
const MAX_FILE: usize = 20 * 1024 * 1024;
const MAX_IMAGE: usize = 8 * 1024 * 1024;
const MAX_HTML: usize = 2 * 1024 * 1024;
const BAD_FILE: &str =
    "只能查看当前项目、上传目录或当前 Gemini 临时目录中的图片、HTML、PDF、TXT 和 Markdown 文件";

fn command(length: usize) -> String {
    format!(
        r#"exec python3 -I -B -c 'import sys;exec(compile(sys.stdin.buffer.read({}), "herdr_files.py", "exec"))'"#,
        length
    )
}

fn request(script: &[u8], header: serde_json::Value, size: usize) -> Vec<u8> {
    let line = header.to_string();
    let mut input = Vec::with_capacity(script.len() + line.len() + 1 + size);
    input.extend_from_slice(script);
    input.extend_from_slice(line.as_bytes());
    input.push(b'\n');
    input
}

// Preserve a short extension even when the original stem is entirely non-ASCII.
fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let (stem, suffix) = match base.rsplit_once('.') {
        Some((stem, ext))
            if !stem.is_empty()
                && (1..=16).contains(&ext.len())
                && ext.bytes().all(|c| c.is_ascii_alphanumeric()) =>
        {
            (stem, &base[stem.len()..])
        }
        _ => (base, ""),
    };
    let mut clean = String::new();
    for ch in stem.chars() {
        if clean.len() == 120 - suffix.len() {
            break;
        }
        if ch.is_ascii_alphanumeric() {
            clean.push(ch);
        } else if !clean.is_empty() {
            if matches!(ch, '.' | '-') {
                clean.push(ch);
            } else if !clean.ends_with('_') {
                clean.push('_');
            }
        }
    }
    if clean.is_empty() {
        clean.push_str("file");
    }
    clean.push_str(suffix);
    clean
}

#[cfg(any(feature = "desktop", test))]
fn upload_request(name: &str, data: &str) -> Result<Vec<u8>, String> {
    const TOO_LARGE: &str = "附件不能超过 20 MiB";
    const INVALID: &str = "附件编码无效";
    if data.len() > MAX_FILE.div_ceil(3) * 4 {
        return Err(TOO_LARGE.into());
    }
    let padding = if data.ends_with("==") {
        2
    } else {
        usize::from(data.ends_with('='))
    };
    let size = (data.len() / 4 * 3).checked_sub(padding).ok_or(INVALID)?;
    if size > MAX_FILE {
        return Err(TOO_LARGE.into());
    }
    let mut input = request(
        SCRIPT,
        json!({"op":"upload", "name":name, "size":size}),
        size,
    );
    let start = input.len();
    STANDARD.decode_vec(data, &mut input).map_err(|_| INVALID)?;
    if input.len() - start != size {
        return Err(INVALID.into());
    }
    Ok(input)
}

#[cfg(any(feature = "desktop", test))]
fn upload_path(home: &str, name: &str, response: Vec<u8>) -> Result<String, String> {
    const INVALID: &str = "服务器返回了无效的附件路径";
    let path = String::from_utf8(response).map_err(|_| INVALID)?;
    let (nonce, saved) = path
        .strip_prefix(home)
        .and_then(|p| p.strip_prefix(".herdr-uploads/"))
        .and_then(|file| file.split_once('-'))
        .ok_or(INVALID)?;
    if nonce.len() != 12 || !nonce.bytes().all(|b| b.is_ascii_alphanumeric()) || saved != name {
        return Err(INVALID.into());
    }
    Ok(path)
}

fn preview_path(home: &str, path: &str) -> Result<(String, &'static str), String> {
    if path.len() > 4096 || path.contains('\\') || path.chars().any(char::is_control) {
        return Err(BAD_FILE.into());
    }
    let relative = path
        .strip_prefix(home)
        .or_else(|| path.strip_prefix("~/"))
        .ok_or(BAD_FILE)?;
    let (root, tail) = relative.split_once('/').ok_or(BAD_FILE)?;
    if root.is_empty()
        || tail
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.'))
    {
        return Err(BAD_FILE.into());
    }
    if root == ".gemini" {
        let parts: Vec<_> = tail.split('/').collect();
        if !matches!(parts.as_slice(), ["antigravity-cli", "brain", id, "scratch", _]
            if id.len()==36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
        {
            return Err(BAD_FILE.into());
        }
    } else if root.starts_with('.') {
        let (base, token) = tail.split_once('-').ok_or(BAD_FILE)?;
        let valid_token = |s: &str| s.len() == 12 && s.bytes().all(|b| b.is_ascii_alphanumeric());
        let valid = match root {
            ".herdr-uploads" => valid_token(base) && !token.is_empty() && safe_name(token) == token,
            ".claudedeck-images" => {
                base == "phone" && token.strip_suffix(".jpg").is_some_and(valid_token)
            }
            _ => false,
        };
        if !valid {
            return Err(BAD_FILE.into());
        }
    }
    Ok((format!("{home}{relative}"), preview_mime(tail)?))
}

fn preview_mime(name: &str) -> Result<&'static str, String> {
    let mime = match name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpeg" | "jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("md" | "markdown") => "text/markdown",
        Some("html" | "htm") => "text/html",
        _ => return Err(BAD_FILE.into()),
    };
    Ok(mime)
}

fn check_type(mime: &str, bytes: &[u8]) -> Result<(), String> {
    let valid = match mime {
        "application/pdf" => {
            bytes.starts_with(b"%PDF-")
                && bytes[bytes.len().saturating_sub(1024)..]
                    .windows(5)
                    .any(|s| s == b"%%EOF")
        }
        "text/plain" | "text/markdown" => {
            !bytes.is_empty()
                && bytes.len() <= MAX_HTML
                && !bytes.contains(&0)
                && std::str::from_utf8(bytes).is_ok()
        }
        "text/html" => {
            bytes.len() <= MAX_HTML
                && !bytes.contains(&0)
                && bytes.contains(&b'<')
                && std::str::from_utf8(bytes).is_ok()
        }
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9"),
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"),
        "image/gif" => bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid || bytes.len() > MAX_IMAGE {
        return Err(BAD_FILE.into());
    }
    Ok(())
}

fn data_url(mime: &str, bytes: &[u8]) -> Result<String, String> {
    check_type(mime, bytes)?;
    let mut url = format!("data:{mime};base64,");
    STANDARD.encode_string(bytes, &mut url);
    Ok(url)
}

/// Export exactly the bytes shown, even if the remote file has changed. Only
/// the native host supplies the directory. Never follow or replace a collision.
#[cfg(feature = "desktop")]
pub fn save_preview(downloads: &std::path::Path, name: &str, url: &str) -> Result<String, String> {
    use std::{
        fs::OpenOptions,
        io::{ErrorKind, Write},
    };
    let mime = preview_mime(name)?;
    let base = name.rsplit(['/', '\\']).next().ok_or(BAD_FILE)?;
    let (stem, ext) = base.rsplit_once('.').ok_or(BAD_FILE)?;
    let stem: String = stem
        .chars()
        .filter(|c| c.is_alphanumeric() || "_- ".contains(*c))
        .take(50)
        .collect();
    let stem = if stem.trim().is_empty() {
        "file"
    } else {
        stem.trim()
    };
    let encoded = url
        .strip_prefix(&format!("data:{mime};base64,"))
        .ok_or(BAD_FILE)?;
    if encoded.len() > MAX_IMAGE.div_ceil(3) * 4 {
        return Err(BAD_FILE.into());
    }
    let data = STANDARD.decode(encoded).map_err(|_| BAD_FILE)?;
    check_type(mime, &data)?;
    for n in 0..100 {
        let filename = if n == 0 {
            format!("Herdr-{stem}.{ext}")
        } else {
            format!("Herdr-{stem} ({n}).{ext}")
        };
        let path = downloads.join(&filename);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(mut file) => {
                // Mark the original document as downloaded before writing its body.
                // Removable drives may not support Windows alternate streams.
                #[cfg(windows)]
                if !mime.starts_with("image/") {
                    let mut zone = path.as_os_str().to_owned();
                    zone.push(":Zone.Identifier");
                    let _ = std::fs::write(zone, b"[ZoneTransfer]\r\nZoneId=3\r\n");
                }
                if file.write_all(&data).and_then(|_| file.sync_all()).is_ok() {
                    return Ok(filename);
                }
                drop(file);
                let _ = std::fs::remove_file(path);
                break;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => break,
        }
    }
    Err("无法保存，请检查下载目录的权限和剩余空间".into())
}

impl Sessions {
    /// Upload a user-selected file as private, non-executable data. The caller
    /// supplies raw base64 and receives the verified absolute remote path.
    #[cfg(feature = "desktop")]
    pub async fn upload_file(
        &self,
        gen: u64,
        name: String,
        data: String,
    ) -> Result<String, String> {
        let ssh = self.session(gen)?;
        let name = safe_name(&name);
        let input = upload_request(&name, &data)?;
        drop(data);
        let result = exchange(ssh.clone(), command(SCRIPT.len()), input, 4096, 180).await?;
        upload_path(&ssh.home, &name, result)
    }

    /// Explicit user action only. The server checks ownership and active
    /// project directory for the requested pane before reading file bytes.
    pub async fn preview_file(
        &self,
        gen: u64,
        pane_id: String,
        terminal_id: String,
        path: String,
    ) -> Result<String, String> {
        let ssh = self.session(gen)?;
        let (path, mime) = preview_path(&ssh.home, &path)?;
        let script = if path.starts_with(&format!("{}.gemini/", ssh.home)) {
            crate::commands::with_identity(SCRIPT)
        } else {
            SCRIPT.to_vec()
        };
        let input = request(
            &script,
            json!({"op":"preview","pane":pane_id,"terminal":terminal_id,"path":path}),
            0,
        );
        let limit = if mime.starts_with("text/") {
            MAX_HTML
        } else {
            MAX_IMAGE
        };
        let bytes = exchange(ssh, command(script.len()), input, limit, 90).await?;
        self.session(gen)?;
        data_url(mime, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const HOME: &str = "/srv/demo/";
    const UPLOAD_PREFIX: &str = "/srv/demo/.herdr-uploads/";

    #[test]
    fn file_names_and_responses_follow_the_same_contract() {
        for (name, expected) in [
            (r"C:\tmp\报告 1.JPEG", "1.JPEG"),
            ("中文.pdf", "file.pdf"),
            ("a b&c.txt", "a_b_c.txt"),
            ("../../-foo.txt", "foo.txt"),
            ("", "file"),
        ] {
            let clean = safe_name(name);
            assert_eq!(clean, expected);
            let path = format!("{UPLOAD_PREFIX}AbC123456789-{clean}");
            assert_eq!(
                upload_path(HOME, &clean, path.clone().into_bytes()).unwrap(),
                path
            );
        }
        let long = safe_name(&format!("{}.png", "x".repeat(150)));
        assert_eq!(long.len(), 120);
        assert!(long.ends_with(".png"));
        for invalid in [
            "/tmp/ABCDEFGHIJKL-a.png",
            "/srv/demo/.herdr-uploads/short-a.png",
            "/srv/demo/.herdr-uploads/ABCDEFGHIJKL-other.png",
            "/srv/demo/.herdr-uploads/ABCDEFGHIJKL-a.png\n",
        ] {
            assert!(upload_path(HOME, "a.png", invalid.as_bytes().to_vec()).is_err());
        }
    }

    #[test]
    fn payload_boundaries_and_binary_bytes_survive_stdin_framing() {
        let data = vec![0xa5; MAX_FILE];
        let encoded = STANDARD.encode(&data);
        let frame = upload_request("demo.bin", &encoded).unwrap();
        let rest = frame.strip_prefix(SCRIPT).unwrap();
        let sep = rest.iter().position(|&b| b == b'\n').unwrap();
        let header = serde_json::from_slice::<serde_json::Value>(&rest[..sep]).unwrap();
        assert_eq!(
            header,
            json!({"op":"upload", "name":"demo.bin", "size":MAX_FILE})
        );
        assert_eq!(&rest[sep + 1..], data.as_slice());
        assert!(!command(SCRIPT.len()).contains("demo.bin"));
        // One excess decoded byte still fits in the same base64 length.
        let mut too_big = encoded;
        too_big.pop();
        too_big.push('A');
        assert!(upload_request("demo.bin", &too_big).is_err());
        for bad in ["=", "==", "!", "data:image/png;base64,AAA="] {
            assert!(upload_request("demo.bin", bad).is_err());
        }
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn exports_do_not_replace_existing_files_or_use_untrusted_paths() {
        let dir = std::env::temp_dir().join(format!("herdr-export-{}", rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        let html = data_url("text/html", b"<details/>").unwrap();
        assert!(save_preview(&dir, "bad.exe", &html).is_err());
        assert!(save_preview(&dir, "bad.png", &html).is_err());
        let first = save_preview(&dir, "../../report.html", &html).unwrap();
        assert_eq!(first, "Herdr-report.html");
        let next = save_preview(&dir, "report.html", &html).unwrap();
        assert_ne!(first, next);
        assert_eq!(std::fs::read(dir.join(first)).unwrap(), b"<details/>");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn documents_require_bounded_text_or_pdf_and_restricted_paths() {
        let scratch =
            "~/.gemini/antigravity-cli/brain/12345678-1234-4321-8abc-000000000002/scratch/file.pdf";
        assert_eq!(preview_path(HOME, scratch).unwrap().1, "application/pdf");
        assert!(preview_path(HOME, &scratch.replace("scratch", "logs")).is_err());
        assert!(data_url("application/pdf", b"%PDF-1.7\n%%EOF").is_ok());
        assert!(data_url("application/pdf", b"<html>not a pdf").is_err());
        for mime in ["text/plain", "text/markdown"] {
            assert!(data_url(mime, b"example").is_ok());
            assert!(data_url(mime, b"\0").is_err());
            assert!(data_url(mime, b"\xff").is_err());
        }
    }

    #[test]
    fn html_requires_bounded_utf8() {
        let (_, mime) = preview_path(HOME, "~/Codex/图 1.HTML").unwrap();
        assert_eq!(mime, "text/html");
        assert!(data_url(mime, b"<details/>")
            .unwrap()
            .starts_with("data:text/html;base64,"));
        assert!(data_url(mime, b"<p>\x00").is_err());
        assert!(data_url(mime, b"<p>\xff").is_err());
        assert!(data_url(mime, &vec![b'<'; MAX_HTML + 1]).is_err());
        assert!(preview_path(HOME, "~/Codex/../bad.html").is_err());
    }

    #[test]
    fn preview_rejects_links_hidden_paths_and_wrong_type() {
        for bad in [
            "https://example.com/a.jpg",
            "file:///etc/passwd",
            "/srv/demo/a.png",
            "~/Codex/../x.png",
            "~/Codex/.secret.png",
            "~/.ssh/a.png",
            "~/Codex/x.svg",
            "~/Codex//x.jpg",
            "~/Codex/a\n.png",
            "~/Codex/x.png?key=1",
            "~/../x.jpg",
            "~/.herdr-uploads/other.png",
            "~/.claudedeck-images/a.jpg",
        ] {
            assert!(preview_path(HOME, bad).is_err(), "{bad}");
        }
        for good in [
            "~/Codex/图.png",
            "/srv/demo/.herdr-uploads/123456789ABC-a.png",
        ] {
            let (path, mime) = preview_path(HOME, good).unwrap();
            assert!(path.starts_with(HOME));
            assert_eq!(mime, "image/png");
        }
        assert!(preview_path(HOME, "~/.claudedeck-images/phone-123456789ABC.jpg").is_ok());
        let gif = STANDARD
            .decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
            .unwrap();
        assert!(data_url("image/jpeg", &gif).is_err());
        assert!(data_url("image/svg+xml", &gif).is_err());
        assert_eq!(
            data_url("image/gif", &gif).unwrap(),
            format!("data:image/gif;base64,{}", STANDARD.encode(gif))
        );
    }
}
