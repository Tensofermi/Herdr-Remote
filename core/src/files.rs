//! Desktop attachment transfers. Only a constant bootstrap and the embedded
//! script length go into the command. Requests and file bytes travel on stdin.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;

use crate::ssh::exchange;
use crate::Sessions;

const SCRIPT: &[u8] = include_bytes!("../remote/herdr_files.py");
const MAX_FILE: usize = 20 * 1024 * 1024;
const MAX_IMAGE: usize = 8 * 1024 * 1024;
const BAD_IMAGE: &str = "只能预览当前项目或上传目录中不超过 8 MiB 的 PNG、JPEG、GIF、WebP 图片";

fn command() -> String {
    format!(
        r#"exec python3 -I -B -c 'import sys;exec(compile(sys.stdin.buffer.read({}), "herdr_files.py", "exec"))'"#,
        SCRIPT.len()
    )
}

fn request(header: serde_json::Value, size: usize) -> Vec<u8> {
    let line = header.to_string();
    let mut input = Vec::with_capacity(SCRIPT.len() + line.len() + 1 + size);
    input.extend_from_slice(SCRIPT);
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
    let mut input = request(json!({"op":"upload", "name":name, "size":size}), size);
    let start = input.len();
    STANDARD.decode_vec(data, &mut input).map_err(|_| INVALID)?;
    if input.len() - start != size {
        return Err(INVALID.into());
    }
    Ok(input)
}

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

fn image_path(home: &str, path: &str) -> Result<(String, &'static str), String> {
    if path.len() > 4096 || path.contains('\\') || path.chars().any(char::is_control) {
        return Err(BAD_IMAGE.into());
    }
    let relative = path
        .strip_prefix(home)
        .or_else(|| path.strip_prefix("~/"))
        .ok_or(BAD_IMAGE)?;
    let (root, tail) = relative.split_once('/').ok_or(BAD_IMAGE)?;
    if root.is_empty()
        || tail
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.'))
    {
        return Err(BAD_IMAGE.into());
    }
    if root.starts_with('.') {
        let (base, token) = tail.split_once('-').ok_or(BAD_IMAGE)?;
        let valid_token = |s: &str| s.len() == 12 && s.bytes().all(|b| b.is_ascii_alphanumeric());
        let valid = match root {
            ".herdr-uploads" => valid_token(base) && !token.is_empty() && safe_name(token) == token,
            ".claudedeck-images" => {
                base == "phone" && token.strip_suffix(".jpg").is_some_and(valid_token)
            }
            _ => false,
        };
        if !valid {
            return Err(BAD_IMAGE.into());
        }
    }
    let mime = match tail
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpeg" | "jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => return Err(BAD_IMAGE.into()),
    };
    Ok((format!("{home}{relative}"), mime))
}

fn data_url(mime: &str, bytes: &[u8]) -> Result<String, String> {
    let valid = match mime {
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9"),
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"),
        "image/gif" => bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid || bytes.len() > MAX_IMAGE {
        return Err(BAD_IMAGE.into());
    }
    let mut url = format!("data:{mime};base64,");
    STANDARD.encode_string(bytes, &mut url);
    Ok(url)
}

impl Sessions {
    /// Upload a user-selected file as private, non-executable data. The caller
    /// supplies raw base64 and receives the verified absolute remote path.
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
        let result = exchange(ssh.clone(), command(), input, 4096, 180).await?;
        upload_path(&ssh.home, &name, result)
    }

    /// Explicit user action only. The server checks ownership and active
    /// project directories again before it reads any image bytes.
    pub async fn preview_image(&self, gen: u64, path: String) -> Result<String, String> {
        let ssh = self.session(gen)?;
        let (path, mime) = image_path(&ssh.home, &path)?;
        let input = request(json!({"op":"preview", "path":path}), 0);
        let bytes = exchange(ssh, command(), input, MAX_IMAGE, 90).await?;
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
        assert!(!command().contains("demo.bin"));
        // One excess decoded byte still fits in the same base64 length.
        let mut too_big = encoded;
        too_big.pop();
        too_big.push('A');
        assert!(upload_request("demo.bin", &too_big).is_err());
        for bad in ["=", "==", "!", "data:image/png;base64,AAA="] {
            assert!(upload_request("demo.bin", bad).is_err());
        }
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
            assert!(image_path(HOME, bad).is_err(), "{bad}");
        }
        for good in [
            "~/Codex/图.png",
            "/srv/demo/.herdr-uploads/123456789ABC-a.png",
        ] {
            let (path, mime) = image_path(HOME, good).unwrap();
            assert!(path.starts_with(HOME));
            assert_eq!(mime, "image/png");
        }
        assert!(image_path(HOME, "~/.claudedeck-images/phone-123456789ABC.jpg").is_ok());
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
