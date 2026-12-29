use crate::formats::archive::{read_archive_entry_direct, sanitize_entry_path};
use crate::formats::{FormatError, FormatKind, ResourcePayload};
use crate::portable::{PortableError, PortablePaths};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use tauri::http::StatusCode;
use thiserror::Error;

/// Default in-memory LRU byte budget for streamed archive/document resources (96 MiB).
pub const DEFAULT_CACHE_CAPACITY_BYTES: usize = 96 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum StreamResourceError {
    #[error("invalid or unsafe resource path: {0}")]
    InvalidPath(String),
    #[error("book not found in library: {0}")]
    BookNotFound(i64),
    #[error("resource not found inside book: {0}")]
    ResourceNotFound(String),
    #[error("unsupported format for resource streaming: {0}")]
    UnsupportedFormat(String),
    #[error("database error resolving book resource: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("portable path error: {0}")]
    Portable(#[from] PortableError),
    #[error("format read error: {0}")]
    Format(#[from] FormatError),
}

impl StreamResourceError {
    /// Map streaming errors to HTTP status codes for `olive://book/{id}/{entry_path}`.
    pub fn status_code(&self) -> StatusCode {
        match self {
            StreamResourceError::InvalidPath(_) | StreamResourceError::Portable(_) => {
                StatusCode::FORBIDDEN
            }
            StreamResourceError::BookNotFound(_) | StreamResourceError::ResourceNotFound(_) => {
                StatusCode::NOT_FOUND
            }
            StreamResourceError::UnsupportedFormat(_) => StatusCode::NOT_IMPLEMENTED,
            StreamResourceError::Format(FormatError::ResourceNotFound(_)) => StatusCode::NOT_FOUND,
            StreamResourceError::Format(FormatError::Unsupported(_)) => StatusCode::NOT_IMPLEMENTED,
            StreamResourceError::Format(FormatError::Io(_)) | StreamResourceError::Database(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    book_id: i64,
    entry_path: String,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    payload: ResourcePayload,
    byte_size: usize,
    generation: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheStats {
    pub current_bytes: usize,
    pub max_bytes: usize,
    pub entry_count: usize,
    pub hits: u64,
    pub misses: u64,
    pub evictions: u64,
}

struct LruInner {
    max_bytes: usize,
    current_bytes: usize,
    next_generation: u64,
    entries: HashMap<CacheKey, CacheEntry>,
    order: BTreeMap<u64, CacheKey>,
    hits: u64,
    misses: u64,
    evictions: u64,
}

impl LruInner {
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            current_bytes: 0,
            next_generation: 1,
            entries: HashMap::new(),
            order: BTreeMap::new(),
            hits: 0,
            misses: 0,
            evictions: 0,
        }
    }

    fn alloc_generation(&mut self) -> u64 {
        let gen_id = self.next_generation;
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        gen_id
    }

    fn get(&mut self, key: &CacheKey) -> Option<ResourcePayload> {
        let Some(entry) = self.entries.get_mut(key) else {
            self.misses += 1;
            return None;
        };

        let old_gen = entry.generation;
        let new_gen = self.next_generation;
        self.next_generation = self.next_generation.wrapping_add(1).max(1);

        entry.generation = new_gen;
        let payload = entry.payload.clone();

        self.order.remove(&old_gen);
        self.order.insert(new_gen, key.clone());
        self.hits += 1;

        Some(payload)
    }

    fn insert(&mut self, key: CacheKey, payload: ResourcePayload) {
        let byte_size = payload.bytes.len();
        if self.max_bytes == 0 || byte_size > self.max_bytes {
            // Do not cache an entry larger than the total budget (avoid flushing warm entries).
            return;
        }

        if let Some(existing) = self.entries.remove(&key) {
            self.current_bytes = self.current_bytes.saturating_sub(existing.byte_size);
            self.order.remove(&existing.generation);
        }

        while self.current_bytes.saturating_add(byte_size) > self.max_bytes {
            let Some((_, oldest_key)) = self.order.pop_first() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest_key) {
                self.current_bytes = self.current_bytes.saturating_sub(evicted.byte_size);
                self.evictions += 1;
            }
        }

        let gen_id = self.alloc_generation();
        self.order.insert(gen_id, key.clone());
        self.entries.insert(
            key,
            CacheEntry {
                payload,
                byte_size,
                generation: gen_id,
            },
        );
        self.current_bytes = self.current_bytes.saturating_add(byte_size);
    }

    fn invalidate_book(&mut self, book_id: i64) {
        let keys_to_remove: Vec<CacheKey> = self
            .entries
            .keys()
            .filter(|k| k.book_id == book_id)
            .cloned()
            .collect();

        for key in keys_to_remove {
            if let Some(removed) = self.entries.remove(&key) {
                self.current_bytes = self.current_bytes.saturating_sub(removed.byte_size);
                self.order.remove(&removed.generation);
            }
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.current_bytes = 0;
    }

    fn stats(&self) -> CacheStats {
        CacheStats {
            current_bytes: self.current_bytes,
            max_bytes: self.max_bytes,
            entry_count: self.entries.len(),
            hits: self.hits,
            misses: self.misses,
            evictions: self.evictions,
        }
    }
}

/// Thread-safe byte-budgeted LRU cache for `olive://book/{id}/{entry_path}` resource streaming.
///
/// Keeps streamed archive images and assets in bounded RAM (96 MiB default cap)
/// so archives never need to be extracted to disk.
pub struct ResourceCache {
    inner: Mutex<LruInner>,
}

impl Default for ResourceCache {
    fn default() -> Self {
        Self::with_default_capacity()
    }
}

impl ResourceCache {
    /// Create a cache with an explicit maximum byte budget.
    pub fn new(max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(LruInner::new(max_bytes)),
        }
    }

    /// Create a cache with the default 96 MiB byte budget.
    pub fn with_default_capacity() -> Self {
        Self::new(DEFAULT_CACHE_CAPACITY_BYTES)
    }

    /// Retrieve a cached resource and mark it as most-recently used.
    pub fn get(&self, book_id: i64, entry_path: &str) -> Option<ResourcePayload> {
        let key = CacheKey {
            book_id,
            entry_path: entry_path.to_string(),
        };
        let mut guard = self.inner.lock().ok()?;
        guard.get(&key)
    }

    /// Insert a resource into the cache, evicting least-recently-used items as needed
    /// to stay within the configured byte budget.
    pub fn insert(&self, book_id: i64, entry_path: &str, payload: ResourcePayload) {
        let key = CacheKey {
            book_id,
            entry_path: entry_path.to_string(),
        };
        if let Ok(mut guard) = self.inner.lock() {
            guard.insert(key, payload);
        }
    }

    /// Remove all cached entries belonging to a specific `book_id`.
    pub fn invalidate_book(&self, book_id: i64) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.invalidate_book(book_id);
        }
    }

    /// Empty the entire cache.
    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear();
        }
    }

    /// Snapshot current usage, hit/miss counters, and eviction count.
    pub fn stats(&self) -> CacheStats {
        self.inner
            .lock()
            .map(|guard| guard.stats())
            .unwrap_or_default()
    }
}

/// Process-wide shared 96 MiB `ResourceCache` so both the `olive://` URI handler
/// and Tauri IPC commands share cached archive pages transparently.
pub fn shared_resource_cache() -> &'static ResourceCache {
    static SHARED: OnceLock<ResourceCache> = OnceLock::new();
    SHARED.get_or_init(ResourceCache::with_default_capacity)
}

/// Decode percent-encoded URI segments and validate against path traversal attacks.
pub fn decode_and_sanitize_entry_path(raw_entry_path: &str) -> Result<String, StreamResourceError> {
    let trimmed = raw_entry_path.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(StreamResourceError::InvalidPath(
            "empty resource entry path".to_string(),
        ));
    }

    // Reject obvious encoded traversal before decoding too.
    let lower_raw = trimmed.to_ascii_lowercase();
    if lower_raw.contains("%2e%2e") || lower_raw.contains("%00") || trimmed.contains('\0') {
        return Err(StreamResourceError::InvalidPath(raw_entry_path.to_string()));
    }

    let decoded = percent_decode(trimmed)?;
    sanitize_entry_path(&decoded)
        .map_err(|_| StreamResourceError::InvalidPath(raw_entry_path.to_string()))
}

fn percent_decode(input: &str) -> Result<String, StreamResourceError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(StreamResourceError::InvalidPath(input.to_string()));
            }
            let hi = hex_nibble(bytes[i + 1])
                .ok_or_else(|| StreamResourceError::InvalidPath(input.to_string()))?;
            let lo = hex_nibble(bytes[i + 2])
                .ok_or_else(|| StreamResourceError::InvalidPath(input.to_string()))?;
            let decoded_byte = (hi << 4) | lo;
            if decoded_byte == 0 {
                return Err(StreamResourceError::InvalidPath(input.to_string()));
            }
            out.push(decoded_byte);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }

    String::from_utf8(out).map_err(|_| StreamResourceError::InvalidPath(input.to_string()))
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn resolve_format_kind(format_str: &str, is_folder: bool) -> Option<FormatKind> {
    if is_folder || format_str.eq_ignore_ascii_case("folder") {
        return Some(FormatKind::ImageFolder);
    }
    FormatKind::from_extension(format_str)
}

pub struct BookStreamTarget {
    pub abs_path: std::path::PathBuf,
    pub format_kind: FormatKind,
}

/// Resolve the on-disk target and format for a book resource while holding the
/// SQLite lock briefly, so callers can drop the lock before archive/CLI I/O.
pub fn resolve_book_stream_target(
    paths: &PortablePaths,
    conn: &Connection,
    book_id: i64,
) -> Result<BookStreamTarget, StreamResourceError> {
    let row: Option<(String, Option<i64>, String, i64, i64)> = conn
        .query_row(
            "SELECT relative_path, source_id, format, is_folder, missing FROM books WHERE id = ?1",
            params![book_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;

    let Some((relative_path, source_id, format_str, is_folder_int, missing)) = row else {
        return Err(StreamResourceError::BookNotFound(book_id));
    };

    if missing != 0 {
        return Err(StreamResourceError::BookNotFound(book_id));
    }

    let abs_path = crate::db::resolve_book_disk_path(paths, conn, source_id, &relative_path)
        .map_err(StreamResourceError::InvalidPath)?;
    let is_folder = is_folder_int != 0;

    let Some(format_kind) = resolve_format_kind(&format_str, is_folder) else {
        return Err(StreamResourceError::UnsupportedFormat(format_str));
    };

    match format_kind {
        FormatKind::Cbz
        | FormatKind::Cb7
        | FormatKind::Cbr
        | FormatKind::ImageFolder
        | FormatKind::Epub => Ok(BookStreamTarget {
            abs_path,
            format_kind,
        }),
        _ => Err(StreamResourceError::UnsupportedFormat(format_str)),
    }
}

/// Stream a resource using an already-resolved on-disk target without holding
/// the global SQLite mutex across archive decompression or external CLI calls.
/// Callers are expected to check `cache.get(book_id, clean_entry)` first.
pub fn stream_book_resource_resolved(
    cache: &ResourceCache,
    book_id: i64,
    target: &BookStreamTarget,
    clean_entry: &str,
) -> Result<ResourcePayload, StreamResourceError> {
    let payload = read_archive_entry_direct(&target.abs_path, target.format_kind, clean_entry)?;
    cache.insert(book_id, clean_entry, payload.clone());
    Ok(payload)
}

/// Stream a single archive or folder resource (`olive://book/{book_id}/{entry_path}`)
/// with strict path traversal protection and bounded in-memory LRU caching.
///
/// Never unpacks archives to disk.
pub fn stream_book_resource(
    paths: &PortablePaths,
    conn: &Connection,
    cache: &ResourceCache,
    book_id: i64,
    entry_path: &str,
) -> Result<ResourcePayload, StreamResourceError> {
    let clean_entry = decode_and_sanitize_entry_path(entry_path)?;

    if let Some(cached) = cache.get(book_id, &clean_entry) {
        return Ok(cached);
    }

    let target = resolve_book_stream_target(paths, conn, book_id)?;
    stream_book_resource_resolved(cache, book_id, &target, &clean_entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_and_migrate, upsert_scanned_book, ScannedBookInput};
    use std::fs::{self, File};
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn make_payload(size: usize, fill: u8) -> ResourcePayload {
        ResourcePayload {
            mime_type: "image/png".to_string(),
            bytes: vec![fill; size],
        }
    }

    #[test]
    fn lru_cache_evicts_least_recently_used_by_byte_budget() {
        let cache = ResourceCache::new(100);

        cache.insert(1, "p1.png", make_payload(40, 1));
        cache.insert(1, "p2.png", make_payload(40, 2));

        // Access p1 so p2 becomes least-recently used.
        let hit = cache.get(1, "p1.png").expect("p1 hit");
        assert_eq!(hit.bytes, vec![1; 40]);

        // Inserting 40 bytes exceeds 100-byte cap (80 + 40 > 100), so p2 must be evicted.
        cache.insert(1, "p3.png", make_payload(40, 3));

        assert!(cache.get(1, "p2.png").is_none());
        assert!(cache.get(1, "p1.png").is_some());
        assert!(cache.get(1, "p3.png").is_some());

        let stats = cache.stats();
        assert_eq!(stats.current_bytes, 80);
        assert_eq!(stats.entry_count, 2);
        assert_eq!(stats.evictions, 1);
        assert_eq!(stats.hits, 3);
        assert_eq!(stats.misses, 1);
    }

    #[test]
    fn lru_cache_skips_oversized_entries_and_reclaims_bytes_on_replace_and_invalidate() {
        let cache = ResourceCache::new(100);
        cache.insert(1, "a.png", make_payload(50, 7));
        cache.insert(2, "b.png", make_payload(30, 8));

        // Oversized payload (> 100 bytes) must not evict existing warm entries.
        cache.insert(1, "huge.png", make_payload(150, 9));
        assert!(cache.get(1, "huge.png").is_none());
        assert_eq!(cache.stats().current_bytes, 80);

        // Replacing existing key updates byte count accurately.
        cache.insert(1, "a.png", make_payload(20, 7));
        assert_eq!(cache.stats().current_bytes, 50);

        // Invalidating book 1 removes only book 1 entries.
        cache.invalidate_book(1);
        assert!(cache.get(1, "a.png").is_none());
        assert!(cache.get(2, "b.png").is_some());
        assert_eq!(cache.stats().current_bytes, 30);
    }

    #[test]
    fn stream_book_resource_streams_cbz_and_folder_with_cache_and_traversal_guards() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("ensure dirs");

        let conn = open_and_migrate(&paths.db_path).expect("db");

        // Create a CBZ inside ./library/Manga/
        let cbz_abs = paths.library_dir.join("Manga").join("Test Vol.cbz");
        {
            let file = File::create(&cbz_abs).expect("create cbz");
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("Chapter 01/page 01.png", opts)
                .expect("start entry");
            zip.write_all(b"PNG_DATA_01").expect("write entry");
            zip.finish().expect("finish zip");
        }

        let (cbz_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Test Vol".to_string(),
                author: None,
                series_name: None,
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Test Vol.cbz".to_string(),
                is_folder: false,
                file_size: 128,
                content_hash: "cbz-hash".to_string(),
            },
        )
        .expect("insert cbz");

        // Create a loose image folder inside ./library/Comics/
        let folder_abs = paths.library_dir.join("Comics").join("Issue 01");
        fs::create_dir_all(&folder_abs).expect("mkdir");
        fs::write(folder_abs.join("001.webp"), b"WEBP_DATA_01").expect("write webp");

        let (folder_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Issue 01".to_string(),
                author: None,
                series_name: None,
                category_folder: "Comics".to_string(),
                format: "folder".to_string(),
                relative_path: "Comics/Issue 01".to_string(),
                is_folder: true,
                file_size: 12,
                content_hash: "folder-hash".to_string(),
            },
        )
        .expect("insert folder");

        let cache = ResourceCache::new(1024 * 1024);

        // First read decodes from CBZ using percent-encoded URI path and populates cache.
        let p1 = stream_book_resource(
            &paths,
            &conn,
            &cache,
            cbz_id,
            "Chapter%2001/page%2001.png",
        )
        .expect("stream cbz page");
        assert_eq!(p1.mime_type, "image/png");
        assert_eq!(p1.bytes, b"PNG_DATA_01");
        assert_eq!(cache.stats().misses, 1);
        assert_eq!(cache.stats().hits, 0);

        // Second read must hit cache.
        let p1_again = stream_book_resource(
            &paths,
            &conn,
            &cache,
            cbz_id,
            "Chapter%2001/page%2001.png",
        )
        .expect("cached cbz page");
        assert_eq!(p1_again.bytes, b"PNG_DATA_01");
        assert_eq!(cache.stats().hits, 1);

        // Stream from loose folder.
        let folder_img =
            stream_book_resource(&paths, &conn, &cache, folder_id, "001.webp").expect("folder img");
        assert_eq!(folder_img.mime_type, "image/webp");
        assert_eq!(folder_img.bytes, b"WEBP_DATA_01");

        // Traversal attacks must return InvalidPath (HTTP 403).
        for bad in [
            "../data/library.db",
            "%2e%2e/data/library.db",
            "Chapter 01/../../secret.txt",
            "C:/Windows/win.ini",
            "",
        ] {
            let err = stream_book_resource(&paths, &conn, &cache, cbz_id, bad)
                .expect_err("expected traversal rejection");
            assert_eq!(err.status_code(), StatusCode::FORBIDDEN);
        }
    }
}
