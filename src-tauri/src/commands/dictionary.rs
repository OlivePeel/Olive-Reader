use crate::commands::AppState;
use crate::dictionary::{
    list_custom_dictionary_files, lookup_word as run_lookup_word, DictionaryLookupResult,
};
use tauri::State;

#[tauri::command]
pub fn lookup_word(
    state: State<'_, AppState>,
    word: String,
) -> Result<Option<DictionaryLookupResult>, String> {
    let online_enabled = state
        .settings
        .lock()
        .map(|s| s.online_dictionary_enabled)
        .unwrap_or(false);

    run_lookup_word(&state.paths.dictionaries_dir, &word, online_enabled)
}

#[tauri::command]
pub fn list_custom_dictionaries(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(list_custom_dictionary_files(&state.paths.dictionaries_dir))
}
