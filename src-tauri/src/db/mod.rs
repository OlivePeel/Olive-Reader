pub mod migrations;

use crate::portable::{infer_category_kind, resolve_under_root, slugify_category, PortablePaths};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategorySummary {
    pub id: i64,
    pub name: String,
    pub slug: String,
    pub folder_name: String,
    pub kind: String,
    pub sort_order: i64,
    pub is_default: bool,
    pub book_count: i64,
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookListItem {
    pub id: i64,
    pub title: String,
    pub author: Option<String>,
    pub series_name: Option<String>,
    pub volume_number: Option<f64>,
    pub category_id: i64,
    pub category_name: String,
    pub category_slug: String,
    pub category_kind: String,
    pub format: String,
    pub relative_path: String,
    pub is_folder: bool,
    pub file_size: i64,
    pub content_hash: String,
    pub has_cover: bool,
    pub reading_status: String,
    pub progress_percent: f64,
    pub last_read_at: Option<String>,
    pub added_at: String,
    pub missing: bool,
    pub source_id: Option<i64>,
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySourceDto {
    pub id: i64,
    pub label: String,
    pub root_path: String,
    pub mode: String,
    pub category_id: Option<i64>,
    pub category_name: Option<String>,
    pub category_slug: Option<String>,
    pub category_folder: Option<String>,
    pub enabled: bool,
    pub book_count: i64,
    pub created_at: String,
    #[serde(default)]
    pub added_book_ids: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BookListQuery {
    pub category_slug: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    pub sort: Option<String>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ScannedBookInput {
    pub title: String,
    pub author: Option<String>,
    pub series_name: Option<String>,
    pub category_folder: String,
    pub format: String,
    pub relative_path: String,
    pub is_folder: bool,
    pub file_size: i64,
    pub content_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpsertOutcome {
    Added,
    Updated,
}

pub fn open_and_migrate(db_path: &Path) -> Result<Connection> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let conn = Connection::open(db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;
    migrations::run_migrations(&conn)?;
    Ok(conn)
}

pub fn ensure_category(conn: &Connection, folder_name: &str) -> Result<i64> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM categories WHERE LOWER(folder_name) = LOWER(?1)",
            params![folder_name],
            |row| row.get(0),
        )
        .optional()?
    {
        return Ok(id);
    }

    let base_slug = slugify_category(folder_name);
    let mut candidate_slug = base_slug.clone();
    let mut suffix = 2;
    while conn
        .query_row(
            "SELECT 1 FROM categories WHERE slug = ?1",
            params![candidate_slug],
            |_| Ok(()),
        )
        .optional()?
        .is_some()
    {
        candidate_slug = format!("{base_slug}-{suffix}");
        suffix += 1;
    }

    let kind = infer_category_kind(folder_name);
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO categories (name, slug, folder_name, kind, sort_order, is_default, created_at)
         VALUES (?1, ?2, ?3, ?4, 100, 0, ?5)",
        params![folder_name, candidate_slug, folder_name, kind, now],
    )?;

    Ok(conn.last_insert_rowid())
}

pub fn ensure_series(conn: &Connection, name: &str, category_id: i64) -> Result<i64> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM series WHERE name = ?1 AND category_id = ?2",
            params![name, category_id],
            |row| row.get(0),
        )
        .optional()?
    {
        return Ok(id);
    }

    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO series (name, category_id, created_at) VALUES (?1, ?2, ?3)",
        params![name, category_id, now],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn list_categories_with_counts(conn: &Connection) -> Result<Vec<CategorySummary>> {
    let mut stmt = conn.prepare(
        "SELECT
            c.id,
            c.name,
            c.slug,
            c.folder_name,
            c.kind,
            c.sort_order,
            c.is_default,
            COUNT(CASE WHEN b.missing = 0 THEN b.id END) AS book_count,
            c.icon
         FROM categories c
         LEFT JOIN books b ON b.category_id = c.id
         GROUP BY c.id
         ORDER BY c.sort_order ASC, LOWER(c.name) ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(CategorySummary {
            id: row.get(0)?,
            name: row.get(1)?,
            slug: row.get(2)?,
            folder_name: row.get(3)?,
            kind: row.get(4)?,
            sort_order: row.get(5)?,
            is_default: row.get::<_, i64>(6)? != 0,
            book_count: row.get(7)?,
            icon: row.get(8)?,
        })
    })?;

    rows.collect()
}

pub fn upsert_scanned_book(conn: &Connection, input: &ScannedBookInput) -> Result<(i64, UpsertOutcome)> {
    upsert_scanned_book_with_source(conn, input, None, 0)
}

pub fn upsert_scanned_book_with_source(
    conn: &Connection,
    input: &ScannedBookInput,
    source_id: Option<i64>,
    file_mtime_ms: i64,
) -> Result<(i64, UpsertOutcome)> {
    let category_id = ensure_category(conn, &input.category_folder)?;
    let series_id = match input.series_name.as_deref() {
        Some(name) if !name.trim().is_empty() => Some(ensure_series(conn, name.trim(), category_id)?),
        _ => None,
    };

    let now = Utc::now().to_rfc3339();

    // First match exact relative path; if not found, match missing item by content hash
    // so moved/renamed files keep their reading progress and annotations.
    let existing_by_path: Option<i64> = conn
        .query_row(
            "SELECT id FROM books WHERE relative_path = ?1",
            params![input.relative_path],
            |row| row.get(0),
        )
        .optional()?;

    let existing_id = match existing_by_path {
        Some(id) => Some(id),
        None => conn
            .query_row(
                "SELECT id FROM books WHERE content_hash = ?1 AND missing = 1 ORDER BY id ASC LIMIT 1",
                params![input.content_hash],
                |row| row.get(0),
            )
            .optional()?,
    };

    let (book_id, outcome) = if let Some(id) = existing_id {
        conn.execute(
            "UPDATE books
             SET relative_path = ?1,
                 category_id = ?2,
                 series_id = COALESCE(?3, series_id),
                 format = ?4,
                 is_folder = ?5,
                 file_size = ?6,
                 content_hash = ?7,
                 source_id = ?8,
                 file_mtime_ms = ?9,
                 updated_at = ?10,
                 missing = 0
             WHERE id = ?11",
            params![
                input.relative_path,
                category_id,
                series_id,
                input.format,
                if input.is_folder { 1 } else { 0 },
                input.file_size,
                input.content_hash,
                source_id,
                file_mtime_ms,
                now,
                id
            ],
        )?;
        (id, UpsertOutcome::Updated)
    } else {
        conn.execute(
            "INSERT INTO books (
                title, author, series_id, category_id, format,
                relative_path, is_folder, file_size, content_hash,
                source_id, file_mtime_ms,
                reading_status, progress_percent, added_at, updated_at, missing
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'unread', 0, ?12, ?12, 0)",
            params![
                input.title,
                input.author,
                series_id,
                category_id,
                input.format,
                input.relative_path,
                if input.is_folder { 1 } else { 0 },
                input.file_size,
                input.content_hash,
                source_id,
                file_mtime_ms,
                now
            ],
        )?;
        (conn.last_insert_rowid(), UpsertOutcome::Added)
    };

    sync_book_fts(conn, book_id)?;
    Ok((book_id, outcome))
}

/// Look up an indexed book's fast-scan fingerprint: `(id, file_size, file_mtime_ms, missing, cover_cache_path, series_id)`.
pub fn get_book_scan_fingerprint(
    conn: &Connection,
    relative_path: &str,
) -> Result<Option<(i64, i64, i64, i64, Option<String>, Option<i64>)>> {
    conn.query_row(
        "SELECT id, file_size, file_mtime_ms, missing, cover_cache_path, series_id FROM books WHERE relative_path = ?1",
        params![relative_path],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )
    .optional()
}

/// Mark books missing only within the specified `source_id` scope (`None` for `./library/`).
/// Diffs in Rust and updates in chunks of 500 so huge collections never exceed SQLite's variable limit.
pub fn mark_missing_for_source_except(
    conn: &Connection,
    source_id: Option<i64>,
    seen_paths: &[String],
) -> Result<usize> {
    let active_rows: Vec<(i64, String)> = match source_id {
        Some(sid) => {
            let mut stmt = conn.prepare(
                "SELECT id, relative_path FROM books WHERE missing = 0 AND source_id = ?1",
            )?;
            let rows = stmt
                .query_map(params![sid], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>>>()?;
            rows
        }
        None => {
            let mut stmt = conn.prepare(
                "SELECT id, relative_path FROM books WHERE missing = 0 AND source_id IS NULL",
            )?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>>>()?;
            rows
        }
    };

    if active_rows.is_empty() {
        return Ok(0);
    }

    let seen_set: std::collections::HashSet<&str> =
        seen_paths.iter().map(String::as_str).collect();
    let missing_ids: Vec<i64> = active_rows
        .into_iter()
        .filter_map(|(id, rel)| (!seen_set.contains(rel.as_str())).then_some(id))
        .collect();

    if missing_ids.is_empty() {
        return Ok(0);
    }

    let mut updated = 0usize;
    for chunk in missing_ids.chunks(500) {
        let placeholders = (0..chunk.len())
            .map(|i| format!("?{}", i + 1))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("UPDATE books SET missing = 1 WHERE id IN ({placeholders})");
        let bind_values: Vec<rusqlite::types::Value> = chunk
            .iter()
            .copied()
            .map(rusqlite::types::Value::Integer)
            .collect();
        let refs: Vec<&dyn rusqlite::ToSql> = bind_values
            .iter()
            .map(|v| v as &dyn rusqlite::ToSql)
            .collect();
        updated += conn.execute(&sql, refs.as_slice())?;
    }

    Ok(updated)
}

/// Resolve a book's absolute path on disk from either the portable `./library/`
/// folder (`source_id == None`) or a linked external `library_sources` folder.
pub fn resolve_book_disk_path(
    paths: &PortablePaths,
    conn: &Connection,
    source_id: Option<i64>,
    relative_path: &str,
) -> std::result::Result<PathBuf, String> {
    let Some(sid) = source_id else {
        return paths
            .resolve_library_path(relative_path)
            .map_err(|e| e.to_string());
    };

    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT root_path, mode FROM library_sources WHERE id = ?1",
            params![sid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("failed to look up linked source {sid}: {e}"))?;

    let (root_path, mode) = row
        .ok_or_else(|| format!("linked library source {sid} is no longer configured"))?;

    if mode == "file" {
        return Ok(PathBuf::from(root_path));
    }

    let prefix = format!("linked/{sid}/");
    let inner_rel = relative_path
        .strip_prefix(&prefix)
        .unwrap_or(relative_path);

    if inner_rel.is_empty() || inner_rel == "." {
        return Ok(PathBuf::from(root_path));
    }

    resolve_under_root(Path::new(&root_path), inner_rel).map_err(|e| e.to_string())
}

pub fn list_library_sources(conn: &Connection) -> Result<Vec<LibrarySourceDto>> {
    let mut stmt = conn.prepare(
        "SELECT
            ls.id,
            ls.label,
            ls.root_path,
            ls.mode,
            ls.category_id,
            c.name,
            c.slug,
            c.folder_name,
            ls.enabled,
            COUNT(CASE WHEN b.missing = 0 THEN b.id END) AS book_count,
            ls.created_at
         FROM library_sources ls
         LEFT JOIN categories c ON c.id = ls.category_id
         LEFT JOIN books b ON b.source_id = ls.id
         GROUP BY ls.id
         ORDER BY ls.created_at ASC, ls.id ASC",
    )?;

    let rows = stmt.query_map([], |row| {
        Ok(LibrarySourceDto {
            id: row.get(0)?,
            label: row.get(1)?,
            root_path: row.get(2)?,
            mode: row.get(3)?,
            category_id: row.get(4)?,
            category_name: row.get(5)?,
            category_slug: row.get(6)?,
            category_folder: row.get(7)?,
            enabled: row.get::<_, i64>(8)? != 0,
            book_count: row.get(9)?,
            created_at: row.get(10)?,
            added_book_ids: Vec::new(),
        })
    })?;

    rows.collect()
}

pub fn get_library_source(conn: &Connection, source_id: i64) -> Result<Option<LibrarySourceDto>> {
    let all = list_library_sources(conn)?;
    Ok(all.into_iter().find(|s| s.id == source_id))
}

pub fn add_library_source(
    conn: &Connection,
    label: &str,
    root_path: &str,
    mode: &str,
    category_slug: Option<&str>,
) -> std::result::Result<LibrarySourceDto, String> {
    let trimmed_mode = match mode {
        "root" | "category" | "file" => mode,
        other => {
            return Err(format!(
                "invalid source mode '{other}' (expected 'root', 'category', or 'file')"
            ))
        }
    };

    let category_id: Option<i64> = if trimmed_mode == "category" || trimmed_mode == "file" {
        let slug = category_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "a category must be selected when linking in category or file mode".to_string()
            })?;
        let found: Option<i64> = conn
            .query_row(
                "SELECT id FROM categories WHERE slug = ?1 OR folder_name = ?1 LIMIT 1",
                params![slug],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Some(found.ok_or_else(|| format!("category '{slug}' not found"))?)
    } else {
        None
    };

    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO library_sources (label, root_path, mode, category_id, enabled, created_at)
         VALUES (?1, ?2, ?3, ?4, 1, ?5)",
        params![label, root_path, trimmed_mode, category_id, now],
    )
    .map_err(|e| {
        if e.to_string().contains("UNIQUE") {
            if trimmed_mode == "file" {
                "This file is already linked.".to_string()
            } else {
                "This folder is already linked.".to_string()
            }
        } else {
            format!("failed to save linked source: {e}")
        }
    })?;

    let id = conn.last_insert_rowid();
    get_library_source(conn, id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "linked folder could not be read back".to_string())
}

pub fn toggle_library_source(
    conn: &Connection,
    source_id: i64,
    enabled: bool,
) -> std::result::Result<LibrarySourceDto, String> {
    let changed = conn
        .execute(
            "UPDATE library_sources SET enabled = ?1 WHERE id = ?2",
            params![if enabled { 1 } else { 0 }, source_id],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("linked folder {source_id} not found"));
    }
    get_library_source(conn, source_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "linked folder not found".to_string())
}

pub fn remove_library_source(conn: &Connection, source_id: i64) -> Result<usize> {
    // Clean up FTS5 rows for all books under this source before CASCADE deletes them.
    conn.execute(
        "DELETE FROM books_fts WHERE book_id IN (SELECT id FROM books WHERE source_id = ?1)",
        params![source_id],
    )?;
    conn.execute("DELETE FROM library_sources WHERE id = ?1", params![source_id])
}

pub fn sync_book_fts(conn: &Connection, book_id: i64) -> Result<()> {
    conn.execute("DELETE FROM books_fts WHERE book_id = ?1", params![book_id])?;

    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT
                b.title,
                COALESCE(b.author, ''),
                COALESCE(s.name, ''),
                COALESCE(b.description, '')
             FROM books b
             LEFT JOIN series s ON s.id = b.series_id
             WHERE b.id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;

    let Some((title, author, series_name, description)) = row else {
        return Ok(());
    };

    let tags_text: String = conn.query_row(
        "SELECT COALESCE(GROUP_CONCAT(t.name, ' '), '')
         FROM book_tags bt
         JOIN tags t ON t.id = bt.tag_id
         WHERE bt.book_id = ?1",
        params![book_id],
        |r| r.get(0),
    )?;

    conn.execute(
        "INSERT INTO books_fts (book_id, title, author, series_name, description, tags_text, notes_text)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![book_id, title, author, series_name, description, tags_text, ""],
    )?;

    Ok(())
}

pub fn list_books(conn: &Connection, query: &BookListQuery) -> Result<Vec<BookListItem>> {
    let mut where_clauses = vec!["b.missing = 0".to_string()];
    let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(slug) = query.category_slug.as_deref() {
        let trimmed = slug.trim();
        if !trimmed.is_empty() && trimmed != "all" {
            if trimmed == "continue" {
                where_clauses.push("(b.reading_status != 'completed' AND (b.reading_status = 'reading' OR b.progress_percent > 0))".to_string());
            } else {
                bind_values.push(rusqlite::types::Value::Text(trimmed.to_string()));
                where_clauses.push(format!("c.slug = ?{}", bind_values.len()));
            }
        }
    }

    if let Some(status) = query.status.as_deref() {
        let trimmed = status.trim();
        if matches!(trimmed, "unread" | "reading" | "completed") {
            bind_values.push(rusqlite::types::Value::Text(trimmed.to_string()));
            where_clauses.push(format!("b.reading_status = ?{}", bind_values.len()));
        }
    }

    let fts_query = query
        .search
        .as_deref()
        .and_then(build_safe_fts_query);

    let join_fts = if let Some(match_expr) = fts_query {
        bind_values.push(rusqlite::types::Value::Text(match_expr));
        where_clauses.push(format!("books_fts MATCH ?{}", bind_values.len()));
        "INNER JOIN books_fts ON books_fts.book_id = b.id"
    } else {
        ""
    };

    let order_by = match query.sort.as_deref() {
        Some("title") => "LOWER(b.title) ASC, b.id DESC",
        Some("recent-read") => "COALESCE(b.last_read_at, '') DESC, b.added_at DESC",
        _ => "b.added_at DESC, LOWER(b.title) ASC",
    };

    let limit = query.limit.unwrap_or(500).clamp(1, 2000);
    bind_values.push(rusqlite::types::Value::Integer(limit));
    let limit_placeholder = bind_values.len();

    let sql = format!(
        "SELECT
            b.id,
            b.title,
            b.author,
            s.name,
            b.volume_number,
            c.id,
            c.name,
            c.slug,
            c.kind,
            b.format,
            b.relative_path,
            b.is_folder,
            b.file_size,
            b.content_hash,
            (b.cover_cache_path IS NOT NULL AND b.cover_cache_path != '') AS has_cover,
            b.reading_status,
            b.progress_percent,
            b.last_read_at,
            b.added_at,
            b.missing,
            b.source_id,
            ls.label
         FROM books b
         INNER JOIN categories c ON c.id = b.category_id
         LEFT JOIN series s ON s.id = b.series_id
         LEFT JOIN library_sources ls ON ls.id = b.source_id
         {join_fts}
         WHERE {}
         ORDER BY {order_by}
         LIMIT ?{limit_placeholder}",
        where_clauses.join(" AND ")
    );

    let mut stmt = conn.prepare(&sql)?;
    let params_refs: Vec<&dyn rusqlite::ToSql> = bind_values
        .iter()
        .map(|v| v as &dyn rusqlite::ToSql)
        .collect();

    let rows = stmt.query_map(params_refs.as_slice(), |row| {
        Ok(BookListItem {
            id: row.get(0)?,
            title: row.get(1)?,
            author: row.get(2)?,
            series_name: row.get(3)?,
            volume_number: row.get(4)?,
            category_id: row.get(5)?,
            category_name: row.get(6)?,
            category_slug: row.get(7)?,
            category_kind: row.get(8)?,
            format: row.get(9)?,
            relative_path: row.get(10)?,
            is_folder: row.get::<_, i64>(11)? != 0,
            file_size: row.get(12)?,
            content_hash: row.get(13)?,
            has_cover: row.get::<_, i64>(14)? != 0,
            reading_status: row.get(15)?,
            progress_percent: row.get(16)?,
            last_read_at: row.get(17)?,
            added_at: row.get(18)?,
            missing: row.get::<_, i64>(19)? != 0,
            source_id: row.get(20)?,
            source_label: row.get(21)?,
        })
    })?;

    rows.collect()
}

/// Convert arbitrary user text into a safe FTS5 prefix match expression.
/// Splits on punctuation so titles like `Re:Zero`, `Steins;Gate`, `Fate/stay`,
/// `Ranma 1/2`, and `JoJo's` match FTS5 unicode61 tokens accurately.
fn build_safe_fts_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    for piece in raw.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if !piece.is_empty() {
            let escaped = piece.replace('"', "\"\"");
            terms.push(format!("\"{escaped}\"*"));
        }
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_seeds_default_categories_and_supports_fts_search() {
        let conn = Connection::open_in_memory().expect("in memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
        migrations::run_migrations(&conn).expect("migrations");

        let categories = list_categories_with_counts(&conn).expect("categories");
        assert_eq!(categories.len(), 5);
        assert!(categories.iter().any(|c| c.slug == "books"));
        assert!(categories.iter().any(|c| c.slug == "light-novels"));
        assert!(categories.iter().any(|c| c.slug == "manga"));
        assert!(categories.iter().any(|c| c.slug == "comics"));
        assert!(categories.iter().any(|c| c.slug == "documents"));

        let (_, outcome) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Chronicles of the Quiet Library".to_string(),
                author: Some("A. Hawthorne".to_string()),
                series_name: Some("Olive Archive".to_string()),
                category_folder: "Light Novels".to_string(),
                format: "epub".to_string(),
                relative_path: "Light Novels/Olive Archive/Vol 01.epub".to_string(),
                is_folder: false,
                file_size: 4096,
                content_hash: "hash-001".to_string(),
            },
        )
        .expect("insert book");
        assert_eq!(outcome, UpsertOutcome::Added);

        let hits = list_books(
            &conn,
            &BookListQuery {
                search: Some("Quiet Haw".to_string()),
                ..Default::default()
            },
        )
        .expect("fts query");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Chronicles of the Quiet Library");
        assert_eq!(hits[0].series_name.as_deref(), Some("Olive Archive"));

        let miss = list_books(
            &conn,
            &BookListQuery {
                search: Some("Nonexistent".to_string()),
                ..Default::default()
            },
        )
        .expect("fts miss");
        assert!(miss.is_empty());

        // Safe escaping against FTS syntax characters.
        let weird = list_books(
            &conn,
            &BookListQuery {
                search: Some("\"Quiet\" (Library)".to_string()),
                ..Default::default()
            },
        )
        .expect("fts escaped");
        assert_eq!(weird.len(), 1);
    }

    #[test]
    fn re_scanning_moved_file_preserves_identity_by_hash() {
        let conn = Connection::open_in_memory().expect("in memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
        migrations::run_migrations(&conn).expect("migrations");

        let (id1, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Garden Tales".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "epub".to_string(),
                relative_path: "Books/Garden Tales.epub".to_string(),
                is_folder: false,
                file_size: 1024,
                content_hash: "same-hash".to_string(),
            },
        )
        .expect("insert");

        mark_missing_for_source_except(&conn, None, &[]).expect("mark missing");

        let (id2, outcome2) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Garden Tales".to_string(),
                author: None,
                series_name: Some("Garden Series".to_string()),
                category_folder: "Books".to_string(),
                format: "epub".to_string(),
                relative_path: "Books/Garden Series/Garden Tales.epub".to_string(),
                is_folder: false,
                file_size: 1024,
                content_hash: "same-hash".to_string(),
            },
        )
        .expect("upsert moved");

        assert_eq!(id1, id2);
        assert_eq!(outcome2, UpsertOutcome::Updated);
    }

    #[test]
    fn fts_query_splits_punctuation_titles() {
        assert_eq!(build_safe_fts_query("Re:Zero"), Some("\"Re\"* \"Zero\"*".to_string()));
        assert_eq!(
            build_safe_fts_query("Steins;Gate"),
            Some("\"Steins\"* \"Gate\"*".to_string())
        );
        assert_eq!(
            build_safe_fts_query("Fate/stay"),
            Some("\"Fate\"* \"stay\"*".to_string())
        );
        assert_eq!(build_safe_fts_query("JoJo's"), Some("\"JoJo\"* \"s\"*".to_string()));
    }

    #[test]
    fn ensure_category_is_case_insensitive() {
        let conn = Connection::open_in_memory().expect("in memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
        migrations::run_migrations(&conn).expect("migrations");

        let id1 = ensure_category(&conn, "Books").expect("Books");
        let id2 = ensure_category(&conn, "books").expect("books");
        assert_eq!(id1, id2);
    }

    #[test]
    fn migration_v3_to_v4_preserves_linked_books_and_allows_file_mode() {
        let conn = Connection::open_in_memory().expect("in memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");

        // Build a v3 database manually with an existing linked folder and book.
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
             INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');
             INSERT INTO schema_migrations (version, applied_at) VALUES (2, '2026-01-01T00:00:00Z');
             INSERT INTO schema_migrations (version, applied_at) VALUES (3, '2026-01-01T00:00:00Z');
             CREATE TABLE categories (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 name TEXT NOT NULL,
                 slug TEXT NOT NULL UNIQUE,
                 folder_name TEXT NOT NULL UNIQUE,
                 kind TEXT NOT NULL CHECK (kind IN ('book', 'manga', 'comic', 'document')),
                 sort_order INTEGER NOT NULL DEFAULT 100,
                 is_default INTEGER NOT NULL DEFAULT 0,
                 created_at TEXT NOT NULL,
                 icon TEXT
             );
             CREATE TABLE series (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 name TEXT NOT NULL,
                 category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
                 description TEXT,
                 cover_path TEXT,
                 created_at TEXT NOT NULL,
                 UNIQUE(name, category_id)
             );
             CREATE TABLE library_sources (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 label TEXT NOT NULL,
                 root_path TEXT NOT NULL UNIQUE,
                 mode TEXT NOT NULL CHECK (mode IN ('root', 'category')),
                 category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
                 enabled INTEGER NOT NULL DEFAULT 1,
                 created_at TEXT NOT NULL
             );
             CREATE TABLE books (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 title TEXT NOT NULL,
                 author TEXT,
                 series_id INTEGER REFERENCES series(id) ON DELETE SET NULL,
                 volume_number REAL,
                 category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
                 format TEXT NOT NULL,
                 relative_path TEXT NOT NULL UNIQUE,
                 is_folder INTEGER NOT NULL DEFAULT 0,
                 file_size INTEGER NOT NULL DEFAULT 0,
                 content_hash TEXT NOT NULL,
                 cover_cache_path TEXT,
                 description TEXT,
                 page_count INTEGER,
                 reading_status TEXT NOT NULL DEFAULT 'unread' CHECK (reading_status IN ('unread', 'reading', 'completed')),
                 progress_percent REAL NOT NULL DEFAULT 0,
                 progress_anchor TEXT,
                 last_read_at TEXT,
                 added_at TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 missing INTEGER NOT NULL DEFAULT 0,
                 source_id INTEGER REFERENCES library_sources(id) ON DELETE CASCADE,
                 file_mtime_ms INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO categories (id, name, slug, folder_name, kind, sort_order, is_default, created_at)
             VALUES (1, 'Books', 'books', 'Books', 'book', 10, 1, '2026-01-01T00:00:00Z');
             INSERT INTO library_sources (id, label, root_path, mode, category_id, enabled, created_at)
             VALUES (1, 'Old Folder', 'C:/Books', 'category', 1, 1, '2026-01-01T00:00:00Z');
             INSERT INTO books (title, category_id, format, relative_path, content_hash, added_at, updated_at, source_id)
             VALUES ('Surviving Book', 1, 'epub', 'linked/1/Surviving.epub', 'h1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1);",
        )
        .expect("seed v3");

        migrations::run_migrations(&conn).expect("migrate v3 -> v4");

        let surviving_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM books WHERE title = 'Surviving Book'", [], |r| r.get(0))
            .expect("count surviving");
        assert_eq!(surviving_count, 1, "DROP TABLE library_sources must not cascade-delete linked books");

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| r.get(0))
            .expect("schema version");
        assert_eq!(version, 9);

        let has_suwayomi_links_table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'series_suwayomi_links'",
                [],
                |r| r.get(0),
            )
            .expect("check series_suwayomi_links");
        assert_eq!(has_suwayomi_links_table, 1);

        let has_anilist_links_table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'series_anilist_links'",
                [],
                |r| r.get(0),
            )
            .expect("check series_anilist_links");
        assert_eq!(has_anilist_links_table, 1);

        let has_cover_book_col: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('series') WHERE name = 'cover_book_id'",
                [],
                |r| r.get(0),
            )
            .expect("check series.cover_book_id");
        assert_eq!(has_cover_book_col, 1);

        let has_cover_books_table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'series_cover_books'",
                [],
                |r| r.get(0),
            )
            .expect("check series_cover_books table");
        assert_eq!(has_cover_books_table, 1);

        // New `mode = 'file'` must now be accepted by CHECK constraint.
        let file_src = add_library_source(
            &conn,
            "Single Book.epub",
            "C:/Shelf/Single Book.epub",
            "file",
            Some("books"),
        )
        .expect("add file source");
        assert_eq!(file_src.mode, "file");
        assert_eq!(file_src.category_slug.as_deref(), Some("books"));
    }

    #[test]
    fn migration_repairs_series_cover_schema_when_higher_version_exists() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db_path = tmp.path().join("stale_v7.db");
        let conn = Connection::open(&db_path).expect("open db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk on");

        // Run normal migrations first, then simulate a DB created under the old prototype
        // that recorded version 7 in schema_migrations without series.cover_book_id or series_cover_books.
        migrations::run_migrations(&conn).expect("seed base schema");
        conn.execute_batch(
            "DROP TABLE IF EXISTS series_cover_books;
             ALTER TABLE series DROP COLUMN cover_book_id;
             INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (7, '2026-12-27T00:49:25Z');",
        )
        .expect("simulate stale v7");

        migrations::run_migrations(&conn).expect("repair migrations");

        let has_cover_book_col: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('series') WHERE name = 'cover_book_id'",
                [],
                |r| r.get(0),
            )
            .expect("check cover_book_id");
        assert_eq!(has_cover_book_col, 1);

        let has_cover_books_table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'series_cover_books'",
                [],
                |r| r.get(0),
            )
            .expect("check series_cover_books");
        assert_eq!(has_cover_books_table, 1);

        let series = crate::commands::library_manage::list_series_inner(&conn, None)
            .expect("list_series_inner succeeds");
        assert!(series.is_empty());
    }
}
