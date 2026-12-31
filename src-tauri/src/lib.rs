pub mod commands;
pub mod db;
pub mod formats;
pub mod library;
pub mod logging;
pub mod portable;
pub mod protocol;
pub mod settings;

use commands::AppState;
use portable::PortablePaths;
use settings::AppSettings;
use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

pub fn run(paths: PortablePaths) {
    logging::init(paths.logs_dir.clone());
    logging::info(&format!(
        "Starting Olive Reader (root: {})",
        paths.root.display()
    ));

    let conn = match db::open_and_migrate(&paths.db_path) {
        Ok(c) => c,
        Err(err) => {
            logging::error(&format!("Failed to initialize SQLite database: {err}"));
            panic!("Failed to initialize Olive Reader database: {err}");
        }
    };

    let stale_cache_reclaimed = commands::suwayomi_runtime::clear_suwayomi_manga_cache(&paths);
    if stale_cache_reclaimed > 0 {
        logging::info(&format!(
            "Cleared {:.1} MB of stale Suwayomi manga-cache on startup.",
            stale_cache_reclaimed as f64 / (1024.0 * 1024.0)
        ));
    }

    if let Ok(summary) = library::scanner::scan_library(&paths, &conn) {
        logging::info(&format!(
            "Initial scan: total={} added={} updated={}",
            summary.total, summary.added, summary.updated
        ));
    }

    let initial_settings = AppSettings::load(&paths.settings_path);
    let webview_dir = paths.webview_dir.clone();

    let state = AppState {
        paths,
        db: Arc::new(Mutex::new(conn)),
        settings: Arc::new(Mutex::new(initial_settings)),
        suwayomi_runtime: Arc::new(Mutex::new(
            commands::suwayomi_runtime::SuwayomiRuntimeState::default(),
        )),
        suwayomi_queue: Arc::new(Mutex::new(
            commands::suwayomi::SuwayomiDownloadQueueState::default(),
        )),
    };

    tauri::Builder::default()
        .manage(state)
        .register_asynchronous_uri_scheme_protocol("olive", move |ctx, request, responder| {
            let app_handle = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let app_state = app_handle.state::<AppState>();
                let response =
                    protocol::handle_request(&app_state.paths, &app_state.db, &request);
                responder.respond(response);
            });
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_portable_paths,
            commands::get_settings,
            commands::save_settings,
            commands::list_categories,
            commands::scan_library,
            commands::list_books,
            commands::open_portable_folder,
            // Manga & Comic engine (Phase 1)
            commands::manga::open_manga_book,
            commands::manga::read_manga_page,
            commands::manga::set_manga_cover_offset,
            commands::manga::read_manga_page_thumbnail,
            commands::manga::copy_manga_page_to_clipboard,
            commands::manga::copy_png_bytes_to_clipboard,
            // Reflowable Book engine (Phase 2)
            commands::book::open_reflowable_book,
            commands::book::get_reflowable_chapter,
            commands::book::get_all_reflowable_chapters,
            commands::book::read_reflowable_resource_base64,
            commands::book::search_reflowable_book,
            // Library management, series, shelves, metadata & custom fonts (Phase 3B)
            commands::library_manage::import_library_files,
            commands::library_manage::create_custom_category,
            commands::library_manage::update_category,
            commands::library_manage::delete_custom_category,
            commands::library_manage::get_book_metadata_details,
            commands::library_manage::update_book_metadata,
            commands::library_manage::update_book_cover,
            commands::library_manage::delete_book,
            commands::library_manage::list_series,
            commands::library_manage::list_series_books,
            commands::library_manage::get_series_metadata_details,
            commands::library_manage::update_series_metadata,
            commands::library_manage::set_series_cover_book,
            commands::library_manage::set_series_cover_books,
            commands::library_manage::list_books_by_ids,
            commands::library_manage::get_next_in_series,
            commands::library_manage::list_shelves,
            commands::library_manage::create_shelf,
            commands::library_manage::delete_shelf,
            commands::library_manage::set_shelf_books,
            commands::library_manage::add_series_to_shelf,
            commands::library_manage::add_books_to_shelf,
            commands::library_manage::toggle_book_shelf,
            commands::library_manage::list_shelf_books,
            commands::library_manage::list_custom_fonts,
            commands::library_manage::read_custom_font_base64,
            // Linked external library folders, selection inspection & batch linking
            commands::library_manage::pick_folder_dialog,
            commands::library_manage::pick_book_files_dialog,
            commands::library_manage::inspect_import_selection,
            commands::library_manage::link_library_items_batch,
            commands::library_manage::copy_library_items_batch,
            commands::library_manage::list_library_sources,
            commands::library_manage::add_library_source,
            commands::library_manage::remove_library_source,
            commands::library_manage::toggle_library_source,
            // Annotations, reading progress, sessions, stats & export
            commands::annotations::save_reading_progress,
            commands::annotations::batch_update_reading_progress,
            commands::annotations::list_bookmarks,
            commands::annotations::create_bookmark,
            commands::annotations::delete_bookmark,
            commands::annotations::record_reading_session,
            commands::annotations::get_reading_stats,
            commands::annotations::export_annotations,
            // Suwayomi-Server client (bundled portable engine or external server)
            commands::suwayomi::suwayomi_test_connection,
            commands::suwayomi::suwayomi_list_sources,
            commands::suwayomi::suwayomi_search_manga,
            commands::suwayomi::suwayomi_get_manga_details,
            commands::suwayomi::suwayomi_fetch_thumbnail,
            commands::suwayomi::suwayomi_download_chapters,
            commands::suwayomi::suwayomi_enqueue_downloads,
            commands::suwayomi::suwayomi_get_download_queue,
            commands::suwayomi::suwayomi_cancel_queued_download,
            commands::suwayomi::suwayomi_cancel_all_queued_downloads,
            commands::suwayomi::suwayomi_clear_finished_downloads,
            commands::suwayomi::suwayomi_get_series_link,
            commands::suwayomi::suwayomi_list_linked_series,
            commands::suwayomi::suwayomi_link_series,
            commands::suwayomi::suwayomi_unlink_series,
            commands::suwayomi::suwayomi_check_series_updates,
            commands::suwayomi::suwayomi_check_all_updates,
            commands::suwayomi::suwayomi_get_extension_repos,
            commands::suwayomi::suwayomi_set_extension_repos,
            commands::suwayomi::suwayomi_list_extensions,
            commands::suwayomi::suwayomi_toggle_extension,
            commands::suwayomi_runtime::suwayomi_runtime_status,
            commands::suwayomi_runtime::suwayomi_install_bundled,
            commands::suwayomi_runtime::suwayomi_start_bundled,
            commands::suwayomi_runtime::suwayomi_stop_bundled,
            commands::suwayomi_runtime::suwayomi_uninstall_bundled,
            // AniList tracking & per-series auto-sync
            commands::anilist::anilist_get_status,
            commands::anilist::anilist_begin_oauth_login,
            commands::anilist::anilist_connect,
            commands::anilist::anilist_disconnect,
            commands::anilist::anilist_set_global_auto_sync,
            commands::anilist::anilist_search_media,
            commands::anilist::anilist_get_series_link,
            commands::anilist::anilist_get_book_series_link,
            commands::anilist::anilist_list_linked_series,
            commands::anilist::anilist_link_series,
            commands::anilist::anilist_update_series_link,
            commands::anilist::anilist_unlink_series,
            commands::anilist::anilist_sync_series_now,
        ])
        .setup(move |app| {
            // Create the single main window explicitly with an isolated data_directory
            // inside `./data/webview/` so WebView2 never writes to %APPDATA%.
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("Olive Reader")
                .inner_size(1280.0, 820.0)
                .min_inner_size(860.0, 600.0)
                .center()
                .data_directory(webview_dir.clone());

            let window = builder.build()?;
            let _ = window.show();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Olive Reader")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<AppState>();
                commands::suwayomi_runtime::stop_bundled_sync(&state.suwayomi_runtime);
                let _ = commands::suwayomi_runtime::clear_suwayomi_manga_cache(&state.paths);
            }
        });
}
