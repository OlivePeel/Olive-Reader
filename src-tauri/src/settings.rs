use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SettingsError {
    #[error("failed to write settings file {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to serialize settings: {0}")]
    Serialize(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub theme: String,
    pub library_card_size: String,
    pub book_layout: String,
    pub manga_direction: String,
    pub manga_layout: String,
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    pub zen_rail_auto_hide: bool,
    pub online_dictionary_enabled: bool,
    pub shortcuts: BTreeMap<String, String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        let mut shortcuts = BTreeMap::new();
        shortcuts.insert("openSearch".to_string(), "Ctrl+F".to_string());
        shortcuts.insert("openSettings".to_string(), "Ctrl+,".to_string());
        shortcuts.insert("toggleZenRail".to_string(), "Z".to_string());
        shortcuts.insert("nextPage".to_string(), "ArrowRight".to_string());
        shortcuts.insert("nextPageSecondary".to_string(), "MouseForward".to_string());
        shortcuts.insert("prevPage".to_string(), "ArrowLeft".to_string());
        shortcuts.insert("prevPageSecondary".to_string(), "MouseBack".to_string());
        shortcuts.insert("toggleToc".to_string(), "T".to_string());
        shortcuts.insert("toggleAppearance".to_string(), "A".to_string());
        shortcuts.insert("backToLibrary".to_string(), "Escape".to_string());

        Self {
            theme: "parchment-olive".to_string(),
            library_card_size: "medium".to_string(),
            book_layout: "spread".to_string(),
            manga_direction: "rtl".to_string(),
            manga_layout: "spread".to_string(),
            font_family: "Literata".to_string(),
            font_size: 18.0,
            line_height: 1.65,
            zen_rail_auto_hide: false,
            online_dictionary_enabled: false,
            shortcuts,
        }
    }
}

impl AppSettings {
    /// Ensure enum-like settings contain safe values.
    pub fn sanitize(mut self) -> Self {
        self.theme = match self.theme.as_str() {
            "parchment-olive" | "aged-sepia" | "candlelight-dusk" | "midnight-ink" => self.theme,
            _ => "parchment-olive".to_string(),
        };
        self.library_card_size = match self.library_card_size.as_str() {
            "small" | "medium" | "large" | "xlarge" => self.library_card_size,
            _ => "medium".to_string(),
        };
        self.book_layout = match self.book_layout.as_str() {
            "spread" | "single" | "scroll" => self.book_layout,
            _ => "spread".to_string(),
        };
        self.manga_direction = match self.manga_direction.as_str() {
            "rtl" | "ltr" => self.manga_direction,
            _ => "rtl".to_string(),
        };
        self.manga_layout = match self.manga_layout.as_str() {
            "spread" | "single" | "webtoon" => self.manga_layout,
            _ => "spread".to_string(),
        };
        self.font_size = self.font_size.clamp(12.0, 32.0);
        self.line_height = self.line_height.clamp(1.2, 2.4);
        if self.font_family.trim().is_empty() {
            self.font_family = "Literata".to_string();
        }
        // Backfill secondary page-turn defaults for existing settings.json files
        // without overwriting explicit empty strings (which mean "Unbound").
        self.shortcuts
            .entry("nextPageSecondary".to_string())
            .or_insert_with(|| "MouseForward".to_string());
        self.shortcuts
            .entry("prevPageSecondary".to_string())
            .or_insert_with(|| "MouseBack".to_string());
        self
    }

    /// Load settings from `<PortableRoot>/data/settings.json`, falling back to
    /// defaults if missing or unreadable.
    pub fn load(path: &Path) -> Self {
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str::<AppSettings>(&raw)
                .map(AppSettings::sanitize)
                .unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    /// Atomically persist settings via a temporary sibling file inside `./data/`.
    pub fn save_atomic(&self, path: &Path) -> Result<Self, SettingsError> {
        let clean = self.clone().sanitize();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|source| SettingsError::Io {
                path: parent.display().to_string(),
                source,
            })?;
        }

        let tmp_path = path.with_extension("json.tmp");
        let payload = serde_json::to_string_pretty(&clean)?;

        fs::write(&tmp_path, payload).map_err(|source| SettingsError::Io {
            path: tmp_path.display().to_string(),
            source,
        })?;

        // On Windows, `rename` replaces an existing destination only if removed first
        // on older filesystems; handle cleanly while keeping data in the same folder.
        if path.exists() {
            let _ = fs::remove_file(path);
        }

        fs::rename(&tmp_path, path).map_err(|source| SettingsError::Io {
            path: path.display().to_string(),
            source,
        })?;

        Ok(clean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_sanitize() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let path = tmp.path().join("settings.json");

        let mut settings = AppSettings::default();
        settings.theme = "candlelight-dusk".to_string();
        settings.library_card_size = "large".to_string();
        settings.font_size = 99.0; // should clamp to 32.0
        settings.line_height = 0.5; // should clamp to 1.2
        settings.online_dictionary_enabled = true;

        let saved = settings.save_atomic(&path).expect("save_atomic");
        assert_eq!(saved.library_card_size, "large");
        assert_eq!(saved.font_size, 32.0);
        assert_eq!(saved.line_height, 1.2);
        assert!(path.exists());

        let loaded = AppSettings::load(&path);
        assert_eq!(loaded, saved);

        let mut invalid = AppSettings::default();
        invalid.library_card_size = "gigantic".to_string();
        assert_eq!(invalid.sanitize().library_card_size, "medium");
    }

    #[test]
    fn settings_load_falls_back_on_corrupt_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let path = tmp.path().join("settings.json");
        fs::write(&path, "{not valid json").expect("write");

        let loaded = AppSettings::load(&path);
        assert_eq!(loaded, AppSettings::default());
    }

    #[test]
    fn secondary_mouse_shortcuts_default_backfill_and_preserve_unbound() {
        let defaults = AppSettings::default();
        assert_eq!(
            defaults.shortcuts.get("nextPageSecondary").map(String::as_str),
            Some("MouseForward")
        );
        assert_eq!(
            defaults.shortcuts.get("prevPageSecondary").map(String::as_str),
            Some("MouseBack")
        );

        let tmp = tempfile::tempdir().expect("tempdir");
        let path = tmp.path().join("settings.json");

        // Legacy settings.json missing secondary keys should backfill defaults.
        fs::write(
            &path,
            r#"{ "shortcuts": { "nextPage": "D", "prevPage": "A" } }"#,
        )
        .expect("write legacy");
        let legacy = AppSettings::load(&path);
        assert_eq!(legacy.shortcuts.get("nextPage").map(String::as_str), Some("D"));
        assert_eq!(
            legacy.shortcuts.get("nextPageSecondary").map(String::as_str),
            Some("MouseForward")
        );
        assert_eq!(
            legacy.shortcuts.get("prevPageSecondary").map(String::as_str),
            Some("MouseBack")
        );

        // Explicit empty string means intentionally unbound and must be preserved.
        fs::write(
            &path,
            r#"{ "shortcuts": { "nextPage": "ArrowRight", "nextPageSecondary": "", "prevPageSecondary": "" } }"#,
        )
        .expect("write unbound");
        let unbound = AppSettings::load(&path);
        assert_eq!(
            unbound.shortcuts.get("nextPageSecondary").map(String::as_str),
            Some("")
        );
        assert_eq!(
            unbound.shortcuts.get("prevPageSecondary").map(String::as_str),
            Some("")
        );
    }
}
