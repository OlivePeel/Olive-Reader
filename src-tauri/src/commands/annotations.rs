use crate::commands::AppState;
use crate::db::sync_book_fts;
use crate::logging;
use crate::portable::PortablePaths;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgressDto {
    pub book_id: i64,
    pub reading_status: String,
    pub progress_percent: f64,
    pub progress_anchor: Option<String>,
    pub last_read_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BatchReadingProgressEntry {
    pub book_id: i64,
    pub reading_status: String,
    pub progress_percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkDto {
    pub id: i64,
    pub book_id: i64,
    pub label: String,
    pub anchor: String,
    pub excerpt: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightDto {
    pub id: i64,
    pub book_id: i64,
    pub color: String,
    pub quote: String,
    pub note: Option<String>,
    pub anchor: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingSessionDto {
    pub id: i64,
    pub book_id: i64,
    pub book_title: String,
    pub format: String,
    pub started_at: String,
    pub ended_at: String,
    pub duration_seconds: i64,
    pub pages_read: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BookReadingStatDto {
    pub book_id: i64,
    pub title: String,
    pub author: Option<String>,
    pub format: String,
    pub category_name: String,
    pub reading_status: String,
    pub progress_percent: f64,
    pub page_count: Option<i64>,
    pub total_pages_read: i64,
    pub last_read_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CategoryStatDto {
    pub name: String,
    pub slug: String,
    pub total_books: i64,
    pub completed_books: i64,
    pub in_progress_books: i64,
    pub unread_books: i64,
    pub pages_turned: i64,
    pub total_size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesStatDto {
    pub id: i64,
    pub name: String,
    pub category_name: String,
    pub total_books: i64,
    pub completed_books: i64,
    pub in_progress_books: i64,
    pub average_progress: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FormatStatDto {
    pub format: String,
    pub count: i64,
    pub total_size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadingStatsDto {
    pub total_books: i64,
    pub total_pages: i64,
    pub books_completed: i64,
    pub books_in_progress: i64,
    pub books_unread: i64,
    pub completion_rate: f64,
    pub total_library_size_bytes: i64,
    pub categories: Vec<CategoryStatDto>,
    pub series: Vec<SeriesStatDto>,
    pub formats: Vec<FormatStatDto>,
    pub per_book: Vec<BookReadingStatDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportAnnotationsResult {
    pub file_path: String,
    pub format: String,
    pub content: String,
    pub bookmark_count: usize,
    pub highlight_count: usize,
}

fn sanitize_reading_status(raw: &str, progress_percent: f64) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "unread" => "unread".to_string(),
        "reading" => "reading".to_string(),
        "completed" => "completed".to_string(),
        _ => {
            if progress_percent >= 99.5 {
                "completed".to_string()
            } else if progress_percent > 0.0 {
                "reading".to_string()
            } else {
                "unread".to_string()
            }
        }
    }
}

fn sanitize_highlight_color(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "olive" => "olive".to_string(),
        "ochre" => "ochre".to_string(),
        "terracotta" => "terracotta".to_string(),
        "slate" => "slate".to_string(),
        _ => "olive".to_string(),
    }
}

fn normalize_optional_text(input: Option<String>) -> Option<String> {
    input.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn ensure_book_exists(conn: &Connection, book_id: i64) -> Result<(), String> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to verify book {book_id}: {e}"))?;

    if exists.is_none() {
        return Err(format!("book not found: {book_id}"));
    }
    Ok(())
}

// =========================================================================
// Core implementations (testable without Tauri runtime)
// =========================================================================

pub fn save_reading_progress_impl(
    conn: &Connection,
    book_id: i64,
    reading_status: &str,
    progress_percent: f64,
    progress_anchor: Option<String>,
) -> Result<ReadingProgressDto, String> {
    let clamped = if progress_percent.is_finite() {
        progress_percent.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let status = sanitize_reading_status(reading_status, clamped);
    let anchor = normalize_optional_text(progress_anchor);
    let now = Utc::now().to_rfc3339();

    let updated = conn
        .execute(
            "UPDATE books
             SET reading_status = ?1,
                 progress_percent = ?2,
                 progress_anchor = COALESCE(?3, progress_anchor),
                 last_read_at = ?4,
                 updated_at = ?4
             WHERE id = ?5",
            params![status, clamped, anchor, now, book_id],
        )
        .map_err(|e| format!("failed to save reading progress: {e}"))?;

    if updated == 0 {
        return Err(format!("book not found: {book_id}"));
    }

    let stored_anchor: Option<String> = conn
        .query_row(
            "SELECT progress_anchor FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to read saved progress anchor: {e}"))?
        .flatten();

    Ok(ReadingProgressDto {
        book_id,
        reading_status: status,
        progress_percent: clamped,
        progress_anchor: stored_anchor,
        last_read_at: now,
    })
}

pub fn batch_update_reading_progress_impl(
    conn: &Connection,
    entries: &[BatchReadingProgressEntry],
) -> Result<usize, String> {
    if entries.is_empty() {
        return Ok(0);
    }

    conn.execute_batch("SAVEPOINT batch_progress;")
        .map_err(|e| format!("failed to start batch progress update: {e}"))?;

    let now = Utc::now().to_rfc3339();
    let mut updated_count = 0usize;

    let result = (|| -> Result<usize, String> {
        for entry in entries {
            let safe_pct = if entry.progress_percent.is_finite() {
                entry.progress_percent.clamp(0.0, 100.0)
            } else {
                0.0
            };
            let status = sanitize_reading_status(&entry.reading_status, safe_pct);

            let affected = match status.as_str() {
                "completed" => conn.execute(
                    "UPDATE books
                     SET reading_status = 'completed',
                         progress_percent = 100.0,
                         progress_anchor = NULL,
                         updated_at = ?1
                     WHERE id = ?2",
                    params![now, entry.book_id],
                ),
                "reading" => {
                    let reading_pct = if safe_pct <= 0.0 {
                        50.0
                    } else {
                        safe_pct.clamp(1.0, 99.0)
                    };
                    conn.execute(
                        "UPDATE books
                         SET reading_status = 'reading',
                             progress_percent = ?1,
                             progress_anchor = NULL,
                             last_read_at = ?2,
                             updated_at = ?2
                         WHERE id = ?3",
                        params![reading_pct, now, entry.book_id],
                    )
                }
                _ => conn.execute(
                    "UPDATE books
                     SET reading_status = 'unread',
                         progress_percent = 0.0,
                         progress_anchor = NULL,
                         last_read_at = NULL,
                         updated_at = ?1
                     WHERE id = ?2",
                    params![now, entry.book_id],
                ),
            }
            .map_err(|e| format!("failed to update reading progress for book {}: {e}", entry.book_id))?;

            updated_count += affected;
        }
        Ok(updated_count)
    })();

    match result {
        Ok(count) => {
            conn.execute_batch("RELEASE SAVEPOINT batch_progress;")
                .map_err(|e| format!("failed to commit batch progress update: {e}"))?;
            Ok(count)
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT batch_progress; RELEASE SAVEPOINT batch_progress;");
            Err(err)
        }
    }
}

pub fn list_bookmarks_impl(conn: &Connection, book_id: i64) -> Result<Vec<BookmarkDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, label, anchor, excerpt, created_at
             FROM bookmarks
             WHERE book_id = ?1
             ORDER BY created_at DESC, id DESC",
        )
        .map_err(|e| format!("failed to prepare bookmarks query: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |r| {
            Ok(BookmarkDto {
                id: r.get(0)?,
                book_id: r.get(1)?,
                label: r.get(2)?,
                anchor: r.get(3)?,
                excerpt: r.get(4)?,
                created_at: r.get(5)?,
            })
        })
        .map_err(|e| format!("failed to query bookmarks: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to read bookmark rows: {e}"))
}

pub fn create_bookmark_impl(
    conn: &Connection,
    book_id: i64,
    label: &str,
    anchor: &str,
    excerpt: Option<String>,
) -> Result<BookmarkDto, String> {
    ensure_book_exists(conn, book_id)?;

    let clean_anchor = anchor.trim();
    if clean_anchor.is_empty() {
        return Err("bookmark anchor cannot be empty".to_string());
    }
    let clean_label = {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            "Bookmark".to_string()
        } else {
            trimmed.to_string()
        }
    };
    let clean_excerpt = normalize_optional_text(excerpt);
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO bookmarks (book_id, label, anchor, excerpt, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![book_id, clean_label, clean_anchor, clean_excerpt, now],
    )
    .map_err(|e| format!("failed to create bookmark: {e}"))?;

    let id = conn.last_insert_rowid();
    Ok(BookmarkDto {
        id,
        book_id,
        label: clean_label,
        anchor: clean_anchor.to_string(),
        excerpt: clean_excerpt,
        created_at: now,
    })
}

pub fn delete_bookmark_impl(conn: &Connection, bookmark_id: i64) -> Result<bool, String> {
    let affected = conn
        .execute("DELETE FROM bookmarks WHERE id = ?1", params![bookmark_id])
        .map_err(|e| format!("failed to delete bookmark {bookmark_id}: {e}"))?;
    Ok(affected > 0)
}

pub fn list_highlights_impl(conn: &Connection, book_id: i64) -> Result<Vec<HighlightDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, book_id, color, quote, note, anchor, created_at, updated_at
             FROM highlights
             WHERE book_id = ?1
             ORDER BY created_at DESC, id DESC",
        )
        .map_err(|e| format!("failed to prepare highlights query: {e}"))?;

    let rows = stmt
        .query_map(params![book_id], |r| {
            Ok(HighlightDto {
                id: r.get(0)?,
                book_id: r.get(1)?,
                color: r.get(2)?,
                quote: r.get(3)?,
                note: r.get(4)?,
                anchor: r.get(5)?,
                created_at: r.get(6)?,
                updated_at: r.get(7)?,
            })
        })
        .map_err(|e| format!("failed to query highlights: {e}"))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to read highlight rows: {e}"))
}

pub fn create_highlight_impl(
    conn: &Connection,
    book_id: i64,
    color: &str,
    quote: &str,
    note: Option<String>,
    anchor: &str,
) -> Result<HighlightDto, String> {
    ensure_book_exists(conn, book_id)?;

    let clean_quote = quote.trim();
    if clean_quote.is_empty() {
        return Err("highlight quote cannot be empty".to_string());
    }
    let clean_anchor = anchor.trim();
    if clean_anchor.is_empty() {
        return Err("highlight anchor cannot be empty".to_string());
    }

    let clean_color = sanitize_highlight_color(color);
    let clean_note = normalize_optional_text(note);
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO highlights (book_id, color, quote, note, anchor, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![
            book_id,
            clean_color,
            clean_quote,
            clean_note,
            clean_anchor,
            now
        ],
    )
    .map_err(|e| format!("failed to create highlight: {e}"))?;

    let id = conn.last_insert_rowid();
    sync_book_fts(conn, book_id).map_err(|e| format!("failed to sync FTS index: {e}"))?;

    Ok(HighlightDto {
        id,
        book_id,
        color: clean_color,
        quote: clean_quote.to_string(),
        note: clean_note,
        anchor: clean_anchor.to_string(),
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn update_highlight_impl(
    conn: &Connection,
    highlight_id: i64,
    color: &str,
    note: Option<String>,
) -> Result<HighlightDto, String> {
    let existing: HighlightDto = conn
        .query_row(
            "SELECT id, book_id, color, quote, note, anchor, created_at, updated_at
             FROM highlights
             WHERE id = ?1",
            params![highlight_id],
            |r| {
                Ok(HighlightDto {
                    id: r.get(0)?,
                    book_id: r.get(1)?,
                    color: r.get(2)?,
                    quote: r.get(3)?,
                    note: r.get(4)?,
                    anchor: r.get(5)?,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("failed to load highlight {highlight_id}: {e}"))?
        .ok_or_else(|| format!("highlight not found: {highlight_id}"))?;

    let clean_color = if color.trim().is_empty() {
        existing.color.clone()
    } else {
        sanitize_highlight_color(color)
    };
    let clean_note = normalize_optional_text(note);
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "UPDATE highlights
         SET color = ?1,
             note = ?2,
             updated_at = ?3
         WHERE id = ?4",
        params![clean_color, clean_note, now, highlight_id],
    )
    .map_err(|e| format!("failed to update highlight {highlight_id}: {e}"))?;

    sync_book_fts(conn, existing.book_id).map_err(|e| format!("failed to sync FTS index: {e}"))?;

    Ok(HighlightDto {
        id: existing.id,
        book_id: existing.book_id,
        color: clean_color,
        quote: existing.quote,
        note: clean_note,
        anchor: existing.anchor,
        created_at: existing.created_at,
        updated_at: now,
    })
}

pub fn delete_highlight_impl(conn: &Connection, highlight_id: i64) -> Result<bool, String> {
    let book_id: Option<i64> = conn
        .query_row(
            "SELECT book_id FROM highlights WHERE id = ?1",
            params![highlight_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to lookup highlight {highlight_id}: {e}"))?;

    let Some(bid) = book_id else {
        return Ok(false);
    };

    let affected = conn
        .execute("DELETE FROM highlights WHERE id = ?1", params![highlight_id])
        .map_err(|e| format!("failed to delete highlight {highlight_id}: {e}"))?;

    if affected > 0 {
        sync_book_fts(conn, bid).map_err(|e| format!("failed to sync FTS index: {e}"))?;
        Ok(true)
    } else {
        Ok(false)
    }
}

pub fn record_reading_session_impl(
    conn: &Connection,
    book_id: i64,
    started_at: &str,
    ended_at: &str,
    _duration_seconds: i64,
    pages_read: i64,
) -> Result<ReadingSessionDto, String> {
    let (book_title, format): (String, String) = conn
        .query_row(
            "SELECT title, format FROM books WHERE id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("failed to lookup book {book_id}: {e}"))?
        .ok_or_else(|| format!("book not found: {book_id}"))?;

    let now = Utc::now().to_rfc3339();
    let clean_started = if started_at.trim().is_empty() {
        now.clone()
    } else {
        started_at.trim().to_string()
    };
    let clean_ended = if ended_at.trim().is_empty() {
        now.clone()
    } else {
        ended_at.trim().to_string()
    };
    let safe_duration = 0i64;
    let safe_pages = pages_read.max(0);

    conn.execute(
        "INSERT INTO reading_sessions (book_id, started_at, ended_at, duration_seconds, pages_read)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![book_id, clean_started, clean_ended, safe_duration, safe_pages],
    )
    .map_err(|e| format!("failed to record reading session: {e}"))?;

    let id = conn.last_insert_rowid();

    let _ = conn.execute(
        "UPDATE books SET last_read_at = ?1, updated_at = ?2 WHERE id = ?3",
        params![clean_ended, now, book_id],
    );

    Ok(ReadingSessionDto {
        id,
        book_id,
        book_title,
        format,
        started_at: clean_started,
        ended_at: clean_ended,
        duration_seconds: safe_duration,
        pages_read: safe_pages,
    })
}

pub fn get_reading_stats_impl(conn: &Connection) -> Result<ReadingStatsDto, String> {
    let total_pages: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(pages_read), 0) FROM reading_sessions",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("failed to aggregate pages read: {e}"))?;

    let (total_books, books_completed, books_in_progress, books_unread, total_library_size_bytes): (
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = conn
        .query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN missing = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN missing = 0 AND reading_status = 'completed' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN missing = 0 AND reading_status = 'reading' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN missing = 0 AND reading_status = 'unread' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN missing = 0 THEN file_size ELSE 0 END), 0)
             FROM books",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map_err(|e| format!("failed to count reading statuses: {e}"))?;

    let completion_rate = if total_books > 0 {
        (((books_completed as f64) / (total_books as f64)) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    // Category / folder breakdown (including pages turned per category)
    let mut cat_stmt = conn
        .prepare(
            "SELECT
                c.name,
                c.slug,
                COUNT(DISTINCT CASE WHEN b.missing = 0 THEN b.id END) AS total_books,
                COUNT(DISTINCT CASE WHEN b.missing = 0 AND b.reading_status = 'completed' THEN b.id END) AS completed_books,
                COUNT(DISTINCT CASE WHEN b.missing = 0 AND b.reading_status = 'reading' THEN b.id END) AS in_progress_books,
                COUNT(DISTINCT CASE WHEN b.missing = 0 AND b.reading_status = 'unread' THEN b.id END) AS unread_books,
                COALESCE((
                    SELECT SUM(rs.pages_read)
                    FROM reading_sessions rs
                    INNER JOIN books b2 ON b2.id = rs.book_id
                    WHERE b2.category_id = c.id AND b2.missing = 0
                ), 0) AS pages_turned,
                COALESCE(SUM(CASE WHEN b.missing = 0 THEN b.file_size ELSE 0 END), 0) AS total_size_bytes
             FROM categories c
             LEFT JOIN books b ON b.category_id = c.id
             GROUP BY c.id
             HAVING total_books > 0
             ORDER BY total_books DESC, LOWER(c.name) ASC",
        )
        .map_err(|e| format!("failed to query category stats: {e}"))?;

    let categories = cat_stmt
        .query_map([], |r| {
            Ok(CategoryStatDto {
                name: r.get(0)?,
                slug: r.get(1)?,
                total_books: r.get(2)?,
                completed_books: r.get(3)?,
                in_progress_books: r.get(4)?,
                unread_books: r.get(5)?,
                pages_turned: r.get(6)?,
                total_size_bytes: r.get(7)?,
            })
        })
        .map_err(|e| format!("failed to map category stats: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to collect category stats: {e}"))?;

    // Series completion progress
    let mut series_stmt = conn
        .prepare(
            "SELECT
                s.id,
                s.name,
                c.name,
                COUNT(b.id) AS total_books,
                COALESCE(SUM(CASE WHEN b.reading_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_books,
                COALESCE(SUM(CASE WHEN b.reading_status = 'reading' THEN 1 ELSE 0 END), 0) AS in_progress_books,
                COALESCE(AVG(CASE WHEN b.reading_status = 'completed' THEN 100.0 ELSE b.progress_percent END), 0.0) AS average_progress
             FROM series s
             INNER JOIN categories c ON c.id = s.category_id
             INNER JOIN books b ON b.series_id = s.id AND b.missing = 0
             GROUP BY s.id
             ORDER BY average_progress DESC, total_books DESC, LOWER(s.name) ASC",
        )
        .map_err(|e| format!("failed to query series stats: {e}"))?;

    let series = series_stmt
        .query_map([], |r| {
            Ok(SeriesStatDto {
                id: r.get(0)?,
                name: r.get(1)?,
                category_name: r.get(2)?,
                total_books: r.get(3)?,
                completed_books: r.get(4)?,
                in_progress_books: r.get(5)?,
                average_progress: r.get(6)?,
            })
        })
        .map_err(|e| format!("failed to map series stats: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to collect series stats: {e}"))?;

    // Format mix & storage overview
    let mut fmt_stmt = conn
        .prepare(
            "SELECT
                LOWER(format) AS fmt,
                COUNT(*) AS cnt,
                COALESCE(SUM(file_size), 0) AS total_size
             FROM books
             WHERE missing = 0
             GROUP BY LOWER(format)
             ORDER BY cnt DESC, total_size DESC, fmt ASC",
        )
        .map_err(|e| format!("failed to query format stats: {e}"))?;

    let formats = fmt_stmt
        .query_map([], |r| {
            Ok(FormatStatDto {
                format: r.get(0)?,
                count: r.get(1)?,
                total_size_bytes: r.get(2)?,
            })
        })
        .map_err(|e| format!("failed to map format stats: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to collect format stats: {e}"))?;

    let mut per_book_stmt = conn
        .prepare(
            "SELECT
                b.id,
                b.title,
                b.author,
                b.format,
                c.name,
                b.reading_status,
                b.progress_percent,
                b.page_count,
                COALESCE(SUM(rs.pages_read), 0) AS total_pages_read,
                COALESCE(MAX(rs.ended_at), b.last_read_at) AS effective_last_read
             FROM books b
             INNER JOIN categories c ON c.id = b.category_id
             LEFT JOIN reading_sessions rs ON rs.book_id = b.id
             WHERE b.missing = 0
             GROUP BY b.id
             HAVING COUNT(rs.id) > 0 OR b.progress_percent > 0 OR b.last_read_at IS NOT NULL OR b.reading_status != 'unread'
             ORDER BY COALESCE(MAX(rs.ended_at), b.last_read_at, '') DESC, LOWER(b.title) ASC",
        )
        .map_err(|e| format!("failed to query per-book reading stats: {e}"))?;

    let per_book = per_book_stmt
        .query_map([], |r| {
            Ok(BookReadingStatDto {
                book_id: r.get(0)?,
                title: r.get(1)?,
                author: r.get(2)?,
                format: r.get(3)?,
                category_name: r.get(4)?,
                reading_status: r.get(5)?,
                progress_percent: r.get(6)?,
                page_count: r.get(7)?,
                total_pages_read: r.get(8)?,
                last_read_at: r.get(9)?,
            })
        })
        .map_err(|e| format!("failed to map per-book reading stats: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("failed to collect per-book stats: {e}"))?;

    Ok(ReadingStatsDto {
        total_books,
        total_pages,
        books_completed,
        books_in_progress,
        books_unread,
        completion_rate,
        total_library_size_bytes,
        categories,
        series,
        formats,
        per_book,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportBookSummary {
    id: i64,
    title: String,
    author: Option<String>,
    series_name: Option<String>,
    format: String,
    relative_path: String,
    reading_status: String,
    progress_percent: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportJsonEnvelope {
    exported_at: String,
    book: ExportBookSummary,
    bookmarks: Vec<BookmarkDto>,
    highlights: Vec<HighlightDto>,
}

pub fn export_annotations_impl(
    paths: &PortablePaths,
    conn: &Connection,
    book_id: i64,
    format: &str,
) -> Result<ExportAnnotationsResult, String> {
    let normalized_format = match format.trim().to_ascii_lowercase().as_str() {
        "markdown" | "md" => "markdown",
        "json" => "json",
        other => {
            return Err(format!(
                "unsupported export format '{other}'; expected 'markdown' or 'json'"
            ));
        }
    };

    let book: ExportBookSummary = conn
        .query_row(
            "SELECT
                b.id,
                b.title,
                b.author,
                s.name,
                b.format,
                b.relative_path,
                b.reading_status,
                b.progress_percent
             FROM books b
             LEFT JOIN series s ON s.id = b.series_id
             WHERE b.id = ?1",
            params![book_id],
            |r| {
                Ok(ExportBookSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    author: r.get(2)?,
                    series_name: r.get(3)?,
                    format: r.get(4)?,
                    relative_path: r.get(5)?,
                    reading_status: r.get(6)?,
                    progress_percent: r.get(7)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("failed to load book {book_id} for export: {e}"))?
        .ok_or_else(|| format!("book not found: {book_id}"))?;

    let bookmarks = list_bookmarks_impl(conn, book_id)?;
    let highlights = list_highlights_impl(conn, book_id)?;

    let now = Utc::now();
    let exported_at = now.to_rfc3339();
    let stamp = now.format("%Y%m%d-%H%M%S").to_string();

    let content = if normalized_format == "markdown" {
        render_annotations_markdown(&book, &bookmarks, &highlights, &exported_at)
    } else {
        let envelope = ExportJsonEnvelope {
            exported_at: exported_at.clone(),
            book: ExportBookSummary {
                id: book.id,
                title: book.title.clone(),
                author: book.author.clone(),
                series_name: book.series_name.clone(),
                format: book.format.clone(),
                relative_path: book.relative_path.clone(),
                reading_status: book.reading_status.clone(),
                progress_percent: book.progress_percent,
            },
            bookmarks: bookmarks.clone(),
            highlights: highlights.clone(),
        };
        serde_json::to_string_pretty(&envelope)
            .map_err(|e| format!("failed to serialize annotations JSON: {e}"))?
    };

    let exports_dir = paths.data_dir.join("exports");
    if !exports_dir.starts_with(&paths.root) {
        return Err("exports directory escapes portable root".to_string());
    }
    fs::create_dir_all(&exports_dir)
        .map_err(|e| format!("failed to create exports directory: {e}"))?;

    let slug = sanitize_filename_slug(&book.title);
    let ext = if normalized_format == "markdown" {
        "md"
    } else {
        "json"
    };
    let file_name = format!("{slug}-annotations-{stamp}.{ext}");
    let export_path = exports_dir.join(file_name);

    if !export_path.starts_with(&exports_dir) {
        return Err("export file path escapes portable exports directory".to_string());
    }

    fs::write(&export_path, &content)
        .map_err(|e| format!("failed to write export file {}: {e}", export_path.display()))?;

    Ok(ExportAnnotationsResult {
        file_path: export_path.to_string_lossy().into_owned(),
        format: normalized_format.to_string(),
        content,
        bookmark_count: bookmarks.len(),
        highlight_count: highlights.len(),
    })
}

fn render_annotations_markdown(
    book: &ExportBookSummary,
    bookmarks: &[BookmarkDto],
    highlights: &[HighlightDto],
    exported_at: &str,
) -> String {
    let mut md = String::new();
    md.push_str(&format!("# {}\n\n", book.title));
    if let Some(ref author) = book.author {
        md.push_str(&format!("- **Author:** {author}\n"));
    }
    if let Some(ref series) = book.series_name {
        md.push_str(&format!("- **Series:** {series}\n"));
    }
    md.push_str(&format!("- **Format:** {}\n", book.format.to_uppercase()));
    md.push_str(&format!(
        "- **Progress:** {:.1}% ({})\n",
        book.progress_percent, book.reading_status
    ));
    md.push_str(&format!("- **Library Path:** `./library/{}`\n", book.relative_path));
    md.push_str(&format!("- **Exported:** {exported_at}\n\n"));

    md.push_str("## Bookmarks\n\n");
    if bookmarks.is_empty() {
        md.push_str("_No bookmarks recorded._\n\n");
    } else {
        for bm in bookmarks {
            md.push_str(&format!("- **{}** (`{}`)", bm.label, bm.anchor));
            if let Some(ref excerpt) = bm.excerpt {
                md.push_str(&format!(" — {}", excerpt.replace('\n', " ")));
            }
            md.push_str(&format!(" _{}_\n", bm.created_at));
        }
        md.push('\n');
    }

    md.push_str("## Highlights & Notes\n\n");
    if highlights.is_empty() {
        md.push_str("_No highlights recorded._\n");
    } else {
        for hl in highlights {
            md.push_str(&format!(
                "### [{}] `{}`\n\n",
                hl.color.to_uppercase(),
                hl.anchor
            ));
            for line in hl.quote.lines() {
                md.push_str(&format!("> {line}\n"));
            }
            md.push('\n');
            if let Some(ref note) = hl.note {
                md.push_str(&format!("**Note:** {note}\n\n"));
            }
            md.push_str(&format!("_Saved: {}_\n\n", hl.updated_at));
        }
    }

    md
}

fn sanitize_filename_slug(input: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "book".to_string()
    } else {
        slug
    }
}

// =========================================================================
// Tauri IPC Commands
// =========================================================================

#[tauri::command]
pub fn save_reading_progress(
    state: State<'_, AppState>,
    book_id: i64,
    reading_status: String,
    progress_percent: f64,
    progress_anchor: Option<String>,
) -> Result<ReadingProgressDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    save_reading_progress_impl(
        &guard,
        book_id,
        &reading_status,
        progress_percent,
        progress_anchor,
    )
}

#[tauri::command]
pub fn batch_update_reading_progress(
    state: State<'_, AppState>,
    entries: Vec<BatchReadingProgressEntry>,
) -> Result<usize, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    batch_update_reading_progress_impl(&guard, &entries)
}

#[tauri::command]
pub fn list_bookmarks(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<Vec<BookmarkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_bookmarks_impl(&guard, book_id)
}

#[tauri::command]
pub fn create_bookmark(
    state: State<'_, AppState>,
    book_id: i64,
    label: String,
    anchor: String,
    excerpt: Option<String>,
) -> Result<BookmarkDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    create_bookmark_impl(&guard, book_id, &label, &anchor, excerpt)
}

#[tauri::command]
pub fn delete_bookmark(
    state: State<'_, AppState>,
    bookmark_id: i64,
) -> Result<bool, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    delete_bookmark_impl(&guard, bookmark_id)
}

#[tauri::command]
pub fn list_highlights(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<Vec<HighlightDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_highlights_impl(&guard, book_id)
}

#[tauri::command]
pub fn create_highlight(
    state: State<'_, AppState>,
    book_id: i64,
    color: String,
    quote: String,
    note: Option<String>,
    anchor: String,
) -> Result<HighlightDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    create_highlight_impl(&guard, book_id, &color, &quote, note, &anchor)
}

#[tauri::command]
pub fn update_highlight(
    state: State<'_, AppState>,
    highlight_id: i64,
    color: String,
    note: Option<String>,
) -> Result<HighlightDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_highlight_impl(&guard, highlight_id, &color, note)
}

#[tauri::command]
pub fn delete_highlight(
    state: State<'_, AppState>,
    highlight_id: i64,
) -> Result<bool, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    delete_highlight_impl(&guard, highlight_id)
}

#[tauri::command]
pub fn record_reading_session(
    state: State<'_, AppState>,
    book_id: i64,
    started_at: String,
    ended_at: String,
    duration_seconds: i64,
    pages_read: i64,
) -> Result<ReadingSessionDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    record_reading_session_impl(
        &guard,
        book_id,
        &started_at,
        &ended_at,
        duration_seconds,
        pages_read,
    )
}

#[tauri::command]
pub fn get_reading_stats(state: State<'_, AppState>) -> Result<ReadingStatsDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_reading_stats_impl(&guard)
}

#[tauri::command]
pub fn export_annotations(
    state: State<'_, AppState>,
    book_id: i64,
    format: String,
) -> Result<ExportAnnotationsResult, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let result = export_annotations_impl(&state.paths, &guard, book_id, &format)?;
    logging::info(&format!(
        "Exported {} annotations for book {} to {}",
        result.bookmark_count + result.highlight_count,
        book_id,
        result.file_path
    ));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{list_books, open_and_migrate, upsert_scanned_book, BookListQuery, ScannedBookInput};
    use std::path::PathBuf;

    fn setup_test_env() -> (tempfile::TempDir, PortablePaths, Connection, i64) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("ensure_directories");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Notes on Botanical Architecture".to_string(),
                author: Some("E. Lindholm".to_string()),
                series_name: Some("Study Monographs".to_string()),
                category_folder: "Documents".to_string(),
                format: "pdf".to_string(),
                relative_path: "Documents/Botanical Architecture.pdf".to_string(),
                is_folder: false,
                file_size: 20480,
                content_hash: "ann-test-hash-01".to_string(),
            },
        )
        .expect("insert book");

        (tmp, paths, conn, book_id)
    }

    #[test]
    fn crud_bookmarks_and_reading_progress() {
        let (_tmp, _paths, conn, book_id) = setup_test_env();

        let progress = save_reading_progress_impl(
            &conn,
            book_id,
            "reading",
            42.5,
            Some("pdf:page:17".to_string()),
        )
        .expect("save progress");
        assert_eq!(progress.reading_status, "reading");
        assert!((progress.progress_percent - 42.5).abs() < 0.001);
        assert_eq!(progress.progress_anchor.as_deref(), Some("pdf:page:17"));

        let bm = create_bookmark_impl(
            &conn,
            book_id,
            "Greenhouse Diagrams",
            "pdf:page:17",
            Some("Iron and glass vault section".to_string()),
        )
        .expect("create bookmark");
        assert_eq!(bm.label, "Greenhouse Diagrams");

        let listed = list_bookmarks_impl(&conn, book_id).expect("list bookmarks");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, bm.id);

        assert!(delete_bookmark_impl(&conn, bm.id).expect("delete bookmark"));
        assert!(list_bookmarks_impl(&conn, book_id)
            .expect("list empty")
            .is_empty());
    }

    #[test]
    fn highlights_crud_updates_fts5_search_index() {
        let (_tmp, _paths, conn, book_id) = setup_test_env();

        let hl = create_highlight_impl(
            &conn,
            book_id,
            "ochre",
            "Light enters diagonally through clerestory panes.",
            Some("Remember to check heliotropic glazing details.".to_string()),
            "pdf:page:9",
        )
        .expect("create highlight");
        assert_eq!(hl.color, "ochre");

        // FTS5 search must find both quote and note tokens.
        let hits_quote = list_books(
            &conn,
            &BookListQuery {
                search: Some("clerestory".to_string()),
                ..Default::default()
            },
        )
        .expect("fts quote search");
        assert_eq!(hits_quote.len(), 1);
        assert_eq!(hits_quote[0].id, book_id);

        let hits_note = list_books(
            &conn,
            &BookListQuery {
                search: Some("heliotropic".to_string()),
                ..Default::default()
            },
        )
        .expect("fts note search");
        assert_eq!(hits_note.len(), 1);

        // Update highlight note & color; FTS5 should index new word and drop old word.
        let updated = update_highlight_impl(
            &conn,
            hl.id,
            "terracotta",
            Some("Cross-reference Victorian conservatories.".to_string()),
        )
        .expect("update highlight");
        assert_eq!(updated.color, "terracotta");

        let hits_old = list_books(
            &conn,
            &BookListQuery {
                search: Some("heliotropic".to_string()),
                ..Default::default()
            },
        )
        .expect("fts old note");
        assert!(hits_old.is_empty());

        let hits_new = list_books(
            &conn,
            &BookListQuery {
                search: Some("conservatories".to_string()),
                ..Default::default()
            },
        )
        .expect("fts new note");
        assert_eq!(hits_new.len(), 1);

        // Delete highlight; FTS5 should drop the quote too.
        assert!(delete_highlight_impl(&conn, hl.id).expect("delete highlight"));
        let hits_deleted = list_books(
            &conn,
            &BookListQuery {
                search: Some("clerestory".to_string()),
                ..Default::default()
            },
        )
        .expect("fts deleted");
        assert!(hits_deleted.is_empty());
    }

    #[test]
    fn reading_stats_compute_pages_and_book_counts() {
        let (_tmp, _paths, conn, book_id) = setup_test_env();

        save_reading_progress_impl(&conn, book_id, "reading", 25.0, Some("pdf:page:10".to_string()))
            .expect("progress");

        let s1 = record_reading_session_impl(
            &conn,
            book_id,
            "2026-05-01T10:00:00Z",
            "2026-05-01T10:15:00Z",
            900,
            6,
        )
        .expect("session 1");
        assert_eq!(s1.duration_seconds, 0);

        record_reading_session_impl(
            &conn,
            book_id,
            "2026-05-02T14:00:00Z",
            "2026-05-02T14:05:00Z",
            300,
            4,
        )
        .expect("session 2");

        let stats = get_reading_stats_impl(&conn).expect("stats");
        assert_eq!(stats.total_books, 1);
        assert_eq!(stats.total_pages, 10);
        assert_eq!(stats.books_in_progress, 1);
        assert_eq!(stats.books_completed, 0);
        assert_eq!(stats.books_unread, 0);
        assert!((stats.completion_rate - 0.0).abs() < 0.001);
        assert_eq!(stats.categories.len(), 1);
        assert_eq!(stats.categories[0].pages_turned, 10);
        assert_eq!(stats.formats.len(), 1);
        assert_eq!(stats.per_book.len(), 1);
        assert_eq!(stats.per_book[0].total_pages_read, 10);
    }

    #[test]
    fn exports_markdown_and_json_inside_portable_exports_dir() {
        let (_tmp, paths, conn, book_id) = setup_test_env();

        create_bookmark_impl(
            &conn,
            book_id,
            "Opening Plate",
            "pdf:page:1",
            Some("Frontispiece elevation".to_string()),
        )
        .expect("bookmark");
        create_highlight_impl(
            &conn,
            book_id,
            "slate",
            "Structure and daylight belong to a single grammar.",
            Some("Core thesis".to_string()),
            "pdf:page:4",
        )
        .expect("highlight");

        let md = export_annotations_impl(&paths, &conn, book_id, "markdown").expect("md export");
        assert_eq!(md.format, "markdown");
        assert_eq!(md.bookmark_count, 1);
        assert_eq!(md.highlight_count, 1);
        assert!(md.content.contains("# Notes on Botanical Architecture"));
        assert!(md.content.contains("Opening Plate"));
        assert!(md.content.contains("Structure and daylight belong to a single grammar."));
        assert!(md.content.contains("Core thesis"));

        let md_path = PathBuf::from(&md.file_path);
        assert!(md_path.is_file());
        assert!(md_path.starts_with(paths.data_dir.join("exports")));

        let js = export_annotations_impl(&paths, &conn, book_id, "json").expect("json export");
        assert_eq!(js.format, "json");
        let parsed: serde_json::Value = serde_json::from_str(&js.content).expect("valid json");
        assert_eq!(parsed["book"]["title"], "Notes on Botanical Architecture");
        assert_eq!(parsed["bookmarks"].as_array().map(|a| a.len()), Some(1));
        assert_eq!(parsed["highlights"].as_array().map(|a| a.len()), Some(1));

        let js_path = PathBuf::from(&js.file_path);
        assert!(js_path.is_file());
        assert!(js_path.starts_with(paths.data_dir.join("exports")));
    }

    #[test]
    fn batch_update_reading_progress_sets_completed_reading_and_unread_cleanly() {
        let (_tmp, _paths, conn, book1) = setup_test_env();
        let (book2, _) = crate::db::upsert_scanned_book(
            &conn,
            &crate::db::ScannedBookInput {
                title: "Volume Two".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "epub".to_string(),
                relative_path: "Books/Volume Two.epub".to_string(),
                is_folder: false,
                file_size: 2048,
                content_hash: "hash-batch-2".to_string(),
            },
        )
        .expect("insert book2");
        let (book3, _) = crate::db::upsert_scanned_book(
            &conn,
            &crate::db::ScannedBookInput {
                title: "Volume Three".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "epub".to_string(),
                relative_path: "Books/Volume Three.epub".to_string(),
                is_folder: false,
                file_size: 2048,
                content_hash: "hash-batch-3".to_string(),
            },
        )
        .expect("insert book3");

        let count = batch_update_reading_progress_impl(
            &conn,
            &[
                BatchReadingProgressEntry {
                    book_id: book1,
                    reading_status: "completed".to_string(),
                    progress_percent: 100.0,
                },
                BatchReadingProgressEntry {
                    book_id: book2,
                    reading_status: "reading".to_string(),
                    progress_percent: 42.5,
                },
                BatchReadingProgressEntry {
                    book_id: book3,
                    reading_status: "unread".to_string(),
                    progress_percent: 0.0,
                },
            ],
        )
        .expect("batch update");
        assert_eq!(count, 3);

        let fetch = |id: i64| -> (String, f64, Option<String>, Option<String>) {
            conn.query_row(
                "SELECT reading_status, progress_percent, progress_anchor, last_read_at FROM books WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("query book")
        };

        let (s1, p1, a1, lr1) = fetch(book1);
        assert_eq!(s1, "completed");
        assert!((p1 - 100.0).abs() < 0.001);
        assert!(a1.is_none());
        assert!(lr1.is_none());

        let (s2, p2, a2, lr2) = fetch(book2);
        assert_eq!(s2, "reading");
        assert!((p2 - 42.5).abs() < 0.001);
        assert!(a2.is_none());
        assert!(lr2.is_some());

        let (s3, p3, a3, lr3) = fetch(book3);
        assert_eq!(s3, "unread");
        assert!((p3 - 0.0).abs() < 0.001);
        assert!(a3.is_none());
        assert!(lr3.is_none());
    }
}
