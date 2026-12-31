pub mod anilist;
pub mod annotations;
pub mod book;
pub mod library_manage;
pub mod manga;
pub mod suwayomi;
pub mod suwayomi_runtime;

use crate::db::{
    list_books as db_list_books, list_categories_with_counts, BookListItem, BookListQuery,
    CategorySummary,
};
use crate::library::scanner::{scan_library_with_mutex, ScanSummary};
use crate::logging;
use crate::portable::{PortablePaths, PortablePathsDto};
use crate::settings::AppSettings;
use rusqlite::Connection;
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::State;

pub struct AppState {
    pub paths: PortablePaths,
    pub db: Arc<Mutex<Connection>>,
    pub settings: Arc<Mutex<AppSettings>>,
    pub suwayomi_runtime: Arc<Mutex<suwayomi_runtime::SuwayomiRuntimeState>>,
    pub suwayomi_queue: Arc<Mutex<suwayomi::SuwayomiDownloadQueueState>>,
}

#[tauri::command]
pub fn get_portable_paths(state: State<'_, AppState>) -> PortablePathsDto {
    state.paths.to_dto()
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state
        .settings
        .lock()
        .map(|s| s.clone())
        .unwrap_or_else(|_| AppSettings::default())
}

#[tauri::command]
pub fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    let mut guard = state
        .settings
        .lock()
        .map_err(|_| "settings lock poisoned".to_string())?;
    let saved = settings
        .save_atomic(&state.paths.settings_path)
        .map_err(|e| e.to_string())?;
    *guard = saved.clone();
    drop(guard);

    logging::info(&format!("Saved settings (theme={})", saved.theme));
    Ok(saved)
}

#[tauri::command]
pub fn list_categories(state: State<'_, AppState>) -> Result<Vec<CategorySummary>, String> {
    let guard = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    list_categories_with_counts(&guard).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scan_library(state: State<'_, AppState>) -> Result<ScanSummary, String> {
    let paths = state.paths.clone();
    let db = Arc::clone(&state.db);
    let summary = tauri::async_runtime::spawn_blocking(move || {
        scan_library_with_mutex(&paths, &db).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("scan task failed: {e}"))??;

    logging::info(&format!(
        "Library scan completed: total={} added={} updated={} unchanged={} missing={}",
        summary.total, summary.added, summary.updated, summary.unchanged, summary.missing
    ));
    Ok(summary)
}

#[tauri::command]
pub fn list_books(
    state: State<'_, AppState>,
    query: Option<BookListQuery>,
) -> Result<Vec<BookListItem>, String> {
    let guard = state.db.lock().map_err(|_| "database lock poisoned".to_string())?;
    let effective = query.unwrap_or_default();
    db_list_books(&guard, &effective).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_portable_folder(state: State<'_, AppState>, target: String) -> Result<(), String> {
    let path = match target.as_str() {
        "root" => state.paths.root.clone(),
        "library" => state.paths.library_dir.clone(),
        "books_category" => state.paths.library_dir.join("Books"),
        "data" => state.paths.data_dir.clone(),
        "fonts" => state.paths.fonts_dir.clone(),
        "exports" => state.paths.data_dir.join("exports"),
        "logs" => state.paths.logs_dir.clone(),
        other => return Err(format!("disallowed folder target: {other}")),
    };

    // Defensive check ensuring target never leaves portable root.
    if !path.starts_with(&state.paths.root) {
        return Err("target path escapes portable root".to_string());
    }

    if let Err(err) = std::fs::create_dir_all(&path) {
        return Err(format!("failed to ensure folder {}: {err}", path.display()));
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer.exe")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("failed to open Explorer: {e}"))?;
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener)
            .arg(&path)
            .spawn()
            .map_err(|e| format!("failed to open folder: {e}"))?;
        Ok(())
    }
}
