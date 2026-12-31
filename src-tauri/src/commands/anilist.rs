use crate::commands::AppState;
use crate::logging;
use crate::portable::PortablePaths;
use chrono::Utc;
use reqwest::{Client, StatusCode};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const ANILIST_GRAPHQL_URL: &str = "https://graphql.anilist.co";
pub const DEFAULT_ANILIST_CLIENT_ID: &str = "62427";
const ANILIST_CALLBACK_PORT: u16 = 41932;

static OAUTH_LISTENER_GEN: AtomicU64 = AtomicU64::new(0);

pub fn build_anilist_authorize_url(client_id: Option<&str>) -> String {
    let resolved = client_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or(DEFAULT_ANILIST_CLIENT_ID);
    format!("https://anilist.co/api/v2/oauth/authorize?client_id={resolved}&response_type=token")
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AniListAuthConfig {
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub viewer_id: Option<i64>,
    #[serde(default)]
    pub viewer_name: Option<String>,
    #[serde(default)]
    pub viewer_url: Option<String>,
    #[serde(default = "default_true")]
    pub auto_sync_enabled: bool,
}

impl Default for AniListAuthConfig {
    fn default() -> Self {
        Self {
            access_token: String::new(),
            client_id: String::new(),
            viewer_id: None,
            viewer_name: None,
            viewer_url: None,
            auto_sync_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AniListAccountStatusDto {
    pub connected: bool,
    pub client_id: String,
    pub viewer_id: Option<i64>,
    pub viewer_name: Option<String>,
    pub viewer_url: Option<String>,
    pub auto_sync_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AniListMediaSearchItem {
    pub id: i64,
    pub title: String,
    pub native_title: Option<String>,
    pub format: String,
    pub status: Option<String>,
    pub chapters: Option<i64>,
    pub volumes: Option<i64>,
    pub cover_image: Option<String>,
    pub site_url: Option<String>,
    pub user_list_status: Option<String>,
    pub user_progress: Option<i64>,
    pub user_progress_volumes: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AniListSeriesLinkDto {
    pub series_id: i64,
    pub series_name: String,
    pub anilist_media_id: i64,
    pub media_title: String,
    pub media_format: String,
    pub total_chapters: Option<i64>,
    pub total_volumes: Option<i64>,
    pub sync_unit: String,
    pub auto_sync: bool,
    pub remote_status: String,
    pub last_synced_progress: i64,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AniListSyncResultDto {
    pub link: AniListSeriesLinkDto,
    pub pushed_progress: i64,
    pub pushed_status: String,
    pub skipped: bool,
    pub message: String,
}

// =========================================================================
// Portable auth config (`./data/anilist.json`)
// =========================================================================

pub fn anilist_config_path(paths: &PortablePaths) -> PathBuf {
    paths.data_dir.join("anilist.json")
}

pub fn load_auth_config(path: &Path) -> AniListAuthConfig {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<AniListAuthConfig>(&raw).unwrap_or_default(),
        Err(_) => AniListAuthConfig::default(),
    }
}

pub fn save_auth_config_atomic(path: &Path, cfg: &AniListAuthConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create data directory {}: {e}", parent.display()))?;
    }
    let tmp_path = path.with_extension("json.tmp");
    let payload = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("failed to serialize AniList config: {e}"))?;
    fs::write(&tmp_path, payload)
        .map_err(|e| format!("failed to write temporary AniList config: {e}"))?;
    if fs::rename(&tmp_path, path).is_err() {
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        fs::rename(&tmp_path, path)
            .map_err(|e| format!("failed to save AniList config {}: {e}", path.display()))?;
    }
    Ok(())
}

pub fn remove_auth_config(path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_file(path)
            .map_err(|e| format!("failed to remove AniList config {}: {e}", path.display()))?;
    }
    Ok(())
}

fn status_from_config(cfg: &AniListAuthConfig) -> AniListAccountStatusDto {
    AniListAccountStatusDto {
        connected: !cfg.access_token.trim().is_empty(),
        client_id: cfg.client_id.clone(),
        viewer_id: cfg.viewer_id,
        viewer_name: cfg.viewer_name.clone(),
        viewer_url: cfg.viewer_url.clone(),
        auto_sync_enabled: cfg.auto_sync_enabled,
    }
}

// =========================================================================
// Helpers & Pure Logic
// =========================================================================

pub(crate) fn sanitize_remote_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_uppercase().as_str() {
        "CURRENT" => "CURRENT",
        "COMPLETED" => "COMPLETED",
        "PAUSED" => "PAUSED",
        "DROPPED" => "DROPPED",
        "PLANNING" => "PLANNING",
        "REPEATING" => "REPEATING",
        _ => "CURRENT",
    }
}

pub(crate) fn sanitize_sync_unit(raw: &str) -> &'static str {
    if raw.trim().eq_ignore_ascii_case("volumes") {
        "volumes"
    } else {
        "chapters"
    }
}

fn build_http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(concat!("OliveReader/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize HTTP client: {e}"))
}

async fn anilist_graphql(
    client: &Client,
    access_token: Option<&str>,
    query: &str,
    variables: Value,
) -> Result<Value, String> {
    let mut req = client
        .post(ANILIST_GRAPHQL_URL)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .json(&json!({
            "query": query,
            "variables": variables,
        }));

    if let Some(token) = access_token.map(str::trim).filter(|t| !t.is_empty()) {
        req = req.bearer_auth(token);
    }

    let response = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "Timed out connecting to AniList.".to_string()
        } else if e.is_connect() {
            "Could not reach AniList. Check your internet connection.".to_string()
        } else {
            format!("AniList request failed: {e}")
        }
    })?;

    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        return Err("AniList rejected the access token (HTTP 401). Please reconnect.".to_string());
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err("AniList rate limit reached (HTTP 429). Try again in a moment.".to_string());
    }

    let payload: Value = response
        .json()
        .await
        .map_err(|e| format!("Invalid JSON response from AniList: {e}"))?;

    if !status.is_success() {
        let msg = payload
            .get("errors")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Unexpected error");
        return Err(format!("AniList returned HTTP {status}: {msg}"));
    }

    if let Some(errors) = payload.get("errors").and_then(Value::as_array) {
        if let Some(msg) = errors
            .first()
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
        {
            return Err(format!("AniList error: {msg}"));
        }
    }

    payload
        .get("data")
        .cloned()
        .ok_or_else(|| "AniList returned an empty GraphQL response.".to_string())
}

pub(crate) fn parse_search_media_items(data: &Value) -> Vec<AniListMediaSearchItem> {
    let media_arr = match data
        .get("Page")
        .and_then(|p| p.get("media"))
        .and_then(Value::as_array)
    {
        Some(arr) => arr,
        None => return Vec::new(),
    };

    media_arr
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_i64()?;
            let title_obj = m.get("title");
            let english = title_obj
                .and_then(|t| t.get("english"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let romaji = title_obj
                .and_then(|t| t.get("romaji"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let native = title_obj
                .and_then(|t| t.get("native"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let title = english
                .or(romaji)
                .or(native)
                .unwrap_or("Untitled")
                .to_string();

            let entry = m.get("mediaListEntry").filter(|v| !v.is_null());

            Some(AniListMediaSearchItem {
                id,
                title,
                native_title: native.map(ToString::to_string),
                format: m
                    .get("format")
                    .and_then(Value::as_str)
                    .unwrap_or("MANGA")
                    .to_string(),
                status: m
                    .get("status")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                chapters: m.get("chapters").and_then(Value::as_i64),
                volumes: m.get("volumes").and_then(Value::as_i64),
                cover_image: m
                    .get("coverImage")
                    .and_then(|c| c.get("medium").or_else(|| c.get("large")))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                site_url: m
                    .get("siteUrl")
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                user_list_status: entry
                    .and_then(|e| e.get("status"))
                    .and_then(Value::as_str)
                    .map(ToString::to_string),
                user_progress: entry
                    .and_then(|e| e.get("progress"))
                    .and_then(Value::as_i64),
                user_progress_volumes: entry
                    .and_then(|e| e.get("progressVolumes"))
                    .and_then(Value::as_i64),
            })
        })
        .collect()
}

/// Compute the progress and status to push to AniList for a linked series.
/// Returns `None` when automatic sync should be skipped (disabled, zero progress, or not ahead of last synced progress).
pub(crate) fn compute_anilist_sync_plan(
    link: &AniListSeriesLinkDto,
    completed_volume_numbers: &[f64],
    completed_book_count: i64,
    force_manual: bool,
) -> Option<(i64, String)> {
    let max_vol_num = completed_volume_numbers
        .iter()
        .copied()
        .filter(|n| n.is_finite() && *n >= 1.0)
        .map(|n| n.floor() as i64)
        .max()
        .unwrap_or(0);

    let local_progress = if max_vol_num > 0 {
        max_vol_num
    } else {
        completed_book_count.max(0)
    };

    let mut target_status = sanitize_remote_status(&link.remote_status).to_string();
    let total_known = if link.sync_unit == "volumes" {
        link.total_volumes
    } else {
        link.total_chapters
    };

    if let Some(total) = total_known {
        if total > 0 && local_progress >= total {
            target_status = "COMPLETED".to_string();
        } else if local_progress > 0 && target_status == "PLANNING" {
            target_status = "CURRENT".to_string();
        }
    } else if local_progress > 0 && target_status == "PLANNING" {
        target_status = "CURRENT".to_string();
    }

    if !force_manual {
        if !link.auto_sync || local_progress <= 0 || local_progress <= link.last_synced_progress {
            return None;
        }
    }

    Some((local_progress, target_status))
}

async fn push_media_list_entry(
    client: &Client,
    access_token: &str,
    media_id: i64,
    sync_unit: &str,
    progress: i64,
    status: &str,
) -> Result<(i64, String), String> {
    const MUTATION_CHAPTERS: &str = r#"
        mutation SaveProgress($mediaId: Int!, $status: MediaListStatus, $progress: Int) {
            SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress) {
                id
                status
                progress
            }
        }
    "#;

    const MUTATION_VOLUMES: &str = r#"
        mutation SaveProgressVol($mediaId: Int!, $status: MediaListStatus, $progressVolumes: Int) {
            SaveMediaListEntry(mediaId: $mediaId, status: $status, progressVolumes: $progressVolumes) {
                id
                status
                progressVolumes
            }
        }
    "#;

    let clean_status = sanitize_remote_status(status);
    let data = if sync_unit == "volumes" {
        anilist_graphql(
            client,
            Some(access_token),
            MUTATION_VOLUMES,
            json!({
                "mediaId": media_id,
                "status": clean_status,
                "progressVolumes": progress.max(0),
            }),
        )
        .await?
    } else {
        anilist_graphql(
            client,
            Some(access_token),
            MUTATION_CHAPTERS,
            json!({
                "mediaId": media_id,
                "status": clean_status,
                "progress": progress.max(0),
            }),
        )
        .await?
    };

    let saved = data
        .get("SaveMediaListEntry")
        .ok_or_else(|| "AniList returned no SaveMediaListEntry object.".to_string())?;
    let pushed_status = saved
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or(clean_status)
        .to_string();
    let pushed_progress = if sync_unit == "volumes" {
        saved
            .get("progressVolumes")
            .and_then(Value::as_i64)
            .unwrap_or(progress)
    } else {
        saved
            .get("progress")
            .and_then(Value::as_i64)
            .unwrap_or(progress)
    };

    Ok((pushed_progress, pushed_status))
}

// =========================================================================
// SQLite Helpers
// =========================================================================

pub(crate) fn get_series_anilist_link_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<Option<AniListSeriesLinkDto>, String> {
    conn.query_row(
        "SELECT
            l.series_id,
            s.name,
            l.anilist_media_id,
            l.media_title,
            l.media_format,
            l.total_chapters,
            l.total_volumes,
            l.sync_unit,
            l.auto_sync,
            l.remote_status,
            l.last_synced_progress,
            l.last_synced_at,
            l.last_error,
            l.updated_at
         FROM series_anilist_links l
         INNER JOIN series s ON s.id = l.series_id
         WHERE l.series_id = ?1",
        params![series_id],
        |row| {
            Ok(AniListSeriesLinkDto {
                series_id: row.get(0)?,
                series_name: row.get(1)?,
                anilist_media_id: row.get(2)?,
                media_title: row.get(3)?,
                media_format: row.get(4)?,
                total_chapters: row.get(5)?,
                total_volumes: row.get(6)?,
                sync_unit: row.get(7)?,
                auto_sync: row.get::<_, i64>(8)? != 0,
                remote_status: row.get(9)?,
                last_synced_progress: row.get(10)?,
                last_synced_at: row.get(11)?,
                last_error: row.get(12)?,
                updated_at: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("failed to query AniList link for series {series_id}: {e}"))
}

pub(crate) fn list_series_anilist_links_inner(
    conn: &Connection,
) -> Result<Vec<AniListSeriesLinkDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                l.series_id,
                s.name,
                l.anilist_media_id,
                l.media_title,
                l.media_format,
                l.total_chapters,
                l.total_volumes,
                l.sync_unit,
                l.auto_sync,
                l.remote_status,
                l.last_synced_progress,
                l.last_synced_at,
                l.last_error,
                l.updated_at
             FROM series_anilist_links l
             INNER JOIN series s ON s.id = l.series_id
             ORDER BY lower(s.name) ASC",
        )
        .map_err(|e| format!("failed to prepare AniList links query: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AniListSeriesLinkDto {
                series_id: row.get(0)?,
                series_name: row.get(1)?,
                anilist_media_id: row.get(2)?,
                media_title: row.get(3)?,
                media_format: row.get(4)?,
                total_chapters: row.get(5)?,
                total_volumes: row.get(6)?,
                sync_unit: row.get(7)?,
                auto_sync: row.get::<_, i64>(8)? != 0,
                remote_status: row.get(9)?,
                last_synced_progress: row.get(10)?,
                last_synced_at: row.get(11)?,
                last_error: row.get(12)?,
                updated_at: row.get(13)?,
            })
        })
        .map_err(|e| format!("failed to query AniList links: {e}"))?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("failed to read AniList link row: {e}"))?);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_series_anilist_link_inner(
    conn: &Connection,
    series_id: i64,
    anilist_media_id: i64,
    media_title: &str,
    media_format: &str,
    total_chapters: Option<i64>,
    total_volumes: Option<i64>,
    sync_unit: &str,
    auto_sync: bool,
    remote_status: &str,
    initial_synced_progress: i64,
) -> Result<AniListSeriesLinkDto, String> {
    let now = Utc::now().to_rfc3339();
    let unit = sanitize_sync_unit(sync_unit);
    let status = sanitize_remote_status(remote_status);
    let flag: i64 = if auto_sync { 1 } else { 0 };
    let clean_format = if media_format.trim().is_empty() {
        "MANGA"
    } else {
        media_format.trim()
    };

    conn.execute(
        "INSERT INTO series_anilist_links (
            series_id,
            anilist_media_id,
            media_title,
            media_format,
            total_chapters,
            total_volumes,
            sync_unit,
            auto_sync,
            remote_status,
            last_synced_progress,
            last_synced_at,
            last_error,
            updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL, ?11)
         ON CONFLICT(series_id) DO UPDATE SET
            anilist_media_id = excluded.anilist_media_id,
            media_title = excluded.media_title,
            media_format = excluded.media_format,
            total_chapters = excluded.total_chapters,
            total_volumes = excluded.total_volumes,
            sync_unit = excluded.sync_unit,
            auto_sync = excluded.auto_sync,
            remote_status = excluded.remote_status,
            last_synced_progress = excluded.last_synced_progress,
            last_error = NULL,
            updated_at = excluded.updated_at",
        params![
            series_id,
            anilist_media_id,
            media_title.trim(),
            clean_format,
            total_chapters,
            total_volumes,
            unit,
            flag,
            status,
            initial_synced_progress.max(0),
            now
        ],
    )
    .map_err(|e| format!("failed to upsert AniList link: {e}"))?;

    get_series_anilist_link_inner(conn, series_id)?
        .ok_or_else(|| "AniList link not found after upsert".to_string())
}

pub(crate) fn update_series_anilist_link_inner(
    conn: &Connection,
    series_id: i64,
    auto_sync: Option<bool>,
    sync_unit: Option<&str>,
    remote_status: Option<&str>,
) -> Result<AniListSeriesLinkDto, String> {
    let existing = get_series_anilist_link_inner(conn, series_id)?
        .ok_or_else(|| format!("Series {series_id} is not linked to AniList."))?;
    let next_auto: i64 = if auto_sync.unwrap_or(existing.auto_sync) {
        1
    } else {
        0
    };
    let next_unit = sync_unit
        .map(sanitize_sync_unit)
        .unwrap_or(sanitize_sync_unit(&existing.sync_unit));
    let next_status = remote_status
        .map(sanitize_remote_status)
        .unwrap_or(sanitize_remote_status(&existing.remote_status));
    let now = Utc::now().to_rfc3339();

    conn.execute(
        "UPDATE series_anilist_links
         SET auto_sync = ?1,
             sync_unit = ?2,
             remote_status = ?3,
             updated_at = ?4
         WHERE series_id = ?5",
        params![next_auto, next_unit, next_status, now, series_id],
    )
    .map_err(|e| format!("failed to update AniList link: {e}"))?;

    get_series_anilist_link_inner(conn, series_id)?
        .ok_or_else(|| "AniList link missing after update".to_string())
}

pub(crate) fn delete_series_anilist_link_inner(
    conn: &Connection,
    series_id: i64,
) -> Result<(), String> {
    conn.execute(
        "DELETE FROM series_anilist_links WHERE series_id = ?1",
        params![series_id],
    )
    .map_err(|e| format!("failed to delete AniList link: {e}"))?;
    Ok(())
}

fn load_series_completed_progress(
    conn: &Connection,
    series_id: i64,
) -> Result<(Vec<f64>, i64), String> {
    let mut stmt = conn
        .prepare(
            "SELECT volume_number
             FROM books
             WHERE series_id = ?1 AND missing = 0 AND reading_status = 'completed'",
        )
        .map_err(|e| format!("failed to prepare completed progress query: {e}"))?;
    let rows = stmt
        .query_map(params![series_id], |r| r.get::<_, Option<f64>>(0))
        .map_err(|e| format!("failed to query completed progress: {e}"))?;

    let mut nums = Vec::new();
    let mut count = 0i64;
    for r in rows {
        let vol = r.map_err(|e| format!("failed to read completed book row: {e}"))?;
        count += 1;
        if let Some(v) = vol {
            nums.push(v);
        }
    }
    Ok((nums, count))
}

fn record_sync_outcome(
    conn: &Connection,
    series_id: i64,
    pushed_progress: Option<i64>,
    pushed_status: Option<&str>,
    error: Option<&str>,
) -> Result<Option<AniListSeriesLinkDto>, String> {
    let now = Utc::now().to_rfc3339();
    if let Some(err_msg) = error {
        conn.execute(
            "UPDATE series_anilist_links
             SET last_error = ?1,
                 updated_at = ?2
             WHERE series_id = ?3",
            params![err_msg, now, series_id],
        )
        .map_err(|e| format!("failed to record AniList sync error: {e}"))?;
    } else {
        let prog = pushed_progress.unwrap_or(0).max(0);
        let status = pushed_status.map(sanitize_remote_status).unwrap_or("CURRENT");
        conn.execute(
            "UPDATE series_anilist_links
             SET last_synced_progress = ?1,
                 remote_status = ?2,
                 last_synced_at = ?3,
                 last_error = NULL,
                 updated_at = ?3
             WHERE series_id = ?4",
            params![prog, status, now, series_id],
        )
        .map_err(|e| format!("failed to record AniList sync result: {e}"))?;
    }
    get_series_anilist_link_inner(conn, series_id)
}

// =========================================================================
// Background Auto-Sync Hook (called from annotations.rs on completion)
// =========================================================================

pub fn maybe_spawn_auto_sync_for_books(
    app: AppHandle,
    paths: PortablePaths,
    db: Arc<Mutex<Connection>>,
    book_ids: Vec<i64>,
) {
    if book_ids.is_empty() {
        return;
    }

    let cfg = load_auth_config(&anilist_config_path(&paths));
    if cfg.access_token.trim().is_empty() || !cfg.auto_sync_enabled {
        return;
    }

    let jobs: Vec<(AniListSeriesLinkDto, i64, String)> = {
        let Ok(conn) = db.lock() else {
            return;
        };
        let mut seen_series: HashSet<i64> = HashSet::new();
        let mut planned = Vec::new();
        for book_id in book_ids {
            let sid: Option<i64> = conn
                .query_row(
                    "SELECT series_id FROM books WHERE id = ?1",
                    params![book_id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            let Some(series_id) = sid else {
                continue;
            };
            if !seen_series.insert(series_id) {
                continue;
            }
            let Ok(Some(link)) = get_series_anilist_link_inner(&conn, series_id) else {
                continue;
            };
            if !link.auto_sync {
                continue;
            }
            let Ok((vols, count)) = load_series_completed_progress(&conn, series_id) else {
                continue;
            };
            if let Some((progress, status)) =
                compute_anilist_sync_plan(&link, &vols, count, false)
            {
                planned.push((link, progress, status));
            }
        }
        planned
    };

    if jobs.is_empty() {
        return;
    }

    let token = cfg.access_token.trim().to_string();
    tauri::async_runtime::spawn(async move {
        let Ok(client) = build_http_client(20) else {
            return;
        };
        for (link, progress, status) in jobs {
            let res = push_media_list_entry(
                &client,
                &token,
                link.anilist_media_id,
                &link.sync_unit,
                progress,
                &status,
            )
            .await;

            let updated_opt = match res {
                Ok((pushed_prog, pushed_stat)) => {
                    logging::info(&format!(
                        "AniList auto-synced '{}' to {} {} ({})",
                        link.series_name, link.sync_unit, pushed_prog, pushed_stat
                    ));
                    db.lock().ok().and_then(|conn| {
                        record_sync_outcome(
                            &conn,
                            link.series_id,
                            Some(pushed_prog),
                            Some(&pushed_stat),
                            None,
                        )
                        .ok()
                        .flatten()
                    })
                }
                Err(err) => {
                    logging::warn(&format!(
                        "AniList auto-sync failed for '{}': {err}",
                        link.series_name
                    ));
                    db.lock().ok().and_then(|conn| {
                        record_sync_outcome(&conn, link.series_id, None, None, Some(&err))
                            .ok()
                            .flatten()
                    })
                }
            };

            if let Some(updated) = updated_opt {
                let _ = app.emit("anilist-sync-updated", updated);
            }
        }
    });
}

// =========================================================================
// Tauri Commands
// =========================================================================

#[tauri::command]
pub fn anilist_get_status(state: State<'_, AppState>) -> AniListAccountStatusDto {
    let cfg = load_auth_config(&anilist_config_path(&state.paths));
    status_from_config(&cfg)
}

async fn connect_anilist_with_token(
    paths: &PortablePaths,
    access_token: &str,
    client_id: Option<String>,
) -> Result<AniListAccountStatusDto, String> {
    let token = access_token.trim().to_string();
    if token.is_empty() {
        return Err("Paste an AniList access token to connect.".to_string());
    }

    const VIEWER_QUERY: &str = r#"
        query {
            Viewer {
                id
                name
                siteUrl
            }
        }
    "#;

    let client = build_http_client(20)?;
    let data = anilist_graphql(&client, Some(&token), VIEWER_QUERY, json!({})).await?;
    let viewer = data
        .get("Viewer")
        .ok_or_else(|| "Could not load AniList account profile from that token.".to_string())?;

    let path = anilist_config_path(paths);
    let existing = load_auth_config(&path);
    let clean_client_id = client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            if !existing.client_id.trim().is_empty() {
                Some(existing.client_id.clone())
            } else {
                None
            }
        })
        .unwrap_or_else(|| DEFAULT_ANILIST_CLIENT_ID.to_string());

    let cfg = AniListAuthConfig {
        access_token: token,
        client_id: clean_client_id,
        viewer_id: viewer.get("id").and_then(Value::as_i64),
        viewer_name: viewer
            .get("name")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        viewer_url: viewer
            .get("siteUrl")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        auto_sync_enabled: existing.auto_sync_enabled,
    };

    save_auth_config_atomic(&path, &cfg)?;
    logging::info(&format!(
        "Connected AniList account: {}",
        cfg.viewer_name.as_deref().unwrap_or("unknown")
    ));
    Ok(status_from_config(&cfg))
}

fn parse_http_request_head_and_body(buf: &[u8]) -> Option<(&str, &str, Vec<u8>)> {
    let sep = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&buf[..sep]).ok()?;
    let request_line = head.lines().next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    let path = parts.next()?;
    let body = buf[sep + 4..].to_vec();
    Some((method, path, body))
}

fn read_http_request(stream: &mut TcpStream) -> Option<Vec<u8>> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        if let Ok(head_str) = std::str::from_utf8(&buf[..pos]) {
                            for line in head_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse::<usize>().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length {
                        break;
                    }
                }
                if buf.len() > 65536 {
                    return None;
                }
            }
            Err(_) => break,
        }
    }

    if buf.is_empty() {
        None
    } else {
        Some(buf)
    }
}

fn write_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

const ANILIST_CALLBACK_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Olive Reader - AniList</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #efe7d8; color: #26211b; font-family: system-ui, sans-serif; }
  .card { width: 420px; max-width: 90vw; padding: 28px; background: #f7f1e6; border: 1px solid #9d917e; border-radius: 0; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 0; font-size: 14px; line-height: 1.5; color: #5b5144; }
</style>
</head>
<body>
  <div class="card">
    <h1 id="title">Connecting to Olive Reader...</h1>
    <p id="msg">Please wait while your AniList account is verified.</p>
  </div>
  <script>
    (function () {
      var hash = window.location.hash.replace(/^#/, '');
      var params = new URLSearchParams(hash);
      var token = params.get('access_token');
      var titleEl = document.getElementById('title');
      var msgEl = document.getElementById('msg');
      if (!token) {
        titleEl.textContent = 'No token received';
        msgEl.textContent = 'AniList did not return an access token. Please close this tab and try again in Olive Reader.';
        return;
      }
      fetch('/anilist/token', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: token
      }).then(function (res) {
        return res.text().then(function (text) {
          if (res.ok) {
            titleEl.textContent = 'Connected to Olive Reader';
            msgEl.textContent = (text || 'Account linked.') + ' You can close this tab and return to Olive Reader.';
          } else {
            titleEl.textContent = 'Could not connect';
            msgEl.textContent = text || 'Olive Reader could not verify the AniList token.';
          }
        });
      }).catch(function () {
        titleEl.textContent = 'Connection error';
        msgEl.textContent = 'Could not send the token back to Olive Reader.';
      });
    })();
  </script>
</body>
</html>"#;

fn spawn_oauth_callback_listener(app: AppHandle, paths: PortablePaths, client_id: String) {
    let gen = OAUTH_LISTENER_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let listener = match TcpListener::bind(("127.0.0.1", ANILIST_CALLBACK_PORT)) {
            Ok(l) => l,
            Err(err) => {
                logging::warn(&format!(
                    "Could not bind AniList callback port {ANILIST_CALLBACK_PORT}: {err}"
                ));
                return;
            }
        };
        let _ = listener.set_nonblocking(true);
        let deadline = Instant::now() + Duration::from_secs(180);

        while Instant::now() < deadline {
            if OAUTH_LISTENER_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let Some(raw) = read_http_request(&mut stream) else {
                        continue;
                    };
                    let Some((method, path, body)) = parse_http_request_head_and_body(&raw) else {
                        write_http_response(&mut stream, "400 Bad Request", "text/plain", "Bad request");
                        continue;
                    };
                    let path_only = path.split('?').next().unwrap_or(path);
                    if method == "GET" && path_only == "/anilist/callback" {
                        write_http_response(
                            &mut stream,
                            "200 OK",
                            "text/html; charset=utf-8",
                            ANILIST_CALLBACK_HTML,
                        );
                    } else if method == "POST" && path_only == "/anilist/token" {
                        let token = String::from_utf8_lossy(&body).trim().to_string();
                        let result = tauri::async_runtime::block_on(connect_anilist_with_token(
                            &paths,
                            &token,
                            Some(client_id.clone()),
                        ));
                        match result {
                            Ok(status) => {
                                let name = status
                                    .viewer_name
                                    .clone()
                                    .unwrap_or_else(|| "AniList user".to_string());
                                let _ = app.emit("anilist-auth-updated", status);
                                write_http_response(
                                    &mut stream,
                                    "200 OK",
                                    "text/plain; charset=utf-8",
                                    &format!("Connected as {name}."),
                                );
                                return;
                            }
                            Err(err) => {
                                write_http_response(
                                    &mut stream,
                                    "400 Bad Request",
                                    "text/plain; charset=utf-8",
                                    &err,
                                );
                            }
                        }
                    } else {
                        write_http_response(&mut stream, "404 Not Found", "text/plain", "Not found");
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(_) => {
                    break;
                }
            }
        }
    });
}

fn open_url_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
        return Ok(());
    }
}

#[tauri::command]
pub fn anilist_begin_oauth_login(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let auth_url = build_anilist_authorize_url(None);
    spawn_oauth_callback_listener(
        app,
        state.paths.clone(),
        DEFAULT_ANILIST_CLIENT_ID.to_string(),
    );
    open_url_in_browser(&auth_url)?;
    Ok(auth_url)
}

#[tauri::command]
pub async fn anilist_connect(
    state: State<'_, AppState>,
    access_token: String,
    client_id: Option<String>,
) -> Result<AniListAccountStatusDto, String> {
    connect_anilist_with_token(&state.paths, &access_token, client_id).await
}

#[tauri::command]
pub fn anilist_disconnect(state: State<'_, AppState>) -> Result<AniListAccountStatusDto, String> {
    let path = anilist_config_path(&state.paths);
    remove_auth_config(&path)?;
    logging::info("Disconnected AniList account.");
    Ok(status_from_config(&AniListAuthConfig::default()))
}

#[tauri::command]
pub fn anilist_set_global_auto_sync(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<AniListAccountStatusDto, String> {
    let path = anilist_config_path(&state.paths);
    let mut cfg = load_auth_config(&path);
    cfg.auto_sync_enabled = enabled;
    save_auth_config_atomic(&path, &cfg)?;
    Ok(status_from_config(&cfg))
}

#[tauri::command]
pub async fn anilist_search_media(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<AniListMediaSearchItem>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Enter a manga or light novel title to search AniList.".to_string());
    }

    const SEARCH_QUERY: &str = r#"
        query SearchManga($search: String!) {
            Page(page: 1, perPage: 12) {
                media(search: $search, type: MANGA, sort: SEARCH_MATCH) {
                    id
                    title {
                        english
                        romaji
                        native
                    }
                    format
                    status
                    chapters
                    volumes
                    siteUrl
                    coverImage {
                        medium
                    }
                    mediaListEntry {
                        status
                        progress
                        progressVolumes
                    }
                }
            }
        }
    "#;

    let cfg = load_auth_config(&anilist_config_path(&state.paths));
    let token_opt = if cfg.access_token.trim().is_empty() {
        None
    } else {
        Some(cfg.access_token.as_str())
    };
    let client = build_http_client(20)?;
    let data = anilist_graphql(&client, token_opt, SEARCH_QUERY, json!({ "search": trimmed })).await?;
    Ok(parse_search_media_items(&data))
}

#[tauri::command]
pub fn anilist_get_series_link(
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<Option<AniListSeriesLinkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    get_series_anilist_link_inner(&guard, series_id)
}

#[tauri::command]
pub fn anilist_list_linked_series(
    state: State<'_, AppState>,
) -> Result<Vec<AniListSeriesLinkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    list_series_anilist_links_inner(&guard)
}

#[tauri::command]
pub fn anilist_get_book_series_link(
    state: State<'_, AppState>,
    book_id: i64,
) -> Result<Option<AniListSeriesLinkDto>, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    let series_id: Option<i64> = guard
        .query_row(
            "SELECT series_id FROM books WHERE id = ?1",
            params![book_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("failed to look up series for book {book_id}: {e}"))?
        .flatten();
    match series_id {
        Some(sid) => get_series_anilist_link_inner(&guard, sid),
        None => Ok(None),
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn anilist_link_series(
    state: State<'_, AppState>,
    series_id: i64,
    anilist_media_id: i64,
    media_title: String,
    media_format: String,
    total_chapters: Option<i64>,
    total_volumes: Option<i64>,
    sync_unit: Option<String>,
    auto_sync: bool,
    remote_status: Option<String>,
    initial_synced_progress: Option<i64>,
) -> Result<AniListSeriesLinkDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;

    let category_kind: String = guard
        .query_row(
            "SELECT c.kind
             FROM series s
             INNER JOIN categories c ON c.id = s.category_id
             WHERE s.id = ?1",
            params![series_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("series {series_id} not found: {e}"))?;

    let default_unit = if category_kind.eq_ignore_ascii_case("book")
        || media_format.eq_ignore_ascii_case("NOVEL")
    {
        "volumes"
    } else {
        "chapters"
    };

    let unit = sync_unit
        .as_deref()
        .map(sanitize_sync_unit)
        .unwrap_or(default_unit);
    let status = remote_status
        .as_deref()
        .map(sanitize_remote_status)
        .unwrap_or("CURRENT");

    upsert_series_anilist_link_inner(
        &guard,
        series_id,
        anilist_media_id,
        &media_title,
        &media_format,
        total_chapters,
        total_volumes,
        unit,
        auto_sync,
        status,
        initial_synced_progress.unwrap_or(0),
    )
}

#[tauri::command]
pub fn anilist_update_series_link(
    state: State<'_, AppState>,
    series_id: i64,
    auto_sync: Option<bool>,
    sync_unit: Option<String>,
    remote_status: Option<String>,
) -> Result<AniListSeriesLinkDto, String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    update_series_anilist_link_inner(
        &guard,
        series_id,
        auto_sync,
        sync_unit.as_deref(),
        remote_status.as_deref(),
    )
}

#[tauri::command]
pub fn anilist_unlink_series(state: State<'_, AppState>, series_id: i64) -> Result<(), String> {
    let guard = state
        .db
        .lock()
        .map_err(|_| "database lock poisoned".to_string())?;
    delete_series_anilist_link_inner(&guard, series_id)
}

#[tauri::command]
pub async fn anilist_sync_series_now(
    app: AppHandle,
    state: State<'_, AppState>,
    series_id: i64,
) -> Result<AniListSyncResultDto, String> {
    let cfg = load_auth_config(&anilist_config_path(&state.paths));
    if cfg.access_token.trim().is_empty() {
        return Err("Connect your AniList account in Settings first.".to_string());
    }

    let (link, vols, count) = {
        let guard = state
            .db
            .lock()
            .map_err(|_| "database lock poisoned".to_string())?;
        let link = get_series_anilist_link_inner(&guard, series_id)?
            .ok_or_else(|| format!("Series {series_id} is not linked to AniList."))?;
        let (vols, count) = load_series_completed_progress(&guard, series_id)?;
        (link, vols, count)
    };

    let (target_progress, target_status) = compute_anilist_sync_plan(&link, &vols, count, true)
        .unwrap_or((link.last_synced_progress, sanitize_remote_status(&link.remote_status).to_string()));

    let client = build_http_client(20)?;
    match push_media_list_entry(
        &client,
        cfg.access_token.trim(),
        link.anilist_media_id,
        &link.sync_unit,
        target_progress,
        &target_status,
    )
    .await
    {
        Ok((pushed_progress, pushed_status)) => {
            let updated_link = {
                let guard = state
                    .db
                    .lock()
                    .map_err(|_| "database lock poisoned".to_string())?;
                record_sync_outcome(
                    &guard,
                    series_id,
                    Some(pushed_progress),
                    Some(&pushed_status),
                    None,
                )?
                .unwrap_or(link)
            };
            let _ = app.emit("anilist-sync-updated", updated_link.clone());
            let unit_label = if updated_link.sync_unit == "volumes" {
                "Vol."
            } else {
                "Ch."
            };
            Ok(AniListSyncResultDto {
                link: updated_link,
                pushed_progress,
                pushed_status: pushed_status.clone(),
                skipped: false,
                message: format!("Synced to AniList: {unit_label} {pushed_progress} ({pushed_status})."),
            })
        }
        Err(err) => {
            if let Ok(guard) = state.db.lock() {
                if let Ok(Some(updated)) =
                    record_sync_outcome(&guard, series_id, None, None, Some(&err))
                {
                    let _ = app.emit("anilist-sync-updated", updated);
                }
            }
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_link(auto_sync: bool, sync_unit: &str, last_synced: i64, total_ch: Option<i64>, total_vol: Option<i64>, status: &str) -> AniListSeriesLinkDto {
        AniListSeriesLinkDto {
            series_id: 1,
            series_name: "Dungeon Meshi".to_string(),
            anilist_media_id: 86082,
            media_title: "Delicious in Dungeon".to_string(),
            media_format: "MANGA".to_string(),
            total_chapters: total_ch,
            total_volumes: total_vol,
            sync_unit: sync_unit.to_string(),
            auto_sync,
            remote_status: status.to_string(),
            last_synced_progress: last_synced,
            last_synced_at: None,
            last_error: None,
            updated_at: String::new(),
        }
    }

    #[test]
    fn anilist_auth_config_round_trip_and_remove_inside_portable_data() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        let path = anilist_config_path(&paths);
        assert!(path.ends_with(Path::new("data").join("anilist.json")));

        let cfg = AniListAuthConfig {
            access_token: "secret-token-123".to_string(),
            client_id: "9999".to_string(),
            viewer_id: Some(42),
            viewer_name: Some("OliveReaderUser".to_string()),
            viewer_url: Some("https://anilist.co/user/OliveReaderUser".to_string()),
            auto_sync_enabled: false,
        };
        save_auth_config_atomic(&path, &cfg).expect("save");
        let loaded = load_auth_config(&path);
        assert_eq!(loaded.access_token, "secret-token-123");
        assert_eq!(loaded.client_id, "9999");
        assert_eq!(loaded.viewer_id, Some(42));
        assert!(!loaded.auto_sync_enabled);

        remove_auth_config(&path).expect("remove");
        assert!(!path.exists());
        assert!(!status_from_config(&load_auth_config(&path)).connected);
    }

    #[test]
    fn compute_anilist_sync_plan_respects_auto_sync_never_downgrades_and_autocompletes() {
        let link_off = make_link(false, "chapters", 0, Some(97), Some(14), "CURRENT");
        assert_eq!(compute_anilist_sync_plan(&link_off, &[1.0, 2.0], 2, false), None);
        assert_eq!(compute_anilist_sync_plan(&link_off, &[1.0, 2.0], 2, true), Some((2, "CURRENT".to_string())));

        let link_on = make_link(true, "chapters", 10, Some(97), Some(14), "PLANNING");
        // Never downgrade below last_synced_progress (10) on auto-sync
        assert_eq!(compute_anilist_sync_plan(&link_on, &[5.0, 10.0], 2, false), None);
        // Advance from PLANNING to CURRENT when exceeding last synced
        assert_eq!(compute_anilist_sync_plan(&link_on, &[10.0, 11.5], 3, false), Some((11, "CURRENT".to_string())));
        // Auto-complete when hitting known total
        assert_eq!(compute_anilist_sync_plan(&link_on, &[97.0], 97, false), Some((97, "COMPLETED".to_string())));

        let link_vol = make_link(true, "volumes", 0, None, Some(26), "CURRENT");
        assert_eq!(compute_anilist_sync_plan(&link_vol, &[], 3, false), Some((3, "CURRENT".to_string())));
        assert_eq!(compute_anilist_sync_plan(&link_vol, &[26.0], 26, false), Some((26, "COMPLETED".to_string())));
    }

    #[test]
    fn parse_search_media_items_extracts_titles_counts_and_user_progress() {
        let sample = json!({
            "Page": {
                "media": [
                    {
                        "id": 86082,
                        "title": {
                            "english": "Delicious in Dungeon",
                            "romaji": "Dungeon Meshi",
                            "native": "ダンジョン飯"
                        },
                        "format": "MANGA",
                        "status": "FINISHED",
                        "chapters": 97,
                        "volumes": 14,
                        "siteUrl": "https://anilist.co/manga/86082",
                        "coverImage": { "medium": "https://example.com/cover.jpg" },
                        "mediaListEntry": {
                            "status": "CURRENT",
                            "progress": 42,
                            "progressVolumes": 6
                        }
                    },
                    {
                        "id": 12345,
                        "title": { "english": null, "romaji": "Fallback Title", "native": null },
                        "format": "NOVEL",
                        "chapters": null,
                        "volumes": 26,
                        "mediaListEntry": null
                    }
                ]
            }
        });
        let items = parse_search_media_items(&sample);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, 86082);
        assert_eq!(items[0].title, "Delicious in Dungeon");
        assert_eq!(items[0].user_list_status.as_deref(), Some("CURRENT"));
        assert_eq!(items[0].user_progress, Some(42));
        assert_eq!(items[0].user_progress_volumes, Some(6));
        assert_eq!(items[1].title, "Fallback Title");
        assert_eq!(items[1].format, "NOVEL");
        assert_eq!(items[1].user_progress, None);
    }

    #[test]
    fn series_anilist_link_crud_and_cascade_delete() {
        let conn = Connection::open_in_memory().expect("in-memory db");
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::migrations::run_migrations(&conn).expect("migrations");
        let now = Utc::now().to_rfc3339();
        let cat_id: i64 = conn
            .query_row("SELECT id FROM categories WHERE slug = 'manga'", [], |r| r.get(0))
            .expect("manga category");
        conn.execute(
            "INSERT INTO series (name, category_id, created_at) VALUES ('Dungeon Meshi', ?1, ?2)",
            params![cat_id, now],
        )
        .expect("insert series");
        let series_id = conn.last_insert_rowid();

        let created = upsert_series_anilist_link_inner(
            &conn,
            series_id,
            86082,
            "Delicious in Dungeon",
            "MANGA",
            Some(97),
            Some(14),
            "chapters",
            true,
            "CURRENT",
            12,
        )
        .expect("upsert");
        assert!(created.auto_sync);
        assert_eq!(created.last_synced_progress, 12);

        let toggled = update_series_anilist_link_inner(
            &conn,
            series_id,
            Some(false),
            Some("volumes"),
            Some("PAUSED"),
        )
        .expect("update");
        assert!(!toggled.auto_sync);
        assert_eq!(toggled.sync_unit, "volumes");
        assert_eq!(toggled.remote_status, "PAUSED");

        conn.execute("DELETE FROM series WHERE id = ?1", params![series_id])
            .expect("delete series");
        assert!(get_series_anilist_link_inner(&conn, series_id).unwrap().is_none());
    }

    #[test]
    fn build_anilist_authorize_url_uses_builtin_client_id_62427() {
        assert_eq!(
            build_anilist_authorize_url(None),
            "https://anilist.co/api/v2/oauth/authorize?client_id=62427&response_type=token"
        );
        assert_eq!(
            build_anilist_authorize_url(Some("   ")),
            "https://anilist.co/api/v2/oauth/authorize?client_id=62427&response_type=token"
        );
        assert_eq!(
            build_anilist_authorize_url(Some("not-a-number")),
            "https://anilist.co/api/v2/oauth/authorize?client_id=62427&response_type=token"
        );
        assert_eq!(
            build_anilist_authorize_url(Some("12345")),
            "https://anilist.co/api/v2/oauth/authorize?client_id=12345&response_type=token"
        );
    }

    #[test]
    fn parse_http_request_head_and_body_extracts_post_token() {
        let req = b"POST /anilist/token HTTP/1.1\r\nHost: 127.0.0.1:41932\r\nContent-Length: 9\r\n\r\nabc.def.g";
        let (method, path, body) = parse_http_request_head_and_body(req).expect("parse request");
        assert_eq!(method, "POST");
        assert_eq!(path, "/anilist/token");
        assert_eq!(String::from_utf8(body).unwrap(), "abc.def.g");
    }
}
