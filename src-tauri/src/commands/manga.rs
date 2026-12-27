use crate::commands::AppState;
use crate::formats::archive::ArchiveDocument;
use crate::formats::{DocumentProvider, FormatKind, ResourcePayload, TocEntry};
use crate::protocol::cache::{shared_resource_cache, stream_book_resource};
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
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
    pub next_volume_book_id: Option<i64>,
    pub next_volume_title: Option<String>,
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
    progress_percent: f64,
    progress_anchor: Option<String>,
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
/// 2. Category kind (`"comic"` -> `"ltr"`, `"manga"` -> `"rtl"`)
/// 3. Fallback `"rtl"`
pub fn resolve_default_direction(
    category_kind: &str,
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

    if category_kind.eq_ignore_ascii_case("comic") {
        "ltr".to_string()
    } else {
        "rtl".to_string()
    }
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
                b.progress_percent,
                b.progress_anchor,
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
                    progress_percent: r.get(10)?,
                    progress_anchor: r.get(11)?,
                    missing: r.get::<_, i64>(12)? != 0,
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

fn find_next_volume_in_series(
    conn: &Connection,
    book_id: i64,
    series_id: Option<i64>,
) -> Option<(i64, String)> {
    let sid = series_id?;
    let mut stmt = conn
        .prepare(
            "SELECT id, title
             FROM books
             WHERE series_id = ?1 AND missing = 0
             ORDER BY
                CASE WHEN volume_number IS NULL THEN 1 ELSE 0 END ASC,
                volume_number ASC,
                LOWER(title) ASC,
                id ASC",
        )
        .ok()?;

    let rows: Vec<(i64, String)> = stmt
        .query_map(params![sid], |r| Ok((r.get(0)?, r.get(1)?)))
        .ok()?
        .filter_map(Result::ok)
        .collect();

    let pos = rows.iter().position(|(id, _)| *id == book_id)?;
    rows.get(pos + 1).cloned()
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
    let (record, next_volume, abs_path) = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        let record = load_book_record(&guard, book_id)?;
        let next_volume = find_next_volume_in_series(&guard, book_id, record.series_id);
        let abs_path = crate::db::resolve_book_disk_path(
            &state.paths,
            &guard,
            record.source_id,
            &record.relative_path,
        )?;
        (record, next_volume, abs_path)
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

    let initial_page_index = parse_manga_page_anchor(
        record.progress_anchor.as_deref(),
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
        progress_anchor: record.progress_anchor,
        next_volume_book_id: next_volume.as_ref().map(|(id, _)| *id),
        next_volume_title: next_volume.map(|(_, t)| t),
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
    let payload = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        stream_book_resource(
            &state.paths,
            &guard,
            shared_resource_cache(),
            book_id,
            &entry_path,
        )
        .map_err(|e| e.to_string())?
    };

    Ok(encode_payload_to_dto(book_id, &entry_path, &payload))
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
        assert_eq!(resolve_default_direction("manga", None), "rtl");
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
}
