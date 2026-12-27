#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use olive_reader_lib::portable::PortablePaths;

fn main() {
    let paths = PortablePaths::resolve().expect("failed to resolve Olive Reader root");
    paths
        .ensure_directories()
        .expect("failed to create Olive Reader folders");

    // Ensure WebView2 always writes its profile/cache inside `<PortableRoot>/data/webview/`
    // before Tauri or any WebView2 loader initializes.
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &paths.webview_dir);

    olive_reader_lib::run(paths);
}
