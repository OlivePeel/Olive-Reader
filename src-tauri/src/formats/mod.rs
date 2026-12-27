pub mod archive;
pub mod epub;
pub mod search;
pub mod text;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Supported format categories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FormatKind {
    Epub,
    Pdf,
    Cbz,
    Cbr,
    Cb7,
    ImageFolder,
    Txt,
    Md,
}

impl FormatKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FormatKind::Epub => "epub",
            FormatKind::Pdf => "pdf",
            FormatKind::Cbz => "cbz",
            FormatKind::Cbr => "cbr",
            FormatKind::Cb7 => "cb7",
            FormatKind::ImageFolder => "folder",
            FormatKind::Txt => "txt",
            FormatKind::Md => "md",
        }
    }

    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.to_ascii_lowercase().as_str() {
            "epub" => Some(FormatKind::Epub),
            "pdf" => Some(FormatKind::Pdf),
            "cbz" => Some(FormatKind::Cbz),
            "cbr" => Some(FormatKind::Cbr),
            "cb7" => Some(FormatKind::Cb7),
            "txt" => Some(FormatKind::Txt),
            "md" | "markdown" => Some(FormatKind::Md),
            _ => None,
        }
    }
}

#[derive(Debug, Error)]
pub enum FormatError {
    #[error("format not yet implemented for this phase: {0}")]
    Unsupported(String),
    #[error("resource not found inside document: {0}")]
    ResourceNotFound(String),
    #[error("io error reading document: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMetadata {
    pub title: String,
    pub author: Option<String>,
    pub series: Option<String>,
    pub volume_number: Option<f64>,
    pub description: Option<String>,
    pub language: Option<String>,
    pub page_count: Option<u32>,
    pub reading_direction: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TocEntry {
    pub id: String,
    pub label: String,
    pub href: String,
    pub depth: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageInfo {
    pub index: u32,
    pub resource_path: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub is_spread: bool,
    pub is_cover: bool,
}

#[derive(Debug, Clone)]
pub struct ResourcePayload {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// Unified streaming interface implemented by Phase 1+ format adapters
/// (`epub`, `archive`, `pdf`, `text`).
pub trait DocumentProvider: Send + Sync {
    fn format(&self) -> FormatKind;
    fn metadata(&self) -> Result<DocumentMetadata, FormatError>;
    fn table_of_contents(&self) -> Result<Vec<TocEntry>, FormatError>;
    fn pages(&self) -> Result<Vec<PageInfo>, FormatError>;
    fn read_resource(&self, entry_path: &str) -> Result<ResourcePayload, FormatError>;
    fn read_cover(&self) -> Result<Option<ResourcePayload>, FormatError>;
}
