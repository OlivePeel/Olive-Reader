use crate::portable::DEFAULT_CATEGORIES;
use rusqlite::{params, Connection, Result};

const MIGRATION_001_INITIAL: &str = r#"
CREATE TABLE IF NOT EXISTS categories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    folder_name TEXT NOT NULL UNIQUE,
    kind        TEXT NOT NULL CHECK (kind IN ('book', 'manga', 'comic', 'document')),
    sort_order  INTEGER NOT NULL DEFAULT 100,
    is_default  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS series (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    description TEXT,
    cover_path  TEXT,
    created_at  TEXT NOT NULL,
    UNIQUE(name, category_id)
);

CREATE TABLE IF NOT EXISTS books (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    title            TEXT NOT NULL,
    author           TEXT,
    series_id        INTEGER REFERENCES series(id) ON DELETE SET NULL,
    volume_number    REAL,
    category_id      INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    format           TEXT NOT NULL,
    relative_path    TEXT NOT NULL UNIQUE,
    is_folder        INTEGER NOT NULL DEFAULT 0,
    file_size        INTEGER NOT NULL DEFAULT 0,
    content_hash     TEXT NOT NULL,
    cover_cache_path TEXT,
    description      TEXT,
    page_count       INTEGER,
    reading_status   TEXT NOT NULL DEFAULT 'unread' CHECK (reading_status IN ('unread', 'reading', 'completed')),
    progress_percent REAL NOT NULL DEFAULT 0,
    progress_anchor  TEXT,
    last_read_at     TEXT,
    added_at         TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    missing          INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_books_category ON books(category_id);
CREATE INDEX IF NOT EXISTS idx_books_series ON books(series_id);
CREATE INDEX IF NOT EXISTS idx_books_hash ON books(content_hash);
CREATE INDEX IF NOT EXISTS idx_books_last_read ON books(last_read_at);

CREATE TABLE IF NOT EXISTS shelves (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE,
    description TEXT,
    sort_order  INTEGER NOT NULL DEFAULT 100,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shelf_books (
    shelf_id INTEGER NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
    book_id  INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL,
    PRIMARY KEY (shelf_id, book_id)
);

CREATE TABLE IF NOT EXISTS tags (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS book_tags (
    book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (book_id, tag_id)
);

CREATE TABLE IF NOT EXISTS bookmarks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    label      TEXT NOT NULL,
    anchor     TEXT NOT NULL,
    excerpt    TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS highlights (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    color      TEXT NOT NULL DEFAULT 'olive',
    quote      TEXT NOT NULL,
    note       TEXT,
    anchor     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reading_sessions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id          INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    started_at       TEXT NOT NULL,
    ended_at         TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    pages_read       INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(
    book_id UNINDEXED,
    title,
    author,
    series_name,
    description,
    tags_text,
    notes_text
);
"#;

const MIGRATION_002_LIBRARY_SOURCES: &str = r#"
CREATE TABLE IF NOT EXISTS library_sources (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    label       TEXT NOT NULL,
    root_path   TEXT NOT NULL UNIQUE,
    mode        TEXT NOT NULL CHECK (mode IN ('root', 'category')),
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL
);

ALTER TABLE books ADD COLUMN source_id INTEGER REFERENCES library_sources(id) ON DELETE CASCADE;
ALTER TABLE books ADD COLUMN file_mtime_ms INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_books_source ON books(source_id);
"#;

const MIGRATION_003_CATEGORY_ICON: &str = r#"
ALTER TABLE categories ADD COLUMN icon TEXT;
"#;

const MIGRATION_004_LIBRARY_SOURCE_FILE_MODE: &str = r#"
CREATE TABLE library_sources_new (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    label       TEXT NOT NULL,
    root_path   TEXT NOT NULL UNIQUE,
    mode        TEXT NOT NULL CHECK (mode IN ('root', 'category', 'file')),
    category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL
);

INSERT INTO library_sources_new (id, label, root_path, mode, category_id, enabled, created_at)
SELECT id, label, root_path, mode, category_id, enabled, created_at FROM library_sources;

DROP TABLE library_sources;
ALTER TABLE library_sources_new RENAME TO library_sources;
"#;

const MIGRATION_005_SERIES_COVER_BOOK: &str = r#"
ALTER TABLE series ADD COLUMN cover_book_id INTEGER REFERENCES books(id) ON DELETE SET NULL;
"#;

const MIGRATION_006_SERIES_COVER_BOOKS: &str = r#"
CREATE TABLE IF NOT EXISTS series_cover_books (
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    book_id   INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    added_at  TEXT NOT NULL,
    PRIMARY KEY (series_id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_series_cover_books_series ON series_cover_books(series_id);
INSERT OR IGNORE INTO series_cover_books (series_id, book_id, added_at)
SELECT id, cover_book_id, created_at FROM series WHERE cover_book_id IS NOT NULL;
"#;

const MIGRATION_007_MANGA_COVER_OFFSET: &str = r#"
ALTER TABLE books ADD COLUMN manga_cover_offset INTEGER;
"#;

const MIGRATION_008_SERIES_SUWAYOMI_LINKS: &str = r#"
CREATE TABLE IF NOT EXISTS series_suwayomi_links (
    series_id                   INTEGER PRIMARY KEY REFERENCES series(id) ON DELETE CASCADE,
    suwayomi_manga_id           INTEGER NOT NULL,
    suwayomi_source_id          TEXT NOT NULL DEFAULT '',
    manga_title                 TEXT NOT NULL,
    target_category_folder      TEXT NOT NULL DEFAULT 'Manga',
    last_checked_at             TEXT,
    last_known_chapter_number   REAL,
    downloaded_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at                  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_series_suwayomi_manga ON series_suwayomi_links(suwayomi_manga_id);
"#;

const MIGRATION_009_SERIES_ANILIST_LINKS: &str = r#"
CREATE TABLE IF NOT EXISTS series_anilist_links (
    series_id            INTEGER PRIMARY KEY REFERENCES series(id) ON DELETE CASCADE,
    anilist_media_id     INTEGER NOT NULL,
    media_title          TEXT NOT NULL,
    media_format         TEXT NOT NULL DEFAULT 'MANGA',
    total_chapters       INTEGER,
    total_volumes        INTEGER,
    sync_unit            TEXT NOT NULL DEFAULT 'chapters' CHECK (sync_unit IN ('chapters', 'volumes')),
    auto_sync            INTEGER NOT NULL DEFAULT 1,
    remote_status        TEXT NOT NULL DEFAULT 'CURRENT',
    last_synced_progress INTEGER NOT NULL DEFAULT 0,
    last_synced_at       TEXT,
    last_error           TEXT,
    updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_series_anilist_media ON series_anilist_links(anilist_media_id);
"#;

pub fn run_migrations(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version    INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
        );",
    )?;

    let current_version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;

    let now = chrono::Utc::now().to_rfc3339();

    if current_version < 1 {
        conn.execute_batch(MIGRATION_001_INITIAL)?;
        conn.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?1)",
            params![now],
        )?;
    }

    if current_version < 2 {
        conn.execute_batch(MIGRATION_002_LIBRARY_SOURCES)?;
        conn.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?1)",
            params![now],
        )?;
    }

    if current_version < 3 {
        conn.execute_batch(MIGRATION_003_CATEGORY_ICON)?;
        conn.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?1)",
            params![now],
        )?;
    }

    if current_version < 4 {
        // Must disable foreign_keys outside the transaction so DROP TABLE library_sources
        // does not CASCADE-delete existing linked rows from `books`.
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let tx_res = (|| -> Result<()> {
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            if let Err(err) = (|| -> Result<()> {
                conn.execute_batch(MIGRATION_004_LIBRARY_SOURCE_FILE_MODE)?;
                conn.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (4, ?1)",
                    params![now],
                )?;
                Ok(())
            })() {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(err);
            }
            conn.execute_batch("COMMIT;")?;
            Ok(())
        })();
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
        tx_res?;
    }

    let has_cover_book_col: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('series') WHERE name = 'cover_book_id'",
        [],
        |row| row.get(0),
    )?;
    if !has_cover_book_col {
        conn.execute_batch(MIGRATION_005_SERIES_COVER_BOOK)?;
    }
    if current_version < 5 {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (5, ?1)",
            params![now],
        )?;
    }

    conn.execute_batch(MIGRATION_006_SERIES_COVER_BOOKS)?;
    if current_version < 6 {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (6, ?1)",
            params![now],
        )?;
    }

    let has_manga_cover_offset_col: bool = conn.query_row(
        "SELECT COUNT(*) > 0 FROM pragma_table_info('books') WHERE name = 'manga_cover_offset'",
        [],
        |row| row.get(0),
    )?;
    if !has_manga_cover_offset_col {
        conn.execute_batch(MIGRATION_007_MANGA_COVER_OFFSET)?;
    }
    if current_version < 7 {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (7, ?1)",
            params![now],
        )?;
    }

    conn.execute_batch(MIGRATION_008_SERIES_SUWAYOMI_LINKS)?;
    if current_version < 8 {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (8, ?1)",
            params![now],
        )?;
    }

    conn.execute_batch(MIGRATION_009_SERIES_ANILIST_LINKS)?;
    if current_version < 9 {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (9, ?1)",
            params![now],
        )?;
    }

    seed_default_categories(conn, &now)?;
    Ok(())
}

fn seed_default_categories(conn: &Connection, now: &str) -> Result<()> {
    for (idx, (folder_name, slug, kind)) in DEFAULT_CATEGORIES.iter().enumerate() {
        conn.execute(
            "INSERT OR IGNORE INTO categories (name, slug, folder_name, kind, sort_order, is_default, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)",
            params![folder_name, slug, folder_name, kind, (idx as i64 + 1) * 10, now],
        )?;
    }
    Ok(())
}
