use crate::commands::AppState;
use crate::formats::archive::ArchiveDocument;
use crate::formats::{DocumentProvider, FormatKind, ResourcePayload, TocEntry};
use crate::protocol::cache::shared_resource_cache;
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use tauri::State;

/// Per-page metadata serialized to `MangaReader.tsx`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaPageDto {
    pub index: u32,
    pub resource_path: String,
    pub url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub is_spread: bool,
    pub is_cover: bool,
}

/// Lightweight chapter/volume entry for the manga reader top-bar dropdown.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaSeriesChapterDto {
    pub book_id: i64,
    pub title: String,
    pub volume_number: Option<f64>,
    pub reading_status: String,
    pub progress_percent: f64,
}

/// Complete manifest returned by `open_manga_book`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaManifest {
    pub book_id: i64,
    pub title: String,
    pub series: Option<String>,
    pub volume_number: Option<f64>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub format: String,
    pub category_kind: String,
    /// Smart default reading direction (`"rtl"` or `"ltr"`).
    pub default_direction: String,
    /// Explicit direction declared in `ComicInfo.xml`, if present.
    pub direction_from_metadata: Option<String>,
    pub page_count: u32,
    pub pages: Vec<MangaPageDto>,
    pub toc: Vec<TocEntry>,
    pub initial_page_index: u32,
    pub progress_anchor: Option<String>,
    pub reading_status: String,
    pub cover_offset: bool,
    pub prev_volume_book_id: Option<i64>,
    pub prev_volume_title: Option<String>,
    pub next_volume_book_id: Option<i64>,
    pub next_volume_title: Option<String>,
    pub series_chapters: Vec<MangaSeriesChapterDto>,
}

/// Single page payload returned by `read_manga_page` (streamed via bounded LRU cache).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaPagePayloadDto {
    pub book_id: i64,
    pub entry_path: String,
    pub mime_type: String,
    pub byte_length: usize,
    pub data_base64: String,
    pub data_url: String,
}

struct BookRecordRow {
    title: String,
    author: Option<String>,
    series_id: Option<i64>,
    series_name: Option<String>,
    volume_number: Option<f64>,
    category_kind: String,
    format: String,
    relative_path: String,
    source_id: Option<i64>,
    is_folder: bool,
    reading_status: String,
    progress_percent: f64,
    progress_anchor: Option<String>,
    manga_cover_offset: Option<i64>,
    missing: bool,
}

/// Build a custom-protocol resource URL preserving `/` separators.
///
/// On Windows WebView2 (`wry`), custom schemes are intercepted via `http://olive.localhost/...`;
/// on macOS/Linux they use `olive://localhost/...`.
pub fn build_olive_book_url(book_id: i64, resource_path: &str) -> String {
    let encoded_segments: Vec<String> = resource_path
        .split('/')
        .map(percent_encode_segment)
        .collect();
    let encoded_path = encoded_segments.join("/");

    #[cfg(target_os = "windows")]
    {
        format!("http://olive.localhost/book/{book_id}/{encoded_path}")
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("olive://localhost/book/{book_id}/{encoded_path}")
    }
}

fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(*byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Resolve initial page index/anchor when opening a manga/comic.
/// Books specifically marked `"completed"` always open on Page 1.
pub fn resolve_manga_initial_position(
    reading_status: &str,
    progress_anchor: Option<String>,
    progress_percent: f64,
    page_count: u32,
) -> (u32, Option<String>) {
    if reading_status.eq_ignore_ascii_case("completed") {
        return (0, None);
    }
    let idx = parse_manga_page_anchor(progress_anchor.as_deref(), progress_percent, page_count);
    (idx, progress_anchor)
}

/// Parse a persisted manga anchor (`"page:12"`) or fallback from `progress_percent`.
pub fn parse_manga_page_anchor(
    anchor: Option<&str>,
    progress_percent: f64,
    page_count: u32,
) -> u32 {
    if page_count == 0 {
        return 0;
    }
    let max_index = page_count - 1;

    if let Some(raw) = anchor {
        let trimmed = raw.trim();
        if let Some(rest) = trimmed.strip_prefix("page:") {
            if let Ok(idx) = rest.trim().parse::<u32>() {
                return idx.min(max_index);
            }
        } else if let Ok(idx) = trimmed.parse::<u32>() {
            return idx.min(max_index);
        }
    }

    if progress_percent > 0.0 {
        let ratio = (progress_percent / 100.0).clamp(0.0, 1.0);
        let estimated = (ratio * max_index as f64).round() as u32;
        return estimated.min(max_index);
    }

    0
}

/// Resolve smart default reading direction:
/// 1. Explicit `ComicInfo.xml` direction (`"rtl"` / `"ltr"`)
/// 2. Fallback `"ltr"` (left to right)
pub fn resolve_default_direction(
    _category_kind: &str,
    metadata_direction: Option<&str>,
) -> String {
    if let Some(dir) = metadata_direction {
        if dir.eq_ignore_ascii_case("rtl") {
            return "rtl".to_string();
        }
        if dir.eq_ignore_ascii_case("ltr") {
            return "ltr".to_string();
        }
    }

    "ltr".to_string()
}

/// Convert raw streamed bytes into a typed base64/data-URL DTO.
pub fn encode_payload_to_dto(
    book_id: i64,
    entry_path: &str,
    payload: &ResourcePayload,
) -> MangaPagePayloadDto {
    let data_base64 = base64::engine::general_purpose::STANDARD.encode(&payload.bytes);
    let data_url = format!("data:{};base64,{}", payload.mime_type, data_base64);
    MangaPagePayloadDto {
        book_id,
        entry_path: entry_path.to_string(),
        mime_type: payload.mime_type.clone(),
        byte_length: payload.bytes.len(),
        data_base64,
        data_url,
    }
}

fn load_book_record(conn: &Connection, book_id: i64) -> Result<BookRecordRow, String> {
    let row = conn
        .query_row(
            "SELECT
                b.title,
                b.author,
                b.series_id,
                s.name,
                b.volume_number,
                c.kind,
                b.format,
                b.relative_path,
                b.source_id,
                b.is_folder,
                b.reading_status,
                b.progress_percent,
                b.progress_anchor,
                b.manga_cover_offset,
                b.missing
             FROM books b
             INNER JOIN categories c ON c.id = b.category_id
             LEFT JOIN series s ON s.id = b.series_id
             WHERE b.id = ?1",
            params![book_id],
            |r| {
                Ok(BookRecordRow {
                    title: r.get(0)?,
                    author: r.get(1)?,
                    series_id: r.get(2)?,
                    series_name: r.get(3)?,
                    volume_number: r.get(4)?,
                    category_kind: r.get(5)?,
                    format: r.get(6)?,
                    relative_path: r.get(7)?,
                    source_id: r.get(8)?,
                    is_folder: r.get::<_, i64>(9)? != 0,
                    reading_status: r.get(10)?,
                    progress_percent: r.get(11)?,
                    progress_anchor: r.get(12)?,
                    manga_cover_offset: r.get(13)?,
                    missing: r.get::<_, i64>(14)? != 0,
                })
            },
        )
        .optional()
        .map_err(|e| format!("failed to query book {book_id}: {e}"))?;

    let Some(record) = row else {
        return Err(format!("book {book_id} not found in library"));
    };

    if record.missing {
        return Err(format!("book '{0}' is currently marked missing on disk", record.title));
    }

    Ok(record)
}

fn find_adjacent_volumes_in_series(
    conn: &Connection,
    book_id: i64,
) -> (Option<(i64, String)>, Option<(i64, String)>) {
    match crate::commands::library_manage::get_adjacent_in_series_inner(conn, book_id) {
        Ok((prev, next)) => (
            prev.map(|item| (item.id, item.title)),
            next.map(|item| (item.id, item.title)),
        ),
        Err(_) => (None, None),
    }
}

fn format_kind_for_manga(format: &str, is_folder: bool) -> Result<FormatKind, String> {
    if is_folder || format.eq_ignore_ascii_case("folder") {
        return Ok(FormatKind::ImageFolder);
    }
    match format.to_ascii_lowercase().as_str() {
        "cbz" => Ok(FormatKind::Cbz),
        "cb7" => Ok(FormatKind::Cb7),
        "cbr" => Ok(FormatKind::Cbr),
        other => Err(format!(
            "format '{other}' is not supported by the Manga/Comic reader"
        )),
    }
}

/// Open a CBZ, CBR, CB7, or loose image folder book and return its page manifest,
/// probed dimensions, wide-spread markers, `ComicInfo.xml` metadata, and next-volume pointer.
#[tauri::command]
pub fn open_manga_book(state: State<'_, AppState>, book_id: i64) -> Result<MangaManifest, String> {
    let (record, (prev_volume, next_volume), series_chapters, abs_path) = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        let record = load_book_record(&guard, book_id)?;
        let adjacent = find_adjacent_volumes_in_series(&guard, book_id);
        let chapters: Vec<MangaSeriesChapterDto> = match record.series_id {
            Some(sid) => crate::commands::library_manage::list_series_books_inner(&guard, sid)
                .unwrap_or_default()
                .into_iter()
                .map(|item| MangaSeriesChapterDto {
                    book_id: item.id,
                    title: item.title,
                    volume_number: item.volume_number,
                    reading_status: item.reading_status,
                    progress_percent: item.progress_percent,
                })
                .collect(),
            None => Vec::new(),
        };
        let abs_path = crate::db::resolve_book_disk_path(
            &state.paths,
            &guard,
            record.source_id,
            &record.relative_path,
        )?;
        (record, adjacent, chapters, abs_path)
    };

    let format_kind = format_kind_for_manga(&record.format, record.is_folder)?;
    let doc = ArchiveDocument::open(&abs_path, Some(format_kind)).map_err(|e| e.to_string())?;

    let doc_meta = doc.metadata().map_err(|e| e.to_string())?;
    let raw_pages = doc.pages().map_err(|e| e.to_string())?;
    let toc = doc.table_of_contents().map_err(|e| e.to_string())?;

    let page_count = raw_pages.len() as u32;
    let pages: Vec<MangaPageDto> = raw_pages
        .into_iter()
        .map(|p| MangaPageDto {
            index: p.index,
            url: build_olive_book_url(book_id, &p.resource_path),
            resource_path: p.resource_path,
            width: p.width,
            height: p.height,
            is_spread: p.is_spread,
            is_cover: p.is_cover,
        })
        .collect();

    // Update page_count in SQLite if known.
    if page_count > 0 {
        if let Ok(guard) = state.db.lock() {
            let _ = guard.execute(
                "UPDATE books SET page_count = ?1 WHERE id = ?2 AND (page_count IS NULL OR page_count != ?1)",
                params![page_count as i64, book_id],
            );
        }
    }

    let (initial_page_index, initial_progress_anchor) = resolve_manga_initial_position(
        &record.reading_status,
        record.progress_anchor,
        record.progress_percent,
        page_count,
    );

    let default_direction = resolve_default_direction(
        &record.category_kind,
        doc_meta.reading_direction.as_deref(),
    );

    let title = if !record.title.trim().is_empty() {
        record.title
    } else {
        doc_meta.title
    };

    Ok(MangaManifest {
        book_id,
        title,
        series: record.series_name.or(doc_meta.series),
        volume_number: record.volume_number.or(doc_meta.volume_number),
        author: record.author.or(doc_meta.author),
        description: doc_meta.description,
        format: record.format,
        category_kind: record.category_kind,
        default_direction,
        direction_from_metadata: doc_meta.reading_direction,
        page_count,
        pages,
        toc,
        initial_page_index,
        progress_anchor: initial_progress_anchor,
        reading_status: record.reading_status,
        cover_offset: record.manga_cover_offset.map(|v| v != 0).unwrap_or(true),
        prev_volume_book_id: prev_volume.as_ref().map(|(id, _)| *id),
        prev_volume_title: prev_volume.map(|(_, t)| t),
        next_volume_book_id: next_volume.as_ref().map(|(id, _)| *id),
        next_volume_title: next_volume.map(|(_, t)| t),
        series_chapters,
    })
}

/// Stream a single manga/comic page via the bounded in-memory LRU cache
/// and return a base64 / data-URL payload.
#[tauri::command]
pub fn read_manga_page(
    state: State<'_, AppState>,
    book_id: i64,
    entry_path: String,
) -> Result<MangaPagePayloadDto, String> {
    let clean_entry =
        crate::formats::archive::sanitize_entry_path(&entry_path)
            .map_err(|e| e.to_string())?;
    let cache = shared_resource_cache();
    if let Some(cached) = cache.get(book_id, &clean_entry) {
        return Ok(encode_payload_to_dto(book_id, &entry_path, &cached));
    }

    let target = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        crate::protocol::cache::resolve_book_stream_target(&state.paths, &guard, book_id)
            .map_err(|e| e.to_string())?
    };

    let payload = crate::protocol::cache::stream_book_resource_resolved(
        cache,
        book_id,
        &target,
        &clean_entry,
    )
    .map_err(|e| e.to_string())?;

    Ok(encode_payload_to_dto(book_id, &entry_path, &payload))
}

pub(crate) fn set_manga_cover_offset_inner(
    conn: &Connection,
    book_id: i64,
    cover_offset: bool,
) -> Result<(), String> {
    let flag: i64 = if cover_offset { 1 } else { 0 };
    conn.execute(
        "UPDATE books SET manga_cover_offset = ?1 WHERE id = ?2",
        params![flag, book_id],
    )
    .map_err(|e| format!("failed to persist manga cover offset: {e}"))?;
    Ok(())
}

/// Persist the per-book two-page spread cover offset ("Shift Spread +1") setting.
#[tauri::command]
pub fn set_manga_cover_offset(
    state: State<'_, AppState>,
    book_id: i64,
    cover_offset: bool,
) -> Result<(), String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    set_manga_cover_offset_inner(&guard, book_id, cover_offset)
}

const THUMB_CACHE_MAX_ENTRIES: usize = 96;

#[derive(Default)]
struct ThumbCache {
    entries: HashMap<(i64, String, u32), String>,
    order: VecDeque<(i64, String, u32)>,
}

impl ThumbCache {
    fn get(&mut self, key: &(i64, String, u32)) -> Option<String> {
        let val = self.entries.get(key)?.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(val)
    }

    fn insert(&mut self, key: (i64, String, u32), value: String) {
        if self.entries.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        } else if self.entries.len() >= THUMB_CACHE_MAX_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}

fn shared_thumb_cache() -> &'static Mutex<ThumbCache> {
    static CACHE: OnceLock<Mutex<ThumbCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ThumbCache::default()))
}

/// Downscale an image to at most `max_height` pixels tall and encode it as JPEG for fast scrubber previews.
pub fn generate_thumbnail_jpeg(bytes: &[u8], max_height: u32) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("failed to decode page image for thumbnail: {e}"))?;
    let (orig_w, orig_h) = (img.width(), img.height());
    if orig_w == 0 || orig_h == 0 {
        return Err("image dimensions must be non-zero".to_string());
    }
    let target_h = orig_h.min(max_height.max(64));
    let target_w = ((orig_w as f64 / orig_h as f64) * target_h as f64)
        .round()
        .max(1.0) as u32;
    let resized = if target_h < orig_h || target_w < orig_w {
        img.resize_exact(target_w, target_h, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let rgb = resized.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 78);
    encoder
        .encode_image(&rgb)
        .map_err(|e| format!("failed to encode JPEG thumbnail: {e}"))?;
    Ok(out)
}

/// Return a cached base64 JPEG data URL thumbnail for a manga/comic page scrubber preview.
#[tauri::command]
pub fn read_manga_page_thumbnail(
    state: State<'_, AppState>,
    book_id: i64,
    entry_path: String,
    max_height: Option<u32>,
) -> Result<String, String> {
    let clean_entry = crate::formats::archive::sanitize_entry_path(&entry_path)
        .map_err(|e| e.to_string())?;
    let clamped_h = max_height.unwrap_or(180).clamp(64, 320);
    let cache_key = (book_id, clean_entry.clone(), clamped_h);

    if let Ok(mut guard) = shared_thumb_cache().lock() {
        if let Some(hit) = guard.get(&cache_key) {
            return Ok(hit);
        }
    }

    let cache = shared_resource_cache();
    let payload = if let Some(cached) = cache.get(book_id, &clean_entry) {
        cached
    } else {
        let target = {
            let guard = state
                .db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            crate::protocol::cache::resolve_book_stream_target(&state.paths, &guard, book_id)
                .map_err(|e| e.to_string())?
        };
        crate::protocol::cache::stream_book_resource_resolved(
            cache,
            book_id,
            &target,
            &clean_entry,
        )
        .map_err(|e| e.to_string())?
    };

    let jpeg_bytes = generate_thumbnail_jpeg(&payload.bytes, clamped_h)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg_bytes);
    let data_url = format!("data:image/jpeg;base64,{b64}");

    if let Ok(mut guard) = shared_thumb_cache().lock() {
        guard.insert(cache_key, data_url.clone());
    }
    Ok(data_url)
}

const PNG_SIGNATURE: &[u8; 8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

fn is_png_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_SIGNATURE.len() && &bytes[..8] == PNG_SIGNATURE
}

/// Build an uncompressed 32-bit bottom-up BGRA `CF_DIBV5` buffer from RGBA pixels.
fn build_dibv5_bytes(rgba: &image::RgbaImage) -> Result<Vec<u8>, String> {
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return Err("image dimensions must be non-zero".to_string());
    }

    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "image pixel count overflow".to_string())?;
    let pixel_bytes = pixel_count
        .checked_mul(4)
        .ok_or_else(|| "image byte length overflow".to_string())?;
    let header_len = 124usize;
    let total_len = header_len
        .checked_add(pixel_bytes)
        .ok_or_else(|| "DIBv5 buffer length overflow".to_string())?;
    let size_image_u32 =
        u32::try_from(pixel_bytes).map_err(|_| "image exceeds 32-bit DIB size limit".to_string())?;

    let mut out = Vec::with_capacity(total_len);
    out.resize(header_len, 0u8);

    // BITMAPV5HEADER (124 bytes, little-endian)
    out[0..4].copy_from_slice(&(header_len as u32).to_le_bytes()); // bV5Size
    out[4..8].copy_from_slice(&(width as i32).to_le_bytes()); // bV5Width
    out[8..12].copy_from_slice(&(height as i32).to_le_bytes()); // bV5Height (positive = bottom-up)
    out[12..14].copy_from_slice(&1u16.to_le_bytes()); // bV5Planes
    out[14..16].copy_from_slice(&32u16.to_le_bytes()); // bV5BitCount
    out[16..20].copy_from_slice(&3u32.to_le_bytes()); // bV5Compression = BI_BITFIELDS
    out[20..24].copy_from_slice(&size_image_u32.to_le_bytes()); // bV5SizeImage
    // bV5XPelsPerMeter..bV5ClrImportant (24..40) remain 0
    out[40..44].copy_from_slice(&0x00FF_0000u32.to_le_bytes()); // bV5RedMask
    out[44..48].copy_from_slice(&0x0000_FF00u32.to_le_bytes()); // bV5GreenMask
    out[48..52].copy_from_slice(&0x0000_00FFu32.to_le_bytes()); // bV5BlueMask
    out[52..56].copy_from_slice(&0xFF00_0000u32.to_le_bytes()); // bV5AlphaMask
    out[56..60].copy_from_slice(&0x7352_4742u32.to_le_bytes()); // bV5CSType = LCS_sRGB ("BGRs")
    // bV5Endpoints..bV5GammaBlue (60..108) remain 0
    out[108..112].copy_from_slice(&4u32.to_le_bytes()); // bV5Intent = LCS_GM_IMAGES

    let raw = rgba.as_raw();
    let row_bytes = (width as usize) * 4;
    for y in (0..height as usize).rev() {
        let row_start = y * row_bytes;
        let row = &raw[row_start..row_start + row_bytes];
        for px in row.chunks_exact(4) {
            // BGRA byte order
            out.push(px[2]);
            out.push(px[1]);
            out.push(px[0]);
            out.push(px[3]);
        }
    }

    Ok(out)
}

/// Prepare both a lossless PNG byte buffer (preserving exact original bytes when
/// the input is already PNG) and an uncompressed 32-bit `CF_DIBV5` buffer.
fn prepare_lossless_clipboard_image(raw_bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    let img = image::load_from_memory(raw_bytes).map_err(|err| match err {
        image::ImageError::Unsupported(u) => format!("UNSUPPORTED_IMAGE_FORMAT: {u}"),
        other => format!("failed to decode image: {other}"),
    })?;

    let rgba = img.to_rgba8();
    let dibv5 = build_dibv5_bytes(&rgba)?;

    let png_bytes = if is_png_bytes(raw_bytes) {
        raw_bytes.to_vec()
    } else {
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::ImageEncoder as _;

        let (width, height) = rgba.dimensions();
        let mut buf = Vec::new();
        let encoder = PngEncoder::new_with_quality(
            &mut buf,
            CompressionType::Fast,
            FilterType::Adaptive,
        );
        encoder
            .write_image(rgba.as_raw(), width, height, image::ExtendedColorType::Rgba8)
            .map_err(|e| format!("failed to encode lossless PNG: {e}"))?;
        buf
    };

    Ok((png_bytes, dibv5))
}

#[cfg(target_os = "windows")]
fn write_lossless_image_to_clipboard(png_bytes: &[u8], dibv5_bytes: &[u8]) -> Result<(), String> {
    use std::ffi::c_void;
    use std::ptr;
    use std::time::Duration;

    const CF_DIBV5: u32 = 17;
    const GMEM_MOVEABLE: u32 = 0x0002;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    unsafe fn set_clipboard_bytes(format: u32, data: &[u8]) -> Result<(), String> {
        if data.is_empty() {
            return Err("cannot write empty clipboard payload".to_string());
        }
        let hmem = GlobalAlloc(GMEM_MOVEABLE, data.len());
        if hmem.is_null() {
            return Err("GlobalAlloc failed for clipboard image".to_string());
        }
        let dst = GlobalLock(hmem) as *mut u8;
        if dst.is_null() {
            GlobalFree(hmem);
            return Err("GlobalLock failed for clipboard image".to_string());
        }
        ptr::copy_nonoverlapping(data.as_ptr(), dst, data.len());
        GlobalUnlock(hmem);

        let res = SetClipboardData(format, hmem);
        if res.is_null() {
            // OS only takes ownership if SetClipboardData succeeds.
            GlobalFree(hmem);
            return Err(format!("SetClipboardData failed for format {format}"));
        }
        Ok(())
    }

    let png_name: [u16; 4] = [b'P' as u16, b'N' as u16, b'G' as u16, 0];
    let cf_png = unsafe { RegisterClipboardFormatW(png_name.as_ptr()) };
    if cf_png == 0 {
        return Err("failed to register PNG clipboard format".to_string());
    }

    let mut opened = false;
    for attempt in 0..8 {
        if unsafe { OpenClipboard(ptr::null_mut()) } != 0 {
            opened = true;
            break;
        }
        if attempt < 7 {
            std::thread::sleep(Duration::from_millis(15));
        }
    }
    if !opened {
        return Err("unable to open Windows clipboard".to_string());
    }
    let _guard = ClipboardGuard;

    if unsafe { EmptyClipboard() } == 0 {
        return Err("failed to clear Windows clipboard".to_string());
    }

    unsafe {
        set_clipboard_bytes(CF_DIBV5, dibv5_bytes)?;
        set_clipboard_bytes(cf_png, png_bytes)?;
    }

    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn write_lossless_image_to_clipboard(_png_bytes: &[u8], _dibv5_bytes: &[u8]) -> Result<(), String> {
    Err("native image clipboard copy is only supported on Windows".to_string())
}

/// Copy a manga/comic page straight to the system clipboard at full resolution
/// with no quality loss (`PNG` + uncompressed 32-bit `CF_DIBV5`).
#[tauri::command]
pub fn copy_manga_page_to_clipboard(
    state: State<'_, AppState>,
    book_id: i64,
    entry_path: String,
) -> Result<(), String> {
    let clean_entry =
        crate::formats::archive::sanitize_entry_path(&entry_path)
            .map_err(|e| e.to_string())?;
    let cache = shared_resource_cache();
    let payload = if let Some(cached) = cache.get(book_id, &clean_entry) {
        cached
    } else {
        let target = {
            let guard = state
                .db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            crate::protocol::cache::resolve_book_stream_target(&state.paths, &guard, book_id)
                .map_err(|e| e.to_string())?
        };
        crate::protocol::cache::stream_book_resource_resolved(
            cache,
            book_id,
            &target,
            &clean_entry,
        )
        .map_err(|e| e.to_string())?
    };

    let (png_bytes, dibv5_bytes) = prepare_lossless_clipboard_image(&payload.bytes)?;
    write_lossless_image_to_clipboard(&png_bytes, &dibv5_bytes)
}

/// Copy raw lossless PNG bytes (e.g. decoded client-side from AVIF) to the
/// Windows clipboard as both `"PNG"` and uncompressed 32-bit `CF_DIBV5`.
#[tauri::command]
pub fn copy_png_bytes_to_clipboard(png_base64: String) -> Result<(), String> {
    let png_bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.trim())
        .map_err(|e| format!("invalid base64 PNG data: {e}"))?;
    if !is_png_bytes(&png_bytes) {
        return Err("payload is not a valid PNG image".to_string());
    }
    let (prepared_png, dibv5_bytes) = prepare_lossless_clipboard_image(&png_bytes)?;
    write_lossless_image_to_clipboard(&prepared_png, &dibv5_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_olive_book_url_encodes_spaces_and_special_chars() {
        let url = build_olive_book_url(42, "Chapter 01/Page #02 (final).png");
        #[cfg(target_os = "windows")]
        let expected = "http://olive.localhost/book/42/Chapter%2001/Page%20%2302%20%28final%29.png";
        #[cfg(not(target_os = "windows"))]
        let expected = "olive://localhost/book/42/Chapter%2001/Page%20%2302%20%28final%29.png";
        assert_eq!(url, expected);
    }

    #[test]
    fn parse_manga_page_anchor_handles_anchor_percent_and_bounds() {
        assert_eq!(parse_manga_page_anchor(Some("page:5"), 0.0, 20), 5);
        assert_eq!(parse_manga_page_anchor(Some("page:99"), 0.0, 20), 19);
        assert_eq!(parse_manga_page_anchor(None, 50.0, 21), 10);
        assert_eq!(parse_manga_page_anchor(None, 0.0, 0), 0);
    }

    #[test]
    fn resolve_default_direction_prioritizes_comic_info_then_category() {
        assert_eq!(resolve_default_direction("comic", Some("rtl")), "rtl");
        assert_eq!(resolve_default_direction("manga", Some("ltr")), "ltr");
        assert_eq!(resolve_default_direction("manga", None), "ltr");
        assert_eq!(resolve_default_direction("comic", None), "ltr");
    }

    #[test]
    fn encode_payload_to_dto_produces_valid_base64_and_data_url() {
        let payload = ResourcePayload {
            mime_type: "image/png".to_string(),
            bytes: b"hello".to_vec(),
        };
        let dto = encode_payload_to_dto(7, "001.png", &payload);
        assert_eq!(dto.book_id, 7);
        assert_eq!(dto.byte_length, 5);
        assert_eq!(dto.data_base64, "aGVsbG8=");
        assert_eq!(dto.data_url, "data:image/png;base64,aGVsbG8=");
    }

    #[test]
    fn build_dibv5_bytes_writes_valid_header_and_bottom_up_bgra() {
        let mut rgba = image::RgbaImage::new(2, 2);
        // Top row: red, green; bottom row: blue, white
        rgba.put_pixel(0, 0, image::Rgba([255, 0, 0, 255]));
        rgba.put_pixel(1, 0, image::Rgba([0, 255, 0, 128]));
        rgba.put_pixel(0, 1, image::Rgba([0, 0, 255, 255]));
        rgba.put_pixel(1, 1, image::Rgba([255, 255, 255, 200]));

        let dib = build_dibv5_bytes(&rgba).expect("dib should build");
        assert_eq!(dib.len(), 124 + 16);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 124);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(dib[16..20].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(dib[20..24].try_into().unwrap()), 16);
        // Bottom row stored first (y = 1): blue, white in BGRA
        assert_eq!(&dib[124..128], &[255, 0, 0, 255]);
        assert_eq!(&dib[128..132], &[255, 255, 255, 200]);
        // Top row stored second (y = 0): red, green in BGRA
        assert_eq!(&dib[132..136], &[0, 0, 255, 255]);
        assert_eq!(&dib[136..140], &[0, 255, 0, 128]);
    }

    #[test]
    fn prepare_lossless_clipboard_image_preserves_original_png_and_converts_jpeg_losslessly() {
        let mut rgba = image::RgbaImage::new(2, 2);
        rgba.put_pixel(0, 0, image::Rgba([10, 20, 30, 255]));
        rgba.put_pixel(1, 0, image::Rgba([40, 50, 60, 255]));
        rgba.put_pixel(0, 1, image::Rgba([70, 80, 90, 255]));
        rgba.put_pixel(1, 1, image::Rgba([100, 110, 120, 255]));

        // Original PNG bytes must pass through identically bit-for-bit.
        let mut original_png = Vec::new();
        {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::ImageEncoder as _;
            PngEncoder::new_with_quality(
                &mut original_png,
                CompressionType::Best,
                FilterType::NoFilter,
            )
            .write_image(rgba.as_raw(), 2, 2, image::ExtendedColorType::Rgba8)
            .unwrap();
        }
        let (out_png, out_dib) =
            prepare_lossless_clipboard_image(&original_png).expect("png prep should succeed");
        assert_eq!(out_png, original_png);
        assert_eq!(out_dib.len(), 124 + 16);

        // JPEG input must convert to valid lossless PNG + DIBv5 of identical dimensions.
        let mut jpeg_bytes = Vec::new();
        image::DynamicImage::ImageRgba8(rgba)
            .to_rgb8()
            .write_to(&mut std::io::Cursor::new(&mut jpeg_bytes), image::ImageFormat::Jpeg)
            .unwrap();
        let (from_jpg_png, from_jpg_dib) =
            prepare_lossless_clipboard_image(&jpeg_bytes).expect("jpeg prep should succeed");
        assert!(is_png_bytes(&from_jpg_png));
        let decoded = image::load_from_memory(&from_jpg_png).unwrap();
        assert_eq!(decoded.width(), 2);
        assert_eq!(decoded.height(), 2);
        assert_eq!(from_jpg_dib.len(), 124 + 16);
    }

    #[test]
    fn resolve_manga_initial_position_resets_completed_only() {
        assert_eq!(
            resolve_manga_initial_position("completed", Some("page:18".to_string()), 100.0, 20),
            (0, None)
        );
        assert_eq!(
            resolve_manga_initial_position("reading", Some("page:7".to_string()), 35.0, 20),
            (7, Some("page:7".to_string()))
        );
        assert_eq!(
            resolve_manga_initial_position("unread", None, 0.0, 20),
            (0, None)
        );
    }

    #[test]
    fn sanitize_entry_path_preserves_literal_percent_and_rejects_traversal() {
        assert_eq!(
            crate::formats::archive::sanitize_entry_path("Mob Psycho 100%/Page 50%.png").unwrap(),
            "Mob Psycho 100%/Page 50%.png"
        );
        assert!(crate::formats::archive::sanitize_entry_path("../secret.png").is_err());
        assert!(crate::formats::archive::sanitize_entry_path("/etc/passwd").is_err());
    }

    #[test]
    fn generate_thumbnail_jpeg_resizes_tall_image_and_preserves_aspect_ratio() {
        let mut png_bytes = Vec::new();
        {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::ImageEncoder as _;
            let rgba = image::RgbaImage::from_pixel(400, 800, image::Rgba([120, 140, 100, 255]));
            PngEncoder::new_with_quality(
                &mut png_bytes,
                CompressionType::Fast,
                FilterType::NoFilter,
            )
            .write_image(rgba.as_raw(), 400, 800, image::ExtendedColorType::Rgba8)
            .unwrap();
        }
        let jpeg = generate_thumbnail_jpeg(&png_bytes, 180).expect("thumbnail should generate");
        let decoded = image::load_from_memory(&jpeg).expect("jpeg should decode");
        assert_eq!(decoded.width(), 90);
        assert_eq!(decoded.height(), 180);
    }

    #[test]
    fn manga_cover_offset_persists_in_sqlite() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        crate::db::migrations::run_migrations(&conn).expect("migrations");
        let now = chrono::Utc::now().to_rfc3339();
        let cat_id: i64 = conn
            .query_row(
                "SELECT id FROM categories WHERE slug = 'manga'",
                [],
                |r| r.get(0),
            )
            .expect("manga category");
        conn.execute(
            "INSERT INTO books (title, relative_path, format, content_hash, category_id, added_at, updated_at, missing, is_folder, reading_status, progress_percent)
             VALUES (?1, ?2, 'cbz', 'hash-test', ?3, ?4, ?4, 0, 0, 'unread', 0.0)",
            params!["Test Manga", "Manga/test.cbz", cat_id, now],
        )
        .expect("insert book");
        let book_id = conn.last_insert_rowid();

        let initial = load_book_record(&conn, book_id).expect("load book");
        assert_eq!(initial.manga_cover_offset, None);

        set_manga_cover_offset_inner(&conn, book_id, false).expect("set false");
        let updated_off = load_book_record(&conn, book_id).expect("load book off");
        assert_eq!(updated_off.manga_cover_offset, Some(0));

        set_manga_cover_offset_inner(&conn, book_id, true).expect("set true");
        let updated_on = load_book_record(&conn, book_id).expect("load book on");
        assert_eq!(updated_on.manga_cover_offset, Some(1));
    }
}
