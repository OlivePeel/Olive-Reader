use crate::formats::{
    DocumentMetadata, DocumentProvider, FormatError, FormatKind, PageInfo, ResourcePayload,
    TocEntry,
};
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpineItem {
    pub index: usize,
    pub idref: String,
    pub href: String,
    pub media_type: String,
    pub linear: bool,
    pub title: Option<String>,
    pub byte_size: u64,
}

#[derive(Debug, Clone)]
struct ManifestItem {
    id: String,
    href: String,
    media_type: String,
    properties: Vec<String>,
}

/// Pure-Rust streaming EPUB 2 & EPUB 3 document provider backed directly by a
/// ZIP archive without extracting files to disk.
pub struct EpubProvider {
    path: PathBuf,
    archive: Mutex<ZipArchive<File>>,
    entry_index_lower: HashMap<String, String>,
    metadata: DocumentMetadata,
    cover_href: Option<String>,
    spine: Vec<SpineItem>,
    toc: Vec<TocEntry>,
    manifest_by_href: HashMap<String, ManifestItem>,
}

impl EpubProvider {
    /// Open an EPUB 2 or EPUB 3 archive from disk and parse container, OPF
    /// metadata/manifest/spine, and NCX or EPUB 3 navigation ToC.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, FormatError> {
        let path_buf = path.as_ref().to_path_buf();
        let file = File::open(&path_buf)?;
        let mut archive = ZipArchive::new(file)
            .map_err(|e| FormatError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e)))?;

        let mut entry_index_lower = HashMap::with_capacity(archive.len());
        let mut entry_size_lower = HashMap::with_capacity(archive.len());
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                let name = entry.name().to_string();
                let lower = name.replace('\\', "/").to_ascii_lowercase();
                entry_size_lower.insert(lower.clone(), entry.size().max(1));
                entry_index_lower.insert(lower, name);
            }
        }

        let container_bytes = read_zip_entry(&mut archive, &entry_index_lower, "META-INF/container.xml")?;
        let container_xml = String::from_utf8_lossy(&container_bytes);
        let opf_path = parse_container_opf_path(&container_xml).ok_or_else(|| {
            FormatError::ResourceNotFound("META-INF/container.xml rootfile full-path".to_string())
        })?;
        let opf_path = normalize_archive_path(&opf_path).ok_or_else(|| {
            FormatError::ResourceNotFound(format!("invalid OPF path in container.xml: {opf_path}"))
        })?;

        let opf_bytes = read_zip_entry(&mut archive, &entry_index_lower, &opf_path)?;
        let opf_xml = String::from_utf8_lossy(&opf_bytes);
        let opf_dir = archive_parent_dir(&opf_path);

        let fallback_title = path_buf
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled Book")
            .to_string();

        let parsed_opf = parse_opf(&opf_xml, &opf_dir, &fallback_title);

        let mut toc = Vec::new();

        // Prefer EPUB 3 Navigation Document (`properties` contains "nav").
        if let Some(nav_item) = parsed_opf
            .manifest
            .values()
            .find(|item| item.properties.iter().any(|p| p == "nav"))
        {
            if let Ok(nav_bytes) = read_zip_entry(&mut archive, &entry_index_lower, &nav_item.href) {
                let nav_xml = String::from_utf8_lossy(&nav_bytes);
                let nav_dir = archive_parent_dir(&nav_item.href);
                toc = parse_epub3_nav_toc(&nav_xml, &nav_dir, &nav_item.href);
            }
        }

        // Fall back to EPUB 2 NCX (`toc.ncx`) if nav.xhtml was missing or empty.
        if toc.is_empty() {
            let ncx_item = parsed_opf
                .spine_toc_id
                .as_deref()
                .and_then(|id| parsed_opf.manifest.get(id))
                .or_else(|| {
                    parsed_opf
                        .manifest
                        .values()
                        .find(|item| item.media_type.eq_ignore_ascii_case("application/x-dtbncx+xml"))
                });

            if let Some(ncx) = ncx_item {
                if let Ok(ncx_bytes) = read_zip_entry(&mut archive, &entry_index_lower, &ncx.href) {
                    let ncx_xml = String::from_utf8_lossy(&ncx_bytes);
                    let ncx_dir = archive_parent_dir(&ncx.href);
                    toc = parse_ncx_toc(&ncx_xml, &ncx_dir, &ncx.href);
                }
            }
        }

        // Map ToC labels onto spine items for real chapter titles (never fabricating "Chapter N").
        let mut title_by_base_href: HashMap<String, String> = HashMap::new();
        for entry in &toc {
            let trimmed_label = entry.label.trim();
            if trimmed_label.is_empty() {
                continue;
            }
            let base = strip_fragment(&entry.href).to_ascii_lowercase();
            let decoded = percent_decode(strip_fragment(&entry.href)).to_ascii_lowercase();
            title_by_base_href
                .entry(base)
                .or_insert_with(|| trimmed_label.to_string());
            if decoded != strip_fragment(&entry.href).to_ascii_lowercase() {
                title_by_base_href
                    .entry(decoded)
                    .or_insert_with(|| trimmed_label.to_string());
            }
        }

        let mut spine = parsed_opf.spine;
        for item in &mut spine {
            let key = item.href.to_ascii_lowercase();
            let decoded_key = percent_decode(&item.href).to_ascii_lowercase();
            if let Some(label) = title_by_base_href
                .get(&key)
                .or_else(|| title_by_base_href.get(&decoded_key))
            {
                item.title = Some(label.clone());
            }
            let size = entry_size_lower
                .get(&key)
                .or_else(|| entry_size_lower.get(&decoded_key))
                .copied()
                .unwrap_or(1);
            item.byte_size = size.max(1);
        }

        // If neither nav nor NCX produced ToC entries, only add titled spine items (never "Chapter N").
        if toc.is_empty() {
            for item in &spine {
                if let Some(ref label) = item.title {
                    toc.push(TocEntry {
                        id: format!("spine-{}", item.index),
                        label: label.clone(),
                        href: item.href.clone(),
                        depth: 0,
                    });
                }
            }
        }

        let mut metadata = parsed_opf.metadata;
        metadata.page_count = Some(spine.len() as u32);

        let mut manifest_by_href = HashMap::with_capacity(parsed_opf.manifest.len());
        for (_, item) in parsed_opf.manifest {
            manifest_by_href.insert(item.href.to_ascii_lowercase(), item);
        }

        Ok(Self {
            path: path_buf,
            archive: Mutex::new(archive),
            entry_index_lower,
            metadata,
            cover_href: parsed_opf.cover_href,
            spine,
            toc,
            manifest_by_href,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn spine(&self) -> &[SpineItem] {
        &self.spine
    }

    pub fn cover_href(&self) -> Option<&str> {
        self.cover_href.as_deref()
    }

    pub fn chapter_count(&self) -> usize {
        self.spine.len()
    }

    pub fn chapter_title(&self, chapter_index: usize) -> String {
        self.spine
            .get(chapter_index)
            .and_then(|s| s.title.clone())
            .unwrap_or_default()
    }

    /// Read an already-normalized archive entry path without stripping `#`/`?`
    /// (preserves percent-decoded filenames containing literal `#` or `?`).
    fn read_entry_direct(&self, resolved_path: &str) -> Result<ResourcePayload, FormatError> {
        let normalized = normalize_archive_path(resolved_path).ok_or_else(|| {
            FormatError::ResourceNotFound(format!("invalid EPUB resource path: {resolved_path}"))
        })?;

        let mut guard = self.archive.lock().map_err(|_| {
            FormatError::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "EPUB archive lock poisoned",
            ))
        })?;

        let bytes = read_zip_entry(&mut guard, &self.entry_index_lower, &normalized)?;
        let mime_type = self
            .manifest_by_href
            .get(&normalized.to_ascii_lowercase())
            .or_else(|| {
                self.manifest_by_href
                    .get(&percent_decode(&normalized).to_ascii_lowercase())
            })
            .map(|m| m.media_type.clone())
            .unwrap_or_else(|| guess_mime_from_path(&normalized).to_string());

        Ok(ResourcePayload { mime_type, bytes })
    }

    /// Stream and decode the UTF-8 XHTML/HTML source of a chapter by spine index.
    pub fn read_chapter_html(&self, chapter_index: usize) -> Result<String, FormatError> {
        let item = self.spine.get(chapter_index).ok_or_else(|| {
            FormatError::ResourceNotFound(format!("spine chapter index {chapter_index} out of range"))
        })?;
        let payload = self.read_entry_direct(&item.href)?;
        Ok(String::from_utf8_lossy(&payload.bytes).into_owned())
    }

    /// Resolve a ToC or internal href (e.g. `OEBPS/text/ch2.xhtml#sec1`) to a
    /// `(spine_index, optional_fragment)` pair.
    pub fn resolve_href_to_chapter(&self, href: &str) -> Option<(usize, Option<String>)> {
        let (path_part, fragment) = split_fragment(href);
        let normalized = normalize_archive_path(path_part)?;
        let target_lower = normalized.to_ascii_lowercase();
        let target_decoded = percent_decode(&normalized).to_ascii_lowercase();

        for item in &self.spine {
            let spine_lower = item.href.to_ascii_lowercase();
            if spine_lower == target_lower || spine_lower == target_decoded {
                return Some((item.index, fragment.map(str::to_string)));
            }
        }
        None
    }
}

impl DocumentProvider for EpubProvider {
    fn format(&self) -> FormatKind {
        FormatKind::Epub
    }

    fn metadata(&self) -> Result<DocumentMetadata, FormatError> {
        Ok(self.metadata.clone())
    }

    fn table_of_contents(&self) -> Result<Vec<TocEntry>, FormatError> {
        Ok(self.toc.clone())
    }

    fn pages(&self) -> Result<Vec<PageInfo>, FormatError> {
        let cover_lower = self.cover_href.as_deref().map(str::to_ascii_lowercase);
        Ok(self
            .spine
            .iter()
            .map(|item| {
                let is_cover = cover_lower
                    .as_deref()
                    .map(|c| c == item.href.to_ascii_lowercase())
                    .unwrap_or(false)
                    || item.idref.to_ascii_lowercase().contains("cover");
                PageInfo {
                    index: item.index as u32,
                    resource_path: item.href.clone(),
                    width: None,
                    height: None,
                    is_spread: false,
                    is_cover,
                }
            })
            .collect())
    }

    fn read_resource(&self, entry_path: &str) -> Result<ResourcePayload, FormatError> {
        let path_only = strip_query(strip_fragment(entry_path));
        self.read_entry_direct(path_only)
    }

    fn read_cover(&self) -> Result<Option<ResourcePayload>, FormatError> {
        let Some(ref cover_href) = self.cover_href else {
            return Ok(None);
        };
        match self.read_resource(cover_href) {
            Ok(payload) => Ok(Some(payload)),
            Err(FormatError::ResourceNotFound(_)) => Ok(None),
            Err(err) => Err(err),
        }
    }
}

fn read_zip_entry(
    archive: &mut ZipArchive<File>,
    entry_index_lower: &HashMap<String, String>,
    normalized_path: &str,
) -> Result<Vec<u8>, FormatError> {
    let candidates = [
        normalized_path.to_string(),
        percent_decode(normalized_path),
    ];

    for candidate in &candidates {
        if let Ok(mut file) = archive.by_name(candidate) {
            let mut buf = Vec::with_capacity(file.size().min(16 * 1024 * 1024) as usize);
            file.read_to_end(&mut buf)?;
            return Ok(buf);
        }
        if let Some(actual_name) = entry_index_lower.get(&candidate.to_ascii_lowercase()) {
            if let Ok(mut file) = archive.by_name(actual_name) {
                let mut buf = Vec::with_capacity(file.size().min(16 * 1024 * 1024) as usize);
                file.read_to_end(&mut buf)?;
                return Ok(buf);
            }
        }
    }

    Err(FormatError::ResourceNotFound(normalized_path.to_string()))
}

struct ParsedOpf {
    metadata: DocumentMetadata,
    manifest: HashMap<String, ManifestItem>,
    spine: Vec<SpineItem>,
    spine_toc_id: Option<String>,
    cover_href: Option<String>,
}

fn parse_container_opf_path(xml: &str) -> Option<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case(b"rootfile") {
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref().eq_ignore_ascii_case(b"full-path") {
                            if let Some(val) = decode_attr_value(&attr.value) {
                                let trimmed = val.trim();
                                if !trimmed.is_empty() {
                                    return Some(trimmed.to_string());
                                }
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    None
}

fn parse_opf(xml: &str, opf_dir: &str, fallback_title: &str) -> ParsedOpf {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut title: Option<String> = None;
    let mut creators: Vec<String> = Vec::new();
    let mut language: Option<String> = None;
    let mut description: Option<String> = None;
    let mut calibre_series: Option<String> = None;
    let mut calibre_series_index: Option<f64> = None;
    let mut epub2_cover_id: Option<String> = None;

    // EPUB 3 collection metadata (`belongs-to-collection` & `group-position`).
    let mut collections: Vec<(Option<String>, String)> = Vec::new();
    let mut group_positions: HashMap<String, f64> = HashMap::new();
    let mut unrefined_group_position: Option<f64> = None;

    let mut manifest: HashMap<String, ManifestItem> = HashMap::new();
    let mut raw_spine: Vec<(String, bool)> = Vec::new();
    let mut spine_toc_id: Option<String> = None;
    let mut reading_direction: Option<String> = None;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Section {
        None,
        Metadata,
        Manifest,
        Spine,
    }

    let mut section = Section::None;
    let mut active_tag: Option<String> = None;
    let mut active_meta_property: Option<String> = None;
    let mut active_meta_id: Option<String> = None;
    let mut active_meta_refines: Option<String> = None;
    let mut text_buf = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                match local.as_str() {
                    "metadata" => section = Section::Metadata,
                    "manifest" => section = Section::Manifest,
                    "spine" => {
                        section = Section::Spine;
                        for attr in e.attributes().flatten() {
                            let k = bytes_to_lower_ascii(attr.key.local_name().as_ref());
                            if let Some(v) = decode_attr_value(&attr.value) {
                                if k == "toc" {
                                    spine_toc_id = Some(v);
                                } else if k == "page-progression-direction" {
                                    let dir = v.trim().to_ascii_lowercase();
                                    if dir == "rtl" || dir == "ltr" {
                                        reading_direction = Some(dir);
                                    }
                                }
                            }
                        }
                    }
                    _ if section == Section::Metadata => {
                        if local == "meta" {
                            let attrs = collect_attrs(&e);
                            // Also support EPUB 2 `<meta name="..." content="..."></meta>` with closing tag.
                            apply_epub2_meta(
                                &attrs,
                                &mut calibre_series,
                                &mut calibre_series_index,
                                &mut epub2_cover_id,
                            );
                            active_tag = Some("meta".to_string());
                            active_meta_property = attrs.get("property").cloned();
                            active_meta_id = attrs.get("id").cloned();
                            active_meta_refines = attrs.get("refines").cloned();
                            text_buf.clear();
                        } else if matches!(
                            local.as_str(),
                            "title" | "creator" | "language" | "description"
                        ) {
                            active_tag = Some(local);
                            text_buf.clear();
                        }
                    }
                    "item" if section == Section::Manifest => {
                        insert_manifest_item(&e, opf_dir, &mut manifest);
                    }
                    "itemref" if section == Section::Spine => {
                        push_spine_ref(&e, &mut raw_spine);
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if section == Section::Metadata && local == "meta" {
                    let attrs = collect_attrs(&e);
                    apply_epub2_meta(
                        &attrs,
                        &mut calibre_series,
                        &mut calibre_series_index,
                        &mut epub2_cover_id,
                    );
                } else if section == Section::Manifest && local == "item" {
                    insert_manifest_item(&e, opf_dir, &mut manifest);
                } else if section == Section::Spine && local == "itemref" {
                    push_spine_ref(&e, &mut raw_spine);
                }
            }
            Ok(Event::Text(t)) => {
                if active_tag.is_some() {
                    if let Some(decoded) = decode_xml_bytes(t.as_ref()) {
                        if !text_buf.is_empty() && !decoded.is_empty() {
                            text_buf.push(' ');
                        }
                        text_buf.push_str(&decoded);
                    }
                }
            }
            Ok(Event::CData(c)) => {
                if active_tag.is_some() {
                    let s = String::from_utf8_lossy(c.as_ref());
                    text_buf.push_str(&s);
                }
            }
            Ok(Event::End(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if matches!(local.as_str(), "metadata" | "manifest" | "spine") {
                    section = Section::None;
                }
                if active_tag.as_deref() == Some(local.as_str()) {
                    let value = normalize_whitespace(&text_buf);
                    if !value.is_empty() {
                        match local.as_str() {
                            "title" if title.is_none() => title = Some(value),
                            "creator" => creators.push(value),
                            "language" if language.is_none() => language = Some(value),
                            "description" if description.is_none() => description = Some(value),
                            "meta" => {
                                if let Some(prop) = active_meta_property.as_deref() {
                                    let prop_lower = prop.trim().to_ascii_lowercase();
                                    if prop_lower == "belongs-to-collection" {
                                        collections.push((active_meta_id.clone(), value));
                                    } else if prop_lower == "group-position" {
                                        if let Ok(num) = value.parse::<f64>() {
                                            if let Some(refines) = active_meta_refines.as_deref() {
                                                let key = refines.trim().trim_start_matches('#').to_string();
                                                group_positions.insert(key, num);
                                            } else {
                                                unrefined_group_position = Some(num);
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    active_tag = None;
                    active_meta_property = None;
                    active_meta_id = None;
                    active_meta_refines = None;
                    text_buf.clear();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    // Resolve series and volume number: prefer EPUB 3 belongs-to-collection, fall back to calibre:series.
    let (series, volume_number) = if let Some((coll_id, coll_name)) = collections.into_iter().next() {
        let vol = coll_id
            .as_deref()
            .and_then(|id| group_positions.get(id).copied())
            .or(unrefined_group_position)
            .or(calibre_series_index);
        (Some(coll_name), vol)
    } else {
        (calibre_series, calibre_series_index)
    };

    // Resolve cover image href.
    let cover_href = manifest
        .values()
        .find(|item| item.properties.iter().any(|p| p == "cover-image"))
        .map(|item| item.href.clone())
        .or_else(|| {
            epub2_cover_id
                .as_deref()
                .and_then(|id| manifest.get(id))
                .map(|item| item.href.clone())
        })
        .or_else(|| {
            manifest
                .values()
                .find(|item| {
                    item.media_type.starts_with("image/")
                        && (item.id.to_ascii_lowercase().contains("cover")
                            || item.href.to_ascii_lowercase().contains("cover"))
                })
                .map(|item| item.href.clone())
        });

    let mut spine = Vec::new();
    for (idref, linear) in raw_spine {
        if let Some(item) = manifest.get(&idref) {
            let idx = spine.len();
            spine.push(SpineItem {
                index: idx,
                idref,
                href: item.href.clone(),
                media_type: item.media_type.clone(),
                linear,
                title: None,
                byte_size: 1,
            });
        }
    }

    let author = if creators.is_empty() {
        None
    } else {
        Some(creators.join(", "))
    };

    let metadata = DocumentMetadata {
        title: title.unwrap_or_else(|| fallback_title.to_string()),
        author,
        series,
        volume_number,
        description,
        language,
        page_count: Some(spine.len() as u32),
        reading_direction,
    };

    ParsedOpf {
        metadata,
        manifest,
        spine,
        spine_toc_id,
        cover_href,
    }
}

fn apply_epub2_meta(
    attrs: &HashMap<String, String>,
    calibre_series: &mut Option<String>,
    calibre_series_index: &mut Option<f64>,
    epub2_cover_id: &mut Option<String>,
) {
    let Some(name) = attrs.get("name") else {
        return;
    };
    let Some(content) = attrs.get("content") else {
        return;
    };
    let content_trimmed = content.trim();
    if content_trimmed.is_empty() {
        return;
    }

    match name.trim().to_ascii_lowercase().as_str() {
        "calibre:series" => {
            if calibre_series.is_none() {
                *calibre_series = Some(content_trimmed.to_string());
            }
        }
        "calibre:series_index" => {
            if calibre_series_index.is_none() {
                if let Ok(num) = content_trimmed.parse::<f64>() {
                    *calibre_series_index = Some(num);
                }
            }
        }
        "cover" => {
            if epub2_cover_id.is_none() {
                *epub2_cover_id = Some(content_trimmed.to_string());
            }
        }
        _ => {}
    }
}

fn insert_manifest_item(
    e: &quick_xml::events::BytesStart<'_>,
    opf_dir: &str,
    manifest: &mut HashMap<String, ManifestItem>,
) {
    let attrs = collect_attrs(e);
    let Some(id) = attrs.get("id").cloned() else {
        return;
    };
    let Some(raw_href) = attrs.get("href") else {
        return;
    };
    let Some(href) = resolve_relative_archive_path(opf_dir, raw_href) else {
        return;
    };
    let media_type = attrs
        .get("media-type")
        .cloned()
        .unwrap_or_else(|| guess_mime_from_path(&href).to_string());
    let properties = attrs
        .get("properties")
        .map(|p| {
            p.split_whitespace()
                .map(|tok| tok.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    manifest.insert(
        id.clone(),
        ManifestItem {
            id,
            href,
            media_type,
            properties,
        },
    );
}

fn push_spine_ref(e: &quick_xml::events::BytesStart<'_>, raw_spine: &mut Vec<(String, bool)>) {
    let attrs = collect_attrs(e);
    let Some(idref) = attrs.get("idref").cloned() else {
        return;
    };
    let linear = attrs
        .get("linear")
        .map(|v| !v.eq_ignore_ascii_case("no"))
        .unwrap_or(true);
    raw_spine.push((idref, linear));
}

/// Parse EPUB 3 `nav.xhtml` `<nav epub:type="toc">` into a hierarchical ToC.
fn parse_epub3_nav_toc(xml: &str, nav_dir: &str, nav_href: &str) -> Vec<TocEntry> {
    let mut entries = parse_nav_pass(xml, nav_dir, nav_href, true);
    if entries.is_empty() {
        // Fallback: some EPUB 3 files omit epub:type="toc" on the primary <nav>.
        entries = parse_nav_pass(xml, nav_dir, nav_href, false);
    }
    entries
}

fn parse_nav_pass(
    xml: &str,
    nav_dir: &str,
    nav_href: &str,
    require_toc_type: bool,
) -> Vec<TocEntry> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    reader.config_mut().check_end_names = false;

    let mut entries = Vec::new();
    let mut in_toc_nav = false;
    let mut nav_depth: usize = 0;
    let mut ol_depth: usize = 0;
    let mut in_anchor = false;
    let mut anchor_href: Option<String> = None;
    let mut anchor_label = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if local == "nav" {
                    if in_toc_nav {
                        nav_depth += 1;
                    } else if !require_toc_type || has_epub_toc_type(&e) {
                        in_toc_nav = true;
                        nav_depth = 1;
                    }
                } else if in_toc_nav {
                    if local == "ol" || local == "ul" {
                        ol_depth += 1;
                    } else if local == "a" && ol_depth > 0 {
                        let attrs = collect_attrs(&e);
                        anchor_href = attrs.get("href").cloned();
                        anchor_label.clear();
                        in_anchor = true;
                    } else if local == "br" && in_anchor {
                        anchor_label.push(' ');
                    }
                }
            }
            Ok(Event::Empty(e)) if in_anchor => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if local == "br" {
                    anchor_label.push(' ');
                }
            }
            Ok(Event::Text(t)) if in_anchor => {
                if let Some(decoded) = decode_xml_bytes(t.as_ref()) {
                    anchor_label.push_str(&decoded);
                }
            }
            Ok(Event::CData(c)) if in_anchor => {
                anchor_label.push_str(&String::from_utf8_lossy(c.as_ref()));
            }
            Ok(Event::End(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if in_toc_nav {
                    if local == "a" && in_anchor {
                        let label = normalize_whitespace(&anchor_label);
                        if !label.is_empty() {
                            if let Some(raw_href) = anchor_href.take() {
                                if let Some(resolved) =
                                    resolve_relative_archive_href(nav_dir, nav_href, &raw_href)
                                {
                                    let idx = entries.len();
                                    entries.push(TocEntry {
                                        id: format!("nav-{idx}"),
                                        label,
                                        href: resolved,
                                        depth: ol_depth.saturating_sub(1) as u32,
                                    });
                                }
                            }
                        }
                        in_anchor = false;
                        anchor_href = None;
                        anchor_label.clear();
                    } else if local == "ol" || local == "ul" {
                        ol_depth = ol_depth.saturating_sub(1);
                    } else if local == "nav" {
                        nav_depth = nav_depth.saturating_sub(1);
                        if nav_depth == 0 {
                            break;
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    entries
}

fn has_epub_toc_type(e: &quick_xml::events::BytesStart<'_>) -> bool {
    for attr in e.attributes().flatten() {
        let local = bytes_to_lower_ascii(attr.key.local_name().as_ref());
        if local == "type" || local == "role" {
            if let Some(val) = decode_attr_value(&attr.value) {
                if val
                    .split_whitespace()
                    .any(|tok| tok.eq_ignore_ascii_case("toc") || tok.eq_ignore_ascii_case("doc-toc"))
                {
                    return true;
                }
            }
        }
    }
    false
}

fn parse_ncx_content_src(
    e: &quick_xml::events::BytesStart<'_>,
    ncx_dir: &str,
    ncx_href: &str,
) -> Option<String> {
    let attrs = collect_attrs(e);
    let src = attrs.get("src")?;
    resolve_relative_archive_href(ncx_dir, ncx_href, src)
}

/// Parse EPUB 2 NCX (`toc.ncx`) `<navMap>` into a hierarchical ToC preserving
/// parent-before-child ordering and nesting depth.
fn parse_ncx_toc(xml: &str, ncx_dir: &str, ncx_href: &str) -> Vec<TocEntry> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().check_end_names = false;

    struct Frame {
        id: String,
        depth: u32,
        label: String,
        href: Option<String>,
        slot: Option<usize>,
    }

    let mut entries: Vec<TocEntry> = Vec::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut in_nav_map = false;
    let mut in_nav_label = false;
    let mut in_text = false;

    let commit_top = |stack: &mut Vec<Frame>, entries: &mut Vec<TocEntry>| {
        if let Some(top) = stack.last_mut() {
            if top.slot.is_none() {
                if let Some(href) = top.href.clone() {
                    let label = normalize_whitespace(&top.label);
                    let final_label = if label.is_empty() {
                        format!("Section {}", entries.len() + 1)
                    } else {
                        label
                    };
                    let idx = entries.len();
                    entries.push(TocEntry {
                        id: top.id.clone(),
                        label: final_label,
                        href,
                        depth: top.depth,
                    });
                    top.slot = Some(idx);
                }
            } else if let Some(slot) = top.slot {
                let label = normalize_whitespace(&top.label);
                if !label.is_empty() {
                    entries[slot].label = label;
                }
            }
        }
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                match local.as_str() {
                    "navmap" => in_nav_map = true,
                    "navpoint" if in_nav_map => {
                        commit_top(&mut stack, &mut entries);
                        let attrs = collect_attrs(&e);
                        let depth = stack.len() as u32;
                        let id = attrs
                            .get("id")
                            .cloned()
                            .unwrap_or_else(|| format!("ncx-{}", entries.len() + stack.len()));
                        stack.push(Frame {
                            id,
                            depth,
                            label: String::new(),
                            href: None,
                            slot: None,
                        });
                    }
                    "navlabel" if !stack.is_empty() => in_nav_label = true,
                    "text" if in_nav_label => in_text = true,
                    "content" if !stack.is_empty() => {
                        if let Some(href) = parse_ncx_content_src(&e, ncx_dir, ncx_href) {
                            if let Some(top) = stack.last_mut() {
                                top.href = Some(href);
                            }
                            commit_top(&mut stack, &mut entries);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                if local == "content" && !stack.is_empty() {
                    if let Some(href) = parse_ncx_content_src(&e, ncx_dir, ncx_href) {
                        if let Some(top) = stack.last_mut() {
                            top.href = Some(href);
                        }
                        commit_top(&mut stack, &mut entries);
                    }
                }
            }
            Ok(Event::Text(t)) if in_text => {
                if let Some(top) = stack.last_mut() {
                    if let Some(decoded) = decode_xml_bytes(t.as_ref()) {
                        if !top.label.is_empty() && !decoded.is_empty() {
                            top.label.push(' ');
                        }
                        top.label.push_str(&decoded);
                    }
                }
            }
            Ok(Event::End(e)) => {
                let local = bytes_to_lower_ascii(e.local_name().as_ref());
                match local.as_str() {
                    "text" => in_text = false,
                    "navlabel" => in_nav_label = false,
                    "navpoint" => {
                        commit_top(&mut stack, &mut entries);
                        stack.pop();
                    }
                    "navmap" => in_nav_map = false,
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }

    entries
}

fn collect_attrs(e: &quick_xml::events::BytesStart<'_>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for attr in e.attributes().flatten() {
        let key = bytes_to_lower_ascii(attr.key.local_name().as_ref());
        if let Some(val) = decode_attr_value(&attr.value) {
            map.insert(key, val);
        }
    }
    map
}

fn bytes_to_lower_ascii(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| (*b as char).to_ascii_lowercase())
        .collect()
}

fn decode_attr_value(bytes: &[u8]) -> Option<String> {
    decode_xml_bytes(bytes)
}

fn decode_xml_bytes(bytes: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(bytes).ok()?;
    match quick_xml::escape::unescape(raw) {
        Ok(cow) => Some(decode_html_entities(&cow)),
        Err(_) => Some(decode_html_entities(raw)),
    }
}

fn decode_html_entities(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            let entity = &after[..semi];
            if entity.len() <= 16 {
                if let Some(resolved) = resolve_general_ref(entity.as_bytes()) {
                    out.push_str(&resolved);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn resolve_general_ref(bytes: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(bytes).ok()?.trim();
    if let Some(hex) = raw.strip_prefix("#x").or_else(|| raw.strip_prefix("#X")) {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = raw.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let ch = match raw {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "rsquo" => "\u{2019}",
        "lsquo" => "\u{2018}",
        "rdquo" => "\u{201D}",
        "ldquo" => "\u{201C}",
        "mdash" => "\u{2014}",
        "ndash" => "\u{2013}",
        "hellip" => "\u{2026}",
        _ => return None,
    };
    Some(ch.to_string())
}

fn normalize_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn archive_parent_dir(path: &str) -> String {
    match path.rfind('/') {
        Some(idx) => path[..idx].to_string(),
        None => String::new(),
    }
}

fn split_fragment(href: &str) -> (&str, Option<&str>) {
    match href.split_once('#') {
        Some((p, frag)) if !frag.is_empty() => (p, Some(frag)),
        Some((p, _)) => (p, None),
        None => (href, None),
    }
}

fn strip_fragment(href: &str) -> &str {
    href.split_once('#').map(|(p, _)| p).unwrap_or(href)
}

fn strip_query(href: &str) -> &str {
    href.split_once('?').map(|(p, _)| p).unwrap_or(href)
}

/// Normalize an archive-internal path and reject any path-traversal escape
/// (`..` above archive root, percent-encoded `%2e%2e`, NUL bytes, drive prefixes).
pub fn normalize_archive_path(raw: &str) -> Option<String> {
    if raw.contains('\0') {
        return None;
    }
    let decoded_check = percent_decode(raw);
    if decoded_check.contains('\0') {
        return None;
    }
    let replaced = decoded_check.trim().replace('\\', "/");
    let trimmed = replaced.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return None;
    }

    let mut stack: Vec<&str> = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            stack.pop()?;
        } else {
            stack.push(segment);
        }
    }

    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

fn resolve_relative_archive_path(base_dir: &str, rel_href: &str) -> Option<String> {
    let clean = strip_query(strip_fragment(rel_href)).trim();
    if clean.is_empty() {
        return None;
    }
    let lower = clean.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("javascript:")
        || lower.starts_with("mailto:")
    {
        return None;
    }

    let combined = if clean.starts_with('/') || base_dir.is_empty() {
        clean.trim_start_matches('/').to_string()
    } else {
        format!("{base_dir}/{clean}")
    };
    normalize_archive_path(&combined)
}

fn resolve_relative_archive_href(base_dir: &str, doc_href: &str, rel_href: &str) -> Option<String> {
    let (path_part, fragment) = split_fragment(rel_href);
    let resolved_path = if path_part.trim().is_empty() {
        normalize_archive_path(doc_href)?
    } else {
        resolve_relative_archive_path(base_dir, path_part)?
    };
    match fragment {
        Some(frag) => Some(format!("{resolved_path}#{frag}")),
        None => Some(resolved_path),
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn guess_mime_from_path(path: &str) -> &'static str {
    let ext = path
        .rsplit('.')
        .next()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "xhtml" => "application/xhtml+xml; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "xml" | "ncx" | "opf" => "application/xml; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::CompressionMethod;

    fn build_synthetic_epub3(dir: &Path) -> PathBuf {
        let epub_path = dir.join("sample-epub3.epub");
        let file = File::create(&epub_path).expect("create epub3");
        let mut zip = zip::ZipWriter::new(file);

        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        zip.start_file("mimetype", stored).expect("mimetype");
        zip.write_all(b"application/epub+zip").expect("write");

        zip.start_file("META-INF/container.xml", deflated)
            .expect("container");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .expect("write");

        zip.start_file("OEBPS/content.opf", deflated).expect("opf");
        zip.write_all(
            br##"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Quiet Observatory</dc:title>
    <dc:creator>Clara Lin</dc:creator>
    <dc:language>en</dc:language>
    <dc:description>A study of starlit libraries and quiet pages.</dc:description>
    <meta property="belongs-to-collection" id="series-id">Astronomer Chronicles</meta>
    <meta refines="#series-id" property="group-position">3</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="style" href="styles/book.css" media-type="text/css"/>
    <item id="ch1" href="text/ch01.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch02.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx" page-progression-direction="ltr">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>"##,
        )
        .expect("write");

        zip.start_file("OEBPS/nav.xhtml", deflated).expect("nav");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li>
          <a href="text/ch01.xhtml">Chapter 1: Brass Lenses</a>
          <ol>
            <li><a href="text/ch01.xhtml#sec-1">The Courtyard</a></li>
          </ol>
        </li>
        <li><a href="text/ch02.xhtml">Chapter 2: Lantern Notes</a></li>
      </ol>
    </nav>
  </body>
</html>"#,
        )
        .expect("write");

        zip.start_file("OEBPS/text/ch01.xhtml", deflated).expect("ch1");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Chapter 1: Brass Lenses</h1>
    <p id="sec-1">Warm lamplight fell across the brass astrolabe.</p>
    <img src="../images/cover.png" alt="Observatory Plate"/>
  </body>
</html>"#,
        )
        .expect("write");

        zip.start_file("OEBPS/text/ch02.xhtml", deflated).expect("ch2");
        zip.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Chapter 2: Lantern Notes</h1>
    <p>Every notebook stayed bound in linen and olive thread.</p>
  </body>
</html>"#,
        )
        .expect("write");

        zip.start_file("OEBPS/styles/book.css", deflated).expect("css");
        zip.write_all(b"body { font-family: serif; }").expect("write");

        // Minimal 1x1 PNG bytes.
        let png_bytes: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE,
        ];
        zip.start_file("OEBPS/images/cover.png", deflated).expect("cover");
        zip.write_all(png_bytes).expect("write");

        zip.finish().expect("finish");
        epub_path
    }

    fn build_synthetic_epub2(dir: &Path) -> PathBuf {
        let epub_path = dir.join("sample-epub2.epub");
        let file = File::create(&epub_path).expect("create epub2");
        let mut zip = zip::ZipWriter::new(file);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        zip.start_file("META-INF/container.xml", deflated).expect("c");
        zip.write_all(
            br#"<container version="1.0"><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#,
        )
        .expect("w");

        zip.start_file("book.opf", deflated).expect("opf");
        zip.write_all(
            br#"<package version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Cedar Notebook</dc:title>
    <dc:creator>H. Sato</dc:creator>
    <meta name="calibre:series" content="Forest Essays"/>
    <meta name="calibre:series_index" content="2.0"/>
    <meta name="cover" content="cov"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cov" href="cover.jpg" media-type="image/jpeg"/>
    <item id="p1" href="part1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="p1"/>
  </spine>
</package>"#,
        )
        .expect("w");

        zip.start_file("toc.ncx", deflated).expect("ncx");
        zip.write_all(
            br#"<ncx>
  <navMap>
    <navPoint id="np-1" playOrder="1">
      <navLabel><text>Part One</text></navLabel>
      <content src="part1.xhtml"/>
      <navPoint id="np-2" playOrder="2">
        <navLabel><text>Subsection A</text></navLabel>
        <content src="part1.xhtml#sub-a"/>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>"#,
        )
        .expect("w");

        zip.start_file("part1.xhtml", deflated).expect("p1");
        zip.write_all(b"<html><body><h1 id=\"sub-a\">Part One</h1><p>Cedar ink.</p></body></html>")
            .expect("w");

        zip.start_file("cover.jpg", deflated).expect("cov");
        zip.write_all(&[0xFF, 0xD8, 0xFF, 0xE0]).expect("w");

        zip.finish().expect("finish");
        epub_path
    }

    #[test]
    fn epub3_parses_metadata_spine_nav_and_streams_resources() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let epub_path = build_synthetic_epub3(tmp.path());

        let provider = EpubProvider::open(&epub_path).expect("open epub3");
        assert_eq!(provider.format(), FormatKind::Epub);

        let meta = provider.metadata().expect("metadata");
        assert_eq!(meta.title, "The Quiet Observatory");
        assert_eq!(meta.author.as_deref(), Some("Clara Lin"));
        assert_eq!(meta.language.as_deref(), Some("en"));
        assert_eq!(meta.series.as_deref(), Some("Astronomer Chronicles"));
        assert_eq!(meta.volume_number, Some(3.0));
        assert_eq!(meta.page_count, Some(2));
        assert_eq!(meta.reading_direction.as_deref(), Some("ltr"));

        let toc = provider.table_of_contents().expect("toc");
        assert_eq!(toc.len(), 3);
        assert_eq!(toc[0].label, "Chapter 1: Brass Lenses");
        assert_eq!(toc[0].href, "OEBPS/text/ch01.xhtml");
        assert_eq!(toc[0].depth, 0);
        assert_eq!(toc[1].label, "The Courtyard");
        assert_eq!(toc[1].href, "OEBPS/text/ch01.xhtml#sec-1");
        assert_eq!(toc[1].depth, 1);
        assert_eq!(toc[2].label, "Chapter 2: Lantern Notes");
        assert_eq!(toc[2].depth, 0);

        assert_eq!(provider.spine().len(), 2);
        assert_eq!(provider.chapter_title(0), "Chapter 1: Brass Lenses");
        assert_eq!(provider.chapter_title(1), "Chapter 2: Lantern Notes");

        let ch1 = provider.read_chapter_html(0).expect("ch1");
        assert!(ch1.contains("brass astrolabe"));

        let css = provider
            .read_resource("OEBPS/styles/book.css")
            .expect("css");
        assert_eq!(css.mime_type, "text/css");
        assert!(String::from_utf8_lossy(&css.bytes).contains("font-family"));

        let cover = provider.read_cover().expect("cover").expect("some cover");
        assert_eq!(cover.mime_type, "image/png");
        assert_eq!(&cover.bytes[..4], &[0x89, 0x50, 0x4E, 0x47]);

        // Path traversal must be rejected (raw and percent-encoded).
        assert!(provider.read_resource("../../etc/passwd").is_err());
        assert!(provider.read_resource("OEBPS/../../secret.txt").is_err());
        assert!(provider.read_resource("%2e%2e/secret.txt").is_err());
    }

    #[test]
    fn epub2_parses_calibre_series_cover_and_ncx_toc() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let epub_path = build_synthetic_epub2(tmp.path());

        let provider = EpubProvider::open(&epub_path).expect("open epub2");
        let meta = provider.metadata().expect("meta");
        assert_eq!(meta.title, "Cedar Notebook");
        assert_eq!(meta.author.as_deref(), Some("H. Sato"));
        assert_eq!(meta.series.as_deref(), Some("Forest Essays"));
        assert_eq!(meta.volume_number, Some(2.0));

        let toc = provider.table_of_contents().expect("toc");
        assert_eq!(toc.len(), 2);
        assert_eq!(toc[0].label, "Part One");
        assert_eq!(toc[0].depth, 0);
        assert_eq!(toc[1].label, "Subsection A");
        assert_eq!(toc[1].href, "part1.xhtml#sub-a");
        assert_eq!(toc[1].depth, 1);

        let cover = provider.read_cover().expect("cover").expect("some cover");
        assert_eq!(cover.mime_type, "image/jpeg");
        assert_eq!(&cover.bytes[..2], &[0xFF, 0xD8]);
    }

    #[test]
    fn nav_toc_handles_html5_void_tags_and_entities() {
        // Check that HTML5 void tags (<meta>, <link>, <br>) do not break parsing.
        let html5_nav = r#"<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><meta charset="utf-8"><link rel="stylesheet" href="s.css"></head>
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch1.xhtml">Eru&rsquo;s Theme &amp; Music</a></li>
      <li><a href="text/ch2.xhtml">Valinor&#x2019;s Trees<br>Part Two</a></li>
    </ol>
  </nav>
</body>
</html>"#;

        let toc = parse_epub3_nav_toc(html5_nav, "OEBPS", "OEBPS/nav.xhtml");
        assert_eq!(toc.len(), 2);
        assert_eq!(toc[0].label, "Eru\u{2019}s Theme & Music");
        assert_eq!(toc[0].href, "OEBPS/text/ch1.xhtml");
        assert_eq!(toc[1].label, "Valinor\u{2019}s Trees Part Two");
    }

    #[test]
    fn read_chapter_html_preserves_percent_decoded_hash_filename() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let epub_path = tmp.path().join("hash_chapter.epub");
        let file = File::create(&epub_path).expect("create epub");
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        zip.start_file("mimetype", opts).unwrap();
        zip.write_all(b"application/epub+zip").unwrap();

        zip.start_file("META-INF/container.xml", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/content.opf", opts).unwrap();
        zip.write_all(
            br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Hash Test</dc:title></metadata><manifest><item id="c1" href="Chapter%20%231.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#,
        )
        .unwrap();

        zip.start_file("OEBPS/Chapter #1.xhtml", opts).unwrap();
        zip.write_all(b"<html><body><p>Hello #1</p></body></html>").unwrap();

        zip.finish().unwrap();

        let provider = EpubProvider::open(&epub_path).expect("open epub");
        let html = provider.read_chapter_html(0).expect("read chapter 0");
        assert!(html.contains("Hello #1"));
    }
}
