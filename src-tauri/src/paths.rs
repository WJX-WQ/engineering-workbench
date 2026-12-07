use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize)]
pub struct DesktopError {
    pub status: u16,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}
pub type Result<T> = std::result::Result<T, DesktopError>;
impl DesktopError {
    pub fn new(status: u16, error: impl Into<String>) -> Self {
        Self {
            status,
            error: error.into(),
            details: None,
        }
    }
}
impl From<std::io::Error> for DesktopError {
    fn from(error: std::io::Error) -> Self {
        Self::new(500, format!("本地文件操作失败：{error}"))
    }
}
impl From<rusqlite::Error> for DesktopError {
    fn from(error: rusqlite::Error) -> Self {
        Self::new(500, format!("数据库操作失败：{error}"))
    }
}
impl From<workbench_core::CoreError> for DesktopError {
    fn from(error: workbench_core::CoreError) -> Self {
        let value = serde_json::to_value(error).unwrap_or(Value::Null);
        Self {
            status: value["status"].as_u64().unwrap_or(500) as u16,
            error: value["error"]
                .as_str()
                .unwrap_or("本地业务操作失败")
                .to_string(),
            details: value.get("details").filter(|v| !v.is_null()).cloned(),
        }
    }
}

#[derive(Clone)]
pub struct Paths {
    pub data: PathBuf,
    pub uploads: PathBuf,
    pub cache: PathBuf,
    pub portable: bool,
    pub(crate) data_override: bool,
    pub(crate) migration_sources: Vec<PathBuf>,
}
impl Paths {
    /// Resolve intended paths without touching the filesystem. The single-instance
    /// plugin must acquire its lock before `initialize` performs migration or writes.
    pub fn resolve() -> Result<Self> {
        let executable = env::current_exe()?;
        let base = executable
            .parent()
            .ok_or_else(|| DesktopError::new(500, "无法确定程序目录"))?
            .canonicalize()?;
        ensure_not_production(&base)?;
        let portable = base.join("portable.flag").is_file();
        let app_data = env::var_os("APPDATA")
            .map(PathBuf::from)
            .ok_or_else(|| DesktopError::new(500, "无法确定 Windows 用户数据目录"))?;
        let local_app_data = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| app_data.clone());
        let overridden = env::var_os("WORKBENCH_DATA_DIR");
        let data = if let Some(path) = overridden.as_ref() {
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err(DesktopError::new(400, "测试数据目录必须使用绝对路径"));
            }
            canonicalize_parent(&path)?
        } else {
            base.join("data")
        };
        ensure_not_production(&data)?;
        let cache = if overridden.is_some() {
            data.with_file_name(format!(
                ".{}-webview2-cache",
                data.file_name().unwrap_or_default().to_string_lossy()
            ))
        } else if portable {
            base.join("webview2-cache")
        } else {
            local_app_data
                .join("EngineeringWorkbenchRustBeta")
                .join("WebView2")
        };
        let migration_sources = vec![
            local_app_data
                .join("EngineeringWorkbenchRustBeta")
                .join("SavedData"),
            app_data
                .join("EngineeringWorkbenchRustBeta")
                .join("data"),
        ];
        Ok(Self {
            uploads: data.join("uploads"),
            data,
            cache,
            portable,
            data_override: overridden.is_some(),
            migration_sources,
        })
    }

    /// Initialize the resolved paths after Tauri plugins, including the global
    /// single-instance guard, have initialized.
    pub fn initialize(&self) -> Result<()> {
        ensure_not_production(&self.data)?;
        if !self.portable && !self.data_override {
            crate::migration::restore_installed_data(&self.data, &self.migration_sources)?;
        }
        reject_reparse_directory(&self.data, "程序数据目录")?;
        fs::create_dir_all(&self.data)?;
        ensure_not_production(&self.data)?;
        reject_reparse_directory(&self.uploads, "附件目录")?;
        fs::create_dir_all(&self.uploads)?;
        reject_reparse_directory(&self.cache, "WebView2 缓存目录")?;
        fs::create_dir_all(&self.cache)?;
        Ok(())
    }
}

pub(crate) fn canonicalize_parent(path: &Path) -> Result<PathBuf> {
    let file_name = path
        .file_name()
        .ok_or_else(|| DesktopError::new(400, "数据目录路径无效"))?;
    let mut ancestor = path
        .parent()
        .ok_or_else(|| DesktopError::new(400, "数据目录路径无效"))?;
    let mut missing = Vec::new();
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let component = ancestor
                    .file_name()
                    .ok_or_else(|| DesktopError::new(400, "数据目录父路径不存在"))?;
                missing.push(component.to_os_string());
                ancestor = ancestor
                    .parent()
                    .ok_or_else(|| DesktopError::new(400, "数据目录父路径不存在"))?;
            }
            Err(error) => return Err(error.into()),
        }
    }
    let mut parent = ancestor.canonicalize()?;
    for component in missing.iter().rev() {
        parent.push(component);
    }
    parent.push(file_name);
    Ok(parent)
}

fn reject_reparse_directory(path: &Path, description: &str) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_dir() || is_reparse(&metadata) => Err(DesktopError::new(
            409,
            format!("{description}必须是普通文件夹；数据没有被写入。"),
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub fn normalized(path: &Path) -> String {
    path.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_lowercase()
}
pub fn within(root: &Path, candidate: &Path) -> bool {
    let root = normalized(root);
    let candidate = normalized(candidate);
    candidate == root || candidate.starts_with(&(root + "\\"))
}
pub fn ensure_not_production(candidate: &Path) -> Result<()> {
    let mut protected = Vec::new();
    if let Some(app_data) = env::var_os("APPDATA") {
        protected.push(
            PathBuf::from(app_data)
                .join("EngineeringWorkbench")
                .join("data"),
        );
    }
    // The development checkout can contain the original legacy ledger. It is never a Rust runtime target.
    if let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        protected.push(root.join("data"));
    }
    let resolved = candidate
        .canonicalize()
        .unwrap_or_else(|_| candidate.to_path_buf());
    for original in protected {
        let protected = original.canonicalize().unwrap_or(original);
        if within(&protected, &resolved) || within(&resolved, &protected) {
            return Err(DesktopError::new(409, "Rust Beta 不能使用正式版或源码旧账本目录。请使用独立数据目录，或在数据与备份中导入旧版备份。"));
        }
    }
    Ok(())
}

pub fn is_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_boundaries_are_not_prefix_matches() {
        assert!(within(Path::new(r"C:\data"), Path::new(r"C:\data\backup")));
        assert!(!within(Path::new(r"C:\data"), Path::new(r"C:\database")));
        assert!(within(Path::new(r"C:\DATA"), Path::new(r"c:\data")));
    }
}
