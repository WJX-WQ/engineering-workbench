use crate::{Core, CoreError, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};
use uuid::Uuid;
pub const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
pub fn is_generated_file_name(name: &str) -> bool {
    let Some((uuid, extension)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(extension, "png" | "jpg" | "webp" | "pdf")
        || uuid.len() != 36
        || !uuid
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
    {
        return false;
    }
    let Ok(parsed) = Uuid::parse_str(uuid) else {
        return false;
    };
    parsed.get_version_num() == 4
        && parsed.get_variant() == uuid::Variant::RFC4122
        && parsed.hyphenated().to_string() == uuid
}
pub(crate) fn generated_url(url: &str) -> bool {
    url.strip_prefix("/uploads/")
        .is_some_and(is_generated_file_name)
}
impl Core {
    pub fn check_upload_reference(&self, url: Option<&str>, kind: &str) -> Result<()> {
        let Some(url) = url else { return Ok(()) };
        if !generated_url(url) {
            return Err(CoreError::new(400, "附件必须使用本服务生成的上传地址"));
        }
        let name = &url["/uploads/".len()..];
        if kind == "voucher" && name.ends_with(".pdf") {
            return Err(CoreError::new(400, "凭证只支持 PNG、JPEG、WebP 图片"));
        }
        let stat = fs::symlink_metadata(self.upload_directory.join(name))
            .map_err(|_| CoreError::new(400, "引用的上传文件不存在"))?;
        if !stat.is_file() || stat.file_type().is_symlink() {
            return Err(CoreError::new(400, "引用的上传文件不存在"));
        }
        Ok(())
    }
    pub fn save_upload(
        &self,
        kind: &str,
        original_name: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> Result<Value> {
        if !matches!(kind, "voucher" | "contract") {
            return Err(CoreError::field(
                "kind",
                "Invalid option: expected one of \"voucher\"|\"contract\"",
            ));
        }
        if bytes.len() > MAX_UPLOAD_BYTES {
            return Err(CoreError::new(413, "单个文件不能超过 10 MB"));
        }
        let lower = original_name.to_lowercase();
        let extension = Path::new(&lower)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let (extension, mime) = match extension {
            "png" => ("png", "image/png"),
            "jpg" | "jpeg" => ("jpg", "image/jpeg"),
            "webp" => ("webp", "image/webp"),
            "pdf" => ("pdf", "application/pdf"),
            _ => return Err(CoreError::new(415, "文件扩展名或 MIME 类型不支持")),
        };
        if mime_type.to_lowercase() != mime {
            return Err(CoreError::new(415, "文件扩展名或 MIME 类型不支持"));
        }
        let signature = match extension {
            "png" => bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
            "jpg" => bytes.len() >= 4 && bytes.starts_with(&[255, 216, 255]),
            "webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
            "pdf" => {
                bytes.len() >= 8
                    && &bytes[..5] == b"%PDF-"
                    && matches!(bytes[5], b'1' | b'2')
                    && bytes[6] == b'.'
                    && bytes[7].is_ascii_digit()
            }
            _ => false,
        };
        if !signature {
            return Err(CoreError::new(415, "文件内容与扩展名或 MIME 不匹配"));
        }
        if kind == "voucher" && extension == "pdf" {
            return Err(CoreError::new(415, "凭证只支持 PNG、JPEG、WebP 图片"));
        }
        fs::create_dir_all(&self.upload_directory)?;
        let name = format!("{}.{}", Uuid::new_v4(), extension);
        let path = self.upload_directory.join(&name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        if let Err(error) = file.write_all(bytes) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(error.into());
        }
        let bytes = original_name
            .encode_utf16()
            .map(|unit| unit as u8)
            .collect::<Vec<_>>();
        let decoded = String::from_utf8(bytes)
            .ok()
            .filter(|text| !text.contains('\u{fffd}'));
        let original = decoded
            .as_deref()
            .unwrap_or(original_name)
            .replace('\\', "/");
        let original = original.rsplit('/').next().unwrap_or("");
        Ok(json!({"url":format!("/uploads/{name}"),"original_name":original}))
    }
}
