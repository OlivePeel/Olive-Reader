pub mod cache;

use crate::library::fonts::{read_custom_font_bytes, FontError};
use crate::portable::PortablePaths;
use crate::protocol::cache::{
    decode_and_sanitize_entry_path, shared_resource_cache,
};
use rusqlite::Connection;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use tauri::http::{header, Request, Response, StatusCode};

/// Handle requests for the custom `olive://` URI protocol.
///
/// Supported routes:
/// - `olive://local/health` -> JSON readiness payload
/// - `olive://cover/{book_id}` -> cached cover thumbnail from `./data/cache/covers/`
/// - `olive://font/{file_name}` -> user drop-in font from `./data/fonts/`
/// - `olive://book/{book_id}/{entry_path}` -> streamed archive/EPUB/folder resource via 96 MiB LRU cache
pub fn handle_request(
    paths: &PortablePaths,
    db: &Mutex<Connection>,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let uri = request.uri();
    let raw_host = uri.host().unwrap_or_default();
    let raw_path = uri.path();

    // Reject path traversal segments unconditionally.
    if contains_traversal(raw_path) {
        return json_response(
            StatusCode::FORBIDDEN,
            r#"{"error":"invalid resource path"}"#,
        );
    }

    // Normalize Windows WebView2 `http://olive.localhost/<host>/<rest>` and wry-rewritten
    // `olive://localhost/<host>/<rest>` forms as well as direct `olive://<host>/<rest>`.
    let (host, route_path): (&str, String) = if raw_host.eq_ignore_ascii_case("localhost")
        || raw_host.eq_ignore_ascii_case("olive.localhost")
    {
        let trimmed = raw_path.trim_start_matches('/');
        match trimmed.split_once('/') {
            Some((h, rest)) => (h, format!("/{rest}")),
            None => (trimmed, "/".to_string()),
        }
    } else {
        (raw_host, raw_path.to_string())
    };

    match host {
        "local" => match route_path.as_str() {
            "/health" | "/" => {
                let body = format!(
                    r#"{{"status":"ok","protocol":"olive","portableRoot":"{}"}}"#,
                    escape_json(&paths.root.to_string_lossy())
                );
                json_response(StatusCode::OK, &body)
            }
            _ => json_response(StatusCode::NOT_FOUND, r#"{"error":"unknown local route"}"#),
        },
        "cover" => {
            let trimmed = route_path.trim_start_matches('/');
            if trimmed.is_empty()
                || !trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return json_response(StatusCode::BAD_REQUEST, r#"{"error":"invalid cover id"}"#);
            }

            for ext in ["png", "webp", "jpg", "jpeg"] {
                let candidate = paths.covers_dir.join(format!("{trimmed}.{ext}"));
                if candidate.is_file() {
                    if let Ok(bytes) = fs::read(&candidate) {
                        return bytes_response(StatusCode::OK, mime_from_path(&candidate), bytes);
                    }
                }
            }

            json_response(StatusCode::NOT_FOUND, r#"{"error":"cover not cached"}"#)
        }
        "font" => {
            let raw_name = route_path.trim_start_matches('/');
            let decoded_name = match decode_and_sanitize_entry_path(raw_name) {
                Ok(name) if !name.contains('/') => name,
                _ => {
                    return json_response(
                        StatusCode::FORBIDDEN,
                        r#"{"error":"invalid font filename"}"#,
                    );
                }
            };

            match read_custom_font_bytes(paths, &decoded_name) {
                Ok((info, bytes)) => bytes_response(StatusCode::OK, &info.mime_type, bytes),
                Err(FontError::NotFound(_)) => {
                    json_response(StatusCode::NOT_FOUND, r#"{"error":"font not found"}"#)
                }
                Err(FontError::InvalidFileName(_) | FontError::UnsupportedFormat(_)) => {
                    json_response(StatusCode::FORBIDDEN, r#"{"error":"invalid font request"}"#)
                }
                Err(err) => json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!(r#"{{"error":"{}"}}"#, escape_json(&err.to_string())),
                ),
            }
        }
        "book" => {
            let trimmed = route_path.trim_start_matches('/');
            let Some((id_str, entry_path)) = trimmed.split_once('/') else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    r#"{"error":"expected olive://book/{id}/{entry_path}"}"#,
                );
            };
            let Ok(book_id) = id_str.parse::<i64>() else {
                return json_response(StatusCode::BAD_REQUEST, r#"{"error":"invalid book id"}"#);
            };

            let clean_entry = match decode_and_sanitize_entry_path(entry_path) {
                Ok(clean) => clean,
                Err(err) => {
                    return json_response(
                        err.status_code(),
                        &format!(r#"{{"error":"{}"}}"#, escape_json(&err.to_string())),
                    );
                }
            };

            // Fast path: serve directly from the 96 MiB in-memory LRU cache without locking SQLite.
            let cache = shared_resource_cache();
            if let Some(cached) = cache.get(book_id, &clean_entry) {
                return bytes_response(StatusCode::OK, &cached.mime_type, cached.bytes);
            }

            let target = {
                let Ok(guard) = db.lock() else {
                    return json_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        r#"{"error":"database lock poisoned"}"#,
                    );
                };
                match crate::protocol::cache::resolve_book_stream_target(paths, &guard, book_id) {
                    Ok(t) => t,
                    Err(err) => {
                        return json_response(
                            err.status_code(),
                            &format!(r#"{{"error":"{}"}}"#, escape_json(&err.to_string())),
                        );
                    }
                }
            };

            match crate::protocol::cache::stream_book_resource_resolved(
                cache,
                book_id,
                &target,
                &clean_entry,
            ) {
                Ok(payload) => bytes_response(StatusCode::OK, &payload.mime_type, payload.bytes),
                Err(err) => json_response(
                    err.status_code(),
                    &format!(r#"{{"error":"{}"}}"#, escape_json(&err.to_string())),
                ),
            }
        }
        _ => json_response(StatusCode::NOT_FOUND, r#"{"error":"unknown olive host"}"#),
    }
}

fn contains_traversal(raw_path: &str) -> bool {
    let decoded_check = raw_path.replace('\\', "/");
    if decoded_check.contains('\0')
        || decoded_check.contains("%2e%2e")
        || decoded_check.contains("%2E%2E")
        || decoded_check.contains("%2e%2E")
        || decoded_check.contains("%2E%2e")
        || decoded_check.contains("%00")
    {
        return true;
    }
    decoded_check.split('/').any(|segment| segment == "..")
}

fn mime_from_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("webp") => "image/webp",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("avif") => "image/avif",
        Some("svg") => "image/svg+xml",
        Some("css") => "text/css; charset=utf-8",
        Some("html") | Some("xhtml") => "application/xhtml+xml; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        _ => "application/octet-stream",
    }
}

fn json_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    bytes_response(
        status,
        "application/json; charset=utf-8",
        body.as_bytes().to_vec(),
    )
}

fn bytes_response(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Vec::new())
                .expect("fallback response")
        })
}

fn escape_json(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_and_migrate, upsert_scanned_book, ScannedBookInput};
    use std::fs::File;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    #[test]
    fn traversal_check_catches_parent_segments() {
        assert!(contains_traversal("/1/../secret"));
        assert!(contains_traversal("/1/%2e%2e/secret"));
        assert!(contains_traversal("/1\\..\\secret"));
        assert!(!contains_traversal("/1/chapter-01/page-02.webp"));
    }

    #[test]
    fn handle_request_serves_health_cover_font_and_streamed_book_entry() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let conn = open_and_migrate(&paths.db_path).expect("db");

        // Write a cached cover PNG and custom font file.
        fs::write(paths.covers_dir.join("7.png"), b"PNG_COVER_BYTES").expect("cover");
        fs::write(paths.fonts_dir.join("BookFont.woff2"), b"WOFF2_BYTES").expect("font");

        // Write a CBZ archive inside ./library/Manga/
        let cbz_abs = paths.library_dir.join("Manga").join("Protocol Vol.cbz");
        {
            let file = File::create(&cbz_abs).expect("create cbz");
            let mut zip = ZipWriter::new(file);
            let opts =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zip.start_file("001.png", opts).expect("entry");
            zip.write_all(b"CBZ_PAGE_1").expect("write");
            zip.finish().expect("finish");
        }

        let (book_id, _) = upsert_scanned_book(
            &conn,
            &ScannedBookInput {
                title: "Protocol Vol".to_string(),
                author: None,
                series_name: None,
                category_folder: "Manga".to_string(),
                format: "cbz".to_string(),
                relative_path: "Manga/Protocol Vol.cbz".to_string(),
                is_folder: false,
                file_size: 64,
                content_hash: "proto-hash".to_string(),
            },
        )
        .expect("insert");

        let db = Mutex::new(conn);

        // Health route
        let req_health = Request::builder()
            .uri("olive://local/health")
            .body(Vec::new())
            .expect("req");
        let res_health = handle_request(&paths, &db, &req_health);
        assert_eq!(res_health.status(), StatusCode::OK);

        // Cover route with cache-buster query string (direct and wry-rewritten localhost forms)
        let req_cover = Request::builder()
            .uri("olive://cover/7?v=123")
            .body(Vec::new())
            .expect("req");
        let res_cover = handle_request(&paths, &db, &req_cover);
        assert_eq!(res_cover.status(), StatusCode::OK);
        assert_eq!(res_cover.body().as_slice(), b"PNG_COVER_BYTES");

        let req_cover_localhost = Request::builder()
            .uri("olive://localhost/cover/7?v=123")
            .body(Vec::new())
            .expect("req");
        let res_cover_localhost = handle_request(&paths, &db, &req_cover_localhost);
        assert_eq!(res_cover_localhost.status(), StatusCode::OK);
        assert_eq!(res_cover_localhost.body().as_slice(), b"PNG_COVER_BYTES");

        // Font route (direct and localhost forms)
        let req_font = Request::builder()
            .uri("olive://font/BookFont.woff2")
            .body(Vec::new())
            .expect("req");
        let res_font = handle_request(&paths, &db, &req_font);
        assert_eq!(res_font.status(), StatusCode::OK);
        assert_eq!(res_font.body().as_slice(), b"WOFF2_BYTES");

        let req_font_localhost = Request::builder()
            .uri("olive://localhost/font/BookFont.woff2")
            .body(Vec::new())
            .expect("req");
        let res_font_localhost = handle_request(&paths, &db, &req_font_localhost);
        assert_eq!(res_font_localhost.status(), StatusCode::OK);
        assert_eq!(res_font_localhost.body().as_slice(), b"WOFF2_BYTES");

        // Book route (direct olive://, wry olive://localhost/, and WebView2 http://olive.localhost/)
        let req_book = Request::builder()
            .uri(format!("olive://book/{book_id}/001.png"))
            .body(Vec::new())
            .expect("req");
        let res_book = handle_request(&paths, &db, &req_book);
        assert_eq!(res_book.status(), StatusCode::OK);
        assert_eq!(res_book.body().as_slice(), b"CBZ_PAGE_1");

        let req_book_localhost = Request::builder()
            .uri(format!("olive://localhost/book/{book_id}/001.png"))
            .body(Vec::new())
            .expect("req");
        let res_book_localhost = handle_request(&paths, &db, &req_book_localhost);
        assert_eq!(res_book_localhost.status(), StatusCode::OK);
        assert_eq!(res_book_localhost.body().as_slice(), b"CBZ_PAGE_1");

        let req_book_win = Request::builder()
            .uri(format!("http://olive.localhost/book/{book_id}/001.png"))
            .body(Vec::new())
            .expect("req");
        let res_book_win = handle_request(&paths, &db, &req_book_win);
        assert_eq!(res_book_win.status(), StatusCode::OK);
        assert_eq!(res_book_win.body().as_slice(), b"CBZ_PAGE_1");

        // Traversal attempt blocked
        let req_bad = Request::builder()
            .uri(format!("olive://book/{book_id}/../data/library.db"))
            .body(Vec::new())
            .expect("req");
        let res_bad = handle_request(&paths, &db, &req_bad);
        assert_eq!(res_bad.status(), StatusCode::FORBIDDEN);
    }
}
