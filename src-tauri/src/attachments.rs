use crate::paths::{is_reparse, within, DesktopError, Result};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::{Uuid, Variant};

pub const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;
pub fn valid_name(name: &str) -> bool {
    let Some((stem, extension)) = name.rsplit_once('.') else {
        return false;
    };
    if !matches!(extension, "png" | "jpg" | "webp" | "pdf") {
        return false;
    }
    let Ok(uuid) = Uuid::parse_str(stem) else {
        return false;
    };
    uuid.get_version_num() == 4
        && uuid.get_variant() == Variant::RFC4122
        && uuid.hyphenated().to_string() == stem
}
pub fn attachment_path(directory: &Path, url: &str) -> Result<PathBuf> {
    let name = url
        .strip_prefix("/uploads/")
        .ok_or_else(|| DesktopError::new(400, "附件地址无效"))?;
    if !valid_name(name) {
        return Err(DesktopError::new(400, "附件地址无效"));
    }
    let path = directory.join(name);
    let metadata = fs::symlink_metadata(&path).map_err(|_| DesktopError::new(404, "附件不存在"))?;
    if !metadata.is_file() || is_reparse(&metadata) {
        return Err(DesktopError::new(404, "附件不是普通本地文件"));
    }
    let resolved = path.canonicalize()?;
    if !within(&directory.canonicalize()?, &resolved) {
        return Err(DesktopError::new(400, "附件地址无效"));
    }
    Ok(resolved)
}
pub fn open_regular(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_reparse(&metadata) {
        return Err(DesktopError::new(400, "不能读取链接或特殊文件"));
    }
    Ok(file)
}
pub fn read_attachment(directory: &Path, name: &str) -> Result<(Vec<u8>, &'static str)> {
    if !valid_name(name) {
        return Err(DesktopError::new(404, "附件不存在"));
    }
    let path = attachment_path(directory, &format!("/uploads/{name}"))?;
    let mut bytes = Vec::new();
    open_regular(&path)?
        .take((MAX_UPLOAD_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(DesktopError::new(413, "附件超过 10 MB"));
    }
    let mime = match name.rsplit('.').next().unwrap_or("") {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "application/pdf",
    };
    Ok((bytes, mime))
}
fn signature(bytes: &[u8], extension: &str) -> bool {
    match extension {
        "png" => bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "jpg" => bytes.len() >= 4 && bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "webp" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "pdf" => {
            bytes.len() >= 8
                && &bytes[..5] == b"%PDF-"
                && matches!(bytes[5], b'1' | b'2')
                && bytes[6] == b'.'
                && bytes[7].is_ascii_digit()
        }
        _ => false,
    }
}
pub fn save_upload(
    directory: &Path,
    kind: &str,
    encoded_name: &str,
    bytes: &[u8],
) -> Result<Value> {
    if !matches!(kind, "voucher" | "contract") {
        return Err(DesktopError::new(400, "附件用途无效"));
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(DesktopError::new(413, "单个文件不能超过 10 MB"));
    }
    let decoded = percent_decode_str(encoded_name)
        .decode_utf8()
        .map_err(|_| DesktopError::new(400, "文件名编码无效"))?;
    let original_name = decoded.rsplit(['/', '\\']).next().unwrap_or("");
    if original_name.is_empty() || original_name.len() > 1024 || original_name.contains('\0') {
        return Err(DesktopError::new(400, "文件名无效"));
    }
    let extension = original_name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    let extension = if extension == "jpeg" {
        "jpg"
    } else {
        extension.as_str()
    };
    if !signature(bytes, extension) {
        return Err(DesktopError::new(415, "文件内容与扩展名不匹配"));
    }
    if kind == "voucher" && extension == "pdf" {
        return Err(DesktopError::new(415, "凭证只支持 PNG、JPEG、WebP 图片"));
    }
    let name = format!("{}.{}", Uuid::new_v4(), extension);
    let path = directory.join(&name);
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    output.write_all(bytes)?;
    output.sync_all()?;
    Ok(json!({"url":format!("/uploads/{name}"),"original_name":original_name}))
}
pub fn copy_uploads(source: &Path, destination: &Path) -> Result<usize> {
    fs::create_dir_all(destination)?;
    if !source.exists() {
        return Ok(0);
    }
    let info = fs::symlink_metadata(source)?;
    if !info.is_dir() || is_reparse(&info) {
        return Err(DesktopError::new(400, "附件目录不是普通文件夹"));
    }
    let mut count = 0;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name
            .to_str()
            .ok_or_else(|| DesktopError::new(400, "附件文件名无效"))?;
        if !valid_name(name) {
            return Err(DesktopError::new(
                400,
                format!("附件目录含有非标准文件：{name}"),
            ));
        }
        let mut input = open_regular(&entry.path())?;
        if input.metadata()?.len() > MAX_UPLOAD_BYTES as u64 {
            return Err(DesktopError::new(413, "备份中的附件超过 10 MB"));
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination.join(name))?;
        std::io::copy(&mut input, &mut output)?;
        output.sync_all()?;
        count += 1;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_canonical_generated_names_are_accepted() {
        assert!(valid_name("12345678-1234-4234-8234-123456789abc.png"));
        for name in [
            "../12345678-1234-4234-8234-123456789abc.png",
            "12345678-1234-1234-8234-123456789abc.png",
            "12345678-1234-4234-8234-123456789ABC.png",
            "12345678-1234-4234-8234-123456789abc.exe",
        ] {
            assert!(!valid_name(name));
        }
    }
    #[test]
    fn file_signature_checks_reject_renamed_documents() {
        assert!(signature(&[137, 80, 78, 71, 13, 10, 26, 10], "png"));
        assert!(!signature(b"not an image", "png"));
        assert!(signature(b"%PDF-1.7\n", "pdf"));
        assert!(!signature(b"%PDF-x.7\n", "pdf"));
    }
}
