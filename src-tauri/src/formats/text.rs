use crate::formats::{
    DocumentMetadata, DocumentProvider, FormatError, FormatKind, PageInfo, ResourcePayload,
    TocEntry,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextChapter {
    pub index: usize,
    pub id: String,
    pub title: String,
    pub resource_path: String,
    pub html: String,
}

/// Reflowable `DocumentProvider` for plain text (`.txt`) and Markdown (`.md`) files.
pub struct TextProvider {
    path: Option<PathBuf>,
    format: FormatKind,
    metadata: DocumentMetadata,
    chapters: Vec<TextChapter>,
    toc: Vec<TocEntry>,
}

impl TextProvider {
    /// Load a `.txt` or `.md` file from disk and convert it into clean semantic
    /// HTML chapters with a heading-based Table of Contents.
    pub fn open(path: impl AsRef<Path>, format: FormatKind) -> Result<Self, FormatError> {
        let path_ref = path.as_ref();
        let raw_bytes = fs::read(path_ref)?;
        let raw_text = String::from_utf8_lossy(&raw_bytes);
        let fallback_title = path_ref
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled Document")
            .to_string();

        let mut provider = Self::from_str(fallback_title, &raw_text, format);
        provider.path = Some(path_ref.to_path_buf());
        Ok(provider)
    }

    /// Build a `TextProvider` directly from an in-memory string.
    pub fn from_str(fallback_title: impl Into<String>, content: &str, format: FormatKind) -> Self {
        let fallback = fallback_title.into();
        let normalized = normalize_newlines(strip_utf8_bom(content));

        match format {
            FormatKind::Md => build_markdown_provider(&fallback, &normalized),
            _ => build_plain_text_provider(&fallback, &normalized),
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn chapters(&self) -> &[TextChapter] {
        &self.chapters
    }

    pub fn chapter_count(&self) -> usize {
        self.chapters.len()
    }

    pub fn read_chapter_html(&self, chapter_index: usize) -> Result<String, FormatError> {
        self.chapters
            .get(chapter_index)
            .map(|c| c.html.clone())
            .ok_or_else(|| {
                FormatError::ResourceNotFound(format!("chapter index {chapter_index} out of range"))
            })
    }
}

impl DocumentProvider for TextProvider {
    fn format(&self) -> FormatKind {
        self.format
    }

    fn metadata(&self) -> Result<DocumentMetadata, FormatError> {
        Ok(self.metadata.clone())
    }

    fn table_of_contents(&self) -> Result<Vec<TocEntry>, FormatError> {
        Ok(self.toc.clone())
    }

    fn pages(&self) -> Result<Vec<PageInfo>, FormatError> {
        Ok(self
            .chapters
            .iter()
            .map(|ch| PageInfo {
                index: ch.index as u32,
                resource_path: ch.resource_path.clone(),
                width: None,
                height: None,
                is_spread: false,
                is_cover: false,
            })
            .collect())
    }

    fn read_resource(&self, entry_path: &str) -> Result<ResourcePayload, FormatError> {
        let clean = entry_path.split('#').next().unwrap_or(entry_path).trim_start_matches('/');
        if let Some(chapter) = self.chapters.iter().find(|c| c.resource_path == clean) {
            return Ok(ResourcePayload {
                mime_type: "text/html; charset=utf-8".to_string(),
                bytes: chapter.html.as_bytes().to_vec(),
            });
        }
        Err(FormatError::ResourceNotFound(entry_path.to_string()))
    }

    fn read_cover(&self) -> Result<Option<ResourcePayload>, FormatError> {
        Ok(None)
    }
}

/// Escape HTML special characters cleanly so untrusted text never injects markup.
pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn strip_utf8_bom(input: &str) -> &str {
    input.strip_prefix('\u{FEFF}').unwrap_or(input)
}

fn normalize_newlines(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

// =========================================================================
// Plain Text (.txt) Conversion
// =========================================================================

fn build_plain_text_provider(fallback_title: &str, text: &str) -> TextProvider {
    let lines: Vec<&str> = text.lines().collect();

    // Locate natural chapter headings surrounded by blank lines (or file start).
    let mut heading_indices: Vec<usize> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let prev_blank = idx == 0 || lines[idx - 1].trim().is_empty();
        let next_blank = idx + 1 >= lines.len() || lines[idx + 1].trim().is_empty();
        if prev_blank && next_blank && is_plain_text_chapter_heading(trimmed) {
            heading_indices.push(idx);
        }
    }

    let mut sections: Vec<(String, Vec<&str>)> = Vec::new();
    if heading_indices.is_empty() {
        sections.push((fallback_title.to_string(), lines));
    } else {
        if heading_indices[0] > 0 {
            let preamble = &lines[..heading_indices[0]];
            if preamble.iter().any(|l| !l.trim().is_empty()) {
                sections.push((fallback_title.to_string(), preamble.to_vec()));
            }
        }
        for (pos, &start) in heading_indices.iter().enumerate() {
            let end = heading_indices
                .get(pos + 1)
                .copied()
                .unwrap_or(lines.len());
            let heading = lines[start].trim().to_string();
            sections.push((heading, lines[start + 1..end].to_vec()));
        }
    }

    let mut chapters = Vec::with_capacity(sections.len());
    let mut toc = Vec::with_capacity(sections.len());

    for (idx, (title, body_lines)) in sections.into_iter().enumerate() {
        let resource_path = format!("chapters/chapter-{idx:03}.html");
        let chapter_id = format!("ch-{idx}");
        let mut html = String::new();
        html.push_str(&format!(
            "<section class=\"olive-text-chapter\" data-chapter=\"{idx}\">\n"
        ));
        if idx > 0 || !heading_indices.is_empty() {
            html.push_str(&format!(
                "<h1 id=\"{chapter_id}\">{}</h1>\n",
                escape_html(&title)
            ));
        }
        render_plain_text_blocks(&body_lines, &mut html);
        html.push_str("</section>\n");

        toc.push(TocEntry {
            id: format!("toc-{idx}"),
            label: title.clone(),
            href: format!("{resource_path}#{chapter_id}"),
            depth: 0,
        });

        chapters.push(TextChapter {
            index: idx,
            id: chapter_id,
            title,
            resource_path,
            html,
        });
    }

    let metadata = DocumentMetadata {
        title: fallback_title.to_string(),
        author: None,
        series: None,
        volume_number: None,
        description: None,
        language: None,
        page_count: Some(chapters.len() as u32),
        reading_direction: Some("ltr".to_string()),
    };

    TextProvider {
        path: None,
        format: FormatKind::Txt,
        metadata,
        chapters,
        toc,
    }
}

fn is_plain_text_chapter_heading(trimmed: &str) -> bool {
    if trimmed.is_empty() || trimmed.len() > 96 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "prologue" | "epilogue" | "introduction" | "preface" | "afterword" | "foreword"
    ) {
        return true;
    }

    for prefix in ["chapter ", "part ", "book ", "act ", "section "] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            let first_token = rest.split_whitespace().next().unwrap_or("");
            let cleaned = first_token.trim_end_matches(|c: char| c == ':' || c == '.' || c == '-');
            if !cleaned.is_empty()
                && (cleaned.chars().all(|c| c.is_ascii_digit()) || is_roman_numeral(cleaned))
            {
                return true;
            }
        }
    }

    false
}

fn is_roman_numeral(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 8
        && token
            .chars()
            .all(|c| matches!(c.to_ascii_lowercase(), 'i' | 'v' | 'x' | 'l' | 'c' | 'd' | 'm'))
}

fn render_plain_text_blocks(lines: &[&str], out: &mut String) {
    let mut para_buf: Vec<&str> = Vec::new();

    let flush_para = |buf: &mut Vec<&str>, out: &mut String| {
        if buf.is_empty() {
            return;
        }
        out.push_str("<p>");
        for (i, line) in buf.iter().enumerate() {
            if i > 0 {
                out.push(' ');
            }
            out.push_str(&escape_html(line.trim()));
        }
        out.push_str("</p>\n");
        buf.clear();
    };

    for &line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush_para(&mut para_buf, out);
        } else if is_horizontal_rule(trimmed) {
            flush_para(&mut para_buf, out);
            out.push_str("<hr />\n");
        } else {
            para_buf.push(line);
        }
    }
    flush_para(&mut para_buf, out);
}

// =========================================================================
// Markdown (.md) Conversion
// =========================================================================

struct Frontmatter {
    title: Option<String>,
    author: Option<String>,
    body_start_line: usize,
}

fn parse_frontmatter(lines: &[&str]) -> Frontmatter {
    if lines.first().map(|l| l.trim()) != Some("---") {
        return Frontmatter {
            title: None,
            author: None,
            body_start_line: 0,
        };
    }

    let mut title = None;
    let mut author = None;
    for (idx, line) in lines.iter().enumerate().skip(1) {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            return Frontmatter {
                title,
                author,
                body_start_line: idx + 1,
            };
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches(|c| c == '"' || c == '\'').trim();
            if !val.is_empty() {
                if key == "title" && title.is_none() {
                    title = Some(val.to_string());
                } else if key == "author" && author.is_none() {
                    author = Some(val.to_string());
                }
            }
        }
    }

    Frontmatter {
        title: None,
        author: None,
        body_start_line: 0,
    }
}

fn build_markdown_provider(fallback_title: &str, text: &str) -> TextProvider {
    let all_lines: Vec<&str> = text.lines().collect();
    let fm = parse_frontmatter(&all_lines);
    let body_lines = &all_lines[fm.body_start_line..];

    // Identify top-level H1 headings outside fenced code blocks to split multi-chapter Markdown books.
    let h1_positions = find_h1_positions(body_lines);
    let split_on_h1 = h1_positions.len() >= 2;

    let mut raw_chapters: Vec<(String, Vec<&str>)> = Vec::new();
    if split_on_h1 {
        if h1_positions[0] > 0 {
            let pre = &body_lines[..h1_positions[0]];
            if pre.iter().any(|l| !l.trim().is_empty()) {
                raw_chapters.push((
                    fm.title
                        .clone()
                        .unwrap_or_else(|| fallback_title.to_string()),
                    pre.to_vec(),
                ));
            }
        }
        for (pos, &start) in h1_positions.iter().enumerate() {
            let end = h1_positions.get(pos + 1).copied().unwrap_or(body_lines.len());
            let heading_title = parse_atx_heading(body_lines[start])
                .map(|(_, t)| strip_inline_markdown(&t))
                .unwrap_or_else(|| format!("Chapter {}", pos + 1));
            raw_chapters.push((heading_title, body_lines[start..end].to_vec()));
        }
    } else {
        let single_title = fm
            .title
            .clone()
            .or_else(|| {
                h1_positions
                    .first()
                    .and_then(|&idx| parse_atx_heading(body_lines[idx]))
                    .map(|(_, t)| strip_inline_markdown(&t))
            })
            .unwrap_or_else(|| fallback_title.to_string());
        raw_chapters.push((single_title, body_lines.to_vec()));
    }

    let mut chapters = Vec::with_capacity(raw_chapters.len());
    let mut toc = Vec::new();
    let mut first_h1_title: Option<String> = None;

    for (ch_idx, (title, ch_lines)) in raw_chapters.into_iter().enumerate() {
        let resource_path = format!("chapters/chapter-{ch_idx:03}.html");
        let chapter_id = format!("ch-{ch_idx}");
        let mut used_ids: HashSet<String> = HashSet::new();
        let mut chapter_headings: Vec<(u32, String, String)> = Vec::new();

        let body_html = render_markdown_to_html(&ch_lines, &mut used_ids, &mut chapter_headings);

        if first_h1_title.is_none() {
            first_h1_title = chapter_headings
                .iter()
                .find(|(level, _, _)| *level == 1)
                .map(|(_, _, label)| label.clone());
        }

        if chapter_headings.is_empty() {
            toc.push(TocEntry {
                id: format!("toc-{ch_idx}"),
                label: title.clone(),
                href: resource_path.clone(),
                depth: 0,
            });
        } else {
            for (h_i, (level, slug, label)) in chapter_headings.into_iter().enumerate() {
                toc.push(TocEntry {
                    id: format!("toc-{ch_idx}-{h_i}"),
                    label,
                    href: format!("{resource_path}#{slug}"),
                    depth: level.saturating_sub(1),
                });
            }
        }

        let html = format!(
            "<article class=\"olive-md-chapter\" data-chapter=\"{ch_idx}\">\n{body_html}</article>\n"
        );

        chapters.push(TextChapter {
            index: ch_idx,
            id: chapter_id,
            title,
            resource_path,
            html,
        });
    }

    let doc_title = fm
        .title
        .or(first_h1_title)
        .unwrap_or_else(|| fallback_title.to_string());

    let metadata = DocumentMetadata {
        title: doc_title,
        author: fm.author,
        series: None,
        volume_number: None,
        description: None,
        language: None,
        page_count: Some(chapters.len() as u32),
        reading_direction: Some("ltr".to_string()),
    };

    TextProvider {
        path: None,
        format: FormatKind::Md,
        metadata,
        chapters,
        toc,
    }
}

fn find_h1_positions(lines: &[&str]) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut in_fence: Option<char> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if let Some(fence_ch) = in_fence {
            if is_closing_fence(trimmed, fence_ch) {
                in_fence = None;
            }
            continue;
        }
        if let Some((fence_ch, _)) = parse_opening_fence(trimmed) {
            in_fence = Some(fence_ch);
            continue;
        }
        if let Some((1, _)) = parse_atx_heading(line) {
            positions.push(idx);
        }
    }
    positions
}

fn render_markdown_to_html(
    lines: &[&str],
    used_ids: &mut HashSet<String>,
    headings: &mut Vec<(u32, String, String)>,
) -> String {
    let mut out = String::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.is_empty() {
            i += 1;
            continue;
        }

        // Fenced code block (``` or ~~~)
        if let Some((fence_ch, lang)) = parse_opening_fence(line.trim_start()) {
            i += 1;
            let mut code_lines = Vec::new();
            while i < lines.len() {
                if is_closing_fence(lines[i].trim_start(), fence_ch) {
                    i += 1;
                    break;
                }
                code_lines.push(lines[i]);
                i += 1;
            }
            let code_body = escape_html(&code_lines.join("\n"));
            if lang.is_empty() {
                out.push_str(&format!("<pre><code>{code_body}</code></pre>\n"));
            } else {
                let safe_lang: String = lang
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                out.push_str(&format!(
                    "<pre><code class=\"language-{safe_lang}\">{code_body}</code></pre>\n"
                ));
            }
            continue;
        }

        // ATX Heading (# .. ######)
        if let Some((level, raw_text)) = parse_atx_heading(line) {
            let plain_label = strip_inline_markdown(&raw_text);
            let slug = unique_slug(&plain_label, used_ids);
            headings.push((level as u32, slug.clone(), plain_label));
            out.push_str(&format!(
                "<h{level} id=\"{slug}\">{}</h{level}>\n",
                render_inline_markdown(&raw_text)
            ));
            i += 1;
            continue;
        }

        // Setext Heading (underlined by === or ---)
        if i + 1 < lines.len() {
            let next_trim = lines[i + 1].trim();
            if is_setext_underline(next_trim, '=') || is_setext_underline(next_trim, '-') {
                let level = if next_trim.starts_with('=') { 1 } else { 2 };
                let plain_label = strip_inline_markdown(trimmed);
                let slug = unique_slug(&plain_label, used_ids);
                headings.push((level, slug.clone(), plain_label));
                out.push_str(&format!(
                    "<h{level} id=\"{slug}\">{}</h{level}>\n",
                    render_inline_markdown(trimmed)
                ));
                i += 2;
                continue;
            }
        }

        // Horizontal rule
        if is_horizontal_rule(trimmed) {
            out.push_str("<hr />\n");
            i += 1;
            continue;
        }

        // Blockquote (> ...)
        if trimmed.starts_with('>') {
            let mut quote_lines = Vec::new();
            while i < lines.len() {
                let qtrim = lines[i].trim_start();
                if let Some(rest) = qtrim.strip_prefix('>') {
                    quote_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
                    i += 1;
                } else {
                    break;
                }
            }
            let inner = render_markdown_to_html(&quote_lines, used_ids, headings);
            out.push_str(&format!("<blockquote>\n{inner}</blockquote>\n"));
            continue;
        }

        // Unordered list (- / * / +)
        if parse_unordered_list_item(line).is_some() {
            out.push_str("<ul>\n");
            while i < lines.len() {
                if let Some(item_text) = parse_unordered_list_item(lines[i]) {
                    out.push_str(&format!("<li>{}</li>\n", render_inline_markdown(item_text)));
                    i += 1;
                } else {
                    break;
                }
            }
            out.push_str("</ul>\n");
            continue;
        }

        // Ordered list (1. / 2. ...)
        if parse_ordered_list_item(line).is_some() {
            out.push_str("<ol>\n");
            while i < lines.len() {
                if let Some(item_text) = parse_ordered_list_item(lines[i]) {
                    out.push_str(&format!("<li>{}</li>\n", render_inline_markdown(item_text)));
                    i += 1;
                } else {
                    break;
                }
            }
            out.push_str("</ol>\n");
            continue;
        }

        // Paragraph (accumulates until blank line or next block construct)
        let mut para_lines = Vec::new();
        while i < lines.len() {
            let cur = lines[i];
            let ctrim = cur.trim();
            if ctrim.is_empty()
                || parse_opening_fence(cur.trim_start()).is_some()
                || parse_atx_heading(cur).is_some()
                || is_horizontal_rule(ctrim)
                || ctrim.starts_with('>')
                || parse_unordered_list_item(cur).is_some()
                || parse_ordered_list_item(cur).is_some()
            {
                break;
            }
            para_lines.push(ctrim);
            i += 1;
        }
        let joined = para_lines.join(" ");
        out.push_str(&format!("<p>{}</p>\n", render_inline_markdown(&joined)));
    }

    out
}

fn parse_opening_fence(trimmed_start: &str) -> Option<(char, String)> {
    let ch = trimmed_start.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let count = trimmed_start.chars().take_while(|&c| c == ch).count();
    if count < 3 {
        return None;
    }
    let info = trimmed_start[count..].trim();
    if ch == '`' && info.contains('`') {
        return None;
    }
    let lang = info.split_whitespace().next().unwrap_or("").to_string();
    Some((ch, lang))
}

fn is_closing_fence(trimmed_start: &str, fence_ch: char) -> bool {
    let count = trimmed_start.chars().take_while(|&c| c == fence_ch).count();
    count >= 3 && trimmed_start[count..].trim().is_empty()
}

fn parse_atx_heading(line: &str) -> Option<(usize, String)> {
    let trimmed = line.trim_start();
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let cleaned = rest.trim().trim_end_matches('#').trim();
    if cleaned.is_empty() {
        return None;
    }
    Some((hashes, cleaned.to_string()))
}

fn is_setext_underline(trimmed: &str, ch: char) -> bool {
    trimmed.len() >= 3 && trimmed.chars().all(|c| c == ch)
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    let non_space: Vec<char> = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if non_space.len() < 3 {
        return false;
    }
    let first = non_space[0];
    (first == '-' || first == '*' || first == '_') && non_space.iter().all(|&c| c == first)
}

fn parse_unordered_list_item(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    let mut chars = trimmed.chars();
    let marker = chars.next()?;
    if !matches!(marker, '-' | '*' | '+') {
        return None;
    }
    let rest = chars.as_str();
    if rest.starts_with(' ') || rest.starts_with('\t') {
        Some(rest.trim())
    } else {
        None
    }
}

fn parse_ordered_list_item(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    let digits = trimmed.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 6 {
        return None;
    }
    let after_digits = &trimmed[digits..];
    let rest = after_digits
        .strip_prefix(". ")
        .or_else(|| after_digits.strip_prefix(") "))?;
    Some(rest.trim())
}

/// Convert inline Markdown (`code`, **bold**, *italic*, ~~strike~~, [links](url))
/// into safely escaped HTML. Raw HTML tags in input are always escaped.
pub fn render_inline_markdown(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0;

    while i < bytes.len() {
        let rest = &input[i..];

        // Backslash escape of Markdown punctuation
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next_ch = input[i + 1..].chars().next().unwrap();
            if next_ch.is_ascii_punctuation() {
                push_escaped_char(&mut out, next_ch);
                i += 1 + next_ch.len_utf8();
                continue;
            }
        }

        // Inline code: `code`
        if bytes[i] == b'`' {
            let tick_count = rest.bytes().take_while(|&b| b == b'`').count();
            let delim = &rest[..tick_count];
            if let Some(rel_end) = rest[tick_count..].find(delim) {
                let code_content = &rest[tick_count..tick_count + rel_end];
                out.push_str("<code>");
                out.push_str(&escape_html(code_content.trim()));
                out.push_str("</code>");
                i += tick_count + rel_end + tick_count;
                continue;
            }
        }

        // Image: ![alt](src) — keep offline-safe (no external HTTP/JS URLs)
        if rest.starts_with("![") {
            if let Some((alt, src, consumed)) = parse_markdown_link(&rest[1..]) {
                let trimmed_src = src.trim();
                let lower = trimmed_src.to_ascii_lowercase();
                if lower.starts_with("http://")
                    || lower.starts_with("https://")
                    || lower.starts_with("javascript:")
                    || lower.starts_with("vbscript:")
                    || lower.starts_with("data:")
                    || trimmed_src.is_empty()
                {
                    if !alt.trim().is_empty() {
                        out.push_str(&format!(
                            "<span class=\"olive-external-image\">[{}]</span>",
                            escape_html(alt.trim())
                        ));
                    }
                } else {
                    out.push_str(&format!(
                        "<img src=\"{}\" alt=\"{}\" data-olive-illustration=\"true\" />",
                        escape_html(trimmed_src),
                        escape_html(alt.trim())
                    ));
                }
                i += 1 + consumed;
                continue;
            }
        }

        // Link: [label](href)
        if bytes[i] == b'[' {
            if let Some((label, href, consumed)) = parse_markdown_link(rest) {
                let safe_label = render_inline_markdown(label);
                let trimmed_href = href.trim();
                let lower = trimmed_href.to_ascii_lowercase();
                if lower.starts_with("javascript:")
                    || lower.starts_with("vbscript:")
                    || lower.starts_with("data:")
                {
                    out.push_str(&safe_label);
                } else if lower.starts_with("http://") || lower.starts_with("https://") {
                    out.push_str(&format!(
                        "<a class=\"olive-external-link\" data-external-url=\"{}\">{}</a>",
                        escape_html(trimmed_href),
                        safe_label
                    ));
                } else {
                    out.push_str(&format!(
                        "<a href=\"{}\">{}</a>",
                        escape_html(trimmed_href),
                        safe_label
                    ));
                }
                i += consumed;
                continue;
            }
        }

        // Bold + Italic: ***text***
        if rest.starts_with("***") {
            if let Some(end) = find_closing_delim(&rest[3..], "***") {
                let inner = &rest[3..3 + end];
                out.push_str("<strong><em>");
                out.push_str(&render_inline_markdown(inner));
                out.push_str("</em></strong>");
                i += 3 + end + 3;
                continue;
            }
        }

        // Bold: **text** or __text__
        if rest.starts_with("**") || rest.starts_with("__") {
            let delim = &rest[..2];
            if let Some(end) = find_closing_delim(&rest[2..], delim) {
                let inner = &rest[2..2 + end];
                out.push_str("<strong>");
                out.push_str(&render_inline_markdown(inner));
                out.push_str("</strong>");
                i += 2 + end + 2;
                continue;
            }
        }

        // Strikethrough: ~~text~~
        if rest.starts_with("~~") {
            if let Some(end) = find_closing_delim(&rest[2..], "~~") {
                let inner = &rest[2..2 + end];
                out.push_str("<del>");
                out.push_str(&render_inline_markdown(inner));
                out.push_str("</del>");
                i += 2 + end + 2;
                continue;
            }
        }

        // Italic: *text* or _text_ (avoid splitting snake_case words)
        if bytes[i] == b'*'
            || (bytes[i] == b'_'
                && (i == 0
                    || !input[..i]
                        .chars()
                        .last()
                        .map(|c| c.is_alphanumeric())
                        .unwrap_or(false)))
        {
            let delim = &rest[..1];
            if !rest[1..].starts_with(char::is_whitespace) {
                if let Some(end) = find_closing_delim(&rest[1..], delim) {
                    let inner = &rest[1..1 + end];
                    if !inner.ends_with(char::is_whitespace) {
                        out.push_str("<em>");
                        out.push_str(&render_inline_markdown(inner));
                        out.push_str("</em>");
                        i += 1 + end + 1;
                        continue;
                    }
                }
            }
        }

        let ch = rest.chars().next().unwrap();
        push_escaped_char(&mut out, ch);
        i += ch.len_utf8();
    }

    out
}

fn find_closing_delim(haystack: &str, delim: &str) -> Option<usize> {
    let mut search_from = 0;
    while let Some(pos) = haystack[search_from..].find(delim) {
        let abs = search_from + pos;
        if abs > 0 {
            return Some(abs);
        }
        search_from = abs + delim.len();
    }
    None
}

fn parse_markdown_link(rest: &str) -> Option<(&str, &str, usize)> {
    let close_bracket = rest.find("](")?;
    let label = &rest[1..close_bracket];
    let after_open_paren = &rest[close_bracket + 2..];
    let close_paren = after_open_paren.find(')')?;
    let href = &after_open_paren[..close_paren];
    let consumed = close_bracket + 2 + close_paren + 1;
    Some((label, href, consumed))
}

fn push_escaped_char(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        '\'' => out.push_str("&#39;"),
        c => out.push(c),
    }
}

fn strip_inline_markdown(input: &str) -> String {
    let html = render_inline_markdown(input);
    let mut plain = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => plain.push(c),
            _ => {}
        }
    }
    plain
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn unique_slug(label: &str, used: &mut HashSet<String>) -> String {
    let mut base = String::new();
    let mut prev_dash = false;
    for ch in label.trim().chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                base.push(lower);
            }
            prev_dash = false;
        } else if !prev_dash && !base.is_empty() {
            base.push('-');
            prev_dash = true;
        }
    }
    while base.ends_with('-') {
        base.pop();
    }
    if base.is_empty() {
        base = "section".to_string();
    }

    let mut candidate = base.clone();
    let mut suffix = 2usize;
    while !used.insert(candidate.clone()) {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    candidate
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_converts_chapters_paragraphs_rules_and_escapes_html() {
        let sample = "Chapter 1: Morning Desk\n\nFirst paragraph with <script>alert(1)</script> & tea.\nStill same paragraph.\n\n***\n\nChapter 2: Dusk\n\nSecond chapter text.\n";
        let provider = TextProvider::from_str("Field Notes", sample, FormatKind::Txt);

        assert_eq!(provider.format(), FormatKind::Txt);
        assert_eq!(provider.chapter_count(), 2);

        let toc = provider.table_of_contents().expect("toc");
        assert_eq!(toc.len(), 2);
        assert_eq!(toc[0].label, "Chapter 1: Morning Desk");
        assert_eq!(toc[1].label, "Chapter 2: Dusk");

        let ch0 = provider.read_chapter_html(0).expect("ch0");
        assert!(ch0.contains("&lt;script&gt;alert(1)&lt;/script&gt; &amp; tea."));
        assert!(ch0.contains("<hr />"));
        assert!(!ch0.contains("<script>"));

        let res = provider
            .read_resource(&provider.chapters()[1].resource_path)
            .expect("resource");
        assert!(String::from_utf8_lossy(&res.bytes).contains("Second chapter text."));
    }

    #[test]
    fn markdown_parses_frontmatter_headings_toc_formatting_code_and_safe_links() {
        let md = r#"---
title: Quiet Ink Manual
author: E. Mercer
---

# Part One

Welcome to **OliveReader** with *warm paper* and `inline_code()`.

> A quiet quote with **bold** emphasis.

- First item
- Second item

1. Step one
2. Step two

---

```rust
fn main() {
    let html = "<script>bad()</script>";
}
```

## Notes & Links

Read [Chapter Two](#part-two), avoid [bad](javascript:alert(1)), and note [web](https://example.com).

# Part Two

Closing thoughts with snake_case_ident intact.
"#;

        let provider = TextProvider::from_str("fallback", md, FormatKind::Md);
        let meta = provider.metadata().expect("meta");
        assert_eq!(meta.title, "Quiet Ink Manual");
        assert_eq!(meta.author.as_deref(), Some("E. Mercer"));
        assert_eq!(provider.chapter_count(), 2);

        let toc = provider.table_of_contents().expect("toc");
        assert_eq!(toc.len(), 3);
        assert_eq!(toc[0].label, "Part One");
        assert_eq!(toc[0].depth, 0);
        assert_eq!(toc[1].label, "Notes & Links");
        assert_eq!(toc[1].depth, 1);
        assert_eq!(toc[2].label, "Part Two");
        assert_eq!(toc[2].depth, 0);

        let ch0 = provider.read_chapter_html(0).expect("ch0");
        assert!(ch0.contains("<strong>OliveReader</strong>"));
        assert!(ch0.contains("<em>warm paper</em>"));
        assert!(ch0.contains("<code>inline_code()</code>"));
        assert!(ch0.contains("<blockquote>"));
        assert!(ch0.contains("<ul>"));
        assert!(ch0.contains("<ol>"));
        assert!(ch0.contains("<hr />"));
        assert!(ch0.contains("<pre><code class=\"language-rust\">"));
        assert!(ch0.contains("&lt;script&gt;bad()&lt;/script&gt;"));
        assert!(ch0.contains("href=\"#part-two\""));
        assert!(!ch0.contains("javascript:alert"));
        assert!(ch0.contains("data-external-url=\"https://example.com\""));

        let ch1 = provider.read_chapter_html(1).expect("ch1");
        assert!(ch1.contains("snake_case_ident"));
    }
}
