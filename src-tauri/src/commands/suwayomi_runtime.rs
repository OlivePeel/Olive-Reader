use crate::commands::AppState;
use crate::logging;
use crate::portable::PortablePaths;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;
use zip::ZipArchive;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const GITHUB_RELEASE_LATEST_URL: &str =
    "https://api.github.com/repos/Suwayomi/Suwayomi-Server/releases/latest";
const DEFAULT_SUWAYOMI_PORT: u16 = 4567;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
pub struct SuwayomiRuntimeState {
    pub child: Option<Child>,
    pub port: Option<u16>,
    pub version: Option<String>,
    pub installing: bool,
}

impl Drop for SuwayomiRuntimeState {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiRuntimeStatus {
    pub mode: String,
    pub installed: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub version: Option<String>,
    pub install_dir: String,
    pub disk_size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiRuntimeProgressEvent {
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub message: String,
}

struct InstallFlagGuard {
    runtime: Arc<Mutex<SuwayomiRuntimeState>>,
}

impl Drop for InstallFlagGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.installing = false;
        }
    }
}

fn suwayomi_root_dir(paths: &PortablePaths) -> PathBuf {
    paths.data_dir.join("suwayomi")
}

fn suwayomi_runtime_dir(paths: &PortablePaths) -> PathBuf {
    suwayomi_root_dir(paths).join("runtime")
}

fn suwayomi_server_data_dir(paths: &PortablePaths) -> PathBuf {
    suwayomi_root_dir(paths).join("server-data")
}

fn suwayomi_env_dir(paths: &PortablePaths) -> PathBuf {
    suwayomi_root_dir(paths).join("env")
}

pub fn suwayomi_manga_cache_dir(paths: &PortablePaths) -> PathBuf {
    suwayomi_env_dir(paths)
        .join("tmp")
        .join("Tachidesk")
        .join("manga-cache")
}

/// Remove cached raw manga page files written by Suwayomi-Server inside
/// `./data/suwayomi/env/tmp/Tachidesk/manga-cache/` while keeping the
/// directory itself intact (and leaving `thumbnails/` untouched).
/// Returns the approximate number of bytes reclaimed.
pub fn clear_suwayomi_manga_cache(paths: &PortablePaths) -> u64 {
    let cache_dir = suwayomi_manga_cache_dir(paths);
    if !cache_dir.starts_with(&paths.data_dir) || !cache_dir.is_dir() {
        return 0;
    }

    let mut reclaimed = 0u64;
    let Ok(entries) = fs::read_dir(&cache_dir) else {
        return 0;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let size = compute_dir_size_bytes(&path);
            if fs::remove_dir_all(&path).is_ok() {
                reclaimed = reclaimed.saturating_add(size);
            }
        } else {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&path).is_ok() {
                reclaimed = reclaimed.saturating_add(size);
            }
        }
    }

    reclaimed
}

fn suwayomi_log_path(paths: &PortablePaths) -> PathBuf {
    paths.logs_dir.join("suwayomi-server.log")
}

fn emit_runtime_progress(
    app: Option<&AppHandle>,
    stage: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: &str,
) {
    if let Some(handle) = app {
        let percent = if total_bytes > 0 {
            ((downloaded_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0)
        } else if stage == "ready" {
            100.0
        } else {
            0.0
        };
        let _ = handle.emit(
            "suwayomi-runtime-progress",
            SuwayomiRuntimeProgressEvent {
                stage: stage.to_string(),
                downloaded_bytes,
                total_bytes,
                percent,
                message: message.to_string(),
            },
        );
    }
}

pub fn compute_dir_size_bytes(dir: &Path) -> u64 {
    if !dir.exists() {
        return 0;
    }
    let mut total = 0u64;
    for entry in WalkDir::new(dir).follow_links(false).into_iter().flatten() {
        if entry.file_type().is_file() {
            if let Ok(meta) = entry.metadata() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// Locate the portable Java executable and Suwayomi-Server JAR inside `runtime_dir`.
pub fn locate_bundled_binaries(runtime_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if !runtime_dir.is_dir() {
        return None;
    }

    let mut java_candidates: Vec<(bool, PathBuf)> = Vec::new();
    let mut jar_candidates: Vec<(bool, PathBuf)> = Vec::new();

    for entry in WalkDir::new(runtime_dir)
        .max_depth(5)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        #[cfg(target_os = "windows")]
        let is_java = file_name == "java.exe";
        #[cfg(not(target_os = "windows"))]
        let is_java = file_name == "java";

        if is_java {
            let parent_is_bin = path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .map(|s| s.eq_ignore_ascii_case("bin"))
                .unwrap_or(false);
            java_candidates.push((parent_is_bin, path.to_path_buf()));
        } else if file_name.ends_with(".jar") {
            let is_named_suwayomi = file_name.contains("suwayomi-server");
            let in_bin_or_root = path
                .parent()
                .map(|p| {
                    p == runtime_dir
                        || p.file_name()
                            .and_then(|n| n.to_str())
                            .map(|s| s.eq_ignore_ascii_case("bin"))
                            .unwrap_or(false)
                })
                .unwrap_or(false);
            if is_named_suwayomi || in_bin_or_root {
                jar_candidates.push((is_named_suwayomi, path.to_path_buf()));
            }
        }
    }

    java_candidates.sort_by_key(|(preferred, _)| !*preferred);
    jar_candidates.sort_by_key(|(preferred, _)| !*preferred);

    let java = java_candidates.into_iter().next()?.1;
    let jar = jar_candidates.into_iter().next()?.1;
    Some((java, jar))
}

pub fn pick_local_port() -> Result<u16, String> {
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", DEFAULT_SUWAYOMI_PORT)) {
        return Ok(listener
            .local_addr()
            .map_err(|e| format!("failed to read bound port: {e}"))?
            .port());
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("failed to bind a free localhost port: {e}"))?;
    Ok(listener
        .local_addr()
        .map_err(|e| format!("failed to read assigned localhost port: {e}"))?
        .port())
}

fn read_installed_version(runtime_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(runtime_dir.join("version.txt")).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn read_log_tail(log_path: &Path, max_lines: usize) -> String {
    let Ok(raw) = fs::read_to_string(log_path) else {
        return String::new();
    };
    let lines: Vec<&str> = raw.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}

/// Immediately kill and wait on any running bundled Suwayomi process.
pub fn stop_bundled_sync(runtime: &Arc<Mutex<SuwayomiRuntimeState>>) {
    let child_opt = {
        let Ok(mut guard) = runtime.lock() else {
            return;
        };
        guard.port = None;
        guard.child.take()
    };

    if let Some(mut child) = child_opt {
        let _ = child.kill();
        let _ = child.wait();
        logging::info("Stopped bundled Suwayomi-Server process.");
    }
}

fn build_status_snapshot(
    paths: &PortablePaths,
    runtime: &Arc<Mutex<SuwayomiRuntimeState>>,
    mode: &str,
) -> SuwayomiRuntimeStatus {
    let root_dir = suwayomi_root_dir(paths);
    let runtime_dir = suwayomi_runtime_dir(paths);
    let installed = locate_bundled_binaries(&runtime_dir).is_some();
    let file_version = read_installed_version(&runtime_dir);

    let (running, port, live_version) = if let Ok(mut guard) = runtime.lock() {
        let alive = if let Some(child) = guard.child.as_mut() {
            match child.try_wait() {
                Ok(None) => true,
                _ => {
                    guard.child = None;
                    guard.port = None;
                    false
                }
            }
        } else {
            false
        };
        (alive, guard.port, guard.version.clone())
    } else {
        (false, None, None)
    };

    let url = if running {
        port.map(|p| format!("http://127.0.0.1:{p}"))
    } else {
        None
    };

    SuwayomiRuntimeStatus {
        mode: mode.to_string(),
        installed,
        running,
        port: if running { port } else { None },
        url,
        version: live_version.or(file_version),
        install_dir: root_dir.to_string_lossy().into_owned(),
        disk_size_bytes: compute_dir_size_bytes(&root_dir),
    }
}

fn read_mode_from_state(state: &AppState) -> String {
    state
        .settings
        .lock()
        .map(|s| s.suwayomi_mode.clone())
        .unwrap_or_else(|_| "bundled".to_string())
}

/// Ensure the bundled Suwayomi-Server is running inside `./data/suwayomi/` and ready
/// to accept GraphQL requests. Returns `http://127.0.0.1:<port>`.
pub async fn ensure_bundled_started_inner(
    app: Option<&AppHandle>,
    paths: &PortablePaths,
    runtime: &Arc<Mutex<SuwayomiRuntimeState>>,
) -> Result<String, String> {
    // 1. Check if already running.
    {
        let mut guard = runtime
            .lock()
            .map_err(|_| "Suwayomi runtime lock poisoned".to_string())?;
        if let Some(child) = guard.child.as_mut() {
            match child.try_wait() {
                Ok(None) => {
                    if let Some(port) = guard.port {
                        return Ok(format!("http://127.0.0.1:{port}"));
                    }
                }
                _ => {
                    guard.child = None;
                    guard.port = None;
                }
            }
        }
    }

    // 2. Locate installed binaries.
    let runtime_dir = suwayomi_runtime_dir(paths);
    let Some((java_path, jar_path)) = locate_bundled_binaries(&runtime_dir) else {
        return Err(
            "Built-in Suwayomi engine is not installed yet. Click 'Install Built-in Engine' first."
                .to_string(),
        );
    };

    emit_runtime_progress(
        app,
        "starting",
        0,
        0,
        "Starting built-in Suwayomi engine...",
    );

    // 3. Prepare strictly portable directories inside `./data/suwayomi/`.
    let server_data_dir = suwayomi_server_data_dir(paths);
    let env_dir = suwayomi_env_dir(paths);
    let tmp_dir = env_dir.join("tmp");
    let log_path = suwayomi_log_path(paths);

    for dir in [&server_data_dir, &env_dir, &tmp_dir, &paths.logs_dir] {
        fs::create_dir_all(dir)
            .map_err(|e| format!("failed to create directory {}: {e}", dir.display()))?;
    }

    let reclaimed = clear_suwayomi_manga_cache(paths);
    if reclaimed > 0 {
        logging::info(&format!(
            "Cleared {:.1} MB of stale Suwayomi manga-cache before launch.",
            reclaimed as f64 / (1024.0 * 1024.0)
        ));
    }

    let port = pick_local_port()?;
    let log_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .map_err(|e| format!("failed to open Suwayomi log {}: {e}", log_path.display()))?;
    let log_err = log_file
        .try_clone()
        .map_err(|e| format!("failed to clone Suwayomi log handle: {e}"))?;

    let mut cmd = Command::new(&java_path);
    cmd.arg("-Dsuwayomi.tachidesk.config.server.ip=127.0.0.1")
        .arg(format!("-Dsuwayomi.tachidesk.config.server.port={port}"))
        .arg(format!(
            "-Dsuwayomi.tachidesk.config.server.rootDir={}",
            server_data_dir.display()
        ))
        .arg("-Dsuwayomi.tachidesk.config.server.initialOpenInBrowserEnabled=false")
        .arg("-Dsuwayomi.tachidesk.config.server.systemTrayEnabled=false")
        .arg("-Dsuwayomi.tachidesk.config.server.webUIEnabled=false")
        .arg(format!("-Djava.io.tmpdir={}", tmp_dir.display()))
        .arg("-jar")
        .arg(&jar_path)
        .current_dir(&server_data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    // Do NOT override APPDATA/LOCALAPPDATA/USERPROFILE on Windows: Suwayomi evaluates
    // `AppDirs.getUserDataDir()` eagerly as the default argument to `System.getProperty`,
    // which calls Win32 `SHGetKnownFolderPath(FOLDERID_LocalAppData)`. The actual server
    // directory is still strictly controlled by `-Dsuwayomi.tachidesk.config.server.rootDir`.
    #[cfg(not(target_os = "windows"))]
    {
        cmd.env("HOME", &env_dir)
            .env("XDG_DATA_HOME", &env_dir)
            .env("XDG_CONFIG_HOME", &env_dir)
            .env("XDG_CACHE_HOME", &env_dir);
    }

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch bundled Suwayomi engine: {e}"))?;

    {
        let mut guard = runtime
            .lock()
            .map_err(|_| "Suwayomi runtime lock poisoned".to_string())?;
        guard.child = Some(child);
        guard.port = Some(port);
    }

    // 4. Poll GraphQL endpoint until ready (up to 60s).
    let base_url = format!("http://127.0.0.1:{port}");
    let endpoint = format!("{base_url}/api/graphql");
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(3))
        .user_agent(concat!("OliveReader/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to build readiness HTTP client: {e}"))?;

    let started_at = Instant::now();
    let deadline = started_at + Duration::from_secs(60);
    let installed_ver = read_installed_version(&runtime_dir);

    while Instant::now() < deadline {
        // Check if process exited prematurely.
        let exited = {
            let mut guard = runtime
                .lock()
                .map_err(|_| "Suwayomi runtime lock poisoned".to_string())?;
            if let Some(child) = guard.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        guard.child = None;
                        guard.port = None;
                        Some(status.to_string())
                    }
                    Ok(None) => None,
                    Err(e) => {
                        guard.child = None;
                        guard.port = None;
                        Some(e.to_string())
                    }
                }
            } else {
                Some("stopped".to_string())
            }
        };

        if let Some(reason) = exited {
            let tail = read_log_tail(&log_path, 15);
            let msg = if tail.is_empty() {
                format!("Built-in Suwayomi engine exited unexpectedly ({reason}).")
            } else {
                format!("Built-in Suwayomi engine exited unexpectedly ({reason}):\n{tail}")
            };
            emit_runtime_progress(app, "error", 0, 0, &msg);
            return Err(msg);
        }

        // Fail fast if Suwayomi hits a fatal initialization exception while a background
        // coroutine keeps the JVM process alive.
        if started_at.elapsed() >= Duration::from_secs(2) {
            let tail = read_log_tail(&log_path, 30);
            if tail.contains("ExceptionInInitializerError") || tail.contains("AppDirsException") {
                stop_bundled_sync(runtime);
                let msg = format!("Built-in Suwayomi engine failed during startup:\n{tail}");
                emit_runtime_progress(app, "error", 0, 0, &msg);
                return Err(msg);
            }
        }

        if let Ok(resp) = client
            .post(&endpoint)
            .json(&json!({
                "query": "{ aboutServer { name version revision buildType } }"
            }))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<Value>().await {
                    if let Some(about) = body.get("data").and_then(|d| d.get("aboutServer")) {
                        let ver = about
                            .get("version")
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .or(installed_ver.clone());
                        if let Ok(mut guard) = runtime.lock() {
                            guard.version = ver.clone();
                        }
                        logging::info(&format!(
                            "Built-in Suwayomi-Server ready at {base_url} (version={})",
                            ver.as_deref().unwrap_or("unknown")
                        ));
                        emit_runtime_progress(
                            app,
                            "ready",
                            1,
                            1,
                            "Built-in Suwayomi engine is ready.",
                        );
                        return Ok(base_url);
                    }
                }
            }
        }

        std::thread::sleep(Duration::from_millis(500));
    }

    stop_bundled_sync(runtime);
    let tail = read_log_tail(&log_path, 15);
    let msg = if tail.is_empty() {
        "Timed out waiting for built-in Suwayomi engine to start (60s).".to_string()
    } else {
        format!("Timed out waiting for built-in Suwayomi engine to start (60s):\n{tail}")
    };
    emit_runtime_progress(app, "error", 0, 0, &msg);
    Err(msg)
}

fn extract_zip_into_staging(
    zip_path: &Path,
    staging_dir: &Path,
    version_tag: &str,
) -> Result<(), String> {
    if staging_dir.exists() {
        let _ = fs::remove_dir_all(staging_dir);
    }
    fs::create_dir_all(staging_dir)
        .map_err(|e| format!("failed to create staging directory: {e}"))?;

    let file = File::open(zip_path).map_err(|e| format!("failed to open downloaded zip: {e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("failed to read downloaded zip archive: {e}"))?;

    // Check if all entries share a single top-level wrapper folder so we can strip it cleanly.
    let mut first_root: Option<String> = None;
    let mut single_root = true;
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to inspect zip entry: {e}"))?;
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };
        let mut comps = enclosed.components();
        let Some(first) = comps.next() else {
            continue;
        };
        let root_str = first.as_os_str().to_string_lossy().into_owned();
        if comps.next().is_none() && !entry.is_dir() {
            single_root = false;
            break;
        }
        match &first_root {
            None => first_root = Some(root_str),
            Some(existing) if existing == &root_str => {}
            Some(_) => {
                single_root = false;
                break;
            }
        }
    }
    let strip_prefix = if single_root { first_root } else { None };

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to read zip entry {i}: {e}"))?;
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };

        let rel_path = if let Some(prefix) = &strip_prefix {
            match enclosed.strip_prefix(prefix) {
                Ok(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
                _ => continue,
            }
        } else {
            enclosed.to_path_buf()
        };

        let out_path = staging_dir.join(&rel_path);
        if !out_path.starts_with(staging_dir) {
            return Err("zip archive contains path traversal entry".to_string());
        }

        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("failed to create directory {}: {e}", out_path.display()))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!("failed to create parent directory {}: {e}", parent.display())
                })?;
            }
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("failed to create file {}: {e}", out_path.display()))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("failed to extract {}: {e}", out_path.display()))?;
        }
    }

    if locate_bundled_binaries(staging_dir).is_none() {
        return Err(
            "Extracted Suwayomi package is missing expected java.exe or Suwayomi-Server JAR."
                .to_string(),
        );
    }

    fs::write(staging_dir.join("version.txt"), version_tag)
        .map_err(|e| format!("failed to write version.txt: {e}"))?;
    Ok(())
}

// =========================================================================
// Tauri Commands
// =========================================================================

#[tauri::command]
pub fn suwayomi_runtime_status(
    state: State<'_, AppState>,
) -> Result<SuwayomiRuntimeStatus, String> {
    let mode = read_mode_from_state(&state);
    Ok(build_status_snapshot(
        &state.paths,
        &state.suwayomi_runtime,
        &mode,
    ))
}

#[tauri::command]
pub async fn suwayomi_install_bundled(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SuwayomiRuntimeStatus, String> {
    #[cfg(not(target_os = "windows"))]
    {
        return Err("Built-in Suwayomi installer is currently supported on Windows x64.".to_string());
    }

    let runtime = Arc::clone(&state.suwayomi_runtime);
    {
        let mut guard = runtime
            .lock()
            .map_err(|_| "Suwayomi runtime lock poisoned".to_string())?;
        if guard.installing {
            return Err("Built-in Suwayomi installation is already in progress.".to_string());
        }
        guard.installing = true;
    }
    let _install_guard = InstallFlagGuard {
        runtime: Arc::clone(&runtime),
    };

    stop_bundled_sync(&runtime);

    let paths = state.paths.clone();
    let root_dir = suwayomi_root_dir(&paths);
    let runtime_dir = suwayomi_runtime_dir(&paths);
    let staging_dir = root_dir.join("runtime.part");
    let zip_part = root_dir.join("suwayomi-download.zip.part");

    fs::create_dir_all(&root_dir)
        .map_err(|e| format!("failed to create {}: {e}", root_dir.display()))?;

    emit_runtime_progress(
        Some(&app),
        "fetching_release",
        0,
        0,
        "Checking latest official Suwayomi-Server release...",
    );

    let api_client = Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("OliveReader/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;

    let release: Value = api_client
        .get(GITHUB_RELEASE_LATEST_URL)
        .send()
        .await
        .map_err(|e| format!("Failed to reach GitHub releases API: {e}"))?
        .error_for_status()
        .map_err(|e| format!("GitHub releases API returned an error: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Failed to parse release metadata: {e}"))?;

    let version_tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("latest")
        .to_string();

    let assets = release
        .get("assets")
        .and_then(Value::as_array)
        .ok_or_else(|| "Release metadata contained no assets.".to_string())?;

    let target_asset = assets
        .iter()
        .find(|a| {
            a.get("name")
                .and_then(Value::as_str)
                .map(|n| n.ends_with("-windows-x64.zip"))
                .unwrap_or(false)
        })
        .ok_or_else(|| "Could not find Windows x64 zip asset in the latest Suwayomi release.".to_string())?;

    let download_url = target_asset
        .get("browser_download_url")
        .and_then(Value::as_str)
        .ok_or_else(|| "Release asset is missing download URL.".to_string())?
        .to_string();
    let expected_size = target_asset.get("size").and_then(Value::as_u64).unwrap_or(0);

    emit_runtime_progress(
        Some(&app),
        "downloading",
        0,
        expected_size,
        &format!("Downloading Suwayomi-Server {version_tag}..."),
    );

    let dl_client = Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .user_agent(concat!("OliveReader/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to build download HTTP client: {e}"))?;

    let mut response = dl_client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| format!("Failed to start Suwayomi download: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Download server returned an error: {e}"))?;

    let total_bytes = response.content_length().unwrap_or(expected_size);
    let mut out_file = File::create(&zip_part)
        .map_err(|e| format!("failed to create download temp file: {e}"))?;

    let mut downloaded: u64 = 0;
    let mut last_reported_bytes: u64 = 0;
    let mut last_reported_pct: i32 = -1;

    let download_res = async {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("Download interrupted: {e}"))?
        {
            out_file
                .write_all(&chunk)
                .map_err(|e| format!("Failed writing downloaded archive: {e}"))?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);

            let pct_int = if total_bytes > 0 {
                ((downloaded as f64 / total_bytes as f64) * 100.0).floor() as i32
            } else {
                0
            };

            if downloaded.saturating_sub(last_reported_bytes) >= 512 * 1024
                || pct_int != last_reported_pct
            {
                last_reported_bytes = downloaded;
                last_reported_pct = pct_int;
                emit_runtime_progress(
                    Some(&app),
                    "downloading",
                    downloaded,
                    total_bytes,
                    &format!("Downloading Suwayomi-Server {version_tag}..."),
                );
            }
        }
        out_file
            .flush()
            .map_err(|e| format!("Failed flushing download file: {e}"))?;
        Ok::<(), String>(())
    }
    .await;

    drop(out_file);

    if let Err(err) = download_res {
        let _ = fs::remove_file(&zip_part);
        emit_runtime_progress(Some(&app), "error", downloaded, total_bytes, &err);
        return Err(err);
    }

    emit_runtime_progress(
        Some(&app),
        "extracting",
        downloaded,
        total_bytes,
        "Extracting built-in Suwayomi engine into ./data/suwayomi/...",
    );

    let zip_clone = zip_part.clone();
    let staging_clone = staging_dir.clone();
    let ver_clone = version_tag.clone();

    let extract_res = tauri::async_runtime::spawn_blocking(move || {
        extract_zip_into_staging(&zip_clone, &staging_clone, &ver_clone)
    })
    .await
    .map_err(|e| format!("Extraction task failed: {e}"))?;

    let _ = fs::remove_file(&zip_part);

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging_dir);
        emit_runtime_progress(Some(&app), "error", 0, 0, &err);
        return Err(err);
    }

    if runtime_dir.exists() {
        fs::remove_dir_all(&runtime_dir)
            .map_err(|e| format!("failed to replace existing runtime folder: {e}"))?;
    }
    fs::rename(&staging_dir, &runtime_dir)
        .map_err(|e| format!("failed to finalize runtime folder: {e}"))?;

    logging::info(&format!(
        "Installed bundled Suwayomi-Server {version_tag} in {}",
        runtime_dir.display()
    ));

    // Automatically launch the newly installed engine.
    let _url = ensure_bundled_started_inner(Some(&app), &paths, &runtime).await?;

    let mode = read_mode_from_state(&state);
    Ok(build_status_snapshot(&paths, &runtime, &mode))
}

#[tauri::command]
pub async fn suwayomi_start_bundled(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SuwayomiRuntimeStatus, String> {
    let paths = state.paths.clone();
    let runtime = Arc::clone(&state.suwayomi_runtime);
    let _ = ensure_bundled_started_inner(Some(&app), &paths, &runtime).await?;
    let mode = read_mode_from_state(&state);
    Ok(build_status_snapshot(&paths, &runtime, &mode))
}

#[tauri::command]
pub fn suwayomi_stop_bundled(
    state: State<'_, AppState>,
) -> Result<SuwayomiRuntimeStatus, String> {
    stop_bundled_sync(&state.suwayomi_runtime);
    let _ = clear_suwayomi_manga_cache(&state.paths);
    let mode = read_mode_from_state(&state);
    Ok(build_status_snapshot(
        &state.paths,
        &state.suwayomi_runtime,
        &mode,
    ))
}

#[tauri::command]
pub fn suwayomi_uninstall_bundled(
    state: State<'_, AppState>,
) -> Result<SuwayomiRuntimeStatus, String> {
    stop_bundled_sync(&state.suwayomi_runtime);
    let root_dir = suwayomi_root_dir(&state.paths);
    if root_dir.exists() {
        fs::remove_dir_all(&root_dir)
            .map_err(|e| format!("failed to remove {}: {e}", root_dir.display()))?;
    }
    if let Ok(mut guard) = state.suwayomi_runtime.lock() {
        guard.version = None;
    }
    logging::info("Removed bundled Suwayomi-Server directory.");
    let mode = read_mode_from_state(&state);
    Ok(build_status_snapshot(
        &state.paths,
        &state.suwayomi_runtime,
        &mode,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locate_bundled_binaries_finds_nested_and_flat_layouts() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let java_dir = tmp.path().join("jre").join("bin");
        fs::create_dir_all(&java_dir).expect("mkdir");
        #[cfg(target_os = "windows")]
        let java_file = java_dir.join("java.exe");
        #[cfg(not(target_os = "windows"))]
        let java_file = java_dir.join("java");
        let jar_file = tmp.path().join("Suwayomi-Server-v2.4.2373.jar");

        fs::write(&java_file, b"stub").expect("write java");
        fs::write(&jar_file, b"stub").expect("write jar");

        let (found_java, found_jar) =
            locate_bundled_binaries(tmp.path()).expect("should locate binaries");
        assert_eq!(found_java, java_file);
        assert_eq!(found_jar, jar_file);
        assert!(compute_dir_size_bytes(tmp.path()) >= 8);
    }

    #[test]
    fn pick_local_port_returns_usable_port() {
        let port = pick_local_port().expect("should find port");
        assert!(port > 0);
    }

    #[test]
    fn clear_suwayomi_manga_cache_removes_pages_and_preserves_thumbnails() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        let tachidesk_dir = suwayomi_env_dir(&paths).join("tmp").join("Tachidesk");
        let manga_cache = tachidesk_dir.join("manga-cache");
        let nested_ch = manga_cache.join("ch-1");
        let thumbs_dir = tachidesk_dir.join("thumbnails");
        fs::create_dir_all(&nested_ch).expect("mkdir manga-cache");
        fs::create_dir_all(&thumbs_dir).expect("mkdir thumbnails");

        fs::write(manga_cache.join("root-page.jpg"), b"12345").expect("write root page");
        fs::write(nested_ch.join("001.webp"), b"abcdef").expect("write nested page");
        let thumb_file = thumbs_dir.join("cover.webp");
        fs::write(&thumb_file, b"thumb").expect("write thumb");

        let reclaimed = clear_suwayomi_manga_cache(&paths);
        assert_eq!(reclaimed, 11);
        assert!(manga_cache.is_dir(), "manga-cache directory itself should stay intact");
        assert_eq!(
            fs::read_dir(&manga_cache).expect("read dir").count(),
            0,
            "manga-cache should be empty after cleanup"
        );
        assert!(thumb_file.is_file(), "thumbnails must be preserved");
    }
}
