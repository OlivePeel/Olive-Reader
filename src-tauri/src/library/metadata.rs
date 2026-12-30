use crate::db::{ensure_series, sync_book_fts};
use crate::portable::PortablePaths;
use chrono::Utc;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
#[cfg(test)]
use image::ImageFormat;
use quick_xml::events::Event;
use quick_xml::Reader;
use rusqlite::{params, Connection, OptionalExtension};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::Mutex;
use thiserror::Error;
use zip::ZipArchive;

/// Maximum thumbnail width in pixels when caching cover art (aspect ratio preserved).
pub const COVER_MAX_WIDTH: u32 = 420;

const MAX_XML_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COVER_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TEXT_HEADER_BYTES: usize = 64 * 1024;
const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif"];
const DECODABLE_COVER_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp"];

#[derive(Debug, Error)]
pub enum MetadataError {
    #[error("io error reading metadata: {0}")]
    Io(#[from] std::io::Error),
    #[error("zip archive error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("image processing error: {0}")]
    Image(#[from] image::ImageError),
    #[error("database error updating metadata: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("invalid cover image: {0}")]
    InvalidCover(String),
    #[error("database lock poisoned while updating metadata")]
    LockPoisoned,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExtractedMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub series: Option<String>,
    pub volume_number: Option<f64>,
    pub description: Option<String>,
    pub cover_bytes: Option<Vec<u8>>,
}

/// Natural human sort comparator (`page2.png` before `page10.png`, case-insensitive).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ai = a.bytes().peekable();
    let mut bi = b.bytes().peekable();

    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ac), Some(bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut a_digits = Vec::new();
                while let Some(&d) = ai.peek() {
                    if d.is_ascii_digit() {
                        a_digits.push(d);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut b_digits = Vec::new();
                while let Some(&d) = bi.peek() {
                    if d.is_ascii_digit() {
                        b_digits.push(d);
                        bi.next();
                    } else {
                        break;
                    }
                }

                let a_trimmed = strip_leading_zeros(&a_digits);
                let b_trimmed = strip_leading_zeros(&b_digits);
                let ord = a_trimmed
                    .len()
                    .cmp(&b_trimmed.len())
                    .then_with(|| a_trimmed.cmp(b_trimmed))
                    .then_with(|| a_digits.len().cmp(&b_digits.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(ac), Some(bc)) => {
                let ord = ac.to_ascii_lowercase().cmp(&bc.to_ascii_lowercase());
                if ord != Ordering::Equal {
                    return ord;
                }
                ai.next();
                bi.next();
            }
        }
    }
}

fn strip_leading_zeros(digits: &[u8]) -> &[u8] {
    let first_non_zero = digits
        .iter()
        .position(|&b| b != b'0')
        .unwrap_or(digits.len().saturating_sub(1));
    &digits[first_non_zero..]
}

/// Extract metadata and optional cover image bytes for a library book path.
pub fn extract_metadata_for_path(
    abs_path: &Path,
    format: &str,
    is_folder: bool,
) -> Result<ExtractedMetadata, MetadataError> {
    if is_folder || format.eq_ignore_ascii_case("folder") {
        return extract_image_folder_metadata(abs_path);
    }

    match format.to_ascii_lowercase().as_str() {
        "epub" => extract_epub_metadata(abs_path),
        "cbz" => extract_cbz_metadata(abs_path),
        "cb7" => extract_archive_doc_metadata(abs_path, true),
        "cbr" => extract_archive_doc_metadata(abs_path, false),
        "txt" => extract_text_metadata(abs_path, false),
        "md" | "markdown" => extract_text_metadata(abs_path, true),
        _ => Ok(ExtractedMetadata::default()),
    }
}

fn extract_archive_doc_metadata(
    path: &Path,
    is_cb7: bool,
) -> Result<ExtractedMetadata, MetadataError> {
    use crate::formats::archive::ArchiveDocument;
    use crate::formats::DocumentProvider;

    let doc = if is_cb7 {
        ArchiveDocument::open_cb7(path)
    } else {
        ArchiveDocument::open_cbr(path)
    }
    .map_err(|e| MetadataError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e)))?;

    let mut meta = ExtractedMetadata::default();
    if let Ok(doc_meta) = doc.metadata() {
        meta.title = Some(doc_meta.title).filter(|t| !t.trim().is_empty());
        meta.author = doc_meta.author;
        meta.series = doc_meta.series;
        meta.volume_number = doc_meta.volume_number;
        meta.description = doc_meta.description;
    }
    if let Ok(Some(cover)) = doc.read_cover() {
        if (cover.bytes.len() as u64) <= MAX_COVER_BYTES {
            meta.cover_bytes = Some(cover.bytes);
        }
    }
    Ok(meta)
}

/// Extract OPF metadata and cover image from an EPUB 2/3 archive without unpacking to disk.
pub fn extract_epub_metadata(path: &Path) -> Result<ExtractedMetadata, MetadataError> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)?;

    let opf_path = find_epub_opf_path(&mut archive);
    let Some(opf_path) = opf_path else {
        return Ok(ExtractedMetadata::default());
    };

    let Some(opf_bytes) = read_zip_entry_bounded(&mut archive, &opf_path, MAX_XML_BYTES) else {
        return Ok(ExtractedMetadata::default());
    };
    let opf_xml = String::from_utf8_lossy(&opf_bytes);
    let (mut meta, cover_href) = parse_epub_opf(&opf_xml);

    if let Some(href) = cover_href {
        let base_dir = opf_path
            .rsplit_once('/')
            .map(|(dir, _)| dir)
            .unwrap_or("");
        if let Some(resolved) = resolve_zip_relative_path(base_dir, &href) {
            if let Some(bytes) = read_zip_entry_bounded(&mut archive, &resolved, MAX_COVER_BYTES) {
                meta.cover_bytes = Some(bytes);
            }
        }
    }

    Ok(meta)
}

/// Extract `ComicInfo.xml` metadata and first natural-sorted image cover from a CBZ archive.
pub fn extract_cbz_metadata(path: &Path) -> Result<ExtractedMetadata, MetadataError> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)?;

    let mut comic_info_name: Option<String> = None;
    let mut image_entries: Vec<String> = Vec::new();

    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index(i) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        if is_ignored_archive_entry(&name) {
            continue;
        }

        let basename = name.rsplit('/').next().unwrap_or(&name);
        if comic_info_name.is_none() && basename.eq_ignore_ascii_case("comicinfo.xml") {
            comic_info_name = Some(entry.name().to_string());
            continue;
        }

        if has_extension(&name, IMAGE_EXTENSIONS) {
            image_entries.push(entry.name().to_string());
        }
    }

    image_entries.sort_by(|a, b| natural_cmp(a, b));

    let mut meta = ExtractedMetadata::default();
    let mut front_cover_index: Option<usize> = None;

    if let Some(ci_name) = comic_info_name {
        if let Some(bytes) = read_zip_entry_bounded(&mut archive, &ci_name, MAX_XML_BYTES) {
            let xml = String::from_utf8_lossy(&bytes);
            let (parsed, cover_idx) = parse_comic_info_xml(&xml);
            meta = parsed;
            front_cover_index = cover_idx;
        }
    }

    let cover_entry = front_cover_index
        .and_then(|idx| image_entries.get(idx))
        .filter(|entry| has_extension(entry, DECODABLE_COVER_EXTENSIONS))
        .or_else(|| {
            image_entries
                .iter()
                .find(|entry| has_extension(entry, DECODABLE_COVER_EXTENSIONS))
        })
        .or_else(|| image_entries.first())
        .cloned();

    if let Some(entry_name) = cover_entry {
        if let Some(bytes) = read_zip_entry_bounded(&mut archive, &entry_name, MAX_COVER_BYTES) {
            meta.cover_bytes = Some(bytes);
        }
    }

    Ok(meta)
}

/// Extract optional `ComicInfo.xml` and first natural-sorted image cover from a loose folder.
pub fn extract_image_folder_metadata(dir: &Path) -> Result<ExtractedMetadata, MetadataError> {
    if !dir.is_dir() {
        return Ok(ExtractedMetadata::default());
    }

    let mut images: Vec<(String, std::path::PathBuf)> = Vec::new();
    let mut comic_info_path: Option<std::path::PathBuf> = None;

    for entry in fs::read_dir(dir)?.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if comic_info_path.is_none() && name.eq_ignore_ascii_case("comicinfo.xml") {
            comic_info_path = Some(p);
            continue;
        }
        if has_extension(name, IMAGE_EXTENSIONS) {
            images.push((name.to_string(), p));
        }
    }

    images.sort_by(|a, b| natural_cmp(&a.0, &b.0));

    let mut meta = ExtractedMetadata::default();
    let mut front_cover_index: Option<usize> = None;

    if let Some(ci_path) = comic_info_path {
        if let Ok(bytes) = read_file_bounded(&ci_path, MAX_XML_BYTES) {
            let xml = String::from_utf8_lossy(&bytes);
            let (parsed, cover_idx) = parse_comic_info_xml(&xml);
            meta = parsed;
            front_cover_index = cover_idx;
        }
    }

    let selected = front_cover_index
        .and_then(|idx| images.get(idx))
        .filter(|(name, _)| has_extension(name, DECODABLE_COVER_EXTENSIONS))
        .or_else(|| {
            images
                .iter()
                .find(|(name, _)| has_extension(name, DECODABLE_COVER_EXTENSIONS))
        })
        .or_else(|| images.first());

    if let Some((_, cover_path)) = selected {
        if let Ok(bytes) = read_file_bounded(cover_path, MAX_COVER_BYTES) {
            meta.cover_bytes = Some(bytes);
        }
    }

    Ok(meta)
}

/// Extract title/author/series metadata from YAML frontmatter or first `# Heading` in TXT/MD.
pub fn extract_text_metadata(
    path: &Path,
    is_markdown: bool,
) -> Result<ExtractedMetadata, MetadataError> {
    let mut file = File::open(path)?;
    let mut buf = vec![0u8; MAX_TEXT_HEADER_BYTES];
    let n = file.read(&mut buf)?;
    buf.truncate(n);

    let raw = String::from_utf8_lossy(&buf);
    let content = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    let mut meta = ExtractedMetadata::default();

    let lines: Vec<&str> = content.lines().collect();
    let mut body_start = 0usize;

    // Parse YAML frontmatter if present at the top of the document.
    if lines.first().map(|l| l.trim()) == Some("---") {
        if let Some(close_idx) = lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, line)| matches!(line.trim(), "---" | "..."))
            .map(|(idx, _)| idx)
        {
            for line in &lines[1..close_idx] {
                if let Some((key, val)) = line.split_once(':') {
                    let key_lower = key.trim().to_ascii_lowercase();
                    let cleaned = unquote_yaml_value(val);
                    if cleaned.is_empty() {
                        continue;
                    }
                    match key_lower.as_str() {
                        "title" if meta.title.is_none() => meta.title = Some(cleaned),
                        "author" | "creator" if meta.author.is_none() => meta.author = Some(cleaned),
                        "series" if meta.series.is_none() => meta.series = Some(cleaned),
                        "volume" | "volume_number" | "book" if meta.volume_number.is_none() => {
                            meta.volume_number = cleaned.parse::<f64>().ok();
                        }
                        "description" | "summary" if meta.description.is_none() => {
                            meta.description = Some(cleaned);
                        }
                        _ => {}
                    }
                }
            }
            body_start = close_idx + 1;
        }
    }

    // Look for first `# Heading` (ATX H1) in the remaining lines.
    if meta.title.is_none() {
        for line in lines.iter().skip(body_start).take(60) {
            let trimmed = line.trim();
            if let Some(heading) = trimmed.strip_prefix("# ") {
                let clean = heading.trim().trim_end_matches('#').trim();
                if !clean.is_empty() {
                    meta.title = Some(clean.to_string());
                    break;
                }
            }
        }
    }

    // For plain TXT files without frontmatter or `# Heading`, recognize simple header lines.
    if !is_markdown && (meta.title.is_none() || meta.author.is_none()) {
        for line in lines.iter().skip(body_start).take(20) {
            let trimmed = line.trim();
            if let Some(rest) = strip_ascii_prefix_ci(trimmed, "title:") {
                let val = rest.trim();
                if meta.title.is_none() && !val.is_empty() {
                    meta.title = Some(val.to_string());
                }
            } else if let Some(rest) = strip_ascii_prefix_ci(trimmed, "author:") {
                let val = rest.trim();
                if meta.author.is_none() && !val.is_empty() {
                    meta.author = Some(val.to_string());
                }
            }
        }
    }

    Ok(meta)
}

/// Resize raw cover image bytes to at most `COVER_MAX_WIDTH` pixels wide (preserving aspect ratio)
/// and atomically save as PNG into `<PortableRoot>/data/cache/covers/{book_id}.png`.
/// Returns the relative cache filename (`"{book_id}.png"`).
pub fn save_cover_thumbnail(
    paths: &PortablePaths,
    book_id: i64,
    raw_bytes: &[u8],
) -> Result<String, MetadataError> {
    if raw_bytes.is_empty() {
        return Err(MetadataError::InvalidCover("cover image payload is empty".to_string()));
    }

    fs::create_dir_all(&paths.covers_dir)?;
    let img = image::load_from_memory(raw_bytes)?;
    let (width, height) = (img.width(), img.height());
    if width == 0 || height == 0 {
        return Err(MetadataError::InvalidCover(
            "cover image has zero dimensions".to_string(),
        ));
    }

    let resized = if width > COVER_MAX_WIDTH {
        let target_h = ((height as u64 * COVER_MAX_WIDTH as u64) / width as u64).max(1) as u32;
        img.resize(COVER_MAX_WIDTH, target_h, FilterType::Triangle)
    } else {
        img
    };

    let mut png_cursor = Cursor::new(Vec::new());
    let encoder = PngEncoder::new_with_quality(
        &mut png_cursor,
        CompressionType::Fast,
        PngFilterType::Adaptive,
    );
    resized.write_with_encoder(encoder)?;
    let png_bytes = png_cursor.into_inner();

    // Remove any stale cached cover extensions so `olive://cover/{book_id}` always serves the PNG.
    for ext in ["webp", "jpg", "jpeg"] {
        let stale = paths.covers_dir.join(format!("{book_id}.{ext}"));
        if stale.is_file() {
            let _ = fs::remove_file(stale);
        }
    }

    let file_name = format!("{book_id}.png");
    let final_path = paths.covers_dir.join(&file_name);
    let tmp_path = paths.covers_dir.join(format!("{book_id}.png.tmp"));

    fs::write(&tmp_path, png_bytes)?;
    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&tmp_path, &final_path)?;

    Ok(file_name)
}

/// Extract embedded metadata and cover art for `book_id`, updating `books`, `series`,
/// `cover_cache_path`, and the FTS5 index.
///
/// Only overwrites empty fields or default filename-derived titles so manual user edits
/// are preserved across rescans.
pub fn enrich_book_metadata_and_cover(
    paths: &PortablePaths,
    conn: &Connection,
    book_id: i64,
    abs_path: &Path,
    format: &str,
    is_folder: bool,
) -> Result<bool, MetadataError> {
    let row: Option<(
        String,
        Option<String>,
        Option<i64>,
        Option<f64>,
        i64,
        Option<String>,
        Option<String>,
    )> = conn
        .query_row(
            "SELECT title, author, series_id, volume_number, category_id, description, cover_cache_path
             FROM books
             WHERE id = ?1",
            params![book_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?;

    let Some((
        current_title,
        current_author,
        current_series_id,
        current_volume_number,
        category_id,
        current_description,
        current_cover_cache_path,
    )) = row
    else {
        return Ok(false);
    };

    let extracted = extract_metadata_for_path(abs_path, format, is_folder)?;

    let default_filename_title = if is_folder {
        abs_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Untitled Chapter")
    } else {
        abs_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
    };

    let is_default_title = current_title.trim().is_empty()
        || current_title == default_filename_title
        || current_title == "Untitled"
        || current_title == "Untitled Chapter";

    let mut changed = false;

    let next_title = match extracted.title.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() && is_default_title && t != current_title => {
            changed = true;
            t.to_string()
        }
        _ => current_title,
    };

    let next_author = match (
        current_author.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        extracted.author.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(a)) => {
            changed = true;
            Some(a.to_string())
        }
        _ => current_author,
    };

    let next_series_id = match (
        current_series_id,
        extracted.series.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(series_name)) => {
            let sid = ensure_series(conn, series_name, category_id)?;
            changed = true;
            Some(sid)
        }
        _ => current_series_id,
    };

    let next_volume_number = match (current_volume_number, extracted.volume_number) {
        (None, Some(vol)) if vol.is_finite() => {
            changed = true;
            Some(vol)
        }
        _ => current_volume_number,
    };

    let next_description = match (
        current_description.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        extracted.description.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(desc)) => {
            changed = true;
            Some(desc.to_string())
        }
        _ => current_description,
    };

    let has_valid_cached_cover = current_cover_cache_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|file_name| paths.covers_dir.join(file_name).is_file())
        .unwrap_or(false);

    let had_stale_cover_path = current_cover_cache_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        && !has_valid_cached_cover;

    let mut next_cover_cache_path = current_cover_cache_path;
    if !has_valid_cached_cover {
        if let Some(ref raw_cover) = extracted.cover_bytes {
            if let Ok(cache_file) = save_cover_thumbnail(paths, book_id, raw_cover) {
                next_cover_cache_path = Some(cache_file);
                changed = true;
            } else if had_stale_cover_path {
                next_cover_cache_path = None;
                changed = true;
            }
        } else if had_stale_cover_path {
            next_cover_cache_path = None;
            changed = true;
        }
    }

    if changed {
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE books
             SET title = ?1,
                 author = ?2,
                 series_id = ?3,
                 volume_number = ?4,
                 description = ?5,
                 cover_cache_path = ?6,
                 updated_at = ?7
             WHERE id = ?8",
            params![
                next_title,
                next_author,
                next_series_id,
                next_volume_number,
                next_description,
                next_cover_cache_path,
                now,
                book_id
            ],
        )?;

        sync_book_fts(conn, book_id)?;
    }

    Ok(changed)
}

/// Lock-friendly variant of `enrich_book_metadata_and_cover` that performs archive reading,
/// image decoding, resizing, and PNG encoding WITHOUT holding the SQLite mutex, so concurrent
/// UI commands never stall during large scans.
pub fn enrich_book_metadata_and_cover_with_mutex(
    paths: &PortablePaths,
    db: &Mutex<Connection>,
    book_id: i64,
    abs_path: &Path,
    format: &str,
    is_folder: bool,
) -> Result<bool, MetadataError> {
    let row: Option<(
        String,
        Option<String>,
        Option<i64>,
        Option<f64>,
        i64,
        Option<String>,
        Option<String>,
    )> = {
        let conn = db.lock().map_err(|_| MetadataError::LockPoisoned)?;
        conn.query_row(
            "SELECT title, author, series_id, volume_number, category_id, description, cover_cache_path
             FROM books
             WHERE id = ?1",
            params![book_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?
    };

    let Some((
        current_title,
        current_author,
        current_series_id,
        current_volume_number,
        category_id,
        current_description,
        current_cover_cache_path,
    )) = row
    else {
        return Ok(false);
    };

    // Perform all disk/ZIP/image work outside the DB lock.
    let extracted = extract_metadata_for_path(abs_path, format, is_folder)?;

    let default_filename_title = if is_folder {
        abs_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Untitled Chapter")
    } else {
        abs_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
    };

    let is_default_title = current_title.trim().is_empty()
        || current_title == default_filename_title
        || current_title == "Untitled"
        || current_title == "Untitled Chapter";

    let mut changed = false;

    let next_title = match extracted.title.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() && is_default_title && t != current_title => {
            changed = true;
            t.to_string()
        }
        _ => current_title,
    };

    let next_author = match (
        current_author.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        extracted.author.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(a)) => {
            changed = true;
            Some(a.to_string())
        }
        _ => current_author,
    };

    let pending_series_name = match (
        current_series_id,
        extracted.series.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(series_name)) => Some(series_name.to_string()),
        _ => None,
    };

    let next_volume_number = match (current_volume_number, extracted.volume_number) {
        (None, Some(vol)) if vol.is_finite() => {
            changed = true;
            Some(vol)
        }
        _ => current_volume_number,
    };

    let next_description = match (
        current_description.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        extracted.description.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (None, Some(desc)) => {
            changed = true;
            Some(desc.to_string())
        }
        _ => current_description,
    };

    let has_valid_cached_cover = current_cover_cache_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|file_name| paths.covers_dir.join(file_name).is_file())
        .unwrap_or(false);

    let had_stale_cover_path = current_cover_cache_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        && !has_valid_cached_cover;

    let mut next_cover_cache_path = current_cover_cache_path;
    if !has_valid_cached_cover {
        if let Some(ref raw_cover) = extracted.cover_bytes {
            if let Ok(cache_file) = save_cover_thumbnail(paths, book_id, raw_cover) {
                next_cover_cache_path = Some(cache_file);
                changed = true;
            } else if had_stale_cover_path {
                next_cover_cache_path = None;
                changed = true;
            }
        } else if had_stale_cover_path {
            next_cover_cache_path = None;
            changed = true;
        }
    }

    if changed || pending_series_name.is_some() {
        let conn = db.lock().map_err(|_| MetadataError::LockPoisoned)?;
        let next_series_id = match pending_series_name {
            Some(series_name) => {
                let sid = ensure_series(&conn, &series_name, category_id)?;
                changed = true;
                Some(sid)
            }
            None => current_series_id,
        };

        if changed {
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "UPDATE books
                 SET title = ?1,
                     author = ?2,
                     series_id = ?3,
                     volume_number = ?4,
                     description = ?5,
                     cover_cache_path = ?6,
                     updated_at = ?7
                 WHERE id = ?8",
                params![
                    next_title,
                    next_author,
                    next_series_id,
                    next_volume_number,
                    next_description,
                    next_cover_cache_path,
                    now,
                    book_id
                ],
            )?;

            sync_book_fts(&conn, book_id)?;
        }
    }

    Ok(changed)
}

fn find_epub_opf_path(archive: &mut ZipArchive<File>) -> Option<String> {
    if let Some(container_bytes) =
        read_zip_entry_bounded(archive, "META-INF/container.xml", MAX_XML_BYTES)
    {
        let container_xml = String::from_utf8_lossy(&container_bytes);
        if let Some(full_path) = parse_container_xml(&container_xml) {
            return Some(full_path);
        }
    }

    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if !entry.is_dir() && entry.name().to_ascii_lowercase().ends_with(".opf") {
                return Some(entry.name().to_string());
            }
        }
    }

    None
}

fn parse_container_xml(xml: &str) -> Option<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case(b"rootfile") {
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref().eq_ignore_ascii_case(b"full-path") {
                            if let Ok(val) = attr.unescape_value() {
                                let trimmed = val.trim();
                                if !trimmed.is_empty() {
                                    return Some(trimmed.replace('\\', "/"));
                                }
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    None
}

#[derive(Debug, Clone)]
struct ManifestItem {
    id: String,
    href: String,
    media_type: String,
    properties: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpfTextField {
    Title,
    Creator,
    Description,
    Collection,
    GroupPosition,
}

fn parse_epub_opf(xml: &str) -> (ExtractedMetadata, Option<String>) {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut meta = ExtractedMetadata::default();
    let mut creators: Vec<String> = Vec::new();
    let mut cover_meta_id: Option<String> = None;
    let mut manifest_items: Vec<ManifestItem> = Vec::new();

    let mut in_metadata = false;
    let mut in_manifest = false;
    let mut active_field: Option<OpfTextField> = None;
    let mut text_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = e.local_name();
                let name = local.as_ref();
                if name.eq_ignore_ascii_case(b"metadata") {
                    in_metadata = true;
                } else if name.eq_ignore_ascii_case(b"manifest") {
                    in_manifest = true;
                } else if in_metadata {
                    if name.eq_ignore_ascii_case(b"title") {
                        active_field = Some(OpfTextField::Title);
                        text_buf.clear();
                    } else if name.eq_ignore_ascii_case(b"creator") {
                        active_field = Some(OpfTextField::Creator);
                        text_buf.clear();
                    } else if name.eq_ignore_ascii_case(b"description") {
                        active_field = Some(OpfTextField::Description);
                        text_buf.clear();
                    } else if name.eq_ignore_ascii_case(b"meta") {
                        let attrs = collect_attrs(&e);
                        handle_opf_meta_attrs(
                            &attrs,
                            &mut meta,
                            &mut cover_meta_id,
                            &mut active_field,
                            &mut text_buf,
                        );
                    }
                } else if in_manifest && name.eq_ignore_ascii_case(b"item") {
                    if let Some(item) = parse_manifest_item(&collect_attrs(&e)) {
                        manifest_items.push(item);
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let local = e.local_name();
                let name = local.as_ref();
                if in_metadata && name.eq_ignore_ascii_case(b"meta") {
                    let attrs = collect_attrs(&e);
                    let mut ignored_field = None;
                    let mut ignored_buf = String::new();
                    handle_opf_meta_attrs(
                        &attrs,
                        &mut meta,
                        &mut cover_meta_id,
                        &mut ignored_field,
                        &mut ignored_buf,
                    );
                } else if in_manifest && name.eq_ignore_ascii_case(b"item") {
                    if let Some(item) = parse_manifest_item(&collect_attrs(&e)) {
                        manifest_items.push(item);
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if active_field.is_some() {
                    if let Ok(text) = e.unescape() {
                        text_buf.push_str(&text);
                    }
                }
            }
            Ok(Event::CData(e)) => {
                if active_field.is_some() {
                    if let Ok(text) = std::str::from_utf8(e.as_ref()) {
                        text_buf.push_str(text);
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = e.local_name();
                let name = local.as_ref();

                if let Some(field) = active_field.take() {
                    let val = text_buf.trim().to_string();
                    text_buf.clear();
                    if !val.is_empty() {
                        match field {
                            OpfTextField::Title if meta.title.is_none() => {
                                meta.title = Some(val);
                            }
                            OpfTextField::Creator => {
                                if !creators.iter().any(|c| c.eq_ignore_ascii_case(&val)) {
                                    creators.push(val);
                                }
                            }
                            OpfTextField::Description if meta.description.is_none() => {
                                let clean = strip_simple_html_tags(&val);
                                if !clean.is_empty() {
                                    meta.description = Some(clean);
                                }
                            }
                            OpfTextField::Collection if meta.series.is_none() => {
                                meta.series = Some(val);
                            }
                            OpfTextField::GroupPosition if meta.volume_number.is_none() => {
                                meta.volume_number = val.parse::<f64>().ok();
                            }
                            _ => {}
                        }
                    }
                }

                if name.eq_ignore_ascii_case(b"metadata") {
                    in_metadata = false;
                } else if name.eq_ignore_ascii_case(b"manifest") {
                    in_manifest = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    if !creators.is_empty() {
        meta.author = Some(creators.join(", "));
    }

    let cover_href = select_epub_cover_href(&manifest_items, cover_meta_id.as_deref());
    (meta, cover_href)
}

fn handle_opf_meta_attrs(
    attrs: &HashMap<String, String>,
    meta: &mut ExtractedMetadata,
    cover_meta_id: &mut Option<String>,
    active_field: &mut Option<OpfTextField>,
    text_buf: &mut String,
) {
    if let (Some(meta_name), Some(content)) = (attrs.get("name"), attrs.get("content")) {
        let content_trimmed = content.trim();
        if !content_trimmed.is_empty() {
            match meta_name.to_ascii_lowercase().as_str() {
                "cover" if cover_meta_id.is_none() => {
                    *cover_meta_id = Some(content_trimmed.to_string());
                }
                "calibre:series" if meta.series.is_none() => {
                    meta.series = Some(content_trimmed.to_string());
                }
                "calibre:series_index" if meta.volume_number.is_none() => {
                    meta.volume_number = content_trimmed.parse::<f64>().ok();
                }
                _ => {}
            }
        }
    }

    if let Some(prop) = attrs.get("property") {
        match prop.trim().to_ascii_lowercase().as_str() {
            "belongs-to-collection" => {
                *active_field = Some(OpfTextField::Collection);
                text_buf.clear();
            }
            "group-position" => {
                *active_field = Some(OpfTextField::GroupPosition);
                text_buf.clear();
            }
            _ => {}
        }
    }
}

fn parse_manifest_item(attrs: &HashMap<String, String>) -> Option<ManifestItem> {
    let href = attrs.get("href")?.trim().to_string();
    if href.is_empty() {
        return None;
    }
    Some(ManifestItem {
        id: attrs.get("id").cloned().unwrap_or_default(),
        href,
        media_type: attrs.get("media-type").cloned().unwrap_or_default(),
        properties: attrs.get("properties").cloned().unwrap_or_default(),
    })
}

fn select_epub_cover_href(
    items: &[ManifestItem],
    cover_meta_id: Option<&str>,
) -> Option<String> {
    // 1. EPUB 3 standard: properties contains "cover-image"
    if let Some(item) = items.iter().find(|it| {
        it.properties
            .split_whitespace()
            .any(|tok| tok.eq_ignore_ascii_case("cover-image"))
    }) {
        return Some(item.href.clone());
    }

    // 2. EPUB 2 standard: <meta name="cover" content="item-id" />
    if let Some(cid) = cover_meta_id {
        if let Some(item) = items
            .iter()
            .find(|it| it.id == cid || it.id.eq_ignore_ascii_case(cid))
        {
            if is_image_manifest_item(item) {
                return Some(item.href.clone());
            }
        }
    }

    // 3. Fallback: image manifest item with "cover" in id or href
    items
        .iter()
        .find(|it| {
            is_image_manifest_item(it)
                && (it.id.to_ascii_lowercase().contains("cover")
                    || it.href.to_ascii_lowercase().contains("cover"))
        })
        .map(|it| it.href.clone())
}

fn is_image_manifest_item(item: &ManifestItem) -> bool {
    let mt = item.media_type.to_ascii_lowercase();
    if mt.starts_with("image/") && !mt.contains("svg") {
        return true;
    }
    has_extension(&item.href, DECODABLE_COVER_EXTENSIONS)
}

fn parse_comic_info_xml(xml: &str) -> (ExtractedMetadata, Option<usize>) {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut meta = ExtractedMetadata::default();
    let mut number_val: Option<f64> = None;
    let mut volume_val: Option<f64> = None;
    let mut writer: Option<String> = None;
    let mut penciller: Option<String> = None;
    let mut front_cover_index: Option<usize> = None;

    let mut active_tag: Option<String> = None;
    let mut text_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "page" {
                    check_comic_info_page_attrs(&collect_attrs(&e), &mut front_cover_index);
                } else {
                    active_tag = Some(tag);
                    text_buf.clear();
                }
            }
            Ok(Event::Empty(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
                if tag == "page" {
                    check_comic_info_page_attrs(&collect_attrs(&e), &mut front_cover_index);
                }
            }
            Ok(Event::Text(e)) => {
                if active_tag.is_some() {
                    if let Ok(text) = e.unescape() {
                        text_buf.push_str(&text);
                    }
                }
            }
            Ok(Event::CData(e)) => {
                if active_tag.is_some() {
                    if let Ok(text) = std::str::from_utf8(e.as_ref()) {
                        text_buf.push_str(text);
                    }
                }
            }
            Ok(Event::End(_)) => {
                if let Some(tag) = active_tag.take() {
                    let val = text_buf.trim().to_string();
                    text_buf.clear();
                    if !val.is_empty() {
                        match tag.as_str() {
                            "title" if meta.title.is_none() => meta.title = Some(val),
                            "series" if meta.series.is_none() => meta.series = Some(val),
                            "number" if number_val.is_none() => {
                                number_val = val.parse::<f64>().ok();
                            }
                            "volume" if volume_val.is_none() => {
                                volume_val = val.parse::<f64>().ok();
                            }
                            "writer" | "author" if writer.is_none() => writer = Some(val),
                            "penciller" if penciller.is_none() => penciller = Some(val),
                            "summary" if meta.description.is_none() => {
                                meta.description = Some(val);
                            }
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    meta.author = writer.or(penciller);
    meta.volume_number = number_val.or(volume_val);

    (meta, front_cover_index)
}

fn check_comic_info_page_attrs(
    attrs: &HashMap<String, String>,
    front_cover_index: &mut Option<usize>,
) {
    if front_cover_index.is_some() {
        return;
    }
    let is_front = attrs
        .get("type")
        .map(|t| t.eq_ignore_ascii_case("frontcover"))
        .unwrap_or(false);
    if is_front {
        if let Some(idx) = attrs.get("image").and_then(|v| v.trim().parse::<usize>().ok()) {
            *front_cover_index = Some(idx);
        }
    }
}

fn collect_attrs(e: &quick_xml::events::BytesStart<'_>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for attr in e.attributes().flatten() {
        let key = String::from_utf8_lossy(attr.key.local_name().as_ref()).to_ascii_lowercase();
        if let Ok(val) = attr.unescape_value() {
            map.insert(key, val.into_owned());
        }
    }
    map
}

fn read_zip_entry_bounded(
    archive: &mut ZipArchive<File>,
    target_name: &str,
    max_bytes: u64,
) -> Option<Vec<u8>> {
    let normalized = target_name.replace('\\', "/");
    if normalized.split('/').any(|seg| seg == "..") {
        return None;
    }

    if let Ok(entry) = archive.by_name(&normalized) {
        if !entry.is_dir() {
            let mut buf = Vec::new();
            if entry.take(max_bytes).read_to_end(&mut buf).is_ok() {
                return Some(buf);
            }
        }
    }

    let mut matched_idx = None;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            if !entry.is_dir() && entry.name().replace('\\', "/").eq_ignore_ascii_case(&normalized)
            {
                matched_idx = Some(i);
                break;
            }
        }
    }

    if let Some(idx) = matched_idx {
        if let Ok(entry) = archive.by_index(idx) {
            let mut buf = Vec::new();
            if entry.take(max_bytes).read_to_end(&mut buf).is_ok() {
                return Some(buf);
            }
        }
    }

    None
}

fn read_file_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, std::io::Error> {
    let file = File::open(path)?;
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf)?;
    Ok(buf)
}

fn resolve_zip_relative_path(base_dir: &str, href: &str) -> Option<String> {
    let stripped_query = href.split('#').next().unwrap_or(href);
    let stripped_query = stripped_query.split('?').next().unwrap_or(stripped_query);
    let decoded = percent_decode(stripped_query);
    let normalized_href = decoded.replace('\\', "/");

    let mut stack: Vec<&str> = Vec::new();
    if !normalized_href.starts_with('/') && !base_dir.is_empty() {
        for seg in base_dir.split('/') {
            if !seg.is_empty() && seg != "." {
                stack.push(seg);
            }
        }
    }

    for seg in normalized_href.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop()?;
        } else {
            stack.push(seg);
        }
    }

    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_ignored_archive_entry(normalized: &str) -> bool {
    normalized
        .split('/')
        .any(|seg| seg.eq_ignore_ascii_case("__MACOSX") || seg.starts_with('.'))
}

fn has_extension(name: &str, allowed: &[&str]) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| allowed.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn unquote_yaml_value(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn strip_ascii_prefix_ci<'a>(input: &'a str, prefix: &str) -> Option<&'a str> {
    if input.len() >= prefix.len()
        && input.is_char_boundary(prefix.len())
        && input[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        Some(&input[prefix.len()..])
    } else {
        None
    }
}

fn strip_simple_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut inside_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => inside_tag = true,
            '>' => inside_tag = false,
            _ if !inside_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{list_books, open_and_migrate, upsert_scanned_book, BookListQuery, ScannedBookInput};
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn create_png_bytes(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(width, height, image::Rgba(color));
        let dyn_img = image::DynamicImage::ImageRgba8(img);
        let mut cursor = Cursor::new(Vec::new());
        dyn_img
            .write_to(&mut cursor, ImageFormat::Png)
            .expect("encode test png");
        cursor.into_inner()
    }

    fn write_synthetic_epub(path: &Path, cover_png: &[u8]) {
        let file = File::create(path).expect("create epub");
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        zip.start_file("META-INF/container.xml", opts).expect("container");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .expect("write container");

        zip.start_file("OEBPS/content.opf", opts).expect("opf");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Chronicles of the Quiet Study</dc:title>
    <dc:creator>E. Hawthorne</dc:creator>
    <dc:description>&lt;p&gt;A calm literary mystery set in a portable archive.&lt;/p&gt;</dc:description>
    <meta name="calibre:series" content="Study Chronicles"/>
    <meta name="calibre:series_index" content="2.5"/>
  </metadata>
  <manifest>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
  </manifest>
</package>"#,
        )
        .expect("write opf");

        zip.start_file("OEBPS/images/cover.png", opts).expect("cover");
        zip.write_all(cover_png).expect("write cover");
        zip.finish().expect("finish epub");
    }

    fn write_synthetic_cbz(path: &Path, page1_png: &[u8], page2_png: &[u8]) {
        let file = File::create(path).expect("create cbz");
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        zip.start_file("ComicInfo.xml", opts).expect("comicinfo");
        zip.write_all(
            br#"<?xml version="1.0" encoding="utf-8"?>
<ComicInfo>
  <Title>Lantern Market</Title>
  <Series>Olive Quest</Series>
  <Number>4</Number>
  <Writer>K. Taniguchi</Writer>
  <Summary>Exploring the quiet evening arcade.</Summary>
</ComicInfo>"#,
        )
        .expect("write comicinfo");

        // Deliberately write page10 before page1 to verify natural sorting picks page1.
        zip.start_file("page10.png", opts).expect("page10");
        zip.write_all(page2_png).expect("write page10");

        zip.start_file("page2.png", opts).expect("page2");
        zip.write_all(page2_png).expect("write page2");

        zip.start_file("page1.png", opts).expect("page1");
        zip.write_all(page1_png).expect("write page1");

        zip.finish().expect("finish cbz");
    }

    #[test]
    fn epub_metadata_and_resized_cover_enrichment_updates_db_and_fts() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let epub_path = paths.library_dir.join("Books").join("raw_file_01.epub");
        let cover_png = create_png_bytes(600, 900, [79, 98, 60, 255]);
        write_synthetic_epub(&epub_path, &cover_png);

        let conn = open_and_migrate(&paths.db_path).expect("db");
        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "raw_file_01".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "epub".to_string(),
                relative_path: "Books/raw_file_01.epub".to_string(),
                is_folder: false,
                file_size: 2048,
                content_hash: "epub-hash-1".to_string(),
            },
        )
        .expect("upsert");

        let changed = enrich_book_metadata_and_cover(&paths, &conn, book_id, &epub_path, "epub", false)
            .expect("enrich epub");
        assert!(changed);

        let cover_file = paths.covers_dir.join(format!("{book_id}.png"));
        assert!(cover_file.is_file(), "cached cover PNG must exist");
        let thumb = image::open(&cover_file).expect("open cached png");
        assert_eq!(thumb.width(), COVER_MAX_WIDTH);
        assert_eq!(thumb.height(), 630);

        let hits = list_books(
            &conn,
            &BookListQuery {
                search: Some("Hawthorne Study".to_string()),
                ..Default::default()
            },
        )
        .expect("fts search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Chronicles of the Quiet Study");
        assert_eq!(hits[0].author.as_deref(), Some("E. Hawthorne"));
        assert_eq!(hits[0].series_name.as_deref(), Some("Study Chronicles"));
        assert_eq!(hits[0].volume_number, Some(2.5));
        assert!(hits[0].has_cover);

        // Manually rename title and verify re-enrichment does NOT overwrite custom user title.
        conn.execute(
            "UPDATE books SET title = 'My Custom Title' WHERE id = ?1",
            params![book_id],
        )
        .expect("manual title edit");
        let changed_again =
            enrich_book_metadata_and_cover(&paths, &conn, book_id, &epub_path, "epub", false)
                .expect("re-enrich");
        assert!(!changed_again);
        let stored_title: String = conn
            .query_row("SELECT title FROM books WHERE id = ?1", params![book_id], |r| r.get(0))
            .expect("read title");
        assert_eq!(stored_title, "My Custom Title");
    }

    #[test]
    fn cbz_extracts_comic_info_and_natural_first_page_cover() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let cbz_path = paths.library_dir.join("Manga").join("vol4.cbz");
        let page1_png = create_png_bytes(840, 420, [140, 120, 90, 255]);
        let page2_png = create_png_bytes(200, 200, [20, 20, 20, 255]);
        write_synthetic_cbz(&cbz_path, &page1_png, &page2_png);

        let conn = open_and_migrate(&paths.db_path).expect("db");
        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "vol4".to_string(),
                author: None,
                series_name: None,
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/vol4.cbz".to_string(),
                is_folder: false,
                file_size: 4096,
                content_hash: "cbz-hash-4".to_string(),
            },
        )
        .expect("upsert");

        let changed = enrich_book_metadata_and_cover(&paths, &conn, book_id, &cbz_path, "cbz", false)
            .expect("enrich cbz");
        assert!(changed);

        let cover_file = paths.covers_dir.join(format!("{book_id}.png"));
        assert!(cover_file.is_file());
        let thumb = image::open(&cover_file).expect("open cbz cover");
        assert_eq!(thumb.width(), COVER_MAX_WIDTH);
        assert_eq!(thumb.height(), 210);

        let books = list_books(&conn, &BookListQuery::default()).expect("list");
        assert_eq!(books[0].title, "Lantern Market");
        assert_eq!(books[0].author.as_deref(), Some("K. Taniguchi"));
        assert_eq!(books[0].series_name.as_deref(), Some("Olive Quest"));
        assert_eq!(books[0].volume_number, Some(4.0));
        assert!(books[0].has_cover);
    }

    #[test]
    fn text_and_markdown_extract_frontmatter_and_headings() {
        let tmp = tempfile::tempdir().expect("tempdir");

        let md_path = tmp.path().join("essay.md");
        fs::write(
            &md_path,
            "---\ntitle: \"Paper and Ink\"\nauthor: 'M. Lindholm'\nseries: Essays\nvolume: 1\n---\n\n# Ignored Heading\nBody text.",
        )
        .expect("write md");
        let md_meta = extract_text_metadata(&md_path, true).expect("md meta");
        assert_eq!(md_meta.title.as_deref(), Some("Paper and Ink"));
        assert_eq!(md_meta.author.as_deref(), Some("M. Lindholm"));
        assert_eq!(md_meta.series.as_deref(), Some("Essays"));
        assert_eq!(md_meta.volume_number, Some(1.0));

        let md_heading_path = tmp.path().join("notes.md");
        fs::write(&md_heading_path, "\n# Quiet Morning Notes\nParagraph here.").expect("write");
        let h_meta = extract_text_metadata(&md_heading_path, true).expect("heading meta");
        assert_eq!(h_meta.title.as_deref(), Some("Quiet Morning Notes"));
    }

    #[test]
    fn loose_image_folder_picks_first_natural_image_for_cover() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let ch_dir = paths
            .library_dir
            .join("Manga")
            .join("Olive Quest")
            .join("Chapter 01");
        fs::create_dir_all(&ch_dir).expect("ch dir");
        fs::write(ch_dir.join("10.png"), create_png_bytes(100, 100, [10, 10, 10, 255]))
            .expect("write 10");
        fs::write(ch_dir.join("2.png"), create_png_bytes(500, 700, [79, 98, 60, 255]))
            .expect("write 2");

        let conn = open_and_migrate(&paths.db_path).expect("db");
        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Chapter 01".to_string(),
                author: None,
                series_name: Some("Olive Quest".to_string()),
                category_folder: "Manga".to_string(),
                format: "folder".to_string(),
                relative_path: "Manga/Olive Quest/Chapter 01".to_string(),
                is_folder: true,
                file_size: 2048,
                content_hash: "folder-hash-1".to_string(),
            },
        )
        .expect("upsert folder");

        let changed =
            enrich_book_metadata_and_cover(&paths, &conn, book_id, &ch_dir, "folder", true)
                .expect("enrich folder");
        assert!(changed);

        let cover_file = paths.covers_dir.join(format!("{book_id}.png"));
        assert!(cover_file.is_file());
        let thumb = image::open(&cover_file).expect("open folder cover");
        assert_eq!(thumb.width(), COVER_MAX_WIDTH);
        assert_eq!(thumb.height(), 588);
    }
}
