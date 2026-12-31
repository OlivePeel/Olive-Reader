use crate::db::{
    ensure_category, get_book_scan_fingerprint, list_library_sources,
    mark_missing_for_source_except, upsert_scanned_book_with_source, ScannedBookInput,
    UpsertOutcome,
};
use crate::formats::FormatKind;
use crate::logging;
use crate::portable::{to_relative_under_root, PortablePaths};
use rusqlite::Connection;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use thiserror::Error;
use walkdir::WalkDir;

const HASH_SAMPLE_BYTES: u64 = 64 * 1024;
const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif"];

#[derive(Debug, Error)]
pub enum ScanError {
    #[error("database error during scan: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("portable path error during scan: {0}")]
    Path(#[from] crate::portable::PortableError),
    #[error("database lock poisoned during scan")]
    LockPoisoned,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    pub added: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub missing: usize,
    pub total: usize,
    pub categories_found: usize,
    pub added_book_ids: Vec<i64>,
}

#[derive(Default)]
struct ScanCounters {
    added: usize,
    updated: usize,
    unchanged: usize,
    missing: usize,
    total: usize,
    categories_found: usize,
    added_book_ids: Vec<i64>,
}

/// Normalize a filesystem path into a canonical forward-slash key for
/// nested-source containment checks (lowercased on Windows).
pub(crate) fn normalize_path_key(path: &Path) -> String {
    let raw = path
        .canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let forward = stripped.replace('\\', "/");
    let trimmed = forward.trim_end_matches('/');
    if cfg!(target_os = "windows") {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

/// Recursively scan `<PortableRoot>/library/` AND every enabled linked external
/// folder or file in `library_sources` (without moving or modifying any user files).
pub fn scan_library(paths: &PortablePaths, conn: &Connection) -> Result<ScanSummary, ScanError> {
    let mut counters = ScanCounters::default();

    let sources = list_library_sources(conn)?;
    // Include both enabled and disabled sources so disabling a nested child source
    // never causes its enabled parent source to re-index it as duplicates.
    let all_source_keys: Vec<String> = sources
        .iter()
        .map(|s| normalize_path_key(Path::new(&s.root_path)))
        .collect();

    // 1. Always scan the built-in portable `./library/` folder.
    scan_root_tree(
        paths,
        conn,
        None,
        &paths.library_dir,
        "root",
        None,
        &all_source_keys,
        &mut counters,
    )?;

    // 2. Scan each enabled linked external folder or file.
    for source in sources {
        if !source.enabled {
            continue;
        }
        let source_root = Path::new(&source.root_path);
        if source.mode == "file" {
            if !source_root.is_file() {
                logging::warn(&format!(
                    "Skipping unavailable linked file '{}' ({})",
                    source.label, source.root_path
                ));
                continue;
            }
            scan_single_linked_file(
                paths,
                conn,
                source.id,
                source_root,
                source.category_folder.as_deref().unwrap_or("Books"),
                &mut counters,
            )?;
            continue;
        }

        if !source_root.is_dir() {
            logging::warn(&format!(
                "Skipping unavailable linked folder '{}' ({})",
                source.label, source.root_path
            ));
            continue;
        }
        let forced_category = if source.mode == "category" {
            source.category_folder.as_deref()
        } else {
            None
        };
        scan_root_tree(
            paths,
            conn,
            Some(source.id),
            source_root,
            &source.mode,
            forced_category,
            &all_source_keys,
            &mut counters,
        )?;
    }

    Ok(ScanSummary {
        added: counters.added,
        updated: counters.updated,
        unchanged: counters.unchanged,
        missing: counters.missing,
        total: counters.total,
        categories_found: counters.categories_found,
        added_book_ids: counters.added_book_ids,
    })
}

/// Lock-friendly variant of `scan_library` that performs directory traversal, fingerprinting,
/// hashing, archive metadata extraction, and cover thumbnail generation OUTSIDE the SQLite
/// mutex, locking only briefly per DB read/write so UI commands stay responsive during large scans.
pub fn scan_library_with_mutex(
    paths: &PortablePaths,
    db: &Mutex<Connection>,
) -> Result<ScanSummary, ScanError> {
    let mut counters = ScanCounters::default();

    let sources = {
        let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
        list_library_sources(&guard)?
    };
    let all_source_keys: Vec<String> = sources
        .iter()
        .map(|s| normalize_path_key(Path::new(&s.root_path)))
        .collect();

    // 1. Built-in portable `./library/` folder.
    scan_root_tree_with_mutex(
        paths,
        db,
        None,
        &paths.library_dir,
        "root",
        None,
        &all_source_keys,
        &mut counters,
    )?;

    // 2. Enabled linked external folders and files.
    for source in sources {
        if !source.enabled {
            continue;
        }
        let source_root = Path::new(&source.root_path);
        if source.mode == "file" {
            if !source_root.is_file() {
                logging::warn(&format!(
                    "Skipping unavailable linked file '{}' ({})",
                    source.label, source.root_path
                ));
                continue;
            }
            scan_single_linked_file_with_mutex(
                paths,
                db,
                source.id,
                source_root,
                source.category_folder.as_deref().unwrap_or("Books"),
                &mut counters,
            )?;
            continue;
        }

        if !source_root.is_dir() {
            logging::warn(&format!(
                "Skipping unavailable linked folder '{}' ({})",
                source.label, source.root_path
            ));
            continue;
        }
        let forced_category = if source.mode == "category" {
            source.category_folder.as_deref()
        } else {
            None
        };
        scan_root_tree_with_mutex(
            paths,
            db,
            Some(source.id),
            source_root,
            &source.mode,
            forced_category,
            &all_source_keys,
            &mut counters,
        )?;
    }

    Ok(ScanSummary {
        added: counters.added,
        updated: counters.updated,
        unchanged: counters.unchanged,
        missing: counters.missing,
        total: counters.total,
        categories_found: counters.categories_found,
        added_book_ids: counters.added_book_ids,
    })
}

fn scan_single_linked_file_with_mutex(
    paths: &PortablePaths,
    db: &Mutex<Connection>,
    source_id: i64,
    file_path: &Path,
    category_folder: &str,
    counters: &mut ScanCounters,
) -> Result<(), ScanError> {
    let Some(ext) = file_path.extension().and_then(|e| e.to_str()) else {
        return Ok(());
    };
    let Some(format) = FormatKind::from_extension(ext) else {
        logging::warn(&format!(
            "Skipping unsupported linked file format: {}",
            file_path.display()
        ));
        return Ok(());
    };
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book");
    let stored_rel = format!("linked/{source_id}/{file_name}");
    let (file_size, mtime_ms) = file_fingerprint(file_path);

    let unchanged_hit = {
        let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
        if let Some((_id, old_size, old_mtime, old_missing, old_cover, _old_series_id)) =
            get_book_scan_fingerprint(&guard, &stored_rel)?
        {
            if old_missing == 0
                && old_size == file_size
                && old_mtime == mtime_ms
                && mtime_ms > 0
                && has_cover_on_disk(paths, &old_cover)
            {
                let _ = mark_missing_for_source_except(&guard, Some(source_id), &[stored_rel.clone()]);
                true
            } else {
                false
            }
        } else {
            false
        }
    };

    if unchanged_hit {
        counters.unchanged += 1;
        counters.total += 1;
        return Ok(());
    }

    let title = clean_title_from_stem(
        file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled"),
    );
    let (_size, content_hash) = hash_file_partial(file_path);

    let (book_id, outcome, missing) = {
        let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
        let (bid, out) = upsert_scanned_book_with_source(
            &guard,
            &ScannedBookInput {
                title,
                author: None,
                series_name: None,
                category_folder: category_folder.to_string(),
                format: format.as_str().to_string(),
                relative_path: stored_rel.clone(),
                is_folder: false,
                file_size,
                content_hash,
            },
            Some(source_id),
            mtime_ms,
        )?;
        let miss = mark_missing_for_source_except(&guard, Some(source_id), &[stored_rel])?;
        (bid, out, miss)
    };

    let _ = crate::library::metadata::enrich_book_metadata_and_cover_with_mutex(
        paths,
        db,
        book_id,
        file_path,
        format.as_str(),
        false,
    );

    match outcome {
        UpsertOutcome::Added => {
            counters.added += 1;
            counters.added_book_ids.push(book_id);
        }
        UpsertOutcome::Updated => {
            crate::commands::book::evict_reflowable_cache(book_id);
            crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
            counters.updated += 1;
        }
    }
    counters.missing += missing;
    counters.total += 1;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn scan_root_tree_with_mutex(
    paths: &PortablePaths,
    db: &Mutex<Connection>,
    source_id: Option<i64>,
    root_dir: &Path,
    mode: &str,
    forced_category: Option<&str>,
    all_source_keys: &[String],
    counters: &mut ScanCounters,
) -> Result<(), ScanError> {
    let self_key = normalize_path_key(root_dir);
    let self_prefix = format!("{self_key}/");
    let pruned_keys: Vec<&str> = all_source_keys
        .iter()
        .map(String::as_str)
        .filter(|other| *other != self_key && other.starts_with(&self_prefix))
        .collect();

    if let Some(sid) = source_id {
        if is_image_chapter_folder(root_dir) {
            let stored_rel = format!("linked/{sid}/.");
            let (file_size, mtime_ms) = folder_fingerprint(root_dir);

            let unchanged_hit = {
                let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
                if let Some((_id, old_size, old_mtime, old_missing, old_cover, _old_series_id)) =
                    get_book_scan_fingerprint(&guard, &stored_rel)?
                {
                    if old_missing == 0
                        && old_size == file_size
                        && old_mtime == mtime_ms
                        && mtime_ms > 0
                        && has_cover_on_disk(paths, &old_cover)
                    {
                        let _ = mark_missing_for_source_except(&guard, Some(sid), &[stored_rel.clone()]);
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            };

            if unchanged_hit {
                counters.unchanged += 1;
                counters.total += 1;
                return Ok(());
            }

            let title = clean_title_from_stem(
                root_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Untitled Chapter"),
            );
            let (_size, content_hash) = hash_image_folder(root_dir);
            let category_folder = forced_category.unwrap_or("Manga").to_string();

            let (book_id, outcome, missing) = {
                let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
                let (bid, out) = upsert_scanned_book_with_source(
                    &guard,
                    &ScannedBookInput {
                        title,
                        author: None,
                        series_name: None,
                        category_folder,
                        format: FormatKind::ImageFolder.as_str().to_string(),
                        relative_path: stored_rel.clone(),
                        is_folder: true,
                        file_size,
                        content_hash,
                    },
                    Some(sid),
                    mtime_ms,
                )?;
                let miss = mark_missing_for_source_except(&guard, Some(sid), &[stored_rel])?;
                (bid, out, miss)
            };

            let _ = crate::library::metadata::enrich_book_metadata_and_cover_with_mutex(
                paths,
                db,
                book_id,
                root_dir,
                FormatKind::ImageFolder.as_str(),
                true,
            );

            match outcome {
                UpsertOutcome::Added => {
                    counters.added += 1;
                    counters.added_book_ids.push(book_id);
                }
                UpsertOutcome::Updated => {
                    crate::commands::book::evict_reflowable_cache(book_id);
                    crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
                    counters.updated += 1;
                }
            }
            counters.missing += missing;
            counters.total += 1;
            return Ok(());
        }
    }

    if mode == "root" {
        let mut category_names: Vec<String> = Vec::new();
        if let Ok(entries) = fs::read_dir(root_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                        if !name.starts_with('.') {
                            let child_key = normalize_path_key(&path);
                            if pruned_keys.contains(&child_key.as_str()) {
                                continue;
                            }
                            category_names.push(name.to_string());
                        }
                    }
                }
            }
        }
        if !category_names.is_empty() {
            let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
            for name in category_names {
                ensure_category(&guard, &name)?;
                counters.categories_found += 1;
            }
        }
    }

    struct DiscoveredItem {
        path: PathBuf,
        local_rel: String,
        stored_rel: String,
        is_folder: bool,
        format: FormatKind,
    }

    let mut discovered: Vec<DiscoveredItem> = Vec::new();
    let mut seen_paths: Vec<String> = Vec::new();

    for entry in WalkDir::new(root_dir)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if is_hidden(e.path()) {
                return false;
            }
            if !pruned_keys.is_empty() {
                let key = normalize_path_key(e.path());
                if pruned_keys.contains(&key.as_str()) {
                    return false;
                }
            }
            true
        })
        .flatten()
    {
        let path = entry.path();

        if path.is_dir() {
            if is_image_chapter_folder(path) {
                let local_rel = to_relative_under_root(root_dir, path)?;
                let stored_rel = match source_id {
                    Some(sid) => format!("linked/{sid}/{local_rel}"),
                    None => local_rel.clone(),
                };
                seen_paths.push(stored_rel.clone());
                discovered.push(DiscoveredItem {
                    path: path.to_path_buf(),
                    local_rel,
                    stored_rel,
                    is_folder: true,
                    format: FormatKind::ImageFolder,
                });
            }
            continue;
        }

        if !path.is_file() {
            continue;
        }

        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        let Some(format) = FormatKind::from_extension(ext) else {
            continue;
        };

        let local_rel = to_relative_under_root(root_dir, path)?;
        let stored_rel = match source_id {
            Some(sid) => format!("linked/{sid}/{local_rel}"),
            None => local_rel.clone(),
        };
        seen_paths.push(stored_rel.clone());
        discovered.push(DiscoveredItem {
            path: path.to_path_buf(),
            local_rel,
            stored_rel,
            is_folder: false,
            format,
        });
    }

    let missing = {
        let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
        mark_missing_for_source_except(&guard, source_id, &seen_paths)?
    };
    counters.missing += missing;

    let has_nested_subfolders = discovered.iter().any(|item| item.local_rel.contains('/'));
    let root_series_fallback = infer_linked_root_series_name(
        source_id,
        root_dir,
        forced_category,
        has_nested_subfolders,
        !pruned_keys.is_empty(),
    );

    for item in discovered {
        let (file_size, mtime_ms) = if item.is_folder {
            folder_fingerprint(&item.path)
        } else {
            file_fingerprint(&item.path)
        };

        let (category_folder, series_name) = parse_hierarchy_for_mode(
            &item.local_rel,
            item.is_folder,
            forced_category,
            root_series_fallback.as_deref(),
        );

        let unchanged_hit = {
            let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
            if let Some((_id, old_size, old_mtime, old_missing, old_cover, old_series_id)) =
                get_book_scan_fingerprint(&guard, &item.stored_rel)?
            {
                old_missing == 0
                    && old_size == file_size
                    && old_mtime == mtime_ms
                    && mtime_ms > 0
                    && has_cover_on_disk(paths, &old_cover)
                    && !(old_series_id.is_none() && series_name.is_some())
            } else {
                false
            }
        };

        if unchanged_hit {
            counters.unchanged += 1;
            continue;
        }

        let title = if item.is_folder {
            clean_title_from_stem(
                item.path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Untitled Chapter"),
            )
        } else {
            clean_title_from_stem(
                item.path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Untitled"),
            )
        };
        let (_size, content_hash) = if item.is_folder {
            hash_image_folder(&item.path)
        } else {
            hash_file_partial(&item.path)
        };

        let (book_id, outcome) = {
            let guard = db.lock().map_err(|_| ScanError::LockPoisoned)?;
            upsert_scanned_book_with_source(
                &guard,
                &ScannedBookInput {
                    title,
                    author: None,
                    series_name,
                    category_folder,
                    format: item.format.as_str().to_string(),
                    relative_path: item.stored_rel,
                    is_folder: item.is_folder,
                    file_size,
                    content_hash,
                },
                source_id,
                mtime_ms,
            )?
        };

        let _ = crate::library::metadata::enrich_book_metadata_and_cover_with_mutex(
            paths,
            db,
            book_id,
            &item.path,
            item.format.as_str(),
            item.is_folder,
        );

        match outcome {
            UpsertOutcome::Added => {
                counters.added += 1;
                counters.added_book_ids.push(book_id);
            }
            UpsertOutcome::Updated => {
                crate::commands::book::evict_reflowable_cache(book_id);
                crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
                counters.updated += 1;
            }
        }
    }

    counters.total += seen_paths.len();
    Ok(())
}

fn has_cover_on_disk(paths: &PortablePaths, cover_cache_path: &Option<String>) -> bool {
    match cover_cache_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(file_name) => paths.covers_dir.join(file_name).is_file(),
    }
}

fn scan_single_linked_file(
    paths: &PortablePaths,
    conn: &Connection,
    source_id: i64,
    file_path: &Path,
    category_folder: &str,
    counters: &mut ScanCounters,
) -> Result<(), ScanError> {
    let Some(ext) = file_path.extension().and_then(|e| e.to_str()) else {
        return Ok(());
    };
    let Some(format) = FormatKind::from_extension(ext) else {
        logging::warn(&format!(
            "Skipping unsupported linked file format: {}",
            file_path.display()
        ));
        return Ok(());
    };
    let file_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("book");
    let stored_rel = format!("linked/{source_id}/{file_name}");
    let (file_size, mtime_ms) = file_fingerprint(file_path);

    if let Some((_id, old_size, old_mtime, old_missing, old_cover, _old_series_id)) =
        get_book_scan_fingerprint(conn, &stored_rel)?
    {
        if old_missing == 0
            && old_size == file_size
            && old_mtime == mtime_ms
            && mtime_ms > 0
            && has_cover_on_disk(paths, &old_cover)
        {
            counters.unchanged += 1;
            counters.total += 1;
            let _ = mark_missing_for_source_except(conn, Some(source_id), &[stored_rel]);
            return Ok(());
        }
    }

    let title = clean_title_from_stem(
        file_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled"),
    );
    let (_size, content_hash) = hash_file_partial(file_path);

    let (book_id, outcome) = upsert_scanned_book_with_source(
        conn,
        &ScannedBookInput {
            title,
            author: None,
            series_name: None,
            category_folder: category_folder.to_string(),
            format: format.as_str().to_string(),
            relative_path: stored_rel.clone(),
            is_folder: false,
            file_size,
            content_hash,
        },
        Some(source_id),
        mtime_ms,
    )?;
    let _ = crate::library::metadata::enrich_book_metadata_and_cover(
        paths,
        conn,
        book_id,
        file_path,
        format.as_str(),
        false,
    );

    match outcome {
        UpsertOutcome::Added => {
            counters.added += 1;
            counters.added_book_ids.push(book_id);
        }
        UpsertOutcome::Updated => {
            crate::commands::book::evict_reflowable_cache(book_id);
            crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
            counters.updated += 1;
        }
    }
    let missing = mark_missing_for_source_except(conn, Some(source_id), &[stored_rel])?;
    counters.missing += missing;
    counters.total += 1;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn scan_root_tree(
    paths: &PortablePaths,
    conn: &Connection,
    source_id: Option<i64>,
    root_dir: &Path,
    mode: &str,
    forced_category: Option<&str>,
    all_source_keys: &[String],
    counters: &mut ScanCounters,
) -> Result<(), ScanError> {
    let self_key = normalize_path_key(root_dir);
    let self_prefix = format!("{self_key}/");
    let pruned_keys: Vec<&str> = all_source_keys
        .iter()
        .map(String::as_str)
        .filter(|other| *other != self_key && other.starts_with(&self_prefix))
        .collect();

    // If a single image chapter folder is linked directly, index the root folder itself.
    if let Some(sid) = source_id {
        if is_image_chapter_folder(root_dir) {
            let stored_rel = format!("linked/{sid}/.");
            let (file_size, mtime_ms) = folder_fingerprint(root_dir);

            if let Some((_id, old_size, old_mtime, old_missing, old_cover, _old_series_id)) =
                get_book_scan_fingerprint(conn, &stored_rel)?
            {
                if old_missing == 0
                    && old_size == file_size
                    && old_mtime == mtime_ms
                    && mtime_ms > 0
                    && has_cover_on_disk(paths, &old_cover)
                {
                    counters.unchanged += 1;
                    counters.total += 1;
                    let _ = mark_missing_for_source_except(conn, Some(sid), &[stored_rel]);
                    return Ok(());
                }
            }

            let title = clean_title_from_stem(
                root_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Untitled Chapter"),
            );
            let (_size, content_hash) = hash_image_folder(root_dir);
            let category_folder = forced_category.unwrap_or("Manga").to_string();

            let (book_id, outcome) = upsert_scanned_book_with_source(
                conn,
                &ScannedBookInput {
                    title,
                    author: None,
                    series_name: None,
                    category_folder,
                    format: FormatKind::ImageFolder.as_str().to_string(),
                    relative_path: stored_rel.clone(),
                    is_folder: true,
                    file_size,
                    content_hash,
                },
                Some(sid),
                mtime_ms,
            )?;
            let _ = crate::library::metadata::enrich_book_metadata_and_cover(
                paths,
                conn,
                book_id,
                root_dir,
                FormatKind::ImageFolder.as_str(),
                true,
            );

            match outcome {
                UpsertOutcome::Added => {
                    counters.added += 1;
                    counters.added_book_ids.push(book_id);
                }
                UpsertOutcome::Updated => {
                    crate::commands::book::evict_reflowable_cache(book_id);
                    crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
                    counters.updated += 1;
                }
            }
            let missing = mark_missing_for_source_except(conn, Some(sid), &[stored_rel])?;
            counters.missing += missing;
            counters.total += 1;
            return Ok(());
        }
    }

    // In `root` mode, register every top-level subfolder as a category.
    if mode == "root" {
        if let Ok(entries) = fs::read_dir(root_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                        if !name.starts_with('.') {
                            let child_key = normalize_path_key(&path);
                            if pruned_keys.contains(&child_key.as_str()) {
                                continue;
                            }
                            ensure_category(conn, name)?;
                            counters.categories_found += 1;
                        }
                    }
                }
            }
        }
    }

    struct DiscoveredItem {
        path: PathBuf,
        local_rel: String,
        stored_rel: String,
        is_folder: bool,
        format: FormatKind,
    }

    let mut discovered: Vec<DiscoveredItem> = Vec::new();
    let mut seen_paths: Vec<String> = Vec::new();

    // Pass 1: collect all discovered items so vanished paths can be marked missing
    // BEFORE upserting, enabling BLAKE3 hash matching to preserve progress on moves/renames.
    for entry in WalkDir::new(root_dir)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if is_hidden(e.path()) {
                return false;
            }
            if !pruned_keys.is_empty() {
                let key = normalize_path_key(e.path());
                if pruned_keys.contains(&key.as_str()) {
                    return false;
                }
            }
            true
        })
        .flatten()
    {
        let path = entry.path();

        if path.is_dir() {
            if is_image_chapter_folder(path) {
                let local_rel = to_relative_under_root(root_dir, path)?;
                let stored_rel = match source_id {
                    Some(sid) => format!("linked/{sid}/{local_rel}"),
                    None => local_rel.clone(),
                };
                seen_paths.push(stored_rel.clone());
                discovered.push(DiscoveredItem {
                    path: path.to_path_buf(),
                    local_rel,
                    stored_rel,
                    is_folder: true,
                    format: FormatKind::ImageFolder,
                });
            }
            continue;
        }

        if !path.is_file() {
            continue;
        }

        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        let Some(format) = FormatKind::from_extension(ext) else {
            continue;
        };

        let local_rel = to_relative_under_root(root_dir, path)?;
        let stored_rel = match source_id {
            Some(sid) => format!("linked/{sid}/{local_rel}"),
            None => local_rel.clone(),
        };
        seen_paths.push(stored_rel.clone());
        discovered.push(DiscoveredItem {
            path: path.to_path_buf(),
            local_rel,
            stored_rel,
            is_folder: false,
            format,
        });
    }

    let missing = mark_missing_for_source_except(conn, source_id, &seen_paths)?;
    counters.missing += missing;

    let has_nested_subfolders = discovered.iter().any(|item| item.local_rel.contains('/'));
    let root_series_fallback = infer_linked_root_series_name(
        source_id,
        root_dir,
        forced_category,
        has_nested_subfolders,
        !pruned_keys.is_empty(),
    );

    // Pass 2: upsert new or changed items (old vanished paths are now marked missing = 1).
    for item in discovered {
        let (file_size, mtime_ms) = if item.is_folder {
            folder_fingerprint(&item.path)
        } else {
            file_fingerprint(&item.path)
        };

        let (category_folder, series_name) = parse_hierarchy_for_mode(
            &item.local_rel,
            item.is_folder,
            forced_category,
            root_series_fallback.as_deref(),
        );

        // Fast path: skip hashing and cover extraction when size, mtime, and cover are intact.
        if let Some((_id, old_size, old_mtime, old_missing, old_cover, old_series_id)) =
            get_book_scan_fingerprint(conn, &item.stored_rel)?
        {
            if old_missing == 0
                && old_size == file_size
                && old_mtime == mtime_ms
                && mtime_ms > 0
                && has_cover_on_disk(paths, &old_cover)
                && !(old_series_id.is_none() && series_name.is_some())
            {
                counters.unchanged += 1;
                continue;
            }
        }

        let title = if item.is_folder {
            clean_title_from_stem(
                item.path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Untitled Chapter"),
            )
        } else {
            clean_title_from_stem(
                item.path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Untitled"),
            )
        };
        let (_size, content_hash) = if item.is_folder {
            hash_image_folder(&item.path)
        } else {
            hash_file_partial(&item.path)
        };

        let (book_id, outcome) = upsert_scanned_book_with_source(
            conn,
            &ScannedBookInput {
                title,
                author: None,
                series_name,
                category_folder,
                format: item.format.as_str().to_string(),
                relative_path: item.stored_rel,
                is_folder: item.is_folder,
                file_size,
                content_hash,
            },
            source_id,
            mtime_ms,
        )?;
        let _ = crate::library::metadata::enrich_book_metadata_and_cover(
            paths,
            conn,
            book_id,
            &item.path,
            item.format.as_str(),
            item.is_folder,
        );

        match outcome {
            UpsertOutcome::Added => {
                counters.added += 1;
                counters.added_book_ids.push(book_id);
            }
            UpsertOutcome::Updated => {
                crate::commands::book::evict_reflowable_cache(book_id);
                crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);
                counters.updated += 1;
            }
        }
    }

    counters.total += seen_paths.len();
    Ok(())
}

pub(crate) fn is_hidden(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|name| {
            if name.starts_with('.') {
                return true;
            }
            if path.is_dir() {
                let lower = name.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "node_modules"
                        | "target"
                        | "$recycle.bin"
                        | "system volume information"
                        | "appdata"
                        | "windows"
                        | "program files"
                        | "program files (x86)"
                ) {
                    return true;
                }
            }
            false
        })
        .unwrap_or(false)
}

fn is_image_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// A folder is treated as a manga/comic chapter when it contains at least one
/// supported image file and no nested subdirectories.
pub(crate) fn is_image_chapter_folder(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };

    let mut has_image = false;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            return false;
        }
        if p.is_file() && is_image_file(&p) {
            has_image = true;
        }
    }
    has_image
}

/// Clean underscores and extra whitespace from filename stems when embedded
/// metadata is unavailable.
fn clean_title_from_stem(stem: &str) -> String {
    let replaced = stem.replace('_', " ");
    let collapsed = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        stem.trim().to_string()
    } else {
        collapsed
    }
}

fn is_generic_container_folder_name(folder_name: &str, forced_category: &str) -> bool {
    let trimmed = folder_name.trim();
    let lower = trimmed.to_ascii_lowercase();
    let cat_lower = forced_category.trim().to_ascii_lowercase();
    if lower == cat_lower
        || crate::portable::slugify_category(trimmed)
            == crate::portable::slugify_category(forced_category)
    {
        return true;
    }
    matches!(
        lower.as_str(),
        "books"
            | "book"
            | "light novels"
            | "light-novels"
            | "lightnovels"
            | "manga"
            | "mangas"
            | "comics"
            | "comic"
            | "documents"
            | "document"
            | "docs"
            | "downloads"
            | "desktop"
            | "library"
            | "ebooks"
            | "e-books"
            | "reading"
            | "read"
            | "media"
            | "files"
            | "novels"
    )
}

fn infer_linked_root_series_name(
    source_id: Option<i64>,
    root_dir: &Path,
    forced_category: Option<&str>,
    has_nested_subfolders: bool,
    has_pruned_children: bool,
) -> Option<String> {
    let _ = source_id?;
    let cat_folder = forced_category?;
    if has_nested_subfolders || has_pruned_children {
        return None;
    }
    let name = root_dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if is_generic_container_folder_name(name, cat_folder) {
        return None;
    }
    Some(name.to_string())
}

/// Extract `(category_folder, optional_series_name)` respecting either `root`
/// mode (mirrors `./library/`) or `category` mode (entire source maps to one category).
fn parse_hierarchy_for_mode(
    local_rel_path: &str,
    _is_folder: bool,
    forced_category: Option<&str>,
    root_series_fallback: Option<&str>,
) -> (String, Option<String>) {
    let segments: Vec<&str> = local_rel_path.split('/').collect();

    if let Some(cat_folder) = forced_category {
        // In category mode, any parent folder becomes the Series name:
        // `Vol 01.cbz` -> `root_series_fallback` (when linking a flat series folder)
        // `Olive Quest/Vol 01.cbz` -> series "Olive Quest"
        // `Olive Quest/Arc 1/Ch 01` -> series "Olive Quest"
        let series = if segments.len() >= 2 {
            Some(segments[0].to_string())
        } else {
            root_series_fallback.map(str::to_string)
        };
        return (cat_folder.to_string(), series);
    }

    if segments.len() <= 1 {
        return ("Books".to_string(), None);
    }

    let category = segments[0].to_string();
    let series = if segments.len() >= 3 {
        Some(segments[1].to_string())
    } else {
        None
    };

    (category, series)
}

fn system_time_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_fingerprint(path: &Path) -> (i64, i64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    (meta.len() as i64, system_time_ms(&meta))
}

fn folder_fingerprint(dir: &Path) -> (i64, i64) {
    let mut total_size = 0i64;
    let mut max_mtime = dir.metadata().ok().map(|m| system_time_ms(&m)).unwrap_or(0);

    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && is_image_file(&p) {
                if let Ok(m) = p.metadata() {
                    total_size = total_size.saturating_add(m.len() as i64);
                    let mt = system_time_ms(&m);
                    if mt > max_mtime {
                        max_mtime = mt;
                    }
                }
            }
        }
    }

    (total_size, max_mtime)
}

/// Fast partial BLAKE3 hash: file size + first 64 KB + last 64 KB.
fn hash_file_partial(path: &Path) -> (i64, String) {
    let mut hasher = blake3::Hasher::new();
    let Ok(metadata) = fs::metadata(path) else {
        return (0, String::new());
    };
    let len = metadata.len();
    hasher.update(&len.to_le_bytes());

    if let Ok(mut file) = File::open(path) {
        let mut buf = vec![0u8; HASH_SAMPLE_BYTES as usize];
        if let Ok(n) = file.read(&mut buf) {
            hasher.update(&buf[..n]);
        }

        if len > HASH_SAMPLE_BYTES {
            let tail_start = len.saturating_sub(HASH_SAMPLE_BYTES);
            if file.seek(SeekFrom::Start(tail_start)).is_ok() {
                if let Ok(n) = file.read(&mut buf) {
                    hasher.update(&buf[..n]);
                }
            }
        }
    }

    (len as i64, hasher.finalize().to_hex().to_string())
}

/// Fast deterministic hash for image chapter folders based on sorted filenames and sizes.
fn hash_image_folder(dir: &Path) -> (i64, String) {
    let mut items: Vec<(String, u64)> = Vec::new();
    let mut total_size = 0u64;

    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() && is_image_file(&p) {
                let name = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_string();
                let size = p.metadata().map(|m| m.len()).unwrap_or(0);
                total_size = total_size.saturating_add(size);
                items.push((name, size));
            }
        }
    }

    items.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hasher = blake3::Hasher::new();
    hasher.update(b"olive-folder-v1");
    hasher.update(&total_size.to_le_bytes());
    for (name, size) in items {
        hasher.update(name.as_bytes());
        hasher.update(&[0u8]);
        hasher.update(&size.to_le_bytes());
    }

    (total_size as i64, hasher.finalize().to_hex().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        add_library_source, list_books, open_and_migrate, resolve_book_disk_path, BookListQuery,
    };
    use crate::library::importer::delete_book_record;

    #[test]
    fn scanner_indexes_categories_series_and_image_folders() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        // Books/Dune.epub
        fs::write(paths.library_dir.join("Books").join("Dune.epub"), b"fake epub bytes").expect("write epub");
        // Light Novels/Quiet Tea.txt
        fs::write(
            paths.library_dir.join("Light Novels").join("Quiet Tea.txt"),
            b"chapter one",
        )
        .expect("write txt");
        // Manga/Olive Quest/Vol 01.cbz
        let series_dir = paths.library_dir.join("Manga").join("Olive Quest");
        fs::create_dir_all(&series_dir).expect("series dir");
        fs::write(series_dir.join("Vol 01.cbz"), b"fake cbz bytes").expect("write cbz");
        // Manga/Olive Quest/Chapter 02 (image folder)
        let ch_dir = series_dir.join("Chapter 02");
        fs::create_dir_all(&ch_dir).expect("chapter dir");
        fs::write(ch_dir.join("001.png"), b"png1").expect("write img1");
        fs::write(ch_dir.join("002.webp"), b"webp2").expect("write img2");
        // Ignored unsupported file
        fs::write(paths.library_dir.join("Books").join("notes.xyz"), b"ignored").expect("write ignored");
        // Custom top-level category
        let custom_dir = paths.library_dir.join("Essays");
        fs::create_dir_all(&custom_dir).expect("custom dir");
        fs::write(custom_dir.join("On Paper.md"), b"# On Paper").expect("write md");

        let conn = open_and_migrate(&paths.db_path).expect("db");
        let summary = scan_library(&paths, &conn).expect("scan");

        assert_eq!(summary.total, 5);
        assert_eq!(summary.added, 5);
        assert_eq!(summary.added_book_ids.len(), 5);
        assert_eq!(summary.updated, 0);
        assert_eq!(summary.categories_found, 6);

        let manga = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("manga".to_string()),
                ..Default::default()
            },
        )
        .expect("list manga");
        assert_eq!(manga.len(), 2);
        assert!(manga.iter().all(|b| b.series_name.as_deref() == Some("Olive Quest")));
        assert!(manga.iter().any(|b| b.format == "folder" && b.is_folder));
        assert!(manga.iter().any(|b| b.format == "cbz" && !b.is_folder));

        let essays = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("essays".to_string()),
                ..Default::default()
            },
        )
        .expect("list essays");
        assert_eq!(essays.len(), 1);
        assert_eq!(essays[0].format, "md");

        // Second scan should fast-skip all unchanged items via mtime+size fingerprint.
        let summary2 = scan_library(&paths, &conn).expect("rescan");
        assert_eq!(summary2.added, 0);
        assert!(summary2.added_book_ids.is_empty());
        assert_eq!(summary2.unchanged, 5);
        assert_eq!(summary2.total, 5);
    }

    #[test]
    fn scanner_links_external_category_and_root_folders_without_copying() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // External Manga folder (category mode)
        let ext_manga = tmp.path().join("ExternalManga");
        fs::create_dir_all(ext_manga.join("Starlight")).expect("ext manga");
        let manga_file = ext_manga.join("Starlight").join("Vol_01.cbz");
        fs::write(&manga_file, b"cbz payload").expect("write manga");

        // External multi-category root folder (root mode)
        let ext_root = tmp.path().join("ExternalShelf");
        fs::create_dir_all(ext_root.join("Light Novels").join("Tea House")).expect("ext ln");
        let ln_file = ext_root.join("Light Novels").join("Tea House").join("Volume_02.txt");
        fs::write(&ln_file, b"Once upon a quiet evening").expect("write ln");

        let src_manga = add_library_source(
            &conn,
            "My Manga",
            &ext_manga.to_string_lossy(),
            "category",
            Some("manga"),
        )
        .expect("add manga source");
        let _src_root = add_library_source(
            &conn,
            "External Shelf",
            &ext_root.to_string_lossy(),
            "root",
            None,
        )
        .expect("add root source");

        let summary = scan_library(&paths, &conn).expect("scan");
        assert_eq!(summary.total, 2);
        assert_eq!(summary.added, 2);

        let manga_books = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("manga".to_string()),
                ..Default::default()
            },
        )
        .expect("list manga");
        assert_eq!(manga_books.len(), 1);
        assert_eq!(manga_books[0].title, "Vol 01");
        assert_eq!(manga_books[0].series_name.as_deref(), Some("Starlight"));
        assert_eq!(manga_books[0].source_id, Some(src_manga.id));
        assert_eq!(manga_books[0].source_label.as_deref(), Some("My Manga"));

        let resolved = resolve_book_disk_path(
            &paths,
            &conn,
            manga_books[0].source_id,
            &manga_books[0].relative_path,
        )
        .expect("resolve linked path");
        assert_eq!(resolved, manga_file);
        assert!(manga_file.is_file());

        // Safe delete guard: must refuse deleting linked external files from disk!
        let err = delete_book_record(&paths, &conn, manga_books[0].id, true);
        assert!(err.is_err());
        assert!(manga_file.is_file());

        // DB-only removal works cleanly and leaves external file untouched.
        delete_book_record(&paths, &conn, manga_books[0].id, false).expect("db remove");
        assert!(manga_file.is_file());

        // Verify Light Novel from root-mode linked source also indexed properly.
        let ln_books = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("light-novels".to_string()),
                ..Default::default()
            },
        )
        .expect("list ln");
        assert_eq!(ln_books.len(), 1);
        assert_eq!(ln_books[0].series_name.as_deref(), Some("Tea House"));
        assert_eq!(ln_books[0].source_label.as_deref(), Some("External Shelf"));
    }

    #[test]
    fn scanner_supports_linked_single_file_nested_pruning_and_image_chapter_folder() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // 1. Standalone linked file
        let single_file = tmp.path().join("Standalone.txt");
        fs::write(&single_file, b"Chapter 1\nA quiet morning.").expect("write single txt");
        let file_src = add_library_source(
            &conn,
            "Standalone.txt",
            &single_file.to_string_lossy(),
            "file",
            Some("books"),
        )
        .expect("add file source");

        // 2. Nested folders: Parent -> Manga, Parent/SideStory -> Light Novels
        let parent_dir = tmp.path().join("ParentReading");
        let nested_dir = parent_dir.join("SideStory");
        fs::create_dir_all(&nested_dir).expect("nested dirs");
        let manga_vol = parent_dir.join("Main Vol 1.cbz");
        let side_novel = nested_dir.join("Side Novel.txt");
        fs::write(&manga_vol, b"cbz bytes").expect("write main cbz");
        fs::write(&side_novel, b"side story text").expect("write side txt");

        add_library_source(
            &conn,
            "ParentReading",
            &parent_dir.to_string_lossy(),
            "category",
            Some("manga"),
        )
        .expect("add parent");
        add_library_source(
            &conn,
            "SideStory",
            &nested_dir.to_string_lossy(),
            "category",
            Some("light-novels"),
        )
        .expect("add nested");

        // 3. Direct image chapter folder linked by itself
        let chapter_dir = tmp.path().join("DirectChapter01");
        fs::create_dir_all(&chapter_dir).expect("chapter dir");
        fs::write(chapter_dir.join("001.png"), b"img1").expect("img1");
        fs::write(chapter_dir.join("002.png"), b"img2").expect("img2");
        let ch_src = add_library_source(
            &conn,
            "DirectChapter01",
            &chapter_dir.to_string_lossy(),
            "category",
            Some("comics"),
        )
        .expect("add chapter folder");

        let summary = scan_library(&paths, &conn).expect("scan");
        assert_eq!(summary.total, 4, "no duplicates should exist for nested folder");

        let books_cat = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("books".to_string()),
                ..Default::default()
            },
        )
        .expect("books");
        assert_eq!(books_cat.len(), 1);
        assert_eq!(books_cat[0].source_id, Some(file_src.id));
        let resolved_single = resolve_book_disk_path(
            &paths,
            &conn,
            books_cat[0].source_id,
            &books_cat[0].relative_path,
        )
        .expect("resolve linked file");
        assert_eq!(resolved_single, single_file);
        assert!(delete_book_record(&paths, &conn, books_cat[0].id, true).is_err());
        assert!(single_file.is_file());

        // Parent manga must NOT contain SideStory's novel.
        let manga_cat = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("manga".to_string()),
                ..Default::default()
            },
        )
        .expect("manga");
        assert_eq!(manga_cat.len(), 1);
        assert_eq!(manga_cat[0].title, "Main Vol 1");

        // SideStory novel must appear ONLY in Light Novels.
        let ln_cat = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("light-novels".to_string()),
                ..Default::default()
            },
        )
        .expect("ln");
        assert_eq!(ln_cat.len(), 1);
        assert_eq!(ln_cat[0].title, "Side Novel");

        // Direct image chapter folder must resolve straight to chapter_dir.
        let comics_cat = list_books(
            &conn,
            &BookListQuery {
                category_slug: Some("comics".to_string()),
                ..Default::default()
            },
        )
        .expect("comics");
        assert_eq!(comics_cat.len(), 1);
        assert_eq!(comics_cat[0].source_id, Some(ch_src.id));
        assert!(comics_cat[0].is_folder);
        let resolved_ch = resolve_book_disk_path(
            &paths,
            &conn,
            comics_cat[0].source_id,
            &comics_cat[0].relative_path,
        )
        .expect("resolve chapter dir");
        assert_eq!(resolved_ch, chapter_dir);
    }

    #[test]
    fn scan_library_with_mutex_indexes_without_holding_lock() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let series_dir = paths.library_dir.join("Manga").join("LockFree Series");
        fs::create_dir_all(&series_dir).expect("series dir");
        fs::write(series_dir.join("Ch 001.cbz"), b"fake cbz 1").expect("cbz 1");
        let ch_dir = series_dir.join("Ch 002");
        fs::create_dir_all(&ch_dir).expect("ch dir");
        fs::write(ch_dir.join("001.png"), b"img1").expect("img1");
        fs::write(paths.library_dir.join("Books").join("Sample.md"), b"# Sample").expect("md");

        let conn = open_and_migrate(&paths.db_path).expect("db");
        let db = Mutex::new(conn);

        let first = scan_library_with_mutex(&paths, &db).expect("first scan");
        assert_eq!(first.total, 3);
        assert_eq!(first.added, 3);
        assert_eq!(first.updated, 0);

        let second = scan_library_with_mutex(&paths, &db).expect("second scan");
        assert_eq!(second.total, 3);
        assert_eq!(second.added, 0);
        assert_eq!(second.unchanged, 3);
    }

    #[test]
    fn linked_series_folder_detects_folder_name_as_series_and_skips_generic_containers() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // 1. Flat series folder with cbz files + image chapter folder
        let csm_dir = tmp.path().join("Chainsaw Man");
        let ch3_dir = csm_dir.join("Ch 03");
        fs::create_dir_all(&ch3_dir).expect("csm dirs");
        fs::write(csm_dir.join("Ch 01.cbz"), b"cbz1").expect("ch1");
        fs::write(csm_dir.join("Ch 02.cbz"), b"cbz2").expect("ch2");
        fs::write(ch3_dir.join("001.png"), b"png1").expect("ch3 png");

        add_library_source(
            &conn,
            "Chainsaw Man",
            &csm_dir.to_string_lossy(),
            "category",
            Some("manga"),
        )
        .expect("add csm");

        // 2. Generic category folder name -> must NOT become a series
        let books_dir = tmp.path().join("Books");
        fs::create_dir_all(&books_dir).expect("books dir");
        fs::write(books_dir.join("Dune.epub"), b"epub dune").expect("dune");
        fs::write(books_dir.join("Hobbit.epub"), b"epub hobbit").expect("hobbit");

        add_library_source(
            &conn,
            "Books",
            &books_dir.to_string_lossy(),
            "category",
            Some("books"),
        )
        .expect("add books");

        // 3. Collection folder with a nested subfolder + loose file
        let collection_dir = tmp.path().join("My Collection");
        let berserk_dir = collection_dir.join("Berserk");
        fs::create_dir_all(&berserk_dir).expect("collection dirs");
        fs::write(berserk_dir.join("Vol 01.cbz"), b"berserk1").expect("berserk");
        fs::write(collection_dir.join("OneShot.cbz"), b"oneshot1").expect("oneshot");

        add_library_source(
            &conn,
            "My Collection",
            &collection_dir.to_string_lossy(),
            "category",
            Some("manga"),
        )
        .expect("add collection");

        let db = Mutex::new(conn);
        let first = scan_library_with_mutex(&paths, &db).expect("first scan");
        assert_eq!(first.total, 7);
        assert_eq!(first.added, 7);

        {
            let guard = db.lock().expect("lock");
            let manga = list_books(
                &guard,
                &BookListQuery {
                    category_slug: Some("manga".to_string()),
                    ..Default::default()
                },
            )
            .expect("list manga");
            assert_eq!(manga.len(), 5);

            for expected_title in ["Ch 01", "Ch 02", "Ch 03"] {
                let item = manga
                    .iter()
                    .find(|b| b.title == expected_title)
                    .expect("csm chapter");
                assert_eq!(
                    item.series_name.as_deref(),
                    Some("Chainsaw Man"),
                    "expected {expected_title} to belong to Chainsaw Man"
                );
            }

            let berserk = manga.iter().find(|b| b.title == "Vol 01").expect("berserk");
            assert_eq!(berserk.series_name.as_deref(), Some("Berserk"));

            let oneshot = manga.iter().find(|b| b.title == "OneShot").expect("oneshot");
            assert_eq!(oneshot.series_name, None);

            let books = list_books(
                &guard,
                &BookListQuery {
                    category_slug: Some("books".to_string()),
                    ..Default::default()
                },
            )
            .expect("list books");
            assert_eq!(books.len(), 2);
            assert!(books.iter().all(|b| b.series_name.is_none()));

            // Simulate pre-fix indexed rows with series_id = NULL and verify backfill.
            guard
                .execute(
                    "UPDATE books SET series_id = NULL WHERE title IN ('Ch 01', 'Ch 02', 'Ch 03')",
                    [],
                )
                .expect("clear series_id");
        }

        let backfill = scan_library_with_mutex(&paths, &db).expect("backfill scan");
        assert_eq!(backfill.updated, 3);
        assert_eq!(backfill.unchanged, 4);

        {
            let guard = db.lock().expect("lock");
            let manga = list_books(
                &guard,
                &BookListQuery {
                    category_slug: Some("manga".to_string()),
                    ..Default::default()
                },
            )
            .expect("list manga after backfill");
            for expected_title in ["Ch 01", "Ch 02", "Ch 03"] {
                let item = manga
                    .iter()
                    .find(|b| b.title == expected_title)
                    .expect("csm chapter after backfill");
                assert_eq!(item.series_name.as_deref(), Some("Chainsaw Man"));
            }

            // Verify a custom renamed series_id is NOT overwritten on rescan.
            let manga_cat_id: i64 = guard
                .query_row("SELECT id FROM categories WHERE slug = 'manga'", [], |r| {
                    r.get(0)
                })
                .expect("manga cat id");
            let custom_series_id =
                crate::db::ensure_series(&guard, "Chainsaw Man Custom", manga_cat_id)
                    .expect("custom series");
            guard
                .execute(
                    "UPDATE books SET series_id = ?1 WHERE title = 'Ch 01'",
                    [custom_series_id],
                )
                .expect("rename ch1 series");
        }

        let rescan = scan_library_with_mutex(&paths, &db).expect("steady rescan");
        assert_eq!(rescan.total, 7);
        assert_eq!(rescan.unchanged, 7);
        assert_eq!(rescan.updated, 0);

        let guard = db.lock().expect("lock");
        let manga = list_books(
            &guard,
            &BookListQuery {
                category_slug: Some("manga".to_string()),
                ..Default::default()
            },
        )
        .expect("list manga final");
        let ch1 = manga.iter().find(|b| b.title == "Ch 01").expect("ch1 final");
        assert_eq!(ch1.series_name.as_deref(), Some("Chainsaw Man Custom"));
    }
}
