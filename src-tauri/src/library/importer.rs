use crate::db::{ensure_category, CategorySummary};
use crate::formats::FormatKind;
use crate::portable::{PortableError, PortablePaths};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

const IMAGE_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "avif"];
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Error)]
pub enum ImportError {
    #[error("invalid folder or file name: {0}")]
    InvalidName(String),
    #[error("book not found: {0}")]
    BookNotFound(i64),
    #[error("portable path error: {0}")]
    Portable(#[from] PortableError),
    #[error("io error during import or delete: {0}")]
    Io(#[from] std::io::Error),
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedFileResult {
    pub source_path: String,
    pub relative_path: String,
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub imported: Vec<ImportedFileResult>,
    pub skipped: Vec<ImportedFileResult>,
    pub category_folder: String,
    pub series_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBookResult {
    pub book_id: i64,
    pub deleted_from_disk: bool,
    pub removed_cover_cache: bool,
}

/// Strictly validate a single path segment (category folder name, series subfolder, or filename).
pub fn validate_single_segment(raw: &str) -> Result<String, ImportError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(ImportError::InvalidName(raw.to_string()));
    }

    if trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err(ImportError::InvalidName(raw.to_string()));
    }

    if trimmed.chars().any(|c| {
        matches!(
            c,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
        ) || c.is_control()
    }) {
        return Err(ImportError::InvalidName(raw.to_string()));
    }

    let base_upper = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&base_upper.as_str()) {
        return Err(ImportError::InvalidName(raw.to_string()));
    }

    let mut components = Path::new(trimmed).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_string()),
        _ => Err(ImportError::InvalidName(raw.to_string())),
    }
}

/// Compute a non-colliding destination path inside `dest_dir` (`name (2).ext` on collision).
/// Never overwrites an existing file or folder.
pub fn deduplicate_destination(
    dest_dir: &Path,
    file_name: &str,
    is_dir: bool,
) -> Result<PathBuf, ImportError> {
    let clean_name = validate_single_segment(file_name)?;
    let initial = dest_dir.join(&clean_name);
    if !initial.exists() {
        return Ok(initial);
    }

    if is_dir {
        for idx in 2..=10_000 {
            let candidate = dest_dir.join(format!("{clean_name} ({idx})"));
            if !candidate.exists() {
                return Ok(candidate);
            }
        }
    } else {
        let p = Path::new(&clean_name);
        let stem = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&clean_name);
        let ext = p.extension().and_then(|e| e.to_str());

        for idx in 2..=10_000 {
            let numbered = match ext {
                Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
                _ => format!("{stem} ({idx})"),
            };
            let candidate = dest_dir.join(numbered);
            if !candidate.exists() {
                return Ok(candidate);
            }
        }
    }

    Err(ImportError::InvalidName(format!(
        "could not find unique filename for {clean_name}"
    )))
}

/// Non-destructively copy user-selected files or loose image folders into
/// `<PortableRoot>/library/<category_folder>/<optional series_name>/`.
pub fn import_files_to_library(
    paths: &PortablePaths,
    conn: &Connection,
    source_paths: &[String],
    category_folder: &str,
    series_name: Option<&str>,
) -> Result<ImportSummary, ImportError> {
    let clean_category = validate_single_segment(category_folder)?;
    let clean_series = match series_name.map(str::trim) {
        Some(s) if !s.is_empty() => Some(validate_single_segment(s)?),
        _ => None,
    };

    let mut target_dir = paths.library_dir.join(&clean_category);
    if let Some(ref series) = clean_series {
        target_dir.push(series);
    }

    // Confirm destination stays strictly inside `<PortableRoot>/library/`.
    let _ = paths.to_relative_library_path(&target_dir)?;
    fs::create_dir_all(&target_dir)?;
    ensure_category(conn, &clean_category)?;

    let mut imported = Vec::new();
    let mut skipped = Vec::new();

    for src_raw in source_paths {
        let src = Path::new(src_raw);
        if !src.exists() {
            skipped.push(ImportedFileResult {
                source_path: src_raw.clone(),
                relative_path: String::new(),
                skipped_reason: Some("source path does not exist".to_string()),
            });
            continue;
        }

        if src.is_file() {
            let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("");
            if FormatKind::from_extension(ext).is_none() {
                skipped.push(ImportedFileResult {
                    source_path: src_raw.clone(),
                    relative_path: String::new(),
                    skipped_reason: Some(format!("unsupported file format: .{ext}")),
                });
                continue;
            }

            let Some(file_name) = src.file_name().and_then(|n| n.to_str()) else {
                skipped.push(ImportedFileResult {
                    source_path: src_raw.clone(),
                    relative_path: String::new(),
                    skipped_reason: Some("invalid source file name".to_string()),
                });
                continue;
            };

            let dest = deduplicate_destination(&target_dir, file_name, false)?;
            let rel = paths.to_relative_library_path(&dest)?;
            fs::copy(src, &dest)?;

            imported.push(ImportedFileResult {
                source_path: src_raw.clone(),
                relative_path: rel,
                skipped_reason: None,
            });
        } else if src.is_dir() {
            let image_files = collect_direct_chapter_files(src)?;
            if image_files.is_empty() {
                skipped.push(ImportedFileResult {
                    source_path: src_raw.clone(),
                    relative_path: String::new(),
                    skipped_reason: Some(
                        "folder does not contain supported image files directly".to_string(),
                    ),
                });
                continue;
            }

            let Some(folder_name) = src.file_name().and_then(|n| n.to_str()) else {
                skipped.push(ImportedFileResult {
                    source_path: src_raw.clone(),
                    relative_path: String::new(),
                    skipped_reason: Some("invalid source folder name".to_string()),
                });
                continue;
            };

            let dest_folder = deduplicate_destination(&target_dir, folder_name, true)?;
            let rel = paths.to_relative_library_path(&dest_folder)?;
            fs::create_dir_all(&dest_folder)?;

            for (child_name, child_path) in image_files {
                let clean_child = validate_single_segment(&child_name)?;
                let child_dest = dest_folder.join(clean_child);
                let _ = paths.to_relative_library_path(&child_dest)?;
                fs::copy(&child_path, &child_dest)?;
            }

            imported.push(ImportedFileResult {
                source_path: src_raw.clone(),
                relative_path: rel,
                skipped_reason: None,
            });
        } else {
            skipped.push(ImportedFileResult {
                source_path: src_raw.clone(),
                relative_path: String::new(),
                skipped_reason: Some("unsupported path type".to_string()),
            });
        }
    }

    Ok(ImportSummary {
        imported,
        skipped,
        category_folder: clean_category,
        series_name: clean_series,
    })
}

/// Create `./library/<name>` and register it in SQLite `categories`.
pub fn create_custom_category_folder(
    paths: &PortablePaths,
    conn: &Connection,
    name: &str,
) -> Result<CategorySummary, ImportError> {
    let clean_name = validate_single_segment(name)?;
    let existing_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM categories WHERE LOWER(folder_name) = LOWER(?1)",
            params![clean_name],
            |row| row.get(0),
        )
        .optional()?;
    let category_id = if let Some(id) = existing_id {
        id
    } else {
        let dir = paths.library_dir.join(&clean_name);
        let _ = paths.to_relative_library_path(&dir)?;
        fs::create_dir_all(&dir)?;
        ensure_category(conn, &clean_name)?
    };
    let summary = conn.query_row(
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
    )?;

    Ok(summary)
}

/// Delete a book record from SQLite (and FTS5), clean up its cached cover thumbnail,
/// and optionally delete the underlying file/folder on disk ONLY after strict validation
/// that the target resides strictly inside `<PortableRoot>/library/`.
pub fn delete_book_record(
    paths: &PortablePaths,
    conn: &Connection,
    book_id: i64,
    delete_from_disk: bool,
) -> Result<DeleteBookResult, ImportError> {
    let row: Option<(String, Option<i64>, i64, Option<String>)> = conn
        .query_row(
            "SELECT relative_path, source_id, is_folder, cover_cache_path FROM books WHERE id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;

    let Some((relative_path, source_id, is_folder_int, cover_cache_path)) = row else {
        return Err(ImportError::BookNotFound(book_id));
    };
    let is_folder = is_folder_int != 0;

    let mut deleted_from_disk = false;
    crate::commands::book::evict_reflowable_cache(book_id);
    crate::protocol::cache::shared_resource_cache().invalidate_book(book_id);

    if delete_from_disk {
        if source_id.is_some() {
            return Err(ImportError::Portable(PortableError::PathEscape(
                "linked external files cannot be deleted from disk by OliveReader; remove from library only or unlink the folder".to_string(),
            )));
        }
        // First validate normalized path syntax and library containment.
        let target = paths.resolve_library_path(&relative_path)?;

        if paths.library_dir.exists() && target.symlink_metadata().is_ok() {
            let canon_lib = fs::canonicalize(&paths.library_dir)?;
            let canon_target = fs::canonicalize(&target)?;

            if !canon_target.starts_with(&canon_lib) || canon_target == canon_lib {
                return Err(ImportError::Portable(PortableError::PathEscape(
                    relative_path,
                )));
            }

            if is_folder && canon_target.is_dir() {
                fs::remove_dir_all(&canon_target)?;
                deleted_from_disk = true;
            } else if canon_target.is_file() {
                fs::remove_file(&canon_target)?;
                deleted_from_disk = true;
            }
        }
    }

    let removed_cover_cache = remove_cached_covers(paths, book_id, cover_cache_path.as_deref());

    conn.execute("DELETE FROM books_fts WHERE book_id = ?1", params![book_id])?;
    conn.execute("DELETE FROM books WHERE id = ?1", params![book_id])?;

    Ok(DeleteBookResult {
        book_id,
        deleted_from_disk,
        removed_cover_cache,
    })
}

pub(crate) fn remove_cached_covers(
    paths: &PortablePaths,
    book_id: i64,
    cover_cache_path: Option<&str>,
) -> bool {
    let mut removed = false;
    let mut candidates: Vec<String> = vec![
        format!("{book_id}.png"),
        format!("{book_id}.webp"),
        format!("{book_id}.jpg"),
        format!("{book_id}.jpeg"),
    ];

    if let Some(custom) = cover_cache_path {
        if let Ok(clean) = validate_single_segment(custom) {
            if !candidates.contains(&clean) {
                candidates.push(clean);
            }
        }
    }

    for file_name in candidates {
        let p = paths.covers_dir.join(&file_name);
        if p.is_file() && p.strip_prefix(&paths.covers_dir).is_ok() {
            if fs::remove_file(&p).is_ok() {
                removed = true;
            }
        }
    }

    removed
}

fn collect_direct_chapter_files(dir: &Path) -> Result<Vec<(String, PathBuf)>, std::io::Error> {
    let mut has_image = false;
    let mut files = Vec::new();

    for entry in fs::read_dir(dir)?.flatten() {
        let p = entry.path();
        if p.is_dir() {
            continue;
        }
        let Ok(meta) = p.symlink_metadata() else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let is_img = Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|ext| IMAGE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
            .unwrap_or(false);
        let is_comic_info = name.eq_ignore_ascii_case("comicinfo.xml");

        if is_img {
            has_image = true;
            files.push((name.to_string(), p));
        } else if is_comic_info {
            files.push((name.to_string(), p));
        }
    }

    if has_image {
        Ok(files)
    } else {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_and_migrate, upsert_scanned_book, ScannedBookInput};

    #[test]
    fn import_copies_files_with_collision_dedup_and_never_overwrites() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        let src_dir = tmp.path().join("external_src");
        fs::create_dir_all(&src_dir).expect("src dir");
        let src_book = src_dir.join("Dune.epub");
        fs::write(&src_book, b"edition-one").expect("write epub 1");

        let first = import_files_to_library(
            &paths,
            &conn,
            &[src_book.to_string_lossy().into_owned()],
            "Books",
            Some("Arrakis"),
        )
        .expect("first import");
        assert_eq!(first.imported.len(), 1);
        assert_eq!(first.imported[0].relative_path, "Books/Arrakis/Dune.epub");

        // Update source content and import again: must create Dune (2).epub and keep original intact.
        fs::write(&src_book, b"edition-two").expect("write epub 2");
        let second = import_files_to_library(
            &paths,
            &conn,
            &[src_book.to_string_lossy().into_owned()],
            "Books",
            Some("Arrakis"),
        )
        .expect("second import");
        assert_eq!(second.imported.len(), 1);
        assert_eq!(
            second.imported[0].relative_path,
            "Books/Arrakis/Dune (2).epub"
        );

        let orig_bytes = fs::read(paths.library_dir.join("Books/Arrakis/Dune.epub")).expect("orig");
        let dup_bytes =
            fs::read(paths.library_dir.join("Books/Arrakis/Dune (2).epub")).expect("dup");
        assert_eq!(orig_bytes, b"edition-one");
        assert_eq!(dup_bytes, b"edition-two");
    }

    #[test]
    fn import_rejects_traversal_and_creates_custom_category() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        assert!(create_custom_category_folder(&paths, &conn, "../escape").is_err());
        assert!(create_custom_category_folder(&paths, &conn, "foo/bar").is_err());
        assert!(create_custom_category_folder(&paths, &conn, "CON").is_err());

        let created = create_custom_category_folder(&paths, &conn, "Essays")
            .expect("create custom category");
        assert_eq!(created.name, "Essays");
        assert_eq!(created.slug, "essays");
        assert!(paths.library_dir.join("Essays").is_dir());
    }

    #[test]
    fn delete_book_record_enforces_library_containment_and_removes_cover() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        // Create a real book file inside ./library/Books/
        let book_file = paths.library_dir.join("Books").join("Sample.txt");
        fs::write(&book_file, b"hello study desk").expect("write book");
        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Sample".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "txt".to_string(),
                relative_path: "Books/Sample.txt".to_string(),
                is_folder: false,
                file_size: 16,
                content_hash: "sample-hash".to_string(),
            },
        )
        .expect("upsert");

        let cover_file = paths.covers_dir.join(format!("{book_id}.png"));
        fs::write(&cover_file, b"fake-png").expect("write cover");
        conn.execute(
            "UPDATE books SET cover_cache_path = ?1 WHERE id = ?2",
            params![format!("{book_id}.png"), book_id],
        )
        .expect("set cover");

        let deleted = delete_book_record(&paths, &conn, book_id, true).expect("delete book");
        assert!(deleted.deleted_from_disk);
        assert!(deleted.removed_cover_cache);
        assert!(!book_file.exists());
        assert!(!cover_file.exists());

        // Safe delete guard: tamper DB relative_path to point outside ./library/ and verify rejection.
        let secret_file = paths.data_dir.join("do_not_delete.txt");
        fs::write(&secret_file, b"important").expect("write secret");
        let (bad_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Tampered".to_string(),
                author: None,
                series_name: None,
                category_folder: "Books".to_string(),
                format: "txt".to_string(),
                relative_path: "../data/do_not_delete.txt".to_string(),
                is_folder: false,
                file_size: 9,
                content_hash: "bad-hash".to_string(),
            },
        )
        .expect("insert tampered");

        let err = delete_book_record(&paths, &conn, bad_id, true);
        assert!(err.is_err(), "path escaping ./library/ must be rejected");
        assert!(secret_file.exists(), "file outside ./library/ must never be deleted");
    }

    #[test]
    fn import_copies_loose_image_folder_with_dedup() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");
        let conn = open_and_migrate(&paths.db_path).expect("db");

        let src_chapter = tmp.path().join("Ch 01");
        fs::create_dir_all(&src_chapter).expect("src ch");
        fs::write(src_chapter.join("001.png"), b"img1").expect("img1");
        fs::write(src_chapter.join("002.jpg"), b"img2").expect("img2");

        let first = import_files_to_library(
            &paths,
            &conn,
            &[src_chapter.to_string_lossy().into_owned()],
            "Manga",
            Some("Olive Quest"),
        )
        .expect("import folder 1");
        assert_eq!(first.imported.len(), 1);
        assert_eq!(first.imported[0].relative_path, "Manga/Olive Quest/Ch 01");

        let second = import_files_to_library(
            &paths,
            &conn,
            &[src_chapter.to_string_lossy().into_owned()],
            "Manga",
            Some("Olive Quest"),
        )
        .expect("import folder 2");
        assert_eq!(second.imported.len(), 1);
        assert_eq!(
            second.imported[0].relative_path,
            "Manga/Olive Quest/Ch 01 (2)"
        );
        assert!(paths
            .library_dir
            .join("Manga/Olive Quest/Ch 01 (2)/001.png")
            .is_file());
    }
}
