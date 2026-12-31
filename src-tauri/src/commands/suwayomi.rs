use crate::commands::suwayomi_runtime::{
    clear_suwayomi_manga_cache, ensure_bundled_started_inner, SuwayomiRuntimeState,
};
use crate::commands::AppState;
use crate::library::scanner::{scan_library_with_mutex, ScanSummary};
use crate::logging;
use crate::portable::PortablePaths;
use crate::settings::AppSettings;
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use reqwest::{Client, StatusCode};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const MAX_THUMBNAIL_BYTES: usize = 4 * 1024 * 1024;
const MAX_ALL_SOURCES_QUERY: usize = 10;

#[derive(Debug, Clone)]
struct SuwayomiConfig {
    base_url: String,
    username: String,
    password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiServerInfo {
    pub name: String,
    pub version: String,
    pub revision: String,
    pub build_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiSourceDto {
    pub id: String,
    pub name: String,
    pub display_name: String,
    pub lang: String,
    pub icon_url: Option<String>,
    pub supports_latest: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiMangaItem {
    pub id: i64,
    pub title: String,
    pub thumbnail_url: Option<String>,
    pub source_id: String,
    pub author: Option<String>,
    pub artist: Option<String>,
    pub status: Option<String>,
    pub description: Option<String>,
    pub in_library: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiSearchResult {
    pub has_next_page: bool,
    pub mangas: Vec<SuwayomiMangaItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiChapterItem {
    pub id: i64,
    pub name: String,
    pub chapter_number: f64,
    pub upload_date: Option<String>,
    pub scanlator: Option<String>,
    pub page_count: i64,
    pub is_read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiMangaDetails {
    pub manga: SuwayomiMangaItem,
    pub chapters: Vec<SuwayomiChapterItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiDownloadChapterInput {
    pub chapter_id: i64,
    pub name: String,
    pub chapter_number: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiDownloadProgressEvent {
    pub chapter_id: i64,
    pub chapter_name: String,
    pub chapter_index: usize,
    pub total_chapters: usize,
    pub page_index: usize,
    pub page_count: usize,
    pub status: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiChapterDownloadOutcome {
    pub chapter_id: i64,
    pub chapter_name: String,
    pub ok: bool,
    pub relative_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiBatchDownloadResult {
    pub downloaded_count: usize,
    pub failed_count: usize,
    pub outcomes: Vec<SuwayomiChapterDownloadOutcome>,
    pub scan: ScanSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiQueuedDownloadItem {
    pub queue_id: String,
    pub manga_id: i64,
    pub source_id: String,
    pub series_title: String,
    pub author: Option<String>,
    pub description: Option<String>,
    pub target_category_folder: String,
    pub chapter_id: i64,
    pub chapter_name: String,
    pub chapter_number: f64,
    pub status: String,
    pub page_index: usize,
    pub page_count: usize,
    pub relative_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiSeriesLinkDto {
    pub series_id: i64,
    pub series_name: String,
    pub category_folder: String,
    pub suwayomi_manga_id: i64,
    pub suwayomi_source_id: String,
    pub manga_title: String,
    pub last_checked_at: Option<String>,
    pub last_known_chapter_number: Option<f64>,
    pub downloaded_chapter_count: usize,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiSeriesUpdateDto {
    pub link: SuwayomiSeriesLinkDto,
    pub local_book_count: usize,
    pub remote_chapter_count: usize,
    pub new_chapters: Vec<SuwayomiChapterItem>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiDownloadQueueSnapshot {
    pub items: Vec<SuwayomiQueuedDownloadItem>,
    pub worker_running: bool,
    pub is_scanning: bool,
    pub queued_count: usize,
    pub active_count: usize,
    pub completed_count: usize,
    pub failed_count: usize,
    pub last_scan: Option<ScanSummary>,
    pub last_error: Option<String>,
}

#[derive(Debug, Default)]
pub struct SuwayomiDownloadQueueState {
    next_id: u64,
    items: Vec<SuwayomiQueuedDownloadItem>,
    worker_running: bool,
    is_scanning: bool,
    pending_scan: bool,
    last_scan: Option<ScanSummary>,
    last_error: Option<String>,
}

fn is_active_download_status(status: &str) -> bool {
    matches!(status, "fetching_pages" | "downloading" | "packing")
}

fn is_pending_or_active_status(status: &str) -> bool {
    status == "queued" || is_active_download_status(status)
}

impl SuwayomiDownloadQueueState {
    pub fn snapshot(&self) -> SuwayomiDownloadQueueSnapshot {
        let mut queued_count = 0usize;
        let mut active_count = 0usize;
        let mut completed_count = 0usize;
        let mut failed_count = 0usize;

        for item in &self.items {
            match item.status.as_str() {
                "queued" => queued_count += 1,
                "fetching_pages" | "downloading" | "packing" => active_count += 1,
                "done" => completed_count += 1,
                "error" => failed_count += 1,
                _ => {}
            }
        }

        SuwayomiDownloadQueueSnapshot {
            items: self.items.clone(),
            worker_running: self.worker_running,
            is_scanning: self.is_scanning,
            queued_count,
            active_count,
            completed_count,
            failed_count,
            last_scan: self.last_scan.clone(),
            last_error: self.last_error.clone(),
        }
    }

    pub fn enqueue_chapters(
        &mut self,
        manga_id: i64,
        source_id: &str,
        series_title: &str,
        author: Option<String>,
        description: Option<String>,
        target_category_folder: &str,
        mut chapters: Vec<SuwayomiDownloadChapterInput>,
    ) -> usize {
        chapters.sort_by(|a, b| compare_chapter_numbers_asc(a.chapter_number, a.chapter_id, b.chapter_number, b.chapter_id));

        let mut added = 0usize;
        for ch in chapters {
            let duplicate = self
                .items
                .iter()
                .any(|existing| existing.chapter_id == ch.chapter_id && is_pending_or_active_status(&existing.status));
            if duplicate {
                continue;
            }
            self.next_id += 1;
            let queue_id = format!("dl-{}", self.next_id);
            self.items.push(SuwayomiQueuedDownloadItem {
                queue_id,
                manga_id,
                source_id: source_id.to_string(),
                series_title: series_title.to_string(),
                author: author.clone(),
                description: description.clone(),
                target_category_folder: target_category_folder.to_string(),
                chapter_id: ch.chapter_id,
                chapter_name: ch.name,
                chapter_number: ch.chapter_number,
                status: "queued".to_string(),
                page_index: 0,
                page_count: 0,
                relative_path: None,
                error: None,
            });
            added += 1;
        }
        added
    }

    pub fn cancel_item(&mut self, queue_id: &str) -> bool {
        if let Some(item) = self.items.iter_mut().find(|i| i.queue_id == queue_id) {
            if is_pending_or_active_status(&item.status) {
                item.status = "cancelled".to_string();
                item.error = Some("Cancelled by user.".to_string());
                return true;
            }
        }
        false
    }

    pub fn cancel_all(&mut self) -> usize {
        let mut count = 0usize;
        for item in &mut self.items {
            if is_pending_or_active_status(&item.status) {
                item.status = "cancelled".to_string();
                item.error = Some("Cancelled by user.".to_string());
                count += 1;
            }
        }
        count
    }

    pub fn clear_finished(&mut self) {
        self.items
            .retain(|item| is_pending_or_active_status(&item.status));
        self.last_error = None;
    }
}

fn compare_chapter_numbers_asc(
    a_num: f64,
    a_id: i64,
    b_num: f64,
    b_id: i64,
) -> std::cmp::Ordering {
    let a_valid = a_num.is_finite() && a_num >= 0.0;
    let b_valid = b_num.is_finite() && b_num >= 0.0;
    match (a_valid, b_valid) {
        (true, true) => a_num.total_cmp(&b_num).then_with(|| a_id.cmp(&b_id)),
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        (false, false) => a_id.cmp(&b_id),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiExtensionDto {
    pub pkg_name: String,
    pub name: String,
    pub lang: String,
    pub version_name: String,
    pub is_installed: bool,
    pub is_obsolete: bool,
    pub has_update: bool,
    pub icon_url: Option<String>,
}

// =========================================================================
// Helpers
// =========================================================================

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Suwayomi server URL is not configured.".to_string());
    }
    let after_scheme = if let Some(rest) = trimmed.strip_prefix("http://") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
        rest
    } else {
        return Err("Server URL must start with http:// or https://".to_string());
    };
    let host_part = after_scheme.split('/').next().unwrap_or("").trim();
    if host_part.is_empty() || host_part.contains(char::is_whitespace) {
        return Err("Server URL must include a valid host (for example http://127.0.0.1:4567).".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn resolve_server_asset_url(base_url: &str, raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("Empty asset URL.".to_string());
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Ok(trimmed.to_string());
    }
    if trimmed.starts_with('/') {
        Ok(format!("{base_url}{trimmed}"))
    } else {
        Ok(format!("{base_url}/{trimmed}"))
    }
}

async fn resolve_active_config_from_parts(
    paths: &PortablePaths,
    settings: &Arc<Mutex<AppSettings>>,
    suwayomi_runtime: &Arc<Mutex<SuwayomiRuntimeState>>,
) -> Result<SuwayomiConfig, String> {
    let (mode, raw_url, username, password) = {
        let guard = settings
            .lock()
            .map_err(|_| "settings lock poisoned".to_string())?;
        (
            guard.suwayomi_mode.clone(),
            guard.suwayomi_url.clone(),
            guard.suwayomi_username.trim().to_string(),
            guard.suwayomi_password.clone(),
        )
    };

    if mode != "external" {
        let base_url = ensure_bundled_started_inner(None, paths, suwayomi_runtime).await?;
        return Ok(SuwayomiConfig {
            base_url,
            username: String::new(),
            password: String::new(),
        });
    }

    let base_url = normalize_server_url(&raw_url)?;
    Ok(SuwayomiConfig {
        base_url,
        username,
        password,
    })
}

async fn resolve_active_config(state: &AppState) -> Result<SuwayomiConfig, String> {
    resolve_active_config_from_parts(&state.paths, &state.settings, &state.suwayomi_runtime).await
}

fn build_http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(concat!("OliveReader/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize HTTP client: {e}"))
}

async fn graphql_request(
    client: &Client,
    config: &SuwayomiConfig,
    query: &str,
    variables: Value,
) -> Result<Value, String> {
    let endpoint = format!("{}/api/graphql", config.base_url);
    let mut req = client.post(&endpoint).json(&json!({
        "query": query,
        "variables": variables,
    }));

    if !config.username.is_empty() || !config.password.is_empty() {
        req = req.basic_auth(&config.username, Some(&config.password));
    }

    let response = req.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("Timed out connecting to Suwayomi at {}.", config.base_url)
        } else if e.is_connect() {
            format!(
                "Could not connect to Suwayomi at {}. Make sure Suwayomi-Server is running.",
                config.base_url
            )
        } else {
            format!("Suwayomi request failed: {e}")
        }
    })?;

    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        return Err("Suwayomi rejected the username or password (HTTP 401).".to_string());
    }
    if status == StatusCode::FORBIDDEN {
        return Err("Suwayomi refused access (HTTP 403).".to_string());
    }
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(180).collect();
        return Err(if snippet.trim().is_empty() {
            format!("Suwayomi returned HTTP {status}.")
        } else {
            format!("Suwayomi returned HTTP {status}: {snippet}")
        });
    }

    let payload: Value = response
        .json()
        .await
        .map_err(|e| format!("Invalid JSON response from Suwayomi: {e}"))?;

    let data = payload.get("data");
    let has_data = data.map(|v| !v.is_null()).unwrap_or(false);

    if !has_data {
        if let Some(msg) = payload
            .get("errors")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|err| err.get("message"))
            .and_then(Value::as_str)
        {
            return Err(format!("Suwayomi error: {msg}"));
        }
        return Err("Suwayomi returned an empty GraphQL response.".to_string());
    }

    Ok(data.cloned().unwrap_or(Value::Null))
}

fn is_reserved_windows_name(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn sanitize_fs_component(raw: &str, fallback: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let illegal = ch.is_control()
            || matches!(
                ch,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            );
        if illegal {
            cleaned.push(' ');
        } else {
            cleaned.push(ch);
        }
    }

    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let truncated: String = trimmed.chars().take(120).collect();
    let final_str = truncated.trim_matches(|c: char| c == '.' || c.is_whitespace());

    if final_str.is_empty() {
        return fallback.to_string();
    }

    if is_reserved_windows_name(final_str) {
        return format!("{final_str}_");
    }

    final_str.to_string()
}

fn format_chapter_number_tag(chapter_number: f64) -> Option<String> {
    if !chapter_number.is_finite() || chapter_number < 0.0 {
        return None;
    }
    let rounded = chapter_number.round();
    if (chapter_number - rounded).abs() < 1e-6 {
        Some(format!("Ch {:03}", rounded as i64))
    } else {
        let int_part = chapter_number.trunc() as i64;
        let frac = format!("{:.3}", chapter_number - chapter_number.trunc());
        let frac_trimmed = frac.trim_start_matches('0').trim_end_matches('0');
        if frac_trimmed == "." || frac_trimmed.is_empty() {
            Some(format!("Ch {:03}", int_part))
        } else {
            Some(format!("Ch {:03}{frac_trimmed}", int_part))
        }
    }
}

pub fn format_chapter_filename(chapter_number: f64, chapter_name: &str, chapter_id: i64) -> String {
    let clean_name = sanitize_fs_component(chapter_name, "");
    let fallback_name = format!("Chapter {chapter_id}");

    if let Some(tag) = format_chapter_number_tag(chapter_number) {
        if clean_name.is_empty() {
            return format!("{tag}.cbz");
        }
        let lower_name = clean_name.to_ascii_lowercase();
        let num_plain = if (chapter_number - chapter_number.round()).abs() < 1e-6 {
            (chapter_number.round() as i64).to_string()
        } else {
            format!("{}", chapter_number)
        };
        let redundant_prefixes = [
            format!("chapter {num_plain}"),
            format!("ch {num_plain}"),
            format!("ch.{num_plain}"),
            format!("ch. {num_plain}"),
        ];
        let is_exact_redundant = redundant_prefixes.iter().any(|p| lower_name == *p);
        if is_exact_redundant {
            return format!("{tag}.cbz");
        }
        let combined = format!("{tag} - {clean_name}");
        let capped: String = combined.chars().take(120).collect();
        return format!("{}.cbz", capped.trim_end_matches(|c: char| c == '.' || c.is_whitespace()));
    }

    if clean_name.is_empty() {
        format!("{fallback_name}.cbz")
    } else {
        format!("{clean_name}.cbz")
    }
}

fn infer_image_extension(content_type: Option<&str>, bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return "png";
    }
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return "jpg";
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "webp";
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return "gif";
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"avif" || brand == b"avis" {
            return "avif";
        }
    }

    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("png") {
            return "png";
        }
        if lower.contains("webp") {
            return "webp";
        }
        if lower.contains("avif") {
            return "avif";
        }
        if lower.contains("gif") {
            return "gif";
        }
        if lower.contains("jpeg") || lower.contains("jpg") {
            return "jpg";
        }
    }

    "jpg"
}

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn build_comic_info_xml(
    series: &str,
    chapter_title: &str,
    chapter_number: f64,
    author: Option<&str>,
    description: Option<&str>,
    page_count: usize,
) -> String {
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<ComicInfo xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">\n",
    );
    xml.push_str(&format!("  <Title>{}</Title>\n", xml_escape(chapter_title)));
    xml.push_str(&format!("  <Series>{}</Series>\n", xml_escape(series)));
    if chapter_number.is_finite() && chapter_number >= 0.0 {
        let num_str = if (chapter_number - chapter_number.round()).abs() < 1e-6 {
            (chapter_number.round() as i64).to_string()
        } else {
            format!("{chapter_number}")
        };
        xml.push_str(&format!("  <Number>{num_str}</Number>\n"));
    }
    if let Some(writer) = author.map(str::trim).filter(|s| !s.is_empty()) {
        xml.push_str(&format!("  <Writer>{}</Writer>\n", xml_escape(writer)));
    }
    if let Some(summary) = description.map(str::trim).filter(|s| !s.is_empty()) {
        xml.push_str(&format!("  <Summary>{}</Summary>\n", xml_escape(summary)));
    }
    xml.push_str(&format!("  <PageCount>{page_count}</PageCount>\n"));
    xml.push_str("</ComicInfo>\n");
    xml
}

pub fn write_cbz_atomic(
    dest_path: &Path,
    pages: &[(String, Vec<u8>)],
    comic_info_xml: &str,
) -> Result<(), String> {
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create target folder {}: {e}", parent.display()))?;
    }

    let tmp_path = dest_path.with_extension("cbz.part");
    let write_res = (|| -> Result<(), String> {
        let file = File::create(&tmp_path)
            .map_err(|e| format!("failed to create temporary CBZ {}: {e}", tmp_path.display()))?;
        let mut zip = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        zip.start_file("ComicInfo.xml", options)
            .map_err(|e| format!("failed to add ComicInfo.xml to CBZ: {e}"))?;
        zip.write_all(comic_info_xml.as_bytes())
            .map_err(|e| format!("failed to write ComicInfo.xml: {e}"))?;

        for (entry_name, bytes) in pages {
            zip.start_file(entry_name, options)
                .map_err(|e| format!("failed to add page '{entry_name}' to CBZ: {e}"))?;
            zip.write_all(bytes)
                .map_err(|e| format!("failed to write page '{entry_name}': {e}"))?;
        }

        let mut inner = zip
            .finish()
            .map_err(|e| format!("failed to finalize CBZ archive: {e}"))?;
        inner
            .flush()
            .map_err(|e| format!("failed to flush CBZ file: {e}"))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if fs::rename(&tmp_path, dest_path).is_err() {
        if dest_path.exists() {
            let _ = fs::remove_file(dest_path);
        }
        fs::rename(&tmp_path, dest_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("failed to move CBZ into library {}: {e}", dest_path.display())
        })?;
    }

    Ok(())
}

fn parse_manga_item(node: &Value) -> Option<SuwayomiMangaItem> {
    let id = node.get("id")?.as_i64()?;
    let title = node
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled")
        .to_string();
    let source_id = node
        .get("sourceId")
        .and_then(|v| {
            v.as_str()
                .map(ToString::to_string)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        })
        .unwrap_or_default();

    Some(SuwayomiMangaItem {
        id,
        title,
        thumbnail_url: node
            .get("thumbnailUrl")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        source_id,
        author: node
            .get("author")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string),
        artist: node
            .get("artist")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string),
        status: node
            .get("status")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string),
        description: node
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string),
        in_library: node
            .get("inLibrary")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn parse_chapter_item(node: &Value) -> Option<SuwayomiChapterItem> {
    let id = node.get("id")?.as_i64()?;
    let name = node
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Chapter")
        .to_string();
    let chapter_number = node
        .get("chapterNumber")
        .and_then(Value::as_f64)
        .unwrap_or(-1.0);
    let upload_date = node.get("uploadDate").and_then(|v| {
        v.as_str()
            .map(ToString::to_string)
            .or_else(|| v.as_i64().map(|n| n.to_string()))
    });

    Some(SuwayomiChapterItem {
        id,
        name,
        chapter_number,
        upload_date,
        scanlator: node
            .get("scanlator")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToString::to_string),
        page_count: node.get("pageCount").and_then(Value::as_i64).unwrap_or(0),
        is_read: node.get("isRead").and_then(Value::as_bool).unwrap_or(false),
    })
}

async fn fetch_sources_inner(
    client: &Client,
    config: &SuwayomiConfig,
) -> Result<Vec<SuwayomiSourceDto>, String> {
    const QUERY: &str = r#"
        query ListSources {
            sources {
                nodes {
                    id
                    name
                    displayName
                    lang
                    iconUrl
                    supportsLatest
                }
            }
        }
    "#;

    let data = graphql_request(client, config, QUERY, json!({})).await?;
    let nodes = data
        .get("sources")
        .and_then(|s| s.get("nodes"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut sources: Vec<SuwayomiSourceDto> = nodes
        .into_iter()
        .filter_map(|node| {
            let id = node.get("id").and_then(|v| {
                v.as_str()
                    .map(ToString::to_string)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            })?;
            let name = node
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("Unknown")
                .to_string();
            let display_name = node
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or(&name)
                .to_string();
            let lang = node
                .get("lang")
                .and_then(Value::as_str)
                .unwrap_or("all")
                .to_string();
            Some(SuwayomiSourceDto {
                id,
                name,
                display_name,
                lang,
                icon_url: node
                    .get("iconUrl")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                supports_latest: node
                    .get("supportsLatest")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect();

    sources.sort_by(|a, b| {
        a.display_name
            .to_ascii_lowercase()
            .cmp(&b.display_name.to_ascii_lowercase())
    });
    Ok(sources)
}

async fn search_single_source(
    client: &Client,
    config: &SuwayomiConfig,
    source_id: &str,
    query: &str,
    page: u32,
    mode: &str,
) -> Result<SuwayomiSearchResult, String> {
    const MUTATION: &str = r#"
        mutation FetchSourceManga($input: FetchSourceMangaInput!) {
            fetchSourceManga(input: $input) {
                hasNextPage
                mangas {
                    id
                    title
                    thumbnailUrl
                    sourceId
                    author
                    artist
                    status
                    description
                    inLibrary
                }
            }
        }
    "#;

    let trimmed_query = query.trim();
    let fetch_type = if !trimmed_query.is_empty() {
        "SEARCH"
    } else if mode.eq_ignore_ascii_case("LATEST") {
        "LATEST"
    } else {
        "POPULAR"
    };

    let mut input = serde_json::Map::new();
    input.insert("source".to_string(), json!(source_id));
    input.insert("page".to_string(), json!(page.max(1)));
    input.insert("type".to_string(), json!(fetch_type));
    if !trimmed_query.is_empty() {
        input.insert("query".to_string(), json!(trimmed_query));
    }

    let data = graphql_request(client, config, MUTATION, json!({ "input": input })).await?;
    let body = data
        .get("fetchSourceManga")
        .ok_or_else(|| "Suwayomi returned no search results object.".to_string())?;

    let has_next_page = body
        .get("hasNextPage")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mangas = body
        .get("mangas")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_manga_item).collect())
        .unwrap_or_default();

    Ok(SuwayomiSearchResult {
        has_next_page,
        mangas,
    })
}

fn is_local_source(source: &SuwayomiSourceDto) -> bool {
    source.id == "0"
        || source.lang.eq_ignore_ascii_case("localsourcelang")
        || source.name.eq_ignore_ascii_case("local source")
}

fn select_all_sources_targets(
    sources: Vec<SuwayomiSourceDto>,
    query: &str,
    mode: &str,
) -> (Vec<SuwayomiSourceDto>, String) {
    let online: Vec<SuwayomiSourceDto> = sources
        .iter()
        .filter(|s| !is_local_source(s))
        .cloned()
        .collect();
    let mut targets = if online.is_empty() { sources } else { online };

    let trimmed = query.trim();
    let effective_mode = if !trimmed.is_empty() {
        "SEARCH"
    } else if mode.eq_ignore_ascii_case("LATEST") {
        let latest_targets: Vec<SuwayomiSourceDto> = targets
            .iter()
            .filter(|s| s.supports_latest)
            .cloned()
            .collect();
        if !latest_targets.is_empty() {
            targets = latest_targets;
            "LATEST"
        } else {
            "POPULAR"
        }
    } else {
        "POPULAR"
    };

    // Prioritize English and multi-language sources when fanning out.
    targets.sort_by_key(|s| {
        let lang = s.lang.to_ascii_lowercase();
        let priority = if lang == "en" {
            0
        } else if lang == "all" || lang == "multi" {
            1
        } else {
            2
        };
        (priority, s.display_name.to_ascii_lowercase())
    });
    targets.truncate(MAX_ALL_SOURCES_QUERY);

    (targets, effective_mode.to_string())
}

fn interleave_manga_batches(batches: Vec<Vec<SuwayomiMangaItem>>) -> Vec<SuwayomiMangaItem> {
    let max_len = batches.iter().map(Vec::len).max().unwrap_or(0);
    let mut seen: HashSet<(String, i64)> = HashSet::new();
    let mut out: Vec<SuwayomiMangaItem> = Vec::new();

    for idx in 0..max_len {
        for batch in &batches {
            if let Some(item) = batch.get(idx) {
                if seen.insert((item.source_id.clone(), item.id)) {
                    out.push(item.clone());
                }
            }
        }
    }

    out
}

fn emit_download_progress(app: &AppHandle, event: SuwayomiDownloadProgressEvent) {
    let _ = app.emit("suwayomi-download-progress", event);
}

// =========================================================================
// Tauri Commands
// =========================================================================

#[tauri::command]
pub async fn suwayomi_test_connection(
    state: State<'_, AppState>,
    server_url: Option<String>,
    username: Option<String>,
    password: Option<String>,
) -> Result<SuwayomiServerInfo, String> {
    let config = match server_url {
        Some(url) => SuwayomiConfig {
            base_url: normalize_server_url(&url)?,
            username: username.unwrap_or_default().trim().to_string(),
            password: password.unwrap_or_default(),
        },
        None => resolve_active_config(&state).await?,
    };

    const QUERY: &str = r#"
        query AboutServer {
            aboutServer {
                name
                version
                revision
                buildType
            }
        }
    "#;

    let client = build_http_client(15)?;
    let data = graphql_request(&client, &config, QUERY, json!({})).await?;
    let about = data
        .get("aboutServer")
        .ok_or_else(|| "Suwayomi server did not return server info.".to_string())?;

    Ok(SuwayomiServerInfo {
        name: about
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Suwayomi-Server")
            .to_string(),
        version: about
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        revision: about
            .get("revision")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        build_type: about
            .get("buildType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

#[tauri::command]
pub async fn suwayomi_list_sources(
    state: State<'_, AppState>,
) -> Result<Vec<SuwayomiSourceDto>, String> {
    let config = resolve_active_config(&state).await?;
    let client = build_http_client(20)?;
    fetch_sources_inner(&client, &config).await
}

#[tauri::command]
pub async fn suwayomi_search_manga(
    state: State<'_, AppState>,
    source_id: String,
    query: String,
    page: Option<u32>,
    mode: Option<String>,
) -> Result<SuwayomiSearchResult, String> {
    let config = resolve_active_config(&state).await?;
    let page_num = page.unwrap_or(1).max(1);
    let mode_str = mode.unwrap_or_else(|| "POPULAR".to_string());

    if source_id != "all" {
        let client = build_http_client(30)?;
        return search_single_source(&client, &config, &source_id, &query, page_num, &mode_str)
            .await;
    }

    let list_client = build_http_client(20)?;
    let sources = fetch_sources_inner(&list_client, &config).await?;
    if sources.is_empty() {
        return Err("No Suwayomi sources are installed on the server.".to_string());
    }

    let (target_sources, effective_mode) = select_all_sources_targets(sources, &query, &mode_str);
    let per_source_client = build_http_client(25)?;
    let mut handles = Vec::with_capacity(target_sources.len());

    for source in target_sources {
        let client = per_source_client.clone();
        let cfg = config.clone();
        let q = query.clone();
        let m = effective_mode.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let res = search_single_source(&client, &cfg, &source.id, &q, page_num, &m).await;
            (source, res)
        }));
    }

    let mut batches: Vec<Vec<SuwayomiMangaItem>> = Vec::new();
    let mut succeeded_sources = 0usize;
    let mut any_has_next_page = false;
    let mut last_error: Option<String> = None;

    for handle in handles {
        match handle.await {
            Ok((_source, Ok(result))) => {
                succeeded_sources += 1;
                any_has_next_page |= result.has_next_page;
                batches.push(result.mangas);
            }
            Ok((source, Err(err))) => {
                logging::warn(&format!(
                    "Suwayomi {} failed on source '{}' ({}): {err}",
                    effective_mode, source.display_name, source.id
                ));
                last_error = Some(format!("{}: {err}", source.display_name));
            }
            Err(join_err) => {
                logging::warn(&format!(
                    "Suwayomi all-sources task join error: {join_err}"
                ));
                if last_error.is_none() {
                    last_error = Some(format!("Source request task failed: {join_err}"));
                }
            }
        }
    }

    let aggregated = interleave_manga_batches(batches);
    if aggregated.is_empty() && succeeded_sources == 0 {
        return Err(
            last_error.unwrap_or_else(|| "All sources failed to respond.".to_string())
        );
    }

    Ok(SuwayomiSearchResult {
        has_next_page: any_has_next_page,
        mangas: aggregated,
    })
}

async fn fetch_manga_details_inner(
    client: &Client,
    config: &SuwayomiConfig,
    manga_id: i64,
) -> Result<SuwayomiMangaDetails, String> {
    const FETCH_MANGA: &str = r#"
        mutation FetchManga($id: Int!) {
            fetchManga(input: { id: $id }) {
                manga {
                    id
                    title
                    thumbnailUrl
                    sourceId
                    author
                    artist
                    status
                    description
                    inLibrary
                }
            }
        }
    "#;

    const FETCH_CHAPTERS: &str = r#"
        mutation FetchChapters($mangaId: Int!) {
            fetchChapters(input: { mangaId: $mangaId }) {
                chapters {
                    id
                    name
                    chapterNumber
                    uploadDate
                    scanlator
                    pageCount
                    isRead
                }
            }
        }
    "#;

    const QUERY_FALLBACK: &str = r#"
        query MangaDetails($id: Int!) {
            manga(id: $id) {
                id
                title
                thumbnailUrl
                sourceId
                author
                artist
                status
                description
                inLibrary
                chapters {
                    nodes {
                        id
                        name
                        chapterNumber
                        uploadDate
                        scanlator
                        pageCount
                        isRead
                    }
                }
            }
        }
    "#;

    let mut manga_opt: Option<SuwayomiMangaItem> = None;
    let mut chapters_opt: Option<Vec<SuwayomiChapterItem>> = None;

    if let Ok(data) = graphql_request(client, config, FETCH_MANGA, json!({ "id": manga_id })).await
    {
        manga_opt = data
            .get("fetchManga")
            .and_then(|v| v.get("manga"))
            .and_then(parse_manga_item);
    }

    if let Ok(data) =
        graphql_request(client, config, FETCH_CHAPTERS, json!({ "mangaId": manga_id })).await
    {
        chapters_opt = data
            .get("fetchChapters")
            .and_then(|v| v.get("chapters"))
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(parse_chapter_item).collect());
    }

    if manga_opt.is_none() || chapters_opt.is_none() {
        let fallback = graphql_request(client, config, QUERY_FALLBACK, json!({ "id": manga_id }))
            .await?;
        if let Some(m) = fallback.get("manga") {
            if manga_opt.is_none() {
                manga_opt = parse_manga_item(m);
            }
            if chapters_opt.is_none() {
                chapters_opt = m
                    .get("chapters")
                    .and_then(|c| c.get("nodes"))
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(parse_chapter_item).collect());
            }
        }
    }

    let manga =
        manga_opt.ok_or_else(|| format!("Manga {manga_id} could not be loaded from Suwayomi."))?;
    let mut chapters = chapters_opt.unwrap_or_default();

    // Default ascending order so Chapter 1 appears first.
    chapters.sort_by(|a, b| compare_chapter_numbers_asc(a.chapter_number, a.id, b.chapter_number, b.id));

    Ok(SuwayomiMangaDetails { manga, chapters })
}

#[tauri::command]
pub async fn suwayomi_get_manga_details(
    state: State<'_, AppState>,
    manga_id: i64,
) -> Result<SuwayomiMangaDetails, String> {
    let config = resolve_active_config(&state).await?;
    let client = build_http_client(30)?;
    fetch_manga_details_inner(&client, &config, manga_id).await
}

fn parse_downloaded_chapter_ids(json_str: &str) -> HashSet<i64> {
    serde_json::from_str::<Vec<i64>>(json_str)
        .unwrap_or_default()
        .into_iter()
        .collect()
}

fn serialize_downloaded_chapter_ids(ids: &HashSet<i64>) -> String {
    let mut sorted: Vec<i64> = ids.iter().copied().collect();
    sorted.sort_unstable();
    serde_json::to_string(&sorted).unwrap_or_else(|_| "[]".to_string())
}

fn extract_chapter_number_from_title(title: &str) -> Option<f64> {
    let lower = title.to_ascii_lowercase();
    for prefix in ["chapter", "ch.", "ch "] {
        if let Some(pos) = lower.find(prefix) {
            let rest = lower[pos + prefix.len()..].trim_start();
            let num_str: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            let trimmed = num_str.trim_matches('.');
            if !trimmed.is_empty() {
                if let Ok(val) = trimmed.parse::<f64>() {
                    if val.is_finite() && val >= 0.0 {
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn diff_new_suwayomi_chapters(
    remote_chapters: &[SuwayomiChapterItem],
    downloaded_chapter_ids: &HashSet<i64>,
    local_volume_numbers: &[f64],
    local_titles: &[String],
) -> Vec<SuwayomiChapterItem> {
    let mut local_nums: Vec<f64> = local_volume_numbers
        .iter()
        .copied()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .collect();
    let mut local_title_set: HashSet<String> = HashSet::new();

    for title in local_titles {
        let trimmed = title.trim();
        if !trimmed.is_empty() {
            local_title_set.insert(trimmed.to_ascii_lowercase());
            if let Some(n) = extract_chapter_number_from_title(trimmed) {
                local_nums.push(n);
            }
        }
    }

    let mut missing: Vec<SuwayomiChapterItem> = remote_chapters
        .iter()
        .filter(|ch| {
            if downloaded_chapter_ids.contains(&ch.id) {
                return false;
            }
            if ch.chapter_number.is_finite() && ch.chapter_number >= 0.0 {
                if local_nums
                    .iter()
                    .any(|n| (*n - ch.chapter_number).abs() < 1e-4)
                {
                    return false;
                }
            } else {
                let name_norm = ch.name.trim().to_ascii_lowercase();
                if !name_norm.is_empty() && local_title_set.contains(&name_norm) {
                    return false;
                }
            }
            true
        })
        .cloned()
        .collect();

    missing.sort_by(|a, b| {
        compare_chapter_numbers_asc(a.chapter_number, a.id, b.chapter_number, b.id)
    });
    missing
}

pub(crate) fn get_series_suwayomi_link_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<Option<SuwayomiSeriesLinkDto>, String> {
    use rusqlite::OptionalExtension as _;
    conn.query_row(
        "SELECT
            l.series_id,
            s.name,
            c.folder_name,
            l.suwayomi_manga_id,
            l.suwayomi_source_id,
            l.manga_title,
            l.last_checked_at,
            l.last_known_chapter_number,
            l.downloaded_chapter_ids_json,
            l.updated_at
         FROM series_suwayomi_links l
         INNER JOIN series s ON s.id = l.series_id
         INNER JOIN categories c ON c.id = s.category_id
         WHERE l.series_id = ?1",
        rusqlite::params![series_id],
        |row| {
            let ids_json: String = row.get(8)?;
            let count = parse_downloaded_chapter_ids(&ids_json).len();
            Ok(SuwayomiSeriesLinkDto {
                series_id: row.get(0)?,
                series_name: row.get(1)?,
                category_folder: row.get(2)?,
                suwayomi_manga_id: row.get(3)?,
                suwayomi_source_id: row.get(4)?,
                manga_title: row.get(5)?,
                last_checked_at: row.get(6)?,
                last_known_chapter_number: row.get(7)?,
                downloaded_chapter_count: count,
                updated_at: row.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("failed to query Suwayomi link for series {series_id}: {e}"))
}

pub(crate) fn list_series_suwayomi_links_inner(
    conn: &Connection,
) -> Result<Vec<SuwayomiSeriesLinkDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                l.series_id,
                s.name,
                c.folder_name,
                l.suwayomi_manga_id,
                l.suwayomi_source_id,
                l.manga_title,
                l.last_checked_at,
                l.last_known_chapter_number,
                l.downloaded_chapter_ids_json,
                l.updated_at
             FROM series_suwayomi_links l
             INNER JOIN series s ON s.id = l.series_id
             INNER JOIN categories c ON c.id = s.category_id
             ORDER BY lower(s.name) ASC",
        )
        .map_err(|e| format!("failed to prepare linked series query: {e}"))?;

    let rows = stmt
        .query_map([], |row| {
            let ids_json: String = row.get(8)?;
            let count = parse_downloaded_chapter_ids(&ids_json).len();
            Ok(SuwayomiSeriesLinkDto {
                series_id: row.get(0)?,
                series_name: row.get(1)?,
                category_folder: row.get(2)?,
                suwayomi_manga_id: row.get(3)?,
                suwayomi_source_id: row.get(4)?,
                manga_title: row.get(5)?,
                last_checked_at: row.get(6)?,
                last_known_chapter_number: row.get(7)?,
                downloaded_chapter_count: count,
                updated_at: row.get(9)?,
            })
        })
        .map_err(|e| format!("failed to query linked series: {e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("failed to read linked series row: {e}"))?);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_series_suwayomi_link_inner(
    conn: &Connection,
    series_id: i64,
    manga_id: i64,
    source_id: &str,
    manga_title: &str,
    target_category_folder: &str,
    new_chapter_ids: &[i64],
    latest_chapter_num: Option<f64>,
) -> Result<SuwayomiSeriesLinkDto, String> {
    use rusqlite::OptionalExtension as _;
    let existing: Option<(i64, String, Option<String>, Option<f64>, String)> = conn
        .query_row(
            "SELECT suwayomi_manga_id, suwayomi_source_id, last_checked_at, last_known_chapter_number, downloaded_chapter_ids_json
             FROM series_suwayomi_links
             WHERE series_id = ?1",
            rusqlite::params![series_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("failed to load existing Suwayomi link: {e}"))?;

    let mut merged_ids: HashSet<i64> = HashSet::new();
    let mut final_source_id = source_id.trim().to_string();
    let mut final_last_checked: Option<String> = None;
    let mut final_last_num: Option<f64> = latest_chapter_num.filter(|n| n.is_finite() && *n >= 0.0);

    if let Some((old_manga_id, old_source_id, old_checked, old_num, old_ids_json)) = existing {
        if old_manga_id == manga_id {
            merged_ids = parse_downloaded_chapter_ids(&old_ids_json);
            if final_source_id.is_empty() {
                final_source_id = old_source_id;
            }
            final_last_checked = old_checked;
            if let Some(prev_n) = old_num.filter(|n| n.is_finite() && *n >= 0.0) {
                final_last_num = Some(final_last_num.map_or(prev_n, |cur| cur.max(prev_n)));
            }
        }
    }

    for &cid in new_chapter_ids {
        merged_ids.insert(cid);
    }

    let ids_json = serialize_downloaded_chapter_ids(&merged_ids);
    let now = chrono::Utc::now().to_rfc3339();

    conn.execute(
        "INSERT INTO series_suwayomi_links (
            series_id,
            suwayomi_manga_id,
            suwayomi_source_id,
            manga_title,
            target_category_folder,
            last_checked_at,
            last_known_chapter_number,
            downloaded_chapter_ids_json,
            updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(series_id) DO UPDATE SET
            suwayomi_manga_id = excluded.suwayomi_manga_id,
            suwayomi_source_id = excluded.suwayomi_source_id,
            manga_title = excluded.manga_title,
            target_category_folder = excluded.target_category_folder,
            last_checked_at = excluded.last_checked_at,
            last_known_chapter_number = excluded.last_known_chapter_number,
            downloaded_chapter_ids_json = excluded.downloaded_chapter_ids_json,
            updated_at = excluded.updated_at",
        rusqlite::params![
            series_id,
            manga_id,
            final_source_id,
            manga_title.trim(),
            target_category_folder.trim(),
            final_last_checked,
            final_last_num,
            ids_json,
            now
        ],
    )
    .map_err(|e| format!("failed to upsert Suwayomi series link: {e}"))?;

    get_series_suwayomi_link_inner(conn, series_id)?
        .ok_or_else(|| "linked series not found after upsert".to_string())
}

pub(crate) fn delete_series_suwayomi_link_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<(), String> {
    conn.execute(
        "DELETE FROM series_suwayomi_links WHERE series_id = ?1",
        rusqlite::params![series_id],
    )
    .map_err(|e| format!("failed to delete Suwayomi series link: {e}"))?;
    Ok(())
}

struct SeriesLocalSnapshot {
    link: SuwayomiSeriesLinkDto,
    downloaded_ids: HashSet<i64>,
    local_volume_numbers: Vec<f64>,
    local_titles: Vec<String>,
}

fn load_series_local_snapshot(
    conn: &Connection,
    series_id: i64,
) -> Result<SeriesLocalSnapshot, String> {
    let link = get_series_suwayomi_link_inner(conn, series_id)?
        .ok_or_else(|| format!("Series {series_id} is not linked to a Suwayomi manga."))?;
    let ids_json: String = conn
        .query_row(
            "SELECT downloaded_chapter_ids_json FROM series_suwayomi_links WHERE series_id = ?1",
            rusqlite::params![series_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("failed to load downloaded chapter IDs: {e}"))?;
    let downloaded_ids = parse_downloaded_chapter_ids(&ids_json);

    let mut stmt = conn
        .prepare(
            "SELECT volume_number, title
             FROM books
             WHERE series_id = ?1 AND missing = 0",
        )
        .map_err(|e| format!("failed to prepare local series books query: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![series_id], |r| {
            Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| format!("failed to query local series books: {e}"))?;

    let mut local_volume_numbers = Vec::new();
    let mut local_titles = Vec::new();
    for r in rows {
        let (vol, title) = r.map_err(|e| format!("failed to read local book row: {e}"))?;
        if let Some(v) = vol.filter(|n| n.is_finite() && *n >= 0.0) {
            local_volume_numbers.push(v);
        }
        local_titles.push(title);
    }

    Ok(SeriesLocalSnapshot {
        link,
        downloaded_ids,
        local_volume_numbers,
        local_titles,
    })
}

fn record_series_check_timestamp(
    conn: &Connection,
    series_id: i64,
    remote_max_chapter: Option<f64>,
) -> Result<Option<SuwayomiSeriesLinkDto>, String> {
    let now = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE series_suwayomi_links
         SET last_checked_at = ?1,
             last_known_chapter_number = COALESCE(?2, last_known_chapter_number),
             updated_at = ?1
         WHERE series_id = ?3",
        rusqlite::params![now, remote_max_chapter, series_id],
    )
    .map_err(|e| format!("failed to update check timestamp: {e}"))?;
    get_series_suwayomi_link_inner(conn, series_id)
}

fn auto_link_completed_downloads(
    conn: &Connection,
    done_items: &[SuwayomiQueuedDownloadItem],
) {
    use rusqlite::OptionalExtension as _;
    struct Group {
        source_id: String,
        relative_paths: Vec<String>,
        chapter_ids: Vec<i64>,
        max_chapter_num: Option<f64>,
    }

    let mut groups: BTreeMap<(i64, String, String), Group> = BTreeMap::new();
    for item in done_items {
        let key = (
            item.manga_id,
            item.series_title.clone(),
            item.target_category_folder.clone(),
        );
        let entry = groups.entry(key).or_insert_with(|| Group {
            source_id: String::new(),
            relative_paths: Vec::new(),
            chapter_ids: Vec::new(),
            max_chapter_num: None,
        });
        if entry.source_id.is_empty() && !item.source_id.trim().is_empty() {
            entry.source_id = item.source_id.trim().to_string();
        }
        if let Some(ref rel) = item.relative_path {
            entry.relative_paths.push(rel.clone());
        }
        entry.chapter_ids.push(item.chapter_id);
        if item.chapter_number.is_finite() && item.chapter_number >= 0.0 {
            entry.max_chapter_num = Some(
                entry
                    .max_chapter_num
                    .map_or(item.chapter_number, |cur| cur.max(item.chapter_number)),
            );
        }
    }

    for ((manga_id, series_title, cat_folder), group) in groups {
        let mut resolved_series_id: Option<i64> = None;
        for rel in &group.relative_paths {
            if let Ok(Some(sid)) = conn
                .query_row(
                    "SELECT series_id FROM books WHERE relative_path = ?1 AND series_id IS NOT NULL LIMIT 1",
                    rusqlite::params![rel],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
            {
                resolved_series_id = Some(sid);
                break;
            }
        }
        if resolved_series_id.is_none() {
            resolved_series_id = conn
                .query_row(
                    "SELECT s.id
                     FROM series s
                     INNER JOIN categories c ON c.id = s.category_id
                     WHERE lower(s.name) = lower(?1) AND lower(c.folder_name) = lower(?2)
                     LIMIT 1",
                    rusqlite::params![series_title, cat_folder],
                    |r| r.get::<_, i64>(0),
                )
                .optional()
                .unwrap_or(None);
        }

        if let Some(series_id) = resolved_series_id {
            if let Err(err) = upsert_series_suwayomi_link_inner(
                conn,
                series_id,
                manga_id,
                &group.source_id,
                &series_title,
                &cat_folder,
                &group.chapter_ids,
                group.max_chapter_num,
            ) {
                logging::warn(&format!(
                    "Failed to auto-link series '{series_title}' ({series_id}) to Suwayomi manga {manga_id}: {err}"
                ));
            }
        }
    }
}

#[tauri::command]
pub fn suwayomi_get_series_link(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<Option<SuwayomiSeriesLinkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_series_suwayomi_link_inner(&guard, series_id)
}

#[tauri::command]
pub fn suwayomi_list_linked_series(
    state: State<'_, AppState>,
) -> Result<Vec<SuwayomiSeriesLinkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_series_suwayomi_links_inner(&guard)
}

#[tauri::command]
pub fn suwayomi_link_series(
    state: State<'_, AppState>,
    series_id: i64,
    manga_id: i64,
    source_id: String,
    manga_title: String,
) -> Result<SuwayomiSeriesLinkDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let cat_folder: String = guard
        .query_row(
            "SELECT c.folder_name
             FROM series s
             INNER JOIN categories c ON c.id = s.category_id
             WHERE s.id = ?1",
            rusqlite::params![series_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("series {series_id} not found: {e}"))?;
    upsert_series_suwayomi_link_inner(
        &guard,
        series_id,
        manga_id,
        &source_id,
        &manga_title,
        &cat_folder,
        &[],
        None,
    )
}

#[tauri::command]
pub fn suwayomi_unlink_series(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<(), String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    delete_series_suwayomi_link_inner(&guard, series_id)
}

#[tauri::command]
pub async fn suwayomi_check_series_updates(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<SuwayomiSeriesUpdateDto, String> {
    let snapshot = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        load_series_local_snapshot(&guard, series_id)?
    };

    let config = resolve_active_config(&state).await?;
    let client = build_http_client(30)?;
    let details =
        fetch_manga_details_inner(&client, &config, snapshot.link.suwayomi_manga_id).await?;

    let remote_max = details
        .chapters
        .iter()
        .map(|c| c.chapter_number)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .fold(None::<f64>, |acc, n| Some(acc.map_or(n, |cur| cur.max(n))));

    let new_chapters = diff_new_suwayomi_chapters(
        &details.chapters,
        &snapshot.downloaded_ids,
        &snapshot.local_volume_numbers,
        &snapshot.local_titles,
    );

    let updated_link = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        record_series_check_timestamp(&guard, series_id, remote_max)?.unwrap_or(snapshot.link)
    };

    Ok(SuwayomiSeriesUpdateDto {
        link: updated_link,
        local_book_count: snapshot.local_titles.len(),
        remote_chapter_count: details.chapters.len(),
        new_chapters,
        author: details.manga.author,
        description: details.manga.description,
        error: None,
    })
}

#[tauri::command]
pub async fn suwayomi_check_all_updates(
    state: State<'_, AppState>,
) -> Result<Vec<SuwayomiSeriesUpdateDto>, String> {
    let snapshots = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        let links = list_series_suwayomi_links_inner(&guard)?;
        let mut snaps = Vec::with_capacity(links.len());
        for link in links {
            if let Ok(snap) = load_series_local_snapshot(&guard, link.series_id) {
                snaps.push(snap);
            }
        }
        snaps
    };

    if snapshots.is_empty() {
        return Ok(Vec::new());
    }

    let config = resolve_active_config(&state).await?;
    let client = build_http_client(30)?;
    let mut handles = Vec::with_capacity(snapshots.len());

    for snap in snapshots {
        let cli = client.clone();
        let cfg = config.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let res = fetch_manga_details_inner(&cli, &cfg, snap.link.suwayomi_manga_id).await;
            (snap, res)
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for handle in handles {
        match handle.await {
            Ok((snap, Ok(details))) => {
                let remote_max = details
                    .chapters
                    .iter()
                    .map(|c| c.chapter_number)
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .fold(None::<f64>, |acc, n| Some(acc.map_or(n, |cur| cur.max(n))));

                let new_chapters = diff_new_suwayomi_chapters(
                    &details.chapters,
                    &snap.downloaded_ids,
                    &snap.local_volume_numbers,
                    &snap.local_titles,
                );

                let updated_link = state
                    .db
                    .lock()
                    .ok()
                    .and_then(|guard| {
                        record_series_check_timestamp(&guard, snap.link.series_id, remote_max)
                            .ok()
                            .flatten()
                    })
                    .unwrap_or(snap.link);

                out.push(SuwayomiSeriesUpdateDto {
                    link: updated_link,
                    local_book_count: snap.local_titles.len(),
                    remote_chapter_count: details.chapters.len(),
                    new_chapters,
                    author: details.manga.author,
                    description: details.manga.description,
                    error: None,
                });
            }
            Ok((snap, Err(err))) => {
                out.push(SuwayomiSeriesUpdateDto {
                    local_book_count: snap.local_titles.len(),
                    link: snap.link,
                    remote_chapter_count: 0,
                    new_chapters: Vec::new(),
                    author: None,
                    description: None,
                    error: Some(err),
                });
            }
            Err(join_err) => {
                logging::warn(&format!("Suwayomi update check task join error: {join_err}"));
            }
        }
    }

    out.sort_by(|a, b| {
        a.link
            .series_name
            .to_ascii_lowercase()
            .cmp(&b.link.series_name.to_ascii_lowercase())
    });
    Ok(out)
}

#[tauri::command]
pub async fn suwayomi_fetch_thumbnail(
    state: State<'_, AppState>,
    url: String,
) -> Result<String, String> {
    let config = resolve_active_config(&state).await?;
    let full_url = resolve_server_asset_url(&config.base_url, &url)?;
    let client = build_http_client(15)?;

    let mut req = client.get(&full_url);
    if !config.username.is_empty() || !config.password.is_empty() {
        req = req.basic_auth(&config.username, Some(&config.password));
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to fetch thumbnail: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Thumbnail returned HTTP {}.", resp.status()));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read thumbnail bytes: {e}"))?;
    if bytes.len() > MAX_THUMBNAIL_BYTES {
        return Err("Thumbnail exceeds 4 MiB limit.".to_string());
    }

    let ext = infer_image_extension(content_type.as_deref(), &bytes);
    let mime = match ext {
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        _ => "image/jpeg",
    };

    Ok(format!("data:{mime};base64,{}", BASE64_STANDARD.encode(&bytes)))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn suwayomi_download_chapters(
    app: AppHandle,
    state: State<'_, AppState>,
    series_title: String,
    author: Option<String>,
    description: Option<String>,
    target_category_folder: Option<String>,
    mut chapters: Vec<SuwayomiDownloadChapterInput>,
) -> Result<SuwayomiBatchDownloadResult, String> {
    if chapters.is_empty() {
        return Err("Select at least one chapter to download.".to_string());
    }

    let config = resolve_active_config(&state).await?;
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);

    let raw_folder = target_category_folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Manga");
    let category_folder = sanitize_fs_component(raw_folder, "Manga");
    let series_folder = sanitize_fs_component(&series_title, "Untitled Series");

    let target_dir = paths.library_dir.join(&category_folder).join(&series_folder);
    if !target_dir.starts_with(&paths.library_dir) {
        return Err("Target download path escapes the portable library directory.".to_string());
    }

    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create series folder {}: {e}", target_dir.display()))?;

    // Sort ascending so chapter files are downloaded and indexed in reading order.
    chapters.sort_by(|a, b| {
        a.chapter_number
            .partial_cmp(&b.chapter_number)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.chapter_id.cmp(&b.chapter_id))
    });

    const FETCH_PAGES: &str = r#"
        mutation FetchChapterPages($chapterId: Int!) {
            fetchChapterPages(input: { chapterId: $chapterId }) {
                pages
            }
        }
    "#;

    let client = build_http_client(45)?;
    let total_chapters = chapters.len();
    let mut outcomes: Vec<SuwayomiChapterDownloadOutcome> = Vec::with_capacity(total_chapters);
    let mut downloaded_count = 0usize;
    let mut failed_count = 0usize;

    for (idx, chapter) in chapters.iter().enumerate() {
        emit_download_progress(
            &app,
            SuwayomiDownloadProgressEvent {
                chapter_id: chapter.chapter_id,
                chapter_name: chapter.name.clone(),
                chapter_index: idx + 1,
                total_chapters,
                page_index: 0,
                page_count: 0,
                status: "fetching_pages".to_string(),
                message: None,
            },
        );

        let chapter_res = async {
            let data = graphql_request(
                &client,
                &config,
                FETCH_PAGES,
                json!({ "chapterId": chapter.chapter_id }),
            )
            .await?;

            let page_urls: Vec<String> = data
                .get("fetchChapterPages")
                .and_then(|v| v.get("pages"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect()
                })
                .unwrap_or_default();

            if page_urls.is_empty() {
                return Err("Chapter returned no pages from Suwayomi.".to_string());
            }

            let page_count = page_urls.len();
            let pad_width = page_count.to_string().len().max(3);
            let mut packed_pages: Vec<(String, Vec<u8>)> = Vec::with_capacity(page_count);

            for (p_idx, raw_url) in page_urls.iter().enumerate() {
                let full_url = resolve_server_asset_url(&config.base_url, raw_url)?;
                let mut req = client.get(&full_url);
                if !config.username.is_empty() || !config.password.is_empty() {
                    req = req.basic_auth(&config.username, Some(&config.password));
                }

                let resp = req
                    .send()
                    .await
                    .map_err(|e| format!("Failed downloading page {}: {e}", p_idx + 1))?;
                if !resp.status().is_success() {
                    return Err(format!(
                        "Page {} returned HTTP {}.",
                        p_idx + 1,
                        resp.status()
                    ));
                }

                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(ToString::to_string);
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| format!("Failed reading page {}: {e}", p_idx + 1))?;

                let ext = infer_image_extension(content_type.as_deref(), &bytes);
                let entry_name = format!("{:0width$}.{ext}", p_idx + 1, width = pad_width);
                packed_pages.push((entry_name, bytes.to_vec()));

                emit_download_progress(
                    &app,
                    SuwayomiDownloadProgressEvent {
                        chapter_id: chapter.chapter_id,
                        chapter_name: chapter.name.clone(),
                        chapter_index: idx + 1,
                        total_chapters,
                        page_index: p_idx + 1,
                        page_count,
                        status: "downloading".to_string(),
                        message: None,
                    },
                );
            }

            emit_download_progress(
                &app,
                SuwayomiDownloadProgressEvent {
                    chapter_id: chapter.chapter_id,
                    chapter_name: chapter.name.clone(),
                    chapter_index: idx + 1,
                    total_chapters,
                    page_index: page_count,
                    page_count,
                    status: "packing".to_string(),
                    message: None,
                },
            );

            let filename = format_chapter_filename(
                chapter.chapter_number,
                &chapter.name,
                chapter.chapter_id,
            );
            let dest_path = target_dir.join(&filename);
            if !dest_path.starts_with(&target_dir) {
                return Err("Generated chapter filename escapes series directory.".to_string());
            }

            let comic_info = build_comic_info_xml(
                &series_title,
                &chapter.name,
                chapter.chapter_number,
                author.as_deref(),
                description.as_deref(),
                page_count,
            );

            let dest_clone = dest_path.clone();
            tauri::async_runtime::spawn_blocking(move || {
                write_cbz_atomic(&dest_clone, &packed_pages, &comic_info)
            })
            .await
            .map_err(|e| format!("CBZ packing task failed: {e}"))??;

            let rel = format!("{category_folder}/{series_folder}/{filename}");
            Ok::<String, String>(rel)
        }
        .await;

        match chapter_res {
            Ok(rel_path) => {
                downloaded_count += 1;
                emit_download_progress(
                    &app,
                    SuwayomiDownloadProgressEvent {
                        chapter_id: chapter.chapter_id,
                        chapter_name: chapter.name.clone(),
                        chapter_index: idx + 1,
                        total_chapters,
                        page_index: 1,
                        page_count: 1,
                        status: "done".to_string(),
                        message: Some(rel_path.clone()),
                    },
                );
                outcomes.push(SuwayomiChapterDownloadOutcome {
                    chapter_id: chapter.chapter_id,
                    chapter_name: chapter.name.clone(),
                    ok: true,
                    relative_path: Some(rel_path),
                    error: None,
                });
            }
            Err(err) => {
                failed_count += 1;
                logging::warn(&format!(
                    "Suwayomi download failed for '{}' ({}): {err}",
                    chapter.name, chapter.chapter_id
                ));
                emit_download_progress(
                    &app,
                    SuwayomiDownloadProgressEvent {
                        chapter_id: chapter.chapter_id,
                        chapter_name: chapter.name.clone(),
                        chapter_index: idx + 1,
                        total_chapters,
                        page_index: 0,
                        page_count: 0,
                        status: "error".to_string(),
                        message: Some(err.clone()),
                    },
                );
                outcomes.push(SuwayomiChapterDownloadOutcome {
                    chapter_id: chapter.chapter_id,
                    chapter_name: chapter.name.clone(),
                    ok: false,
                    relative_path: None,
                    error: Some(err),
                });
            }
        }

        let cache_paths = paths.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            clear_suwayomi_manga_cache(&cache_paths);
        })
        .await;
    }

    let scan_paths = paths.clone();
    let scan = tauri::async_runtime::spawn_blocking(move || {
        scan_library_with_mutex(&scan_paths, &db).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("library scan task failed: {e}"))??;

    logging::info(&format!(
        "Suwayomi download finished for '{}': ok={} failed={} scan_added={}",
        series_title, downloaded_count, failed_count, scan.added
    ));

    Ok(SuwayomiBatchDownloadResult {
        downloaded_count,
        failed_count,
        outcomes,
        scan,
    })
}

fn emit_queue_snapshot(app: &AppHandle, queue: &Arc<Mutex<SuwayomiDownloadQueueState>>) {
    if let Ok(guard) = queue.lock() {
        let _ = app.emit("suwayomi-queue-updated", guard.snapshot());
    }
}

fn is_queue_item_cancelled(
    queue: &Arc<Mutex<SuwayomiDownloadQueueState>>,
    queue_id: &str,
) -> bool {
    queue
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .items
                .iter()
                .find(|i| i.queue_id == queue_id)
                .map(|i| i.status == "cancelled")
        })
        .unwrap_or(true)
}

fn update_queue_item_progress(
    app: &AppHandle,
    queue: &Arc<Mutex<SuwayomiDownloadQueueState>>,
    queue_id: &str,
    status: &str,
    page_index: usize,
    page_count: usize,
) {
    let mut should_emit = false;
    if let Ok(mut guard) = queue.lock() {
        if let Some(item) = guard.items.iter_mut().find(|i| i.queue_id == queue_id) {
            if item.status != "cancelled" {
                item.status = status.to_string();
                item.page_index = page_index;
                item.page_count = page_count;
                should_emit = true;
            }
        }
    }
    if should_emit {
        emit_queue_snapshot(app, queue);
    }
}

async fn run_download_queue_worker(
    app: AppHandle,
    paths: PortablePaths,
    db: Arc<Mutex<Connection>>,
    settings: Arc<Mutex<AppSettings>>,
    suwayomi_runtime: Arc<Mutex<SuwayomiRuntimeState>>,
    queue: Arc<Mutex<SuwayomiDownloadQueueState>>,
) {
    const FETCH_PAGES: &str = r#"
        mutation FetchChapterPages($chapterId: Int!) {
            fetchChapterPages(input: { chapterId: $chapterId }) {
                pages
            }
        }
    "#;

    let client = match build_http_client(45) {
        Ok(c) => c,
        Err(err) => {
            if let Ok(mut guard) = queue.lock() {
                guard.worker_running = false;
                guard.last_error = Some(err);
            }
            emit_queue_snapshot(&app, &queue);
            return;
        }
    };

    loop {
        let next_job = {
            let Ok(mut guard) = queue.lock() else {
                break;
            };
            if let Some(item) = guard.items.iter_mut().find(|i| i.status == "queued") {
                item.status = "fetching_pages".to_string();
                item.page_index = 0;
                item.page_count = 0;
                item.error = None;
                Some(item.clone())
            } else {
                None
            }
        };

        if let Some(job) = next_job {
            emit_queue_snapshot(&app, &queue);

            let res: Result<String, Option<String>> = async {
                if is_queue_item_cancelled(&queue, &job.queue_id) {
                    return Err(None);
                }

                let config =
                    resolve_active_config_from_parts(&paths, &settings, &suwayomi_runtime)
                        .await
                        .map_err(Some)?;

                let category_folder = sanitize_fs_component(&job.target_category_folder, "Manga");
                let series_folder = sanitize_fs_component(&job.series_title, "Untitled Series");
                let target_dir = paths.library_dir.join(&category_folder).join(&series_folder);
                if !target_dir.starts_with(&paths.library_dir) {
                    return Err(Some(
                        "Target download path escapes the portable library directory.".to_string(),
                    ));
                }
                fs::create_dir_all(&target_dir).map_err(|e| {
                    Some(format!(
                        "Failed to create series folder {}: {e}",
                        target_dir.display()
                    ))
                })?;

                let data = graphql_request(
                    &client,
                    &config,
                    FETCH_PAGES,
                    json!({ "chapterId": job.chapter_id }),
                )
                .await
                .map_err(Some)?;

                let page_urls: Vec<String> = data
                    .get("fetchChapterPages")
                    .and_then(|v| v.get("pages"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToString::to_string)
                            .collect()
                    })
                    .unwrap_or_default();

                if page_urls.is_empty() {
                    return Err(Some(
                        "Chapter returned no pages from Suwayomi.".to_string(),
                    ));
                }

                let page_count = page_urls.len();
                let pad_width = page_count.to_string().len().max(3);
                let mut packed_pages: Vec<(String, Vec<u8>)> = Vec::with_capacity(page_count);

                update_queue_item_progress(&app, &queue, &job.queue_id, "downloading", 0, page_count);

                for (p_idx, raw_url) in page_urls.iter().enumerate() {
                    if is_queue_item_cancelled(&queue, &job.queue_id) {
                        return Err(None);
                    }

                    let full_url = resolve_server_asset_url(&config.base_url, raw_url).map_err(Some)?;
                    let mut req = client.get(&full_url);
                    if !config.username.is_empty() || !config.password.is_empty() {
                        req = req.basic_auth(&config.username, Some(&config.password));
                    }

                    let resp = req
                        .send()
                        .await
                        .map_err(|e| Some(format!("Failed downloading page {}: {e}", p_idx + 1)))?;
                    if !resp.status().is_success() {
                        return Err(Some(format!(
                            "Page {} returned HTTP {}.",
                            p_idx + 1,
                            resp.status()
                        )));
                    }

                    let content_type = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string);
                    let bytes = resp
                        .bytes()
                        .await
                        .map_err(|e| Some(format!("Failed reading page {}: {e}", p_idx + 1)))?;

                    let ext = infer_image_extension(content_type.as_deref(), &bytes);
                    let entry_name = format!("{:0width$}.{ext}", p_idx + 1, width = pad_width);
                    packed_pages.push((entry_name, bytes.to_vec()));

                    update_queue_item_progress(
                        &app,
                        &queue,
                        &job.queue_id,
                        "downloading",
                        p_idx + 1,
                        page_count,
                    );
                }

                if is_queue_item_cancelled(&queue, &job.queue_id) {
                    return Err(None);
                }

                update_queue_item_progress(
                    &app,
                    &queue,
                    &job.queue_id,
                    "packing",
                    page_count,
                    page_count,
                );

                let filename = format_chapter_filename(
                    job.chapter_number,
                    &job.chapter_name,
                    job.chapter_id,
                );
                let dest_path = target_dir.join(&filename);
                if !dest_path.starts_with(&target_dir) {
                    return Err(Some(
                        "Generated chapter filename escapes series directory.".to_string(),
                    ));
                }

                let comic_info = build_comic_info_xml(
                    &job.series_title,
                    &job.chapter_name,
                    job.chapter_number,
                    job.author.as_deref(),
                    job.description.as_deref(),
                    page_count,
                );

                let dest_clone = dest_path.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    write_cbz_atomic(&dest_clone, &packed_pages, &comic_info)
                })
                .await
                .map_err(|e| Some(format!("CBZ packing task failed: {e}")))?
                .map_err(Some)?;

                let rel = format!("{category_folder}/{series_folder}/{filename}");
                Ok(rel)
            }
            .await;

            if let Ok(mut guard) = queue.lock() {
                match res {
                    Ok(rel_path) => {
                        if let Some(item) = guard.items.iter_mut().find(|i| i.queue_id == job.queue_id) {
                            item.status = "done".to_string();
                            item.relative_path = Some(rel_path);
                            if item.page_count == 0 {
                                item.page_count = 1;
                            }
                            item.page_index = item.page_count;
                        }
                        guard.pending_scan = true;
                    }
                    Err(Some(err_msg)) => {
                        logging::warn(&format!(
                            "Suwayomi queued download failed for '{}' ({}): {err_msg}",
                            job.chapter_name, job.chapter_id
                        ));
                        if let Some(item) = guard.items.iter_mut().find(|i| i.queue_id == job.queue_id) {
                            if item.status != "cancelled" {
                                item.status = "error".to_string();
                                item.error = Some(err_msg);
                            }
                        }
                    }
                    Err(None) => {
                        // Cancelled mid-download; status is already "cancelled".
                    }
                }
            }
            let cache_paths = paths.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                clear_suwayomi_manga_cache(&cache_paths);
            })
            .await;

            emit_queue_snapshot(&app, &queue);
            continue;
        }

        // No queued items remain. Trigger a single lock-friendly auto-rescan if any succeeded.
        let should_scan = {
            let Ok(mut guard) = queue.lock() else {
                break;
            };
            if guard.pending_scan {
                guard.pending_scan = false;
                guard.is_scanning = true;
                guard.last_error = None;
                true
            } else {
                guard.worker_running = false;
                false
            }
        };

        if !should_scan {
            emit_queue_snapshot(&app, &queue);
            break;
        }

        emit_queue_snapshot(&app, &queue);

        let scan_paths = paths.clone();
        let scan_db = Arc::clone(&db);
        let scan_result = tauri::async_runtime::spawn_blocking(move || {
            scan_library_with_mutex(&scan_paths, &scan_db).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("library scan task failed: {e}"))
        .and_then(|r| r);

        match scan_result {
            Ok(summary) => {
                logging::info(&format!(
                    "Suwayomi queue auto-rescan finished: total={} added={} updated={} unchanged={} missing={}",
                    summary.total, summary.added, summary.updated, summary.unchanged, summary.missing
                ));
                let done_items: Vec<SuwayomiQueuedDownloadItem> = queue
                    .lock()
                    .map(|g| {
                        g.items
                            .iter()
                            .filter(|i| i.status == "done")
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                if !done_items.is_empty() {
                    if let Ok(conn) = db.lock() {
                        auto_link_completed_downloads(&conn, &done_items);
                    }
                }
                if let Ok(mut guard) = queue.lock() {
                    guard.is_scanning = false;
                    guard.last_scan = Some(summary.clone());
                }
                emit_queue_snapshot(&app, &queue);
                let _ = app.emit("suwayomi-queue-scan-complete", summary);
            }
            Err(err) => {
                logging::warn(&format!("Suwayomi queue auto-rescan failed: {err}"));
                if let Ok(mut guard) = queue.lock() {
                    guard.is_scanning = false;
                    guard.last_error = Some(err);
                }
                emit_queue_snapshot(&app, &queue);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn suwayomi_enqueue_downloads(
    app: AppHandle,
    state: State<'_, AppState>,
    manga_id: i64,
    source_id: Option<String>,
    series_title: String,
    author: Option<String>,
    description: Option<String>,
    target_category_folder: Option<String>,
    chapters: Vec<SuwayomiDownloadChapterInput>,
) -> Result<SuwayomiDownloadQueueSnapshot, String> {
    if chapters.is_empty() {
        return Err("Select at least one chapter to download.".to_string());
    }

    let raw_folder = target_category_folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Manga");
    let category_folder = sanitize_fs_component(raw_folder, "Manga");
    let clean_series = series_title.trim();
    if clean_series.is_empty() {
        return Err("Series title is required.".to_string());
    }
    let clean_source_id = source_id.unwrap_or_default();

    let queue = Arc::clone(&state.suwayomi_queue);
    let (snapshot, should_spawn) = {
        let mut guard = queue
            .lock()
            .map_err(|_| "download queue lock poisoned".to_string())?;
        guard.enqueue_chapters(
            manga_id,
            clean_source_id.trim(),
            clean_series,
            author,
            description,
            &category_folder,
            chapters,
        );
        let has_work = guard.items.iter().any(|i| i.status == "queued") || guard.pending_scan;
        let spawn = has_work && !guard.worker_running;
        if spawn {
            guard.worker_running = true;
        }
        (guard.snapshot(), spawn)
    };

    let _ = app.emit("suwayomi-queue-updated", snapshot.clone());

    if should_spawn {
        let app_clone = app.clone();
        let paths = state.paths.clone();
        let db = Arc::clone(&state.db);
        let settings = Arc::clone(&state.settings);
        let runtime = Arc::clone(&state.suwayomi_runtime);
        let queue_clone = Arc::clone(&queue);
        tauri::async_runtime::spawn(async move {
            run_download_queue_worker(app_clone, paths, db, settings, runtime, queue_clone).await;
        });
    }

    Ok(snapshot)
}

#[tauri::command]
pub fn suwayomi_get_download_queue(
    state: State<'_, AppState>,
) -> Result<SuwayomiDownloadQueueSnapshot, String> {
    let guard = state
        .suwayomi_queue
        .lock()
        .map_err(|_| "download queue lock poisoned".to_string())?;
    Ok(guard.snapshot())
}

#[tauri::command]
pub fn suwayomi_cancel_queued_download(
    app: AppHandle,
    state: State<'_, AppState>,
    queue_id: String,
) -> Result<SuwayomiDownloadQueueSnapshot, String> {
    let snapshot = {
        let mut guard = state
            .suwayomi_queue
            .lock()
            .map_err(|_| "download queue lock poisoned".to_string())?;
        guard.cancel_item(&queue_id);
        guard.snapshot()
    };
    let _ = app.emit("suwayomi-queue-updated", snapshot.clone());
    Ok(snapshot)
}

#[tauri::command]
pub fn suwayomi_cancel_all_queued_downloads(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SuwayomiDownloadQueueSnapshot, String> {
    let snapshot = {
        let mut guard = state
            .suwayomi_queue
            .lock()
            .map_err(|_| "download queue lock poisoned".to_string())?;
        guard.cancel_all();
        guard.snapshot()
    };
    let _ = app.emit("suwayomi-queue-updated", snapshot.clone());
    Ok(snapshot)
}

#[tauri::command]
pub fn suwayomi_clear_finished_downloads(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SuwayomiDownloadQueueSnapshot, String> {
    let snapshot = {
        let mut guard = state
            .suwayomi_queue
            .lock()
            .map_err(|_| "download queue lock poisoned".to_string())?;
        guard.clear_finished();
        guard.snapshot()
    };
    let _ = app.emit("suwayomi-queue-updated", snapshot.clone());
    Ok(snapshot)
}

fn parse_extension_item(node: &Value) -> Option<SuwayomiExtensionDto> {
    let pkg_name = node.get("pkgName").and_then(Value::as_str)?.to_string();
    let name = node
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&pkg_name)
        .to_string();
    let lang = node
        .get("lang")
        .and_then(Value::as_str)
        .unwrap_or("all")
        .to_string();
    let version_name = node
        .get("versionName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(SuwayomiExtensionDto {
        pkg_name,
        name,
        lang,
        version_name,
        is_installed: node
            .get("isInstalled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        is_obsolete: node
            .get("isObsolete")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        has_update: node
            .get("hasUpdate")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        icon_url: node
            .get("iconUrl")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    })
}

#[tauri::command]
pub async fn suwayomi_get_extension_repos(
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let config = resolve_active_config(&state).await?;
    let client = build_http_client(15)?;
    const QUERY: &str = r#"
        query GetExtensionRepos {
            settings {
                extensionRepos
            }
        }
    "#;
    let data = graphql_request(&client, &config, QUERY, json!({})).await?;
    let repos = data
        .get("settings")
        .and_then(|s| s.get("extensionRepos"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(repos)
}

#[tauri::command]
pub async fn suwayomi_set_extension_repos(
    state: State<'_, AppState>,
    repos: Vec<String>,
) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut clean: Vec<String> = Vec::new();
    for raw in repos {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
            return Err(format!("Repository URL must start with http:// or https://: {trimmed}"));
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            clean.push(trimmed.to_string());
        }
    }

    let config = resolve_active_config(&state).await?;
    let client = build_http_client(20)?;

    const SET_MUTATION: &str = r#"
        mutation SetExtensionRepos($repos: [String!]!) {
            setSettings(input: { settings: { extensionRepos: $repos } }) {
                settings {
                    extensionRepos
                }
            }
        }
    "#;

    const UPDATE_FALLBACK: &str = r#"
        mutation UpdateExtensionRepos($repos: [String!]!) {
            updateSettings(input: { settings: { extensionRepos: $repos } }) {
                settings {
                    extensionRepos
                }
            }
        }
    "#;

    let data = match graphql_request(&client, &config, SET_MUTATION, json!({ "repos": clean })).await
    {
        Ok(d) => d,
        Err(_) => {
            graphql_request(&client, &config, UPDATE_FALLBACK, json!({ "repos": clean })).await?
        }
    };

    let updated = data
        .get("setSettings")
        .or_else(|| data.get("updateSettings"))
        .and_then(|s| s.get("settings"))
        .and_then(|s| s.get("extensionRepos"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or(clean);

    Ok(updated)
}

#[tauri::command]
pub async fn suwayomi_list_extensions(
    state: State<'_, AppState>,
    refresh: Option<bool>,
) -> Result<Vec<SuwayomiExtensionDto>, String> {
    let config = resolve_active_config(&state).await?;
    let client = build_http_client(30)?;

    const FETCH_MUTATION: &str = r#"
        mutation FetchExtensions {
            fetchExtensions(input: {}) {
                extensions {
                    pkgName
                    name
                    lang
                    versionName
                    isInstalled
                    isObsolete
                    hasUpdate
                    iconUrl
                }
            }
        }
    "#;

    const LIST_QUERY: &str = r#"
        query ListExtensions {
            extensions {
                nodes {
                    pkgName
                    name
                    lang
                    versionName
                    isInstalled
                    isObsolete
                    hasUpdate
                    iconUrl
                }
            }
        }
    "#;

    let nodes = if refresh == Some(true) {
        let data = graphql_request(&client, &config, FETCH_MUTATION, json!({})).await?;
        data.get("fetchExtensions")
            .and_then(|v| v.get("extensions"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        let data = graphql_request(&client, &config, LIST_QUERY, json!({})).await?;
        data.get("extensions")
            .and_then(|v| v.get("nodes"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };

    let mut exts: Vec<SuwayomiExtensionDto> = nodes
        .iter()
        .filter_map(parse_extension_item)
        .collect();

    exts.sort_by(|a, b| {
        b.is_installed
            .cmp(&a.is_installed)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(exts)
}

#[tauri::command]
pub async fn suwayomi_toggle_extension(
    state: State<'_, AppState>,
    pkg_name: String,
    install: bool,
) -> Result<bool, String> {
    let config = resolve_active_config(&state).await?;
    let client = build_http_client(45)?;

    const MUTATION: &str = r#"
        mutation UpdateExtension($id: String!, $install: Boolean!, $uninstall: Boolean!) {
            updateExtension(input: { id: $id, patch: { install: $install, uninstall: $uninstall } }) {
                extension {
                    pkgName
                    isInstalled
                }
            }
        }
    "#;

    let data = graphql_request(
        &client,
        &config,
        MUTATION,
        json!({
            "id": pkg_name,
            "install": install,
            "uninstall": !install,
        }),
    )
    .await?;

    let installed = data
        .get("updateExtension")
        .and_then(|v| v.get("extension"))
        .and_then(|e| e.get("isInstalled"))
        .and_then(Value::as_bool)
        .unwrap_or(install);

    Ok(installed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formats::archive::ArchiveDocument;
    use crate::formats::{DocumentProvider, FormatKind};

    #[test]
    fn normalize_server_url_validates_and_trims() {
        assert_eq!(
            normalize_server_url("  http://127.0.0.1:4567///  ").unwrap(),
            "http://127.0.0.1:4567"
        );
        assert_eq!(
            normalize_server_url("https://manga.local:8443/sub/").unwrap(),
            "https://manga.local:8443/sub"
        );
        assert!(normalize_server_url("").is_err());
        assert!(normalize_server_url("ftp://127.0.0.1:4567").is_err());
        assert!(normalize_server_url("http://").is_err());
    }

    #[test]
    fn sanitize_fs_component_handles_windows_rules() {
        assert_eq!(
            sanitize_fs_component("A: B / C * \"D\" ? <E> | F...", "Fallback"),
            "A B C D E F"
        );
        assert_eq!(sanitize_fs_component("CON", "Fallback"), "CON_");
        assert_eq!(sanitize_fs_component("nul", "Fallback"), "nul_");
        assert_eq!(sanitize_fs_component("   ...   ", "Fallback"), "Fallback");
    }

    #[test]
    fn format_chapter_filename_produces_sortable_names() {
        assert_eq!(
            format_chapter_filename(1.0, "The Beginning", 10),
            "Ch 001 - The Beginning.cbz"
        );
        assert_eq!(
            format_chapter_filename(12.5, "Extra", 11),
            "Ch 012.5 - Extra.cbz"
        );
        assert_eq!(format_chapter_filename(4.0, "Chapter 4", 12), "Ch 004.cbz");
        assert_eq!(format_chapter_filename(-1.0, "", 99), "Chapter 99.cbz");
    }

    #[test]
    fn build_comic_info_xml_escapes_special_chars() {
        let xml = build_comic_info_xml(
            "One & Two <Three>",
            "Ch \"1\" 'Start'",
            2.0,
            Some("A & B"),
            Some("Summary <test>"),
            5,
        );
        assert!(xml.contains("<Series>One &amp; Two &lt;Three&gt;</Series>"));
        assert!(xml.contains("<Title>Ch &quot;1&quot; &apos;Start&apos;</Title>"));
        assert!(xml.contains("<Writer>A &amp; B</Writer>"));
        assert!(xml.contains("<Summary>Summary &lt;test&gt;</Summary>"));
        assert!(xml.contains("<Number>2</Number>"));
        assert!(xml.contains("<PageCount>5</PageCount>"));
        assert!(!xml.contains("<Manga>YesAndRightToLeft</Manga>"));
    }

    #[test]
    fn write_cbz_atomic_creates_valid_archive_readable_by_engine() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dest = tmp.path().join("Ch 001 - Test.cbz");

        let mut png_bytes = Vec::new();
        {
            use image::codecs::png::{CompressionType, FilterType, PngEncoder};
            use image::ImageEncoder as _;
            let img = image::RgbaImage::new(2, 3);
            PngEncoder::new_with_quality(&mut png_bytes, CompressionType::Fast, FilterType::NoFilter)
                .write_image(img.as_raw(), 2, 3, image::ExtendedColorType::Rgba8)
                .expect("encode png");
        }

        let pages = vec![
            ("001.png".to_string(), png_bytes.clone()),
            ("002.png".to_string(), png_bytes),
        ];
        let xml = build_comic_info_xml(
            "Test Series",
            "Chapter One",
            1.0,
            Some("Test Author"),
            Some("Short summary"),
            2,
        );

        write_cbz_atomic(&dest, &pages, &xml).expect("write cbz");
        assert!(dest.is_file());
        assert!(!dest.with_extension("cbz.part").exists());

        let doc = ArchiveDocument::open(&dest, Some(FormatKind::Cbz)).expect("open cbz");
        let meta = doc.metadata().expect("metadata");
        let parsed_pages = doc.pages().expect("pages");
        assert_eq!(parsed_pages.len(), 2);
        assert_eq!(meta.series.as_deref(), Some("Test Series"));
        assert_eq!(meta.author.as_deref(), Some("Test Author"));
    }

    #[test]
    fn compare_chapter_numbers_asc_puts_first_chapter_first() {
        let mut items = vec![
            (97.5_f64, 5_i64),
            (-1.0_f64, 9_i64),
            (10.0_f64, 3_i64),
            (1.0_f64, 1_i64),
            (2.0_f64, 2_i64),
            (f64::NAN, 8_i64),
        ];
        items.sort_by(|a, b| compare_chapter_numbers_asc(a.0, a.1, b.0, b.1));
        let ids: Vec<i64> = items.into_iter().map(|(_, id)| id).collect();
        assert_eq!(ids, vec![1, 2, 3, 5, 8, 9]);
    }

    #[test]
    fn download_queue_state_dedupes_cancels_and_clears() {
        let mut q = SuwayomiDownloadQueueState::default();
        let added = q.enqueue_chapters(
            42,
            "src-1",
            "Delicious in Dungeon",
            Some("Ryoko Kui".to_string()),
            None,
            "Manga",
            vec![
                SuwayomiDownloadChapterInput {
                    chapter_id: 20,
                    name: "Chapter 2".to_string(),
                    chapter_number: 2.0,
                },
                SuwayomiDownloadChapterInput {
                    chapter_id: 10,
                    name: "Chapter 1".to_string(),
                    chapter_number: 1.0,
                },
                // Duplicate of chapter 10 should be ignored.
                SuwayomiDownloadChapterInput {
                    chapter_id: 10,
                    name: "Chapter 1".to_string(),
                    chapter_number: 1.0,
                },
            ],
        );
        assert_eq!(added, 2);
        let snap = q.snapshot();
        assert_eq!(snap.queued_count, 2);
        assert_eq!(snap.items[0].chapter_id, 10);
        assert_eq!(snap.items[1].chapter_id, 20);

        let first_id = snap.items[0].queue_id.clone();
        assert!(q.cancel_item(&first_id));
        let after_cancel = q.snapshot();
        assert_eq!(after_cancel.queued_count, 1);
        assert_eq!(after_cancel.items[0].status, "cancelled");

        q.clear_finished();
        let after_clear = q.snapshot();
        assert_eq!(after_clear.items.len(), 1);
        assert_eq!(after_clear.items[0].chapter_id, 20);
    }

    fn make_source(id: &str, name: &str, lang: &str, supports_latest: bool) -> SuwayomiSourceDto {
        SuwayomiSourceDto {
            id: id.to_string(),
            name: name.to_string(),
            display_name: name.to_string(),
            lang: lang.to_string(),
            icon_url: None,
            supports_latest,
        }
    }

    fn make_manga(source_id: &str, id: i64, title: &str) -> SuwayomiMangaItem {
        SuwayomiMangaItem {
            id,
            title: title.to_string(),
            thumbnail_url: None,
            source_id: source_id.to_string(),
            author: None,
            artist: None,
            status: None,
            description: None,
            in_library: false,
        }
    }

    #[test]
    fn is_local_source_detects_builtin_local_source() {
        assert!(is_local_source(&make_source("0", "Anything", "en", false)));
        assert!(is_local_source(&make_source(
            "999",
            "Custom",
            "localsourcelang",
            false
        )));
        assert!(is_local_source(&make_source(
            "999",
            "Local Source",
            "en",
            false
        )));
        assert!(!is_local_source(&make_source(
            "12345",
            "Weeb Central",
            "en",
            true
        )));
    }

    #[test]
    fn select_all_sources_targets_skips_local_prioritizes_english_and_handles_latest() {
        let local = make_source("0", "Local source", "localsourcelang", true);
        let jp = make_source("1", "JP Source", "ja", true);
        let multi = make_source("2", "Multi Source", "all", false);
        let en_no_latest = make_source("3", "Alpha EN", "en", false);
        let en_latest = make_source("4", "Zeta EN", "en", true);

        let sources = vec![local.clone(), jp.clone(), multi.clone(), en_no_latest.clone(), en_latest.clone()];

        let (popular_targets, popular_mode) =
            select_all_sources_targets(sources.clone(), "", "POPULAR");
        assert_eq!(popular_mode, "POPULAR");
        assert_eq!(
            popular_targets.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["3", "4", "2", "1"]
        );

        let (latest_targets, latest_mode) =
            select_all_sources_targets(sources.clone(), "", "LATEST");
        assert_eq!(latest_mode, "LATEST");
        assert_eq!(
            latest_targets.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["4", "1"]
        );

        let (search_targets, search_mode) =
            select_all_sources_targets(sources, "dungeon", "LATEST");
        assert_eq!(search_mode, "SEARCH");
        assert_eq!(search_targets.len(), 4);

        let (no_latest_targets, no_latest_mode) =
            select_all_sources_targets(vec![multi.clone(), en_no_latest.clone()], "", "LATEST");
        assert_eq!(no_latest_mode, "POPULAR");
        assert_eq!(
            no_latest_targets.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            vec!["3", "2"]
        );

        let (local_only_targets, local_only_mode) =
            select_all_sources_targets(vec![local], "", "POPULAR");
        assert_eq!(local_only_mode, "POPULAR");
        assert_eq!(local_only_targets.len(), 1);
        assert_eq!(local_only_targets[0].id, "0");
    }

    #[test]
    fn interleave_manga_batches_round_robins_and_deduplicates() {
        let batches = vec![
            vec![
                make_manga("1", 10, "A1"),
                make_manga("1", 11, "A2"),
                make_manga("1", 12, "A3"),
            ],
            vec![
                make_manga("2", 20, "B1"),
                make_manga("1", 10, "A1-dup"),
                make_manga("2", 21, "B2"),
            ],
        ];
        let interleaved = interleave_manga_batches(batches);
        let keys: Vec<(&str, i64)> = interleaved
            .iter()
            .map(|m| (m.source_id.as_str(), m.id))
            .collect();
        assert_eq!(
            keys,
            vec![("1", 10), ("2", 20), ("1", 11), ("1", 12), ("2", 21)]
        );
    }

    fn make_chapter(id: i64, name: &str, chapter_number: f64) -> SuwayomiChapterItem {
        SuwayomiChapterItem {
            id,
            name: name.to_string(),
            chapter_number,
            upload_date: None,
            scanlator: None,
            page_count: 0,
            is_read: false,
        }
    }

    #[test]
    fn diff_new_suwayomi_chapters_filters_by_id_number_and_decimals() {
        let remote = vec![
            make_chapter(101, "Chapter 1", 1.0),
            make_chapter(102, "Chapter 2", 2.0),
            make_chapter(103, "Ch. 4 - Extra", 4.0),
            make_chapter(104, "Chapter 12.5", 12.5),
            make_chapter(105, "Chapter 13", 13.0),
            make_chapter(106, "Bonus One-Shot", -1.0),
            make_chapter(107, "Special Epilogue", -1.0),
        ];

        let mut downloaded_ids = HashSet::new();
        downloaded_ids.insert(101); // Matched by chapter_id

        let local_vols = vec![2.0, 12.5]; // Matched by volume_number (int + decimal)
        let local_titles = vec![
            "Ch 004 - Side Story".to_string(), // Matched by title fallback number
            "Bonus One-Shot".to_string(),      // Matched unnumbered exact title
        ];

        let missing = diff_new_suwayomi_chapters(&remote, &downloaded_ids, &local_vols, &local_titles);
        let ids: Vec<i64> = missing.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![105, 107]);
    }

    #[test]
    fn series_suwayomi_link_upsert_merges_ids_and_cascades_on_delete() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::migrations::run_migrations(&conn).expect("migrations");
        let now = chrono::Utc::now().to_rfc3339();
        let cat_id: i64 = conn
            .query_row("SELECT id FROM categories WHERE slug = 'manga'", [], |r| r.get(0))
            .expect("manga category");
        conn.execute(
            "INSERT INTO series (name, category_id, created_at) VALUES ('Test Series', ?1, ?2)",
            rusqlite::params![cat_id, now],
        )
        .expect("insert series");
        let series_id = conn.last_insert_rowid();

        let first = upsert_series_suwayomi_link_inner(
            &conn,
            series_id,
            555,
            "src-en",
            "Test Series Manga",
            "Manga",
            &[10, 11],
            Some(2.0),
        )
        .expect("first upsert");
        assert_eq!(first.downloaded_chapter_count, 2);
        assert_eq!(first.last_known_chapter_number, Some(2.0));
        assert_eq!(first.suwayomi_source_id, "src-en");

        // Second upsert with overlapping id 11 and new id 12 should merge and keep source_id.
        let second = upsert_series_suwayomi_link_inner(
            &conn,
            series_id,
            555,
            "",
            "Test Series Manga",
            "Manga",
            &[11, 12],
            Some(3.0),
        )
        .expect("second upsert");
        assert_eq!(second.downloaded_chapter_count, 3);
        assert_eq!(second.last_known_chapter_number, Some(3.0));
        assert_eq!(second.suwayomi_source_id, "src-en");

        // Deleting series must cascade-delete the link row.
        conn.execute("DELETE FROM series WHERE id = ?1", rusqlite::params![series_id])
            .expect("delete series");
        let after_del = get_series_suwayomi_link_inner(&conn, series_id).expect("query after del");
        assert!(after_del.is_none());
    }
}
