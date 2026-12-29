use crate::formats::{
    DocumentMetadata, DocumentProvider, FormatError, FormatKind, PageInfo, ResourcePayload,
    TocEntry,
};
use quick_xml::events::Event;
use quick_xml::Reader;
use sevenz_rust::{Archive as SevenZArchive, BlockDecoder, Password, SevenZReader};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use zip::ZipArchive;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Supported manga/comic page image extensions (lowercase, without leading dot).
pub const SUPPORTED_IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif"];

/// Maximum bytes read when probing image dimensions from an archive stream
/// without decoding full pixel buffers.
const HEADER_PROBE_INITIAL_BYTES: usize = 64 * 1024;
const HEADER_PROBE_MAX_BYTES: usize = 512 * 1024;
/// Maximum ComicInfo.xml size we will parse into memory (4 MiB).
const MAX_COMIC_INFO_BYTES: u64 = 4 * 1024 * 1024;

/// RAR4 magic bytes: `Rar!\x1A\x07\x00`.
const RAR4_MAGIC: &[u8] = &[0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00];
/// RAR5 magic bytes: `Rar!\x1A\x07\x01\x00`.
const RAR5_MAGIC: &[u8] = &[0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00];
/// ZIP magic bytes (`PK\x03\x04`).
const ZIP_MAGIC: &[u8] = &[0x50, 0x4B, 0x03, 0x04];
/// 7-Zip magic bytes (`7z\xBC\xAF\x27\x1C`).
const SEVEN_Z_MAGIC: &[u8] = &[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RarVersion {
    Rar4,
    Rar5,
}

impl RarVersion {
    pub fn label(self) -> &'static str {
        match self {
            RarVersion::Rar4 => "RAR4",
            RarVersion::Rar5 => "RAR5",
        }
    }
}

/// Detect RAR4 or RAR5 magic header bytes.
pub fn detect_rar_magic(bytes: &[u8]) -> Option<RarVersion> {
    if bytes.starts_with(RAR5_MAGIC) {
        Some(RarVersion::Rar5)
    } else if bytes.starts_with(RAR4_MAGIC) {
        Some(RarVersion::Rar4)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CbrCliTool {
    Unrar,
    SevenZip,
}

#[derive(Debug, Clone)]
enum ArchiveBackend {
    Cbz,
    Cb7,
    ImageFolder,
    CbrCli {
        tool: CbrCliTool,
        executable: PathBuf,
    },
}

/// Parsed page annotation from `ComicInfo.xml` `<Pages><Page .../></Pages>`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ComicInfoPage {
    pub image_index: u32,
    pub page_type: Option<String>,
    pub double_page: bool,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub bookmark: Option<String>,
}

/// Parsed metadata from `ComicInfo.xml`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ComicInfo {
    pub title: Option<String>,
    pub series: Option<String>,
    pub volume: Option<f64>,
    pub number: Option<f64>,
    pub writer: Option<String>,
    pub summary: Option<String>,
    pub language_iso: Option<String>,
    pub manga: Option<String>,
    pub pages: Vec<ComicInfoPage>,
}

impl ComicInfo {
    /// Resolve reading direction (`"rtl"` or `"ltr"`) from the ComicInfo `<Manga>` tag.
    pub fn reading_direction(&self) -> Option<String> {
        let raw = self.manga.as_deref()?.trim();
        if raw.eq_ignore_ascii_case("yes") || raw.eq_ignore_ascii_case("yesandrighttoleft") {
            Some("rtl".to_string())
        } else if raw.eq_ignore_ascii_case("no") {
            Some("ltr".to_string())
        } else {
            None
        }
    }
}

/// Streaming manga/comic archive and loose image folder `DocumentProvider`.
///
/// Supports:
/// - CBZ (ZIP archives via `zip`)
/// - CB7 (7-Zip archives via `sevenz-rust`)
/// - Natural-sorted loose image folders (`.jpg`, `.jpeg`, `.png`, `.webp`, `.avif`)
/// - CBR (detects RAR4/RAR5 magic bytes + streams via external `unrar`/`7z` on PATH
///   into stdout without extracting to disk, or returns a clear `FormatError::Unsupported`)
#[derive(Debug, Clone)]
pub struct ArchiveDocument {
    path: PathBuf,
    format: FormatKind,
    backend: ArchiveBackend,
    metadata: DocumentMetadata,
    comic_info: Option<ComicInfo>,
    pages: Vec<PageInfo>,
    toc: Vec<TocEntry>,
    /// Map from sanitized forward-slash resource path -> raw archive entry path (or relative filename).
    raw_entry_map: HashMap<String, String>,
    /// Optional CB7 entry index map (sanitized path -> index in `SevenZArchive::files`).
    cb7_entry_indices: HashMap<String, usize>,
}

impl ArchiveDocument {
    /// Open a manga/comic archive or loose image folder.
    ///
    /// If `format_hint` is `None`, the format is inferred from whether `path` is a directory
    /// or from its file extension.
    pub fn open(path: &Path, format_hint: Option<FormatKind>) -> Result<Self, FormatError> {
        let kind = match format_hint {
            Some(k) => k,
            None if path.is_dir() => FormatKind::ImageFolder,
            None => {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or_default();
                FormatKind::from_extension(ext).ok_or_else(|| {
                    FormatError::Unsupported(format!(
                        "unsupported archive format for {}",
                        path.display()
                    ))
                })?
            }
        };

        match kind {
            FormatKind::Cbz => Self::open_cbz(path),
            FormatKind::Cb7 => Self::open_cb7(path),
            FormatKind::Cbr => Self::open_cbr(path),
            FormatKind::ImageFolder => Self::open_image_folder(path),
            other => Err(FormatError::Unsupported(format!(
                "format '{}' is not an archive/image manga provider",
                other.as_str()
            ))),
        }
    }

    /// Open a `.cbz` (ZIP) comic/manga archive without unpacking to disk.
    pub fn open_cbz(path: &Path) -> Result<Self, FormatError> {
        let file = File::open(path)?;
        let mut archive = ZipArchive::new(file).map_err(|err| {
            FormatError::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to open CBZ archive: {err}"),
            ))
        })?;

        let mut image_entries: Vec<(String, String)> = Vec::new();
        let mut comic_info_candidates: Vec<(String, String)> = Vec::new();

        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|err| {
                FormatError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("failed to read CBZ entry #{i}: {err}"),
                ))
            })?;
            if entry.is_dir() {
                continue;
            }
            let raw_name = entry.name().to_string();
            let Ok(clean_name) = sanitize_entry_path(&raw_name) else {
                continue;
            };
            if is_ignored_archive_entry(&clean_name) {
                continue;
            }
            if is_comic_info_filename(&clean_name) {
                comic_info_candidates.push((clean_name, raw_name));
            } else if is_supported_image_path(&clean_name) {
                image_entries.push((clean_name, raw_name));
            }
        }

        // Prefer shallowest ComicInfo.xml (root-level first).
        comic_info_candidates.sort_by(|a, b| {
            let depth_a = a.0.matches('/').count();
            let depth_b = b.0.matches('/').count();
            depth_a.cmp(&depth_b).then_with(|| natural_cmp(&a.0, &b.0))
        });

        let comic_info = if let Some((_, raw_xml_name)) = comic_info_candidates.first() {
            let mut xml_entry = archive.by_name(raw_xml_name).map_err(|err| {
                FormatError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("failed to read ComicInfo.xml from CBZ: {err}"),
                ))
            })?;
            let mut xml_bytes = Vec::new();
            xml_entry
                .by_ref()
                .take(MAX_COMIC_INFO_BYTES)
                .read_to_end(&mut xml_bytes)?;
            let xml_str = decode_xml_bytes(&xml_bytes);
            parse_comic_info_xml(&xml_str).ok()
        } else {
            None
        };

        image_entries.sort_by(|a, b| natural_cmp(&a.0, &b.0));

        let mut raw_entry_map = HashMap::with_capacity(image_entries.len());
        let mut probed: Vec<(String, Option<(u32, u32)>)> = Vec::with_capacity(image_entries.len());

        for (clean_name, raw_name) in image_entries {
            let dims = match archive.by_name(&raw_name) {
                Ok(mut entry) => probe_reader_image_dimensions(&mut entry),
                Err(_) => None,
            };
            raw_entry_map.insert(clean_name.clone(), raw_name);
            probed.push((clean_name, dims));
        }

        let fallback_title = title_from_path(path);
        let (pages, metadata, toc) =
            build_document_index(&fallback_title, comic_info.as_ref(), probed);

        Ok(Self {
            path: path.to_path_buf(),
            format: FormatKind::Cbz,
            backend: ArchiveBackend::Cbz,
            metadata,
            comic_info,
            pages,
            toc,
            raw_entry_map,
            cb7_entry_indices: HashMap::new(),
        })
    }

    /// Open a `.cb7` (7-Zip) comic/manga archive without unpacking to disk.
    pub fn open_cb7(path: &Path) -> Result<Self, FormatError> {
        let mut reader = SevenZReader::open(path, Password::empty()).map_err(|err| {
            FormatError::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to open CB7 archive: {err}"),
            ))
        })?;

        // Build clean_name -> index map from archive header first.
        let mut cb7_entry_indices = HashMap::new();
        let mut raw_entry_map = HashMap::new();
        let mut comic_info_target: Option<String> = None;
        let mut comic_info_depth = usize::MAX;

        for (idx, entry) in reader.archive().files.iter().enumerate() {
            if entry.is_directory() {
                continue;
            }
            let raw_name = entry.name().to_string();
            let Ok(clean_name) = sanitize_entry_path(&raw_name) else {
                continue;
            };
            if is_ignored_archive_entry(&clean_name) {
                continue;
            }
            if is_comic_info_filename(&clean_name) {
                let depth = clean_name.matches('/').count();
                if depth < comic_info_depth {
                    comic_info_depth = depth;
                    comic_info_target = Some(clean_name.clone());
                }
            } else if is_supported_image_path(&clean_name) {
                cb7_entry_indices.insert(clean_name.clone(), idx);
                raw_entry_map.insert(clean_name, raw_name);
            }
        }

        // Single streaming pass over entries: probe image header bytes and read ComicInfo.xml
        // while draining remaining entry bytes to io::sink() so solid blocks stay intact.
        let mut dims_by_clean: HashMap<String, Option<(u32, u32)>> =
            HashMap::with_capacity(raw_entry_map.len());
        let mut comic_info_bytes: Option<Vec<u8>> = None;

        reader
            .for_each_entries(|entry, content_reader| {
                if entry.is_directory() {
                    return Ok(true);
                }
                let clean_opt = sanitize_entry_path(entry.name()).ok();
                if let Some(clean_name) = clean_opt {
                    if comic_info_target.as_deref() == Some(clean_name.as_str()) {
                        let mut buf = Vec::new();
                        (&mut *content_reader)
                            .take(MAX_COMIC_INFO_BYTES)
                            .read_to_end(&mut buf)?;
                        io::copy(content_reader, &mut io::sink())?;
                        comic_info_bytes = Some(buf);
                        return Ok(true);
                    }
                    if raw_entry_map.contains_key(&clean_name) {
                        let dims = probe_reader_image_dimensions(content_reader);
                        io::copy(content_reader, &mut io::sink())?;
                        dims_by_clean.insert(clean_name, dims);
                        return Ok(true);
                    }
                }
                io::copy(content_reader, &mut io::sink())?;
                Ok(true)
            })
            .map_err(|err| {
                FormatError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("failed to scan CB7 entries: {err}"),
                ))
            })?;

        let comic_info = comic_info_bytes.and_then(|bytes| {
            let xml_str = decode_xml_bytes(&bytes);
            parse_comic_info_xml(&xml_str).ok()
        });

        let mut clean_names: Vec<String> = raw_entry_map.keys().cloned().collect();
        clean_names.sort_by(|a, b| natural_cmp(a, b));

        let probed: Vec<(String, Option<(u32, u32)>)> = clean_names
            .into_iter()
            .map(|name| {
                let dims = dims_by_clean.remove(&name).flatten();
                (name, dims)
            })
            .collect();

        let fallback_title = title_from_path(path);
        let (pages, metadata, toc) =
            build_document_index(&fallback_title, comic_info.as_ref(), probed);

        Ok(Self {
            path: path.to_path_buf(),
            format: FormatKind::Cb7,
            backend: ArchiveBackend::Cb7,
            metadata,
            comic_info,
            pages,
            toc,
            raw_entry_map,
            cb7_entry_indices,
        })
    }

    /// Open a natural-sorted loose image folder (`.jpg`, `.jpeg`, `.png`, `.webp`, `.avif`).
    pub fn open_image_folder(path: &Path) -> Result<Self, FormatError> {
        if !path.is_dir() {
            return Err(FormatError::Io(io::Error::new(
                io::ErrorKind::NotFound,
                format!("image folder does not exist: {}", path.display()),
            )));
        }

        let mut image_files: Vec<(String, PathBuf)> = Vec::new();
        let mut comic_info_path: Option<PathBuf> = None;

        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let entry_path = entry.path();
            if !entry_path.is_file() {
                continue;
            }
            let Some(file_name) = entry_path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if file_name.starts_with('.') {
                continue;
            }
            let Ok(clean_name) = sanitize_entry_path(file_name) else {
                continue;
            };
            if is_comic_info_filename(&clean_name) {
                comic_info_path = Some(entry_path);
            } else if is_supported_image_path(&clean_name) {
                image_files.push((clean_name, entry_path));
            }
        }

        let comic_info = comic_info_path.and_then(|xml_path| {
            let bytes = fs::read(xml_path).ok()?;
            let xml_str = decode_xml_bytes(&bytes);
            parse_comic_info_xml(&xml_str).ok()
        });

        image_files.sort_by(|a, b| natural_cmp(&a.0, &b.0));

        let mut raw_entry_map = HashMap::with_capacity(image_files.len());
        let mut probed = Vec::with_capacity(image_files.len());

        for (clean_name, abs_path) in image_files {
            let dims = imagesize::size(&abs_path)
                .ok()
                .map(|sz| (sz.width as u32, sz.height as u32));
            raw_entry_map.insert(clean_name.clone(), clean_name.clone());
            probed.push((clean_name, dims));
        }

        let fallback_title = title_from_path(path);
        let (pages, metadata, toc) =
            build_document_index(&fallback_title, comic_info.as_ref(), probed);

        Ok(Self {
            path: path.to_path_buf(),
            format: FormatKind::ImageFolder,
            backend: ArchiveBackend::ImageFolder,
            metadata,
            comic_info,
            pages,
            toc,
            raw_entry_map,
            cb7_entry_indices: HashMap::new(),
        })
    }

    /// Open a `.cbr` comic/manga archive.
    ///
    /// Detects RAR4/RAR5 magic bytes (and gracefully handles misnamed ZIP/7z files renamed to `.cbr`).
    /// For true RAR archives, uses an optional external `unrar` or `7z` CLI on PATH to stream
    /// entries in memory without unpacking to disk; if neither CLI is available, returns a clear
    /// `FormatError::Unsupported` message so the build stays 100% pure-Rust MSVC-safe.
    pub fn open_cbr(path: &Path) -> Result<Self, FormatError> {
        let mut file = File::open(path)?;
        let mut magic = [0u8; 8];
        let n = file.read(&mut magic)?;
        let header = &magic[..n];

        // Some ".cbr" files distributed online are actually ZIP or 7z archives renamed to .cbr.
        if header.starts_with(ZIP_MAGIC) {
            let mut doc = Self::open_cbz(path)?;
            doc.format = FormatKind::Cbr;
            return Ok(doc);
        }
        if header.starts_with(SEVEN_Z_MAGIC) {
            let mut doc = Self::open_cb7(path)?;
            doc.format = FormatKind::Cbr;
            return Ok(doc);
        }

        let rar_version = detect_rar_magic(header).ok_or_else(|| {
            FormatError::Unsupported(format!(
                "file '{}' does not have a valid RAR4 or RAR5 magic header",
                path.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("archive.cbr")
            ))
        })?;

        let (tool, executable) = find_cbr_cli_tool().ok_or_else(|| {
            FormatError::Unsupported(format!(
                "CBR ({}) archive detected, but neither 'unrar' nor '7z' was found on PATH. Install 7-Zip or UnRAR on PATH to read RAR archives, or convert to CBZ/CB7 for built-in pure-Rust streaming.",
                rar_version.label()
            ))
        })?;

        let raw_entries = list_cbr_entries(tool, &executable, path)?;

        let mut image_entries: Vec<(String, String)> = Vec::new();
        let mut comic_info_candidates: Vec<(String, String)> = Vec::new();

        for raw_name in raw_entries {
            let Ok(clean_name) = sanitize_entry_path(&raw_name) else {
                continue;
            };
            if is_ignored_archive_entry(&clean_name) {
                continue;
            }
            if is_comic_info_filename(&clean_name) {
                comic_info_candidates.push((clean_name, raw_name));
            } else if is_supported_image_path(&clean_name) {
                image_entries.push((clean_name, raw_name));
            }
        }

        comic_info_candidates.sort_by(|a, b| {
            let depth_a = a.0.matches('/').count();
            let depth_b = b.0.matches('/').count();
            depth_a.cmp(&depth_b).then_with(|| natural_cmp(&a.0, &b.0))
        });

        let comic_info = if let Some((_, raw_xml_name)) = comic_info_candidates.first() {
            extract_cbr_entry_to_memory(tool, &executable, path, raw_xml_name)
                .ok()
                .and_then(|bytes| {
                    let xml_str = decode_xml_bytes(&bytes);
                    parse_comic_info_xml(&xml_str).ok()
                })
        } else {
            None
        };

        image_entries.sort_by(|a, b| natural_cmp(&a.0, &b.0));

        let mut raw_entry_map = HashMap::with_capacity(image_entries.len());
        let mut probed = Vec::with_capacity(image_entries.len());

        // Use dimensions from ComicInfo.xml if available; avoid spawning one external process
        // per page just to probe dimensions on huge CBRs (front-end img onLoad also detects wide pages).
        for (clean_name, raw_name) in image_entries {
            raw_entry_map.insert(clean_name.clone(), raw_name);
            probed.push((clean_name, None));
        }

        let fallback_title = title_from_path(path);
        let (pages, metadata, toc) =
            build_document_index(&fallback_title, comic_info.as_ref(), probed);

        Ok(Self {
            path: path.to_path_buf(),
            format: FormatKind::Cbr,
            backend: ArchiveBackend::CbrCli { tool, executable },
            metadata,
            comic_info,
            pages,
            toc,
            raw_entry_map,
            cb7_entry_indices: HashMap::new(),
        })
    }

    /// Access parsed `ComicInfo.xml` metadata if the archive contained one.
    pub fn comic_info(&self) -> Option<&ComicInfo> {
        self.comic_info.as_ref()
    }
}

impl DocumentProvider for ArchiveDocument {
    fn format(&self) -> FormatKind {
        self.format
    }

    fn metadata(&self) -> Result<DocumentMetadata, FormatError> {
        Ok(self.metadata.clone())
    }

    fn table_of_contents(&self) -> Result<Vec<TocEntry>, FormatError> {
        Ok(self.toc.clone())
    }

    fn pages(&self) -> Result<Vec<PageInfo>, FormatError> {
        Ok(self.pages.clone())
    }

    fn read_resource(&self, entry_path: &str) -> Result<ResourcePayload, FormatError> {
        let clean = sanitize_entry_path(entry_path)?;
        let raw_entry = self
            .raw_entry_map
            .get(&clean)
            .ok_or_else(|| FormatError::ResourceNotFound(clean.clone()))?;

        let bytes = match &self.backend {
            ArchiveBackend::Cbz => read_zip_entry(&self.path, raw_entry)?,
            ArchiveBackend::Cb7 => {
                let target_idx = self
                    .cb7_entry_indices
                    .get(&clean)
                    .copied()
                    .ok_or_else(|| FormatError::ResourceNotFound(clean.clone()))?;
                read_cb7_entry_by_index(&self.path, target_idx, raw_entry)?
            }
            ArchiveBackend::ImageFolder => read_folder_entry(&self.path, &clean)?,
            ArchiveBackend::CbrCli { tool, executable } => {
                extract_cbr_entry_to_memory(*tool, executable, &self.path, raw_entry)?
            }
        };

        Ok(ResourcePayload {
            mime_type: mime_for_entry_path(&clean).to_string(),
            bytes,
        })
    }

    fn read_cover(&self) -> Result<Option<ResourcePayload>, FormatError> {
        let cover_page = self
            .pages
            .iter()
            .find(|p| p.is_cover)
            .or_else(|| self.pages.first());

        let Some(page) = cover_page else {
            return Ok(None);
        };

        self.read_resource(&page.resource_path).map(Some)
    }
}

/// Fast direct single-resource streamer for `olive://book/{id}/{entry_path}` and `read_manga_page`.
///
/// Unlike `ArchiveDocument::open`, this reads ONLY the requested entry directly from the archive
/// or folder without scanning or probing every page header in the volume.
/// Supports CBZ, EPUB (ZIP container), CB7, ImageFolder, and CBR.
pub fn read_archive_entry_direct(
    path: &Path,
    format: FormatKind,
    entry_path: &str,
) -> Result<ResourcePayload, FormatError> {
    let clean = sanitize_entry_path(entry_path)?;

    let bytes = match format {
        FormatKind::Cbz | FormatKind::Epub => read_zip_entry_normalized(path, &clean)?,
        FormatKind::Cb7 => read_cb7_entry_by_normalized_path(path, &clean)?,
        FormatKind::ImageFolder => read_folder_entry(path, &clean)?,
        FormatKind::Cbr => read_cbr_entry_direct(path, &clean)?,
        other => {
            return Err(FormatError::Unsupported(format!(
                "direct archive resource streaming is not supported for '{}'",
                other.as_str()
            )));
        }
    };

    Ok(ResourcePayload {
        mime_type: mime_for_entry_path(&clean).to_string(),
        bytes,
    })
}

/// Parse `ComicInfo.xml` into a structured `ComicInfo` record.
pub fn parse_comic_info_xml(xml: &str) -> Result<ComicInfo, FormatError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut info = ComicInfo::default();
    let mut buf = Vec::new();
    let mut tag_stack: Vec<String> = Vec::new();
    let mut text_accum = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let tag_name = local_xml_name(e.name().as_ref());
                if tag_name.eq_ignore_ascii_case("page")
                    && tag_stack
                        .last()
                        .map(|p| p.eq_ignore_ascii_case("pages"))
                        .unwrap_or(false)
                {
                    if let Some(page) = parse_comic_info_page_attrs(&e, &reader) {
                        info.pages.push(page);
                    }
                }
                tag_stack.push(tag_name);
                text_accum.clear();
            }
            Ok(Event::Empty(e)) => {
                let tag_name = local_xml_name(e.name().as_ref());
                if tag_name.eq_ignore_ascii_case("page")
                    && tag_stack
                        .last()
                        .map(|p| p.eq_ignore_ascii_case("pages"))
                        .unwrap_or(false)
                {
                    if let Some(page) = parse_comic_info_page_attrs(&e, &reader) {
                        info.pages.push(page);
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if let Ok(decoded) = e.unescape() {
                    text_accum.push_str(&decoded);
                }
            }
            Ok(Event::CData(e)) => {
                text_accum.push_str(&String::from_utf8_lossy(e.as_ref()));
            }
            Ok(Event::End(_)) => {
                if let Some(tag_name) = tag_stack.pop() {
                    let trimmed = text_accum.trim();
                    if !trimmed.is_empty() {
                        match tag_name.to_ascii_lowercase().as_str() {
                            "title" => info.title = Some(trimmed.to_string()),
                            "series" => info.series = Some(trimmed.to_string()),
                            "volume" => {
                                if let Ok(v) = trimmed.parse::<f64>() {
                                    info.volume = Some(v);
                                }
                            }
                            "number" => {
                                if let Ok(n) = trimmed.parse::<f64>() {
                                    info.number = Some(n);
                                }
                            }
                            "writer" => info.writer = Some(trimmed.to_string()),
                            "penciller" | "author" => {
                                if info.writer.is_none() {
                                    info.writer = Some(trimmed.to_string());
                                }
                            }
                            "summary" => info.summary = Some(trimmed.to_string()),
                            "languageiso" => info.language_iso = Some(trimmed.to_string()),
                            "manga" => info.manga = Some(trimmed.to_string()),
                            _ => {}
                        }
                    }
                }
                text_accum.clear();
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(FormatError::Io(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid ComicInfo.xml: {err}"),
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(info)
}

fn parse_comic_info_page_attrs(
    e: &quick_xml::events::BytesStart<'_>,
    reader: &Reader<&[u8]>,
) -> Option<ComicInfoPage> {
    let mut image_index: Option<u32> = None;
    let mut page_type: Option<String> = None;
    let mut double_page = false;
    let mut image_width: Option<u32> = None;
    let mut image_height: Option<u32> = None;
    let mut bookmark: Option<String> = None;

    for attr in e.attributes().flatten() {
        let key = local_xml_name(attr.key.as_ref());
        let Ok(val) = attr.decode_and_unescape_value(reader.decoder()) else {
            continue;
        };
        let trimmed = val.trim();
        match key.to_ascii_lowercase().as_str() {
            "image" => image_index = trimmed.parse::<u32>().ok(),
            "type" => {
                if !trimmed.is_empty() {
                    if trimmed.eq_ignore_ascii_case("doublepage") {
                        double_page = true;
                    }
                    page_type = Some(trimmed.to_string());
                }
            }
            "doublepage" => {
                if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
                    double_page = true;
                }
            }
            "imagewidth" => image_width = trimmed.parse::<u32>().ok(),
            "imageheight" => image_height = trimmed.parse::<u32>().ok(),
            "bookmark" => {
                if !trimmed.is_empty() {
                    bookmark = Some(trimmed.to_string());
                }
            }
            _ => {}
        }
    }

    Some(ComicInfoPage {
        image_index: image_index?,
        page_type,
        double_page,
        image_width,
        image_height,
        bookmark,
    })
}

fn local_xml_name(raw: &[u8]) -> String {
    let full = String::from_utf8_lossy(raw);
    match full.rsplit_once(':') {
        Some((_, local)) => local.to_string(),
        None => full.into_owned(),
    }
}

/// Returns `true` when dimensions represent a wide landscape spread (`width > height * 1.15`).
pub fn is_wide_spread(width: u32, height: u32) -> bool {
    if height == 0 {
        return false;
    }
    (width as u64) * 100 > (height as u64) * 115
}

/// Check if an archive entry path has a supported image extension.
pub fn is_supported_image_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| SUPPORTED_IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Map an archive entry path extension to a standard MIME type.
pub fn mime_for_entry_path(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("xml") => "application/xml; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("html") | Some("xhtml") => "application/xhtml+xml; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        _ => "application/octet-stream",
    }
}

/// Validate and normalize an archive/folder relative entry path.
///
/// Rejects `..` traversal segments, NUL bytes, leading slashes, and Windows drive prefixes.
pub fn sanitize_entry_path(raw: &str) -> Result<String, FormatError> {
    let replaced = raw.replace('\\', "/");
    if replaced.is_empty() || replaced.contains('\0') || replaced.starts_with('/') {
        return Err(FormatError::ResourceNotFound(format!(
            "invalid resource path: {raw}"
        )));
    }

    let bytes = replaced.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return Err(FormatError::ResourceNotFound(format!(
            "invalid drive-prefixed resource path: {raw}"
        )));
    }

    let mut clean_segments = Vec::new();
    for segment in replaced.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(FormatError::ResourceNotFound(format!(
                "path traversal rejected: {raw}"
            )));
        }
        clean_segments.push(segment);
    }

    if clean_segments.is_empty() {
        return Err(FormatError::ResourceNotFound(format!(
            "empty resource path: {raw}"
        )));
    }

    Ok(clean_segments.join("/"))
}

/// Natural case-insensitive alphanumeric comparison (`page2.png` < `page10.png`).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut chars_a = a.chars().peekable();
    let mut chars_b = b.chars().peekable();

    loop {
        match (chars_a.peek(), chars_b.peek()) {
            (None, None) => break,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(&ca), Some(&cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    let mut num_a = String::new();
                    while let Some(&c) = chars_a.peek() {
                        if c.is_ascii_digit() {
                            num_a.push(c);
                            chars_a.next();
                        } else {
                            break;
                        }
                    }

                    let mut num_b = String::new();
                    while let Some(&c) = chars_b.peek() {
                        if c.is_ascii_digit() {
                            num_b.push(c);
                            chars_b.next();
                        } else {
                            break;
                        }
                    }

                    let trimmed_a = num_a.trim_start_matches('0');
                    let trimmed_b = num_b.trim_start_matches('0');
                    let cmp_val = trimmed_a
                        .len()
                        .cmp(&trimmed_b.len())
                        .then_with(|| trimmed_a.cmp(trimmed_b))
                        .then_with(|| num_a.len().cmp(&num_b.len()));
                    if cmp_val != Ordering::Equal {
                        return cmp_val;
                    }
                } else {
                    chars_a.next();
                    chars_b.next();
                    let la = ca.to_ascii_lowercase();
                    let lb = cb.to_ascii_lowercase();
                    let cmp_ch = la.cmp(&lb);
                    if cmp_ch != Ordering::Equal {
                        return cmp_ch;
                    }
                }
            }
        }
    }

    // Deterministic tie-breaker on original byte sequence.
    a.cmp(b)
}

fn build_document_index(
    fallback_title: &str,
    comic_info: Option<&ComicInfo>,
    probed_entries: Vec<(String, Option<(u32, u32)>)>,
) -> (Vec<PageInfo>, DocumentMetadata, Vec<TocEntry>) {
    let mut page_meta_map: HashMap<u32, &ComicInfoPage> = HashMap::new();
    let mut has_explicit_cover = false;

    if let Some(ci) = comic_info {
        for p in &ci.pages {
            if p.page_type
                .as_deref()
                .map(|t| t.eq_ignore_ascii_case("frontcover"))
                .unwrap_or(false)
            {
                has_explicit_cover = true;
            }
            page_meta_map.insert(p.image_index, p);
        }
    }

    let mut pages = Vec::with_capacity(probed_entries.len());
    let mut toc = Vec::new();
    let mut seen_folders: HashMap<String, ()> = HashMap::new();

    for (idx, (resource_path, probed_dims)) in probed_entries.into_iter().enumerate() {
        let page_index = idx as u32;
        let ci_page = page_meta_map.get(&page_index).copied();

        let width = probed_dims
            .map(|(w, _)| w)
            .or_else(|| ci_page.and_then(|p| p.image_width));
        let height = probed_dims
            .map(|(_, h)| h)
            .or_else(|| ci_page.and_then(|p| p.image_height));

        let wide_from_dims = match (width, height) {
            (Some(w), Some(h)) => is_wide_spread(w, h),
            _ => false,
        };
        let is_spread = wide_from_dims || ci_page.map(|p| p.double_page).unwrap_or(false);

        let is_cover = if has_explicit_cover {
            ci_page
                .and_then(|p| p.page_type.as_deref())
                .map(|t| t.eq_ignore_ascii_case("frontcover"))
                .unwrap_or(false)
        } else {
            page_index == 0
        };

        // Build chapter/folder ToC entries when archive contains subdirectories or ComicInfo bookmarks.
        if let Some(bookmark_label) = ci_page.and_then(|p| p.bookmark.as_deref()) {
            toc.push(TocEntry {
                id: format!("page-{page_index}"),
                label: bookmark_label.to_string(),
                href: format!("page:{page_index}"),
                depth: 0,
            });
        } else if let Some((folder, _)) = resource_path.rsplit_once('/') {
            if !seen_folders.contains_key(folder) {
                seen_folders.insert(folder.to_string(), ());
                let depth = folder.matches('/').count() as u32;
                let label = folder.rsplit('/').next().unwrap_or(folder).to_string();
                toc.push(TocEntry {
                    id: format!("folder-page-{page_index}"),
                    label,
                    href: format!("page:{page_index}"),
                    depth,
                });
            }
        }

        pages.push(PageInfo {
            index: page_index,
            resource_path,
            width,
            height,
            is_spread,
            is_cover,
        });
    }

    // Ensure at least a cover/start ToC entry exists when the volume has pages.
    if toc.is_empty() && !pages.is_empty() {
        toc.push(TocEntry {
            id: "page-0".to_string(),
            label: if pages[0].is_cover {
                "Cover".to_string()
            } else {
                "Page 1".to_string()
            },
            href: "page:0".to_string(),
            depth: 0,
        });
    }

    let metadata = DocumentMetadata {
        title: comic_info
            .and_then(|ci| ci.title.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_title.to_string()),
        author: comic_info.and_then(|ci| ci.writer.clone()),
        series: comic_info.and_then(|ci| ci.series.clone()),
        volume_number: comic_info.and_then(|ci| ci.volume.or(ci.number)),
        description: comic_info.and_then(|ci| ci.summary.clone()),
        language: comic_info.and_then(|ci| ci.language_iso.clone()),
        page_count: Some(pages.len() as u32),
        reading_direction: comic_info.and_then(ComicInfo::reading_direction),
    };

    (pages, metadata, toc)
}

/// Probe image width/height from a streaming reader by inspecting only leading header bytes.
fn probe_reader_image_dimensions<R: Read + ?Sized>(reader: &mut R) -> Option<(u32, u32)> {
    let mut buf = Vec::with_capacity(HEADER_PROBE_INITIAL_BYTES);
    let mut first_limit = (&mut *reader).take(HEADER_PROBE_INITIAL_BYTES as u64);
    if first_limit.read_to_end(&mut buf).is_err() || buf.len() < 12 {
        return None;
    }

    if let Ok(sz) = imagesize::blob_size(&buf) {
        return Some((sz.width as u32, sz.height as u32));
    }

    // If a JPEG has a very large EXIF/ICC profile header past 64 KB, extend up to 512 KB.
    if buf.len() == HEADER_PROBE_INITIAL_BYTES {
        let extra = (HEADER_PROBE_MAX_BYTES - HEADER_PROBE_INITIAL_BYTES) as u64;
        let mut second_limit = (&mut *reader).take(extra);
        if second_limit.read_to_end(&mut buf).is_ok() {
            if let Ok(sz) = imagesize::blob_size(&buf) {
                return Some((sz.width as u32, sz.height as u32));
            }
        }
    }

    None
}

fn is_ignored_archive_entry(clean_name: &str) -> bool {
    clean_name.split('/').any(|seg| {
        seg.eq_ignore_ascii_case("__MACOSX")
            || seg.starts_with('.')
            || seg.eq_ignore_ascii_case("thumbs.db")
            || seg.eq_ignore_ascii_case("desktop.ini")
    })
}

fn is_comic_info_filename(clean_name: &str) -> bool {
    clean_name
        .rsplit('/')
        .next()
        .map(|name| name.eq_ignore_ascii_case("comicinfo.xml"))
        .unwrap_or(false)
}

fn title_from_path(path: &Path) -> String {
    if path.is_dir() {
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string()
    } else {
        path.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string()
    }
}

fn decode_xml_bytes(bytes: &[u8]) -> String {
    // Handle UTF-8 BOM or UTF-16 LE/BE BOM gracefully.
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len() >= 2 {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len() >= 2 {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

fn read_zip_entry(archive_path: &Path, raw_entry_name: &str) -> Result<Vec<u8>, FormatError> {
    let file = File::open(archive_path)?;
    let mut archive = ZipArchive::new(file).map_err(|err| {
        FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("failed to open zip archive: {err}"),
        ))
    })?;

    let mut entry = archive
        .by_name(raw_entry_name)
        .map_err(|_| FormatError::ResourceNotFound(raw_entry_name.to_string()))?;

    let mut out = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
    entry.read_to_end(&mut out)?;
    Ok(out)
}

fn read_zip_entry_normalized(
    archive_path: &Path,
    clean_entry_path: &str,
) -> Result<Vec<u8>, FormatError> {
    let file = File::open(archive_path)?;
    let mut archive = ZipArchive::new(file).map_err(|err| {
        FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("failed to open zip archive: {err}"),
        ))
    })?;

    // Fast path: exact match on forward-slash entry name.
    if let Ok(mut entry) = archive.by_name(clean_entry_path) {
        let mut out = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
        entry.read_to_end(&mut out)?;
        return Ok(out);
    }

    // Fallback: match after normalizing Windows backslashes or leading `./` inside zip headers
    // (with case-insensitive fallback for mismatched XHTML/ZIP casing).
    let mut matched_index: Option<usize> = None;
    let mut case_insensitive_index: Option<usize> = None;
    for idx in 0..archive.len() {
        if let Ok(entry) = archive.by_index(idx) {
            if !entry.is_dir() {
                if let Ok(normalized) = sanitize_entry_path(entry.name()) {
                    if normalized == clean_entry_path {
                        matched_index = Some(idx);
                        break;
                    }
                    if case_insensitive_index.is_none()
                        && normalized.eq_ignore_ascii_case(clean_entry_path)
                    {
                        case_insensitive_index = Some(idx);
                    }
                }
            }
        }
    }

    let Some(idx) = matched_index.or(case_insensitive_index) else {
        return Err(FormatError::ResourceNotFound(clean_entry_path.to_string()));
    };

    let mut entry = archive
        .by_index(idx)
        .map_err(|_| FormatError::ResourceNotFound(clean_entry_path.to_string()))?;
    let mut out = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
    entry.read_to_end(&mut out)?;
    Ok(out)
}

fn read_cb7_entry_by_index(
    archive_path: &Path,
    target_file_index: usize,
    raw_entry_name: &str,
) -> Result<Vec<u8>, FormatError> {
    let mut file = File::open(archive_path)?;
    let len = file.metadata()?.len();
    let password = Password::empty();
    let archive = SevenZArchive::read(&mut file, len, password.as_ref()).map_err(|err| {
        FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("failed to read CB7 header: {err}"),
        ))
    })?;

    if target_file_index >= archive.files.len() {
        return Err(FormatError::ResourceNotFound(raw_entry_name.to_string()));
    }

    let Some(folder_index) = archive.stream_map.file_folder_index[target_file_index] else {
        return Ok(Vec::new());
    };

    let decoder = BlockDecoder::new(folder_index, &archive, password.as_ref(), &mut file);
    let mut extracted: Option<Vec<u8>> = None;

    decoder
        .for_each_entries(&mut |entry, content_reader| {
            if entry.name() == raw_entry_name {
                let mut buf = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
                content_reader.read_to_end(&mut buf)?;
                extracted = Some(buf);
                Ok(false)
            } else {
                io::copy(content_reader, &mut io::sink())?;
                Ok(true)
            }
        })
        .map_err(|err| {
            FormatError::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to stream CB7 entry '{raw_entry_name}': {err}"),
            ))
        })?;

    extracted.ok_or_else(|| FormatError::ResourceNotFound(raw_entry_name.to_string()))
}

fn read_cb7_entry_by_normalized_path(
    archive_path: &Path,
    clean_entry_path: &str,
) -> Result<Vec<u8>, FormatError> {
    let mut file = File::open(archive_path)?;
    let len = file.metadata()?.len();
    let password = Password::empty();
    let archive = SevenZArchive::read(&mut file, len, password.as_ref()).map_err(|err| {
        FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("failed to read CB7 header: {err}"),
        ))
    })?;

    let mut matched: Option<(usize, String)> = None;
    for (idx, entry) in archive.files.iter().enumerate() {
        if entry.is_directory() {
            continue;
        }
        if let Ok(normalized) = sanitize_entry_path(entry.name()) {
            if normalized == clean_entry_path {
                matched = Some((idx, entry.name().to_string()));
                break;
            }
        }
    }

    let Some((target_idx, raw_name)) = matched else {
        return Err(FormatError::ResourceNotFound(clean_entry_path.to_string()));
    };

    let Some(folder_index) = archive.stream_map.file_folder_index[target_idx] else {
        return Ok(Vec::new());
    };

    let decoder = BlockDecoder::new(folder_index, &archive, password.as_ref(), &mut file);
    let mut extracted: Option<Vec<u8>> = None;

    decoder
        .for_each_entries(&mut |entry, content_reader| {
            if entry.name() == raw_name {
                let mut buf = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
                content_reader.read_to_end(&mut buf)?;
                extracted = Some(buf);
                Ok(false)
            } else {
                io::copy(content_reader, &mut io::sink())?;
                Ok(true)
            }
        })
        .map_err(|err| {
            FormatError::Io(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to stream CB7 entry '{clean_entry_path}': {err}"),
            ))
        })?;

    extracted.ok_or_else(|| FormatError::ResourceNotFound(clean_entry_path.to_string()))
}

fn read_folder_entry(folder_path: &Path, clean_entry_path: &str) -> Result<Vec<u8>, FormatError> {
    if !is_supported_image_path(clean_entry_path) {
        return Err(FormatError::ResourceNotFound(clean_entry_path.to_string()));
    }

    let mut candidate = folder_path.to_path_buf();
    for segment in clean_entry_path.split('/') {
        candidate.push(segment);
    }

    // Strict syntactic + canonical containment check so symlinks cannot escape the folder.
    let rel = candidate
        .strip_prefix(folder_path)
        .map_err(|_| FormatError::ResourceNotFound(clean_entry_path.to_string()))?;
    for comp in rel.components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(FormatError::ResourceNotFound(clean_entry_path.to_string()));
        }
    }

    let canon_folder = fs::canonicalize(folder_path)
        .map_err(|_| FormatError::ResourceNotFound(clean_entry_path.to_string()))?;
    let canon_candidate = fs::canonicalize(&candidate)
        .map_err(|_| FormatError::ResourceNotFound(clean_entry_path.to_string()))?;

    if !canon_candidate.starts_with(&canon_folder) || !canon_candidate.is_file() {
        return Err(FormatError::ResourceNotFound(clean_entry_path.to_string()));
    }

    Ok(fs::read(canon_candidate)?)
}

fn read_cbr_entry_direct(archive_path: &Path, clean_entry_path: &str) -> Result<Vec<u8>, FormatError> {
    let mut file = File::open(archive_path)?;
    let mut magic = [0u8; 8];
    let n = file.read(&mut magic)?;
    let header = &magic[..n];

    if header.starts_with(ZIP_MAGIC) {
        return read_zip_entry_normalized(archive_path, clean_entry_path);
    }
    if header.starts_with(SEVEN_Z_MAGIC) {
        return read_cb7_entry_by_normalized_path(archive_path, clean_entry_path);
    }

    let rar_version = detect_rar_magic(header).ok_or_else(|| {
        FormatError::Unsupported("invalid CBR archive header (not RAR4/RAR5)".to_string())
    })?;

    let (tool, executable) = find_cbr_cli_tool().ok_or_else(|| {
        FormatError::Unsupported(format!(
            "CBR ({}) archive detected, but neither 'unrar' nor '7z' was found on PATH.",
            rar_version.label()
        ))
    })?;

    let entries = list_cbr_entries(tool, &executable, archive_path)?;
    let matched = entries
        .into_iter()
        .find(|raw| sanitize_entry_path(raw).ok().as_deref() == Some(clean_entry_path))
        .ok_or_else(|| FormatError::ResourceNotFound(clean_entry_path.to_string()))?;

    extract_cbr_entry_to_memory(tool, &executable, archive_path, &matched)
}

fn find_cbr_cli_tool() -> Option<(CbrCliTool, PathBuf)> {
    let candidates: &[(&str, CbrCliTool)] = if cfg!(target_os = "windows") {
        &[
            ("unrar.exe", CbrCliTool::Unrar),
            ("UnRAR.exe", CbrCliTool::Unrar),
            ("7z.exe", CbrCliTool::SevenZip),
            ("7za.exe", CbrCliTool::SevenZip),
            ("7zz.exe", CbrCliTool::SevenZip),
        ]
    } else {
        &[
            ("unrar", CbrCliTool::Unrar),
            ("7z", CbrCliTool::SevenZip),
            ("7za", CbrCliTool::SevenZip),
            ("7zz", CbrCliTool::SevenZip),
        ]
    };

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for (exe_name, tool) in candidates {
            let full = dir.join(exe_name);
            if full.is_file() {
                return Some((*tool, full));
            }
        }
    }
    None
}

fn configure_hidden_command(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

fn list_cbr_entries(
    tool: CbrCliTool,
    executable: &Path,
    archive_path: &Path,
) -> Result<Vec<String>, FormatError> {
    let mut cmd = Command::new(executable);
    configure_hidden_command(&mut cmd);

    match tool {
        CbrCliTool::Unrar => {
            cmd.arg("lb").arg("-p-").arg("--").arg(archive_path);
        }
        CbrCliTool::SevenZip => {
            cmd.arg("l").arg("-slt").arg("-p").arg("-y").arg("--").arg(archive_path);
        }
    }

    let output = cmd.output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("CBR listing failed: {}", stderr.trim()),
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    match tool {
        CbrCliTool::Unrar => Ok(stdout
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(String::from)
            .collect()),
        CbrCliTool::SevenZip => Ok(parse_7z_slt_file_list(&stdout)),
    }
}

fn parse_7z_slt_file_list(stdout: &str) -> Vec<String> {
    let mut entries = Vec::new();
    let mut in_entries_section = false;
    let mut current_path: Option<String> = None;
    let mut current_is_folder = false;

    for raw_line in stdout.lines() {
        let line = raw_line.trim_end_matches('\r');
        if !in_entries_section {
            if line.starts_with("----------") {
                in_entries_section = true;
            }
            continue;
        }

        if line.trim().is_empty() {
            if let Some(p) = current_path.take() {
                if !current_is_folder {
                    entries.push(p);
                }
            }
            current_is_folder = false;
            continue;
        }

        if let Some(val) = line.strip_prefix("Path = ") {
            current_path = Some(val.to_string());
        } else if let Some(val) = line.strip_prefix("Folder = ") {
            current_is_folder = val.trim() == "+";
        }
    }

    if let Some(p) = current_path {
        if !current_is_folder {
            entries.push(p);
        }
    }

    entries
}

fn extract_cbr_entry_to_memory(
    tool: CbrCliTool,
    executable: &Path,
    archive_path: &Path,
    raw_entry_name: &str,
) -> Result<Vec<u8>, FormatError> {
    if raw_entry_name.starts_with('@') {
        return Err(FormatError::ResourceNotFound(raw_entry_name.to_string()));
    }

    let mut cmd = Command::new(executable);
    configure_hidden_command(&mut cmd);

    match tool {
        CbrCliTool::Unrar => {
            cmd.arg("p")
                .arg("-inul")
                .arg("-idq")
                .arg("-p-")
                .arg("--")
                .arg(archive_path)
                .arg(raw_entry_name);
        }
        CbrCliTool::SevenZip => {
            cmd.arg("x")
                .arg("-so")
                .arg("-bd")
                .arg("-p")
                .arg("-y")
                .arg("--")
                .arg(archive_path)
                .arg(raw_entry_name);
        }
    }

    let output = cmd.output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("CBR extraction failed for '{raw_entry_name}': {}", stderr.trim()),
        )));
    }

    Ok(output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    /// Construct a minimal valid PNG byte sequence with the requested width and height
    /// in its IHDR chunk so `imagesize` probes exact dimensions without decoding pixels.
    fn make_png_header_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(45);
        // 8-byte PNG signature
        bytes.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        // IHDR length = 13
        bytes.extend_from_slice(&13u32.to_be_bytes());
        // IHDR chunk type
        bytes.extend_from_slice(b"IHDR");
        // Width, height
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        // Bit depth (8), color type (2 = RGB), compression (0), filter (0), interlace (0)
        bytes.extend_from_slice(&[8, 2, 0, 0, 0]);
        // Dummy CRC for IHDR
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        // IEND chunk
        bytes.extend_from_slice(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82]);
        bytes
    }

    #[test]
    fn natural_sort_orders_numeric_page_segments_correctly() {
        let mut items = vec![
            "ch1/page10.png",
            "ch1/page2.png",
            "ch1/page1.png",
            "ch2/page1.png",
            "ch10/page1.png",
            "ch1/page02.png",
        ];
        items.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            items,
            vec![
                "ch1/page1.png",
                "ch1/page2.png",
                "ch1/page02.png",
                "ch1/page10.png",
                "ch2/page1.png",
                "ch10/page1.png",
            ]
        );
    }

    #[test]
    fn parse_comic_info_extracts_metadata_rtl_and_page_flags() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <ComicInfo>
            <Title>The Olive Chronicles &amp; Sketches</Title>
            <Series>Olive Archive</Series>
            <Volume>3</Volume>
            <Number>12.5</Number>
            <Writer>K. Sato</Writer>
            <Summary>A calm journey through a paper library.</Summary>
            <LanguageISO>en</LanguageISO>
            <Manga>YesAndRightToLeft</Manga>
            <Pages>
                <Page Image="0" Type="FrontCover" />
                <Page Image="1" Type="Story" Bookmark="Chapter 1" />
                <Page Image="2" Type="DoublePage" DoublePage="true" />
            </Pages>
        </ComicInfo>"#;

        let parsed = parse_comic_info_xml(xml).expect("parse ComicInfo.xml");
        assert_eq!(
            parsed.title.as_deref(),
            Some("The Olive Chronicles & Sketches")
        );
        assert_eq!(parsed.series.as_deref(), Some("Olive Archive"));
        assert_eq!(parsed.volume, Some(3.0));
        assert_eq!(parsed.number, Some(12.5));
        assert_eq!(parsed.writer.as_deref(), Some("K. Sato"));
        assert_eq!(
            parsed.summary.as_deref(),
            Some("A calm journey through a paper library.")
        );
        assert_eq!(parsed.reading_direction().as_deref(), Some("rtl"));
        assert_eq!(parsed.pages.len(), 3);
        assert_eq!(parsed.pages[0].page_type.as_deref(), Some("FrontCover"));
        assert_eq!(parsed.pages[1].bookmark.as_deref(), Some("Chapter 1"));
        assert!(parsed.pages[2].double_page);
    }

    #[test]
    fn cbz_provider_parses_comic_info_natural_sorts_and_detects_wide_spreads() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cbz_path = tmp.path().join("Vol 01.cbz");

        let cover_png = make_png_header_bytes(900, 1400);
        let page2_png = make_png_header_bytes(900, 1400);
        let wide_png = make_png_header_bytes(2200, 1400); // 2200 > 1400 * 1.15 (1610)
        let page10_png = make_png_header_bytes(1000, 1400);

        let comic_info_xml = r#"<?xml version="1.0"?>
        <ComicInfo>
            <Title>Autumn Ink</Title>
            <Series>Quiet Tales</Series>
            <Volume>1</Volume>
            <Writer>M. Lin</Writer>
            <Summary>Illustrated ink stories.</Summary>
            <Manga>YesAndRightToLeft</Manga>
            <Pages>
                <Page Image="0" Type="FrontCover" />
                <Page Image="1" Bookmark="Opening" />
            </Pages>
        </ComicInfo>"#;

        {
            let file = File::create(&cbz_path).expect("create cbz");
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

            // Insert intentionally out of natural order plus ignored __MACOSX entry.
            zip.start_file("page10.png", opts).expect("start p10");
            zip.write_all(&page10_png).expect("write p10");

            zip.start_file("page3_spread.png", opts).expect("start p3");
            zip.write_all(&wide_png).expect("write p3");

            zip.start_file("page2.png", opts).expect("start p2");
            zip.write_all(&page2_png).expect("write p2");

            zip.start_file("page1.png", opts).expect("start p1");
            zip.write_all(&cover_png).expect("write p1");

            zip.start_file("ComicInfo.xml", opts).expect("start xml");
            zip.write_all(comic_info_xml.as_bytes()).expect("write xml");

            zip.start_file("__MACOSX/._page1.png", opts)
                .expect("start macosx");
            zip.write_all(b"junk").expect("write junk");

            zip.finish().expect("finish zip");
        }

        let doc = ArchiveDocument::open_cbz(&cbz_path).expect("open_cbz");
        assert_eq!(doc.format(), FormatKind::Cbz);

        let meta = doc.metadata().expect("metadata");
        assert_eq!(meta.title, "Autumn Ink");
        assert_eq!(meta.series.as_deref(), Some("Quiet Tales"));
        assert_eq!(meta.volume_number, Some(1.0));
        assert_eq!(meta.author.as_deref(), Some("M. Lin"));
        assert_eq!(meta.reading_direction.as_deref(), Some("rtl"));
        assert_eq!(meta.page_count, Some(4));

        let pages = doc.pages().expect("pages");
        assert_eq!(pages.len(), 4);
        assert_eq!(pages[0].resource_path, "page1.png");
        assert_eq!(pages[1].resource_path, "page2.png");
        assert_eq!(pages[2].resource_path, "page3_spread.png");
        assert_eq!(pages[3].resource_path, "page10.png");

        // Verify probed header dimensions and spread/cover flags.
        assert!(pages[0].is_cover);
        assert!(!pages[0].is_spread);
        assert_eq!(pages[0].width, Some(900));
        assert_eq!(pages[0].height, Some(1400));

        assert!(!pages[1].is_cover);
        assert!(!pages[1].is_spread);

        assert!(pages[2].is_spread);
        assert_eq!(pages[2].width, Some(2200));
        assert_eq!(pages[2].height, Some(1400));

        assert!(!pages[3].is_spread);

        // Verify cover & direct streaming resource payload.
        let cover = doc.read_cover().expect("read_cover").expect("cover present");
        assert_eq!(cover.mime_type, "image/png");
        assert_eq!(cover.bytes, cover_png);

        let streamed = read_archive_entry_direct(&cbz_path, FormatKind::Cbz, "page3_spread.png")
            .expect("direct stream");
        assert_eq!(streamed.mime_type, "image/png");
        assert_eq!(streamed.bytes, wide_png);

        // Traversal must be rejected.
        assert!(doc.read_resource("../secret.png").is_err());
        assert!(read_archive_entry_direct(&cbz_path, FormatKind::Cbz, "../secret.png").is_err());
    }

    #[test]
    fn loose_image_folder_provider_sorts_probes_and_guards_traversal() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let chapter_dir = tmp.path().join("Chapter 04");
        fs::create_dir_all(&chapter_dir).expect("create dir");

        let p1 = make_png_header_bytes(800, 1200);
        let p2 = make_png_header_bytes(1600, 1200); // wide spread
        let p10 = make_png_header_bytes(800, 1200);

        fs::write(chapter_dir.join("img_10.png"), &p10).expect("write p10");
        fs::write(chapter_dir.join("img_1.png"), &p1).expect("write p1");
        fs::write(chapter_dir.join("img_2.png"), &p2).expect("write p2");
        fs::write(chapter_dir.join("notes.txt"), b"ignored").expect("write txt");
        fs::write(chapter_dir.join(".hidden.png"), &p1).expect("write hidden");

        let doc = ArchiveDocument::open_image_folder(&chapter_dir).expect("open folder");
        assert_eq!(doc.format(), FormatKind::ImageFolder);
        assert_eq!(doc.metadata().expect("meta").title, "Chapter 04");

        let pages = doc.pages().expect("pages");
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0].resource_path, "img_1.png");
        assert!(pages[0].is_cover);
        assert!(!pages[0].is_spread);

        assert_eq!(pages[1].resource_path, "img_2.png");
        assert!(pages[1].is_spread);
        assert_eq!(pages[1].width, Some(1600));
        assert_eq!(pages[1].height, Some(1200));

        assert_eq!(pages[2].resource_path, "img_10.png");

        let loaded = doc.read_resource("img_2.png").expect("read img_2");
        assert_eq!(loaded.bytes, p2);
        assert!(doc.read_resource("../outside.png").is_err());
    }

    #[test]
    fn cbr_magic_detection_identifies_rar4_and_rar5_headers() {
        assert_eq!(detect_rar_magic(RAR4_MAGIC), Some(RarVersion::Rar4));
        assert_eq!(detect_rar_magic(RAR5_MAGIC), Some(RarVersion::Rar5));
        assert_eq!(detect_rar_magic(b"not a rar header"), None);

        // Non-RAR, non-ZIP, non-7z .cbr returns clear FormatError::Unsupported.
        let tmp = tempfile::tempdir().expect("tempdir");
        let bogus = tmp.path().join("corrupt.cbr");
        fs::write(&bogus, b"INVALID_HEADER_BYTES").expect("write bogus");
        let err = ArchiveDocument::open_cbr(&bogus).expect_err("expected unsupported error");
        assert!(matches!(err, FormatError::Unsupported(_)));
    }
}
