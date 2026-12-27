use crate::portable::PortablePaths;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path};
use thiserror::Error;

const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;
const STYLE_SUFFIXES: &[&str] = &[
    "regular",
    "normal",
    "book",
    "roman",
    "medium",
    "semibold",
    "demibold",
    "extrabold",
    "ultrabold",
    "bold",
    "italic",
    "oblique",
    "light",
    "extralight",
    "ultralight",
    "thin",
    "black",
    "heavy",
    "variable",
    "variablefont",
    "vf",
];

#[derive(Debug, Error)]
pub enum FontError {
    #[error("invalid font filename: {0}")]
    InvalidFileName(String),
    #[error("unsupported font format: {0}")]
    UnsupportedFormat(String),
    #[error("font not found: {0}")]
    NotFound(String),
    #[error("font file exceeds maximum supported size: {0}")]
    TooLarge(String),
    #[error("io error reading custom font: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontInfo {
    pub family: String,
    pub file_name: String,
    pub format: String,
    pub mime_type: String,
    pub file_size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontData {
    pub family: String,
    pub file_name: String,
    pub format: String,
    pub mime_type: String,
    pub base64_data: String,
}

/// Scan `<PortableRoot>/data/fonts/` for drop-in `.ttf`, `.otf`, and `.woff2` files.
pub fn list_custom_fonts(paths: &PortablePaths) -> Result<Vec<CustomFontInfo>, FontError> {
    if !paths.fonts_dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut fonts = Vec::new();
    for entry in fs::read_dir(&paths.fonts_dir)?.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(file_name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if file_name.starts_with('.') {
            continue;
        }
        let Ok((format, mime_type)) = validate_font_filename(file_name) else {
            continue;
        };
        let file_size = p.metadata().map(|m| m.len()).unwrap_or(0);
        let family = clean_font_family_name(file_name);

        fonts.push(CustomFontInfo {
            family,
            file_name: file_name.to_string(),
            format: format.to_string(),
            mime_type: mime_type.to_string(),
            file_size,
        });
    }

    fonts.sort_by(|a, b| {
        a.family
            .to_ascii_lowercase()
            .cmp(&b.family.to_ascii_lowercase())
            .then_with(|| a.file_name.cmp(&b.file_name))
    });

    Ok(fonts)
}

/// Read raw bytes of a validated custom font inside `<PortableRoot>/data/fonts/`.
pub fn read_custom_font_bytes(
    paths: &PortablePaths,
    filename: &str,
) -> Result<(CustomFontInfo, Vec<u8>), FontError> {
    let (format, mime_type) = validate_font_filename(filename)?;
    if !paths.fonts_dir.is_dir() {
        return Err(FontError::NotFound(filename.to_string()));
    }

    let candidate = paths.fonts_dir.join(filename);
    if !candidate.is_file() {
        return Err(FontError::NotFound(filename.to_string()));
    }

    let canon_dir = fs::canonicalize(&paths.fonts_dir)?;
    let canon_file = fs::canonicalize(&candidate)?;
    if !canon_file.starts_with(&canon_dir) {
        return Err(FontError::InvalidFileName(filename.to_string()));
    }

    let meta = fs::metadata(&canon_file)?;
    if meta.len() > MAX_FONT_BYTES {
        return Err(FontError::TooLarge(filename.to_string()));
    }

    let bytes = fs::read(&canon_file)?;
    let info = CustomFontInfo {
        family: clean_font_family_name(filename),
        file_name: filename.to_string(),
        format: format.to_string(),
        mime_type: mime_type.to_string(),
        file_size: bytes.len() as u64,
    };

    Ok((info, bytes))
}

/// Read a validated custom font from `./data/fonts/` encoded as base64 for frontend `FontFace` loading.
pub fn read_custom_font_base64(
    paths: &PortablePaths,
    filename: &str,
) -> Result<CustomFontData, FontError> {
    let (info, bytes) = read_custom_font_bytes(paths, filename)?;
    let base64_data = base64::engine::general_purpose::STANDARD.encode(bytes);

    Ok(CustomFontData {
        family: info.family,
        file_name: info.file_name,
        format: info.format,
        mime_type: info.mime_type,
        base64_data,
    })
}

/// Extract a readable display family name from a font filename (e.g. `CrimsonPro-Regular.ttf` -> `Crimson Pro`).
pub fn clean_font_family_name(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name)
        .trim();

    if stem.is_empty() {
        return "Custom Font".to_string();
    }

    // Split on '-' or '_' and strip trailing weight/style suffixes while keeping at least one token.
    let mut parts: Vec<&str> = stem
        .split(|c| c == '-' || c == '_' || c == ' ')
        .filter(|s| !s.is_empty())
        .collect();

    while parts.len() > 1 {
        let last_lower = parts
            .last()
            .copied()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let is_axis_tag = last_lower.starts_with('[') && last_lower.ends_with(']');
        if STYLE_SUFFIXES.contains(&last_lower.as_str()) || is_axis_tag {
            parts.pop();
        } else {
            break;
        }
    }

    let joined = parts.join(" ");
    let spaced = split_camel_case(&joined);

    let all_lowercase = spaced
        .chars()
        .filter(|c| c.is_alphabetic())
        .all(|c| c.is_lowercase());

    let formatted = if all_lowercase {
        spaced
            .split_whitespace()
            .map(capitalize_word)
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        spaced.split_whitespace().collect::<Vec<_>>().join(" ")
    };

    if formatted.is_empty() {
        stem.to_string()
    } else {
        formatted
    }
}

fn validate_font_filename(filename: &str) -> Result<(&'static str, &'static str), FontError> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed != filename
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(FontError::InvalidFileName(filename.to_string()));
    }

    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return Err(FontError::InvalidFileName(filename.to_string())),
    }

    let ext = Path::new(trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());

    match ext.as_deref() {
        Some("ttf") => Ok(("truetype", "font/ttf")),
        Some("otf") => Ok(("opentype", "font/otf")),
        Some("woff2") => Ok(("woff2", "font/woff2")),
        _ => Err(FontError::UnsupportedFormat(filename.to_string())),
    }
}

fn split_camel_case(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len() + 4);

    for i in 0..chars.len() {
        let cur = chars[i];
        if i > 0 {
            let prev = chars[i - 1];
            let next = chars.get(i + 1).copied();
            let boundary_lower_to_upper = prev.is_lowercase() && cur.is_uppercase();
            let boundary_acronym_to_word = prev.is_uppercase()
                && cur.is_uppercase()
                && next.map(|n| n.is_lowercase()).unwrap_or(false);

            if (boundary_lower_to_upper || boundary_acronym_to_word) && !out.ends_with(' ') {
                out.push(' ');
            }
        }
        out.push(cur);
    }

    out
}

fn capitalize_word(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_supported_fonts_and_cleans_family_names() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        fs::write(paths.fonts_dir.join("CrimsonPro-Regular.ttf"), b"ttf-bytes").expect("ttf");
        fs::write(paths.fonts_dir.join("eb_garamond_medium.woff2"), b"woff2-bytes").expect("woff2");
        fs::write(paths.fonts_dir.join("Merriweather-Bold.otf"), b"otf-bytes").expect("otf");
        fs::write(paths.fonts_dir.join("README.txt"), b"ignored").expect("txt");
        fs::write(paths.fonts_dir.join(".hidden.ttf"), b"ignored").expect("hidden");

        let fonts = list_custom_fonts(&paths).expect("list fonts");
        assert_eq!(fonts.len(), 3);
        assert_eq!(fonts[0].family, "Crimson Pro");
        assert_eq!(fonts[0].format, "truetype");
        assert_eq!(fonts[1].family, "Eb Garamond");
        assert_eq!(fonts[1].format, "woff2");
        assert_eq!(fonts[2].family, "Merriweather");
        assert_eq!(fonts[2].format, "opentype");

        let (info, bytes) =
            read_custom_font_bytes(&paths, "CrimsonPro-Regular.ttf").expect("read bytes");
        assert_eq!(info.family, "Crimson Pro");
        assert_eq!(bytes, b"ttf-bytes");

        let b64 = read_custom_font_base64(&paths, "CrimsonPro-Regular.ttf").expect("read base64");
        assert_eq!(b64.base64_data, "dHRmLWJ5dGVz");
    }

    #[test]
    fn rejects_traversal_and_unsupported_font_filenames() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let paths = PortablePaths::from_root(tmp.path().join("OliveReader"));
        paths.ensure_directories().expect("dirs");

        assert!(read_custom_font_bytes(&paths, "../settings.json").is_err());
        assert!(read_custom_font_bytes(&paths, "..\\settings.ttf").is_err());
        assert!(read_custom_font_bytes(&paths, "sub/font.ttf").is_err());
        assert!(read_custom_font_bytes(&paths, "C:/Windows/Fonts/arial.ttf").is_err());
        assert!(read_custom_font_bytes(&paths, ".hidden.ttf").is_err());
        assert!(read_custom_font_bytes(&paths, "notes.txt").is_err());
    }
}
