use crate::commands::AppState;
use crate::db::{ensure_series, sync_book_fts, BookListItem, CategorySummary};
use crate::library::fonts::{
    list_custom_fonts as scan_custom_fonts, read_custom_font_base64 as load_custom_font_base64,
    CustomFontData, CustomFontInfo,
};
use crate::library::importer::{
    create_custom_category_folder, deduplicate_destination, delete_book_record,
    import_files_to_library, DeleteBookResult, ImportedFileResult,
};
use crate::library::metadata::{
    enrich_book_metadata_and_cover, enrich_book_metadata_and_cover_with_mutex, natural_cmp,
    save_cover_thumbnail,
};
use crate::library::scanner::{scan_library as run_scan, scan_library_with_mutex, ScanSummary};
use crate::logging;
use crate::portable::PortablePaths;
use base64::Engine as _;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::collections::HashSet;
use std::sync::Arc;
use tauri::State;

const MAX_UPLOADED_COVER_BYTES: usize = 25 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCommandResult {
    pub imported: Vec<ImportedFileResult>,
    pub skipped: Vec<ImportedFileResult>,
    pub category_folder: String,
    pub series_name: Option<String>,
    pub scan: ScanSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookMetadataDetails {
    pub book: BookListItem,
    pub description: Option<String>,
    pub tags: Vec<String>,
    pub shelf_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesSummary {
    pub id: i64,
    pub name: String,
    pub category_id: i64,
    pub category_name: String,
    pub category_slug: String,
    pub category_kind: String,
    pub description: Option<String>,
    pub cover_book_id: Option<i64>,
    pub custom_cover_book_id: Option<i64>,
    pub custom_cover_book_ids: Vec<i64>,
    pub book_count: i64,
    pub completed_count: i64,
    pub average_progress: f64,
    pub last_read_at: Option<String>,
    pub last_added_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfSummary {
    pub id: i64,
    pub name: String,
    pub description: Option<String>,
    pub sort_order: i64,
    pub book_count: i64,
    pub book_ids: Vec<i64>,
}

#[tauri::command]
pub async fn import_library_files(
    state: State<'_, AppState>,
    file_paths: Vec<String>,
    category_folder: String,
    series_name: Option<String>,
) -> Result<ImportCommandResult, String> {
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let summary = {
            let guard = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            import_files_to_library(
                &paths,
                &guard,
                &file_paths,
                &category_folder,
                series_name.as_deref(),
            )
            .map_err(|e| e.to_string())?
        };

        let scan = scan_library_with_mutex(&paths, &db).map_err(|e| e.to_string())?;

        for item in &summary.imported {
            let row: Option<(i64, String, i64)> = {
                let guard = db
                    .lock()
                    .map_err(|_| "database lock poisoned".to_string())?;
                guard
                    .query_row(
                        "SELECT id, format, is_folder FROM books WHERE relative_path = ?1",
                        params![item.relative_path],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?
            };

            if let Some((book_id, format, is_folder_int)) = row {
                if let Ok(abs_path) = paths.resolve_library_path(&item.relative_path) {
                    if let Err(err) = enrich_book_metadata_and_cover_with_mutex(
                        &paths,
                        &db,
                        book_id,
                        &abs_path,
                        &format,
                        is_folder_int != 0,
                    ) {
                        logging::warn(&format!(
                            "Metadata/cover enrichment skipped for {}: {}",
                            item.relative_path, err
                        ));
                    }
                }
            }
        }

        logging::info(&format!(
            "Imported {} file(s) into {} ({} skipped)",
            summary.imported.len(),
            summary.category_folder,
            summary.skipped.len()
        ));

        Ok(ImportCommandResult {
            imported: summary.imported,
            skipped: summary.skipped,
            category_folder: summary.category_folder,
            series_name: summary.series_name,
            scan,
        })
    })
    .await
    .map_err(|e| format!("import task failed: {e}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCategoryResult {
    pub category_id: i64,
    pub moved_books_count: usize,
    pub fallback_category_name: String,
}

fn sanitize_category_icon(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().to_ascii_lowercase();
    match trimmed.as_str() {
        "book" | "book-marked" | "layers" | "file-text" | "library" | "scroll"
        | "sparkles" | "star" | "heart" | "bookmark" | "compass" | "folder" => {
            Some(trimmed)
        }
        _ => None,
    }
}

fn fetch_category_summary(conn: &Connection, category_id: i64) -> Result<CategorySummary, String> {
    conn.query_row(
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
         WHERE c.id = ?1
         GROUP BY c.id",
        params![category_id],
        |row| {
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
        },
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("library folder not found: {category_id}"))
}

#[tauri::command]
pub fn create_custom_category(
    state: State<'_, AppState>,
    name: String,
    icon: Option<String>,
) -> Result<CategorySummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let mut cat = create_custom_category_folder(&state.paths, &guard, &name)
        .map_err(|e| e.to_string())?;
    if let Some(clean_icon) = sanitize_category_icon(icon.as_deref()) {
        guard
            .execute(
                "UPDATE categories SET icon = ?1 WHERE id = ?2",
                params![clean_icon, cat.id],
            )
            .map_err(|e| e.to_string())?;
        cat.icon = Some(clean_icon);
    }
    logging::info(&format!("Created custom category folder: {}", cat.folder_name));
    Ok(cat)
}

#[tauri::command]
pub fn update_category(
    state: State<'_, AppState>,
    category_id: i64,
    name: String,
    icon: Option<String>,
) -> Result<CategorySummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_category_inner(&guard, category_id, &name, icon.as_deref())
}

pub fn update_category_inner(
    conn: &Connection,
    category_id: i64,
    name: &str,
    icon: Option<&str>,
) -> Result<CategorySummary, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("Folder name cannot be empty.".to_string());
    }
    let clean_icon = sanitize_category_icon(icon);
    let updated = conn
        .execute(
            "UPDATE categories SET name = ?1, icon = ?2 WHERE id = ?3",
            params![clean_name, clean_icon, category_id],
        )
        .map_err(|e| format!("failed to update library folder: {e}"))?;
    if updated == 0 {
        return Err(format!("library folder not found: {category_id}"));
    }
    fetch_category_summary(conn, category_id)
}

#[tauri::command]
pub fn delete_custom_category(
    state: State<'_, AppState>,
    category_id: i64,
) -> Result<DeleteCategoryResult, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let res = delete_custom_category_inner(&state.paths, &guard, category_id)?;
    logging::info(&format!(
        "Deleted custom category id={} (moved {} book(s) to {})",
        category_id, res.moved_books_count, res.fallback_category_name
    ));
    Ok(res)
}

fn remove_empty_dirs_recursive(dir: &std::path::Path) {
    if !dir.is_dir() {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                remove_empty_dirs_recursive(&p);
            }
        }
    }
    let is_empty = std::fs::read_dir(dir)
        .map(|mut it| it.next().is_none())
        .unwrap_or(false);
    if is_empty {
        let _ = std::fs::remove_dir(dir);
    }
}

pub fn delete_custom_category_inner(
    paths: &PortablePaths,
    conn: &Connection,
    category_id: i64,
) -> Result<DeleteCategoryResult, String> {
    let cat_row: Option<(String, String, i64)> = conn
        .query_row(
            "SELECT name, folder_name, is_default FROM categories WHERE id = ?1",
            params![category_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((_cat_name, folder_name, is_default)) = cat_row else {
        return Err(format!("library folder not found: {category_id}"));
    };
    if is_default != 0 {
        return Err("Default library folders cannot be deleted.".to_string());
    }

    let fallback: Option<(i64, String, String)> = conn
        .query_row(
            "SELECT id, name, folder_name FROM categories
             WHERE id != ?1 AND (slug = 'books' OR is_default = 1)
             ORDER BY CASE WHEN slug = 'books' THEN 0 ELSE 1 END ASC, sort_order ASC
             LIMIT 1",
            params![category_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((fallback_id, fallback_name, fallback_folder)) = fallback else {
        return Err("No default fallback library folder found.".to_string());
    };

    // 1. Reassign series from custom category to fallback (merging if same name exists).
    let mut series_stmt = conn
        .prepare("SELECT id, name FROM series WHERE category_id = ?1")
        .map_err(|e| e.to_string())?;
    let series_rows = series_stmt
        .query_map(params![category_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(series_stmt);

    for (sid, sname) in series_rows {
        let existing_fallback_sid: Option<i64> = conn
            .query_row(
                "SELECT id FROM series WHERE name = ?1 AND category_id = ?2",
                params![sname, fallback_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some(target_sid) = existing_fallback_sid {
            conn.execute(
                "UPDATE books SET series_id = ?1 WHERE series_id = ?2",
                params![target_sid, sid],
            )
            .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM series WHERE id = ?1", params![sid])
                .map_err(|e| e.to_string())?;
        } else {
            conn.execute(
                "UPDATE series SET category_id = ?1 WHERE id = ?2",
                params![fallback_id, sid],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    // 2. Reassign linked external sources pointing at this custom category.
    conn.execute(
        "UPDATE library_sources SET category_id = ?1 WHERE category_id = ?2",
        params![fallback_id, category_id],
    )
    .map_err(|e| e.to_string())?;

    // 3. Reassign books (moving portable ./library/<custom>/ items safely into ./library/<fallback>/).
    let mut books_stmt = conn
        .prepare("SELECT id, relative_path, is_folder, source_id FROM books WHERE category_id = ?1")
        .map_err(|e| e.to_string())?;
    let book_rows = books_stmt
        .query_map(params![category_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(books_stmt);

    let fallback_dir = paths.library_dir.join(&fallback_folder);
    let mut moved_count = 0usize;

    for (bid, rel_path, is_folder, source_id) in book_rows {
        let mut new_rel = rel_path.clone();
        if source_id.is_none() {
            if let Ok(old_abs) = paths.resolve_library_path(&rel_path) {
                if old_abs.exists() {
                    crate::commands::book::evict_reflowable_cache(bid);
                    crate::protocol::cache::shared_resource_cache().invalidate_book(bid);
                    let _ = std::fs::create_dir_all(&fallback_dir);
                    let item_name = old_abs
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("Moved Item");
                    let dest = deduplicate_destination(&fallback_dir, item_name, is_folder)
                        .map_err(|e| format!("failed to prepare move destination: {e}"))?;
                    std::fs::rename(&old_abs, &dest).map_err(|e| {
                        format!(
                            "failed to move '{}' before deleting folder (close it if open): {e}",
                            old_abs.display()
                        )
                    })?;
                    new_rel = paths
                        .to_relative_library_path(&dest)
                        .map_err(|e| e.to_string())?;
                }
            }
        }

        conn.execute(
            "UPDATE books SET category_id = ?1, relative_path = ?2 WHERE id = ?3",
            params![fallback_id, new_rel, bid],
        )
        .map_err(|e| e.to_string())?;
        moved_count += 1;
    }

    // 4. Delete the custom category row.
    conn.execute("DELETE FROM categories WHERE id = ?1", params![category_id])
        .map_err(|e| format!("failed to delete library folder: {e}"))?;

    // 5. Remove the custom directory on disk if empty so rescan won't recreate it.
    let custom_dir = paths.library_dir.join(&folder_name);
    if custom_dir.starts_with(&paths.library_dir) && custom_dir != paths.library_dir {
        remove_empty_dirs_recursive(&custom_dir);
    }

    Ok(DeleteCategoryResult {
        category_id,
        moved_books_count: moved_count,
        fallback_category_name: fallback_name,
    })
}

#[tauri::command]
pub fn get_book_metadata_details(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<BookMetadataDetails, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_book_metadata_details_inner(&guard, book_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn update_book_metadata(
    state: State<'_, AppState>,
    book_id: i64,
    title: String,
    author: Option<String>,
    series_name: Option<String>,
    volume_number: Option<f64>,
    category_slug: Option<String>,
    reading_status: Option<String>,
    tags: Option<Vec<String>>,
) -> Result<BookListItem, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_book_metadata_inner(
        &guard,
        book_id,
        &title,
        author.as_deref(),
        series_name.as_deref(),
        volume_number,
        category_slug.as_deref(),
        reading_status.as_deref(),
        tags.as_deref(),
    )
}

#[tauri::command]
pub fn update_book_cover(
    state: State<'_, AppState>,
    book_id: i64,
    cover_bytes_base64: String,
) -> Result<String, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_book_cover_inner(&state.paths, &guard, book_id, &cover_bytes_base64)
}

#[tauri::command]
pub fn delete_book(
    state: State<'_, AppState>,
    book_id: i64,
    delete_from_disk: bool,
) -> Result<DeleteBookResult, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let res = delete_book_record(&state.paths, &guard, book_id, delete_from_disk)
        .map_err(|e| e.to_string())?;
    logging::info(&format!(
        "Deleted book id={} (deleted_from_disk={})",
        book_id, res.deleted_from_disk
    ));
    Ok(res)
}

#[tauri::command]
pub fn list_series(
    state: State<'_, AppState>,
    category_slug: Option<String>,
) -> Result<Vec<SeriesSummary>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_series_inner(&guard, category_slug.as_deref())
}

#[tauri::command]
pub fn list_series_books(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<Vec<BookListItem>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_series_books_inner(&guard, series_id)
}

#[tauri::command]
pub fn list_books_by_ids(
    state: State<'_, AppState>,
    book_ids: Vec<i64>,
) -> Result<Vec<BookListItem>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_books_by_ids_inner(&guard, &book_ids)
}

pub fn list_books_by_ids_inner(
    conn: &Connection,
    book_ids: &[i64],
) -> Result<Vec<BookListItem>, String> {
    let mut seen = HashSet::new();
    let mut unique_ids = Vec::new();
    for &id in book_ids {
        if id > 0 && seen.insert(id) {
            unique_ids.push(id);
        }
    }
    if unique_ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = Vec::with_capacity(unique_ids.len());
    for chunk in unique_ids.chunks(500) {
        let placeholders = std::iter::repeat("?")
            .take(chunk.len())
            .collect::<Vec<_>>()
            .join(", ");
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
             WHERE b.id IN ({placeholders}) AND b.missing = 0"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params_refs: Vec<&dyn rusqlite::ToSql> = chunk
            .iter()
            .map(|id| id as &dyn rusqlite::ToSql)
            .collect();
        let rows = stmt
            .query_map(params_refs.as_slice(), map_book_list_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        results.extend(rows);
    }

    Ok(results)
}

#[tauri::command]
pub fn get_next_in_series(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<Option<BookListItem>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_next_in_series_inner(&guard, book_id)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesMetadataDetailsDto {
    pub series: SeriesSummary,
    pub common_author: Option<String>,
    pub has_mixed_authors: bool,
    pub shelf_ids: Vec<i64>,
    pub partial_shelf_ids: Vec<i64>,
}

#[tauri::command]
pub fn get_series_metadata_details(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<SeriesMetadataDetailsDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_series_metadata_details_inner(&guard, series_id)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn update_series_metadata(
    state: State<'_, AppState>,
    series_id: i64,
    name: String,
    category_slug: Option<String>,
    author: Option<String>,
    apply_author: bool,
    description: Option<String>,
    apply_description: bool,
    reading_status: Option<String>,
    add_tags: Option<Vec<String>>,
    add_shelf_ids: Option<Vec<i64>>,
    remove_shelf_ids: Option<Vec<i64>>,
    cover_book_id: Option<i64>,
    apply_cover_book_id: Option<bool>,
    cover_book_ids: Option<Vec<i64>>,
    apply_cover_book_ids: Option<bool>,
) -> Result<SeriesSummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_series_metadata_inner(
        &guard,
        series_id,
        &name,
        category_slug.as_deref(),
        author.as_deref(),
        apply_author,
        description.as_deref(),
        apply_description,
        reading_status.as_deref(),
        add_tags.as_deref(),
        add_shelf_ids.as_deref(),
        remove_shelf_ids.as_deref(),
        cover_book_id,
        apply_cover_book_id.unwrap_or(false),
        cover_book_ids.as_deref(),
        apply_cover_book_ids.unwrap_or(false),
    )
}

#[tauri::command]
pub fn set_series_cover_book(
    state: State<'_, AppState>,
    series_id: i64,
    book_id: Option<i64>,
) -> Result<SeriesSummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    set_series_cover_book_inner(&guard, series_id, book_id)
}

#[tauri::command]
pub fn set_series_cover_books(
    state: State<'_, AppState>,
    series_id: i64,
    book_ids: Vec<i64>,
) -> Result<SeriesSummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    set_series_cover_books_inner(&guard, series_id, &book_ids)
}

#[tauri::command]
pub fn list_shelves(state: State<'_, AppState>) -> Result<Vec<ShelfSummary>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_shelves_inner(&guard)
}

#[tauri::command]
pub fn delete_shelf(state: State<'_, AppState>, shelf_id: i64) -> Result<bool, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    delete_shelf_inner(&guard, shelf_id)
}

#[tauri::command]
pub fn set_shelf_books(
    state: State<'_, AppState>,
    shelf_id: i64,
    book_ids: Vec<i64>,
) -> Result<usize, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    set_shelf_books_inner(&guard, shelf_id, &book_ids)
}

#[tauri::command]
pub fn add_series_to_shelf(
    state: State<'_, AppState>,
    shelf_id: i64,
    series_id: i64,
) -> Result<usize, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    add_series_to_shelf_inner(&guard, shelf_id, series_id)
}

#[tauri::command]
pub fn add_books_to_shelf(
    state: State<'_, AppState>,
    shelf_id: i64,
    book_ids: Vec<i64>,
) -> Result<usize, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    add_books_to_shelf_inner(&guard, shelf_id, &book_ids)
}

#[tauri::command]
pub fn create_shelf(
    state: State<'_, AppState>,
    name: String,
    description: Option<String>,
) -> Result<ShelfSummary, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    create_shelf_inner(&guard, &name, description.as_deref())
}

#[tauri::command]
pub fn toggle_book_shelf(
    state: State<'_, AppState>,
    shelf_id: i64,
    book_id: i64,
) -> Result<bool, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    toggle_book_shelf_inner(&guard, shelf_id, book_id)
}

#[tauri::command]
pub fn list_shelf_books(
    state: State<'_, AppState>,
    shelf_id: i64,
) -> Result<Vec<BookListItem>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_shelf_books_inner(&guard, shelf_id)
}

#[tauri::command]
pub fn list_custom_fonts(state: State<'_, AppState>) -> Result<Vec<CustomFontInfo>, String> {
    scan_custom_fonts(&state.paths).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_custom_font_base64(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<CustomFontData, String> {
    load_custom_font_base64(&state.paths, &file_name).map_err(|e| e.to_string())
}

pub fn import_library_files_inner(
    paths: &PortablePaths,
    conn: &Connection,
    file_paths: &[String],
    category_folder: &str,
    series_name: Option<&str>,
) -> Result<ImportCommandResult, String> {
    let summary = import_files_to_library(paths, conn, file_paths, category_folder, series_name)
        .map_err(|e| e.to_string())?;

    let scan = run_scan(paths, conn).map_err(|e| e.to_string())?;

    for item in &summary.imported {
        let row: Option<(i64, String, i64)> = conn
            .query_row(
                "SELECT id, format, is_folder FROM books WHERE relative_path = ?1",
                params![item.relative_path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some((book_id, format, is_folder_int)) = row {
            if let Ok(abs_path) = paths.resolve_library_path(&item.relative_path) {
                if let Err(err) = enrich_book_metadata_and_cover(
                    paths,
                    conn,
                    book_id,
                    &abs_path,
                    &format,
                    is_folder_int != 0,
                ) {
                    logging::warn(&format!(
                        "Metadata/cover enrichment skipped for {}: {}",
                        item.relative_path, err
                    ));
                }
            }
        }
    }

    logging::info(&format!(
        "Imported {} file(s) into {} ({} skipped)",
        summary.imported.len(),
        summary.category_folder,
        summary.skipped.len()
    ));

    Ok(ImportCommandResult {
        imported: summary.imported,
        skipped: summary.skipped,
        category_folder: summary.category_folder,
        series_name: summary.series_name,
        scan,
    })
}

pub fn get_book_metadata_details_inner(
    conn: &Connection,
    book_id: i64,
) -> Result<BookMetadataDetails, String> {
    let book = fetch_book_item(conn, book_id)?;

    let description: Option<String> = conn
        .query_row(
            "SELECT description FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let mut tag_stmt = conn
        .prepare(
            "SELECT t.name
             FROM book_tags bt
             INNER JOIN tags t ON t.id = bt.tag_id
             WHERE bt.book_id = ?1
             ORDER BY LOWER(t.name) ASC",
        )
        .map_err(|e| e.to_string())?;
    let tags = tag_stmt
        .query_map(params![book_id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut shelf_stmt = conn
        .prepare("SELECT shelf_id FROM shelf_books WHERE book_id = ?1 ORDER BY shelf_id ASC")
        .map_err(|e| e.to_string())?;
    let shelf_ids = shelf_stmt
        .query_map(params![book_id], |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(BookMetadataDetails {
        book,
        description,
        tags,
        shelf_ids,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn update_book_metadata_inner(
    conn: &Connection,
    book_id: i64,
    title: &str,
    author: Option<&str>,
    series_name: Option<&str>,
    volume_number: Option<f64>,
    category_slug: Option<&str>,
    reading_status: Option<&str>,
    tags: Option<&[String]>,
) -> Result<BookListItem, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err("title cannot be empty".to_string());
    }

    let current: Option<(i64, String, f64)> = conn
        .query_row(
            "SELECT category_id, reading_status, progress_percent FROM books WHERE id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((current_category_id, current_status, current_progress)) = current else {
        return Err(format!("book not found: {book_id}"));
    };

    let target_category_id = match category_slug.map(str::trim).filter(|s| !s.is_empty()) {
        Some(slug) => conn
            .query_row(
                "SELECT id FROM categories
                 WHERE slug = ?1 OR LOWER(folder_name) = LOWER(?1) OR LOWER(name) = LOWER(?1)
                 LIMIT 1",
                params![slug],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("unknown category: {slug}"))?,
        None => current_category_id,
    };

    let clean_author = author
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let target_series_id = match series_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => Some(ensure_series(conn, name, target_category_id).map_err(|e| e.to_string())?),
        None => None,
    };

    let clean_volume = volume_number.filter(|v| v.is_finite());

    let (next_status, next_progress, clear_anchor, clear_last_read) =
        match reading_status.map(str::trim).filter(|s| !s.is_empty()) {
            Some("unread") => ("unread".to_string(), 0.0, true, true),
            Some("reading") => ("reading".to_string(), current_progress, false, false),
            Some("completed") => ("completed".to_string(), 100.0, true, false),
            Some(other) => return Err(format!("invalid reading status: {other}")),
            None => (current_status, current_progress, false, false),
        };

    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE books
         SET title = ?1,
             author = ?2,
             series_id = ?3,
             volume_number = ?4,
             category_id = ?5,
             reading_status = ?6,
             progress_percent = ?7,
             progress_anchor = CASE WHEN ?8 = 1 THEN NULL ELSE progress_anchor END,
             last_read_at = CASE WHEN ?9 = 1 THEN NULL ELSE last_read_at END,
             updated_at = ?10
         WHERE id = ?11",
        params![
            clean_title,
            clean_author,
            target_series_id,
            clean_volume,
            target_category_id,
            next_status,
            next_progress,
            if clear_anchor { 1 } else { 0 },
            if clear_last_read { 1 } else { 0 },
            now,
            book_id
        ],
    )
    .map_err(|e| e.to_string())?;

    if let Some(tag_slice) = tags {
        conn.execute("DELETE FROM book_tags WHERE book_id = ?1", params![book_id])
            .map_err(|e| e.to_string())?;

        let mut seen = HashSet::new();
        for raw_tag in tag_slice {
            let trimmed = raw_tag.trim();
            if trimmed.is_empty() {
                continue;
            }
            let dedup_key = trimmed.to_ascii_lowercase();
            if !seen.insert(dedup_key) {
                continue;
            }

            conn.execute(
                "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
                params![trimmed],
            )
            .map_err(|e| e.to_string())?;

            let tag_id: i64 = conn
                .query_row(
                    "SELECT id FROM tags WHERE name = ?1",
                    params![trimmed],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;

            conn.execute(
                "INSERT OR IGNORE INTO book_tags (book_id, tag_id) VALUES (?1, ?2)",
                params![book_id, tag_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    sync_book_fts(conn, book_id).map_err(|e| e.to_string())?;
    fetch_book_item(conn, book_id)
}

pub fn update_book_cover_inner(
    paths: &PortablePaths,
    conn: &Connection,
    book_id: i64,
    cover_bytes_base64: &str,
) -> Result<String, String> {
    let book_series: Option<Option<i64>> = conn
        .query_row(
            "SELECT series_id FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some(series_id) = book_series else {
        return Err(format!("book not found: {book_id}"));
    };

    let trimmed = cover_bytes_base64.trim();
    let payload = if trimmed.starts_with("data:") {
        trimmed
            .split_once(',')
            .map(|(_, rest)| rest)
            .ok_or_else(|| "invalid data URL for cover image".to_string())?
    } else {
        trimmed
    };

    let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err("cover image data is empty".to_string());
    }

    let decoded = base64::engine::general_purpose::STANDARD
        .decode(compact)
        .map_err(|e| format!("invalid base64 cover image: {e}"))?;

    if decoded.len() > MAX_UPLOADED_COVER_BYTES {
        return Err("cover image exceeds 25 MB limit".to_string());
    }

    let cache_file = save_cover_thumbnail(paths, book_id, &decoded).map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE books SET cover_cache_path = ?1, updated_at = ?2 WHERE id = ?3",
        params![cache_file, now, book_id],
    )
    .map_err(|e| e.to_string())?;

    let _ = series_id;
    Ok(cache_file)
}

fn load_series_custom_cover_book_ids(
    conn: &Connection,
    series_id: i64,
    legacy_cover_book_id: Option<i64>,
) -> Result<(Option<i64>, Vec<i64>), String> {
    let books = list_series_books_inner(conn, series_id)?;
    let mut stmt = conn
        .prepare("SELECT book_id FROM series_cover_books WHERE series_id = ?1")
        .map_err(|e| e.to_string())?;
    let selected_set: HashSet<i64> = stmt
        .query_map(params![series_id], |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<HashSet<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut ordered_selected: Vec<i64> = books
        .iter()
        .filter(|b| selected_set.contains(&b.id))
        .map(|b| b.id)
        .collect();

    if ordered_selected.is_empty() {
        if let Some(cid) = legacy_cover_book_id {
            if books.iter().any(|b| b.id == cid) {
                ordered_selected.push(cid);
            }
        }
    }

    let effective_cover_id = ordered_selected
        .first()
        .copied()
        .or_else(|| books.iter().find(|b| b.has_cover).map(|b| b.id))
        .or_else(|| books.first().map(|b| b.id));

    Ok((effective_cover_id, ordered_selected))
}

fn replace_series_cover_books_raw(
    conn: &Connection,
    series_id: i64,
    book_ids: &[i64],
    now: &str,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for &bid in book_ids {
        if seen.insert(bid) {
            let valid: Option<i64> = conn
                .query_row(
                    "SELECT id FROM books WHERE id = ?1 AND series_id = ?2 AND missing = 0",
                    params![bid, series_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if valid.is_none() {
                return Err("Selected thumbnail does not belong to this series.".to_string());
            }
            deduped.push(bid);
        }
    }

    conn.execute(
        "DELETE FROM series_cover_books WHERE series_id = ?1",
        params![series_id],
    )
    .map_err(|e| e.to_string())?;

    for &bid in &deduped {
        conn.execute(
            "INSERT OR IGNORE INTO series_cover_books (series_id, book_id, added_at)
             VALUES (?1, ?2, ?3)",
            params![series_id, bid, now],
        )
        .map_err(|e| e.to_string())?;
    }

    conn.execute(
        "UPDATE series SET cover_book_id = ?1 WHERE id = ?2",
        params![deduped.first().copied(), series_id],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}

pub fn set_series_cover_books_inner(
    conn: &Connection,
    series_id: i64,
    book_ids: &[i64],
) -> Result<SeriesSummary, String> {
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM series WHERE id = ?1", params![series_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if exists.is_none() {
        return Err(format!("series not found: {series_id}"));
    }

    let now = Utc::now().to_rfc3339();
    replace_series_cover_books_raw(conn, series_id, book_ids, &now)?;
    fetch_series_summary_inner(conn, series_id)
}

pub fn set_series_cover_book_inner(
    conn: &Connection,
    series_id: i64,
    book_id: Option<i64>,
) -> Result<SeriesSummary, String> {
    let ids = book_id.map(|id| vec![id]).unwrap_or_default();
    set_series_cover_books_inner(conn, series_id, &ids)
}

pub fn list_series_inner(
    conn: &Connection,
    category_slug: Option<&str>,
) -> Result<Vec<SeriesSummary>, String> {
    let filter_slug = category_slug
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all" && *s != "continue");

    let sql = if filter_slug.is_some() {
        "SELECT
            s.id,
            s.name,
            c.id,
            c.name,
            c.slug,
            c.kind,
            s.description,
            s.cover_book_id,
            COUNT(b.id) AS book_count,
            COALESCE(SUM(CASE WHEN b.reading_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
            COALESCE(AVG(b.progress_percent), 0.0) AS average_progress,
            MAX(b.last_read_at) AS last_read_at,
            MAX(b.added_at) AS last_added_at
         FROM series s
         INNER JOIN categories c ON c.id = s.category_id
         INNER JOIN books b ON b.series_id = s.id AND b.missing = 0
         WHERE c.slug = ?1
         GROUP BY s.id
         ORDER BY LOWER(s.name) ASC"
    } else {
        "SELECT
            s.id,
            s.name,
            c.id,
            c.name,
            c.slug,
            c.kind,
            s.description,
            s.cover_book_id,
            COUNT(b.id) AS book_count,
            COALESCE(SUM(CASE WHEN b.reading_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
            COALESCE(AVG(b.progress_percent), 0.0) AS average_progress,
            MAX(b.last_read_at) AS last_read_at,
            MAX(b.added_at) AS last_added_at
         FROM series s
         INNER JOIN categories c ON c.id = s.category_id
         INNER JOIN books b ON b.series_id = s.id AND b.missing = 0
         GROUP BY s.id
         ORDER BY LOWER(s.name) ASC"
    };

    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let map_row = |row: &rusqlite::Row<'_>| {
        let custom_cover_book_id: Option<i64> = row.get(7)?;
        Ok(SeriesSummary {
            id: row.get(0)?,
            name: row.get(1)?,
            category_id: row.get(2)?,
            category_name: row.get(3)?,
            category_slug: row.get(4)?,
            category_kind: row.get(5)?,
            description: row.get(6)?,
            cover_book_id: None,
            custom_cover_book_id,
            custom_cover_book_ids: Vec::new(),
            book_count: row.get(8)?,
            completed_count: row.get(9)?,
            average_progress: row.get(10)?,
            last_read_at: row.get(11)?,
            last_added_at: row.get(12)?,
        })
    };

    let mut rows = if let Some(slug) = filter_slug {
        stmt.query_map(params![slug], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
    } else {
        stmt.query_map([], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
    }
    .map_err(|e| e.to_string())?;
    drop(stmt);

    for summary in &mut rows {
        let (effective, selected) =
            load_series_custom_cover_book_ids(conn, summary.id, summary.custom_cover_book_id)?;
        summary.cover_book_id = effective;
        summary.custom_cover_book_id = selected.first().copied();
        summary.custom_cover_book_ids = selected;
    }

    Ok(rows)
}

pub fn list_series_books_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<Vec<BookListItem>, String> {
    let mut stmt = conn
        .prepare(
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
             WHERE b.series_id = ?1 AND b.missing = 0",
        )
        .map_err(|e| e.to_string())?;

    let mut books = stmt
        .query_map(params![series_id], map_book_list_row)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    books.sort_by(compare_series_books);
    Ok(books)
}

pub fn get_adjacent_in_series_inner(
    conn: &Connection,
    book_id: i64,
) -> Result<(Option<BookListItem>, Option<BookListItem>), String> {
    let series_id: Option<i64> = conn
        .query_row(
            "SELECT series_id FROM books WHERE id = ?1 AND missing = 0",
            params![book_id],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();

    let Some(sid) = series_id else {
        return Ok((None, None));
    };

    let books = list_series_books_inner(conn, sid)?;
    let pos = books.iter().position(|b| b.id == book_id);
    let prev = pos.and_then(|idx| idx.checked_sub(1).and_then(|i| books.get(i).cloned()));
    let next = pos.and_then(|idx| books.get(idx + 1).cloned());
    Ok((prev, next))
}

pub fn get_next_in_series_inner(
    conn: &Connection,
    book_id: i64,
) -> Result<Option<BookListItem>, String> {
    get_adjacent_in_series_inner(conn, book_id).map(|(_, next)| next)
}

pub fn get_prev_in_series_inner(
    conn: &Connection,
    book_id: i64,
) -> Result<Option<BookListItem>, String> {
    get_adjacent_in_series_inner(conn, book_id).map(|(prev, _)| prev)
}

fn fetch_series_summary_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<SeriesSummary, String> {
    let mut summary = conn
        .query_row(
            "SELECT
                s.id,
                s.name,
                c.id,
                c.name,
                c.slug,
                c.kind,
                s.description,
                s.cover_book_id,
                COUNT(b.id) AS book_count,
                COALESCE(SUM(CASE WHEN b.reading_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
                COALESCE(AVG(b.progress_percent), 0.0) AS average_progress,
                MAX(b.last_read_at) AS last_read_at,
                MAX(b.added_at) AS last_added_at
             FROM series s
             INNER JOIN categories c ON c.id = s.category_id
             LEFT JOIN books b ON b.series_id = s.id AND b.missing = 0
             WHERE s.id = ?1
             GROUP BY s.id",
            params![series_id],
            |row| {
                let custom_cover_book_id: Option<i64> = row.get(7)?;
                Ok(SeriesSummary {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    category_id: row.get(2)?,
                    category_name: row.get(3)?,
                    category_slug: row.get(4)?,
                    category_kind: row.get(5)?,
                    description: row.get(6)?,
                    cover_book_id: None,
                    custom_cover_book_id,
                    custom_cover_book_ids: Vec::new(),
                    book_count: row.get(8)?,
                    completed_count: row.get(9)?,
                    average_progress: row.get(10)?,
                    last_read_at: row.get(11)?,
                    last_added_at: row.get(12)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("series not found: {series_id}"))?;

    let (effective, selected) =
        load_series_custom_cover_book_ids(conn, summary.id, summary.custom_cover_book_id)?;
    summary.cover_book_id = effective;
    summary.custom_cover_book_id = selected.first().copied();
    summary.custom_cover_book_ids = selected;
    Ok(summary)
}

pub fn get_series_metadata_details_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<SeriesMetadataDetailsDto, String> {
    let series = fetch_series_summary_inner(conn, series_id)?;

    let mut author_stmt = conn
        .prepare("SELECT author FROM books WHERE series_id = ?1 AND missing = 0")
        .map_err(|e| e.to_string())?;
    let authors: Vec<Option<String>> = author_stmt
        .query_map(params![series_id], |r| r.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut distinct_authors: HashSet<String> = HashSet::new();
    let mut first_author: Option<String> = None;
    let mut has_missing_author = false;
    for raw in &authors {
        match raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(clean) => {
                if first_author.is_none() {
                    first_author = Some(clean.to_string());
                }
                distinct_authors.insert(clean.to_ascii_lowercase());
            }
            None => {
                has_missing_author = true;
            }
        }
    }

    let has_mixed_authors =
        distinct_authors.len() > 1 || (distinct_authors.len() == 1 && has_missing_author);
    let common_author = if distinct_authors.len() == 1 && !has_missing_author {
        first_author
    } else {
        None
    };

    let total_books = series.book_count;
    let mut shelf_ids = Vec::new();
    let mut partial_shelf_ids = Vec::new();
    if total_books > 0 {
        let mut shelf_stmt = conn
            .prepare(
                "SELECT sb.shelf_id, COUNT(DISTINCT sb.book_id)
                 FROM shelf_books sb
                 INNER JOIN books b ON b.id = sb.book_id
                 WHERE b.series_id = ?1 AND b.missing = 0
                 GROUP BY sb.shelf_id
                 ORDER BY sb.shelf_id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = shelf_stmt
            .query_map(params![series_id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (shelf_id, count) = row.map_err(|e| e.to_string())?;
            if count >= total_books {
                shelf_ids.push(shelf_id);
            } else if count > 0 {
                partial_shelf_ids.push(shelf_id);
            }
        }
    }

    Ok(SeriesMetadataDetailsDto {
        series,
        common_author,
        has_mixed_authors,
        shelf_ids,
        partial_shelf_ids,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn update_series_metadata_inner(
    conn: &Connection,
    series_id: i64,
    name: &str,
    category_slug: Option<&str>,
    author: Option<&str>,
    apply_author: bool,
    description: Option<&str>,
    apply_description: bool,
    reading_status: Option<&str>,
    add_tags: Option<&[String]>,
    add_shelf_ids: Option<&[i64]>,
    remove_shelf_ids: Option<&[i64]>,
    cover_book_id: Option<i64>,
    apply_cover_book_id: bool,
    cover_book_ids: Option<&[i64]>,
    apply_cover_book_ids: bool,
) -> Result<SeriesSummary, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("series name cannot be empty".to_string());
    }

    let current: Option<(String, i64, Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT name, category_id, description, cover_book_id FROM series WHERE id = ?1",
            params![series_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((_current_name, current_category_id, current_description, current_cover_book_id)) =
        current
    else {
        return Err(format!("series not found: {series_id}"));
    };

    let target_category_id = match category_slug.map(str::trim).filter(|s| !s.is_empty()) {
        Some(slug) => conn
            .query_row(
                "SELECT id FROM categories
                 WHERE slug = ?1 OR LOWER(folder_name) = LOWER(?1) OR LOWER(name) = LOWER(?1)
                 LIMIT 1",
                params![slug],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("unknown category: {slug}"))?,
        None => current_category_id,
    };

    let next_description = if apply_description {
        description
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    } else {
        current_description
    };

    conn.execute_batch("SAVEPOINT update_series;")
        .map_err(|e| format!("failed to start series update transaction: {e}"))?;

    let result = (|| -> Result<i64, String> {
        let now = Utc::now().to_rfc3339();

        let existing_target_id: Option<i64> = conn
            .query_row(
                "SELECT id FROM series WHERE name = ?1 AND category_id = ?2 AND id != ?3 LIMIT 1",
                params![clean_name, target_category_id, series_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        let final_series_id = if let Some(existing_id) = existing_target_id {
            conn.execute(
                "UPDATE books
                 SET series_id = ?1,
                     category_id = ?2,
                     updated_at = ?3
                 WHERE series_id = ?4",
                params![existing_id, target_category_id, now, series_id],
            )
            .map_err(|e| e.to_string())?;

            if apply_description {
                conn.execute(
                    "UPDATE series SET description = ?1 WHERE id = ?2",
                    params![next_description, existing_id],
                )
                .map_err(|e| e.to_string())?;
            }

            if !apply_cover_book_id && !apply_cover_book_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO series_cover_books (series_id, book_id, added_at)
                     SELECT ?1, book_id, added_at FROM series_cover_books WHERE series_id = ?2",
                    params![existing_id, series_id],
                )
                .map_err(|e| e.to_string())?;
                if let Some(src_cover_id) = current_cover_book_id {
                    let target_cover: Option<i64> = conn
                        .query_row(
                            "SELECT cover_book_id FROM series WHERE id = ?1",
                            params![existing_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| e.to_string())?
                        .flatten();
                    if target_cover.is_none() {
                        conn.execute(
                            "UPDATE series SET cover_book_id = ?1 WHERE id = ?2",
                            params![src_cover_id, existing_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                }
            }

            conn.execute("DELETE FROM series WHERE id = ?1", params![series_id])
                .map_err(|e| e.to_string())?;

            existing_id
        } else {
            conn.execute(
                "UPDATE series SET name = ?1, category_id = ?2, description = ?3 WHERE id = ?4",
                params![clean_name, target_category_id, next_description, series_id],
            )
            .map_err(|e| e.to_string())?;

            conn.execute(
                "UPDATE books
                 SET category_id = ?1,
                     updated_at = ?2
                 WHERE series_id = ?3",
                params![target_category_id, now, series_id],
            )
            .map_err(|e| e.to_string())?;

            series_id
        };

        // If all books in this series come from one dedicated `mode = 'category'` linked source,
        // update that source's category_id so future rescans keep new chapters in the new category.
        if target_category_id != current_category_id {
            let mut src_stmt = conn
                .prepare("SELECT DISTINCT source_id FROM books WHERE series_id = ?1")
                .map_err(|e| e.to_string())?;
            let source_ids: Vec<Option<i64>> = src_stmt
                .query_map(params![final_series_id], |r| r.get(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;

            if source_ids.len() == 1 {
                if let Some(only_source_id) = source_ids[0] {
                    let is_dedicated_category_source: bool = conn
                        .query_row(
                            "SELECT
                                (SELECT mode FROM library_sources WHERE id = ?1) = 'category'
                                AND (SELECT COUNT(*) FROM books WHERE source_id = ?1 AND (series_id IS NULL OR series_id != ?2)) = 0",
                            params![only_source_id, final_series_id],
                            |r| r.get(0),
                        )
                        .unwrap_or(false);
                    if is_dedicated_category_source {
                        conn.execute(
                            "UPDATE library_sources SET category_id = ?1 WHERE id = ?2",
                            params![target_category_id, only_source_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                }
            }
        }

        let mut id_stmt = conn
            .prepare("SELECT id FROM books WHERE series_id = ?1")
            .map_err(|e| e.to_string())?;
        let book_ids: Vec<i64> = id_stmt
            .query_map(params![final_series_id], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        if apply_author {
            let clean_author = author
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            conn.execute(
                "UPDATE books SET author = ?1, updated_at = ?2 WHERE series_id = ?3",
                params![clean_author, now, final_series_id],
            )
            .map_err(|e| e.to_string())?;
        }

        if let Some(raw_status) = reading_status.map(str::trim).filter(|s| !s.is_empty()) {
            let status_lower = raw_status.to_ascii_lowercase();
            if status_lower != "keep" {
                match status_lower.as_str() {
                    "completed" => {
                        conn.execute(
                            "UPDATE books
                             SET reading_status = 'completed',
                                 progress_percent = 100.0,
                                 progress_anchor = NULL,
                                 updated_at = ?1
                             WHERE series_id = ?2",
                            params![now, final_series_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    "unread" => {
                        conn.execute(
                            "UPDATE books
                             SET reading_status = 'unread',
                                 progress_percent = 0.0,
                                 progress_anchor = NULL,
                                 last_read_at = NULL,
                                 updated_at = ?1
                             WHERE series_id = ?2",
                            params![now, final_series_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    "reading" => {
                        conn.execute(
                            "UPDATE books
                             SET reading_status = 'reading',
                                 progress_percent = CASE
                                     WHEN progress_percent <= 0.0 OR progress_percent >= 100.0 THEN 50.0
                                     ELSE progress_percent
                                 END,
                                 progress_anchor = CASE
                                     WHEN progress_percent <= 0.0 OR progress_percent >= 100.0 THEN NULL
                                     ELSE progress_anchor
                                 END,
                                 last_read_at = COALESCE(last_read_at, ?1),
                                 updated_at = ?1
                             WHERE series_id = ?2",
                            params![now, final_series_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    other => {
                        return Err(format!("invalid reading status: {other}"));
                    }
                }
            }
        }

        if let Some(tag_slice) = add_tags {
            let mut seen = HashSet::new();
            for raw_tag in tag_slice {
                let trimmed = raw_tag.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !seen.insert(trimmed.to_ascii_lowercase()) {
                    continue;
                }
                conn.execute(
                    "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
                    params![trimmed],
                )
                .map_err(|e| e.to_string())?;

                let tag_id: i64 = conn
                    .query_row(
                        "SELECT id FROM tags WHERE name = ?1",
                        params![trimmed],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;

                for &bid in &book_ids {
                    conn.execute(
                        "INSERT OR IGNORE INTO book_tags (book_id, tag_id) VALUES (?1, ?2)",
                        params![bid, tag_id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }

        let mut active_id_stmt = conn
            .prepare("SELECT id FROM books WHERE series_id = ?1 AND missing = 0")
            .map_err(|e| e.to_string())?;
        let active_book_ids: Vec<i64> = active_id_stmt
            .query_map(params![final_series_id], |r| r.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        if let Some(add_shelves) = add_shelf_ids {
            for &sid in add_shelves {
                for &bid in &active_book_ids {
                    conn.execute(
                        "INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, added_at)
                         VALUES (?1, ?2, ?3)",
                        params![sid, bid, now],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }

        if let Some(remove_shelves) = remove_shelf_ids {
            for &sid in remove_shelves {
                for &bid in &active_book_ids {
                    conn.execute(
                        "DELETE FROM shelf_books WHERE shelf_id = ?1 AND book_id = ?2",
                        params![sid, bid],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }

        if apply_cover_book_ids {
            let ids = cover_book_ids.unwrap_or(&[]);
            replace_series_cover_books_raw(conn, final_series_id, ids, &now)?;
        } else if apply_cover_book_id {
            let ids = cover_book_id.map(|id| vec![id]).unwrap_or_default();
            replace_series_cover_books_raw(conn, final_series_id, &ids, &now)?;
        }

        for bid in book_ids {
            sync_book_fts(conn, bid).map_err(|e| e.to_string())?;
        }

        Ok(final_series_id)
    })();

    match result {
        Ok(final_id) => {
            conn.execute_batch("RELEASE SAVEPOINT update_series;")
                .map_err(|e| format!("failed to commit series update: {e}"))?;
            fetch_series_summary_inner(conn, final_id)
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT update_series; RELEASE SAVEPOINT update_series;",
            );
            Err(err)
        }
    }
}

pub fn list_shelves_inner(conn: &Connection) -> Result<Vec<ShelfSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                sh.id,
                sh.name,
                sh.description,
                sh.sort_order,
                COUNT(CASE WHEN b.missing = 0 THEN b.id END) AS book_count
             FROM shelves sh
             LEFT JOIN shelf_books sb ON sb.shelf_id = sh.id
             LEFT JOIN books b ON b.id = sb.book_id
             GROUP BY sh.id
             ORDER BY sh.sort_order ASC, LOWER(sh.name) ASC",
        )
        .map_err(|e| e.to_string())?;

    let mut shelves = stmt
        .query_map([], |row| {
            Ok(ShelfSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                sort_order: row.get(3)?,
                book_count: row.get(4)?,
                book_ids: Vec::new(),
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut mem_stmt = conn
        .prepare(
            "SELECT sb.shelf_id, sb.book_id
             FROM shelf_books sb
             INNER JOIN books b ON b.id = sb.book_id
             WHERE b.missing = 0
             ORDER BY sb.added_at DESC, b.id ASC",
        )
        .map_err(|e| e.to_string())?;

    let mut by_shelf: std::collections::HashMap<i64, Vec<i64>> = std::collections::HashMap::new();
    let pairs = mem_stmt
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))
        .map_err(|e| e.to_string())?;
    for pair in pairs {
        let (sid, bid) = pair.map_err(|e| e.to_string())?;
        by_shelf.entry(sid).or_default().push(bid);
    }

    for shelf in &mut shelves {
        if let Some(ids) = by_shelf.remove(&shelf.id) {
            shelf.book_ids = ids;
        }
    }

    Ok(shelves)
}

pub fn create_shelf_inner(
    conn: &Connection,
    name: &str,
    description: Option<&str>,
) -> Result<ShelfSummary, String> {
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err("shelf name cannot be empty".to_string());
    }

    let clean_desc = description
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO shelves (name, description, sort_order, created_at) VALUES (?1, ?2, 100, ?3)",
        params![clean_name, clean_desc, now],
    )
    .map_err(|e| format!("failed to create shelf: {e}"))?;

    let id = conn.last_insert_rowid();
    Ok(ShelfSummary {
        id,
        name: clean_name.to_string(),
        description: clean_desc,
        sort_order: 100,
        book_count: 0,
        book_ids: Vec::new(),
    })
}

pub fn delete_shelf_inner(conn: &Connection, shelf_id: i64) -> Result<bool, String> {
    let deleted = conn
        .execute("DELETE FROM shelves WHERE id = ?1", params![shelf_id])
        .map_err(|e| format!("failed to delete shelf: {e}"))?;
    Ok(deleted > 0)
}

pub fn set_shelf_books_inner(
    conn: &Connection,
    shelf_id: i64,
    book_ids: &[i64],
) -> Result<usize, String> {
    let shelf_exists: Option<i64> = conn
        .query_row("SELECT id FROM shelves WHERE id = ?1", params![shelf_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if shelf_exists.is_none() {
        return Err(format!("shelf not found: {shelf_id}"));
    }

    let mut seen = HashSet::new();
    let mut unique_ids = Vec::new();
    for &id in book_ids {
        if id > 0 && seen.insert(id) {
            unique_ids.push(id);
        }
    }

    conn.execute_batch("SAVEPOINT set_shelf_books;")
        .map_err(|e| format!("failed to start shelf update: {e}"))?;

    let now = Utc::now().to_rfc3339();
    let res = (|| -> Result<usize, String> {
        if unique_ids.is_empty() {
            conn.execute(
                "DELETE FROM shelf_books WHERE shelf_id = ?1",
                params![shelf_id],
            )
            .map_err(|e| e.to_string())?;
        } else {
            let placeholders = std::iter::repeat("?")
                .take(unique_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let delete_sql = format!(
                "DELETE FROM shelf_books WHERE shelf_id = ?1 AND book_id NOT IN ({placeholders})"
            );
            let mut del_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(unique_ids.len() + 1);
            del_params.push(&shelf_id);
            for id in &unique_ids {
                del_params.push(id);
            }
            conn.execute(&delete_sql, del_params.as_slice())
                .map_err(|e| e.to_string())?;

            for id in &unique_ids {
                conn.execute(
                    "INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, added_at)
                     SELECT ?1, id, ?2 FROM books WHERE id = ?3",
                    params![shelf_id, now, id],
                )
                .map_err(|e| e.to_string())?;
            }
        }

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM shelf_books sb INNER JOIN books b ON b.id = sb.book_id WHERE sb.shelf_id = ?1 AND b.missing = 0",
                params![shelf_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(count.max(0) as usize)
    })();

    match res {
        Ok(count) => {
            conn.execute_batch("RELEASE SAVEPOINT set_shelf_books;")
                .map_err(|e| format!("failed to commit shelf update: {e}"))?;
            Ok(count)
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT set_shelf_books; RELEASE SAVEPOINT set_shelf_books;");
            Err(err)
        }
    }
}

pub fn add_series_to_shelf_inner(
    conn: &Connection,
    shelf_id: i64,
    series_id: i64,
) -> Result<usize, String> {
    let shelf_exists: Option<i64> = conn
        .query_row("SELECT id FROM shelves WHERE id = ?1", params![shelf_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if shelf_exists.is_none() {
        return Err(format!("shelf not found: {shelf_id}"));
    }

    let now = Utc::now().to_rfc3339();
    let inserted = conn
        .execute(
            "INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, added_at)
             SELECT ?1, id, ?2 FROM books WHERE series_id = ?3 AND missing = 0",
            params![shelf_id, now, series_id],
        )
        .map_err(|e| format!("failed to add series to shelf: {e}"))?;
    Ok(inserted)
}

pub fn add_books_to_shelf_inner(
    conn: &Connection,
    shelf_id: i64,
    book_ids: &[i64],
) -> Result<usize, String> {
    let shelf_exists: Option<i64> = conn
        .query_row("SELECT id FROM shelves WHERE id = ?1", params![shelf_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if shelf_exists.is_none() {
        return Err(format!("shelf not found: {shelf_id}"));
    }
    if book_ids.is_empty() {
        return Ok(0);
    }

    conn.execute_batch("SAVEPOINT add_books_to_shelf;")
        .map_err(|e| format!("failed to start shelf insert: {e}"))?;

    let now = Utc::now().to_rfc3339();
    let mut inserted = 0usize;
    let res = (|| -> Result<usize, String> {
        for &bid in book_ids {
            if bid <= 0 {
                continue;
            }
            let n = conn
                .execute(
                    "INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, added_at)
                     SELECT ?1, id, ?2 FROM books WHERE id = ?3 AND missing = 0",
                    params![shelf_id, now, bid],
                )
                .map_err(|e| e.to_string())?;
            inserted += n;
        }
        Ok(inserted)
    })();

    match res {
        Ok(count) => {
            conn.execute_batch("RELEASE SAVEPOINT add_books_to_shelf;")
                .map_err(|e| format!("failed to commit shelf insert: {e}"))?;
            Ok(count)
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT add_books_to_shelf; RELEASE SAVEPOINT add_books_to_shelf;",
            );
            Err(err)
        }
    }
}

pub fn toggle_book_shelf_inner(
    conn: &Connection,
    shelf_id: i64,
    book_id: i64,
) -> Result<bool, String> {
    let shelf_exists: Option<i64> = conn
        .query_row("SELECT id FROM shelves WHERE id = ?1", params![shelf_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if shelf_exists.is_none() {
        return Err(format!("shelf not found: {shelf_id}"));
    }

    let book_exists: Option<i64> = conn
        .query_row("SELECT id FROM books WHERE id = ?1", params![book_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if book_exists.is_none() {
        return Err(format!("book not found: {book_id}"));
    }

    let existing: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM shelf_books WHERE shelf_id = ?1 AND book_id = ?2",
            params![shelf_id, book_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if existing.is_some() {
        conn.execute(
            "DELETE FROM shelf_books WHERE shelf_id = ?1 AND book_id = ?2",
            params![shelf_id, book_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO shelf_books (shelf_id, book_id, added_at) VALUES (?1, ?2, ?3)",
            params![shelf_id, book_id, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    }
}

pub fn list_shelf_books_inner(
    conn: &Connection,
    shelf_id: i64,
) -> Result<Vec<BookListItem>, String> {
    let mut stmt = conn
        .prepare(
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
             FROM shelf_books sb
             INNER JOIN books b ON b.id = sb.book_id
             INNER JOIN categories c ON c.id = b.category_id
             LEFT JOIN series s ON s.id = b.series_id
             LEFT JOIN library_sources ls ON ls.id = b.source_id
             WHERE sb.shelf_id = ?1 AND b.missing = 0
             ORDER BY sb.added_at DESC, LOWER(b.title) ASC",
        )
        .map_err(|e| e.to_string())?;

    let books = stmt
        .query_map(params![shelf_id], map_book_list_row)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(books)
}

fn fetch_book_item(conn: &Connection, book_id: i64) -> Result<BookListItem, String> {
    conn.query_row(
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
         WHERE b.id = ?1",
        params![book_id],
        map_book_list_row,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("book not found: {book_id}"))
}

fn map_book_list_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BookListItem> {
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
}

// =========================================================================
// Linked External Library Folders, Selection Inspection & Batch Import
// =========================================================================

const IMAGE_PREVIEW_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif"];

fn strip_windows_verbatim_prefix(path_str: &str) -> String {
    path_str
        .strip_prefix(r"\\?\")
        .unwrap_or(path_str)
        .to_string()
}

fn clean_display_path(path: &std::path::Path) -> String {
    let raw = path
        .canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned();
    strip_windows_verbatim_prefix(&raw)
}

fn is_preview_image_file(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| IMAGE_PREVIEW_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn folder_total_image_size(dir: &std::path::Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.is_file() && is_preview_image_file(&p) {
                p.metadata().ok().map(|m| m.len())
            } else {
                None
            }
        })
        .sum()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedFileItem {
    pub name: String,
    pub path: String,
    pub format: String,
    pub file_size: u64,
    pub is_image_folder: bool,
    pub suggested_category_slug: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedFolderNode {
    pub name: String,
    pub path: String,
    pub parent_path: Option<String>,
    pub depth: usize,
    pub is_image_folder: bool,
    pub direct_file_count: usize,
    pub total_file_count: usize,
    pub has_child_folders: bool,
    pub direct_files: Vec<DetectedFileItem>,
    pub suggested_category_slug: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionInspectionResult {
    pub folders: Vec<DetectedFolderNode>,
    pub standalone_files: Vec<DetectedFileItem>,
    pub single_root_folder: Option<DetectedFolderNode>,
    pub total_viewable_files: usize,
    pub needs_folder_assignment_popup: bool,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkLibraryItemInput {
    pub path: String,
    pub mode: String,
    pub category_slug: Option<String>,
    pub create_category_name: Option<String>,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchLinkResult {
    pub created_sources: Vec<crate::db::LibrarySourceDto>,
    pub skipped: Vec<ImportedFileResult>,
    pub scan: ScanSummary,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyLibraryItemInput {
    pub path: String,
    pub category_slug: Option<String>,
    pub create_category_name: Option<String>,
    pub series_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCopyResult {
    pub imported: Vec<ImportedFileResult>,
    pub skipped: Vec<ImportedFileResult>,
    pub scan: ScanSummary,
}

#[tauri::command]
pub async fn pick_folder_dialog() -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Select Library Folder")
            .pick_folder()
    })
    .await
    .map_err(|e| format!("folder dialog task failed: {e}"))?;

    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn pick_book_files_dialog() -> Result<Vec<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Select Books or Manga")
            .add_filter(
                "All Viewable Files",
                &["epub", "cbz", "cbr", "cb7", "txt", "md", "markdown", "pdf"],
            )
            .add_filter("Books & Documents", &["epub", "txt", "md", "markdown", "pdf"])
            .add_filter("Manga & Comics", &["cbz", "cbr", "cb7"])
            .add_filter("All Files", &["*"])
            .pick_files()
    })
    .await
    .map_err(|e| format!("file dialog task failed: {e}"))?;

    Ok(picked
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

fn suggest_category_for_name_and_files(
    name: &str,
    files: &[DetectedFileItem],
    categories: &[CategorySummary],
) -> Option<String> {
    let lower_name = name.trim().to_ascii_lowercase();
    if !lower_name.is_empty() {
        // 1. Exact case-insensitive match against existing categories
        if let Some(cat) = categories.iter().find(|c| {
            c.name.eq_ignore_ascii_case(&lower_name)
                || c.folder_name.eq_ignore_ascii_case(&lower_name)
                || c.slug.eq_ignore_ascii_case(&lower_name)
        }) {
            return Some(cat.slug.clone());
        }

        // 2. Keyword match
        let target_slug = if lower_name.contains("manga") || lower_name.contains("manhwa") || lower_name.contains("manhua") || lower_name.contains("webtoon") {
            Some("manga")
        } else if lower_name.contains("comic") || lower_name.contains("graphic novel") {
            Some("comics")
        } else if lower_name.contains("light novel") || lower_name == "ln" || lower_name.contains("lns") {
            Some("light-novels")
        } else if lower_name.contains("doc") || lower_name.contains("pdf") || lower_name.contains("paper") || lower_name.contains("manual") {
            Some("documents")
        } else if lower_name.contains("book") || lower_name.contains("novel") || lower_name.contains("epub") {
            Some("books")
        } else {
            None
        };
        if let Some(slug) = target_slug {
            if categories.iter().any(|c| c.slug == slug) {
                return Some(slug.to_string());
            }
        }
    }

    // 3. Majority format
    if !files.is_empty() {
        let mut manga_count = 0usize;
        let mut doc_count = 0usize;
        let mut book_count = 0usize;
        for f in files {
            match f.format.as_str() {
                "cbz" | "cbr" | "cb7" | "folder" => manga_count += 1,
                "pdf" => doc_count += 1,
                _ => book_count += 1,
            }
        }
        let chosen = if manga_count >= doc_count && manga_count >= book_count && manga_count > 0 {
            "manga"
        } else if doc_count > book_count && doc_count > 0 {
            "documents"
        } else {
            "books"
        };
        if categories.iter().any(|c| c.slug == chosen) {
            return Some(chosen.to_string());
        }
    }

    categories.first().map(|c| c.slug.clone())
}

fn suggest_category_for_single_file(
    format: &str,
    categories: &[CategorySummary],
) -> Option<String> {
    let target = match format {
        "cbz" | "cbr" | "cb7" | "folder" => "manga",
        "pdf" => "documents",
        _ => "books",
    };
    if categories.iter().any(|c| c.slug == target) {
        Some(target.to_string())
    } else {
        categories.first().map(|c| c.slug.clone())
    }
}

struct RawFolderTree {
    name: String,
    path: String,
    is_image_folder: bool,
    direct_files: Vec<DetectedFileItem>,
    children: Vec<RawFolderTree>,
    total_file_count: usize,
}

fn scan_folder_tree_for_inspection(
    dir: &std::path::Path,
    categories: &[CategorySummary],
) -> Option<RawFolderTree> {
    let clean_path = clean_display_path(dir);
    let name = dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| clean_path.clone());

    if crate::library::scanner::is_image_chapter_folder(dir) {
        let size = folder_total_image_size(dir);
        let item = DetectedFileItem {
            name: name.clone(),
            path: clean_path.clone(),
            format: "folder".to_string(),
            file_size: size,
            is_image_folder: true,
            suggested_category_slug: suggest_category_for_single_file("folder", categories),
        };
        return Some(RawFolderTree {
            name,
            path: clean_path,
            is_image_folder: true,
            direct_files: vec![item],
            children: Vec::new(),
            total_file_count: 1,
        });
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return None;
    };

    let mut direct_files = Vec::new();
    let mut children = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        if crate::library::scanner::is_hidden(&p) {
            continue;
        }
        if p.is_file() {
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
            if let Some(kind) = crate::formats::FormatKind::from_extension(ext) {
                let fname = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string)
                    .unwrap_or_default();
                let fpath = strip_windows_verbatim_prefix(&p.to_string_lossy());
                let size = p.metadata().map(|m| m.len()).unwrap_or(0);
                direct_files.push(DetectedFileItem {
                    name: fname,
                    path: fpath,
                    format: kind.as_str().to_string(),
                    file_size: size,
                    is_image_folder: false,
                    suggested_category_slug: suggest_category_for_single_file(kind.as_str(), categories),
                });
            }
        } else if p.is_dir() {
            if crate::library::scanner::is_image_chapter_folder(&p) {
                let cname = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string)
                    .unwrap_or_default();
                let cpath = strip_windows_verbatim_prefix(&p.to_string_lossy());
                let size = folder_total_image_size(&p);
                direct_files.push(DetectedFileItem {
                    name: cname,
                    path: cpath,
                    format: "folder".to_string(),
                    file_size: size,
                    is_image_folder: true,
                    suggested_category_slug: suggest_category_for_single_file("folder", categories),
                });
            } else if let Some(child_tree) = scan_folder_tree_for_inspection(&p, categories) {
                children.push(child_tree);
            }
        }
    }

    direct_files.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    children.sort_by(|a, b| natural_cmp(&a.name, &b.name));

    let total_file_count = direct_files.len()
        + children.iter().map(|c| c.total_file_count).sum::<usize>();
    if total_file_count == 0 {
        return None;
    }

    Some(RawFolderTree {
        name,
        path: clean_path,
        is_image_folder: false,
        direct_files,
        children,
        total_file_count,
    })
}

fn collect_all_files_flat(tree: &RawFolderTree, out: &mut Vec<DetectedFileItem>) {
    out.extend(tree.direct_files.iter().cloned());
    for c in &tree.children {
        collect_all_files_flat(c, out);
    }
}

fn flatten_folder_tree(
    tree: &RawFolderTree,
    parent_path: Option<String>,
    depth: usize,
    categories: &[CategorySummary],
    out: &mut Vec<DetectedFolderNode>,
) {
    let mut all_files = Vec::new();
    collect_all_files_flat(tree, &mut all_files);
    let suggested = suggest_category_for_name_and_files(&tree.name, &all_files, categories);

    out.push(DetectedFolderNode {
        name: tree.name.clone(),
        path: tree.path.clone(),
        parent_path,
        depth,
        is_image_folder: tree.is_image_folder,
        direct_file_count: tree.direct_files.len(),
        total_file_count: tree.total_file_count,
        has_child_folders: !tree.children.is_empty(),
        direct_files: tree.direct_files.clone(),
        suggested_category_slug: suggested,
    });

    for child in &tree.children {
        flatten_folder_tree(
            child,
            Some(tree.path.clone()),
            depth + 1,
            categories,
            out,
        );
    }
}

#[tauri::command]
pub async fn inspect_import_selection(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<SelectionInspectionResult, String> {
    let categories = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        crate::db::list_categories_with_counts(&guard).map_err(|e| e.to_string())?
    };

    tauri::async_runtime::spawn_blocking(move || {
        inspect_import_selection_inner(&paths, &categories)
    })
    .await
    .map_err(|e| format!("inspect selection task failed: {e}"))?
}

pub fn inspect_import_selection_inner(
    raw_paths: &[String],
    categories: &[CategorySummary],
) -> Result<SelectionInspectionResult, String> {
    // Clean and deduplicate paths, sorting shortest-key first so we drop descendants
    // of another selected path in the same batch.
    let mut cleaned: Vec<(String, std::path::PathBuf)> = Vec::new();
    let mut seen_keys = HashSet::new();

    for raw in raw_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pb = std::path::PathBuf::from(trimmed);
        if !pb.exists() {
            continue;
        }
        let key = crate::library::scanner::normalize_path_key(&pb);
        if seen_keys.insert(key.clone()) {
            cleaned.push((key, pb));
        }
    }

    cleaned.sort_by_key(|(k, _)| k.len());
    let mut roots: Vec<(String, std::path::PathBuf)> = Vec::new();
    for (key, pb) in cleaned {
        let is_descendant = roots
            .iter()
            .any(|(parent_key, _)| key.starts_with(&format!("{parent_key}/")));
        if !is_descendant {
            roots.push((key, pb));
        }
    }

    let mut folder_trees: Vec<RawFolderTree> = Vec::new();
    let mut standalone_files: Vec<DetectedFileItem> = Vec::new();

    for (_key, pb) in &roots {
        if pb.is_file() {
            let ext = pb.extension().and_then(|e| e.to_str()).unwrap_or("");
            if let Some(kind) = crate::formats::FormatKind::from_extension(ext) {
                let name = pb
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string)
                    .unwrap_or_default();
                let clean = clean_display_path(pb);
                let size = pb.metadata().map(|m| m.len()).unwrap_or(0);
                standalone_files.push(DetectedFileItem {
                    name,
                    path: clean,
                    format: kind.as_str().to_string(),
                    file_size: size,
                    is_image_folder: false,
                    suggested_category_slug: suggest_category_for_single_file(kind.as_str(), categories),
                });
            }
        } else if pb.is_dir() {
            if let Some(tree) = scan_folder_tree_for_inspection(pb, categories) {
                folder_trees.push(tree);
            }
        }
    }

    let mut folders: Vec<DetectedFolderNode> = Vec::new();
    let mut single_root_folder: Option<DetectedFolderNode> = None;

    if roots.len() == 1 && folder_trees.len() == 1 && standalone_files.is_empty() {
        let root_tree = &folder_trees[0];
        if !root_tree.is_image_folder
            && (!root_tree.children.is_empty() || root_tree.direct_files.len() > 1)
        {
            // Single "main" folder with nested subfolders or multiple individual files:
            // promote direct child folders to depth 0, put loose direct files in standalone_files,
            // and record single_root_folder so the UI offers a 1-click "Keep '<Root>' in One Library Folder" option.
            let mut all_files = Vec::new();
            collect_all_files_flat(root_tree, &mut all_files);
            single_root_folder = Some(DetectedFolderNode {
                name: root_tree.name.clone(),
                path: root_tree.path.clone(),
                parent_path: None,
                depth: 0,
                is_image_folder: false,
                direct_file_count: root_tree.direct_files.len(),
                total_file_count: root_tree.total_file_count,
                has_child_folders: !root_tree.children.is_empty(),
                direct_files: root_tree.direct_files.clone(),
                suggested_category_slug: suggest_category_for_name_and_files(
                    &root_tree.name,
                    &all_files,
                    categories,
                ),
            });

            standalone_files.extend(root_tree.direct_files.iter().cloned());
            for child in &root_tree.children {
                flatten_folder_tree(child, None, 0, categories, &mut folders);
            }
        } else {
            flatten_folder_tree(root_tree, None, 0, categories, &mut folders);
        }
    } else {
        for tree in &folder_trees {
            flatten_folder_tree(tree, None, 0, categories, &mut folders);
        }
    }

    standalone_files.sort_by(|a, b| natural_cmp(&a.name, &b.name));

    let total_viewable_files = folders.iter().map(|f| f.direct_file_count).sum::<usize>()
        + standalone_files.len();

    let needs_folder_assignment_popup = single_root_folder.is_some()
        || folders.len() > 1
        || standalone_files.len() > 1
        || (!folders.is_empty() && !standalone_files.is_empty());

    Ok(SelectionInspectionResult {
        folders,
        standalone_files,
        single_root_folder,
        total_viewable_files,
        needs_folder_assignment_popup,
    })
}

fn resolve_or_create_category(
    paths: &PortablePaths,
    conn: &Connection,
    category_slug: Option<&str>,
    create_category_name: Option<&str>,
) -> Result<Option<(String, String)>, String> {
    if let Some(new_name) = create_category_name.map(str::trim).filter(|s| !s.is_empty()) {
        // Reuse existing category if one already matches name/folder_name/slug.
        let existing: Option<(String, String)> = conn
            .query_row(
                "SELECT slug, folder_name FROM categories
                 WHERE LOWER(name) = LOWER(?1) OR LOWER(folder_name) = LOWER(?1) OR LOWER(slug) = LOWER(?1)
                 LIMIT 1",
                params![new_name],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(found) = existing {
            return Ok(Some(found));
        }
        let created = create_custom_category_folder(paths, conn, new_name)
            .map_err(|e| e.to_string())?;
        return Ok(Some((created.slug, created.folder_name)));
    }

    if let Some(slug) = category_slug.map(str::trim).filter(|s| !s.is_empty()) {
        let existing: Option<(String, String)> = conn
            .query_row(
                "SELECT slug, folder_name FROM categories
                 WHERE slug = ?1 OR folder_name = ?1
                 LIMIT 1",
                params![slug],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(found) = existing {
            return Ok(Some(found));
        }
        return Err(format!("Library folder '{slug}' not found."));
    }

    Ok(None)
}

#[tauri::command]
pub async fn link_library_items_batch(
    state: State<'_, AppState>,
    items: Vec<LinkLibraryItemInput>,
) -> Result<BatchLinkResult, String> {
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let (created_ids, skipped) = {
            let conn = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            let mut created_ids: Vec<i64> = Vec::new();
            let mut skipped: Vec<ImportedFileResult> = Vec::new();

            for item in &items {
                let trimmed = item.path.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let pb = std::path::PathBuf::from(trimmed);
                let mode = item.mode.trim();

                if mode == "file" {
                    if !pb.is_file() {
                        skipped.push(ImportedFileResult {
                            source_path: trimmed.to_string(),
                            relative_path: String::new(),
                            skipped_reason: Some("file does not exist".to_string()),
                        });
                        continue;
                    }
                    let ext = pb.extension().and_then(|e| e.to_str()).unwrap_or("");
                    if crate::formats::FormatKind::from_extension(ext).is_none() {
                        skipped.push(ImportedFileResult {
                            source_path: trimmed.to_string(),
                            relative_path: String::new(),
                            skipped_reason: Some(format!("unsupported file format: .{ext}")),
                        });
                        continue;
                    }
                } else if !pb.is_dir() {
                    skipped.push(ImportedFileResult {
                        source_path: trimmed.to_string(),
                        relative_path: String::new(),
                        skipped_reason: Some("folder does not exist".to_string()),
                    });
                    continue;
                }

                let clean_path = clean_display_path(&pb);
                let display_label = item
                    .label
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| pb.file_name().and_then(|n| n.to_str()).map(str::to_string))
                    .unwrap_or_else(|| clean_path.clone());

                let effective_slug = if mode == "root" {
                    None
                } else {
                    match resolve_or_create_category(
                        &paths,
                        &conn,
                        item.category_slug.as_deref(),
                        item.create_category_name.as_deref(),
                    ) {
                        Ok(opt) => opt.map(|(s, _)| s),
                        Err(err) => {
                            skipped.push(ImportedFileResult {
                                source_path: trimmed.to_string(),
                                relative_path: String::new(),
                                skipped_reason: Some(err),
                            });
                            continue;
                        }
                    }
                };

                match crate::db::add_library_source(
                    &conn,
                    &display_label,
                    &clean_path,
                    mode,
                    effective_slug.as_deref(),
                ) {
                    Ok(created) => created_ids.push(created.id),
                    Err(err) => skipped.push(ImportedFileResult {
                        source_path: trimmed.to_string(),
                        relative_path: String::new(),
                        skipped_reason: Some(err),
                    }),
                }
            }
            (created_ids, skipped)
        };

        let scan = scan_library_with_mutex(&paths, &db).map_err(|e| e.to_string())?;

        let created_sources = {
            let conn = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            let mut created_sources = Vec::with_capacity(created_ids.len());
            for sid in created_ids {
                if let Ok(Some(dto)) = crate::db::get_library_source(&conn, sid) {
                    created_sources.push(dto);
                }
            }
            created_sources
        };

        crate::logging::info(&format!(
            "Batch linked {} source(s) ({} skipped); scan added={}",
            created_sources.len(),
            skipped.len(),
            scan.added
        ));

        Ok(BatchLinkResult {
            created_sources,
            skipped,
            scan,
        })
    })
    .await
    .map_err(|e| format!("batch link task failed: {e}"))?
}

pub fn link_library_items_batch_inner(
    paths: &PortablePaths,
    conn: &Connection,
    items: &[LinkLibraryItemInput],
) -> Result<BatchLinkResult, String> {
    let mut created_ids: Vec<i64> = Vec::new();
    let mut skipped: Vec<ImportedFileResult> = Vec::new();

    for item in items {
        let trimmed = item.path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pb = std::path::PathBuf::from(trimmed);
        let mode = item.mode.trim();

        if mode == "file" {
            if !pb.is_file() {
                skipped.push(ImportedFileResult {
                    source_path: trimmed.to_string(),
                    relative_path: String::new(),
                    skipped_reason: Some("file does not exist".to_string()),
                });
                continue;
            }
            let ext = pb.extension().and_then(|e| e.to_str()).unwrap_or("");
            if crate::formats::FormatKind::from_extension(ext).is_none() {
                skipped.push(ImportedFileResult {
                    source_path: trimmed.to_string(),
                    relative_path: String::new(),
                    skipped_reason: Some(format!("unsupported file format: .{ext}")),
                });
                continue;
            }
        } else if !pb.is_dir() {
            skipped.push(ImportedFileResult {
                source_path: trimmed.to_string(),
                relative_path: String::new(),
                skipped_reason: Some("folder does not exist".to_string()),
            });
            continue;
        }

        let clean_path = clean_display_path(&pb);
        let display_label = item
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| pb.file_name().and_then(|n| n.to_str()).map(str::to_string))
            .unwrap_or_else(|| clean_path.clone());

        let effective_slug = if mode == "root" {
            None
        } else {
            resolve_or_create_category(
                paths,
                conn,
                item.category_slug.as_deref(),
                item.create_category_name.as_deref(),
            )?
            .map(|(slug, _)| slug)
        };

        match crate::db::add_library_source(
            conn,
            &display_label,
            &clean_path,
            mode,
            effective_slug.as_deref(),
        ) {
            Ok(created) => {
                created_ids.push(created.id);
            }
            Err(err) => {
                skipped.push(ImportedFileResult {
                    source_path: trimmed.to_string(),
                    relative_path: String::new(),
                    skipped_reason: Some(err),
                });
            }
        }
    }

    let scan = run_scan(paths, conn).map_err(|e| e.to_string())?;

    let mut created_sources = Vec::with_capacity(created_ids.len());
    for sid in created_ids {
        if let Ok(Some(dto)) = crate::db::get_library_source(conn, sid) {
            created_sources.push(dto);
        }
    }

    crate::logging::info(&format!(
        "Batch linked {} source(s) ({} skipped); scan added={}",
        created_sources.len(),
        skipped.len(),
        scan.added
    ));

    Ok(BatchLinkResult {
        created_sources,
        skipped,
        scan,
    })
}

fn copy_dir_viewable_recursive(
    paths: &PortablePaths,
    conn: &Connection,
    src_dir: &std::path::Path,
    category_folder: &str,
    current_series: Option<&str>,
    imported: &mut Vec<ImportedFileResult>,
    skipped: &mut Vec<ImportedFileResult>,
) -> Result<(), String> {
    if crate::library::scanner::is_image_chapter_folder(src_dir) {
        let res = import_files_to_library(
            paths,
            conn,
            &[src_dir.to_string_lossy().into_owned()],
            category_folder,
            current_series,
        )
        .map_err(|e| e.to_string())?;
        imported.extend(res.imported);
        skipped.extend(res.skipped);
        return Ok(());
    }

    let Ok(entries) = std::fs::read_dir(src_dir) else {
        return Ok(());
    };

    let mut file_paths = Vec::new();
    let mut subdirs = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        if crate::library::scanner::is_hidden(&p) {
            continue;
        }
        if p.is_file() {
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
            if crate::formats::FormatKind::from_extension(ext).is_some() {
                file_paths.push(p.to_string_lossy().into_owned());
            }
        } else if p.is_dir() {
            subdirs.push(p);
        }
    }

    if !file_paths.is_empty() {
        let res = import_files_to_library(paths, conn, &file_paths, category_folder, current_series)
            .map_err(|e| e.to_string())?;
        imported.extend(res.imported);
        skipped.extend(res.skipped);
    }

    for sub in subdirs {
        if crate::library::scanner::is_image_chapter_folder(&sub) {
            let res = import_files_to_library(
                paths,
                conn,
                &[sub.to_string_lossy().into_owned()],
                category_folder,
                current_series,
            )
            .map_err(|e| e.to_string())?;
            imported.extend(res.imported);
            skipped.extend(res.skipped);
        } else {
            let next_series = match current_series {
                Some(existing) => Some(existing.to_string()),
                None => sub.file_name().and_then(|n| n.to_str()).map(str::to_string),
            };
            copy_dir_viewable_recursive(
                paths,
                conn,
                &sub,
                category_folder,
                next_series.as_deref(),
                imported,
                skipped,
            )?;
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn copy_library_items_batch(
    state: State<'_, AppState>,
    items: Vec<CopyLibraryItemInput>,
) -> Result<BatchCopyResult, String> {
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let (imported, skipped) = {
            let conn = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            let mut imported = Vec::new();
            let mut skipped = Vec::new();

            for item in &items {
                let trimmed = item.path.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let pb = std::path::PathBuf::from(trimmed);
                if !pb.exists() {
                    skipped.push(ImportedFileResult {
                        source_path: trimmed.to_string(),
                        relative_path: String::new(),
                        skipped_reason: Some("source path does not exist".to_string()),
                    });
                    continue;
                }

                let Some((_slug, folder_name)) = resolve_or_create_category(
                    &paths,
                    &conn,
                    item.category_slug.as_deref(),
                    item.create_category_name.as_deref(),
                )? else {
                    skipped.push(ImportedFileResult {
                        source_path: trimmed.to_string(),
                        relative_path: String::new(),
                        skipped_reason: Some("no target library folder specified".to_string()),
                    });
                    continue;
                };

                if pb.is_file() {
                    let res = import_files_to_library(
                        &paths,
                        &conn,
                        &[trimmed.to_string()],
                        &folder_name,
                        item.series_name.as_deref(),
                    )
                    .map_err(|e| e.to_string())?;
                    imported.extend(res.imported);
                    skipped.extend(res.skipped);
                } else if pb.is_dir() {
                    copy_dir_viewable_recursive(
                        &paths,
                        &conn,
                        &pb,
                        &folder_name,
                        item.series_name.as_deref(),
                        &mut imported,
                        &mut skipped,
                    )?;
                }
            }
            (imported, skipped)
        };

        let scan = scan_library_with_mutex(&paths, &db).map_err(|e| e.to_string())?;

        for item in &imported {
            let row: Option<(i64, String, i64)> = {
                let conn = db
                    .lock()
                    .map_err(|_| "database lock poisoned".to_string())?;
                conn.query_row(
                    "SELECT id, format, is_folder FROM books WHERE relative_path = ?1",
                    params![item.relative_path],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?
            };

            if let Some((book_id, format, is_folder_int)) = row {
                if let Ok(abs_path) = paths.resolve_library_path(&item.relative_path) {
                    if let Err(err) = enrich_book_metadata_and_cover_with_mutex(
                        &paths,
                        &db,
                        book_id,
                        &abs_path,
                        &format,
                        is_folder_int != 0,
                    ) {
                        logging::warn(&format!(
                            "Metadata/cover enrichment skipped for {}: {}",
                            item.relative_path, err
                        ));
                    }
                }
            }
        }

        Ok(BatchCopyResult {
            imported,
            skipped,
            scan,
        })
    })
    .await
    .map_err(|e| format!("batch copy task failed: {e}"))?
}

pub fn copy_library_items_batch_inner(
    paths: &PortablePaths,
    conn: &Connection,
    items: &[CopyLibraryItemInput],
) -> Result<BatchCopyResult, String> {
    let mut imported = Vec::new();
    let mut skipped = Vec::new();

    for item in items {
        let trimmed = item.path.trim();
        if trimmed.is_empty() {
            continue;
        }
        let pb = std::path::PathBuf::from(trimmed);
        if !pb.exists() {
            skipped.push(ImportedFileResult {
                source_path: trimmed.to_string(),
                relative_path: String::new(),
                skipped_reason: Some("source path does not exist".to_string()),
            });
            continue;
        }

        let Some((_slug, folder_name)) = resolve_or_create_category(
            paths,
            conn,
            item.category_slug.as_deref(),
            item.create_category_name.as_deref(),
        )? else {
            skipped.push(ImportedFileResult {
                source_path: trimmed.to_string(),
                relative_path: String::new(),
                skipped_reason: Some("no target library folder specified".to_string()),
            });
            continue;
        };

        if pb.is_file() {
            let res = import_files_to_library(
                paths,
                conn,
                &[trimmed.to_string()],
                &folder_name,
                item.series_name.as_deref(),
            )
            .map_err(|e| e.to_string())?;
            imported.extend(res.imported);
            skipped.extend(res.skipped);
        } else if pb.is_dir() {
            copy_dir_viewable_recursive(
                paths,
                conn,
                &pb,
                &folder_name,
                item.series_name.as_deref(),
                &mut imported,
                &mut skipped,
            )?;
        }
    }

    let scan = run_scan(paths, conn).map_err(|e| e.to_string())?;

    for item in &imported {
        let row: Option<(i64, String, i64)> = conn
            .query_row(
                "SELECT id, format, is_folder FROM books WHERE relative_path = ?1",
                params![item.relative_path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some((book_id, format, is_folder_int)) = row {
            if let Ok(abs_path) = paths.resolve_library_path(&item.relative_path) {
                if let Err(err) = enrich_book_metadata_and_cover(
                    paths,
                    conn,
                    book_id,
                    &abs_path,
                    &format,
                    is_folder_int != 0,
                ) {
                    logging::warn(&format!(
                        "Metadata/cover enrichment skipped for {}: {}",
                        item.relative_path, err
                    ));
                }
            }
        }
    }

    Ok(BatchCopyResult {
        imported,
        skipped,
        scan,
    })
}

#[tauri::command]
pub fn list_library_sources(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::LibrarySourceDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    crate::db::list_library_sources(&guard).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn add_library_source(
    state: State<'_, AppState>,
    path: String,
    mode: String,
    category_slug: Option<String>,
    label: Option<String>,
) -> Result<crate::db::LibrarySourceDto, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Please choose or enter a file or folder path.".to_string());
    }

    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);

    tauri::async_runtime::spawn_blocking(move || {
        let target_path = std::path::PathBuf::from(&trimmed);
        let trimmed_mode = mode.trim();

        if trimmed_mode == "file" {
            if !target_path.is_file() {
                return Err(format!("File does not exist or is not a file: {trimmed}"));
            }
            let ext = target_path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("");
            if crate::formats::FormatKind::from_extension(ext).is_none() {
                return Err(format!("Unsupported file format: .{ext}"));
            }
        } else if !target_path.is_dir() {
            return Err(format!("Folder does not exist or is not a directory: {trimmed}"));
        }

        let clean_path = clean_display_path(&target_path);

        let display_label = label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                target_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| clean_path.clone());

        let created = {
            let guard = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            crate::db::add_library_source(
                &guard,
                &display_label,
                &clean_path,
                trimmed_mode,
                category_slug.as_deref(),
            )?
        };

        let mut added_book_ids = Vec::new();
        if let Ok(summary) = scan_library_with_mutex(&paths, &db) {
            crate::logging::info(&format!(
                "Linked source '{}' ({}) scanned: total={} added={} unchanged={}",
                created.label, created.mode, summary.total, summary.added, summary.unchanged
            ));
            added_book_ids = summary.added_book_ids;
        }

        // Re-fetch so `book_count` reflects the immediate scan.
        let mut dto = {
            let guard = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            crate::db::get_library_source(&guard, created.id)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "linked source not found after scan".to_string())?
        };
        dto.added_book_ids = added_book_ids;
        Ok(dto)
    })
    .await
    .map_err(|e| format!("link source task failed: {e}"))?
}

#[tauri::command]
pub fn remove_library_source(
    state: State<'_, AppState>,
    source_id: i64,
) -> Result<(), String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let book_rows: Vec<(i64, Option<String>)> = {
        let mut stmt = guard
            .prepare("SELECT id, cover_cache_path FROM books WHERE source_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![source_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    for (bid, cover_path) in book_rows {
        crate::commands::book::evict_reflowable_cache(bid);
        crate::protocol::cache::shared_resource_cache().invalidate_book(bid);
        crate::library::importer::remove_cached_covers(
            &state.paths,
            bid,
            cover_path.as_deref(),
        );
    }

    crate::db::remove_library_source(&guard, source_id).map_err(|e| e.to_string())?;
    crate::logging::info(&format!("Unlinked library folder id={source_id} (files untouched on disk)"));
    Ok(())
}

#[tauri::command]
pub async fn toggle_library_source(
    state: State<'_, AppState>,
    source_id: i64,
    enabled: bool,
) -> Result<crate::db::LibrarySourceDto, String> {
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || {
        let updated = {
            let guard = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            let updated = crate::db::toggle_library_source(&guard, source_id, enabled)?;
            if !enabled {
                let book_ids: Vec<i64> = {
                    let mut stmt = guard
                        .prepare("SELECT id FROM books WHERE source_id = ?1")
                        .map_err(|e| e.to_string())?;
                    let rows = stmt
                        .query_map(params![source_id], |r| r.get(0))
                        .map_err(|e| e.to_string())?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|e| e.to_string())?;
                    rows
                };
                guard
                    .execute(
                        "UPDATE books SET missing = 1 WHERE source_id = ?1",
                        params![source_id],
                    )
                    .map_err(|e| e.to_string())?;
                for bid in book_ids {
                    crate::commands::book::evict_reflowable_cache(bid);
                    crate::protocol::cache::shared_resource_cache().invalidate_book(bid);
                }
            }
            updated
        };
        let mut added_book_ids = Vec::new();
        if let Ok(summary) = scan_library_with_mutex(&paths, &db) {
            if enabled {
                added_book_ids = summary.added_book_ids;
            }
        }
        let mut dto = {
            let guard = db
                .lock()
                .map_err(|_| "database lock poisoned".to_string())?;
            crate::db::get_library_source(&guard, updated.id)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "linked folder not found".to_string())?
        };
        dto.added_book_ids = added_book_ids;
        Ok(dto)
    })
    .await
    .map_err(|e| format!("toggle folder task failed: {e}"))?
}

fn compare_series_books(a: &BookListItem, b: &BookListItem) -> std::cmp::Ordering {
    match (a.volume_number, b.volume_number) {
        (Some(av), Some(bv)) => av
            .total_cmp(&bv)
            .then_with(|| natural_cmp(&a.title, &b.title))
            .then_with(|| a.id.cmp(&b.id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => natural_cmp(&a.title, &b.title).then_with(|| a.id.cmp(&b.id)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{list_books, open_and_migrate, upsert_scanned_book, BookListQuery, ScannedBookInput};
    use image::ImageFormat;
    use std::io::Cursor;

    #[test]
    fn metadata_update_syncs_fts_tags_series_and_cover() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        let (id1, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Vol 10".to_string(),
                author: None,
                series_name: Some("Olive Saga".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Olive Saga/Vol 10.cbz".to_string(),
                is_folder: false,
                file_size: 1000,
                content_hash: "h10".to_string(),
            },
        )
        .expect("insert vol 10");

        let (id2, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Vol 2".to_string(),
                author: None,
                series_name: Some("Olive Saga".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Olive Saga/Vol 2.cbz".to_string(),
                is_folder: false,
                file_size: 1000,
                content_hash: "h2".to_string(),
            },
        )
        .expect("insert vol 2");

        let updated = update_book_metadata_inner(
            &conn,
            id2,
            "Vol 2: The Quiet Garden",
            Some("M. Sato"),
            Some("Olive Saga"),
            Some(2.0),
            Some("manga"),
            Some("reading"),
            Some(&["Slice of Life".to_string(), "Cozy".to_string()]),
        )
        .expect("update metadata");
        assert_eq!(updated.title, "Vol 2: The Quiet Garden");
        assert_eq!(updated.volume_number, Some(2.0));

        // FTS5 should now find the book by its newly assigned tag.
        let hits = list_books(
            &conn,
            &BookListQuery {
                search: Some("Cozy".to_string()),
                ..Default::default()
            },
        )
        .expect("fts tag search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, id2);

        // Series ordering places Vol 2 before Vol 10, and get_next_in_series finds Vol 10.
        let series = list_series_inner(&conn, Some("manga")).expect("list series");
        assert_eq!(series.len(), 1);
        let series_books = list_series_books_inner(&conn, series[0].id).expect("series books");
        assert_eq!(series_books[0].id, id2);
        assert_eq!(series_books[1].id, id1);

        let next = get_next_in_series_inner(&conn, id2).expect("next in series");
        assert_eq!(next.map(|b| b.id), Some(id1));
        assert!(get_next_in_series_inner(&conn, id1).expect("no next").is_none());

        let prev = get_prev_in_series_inner(&conn, id1).expect("prev in series");
        assert_eq!(prev.map(|b| b.id), Some(id2));
        assert!(get_prev_in_series_inner(&conn, id2).expect("no prev").is_none());

        // Cover upload via base64 data URL resizes and writes PNG thumbnail.
        let img = image::RgbaImage::from_pixel(500, 750, image::Rgba([79, 98, 60, 255]));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .expect("png");
        let b64 = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(cursor.into_inner())
        );

        let cache_name = update_book_cover_inner(&paths, &conn, id2, &b64).expect("update cover");
        assert_eq!(cache_name, format!("{id2}.png"));
        let thumb = image::open(paths.covers_dir.join(&cache_name)).expect("open thumb");
        assert_eq!(thumb.width(), 420);
        assert_eq!(thumb.height(), 630);

        // Custom shelf CRUD.
        let shelf = create_shelf_inner(&conn, "Favorites", Some("Cozy reads")).expect("shelf");
        assert!(toggle_book_shelf_inner(&conn, shelf.id, id2).expect("add to shelf"));
        let shelf_books = list_shelf_books_inner(&conn, shelf.id).expect("shelf books");
        assert_eq!(shelf_books.len(), 1);
        assert_eq!(shelf_books[0].id, id2);
        let listed = list_shelves_inner(&conn).expect("list shelves");
        assert_eq!(listed[0].book_ids, vec![id2]);
        assert!(!toggle_book_shelf_inner(&conn, shelf.id, id2).expect("remove from shelf"));
        assert!(list_shelf_books_inner(&conn, shelf.id).expect("empty shelf").is_empty());

        // Bulk set and add entire series to shelf.
        assert_eq!(set_shelf_books_inner(&conn, shelf.id, &[id1, id2]).expect("set books"), 2);
        assert_eq!(set_shelf_books_inner(&conn, shelf.id, &[id2]).expect("shrink books"), 1);
        assert_eq!(add_series_to_shelf_inner(&conn, shelf.id, series[0].id).expect("add series"), 1);
        let listed2 = list_shelves_inner(&conn).expect("list shelves 2");
        assert_eq!(listed2[0].book_count, 2);
        assert_eq!(listed2[0].book_ids.len(), 2);

        // Deleting a shelf removes only the shelf, never the books themselves.
        assert!(delete_shelf_inner(&conn, shelf.id).expect("delete shelf"));
        assert!(!delete_shelf_inner(&conn, shelf.id).expect("delete missing shelf"));
        assert!(list_shelves_inner(&conn).expect("shelves empty").is_empty());
        assert_eq!(list_books(&conn, &BookListQuery::default()).expect("books intact").len(), 2);

        // add_books_to_shelf_inner adds without duplicating.
        let shelf2 = create_shelf_inner(&conn, "Weekend", None).expect("shelf2");
        assert_eq!(add_books_to_shelf_inner(&conn, shelf2.id, &[id1, id2, id1]).expect("add bulk"), 2);
        assert_eq!(add_books_to_shelf_inner(&conn, shelf2.id, &[id1]).expect("add dup"), 0);
    }

    #[test]
    fn update_series_metadata_moves_category_renames_completes_and_merges() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        let (id1, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Dungeon Meal Vol 1".to_string(),
                author: None,
                series_name: Some("Dungeon Meal".to_string()),
                category_folder: "Light Novels".to_string(),
                format: "cbz".to_string(),
                relative_path: "Light Novels/Dungeon Meal/01.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "dm-01".to_string(),
            },
        )
        .expect("insert 1");
        let (id2, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Dungeon Meal Vol 2".to_string(),
                author: None,
                series_name: Some("Dungeon Meal".to_string()),
                category_folder: "Light Novels".to_string(),
                format: "cbz".to_string(),
                relative_path: "Light Novels/Dungeon Meal/02.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "dm-02".to_string(),
            },
        )
        .expect("insert 2");

        let initial_series = list_series_inner(&conn, Some("light-novels")).expect("ln series");
        assert_eq!(initial_series.len(), 1);
        let sid = initial_series[0].id;

        let shelf = create_shelf_inner(&conn, "Favorites", None).expect("shelf");
        toggle_book_shelf_inner(&conn, shelf.id, id1).expect("add 1");
        let details = get_series_metadata_details_inner(&conn, sid).expect("details");
        assert_eq!(details.partial_shelf_ids, vec![shelf.id]);
        assert!(details.shelf_ids.is_empty());

        let updated = update_series_metadata_inner(
            &conn,
            sid,
            "Delicious in Dungeon",
            Some("manga"),
            Some("Ryoko Kui"),
            true,
            Some("Monsters and cooking"),
            true,
            Some("completed"),
            Some(&["Fantasy".to_string()]),
            Some(&[shelf.id]),
            None,
            None,
            false,
            None,
            false,
        )
        .expect("bulk update");

        assert_eq!(updated.name, "Delicious in Dungeon");
        assert_eq!(updated.category_slug, "manga");
        assert_eq!(updated.completed_count, 2);
        assert!((updated.average_progress - 100.0).abs() < 0.001);
        assert_eq!(updated.description.as_deref(), Some("Monsters and cooking"));

        let after_details = get_series_metadata_details_inner(&conn, updated.id).expect("after");
        assert_eq!(after_details.common_author.as_deref(), Some("Ryoko Kui"));
        assert!(!after_details.has_mixed_authors);
        assert_eq!(after_details.shelf_ids, vec![shelf.id]);
        assert!(after_details.partial_shelf_ids.is_empty());

        let books = list_series_books_inner(&conn, updated.id).expect("books");
        assert_eq!(books.len(), 2);
        assert!(books.iter().all(|b| b.category_slug == "manga" && b.reading_status == "completed"));

        // Verify FTS picked up the new series name, author, and tag.
        let hits = list_books(
            &conn,
            &BookListQuery {
                search: Some("Fantasy".to_string()),
                ..Default::default()
            },
        )
        .expect("fts fantasy");
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().any(|b| b.id == id1) && hits.iter().any(|b| b.id == id2));

        // Create a second series in Manga and merge the first series into it.
        let (_id3, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Delicious in Dungeon Vol 3".to_string(),
                author: Some("Ryoko Kui".to_string()),
                series_name: Some("Target Merge".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Target Merge/03.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "dm-03".to_string(),
            },
        )
        .expect("insert 3");
        let target_id: i64 = conn
            .query_row("SELECT id FROM series WHERE name = 'Target Merge'", [], |r| r.get(0))
            .expect("target id");

        let merged = update_series_metadata_inner(
            &conn,
            updated.id,
            "Target Merge",
            Some("manga"),
            None,
            false,
            None,
            false,
            None,
            None,
            None,
            None,
            None,
            false,
            None,
            false,
        )
        .expect("merge");
        assert_eq!(merged.id, target_id);
        assert_eq!(merged.book_count, 3);
        let old_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM series WHERE id = ?1", params![updated.id], |r| r.get(0))
            .expect("old gone");
        assert_eq!(old_count, 0);
    }

    #[test]
    fn series_cover_defaults_to_first_chapter_naturally_and_supports_override() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // Insert Chapter 10 before Chapter 2 with NULL volume_number so lexicographic sort would fail.
        let (ch10_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Chapter 10".to_string(),
                author: None,
                series_name: Some("Dungeon".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Dungeon/ch10.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "cov-10".to_string(),
            },
        )
        .expect("insert ch10");
        let (ch2_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Chapter 2".to_string(),
                author: None,
                series_name: Some("Dungeon".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Dungeon/ch2.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "cov-2".to_string(),
            },
        )
        .expect("insert ch2");
        let (other_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Other Series Vol 1".to_string(),
                author: None,
                series_name: Some("Other".to_string()),
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Other/v1.cbz".to_string(),
                is_folder: false,
                file_size: 100,
                content_hash: "cov-other".to_string(),
            },
        )
        .expect("insert other");

        // Give all three a cached cover path marker so cover resolution prefers covers.
        conn.execute(
            "UPDATE books SET cover_cache_path = id || '.png'",
            [],
        )
        .expect("mark covers");

        let series_list = list_series_inner(&conn, Some("manga")).expect("list series");
        let dungeon = series_list
            .iter()
            .find(|s| s.name == "Dungeon")
            .expect("dungeon series");

        // Natural order puts Chapter 2 before Chapter 10 as the default cover.
        assert_eq!(dungeon.cover_book_id, Some(ch2_id));
        assert_eq!(dungeon.custom_cover_book_id, None);

        // Selecting Chapter 10 as custom thumbnail persists and overrides default.
        let overridden = set_series_cover_book_inner(&conn, dungeon.id, Some(ch10_id))
            .expect("set custom cover");
        assert_eq!(overridden.cover_book_id, Some(ch10_id));
        assert_eq!(overridden.custom_cover_book_id, Some(ch10_id));

        // Rejects a book belonging to another series.
        assert!(set_series_cover_book_inner(&conn, dungeon.id, Some(other_id)).is_err());

        // Resetting to None restores Auto (first chapter: Chapter 2).
        let reset = set_series_cover_book_inner(&conn, dungeon.id, None).expect("reset cover");
        assert_eq!(reset.cover_book_id, Some(ch2_id));
        assert_eq!(reset.custom_cover_book_id, None);
        assert!(reset.custom_cover_book_ids.is_empty());

        // Multi-select stores multiple chapters in natural order and rejects foreign books.
        let multi = set_series_cover_books_inner(&conn, dungeon.id, &[ch10_id, ch2_id, ch10_id])
            .expect("set multiple covers");
        assert_eq!(multi.custom_cover_book_ids, vec![ch2_id, ch10_id]);
        assert_eq!(multi.custom_cover_book_id, Some(ch2_id));
        assert!(set_series_cover_books_inner(&conn, dungeon.id, &[ch2_id, other_id]).is_err());

        // Clearing multi-select restores Auto.
        let cleared = set_series_cover_books_inner(&conn, dungeon.id, &[]).expect("clear covers");
        assert!(cleared.custom_cover_book_ids.is_empty());
        assert_eq!(cleared.cover_book_id, Some(ch2_id));
    }

    #[test]
    fn category_edit_icon_and_safe_custom_delete() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // Editing default category updates display name and icon, keeps folder_name, and refuses delete.
        let cats = crate::db::list_categories_with_counts(&conn).expect("cats");
        let books_cat = cats.iter().find(|c| c.slug == "books").expect("books cat");
        let updated_default = update_category_inner(&conn, books_cat.id, "Novels", Some("sparkles"))
            .expect("edit default");
        assert_eq!(updated_default.name, "Novels");
        assert_eq!(updated_default.icon.as_deref(), Some("sparkles"));
        assert_eq!(updated_default.folder_name, "Books");
        assert!(delete_custom_category_inner(&paths, &conn, books_cat.id).is_err());

        // Custom category with a portable file moves file safely to Books when deleted.
        let custom = create_custom_category_folder(&paths, &conn, "Zines").expect("create custom");
        let custom_file = paths.library_dir.join("Zines").join("Issue 1.epub");
        std::fs::write(&custom_file, b"zine bytes").expect("write zine");
        let (bid, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Issue 1".to_string(),
                author: None,
                series_name: None,
                category_folder: "Zines".to_string(),
                format: "epub".to_string(),
                relative_path: "Zines/Issue 1.epub".to_string(),
                is_folder: false,
                file_size: 10,
                content_hash: "hzine".to_string(),
            },
        )
        .expect("insert zine");

        let del = delete_custom_category_inner(&paths, &conn, custom.id).expect("delete custom");
        assert_eq!(del.moved_books_count, 1);
        assert!(paths.library_dir.join("Books").join("Issue 1.epub").is_file());
        assert!(!paths.library_dir.join("Zines").exists());
        let moved = fetch_book_item(&conn, bid).expect("moved book");
        assert_eq!(moved.category_slug, "books");
    }

    #[test]
    fn inspect_and_batch_link_handle_nested_folders_and_multiple_files() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");
        let cats = crate::db::list_categories_with_counts(&conn).expect("cats");

        let main_dir = tmp.path().join("MainLibrary");
        let manga_dir = main_dir.join("Manga");
        let series_dir = manga_dir.join("One Piece");
        let ch_img_dir = series_dir.join("Ch 01");
        let novels_dir = main_dir.join("My Novels");
        let flat_single_dir = tmp.path().join("FlatSingle");
        let flat_multi_dir = tmp.path().join("FlatMulti");

        std::fs::create_dir_all(&ch_img_dir).expect("ch img dir");
        std::fs::create_dir_all(&novels_dir).expect("novels dir");
        std::fs::create_dir_all(&flat_single_dir).expect("flat single dir");
        std::fs::create_dir_all(&flat_multi_dir).expect("flat multi dir");

        let loose_file = main_dir.join("Guide.pdf");
        let vol_cbz = series_dir.join("Vol 01.cbz");
        let novel_epub = novels_dir.join("Story.epub");
        let flat_txt = flat_single_dir.join("Notes.txt");

        std::fs::write(&loose_file, b"pdf bytes").expect("pdf");
        std::fs::write(&vol_cbz, b"cbz bytes").expect("cbz");
        std::fs::write(ch_img_dir.join("001.png"), b"png1").expect("png1");
        std::fs::write(&novel_epub, b"epub bytes").expect("epub");
        std::fs::write(&flat_txt, b"txt bytes").expect("txt");
        std::fs::write(flat_multi_dir.join("Dune.epub"), b"epub1").expect("dune");
        std::fs::write(flat_multi_dir.join("Manual.pdf"), b"pdf1").expect("manual");

        // 1. inspect single file -> no popup
        let single_file_res =
            inspect_import_selection_inner(&[novel_epub.to_string_lossy().into_owned()], &cats)
                .expect("inspect single file");
        assert!(!single_file_res.needs_folder_assignment_popup);
        assert_eq!(single_file_res.standalone_files.len(), 1);
        assert!(single_file_res.folders.is_empty());

        // 2. inspect flat folder with 1 file -> no popup
        let flat_res =
            inspect_import_selection_inner(&[flat_single_dir.to_string_lossy().into_owned()], &cats)
                .expect("inspect flat dir");
        assert!(!flat_res.needs_folder_assignment_popup);
        assert_eq!(flat_res.folders.len(), 1);
        assert_eq!(flat_res.folders[0].direct_file_count, 1);

        // 3. inspect flat folder with 2+ files -> popup asks where each file should go
        let flat_multi_res =
            inspect_import_selection_inner(&[flat_multi_dir.to_string_lossy().into_owned()], &cats)
                .expect("inspect flat multi dir");
        assert!(flat_multi_res.needs_folder_assignment_popup);
        assert!(flat_multi_res.single_root_folder.is_some());
        assert!(flat_multi_res.folders.is_empty());
        assert_eq!(flat_multi_res.standalone_files.len(), 2);

        // 4. inspect main folder with nested subfolders + loose file + image chapter folder -> popup!
        let main_res =
            inspect_import_selection_inner(&[main_dir.to_string_lossy().into_owned()], &cats)
                .expect("inspect main dir");
        assert!(main_res.needs_folder_assignment_popup);
        assert!(main_res.single_root_folder.is_some());
        assert_eq!(main_res.standalone_files.len(), 1);
        assert_eq!(main_res.standalone_files[0].name, "Guide.pdf");

        let manga_node = main_res.folders.iter().find(|f| f.name == "Manga").expect("manga node");
        assert_eq!(manga_node.depth, 0);
        assert_eq!(manga_node.suggested_category_slug.as_deref(), Some("manga"));
        let op_node = main_res.folders.iter().find(|f| f.name == "One Piece").expect("one piece node");
        assert_eq!(op_node.depth, 1);
        assert_eq!(op_node.direct_files.len(), 2, "Vol 01.cbz + image chapter folder Ch 01");
        assert!(op_node.direct_files.iter().any(|f| f.is_image_folder && f.name == "Ch 01"));

        // 5. Batch link with mixed file, existing folder, and newly created custom category in one scan.
        let batch = link_library_items_batch_inner(
            &paths,
            &conn,
            &[
                LinkLibraryItemInput {
                    path: manga_dir.to_string_lossy().into_owned(),
                    mode: "category".to_string(),
                    category_slug: Some("manga".to_string()),
                    create_category_name: None,
                    label: Some("Manga".to_string()),
                },
                LinkLibraryItemInput {
                    path: novels_dir.to_string_lossy().into_owned(),
                    mode: "category".to_string(),
                    category_slug: None,
                    create_category_name: Some("Reading List".to_string()),
                    label: Some("My Novels".to_string()),
                },
                LinkLibraryItemInput {
                    path: loose_file.to_string_lossy().into_owned(),
                    mode: "file".to_string(),
                    category_slug: Some("documents".to_string()),
                    create_category_name: None,
                    label: Some("Guide.pdf".to_string()),
                },
            ],
        )
        .expect("batch link");
        assert_eq!(batch.created_sources.len(), 3);
        assert!(batch.skipped.is_empty());
        assert_eq!(batch.scan.added, 4);

        let updated_cats = crate::db::list_categories_with_counts(&conn).expect("cats after");
        assert!(updated_cats.iter().any(|c| c.name == "Reading List"));
    }
}
