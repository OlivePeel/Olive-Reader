use crate::commands::AppState;
use crate::formats::epub::EpubProvider;
use crate::formats::search::{search_epub, search_text, BookSearchHit};
use crate::formats::text::TextProvider;
use crate::formats::{DocumentMetadata, DocumentProvider, FormatKind, TocEntry};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::State;

const MAX_CACHED_BOOKS: usize = 4;
const DEFAULT_MAX_SEARCH_RESULTS: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowableChapterSummary {
    pub index: usize,
    pub id: String,
    pub title: String,
    pub href: String,
    pub media_type: String,
    pub char_weight: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowableBookManifest {
    pub book_id: i64,
    pub format: String,
    pub metadata: DocumentMetadata,
    pub chapters: Vec<ReflowableChapterSummary>,
    pub toc: Vec<TocEntry>,
    pub cover_href: Option<String>,
    pub initial_anchor: Option<String>,
    pub progress_percent: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowableChapterPayload {
    pub book_id: i64,
    pub chapter_index: usize,
    pub chapter_count: usize,
    pub title: String,
    pub href: String,
    pub base_path: String,
    pub html: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowableResourcePayload {
    pub mime_type: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowableChapterHtmlItem {
    pub chapter_index: usize,
    pub href: String,
    pub html: String,
}

enum OpenReflowable {
    Epub(EpubProvider),
    Text(TextProvider),
}

struct CachedBookEntry {
    book_id: i64,
    abs_path: PathBuf,
    file_len: u64,
    mtime_ms: i64,
    handle: Arc<OpenReflowable>,
}

static REFLOWABLE_CACHE: OnceLock<Mutex<Vec<CachedBookEntry>>> = OnceLock::new();

fn cache_lock() -> &'static Mutex<Vec<CachedBookEntry>> {
    REFLOWABLE_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// Evict any cached open handle (releasing open Windows EPUB file handles before delete/move).
pub fn evict_reflowable_cache(book_id: i64) {
    if let Ok(mut guard) = cache_lock().lock() {
        guard.retain(|e| e.book_id != book_id);
    }
}

struct BookDbLookup {
    format: String,
    relative_path: String,
    source_id: Option<i64>,
    progress_anchor: Option<String>,
    progress_percent: f64,
    reading_status: String,
}

fn lookup_book_record(state: &AppState, book_id: i64) -> Result<(BookDbLookup, PathBuf), String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;

    let row = guard
        .query_row(
            "SELECT format, relative_path, source_id, progress_anchor, progress_percent, reading_status
             FROM books
             WHERE id = ?1",
            params![book_id],
            |r| {
                Ok(BookDbLookup {
                    format: r.get(0)?,
                    relative_path: r.get(1)?,
                    source_id: r.get(2)?,
                    progress_anchor: r.get(3)?,
                    progress_percent: r.get(4)?,
                    reading_status: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("failed to query book {book_id}: {e}"))?;

    let record = row.ok_or_else(|| format!("book {book_id} not found"))?;
    let abs_path = crate::db::resolve_book_disk_path(
        &state.paths,
        &guard,
        record.source_id,
        &record.relative_path,
    )?;
    Ok((record, abs_path))
}

fn resolve_and_open_reflowable(
    state: &AppState,
    book_id: i64,
) -> Result<(BookDbLookup, Arc<OpenReflowable>), String> {
    let (record, abs_path) = lookup_book_record(state, book_id)?;
    let handle = get_or_open_reflowable(book_id, &abs_path, &record.format)?;
    Ok((record, handle))
}

fn get_or_open_reflowable(
    book_id: i64,
    abs_path: &Path,
    format: &str,
) -> Result<Arc<OpenReflowable>, String> {
    let meta = fs::metadata(abs_path)
        .map_err(|e| format!("unable to access book file {}: {e}", abs_path.display()))?;
    let file_len = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    if let Ok(mut guard) = cache_lock().lock() {
        if let Some(pos) = guard.iter().position(|entry| {
            entry.book_id == book_id
                && entry.abs_path == abs_path
                && entry.file_len == file_len
                && entry.mtime_ms == mtime_ms
        }) {
            let entry = guard.remove(pos);
            let handle = Arc::clone(&entry.handle);
            guard.push(entry);
            return Ok(handle);
        }
    }

    let opened = open_reflowable_from_path(abs_path, format)?;
    let handle = Arc::new(opened);

    if let Ok(mut guard) = cache_lock().lock() {
        guard.retain(|e| e.book_id != book_id);
        if guard.len() >= MAX_CACHED_BOOKS {
            guard.remove(0);
        }
        guard.push(CachedBookEntry {
            book_id,
            abs_path: abs_path.to_path_buf(),
            file_len,
            mtime_ms,
            handle: Arc::clone(&handle),
        });
    }

    Ok(handle)
}

fn open_reflowable_from_path(abs_path: &Path, format: &str) -> Result<OpenReflowable, String> {
    let kind = match format.to_ascii_lowercase().as_str() {
        "epub" => FormatKind::Epub,
        "txt" => FormatKind::Txt,
        "md" | "markdown" => FormatKind::Md,
        other => {
            return Err(format!(
                "format '{other}' is not a reflowable book format (expected epub, txt, or md)"
            ))
        }
    };

    match kind {
        FormatKind::Epub => EpubProvider::open(abs_path)
            .map(OpenReflowable::Epub)
            .map_err(|e| format!("failed to open EPUB: {e}")),
        FormatKind::Txt | FormatKind::Md => TextProvider::open(abs_path, kind)
            .map(OpenReflowable::Text)
            .map_err(|e| format!("failed to open text document: {e}")),
        _ => Err("unsupported reflowable format".to_string()),
    }
}

fn build_manifest(
    book_id: i64,
    format: &str,
    handle: &OpenReflowable,
    initial_anchor: Option<String>,
    progress_percent: f64,
) -> Result<ReflowableBookManifest, String> {
    match handle {
        OpenReflowable::Epub(epub) => {
            let metadata = epub.metadata().map_err(|e| e.to_string())?;
            let toc = epub.table_of_contents().map_err(|e| e.to_string())?;
            let chapters = epub
                .spine()
                .iter()
                .map(|s| ReflowableChapterSummary {
                    index: s.index,
                    id: s.idref.clone(),
                    title: s.title.clone().unwrap_or_default(),
                    href: s.href.clone(),
                    media_type: s.media_type.clone(),
                    char_weight: s.byte_size.max(1),
                })
                .collect();

            Ok(ReflowableBookManifest {
                book_id,
                format: format.to_string(),
                metadata,
                chapters,
                toc,
                cover_href: epub.cover_href().map(str::to_string),
                initial_anchor,
                progress_percent,
            })
        }
        OpenReflowable::Text(text) => {
            let metadata = text.metadata().map_err(|e| e.to_string())?;
            let toc = text.table_of_contents().map_err(|e| e.to_string())?;
            let chapters = text
                .chapters()
                .iter()
                .map(|c| ReflowableChapterSummary {
                    index: c.index,
                    id: c.id.clone(),
                    title: c.title.clone(),
                    href: c.resource_path.clone(),
                    media_type: "text/html; charset=utf-8".to_string(),
                    char_weight: (c.html.len() as u64).max(1),
                })
                .collect();

            Ok(ReflowableBookManifest {
                book_id,
                format: format.to_string(),
                metadata,
                chapters,
                toc,
                cover_href: None,
                initial_anchor,
                progress_percent,
            })
        }
    }
}

fn build_chapter_payload(
    book_id: i64,
    handle: &OpenReflowable,
    chapter_index: usize,
) -> Result<ReflowableChapterPayload, String> {
    match handle {
        OpenReflowable::Epub(epub) => {
            let chapter_count = epub.chapter_count();
            let item = epub
                .spine()
                .get(chapter_index)
                .ok_or_else(|| format!("chapter index {chapter_index} out of bounds"))?;
            let html = epub
                .read_chapter_html(chapter_index)
                .map_err(|e| e.to_string())?;
            let title = epub.chapter_title(chapter_index);
            let base_path = parent_dir_of(&item.href);

            Ok(ReflowableChapterPayload {
                book_id,
                chapter_index,
                chapter_count,
                title,
                href: item.href.clone(),
                base_path,
                html,
            })
        }
        OpenReflowable::Text(text) => {
            let chapter_count = text.chapter_count();
            let ch = text
                .chapters()
                .get(chapter_index)
                .ok_or_else(|| format!("chapter index {chapter_index} out of bounds"))?;
            let base_path = parent_dir_of(&ch.resource_path);

            Ok(ReflowableChapterPayload {
                book_id,
                chapter_index,
                chapter_count,
                title: ch.title.clone(),
                href: ch.resource_path.clone(),
                base_path,
                html: ch.html.clone(),
            })
        }
    }
}

fn read_resource_base64_inner(
    handle: &OpenReflowable,
    resource_path: &str,
) -> Result<ReflowableResourcePayload, String> {
    let payload = match handle {
        OpenReflowable::Epub(epub) => epub.read_resource(resource_path),
        OpenReflowable::Text(text) => text.read_resource(resource_path),
    }
    .map_err(|e| e.to_string())?;

    Ok(ReflowableResourcePayload {
        mime_type: payload.mime_type,
        data_base64: BASE64_STANDARD.encode(&payload.bytes),
    })
}

fn search_inner(
    handle: &OpenReflowable,
    query: &str,
    max_results: usize,
) -> Result<Vec<BookSearchHit>, String> {
    match handle {
        OpenReflowable::Epub(epub) => search_epub(epub, query, max_results).map_err(|e| e.to_string()),
        OpenReflowable::Text(text) => Ok(search_text(text, query, max_results)),
    }
}

fn parent_dir_of(href: &str) -> String {
    match href.rfind('/') {
        Some(idx) => href[..idx].to_string(),
        None => String::new(),
    }
}

/// Books specifically marked `"completed"` always open on Page 1.
fn resolve_reflowable_initial_position(
    reading_status: &str,
    progress_anchor: Option<String>,
    progress_percent: f64,
) -> (Option<String>, f64) {
    if reading_status.eq_ignore_ascii_case("completed") {
        (None, 0.0)
    } else {
        (progress_anchor, progress_percent)
    }
}

/// Open a reflowable book (EPUB, TXT, or Markdown) by database `book_id` and
/// return its metadata, chapter list, Table of Contents, and saved anchor.
#[tauri::command]
pub fn open_reflowable_book(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<ReflowableBookManifest, String> {
    let (record, handle) = resolve_and_open_reflowable(&state, book_id)?;
    let (initial_anchor, initial_percent) = resolve_reflowable_initial_position(
        &record.reading_status,
        record.progress_anchor,
        record.progress_percent,
    );
    build_manifest(
        book_id,
        &record.format,
        &handle,
        initial_anchor,
        initial_percent,
    )
}

/// Fetch a single reflowable chapter's HTML and path metadata by `chapter_index`.
#[tauri::command]
pub fn get_reflowable_chapter(
    state: State<'_, AppState>,
    book_id: i64,
    chapter_index: usize,
) -> Result<ReflowableChapterPayload, String> {
    let (_record, handle) = resolve_and_open_reflowable(&state, book_id)?;
    build_chapter_payload(book_id, &handle, chapter_index)
}

/// Stream an internal resource (image, CSS, font) from a reflowable book as
/// base64 with MIME type (serves as fallback alongside `olive://book/{id}/...`).
#[tauri::command]
pub fn read_reflowable_resource_base64(
    state: State<'_, AppState>,
    book_id: i64,
    resource_path: String,
) -> Result<ReflowableResourcePayload, String> {
    let (_record, handle) = resolve_and_open_reflowable(&state, book_id)?;
    read_resource_base64_inner(&handle, &resource_path)
}

/// Batch-read all spine chapter HTML payloads in one fast in-memory pass for
/// exact client-side pagination measurement and caching. Capped at 32 MiB to
/// bound peak memory on unusually large books.
#[tauri::command]
pub fn get_all_reflowable_chapters(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<Vec<ReflowableChapterHtmlItem>, String> {
    const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
    let (_record, handle) = resolve_and_open_reflowable(&state, book_id)?;

    let mut total_bytes = 0usize;
    let mut items = Vec::new();

    match handle.as_ref() {
        OpenReflowable::Epub(epub) => {
            items.reserve(epub.chapter_count());
            for item in epub.spine() {
                let html = epub
                    .read_chapter_html(item.index)
                    .map_err(|e| e.to_string())?;
                total_bytes = total_bytes.saturating_add(html.len());
                if total_bytes > MAX_TOTAL_BYTES {
                    return Err("book HTML exceeds batch pagination budget".to_string());
                }
                items.push(ReflowableChapterHtmlItem {
                    chapter_index: item.index,
                    href: item.href.clone(),
                    html,
                });
            }
        }
        OpenReflowable::Text(text) => {
            items.reserve(text.chapter_count());
            for ch in text.chapters() {
                total_bytes = total_bytes.saturating_add(ch.html.len());
                if total_bytes > MAX_TOTAL_BYTES {
                    return Err("book HTML exceeds batch pagination budget".to_string());
                }
                items.push(ReflowableChapterHtmlItem {
                    chapter_index: ch.index,
                    href: ch.resource_path.clone(),
                    html: ch.html.clone(),
                });
            }
        }
    }

    Ok(items)
}

/// Run fast case-insensitive full-text search across all chapters of an EPUB,
/// TXT, or Markdown book.
#[tauri::command]
pub fn search_reflowable_book(
    state: State<'_, AppState>,
    book_id: i64,
    query: String,
    max_results: Option<usize>,
) -> Result<Vec<BookSearchHit>, String> {
    let (_record, handle) = resolve_and_open_reflowable(&state, book_id)?;
    let limit = max_results
        .unwrap_or(DEFAULT_MAX_SEARCH_RESULTS)
        .clamp(1, 1000);
    search_inner(&handle, &query, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_book_manifest_chapter_and_search_pipeline() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let md_path = tmp.path().join("guide.md");
        fs::write(
            &md_path,
            "# Desk Notes\n\nWarm parchment paper.\n\n# Night Lamp\n\nBrass lantern glow.\n",
        )
        .expect("write md");

        let handle = open_reflowable_from_path(&md_path, "md").expect("open");
        let manifest = build_manifest(42, "md", &handle, Some("ch:1:off:0".into()), 50.0)
            .expect("manifest");
        assert_eq!(manifest.book_id, 42);
        assert_eq!(manifest.chapters.len(), 2);
        assert_eq!(manifest.initial_anchor.as_deref(), Some("ch:1:off:0"));

        let ch1 = build_chapter_payload(42, &handle, 1).expect("ch1");
        assert_eq!(ch1.chapter_index, 1);
        assert_eq!(ch1.chapter_count, 2);
        assert!(ch1.html.contains("Brass lantern glow."));

        let res = read_resource_base64_inner(&handle, &ch1.href).expect("base64");
        assert!(res.mime_type.contains("text/html"));
        assert!(!res.data_base64.is_empty());

        let hits = search_inner(&handle, "lantern", 20).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chapter_index, 1);
        assert!(hits[0].anchor.starts_with("ch:1:off:"));
    }

    #[test]
    fn resolve_reflowable_initial_position_resets_completed_only() {
        assert_eq!(
            resolve_reflowable_initial_position("completed", Some("ch:5:off:120".into()), 100.0),
            (None, 0.0)
        );
        assert_eq!(
            resolve_reflowable_initial_position("reading", Some("ch:2:off:40".into()), 42.5),
            (Some("ch:2:off:40".into()), 42.5)
        );
        assert_eq!(
            resolve_reflowable_initial_position("unread", None, 0.0),
            (None, 0.0)
        );
    }
}
