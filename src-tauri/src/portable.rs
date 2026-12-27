use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

/// Default category folders created inside `./library/` on bootstrap.
/// Tuple format: `(folder_and_display_name, slug, kind)`.
pub const DEFAULT_CATEGORIES: &[(&str, &str, &str)] = &[
    ("Books", "books", "book"),
    ("Light Novels", "light-novels", "book"),
    ("Manga", "manga", "manga"),
    ("Comics", "comics", "comic"),
    ("Documents", "documents", "document"),
];

#[derive(Debug, Error)]
pub enum PortableError {
    #[error("failed to resolve executable directory: {0}")]
    ExeDir(#[source] std::io::Error),
    #[error("failed to create portable directory {path}: {source}")]
    CreateDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("path escapes portable library directory: {0}")]
    PathEscape(String),
    #[error("invalid relative library path: {0}")]
    InvalidRelativePath(String),
}

#[derive(Debug, Clone)]
pub struct PortablePaths {
    pub root: PathBuf,
    pub library_dir: PathBuf,
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub settings_path: PathBuf,
    pub cache_dir: PathBuf,
    pub covers_dir: PathBuf,
    pub fonts_dir: PathBuf,
    pub dictionaries_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub webview_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortablePathsDto {
    pub root: String,
    pub library_dir: String,
    pub data_dir: String,
    pub db_path: String,
    pub settings_path: String,
    pub covers_dir: String,
    pub fonts_dir: String,
    pub dictionaries_dir: String,
    pub logs_dir: String,
    pub webview_dir: String,
    pub is_dev_mode: bool,
}

impl PortablePaths {
    /// Construct portable layout rooted at `root`.
    pub fn from_root(root: PathBuf) -> Self {
        let library_dir = root.join("library");
        let data_dir = root.join("data");
        let cache_dir = data_dir.join("cache");
        let covers_dir = cache_dir.join("covers");
        let fonts_dir = data_dir.join("fonts");
        let dictionaries_dir = data_dir.join("dictionaries");
        let logs_dir = data_dir.join("logs");
        let webview_dir = data_dir.join("webview");
        let db_path = data_dir.join("library.db");
        let settings_path = data_dir.join("settings.json");

        Self {
            root,
            library_dir,
            data_dir,
            db_path,
            settings_path,
            cache_dir,
            covers_dir,
            fonts_dir,
            dictionaries_dir,
            logs_dir,
            webview_dir,
        }
    }

    /// Resolve portable root:
    /// 1. `OLIVEREADER_PORTABLE_DIR` environment variable if set and non-empty.
    /// 2. Debug builds: `<workspace>/.portable-dev` (derived from `CARGO_MANIFEST_DIR`).
    /// 3. Release builds: parent directory of the running executable.
    pub fn resolve() -> Result<Self, PortableError> {
        if let Ok(override_dir) = std::env::var("OLIVEREADER_PORTABLE_DIR") {
            let trimmed = override_dir.trim();
            if !trimmed.is_empty() {
                return Ok(Self::from_root(PathBuf::from(trimmed)));
            }
        }

        if cfg!(debug_assertions) {
            let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            let workspace_root = manifest_dir
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or(manifest_dir);
            return Ok(Self::from_root(workspace_root.join(".portable-dev")));
        }

        let exe_path = std::env::current_exe().map_err(PortableError::ExeDir)?;
        let exe_dir = exe_path
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| {
                PortableError::ExeDir(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "executable has no parent directory",
                ))
            })?;
        Ok(Self::from_root(exe_dir))
    }

    /// Ensure the complete portable directory tree exists inside `self.root`.
    pub fn ensure_directories(&self) -> Result<(), PortableError> {
        let mut dirs = vec![
            self.root.clone(),
            self.library_dir.clone(),
            self.data_dir.clone(),
            self.cache_dir.clone(),
            self.covers_dir.clone(),
            self.fonts_dir.clone(),
            self.dictionaries_dir.clone(),
            self.logs_dir.clone(),
            self.webview_dir.clone(),
        ];

        for (folder_name, _, _) in DEFAULT_CATEGORIES {
            dirs.push(self.library_dir.join(folder_name));
        }

        for dir in dirs {
            fs::create_dir_all(&dir).map_err(|source| PortableError::CreateDir { path: dir, source })?;
        }

        Ok(())
    }

    /// Convert an absolute path inside `self.library_dir` into a normalized
    /// forward-slash relative path suitable for storing in SQLite.
    pub fn to_relative_library_path(&self, absolute_path: &Path) -> Result<String, PortableError> {
        to_relative_under_root(&self.library_dir, absolute_path)
    }

    /// Safely resolve a normalized relative library path back to an absolute path
    /// inside `self.library_dir`. Rejects traversal segments (`..`), drive prefixes,
    /// leading slashes, and empty paths.
    pub fn resolve_library_path(&self, relative_path: &str) -> Result<PathBuf, PortableError> {
        resolve_under_root(&self.library_dir, relative_path)
    }

    /// Convert to a serializable DTO for the frontend portable storage inspector.
    pub fn to_dto(&self) -> PortablePathsDto {
        PortablePathsDto {
            root: display_path(&self.root),
            library_dir: display_path(&self.library_dir),
            data_dir: display_path(&self.data_dir),
            db_path: display_path(&self.db_path),
            settings_path: display_path(&self.settings_path),
            covers_dir: display_path(&self.covers_dir),
            fonts_dir: display_path(&self.fonts_dir),
            dictionaries_dir: display_path(&self.dictionaries_dir),
            logs_dir: display_path(&self.logs_dir),
            webview_dir: display_path(&self.webview_dir),
            is_dev_mode: cfg!(debug_assertions),
        }
    }
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Convert an absolute path inside `root` into a normalized forward-slash
/// relative path suitable for storing in SQLite.
pub fn to_relative_under_root(root: &Path, absolute_path: &Path) -> Result<String, PortableError> {
    let rel = absolute_path
        .strip_prefix(root)
        .map_err(|_| PortableError::PathEscape(absolute_path.display().to_string()))?;

    let mut parts = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(segment) => {
                parts.push(segment.to_string_lossy().into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PortableError::PathEscape(absolute_path.display().to_string()));
            }
        }
    }

    if parts.is_empty() {
        return Err(PortableError::InvalidRelativePath(
            "path must point to a file or subfolder inside the library root".to_string(),
        ));
    }

    Ok(parts.join("/"))
}

/// Safely resolve a normalized relative path strictly inside `root`.
/// Rejects traversal segments (`..`), null bytes, drive prefixes, leading
/// slashes, and empty paths.
pub fn resolve_under_root(root: &Path, relative_path: &str) -> Result<PathBuf, PortableError> {
    let normalized = relative_path.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') {
        return Err(PortableError::InvalidRelativePath(relative_path.to_string()));
    }

    // Reject Windows drive prefixes like "C:" or "C:/foo".
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return Err(PortableError::PathEscape(relative_path.to_string()));
    }

    let mut resolved = root.to_path_buf();
    let mut saw_segment = false;

    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment.contains('\0') {
            return Err(PortableError::PathEscape(relative_path.to_string()));
        }
        resolved.push(segment);
        saw_segment = true;
    }

    if !saw_segment {
        return Err(PortableError::InvalidRelativePath(relative_path.to_string()));
    }

    if resolved.strip_prefix(root).is_err() {
        return Err(PortableError::PathEscape(relative_path.to_string()));
    }

    Ok(resolved)
}

/// Convert a category folder name into a URL/DB-safe slug.
pub fn slugify_category(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    let mut prev_dash = false;

    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }

    while slug.ends_with('-') {
        slug.pop();
    }

    if slug.is_empty() {
        "custom".to_string()
    } else {
        slug
    }
}

/// Infer category kind from folder name.
pub fn infer_category_kind(folder_name: &str) -> &'static str {
    let lower = folder_name.trim().to_ascii_lowercase();
    if lower.contains("manga") || lower.contains("manhwa") || lower.contains("manhua") || lower.contains("webtoon") {
        "manga"
    } else if lower.contains("comic") || lower.contains("graphic novel") {
        "comic"
    } else if lower.contains("doc") || lower.contains("pdf") || lower.contains("paper") || lower.contains("manual") {
        "document"
    } else {
        "book"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_directories_creates_full_portable_tree() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("ensure_directories");

        assert!(paths.library_dir.is_dir());
        assert!(paths.data_dir.is_dir());
        assert!(paths.covers_dir.is_dir());
        assert!(paths.fonts_dir.is_dir());
        assert!(paths.dictionaries_dir.is_dir());
        assert!(paths.logs_dir.is_dir());
        assert!(paths.webview_dir.is_dir());

        for (folder, _, _) in DEFAULT_CATEGORIES {
            assert!(paths.library_dir.join(folder).is_dir(), "missing category {folder}");
        }
    }

    #[test]
    fn relative_library_path_round_trips_with_forward_slashes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("ensure_directories");

        let abs = paths
            .library_dir
            .join("Manga")
            .join("Sample Series")
            .join("Vol 01.cbz");

        let rel = paths.to_relative_library_path(&abs).expect("to_relative");
        assert_eq!(rel, "Manga/Sample Series/Vol 01.cbz");

        let back = paths.resolve_library_path(&rel).expect("resolve");
        assert_eq!(back, abs);
    }

    #[test]
    fn resolve_library_path_rejects_traversal_and_absolute_paths() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));

        assert!(paths.resolve_library_path("../data/library.db").is_err());
        assert!(paths.resolve_library_path("Books/../../secret.txt").is_err());
        assert!(paths.resolve_library_path("/etc/passwd").is_err());
        assert!(paths.resolve_library_path("C:/Windows/System32").is_err());
        assert!(paths.resolve_library_path("C:\\Windows\\System32").is_err());
        assert!(paths.resolve_library_path("").is_err());
        assert!(paths.resolve_library_path(".").is_err());
    }

    #[test]
    fn slugify_and_infer_kind_work_as_expected() {
        assert_eq!(slugify_category("Light Novels"), "light-novels");
        assert_eq!(slugify_category("  My  Custom!! Shelf "), "my-custom-shelf");
        assert_eq!(infer_category_kind("Manga"), "manga");
        assert_eq!(infer_category_kind("Webtoons"), "manga");
        assert_eq!(infer_category_kind("Comics"), "comic");
        assert_eq!(infer_category_kind("Documents"), "document");
        assert_eq!(infer_category_kind("Light Novels"), "book");
    }
}
