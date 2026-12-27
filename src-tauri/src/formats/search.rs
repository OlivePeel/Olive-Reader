use crate::formats::epub::EpubProvider;
use crate::formats::text::TextProvider;
use crate::formats::{DocumentProvider, FormatError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BookSearchHit {
    pub chapter_index: usize,
    pub chapter_title: String,
    pub match_index: usize,
    pub snippet: String,
    pub anchor: String,
}

#[derive(Debug, Clone)]
pub struct SearchableChapter<'a> {
    pub index: usize,
    pub title: &'a str,
    pub html: &'a str,
}

const SNIPPET_BEFORE_CHARS: usize = 52;
const SNIPPET_AFTER_CHARS: usize = 78;

/// Strip HTML/XHTML markup cleanly into normalized plain text suitable for
/// accurate full-text search and character-offset anchoring.
pub fn strip_html_to_plain_text(html: &str) -> String {
    let bytes = html.as_bytes();
    let mut raw_text = String::with_capacity(html.len() / 2);
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            // Skip HTML comments <!-- ... -->
            if html[i..].starts_with("<!--") {
                if let Some(end) = html[i + 4..].find("-->") {
                    i += 4 + end + 3;
                    raw_text.push(' ');
                    continue;
                } else {
                    break;
                }
            }

            if let Some(close_rel) = html[i + 1..].find('>') {
                let tag_inner = &html[i + 1..i + 1 + close_rel];
                let tag_trimmed = tag_inner.trim();
                let tag_name = extract_tag_name(tag_trimmed);

                // Skip contents of non-visible head/script/style elements completely.
                if !tag_trimmed.starts_with('/')
                    && !tag_trimmed.ends_with('/')
                    && matches!(tag_name.as_str(), "script" | "style" | "head" | "noscript")
                {
                    let close_needle = format!("</{tag_name}");
                    let rest_after = &html[i + 1 + close_rel + 1..];
                    if let Some(end_tag_pos) = find_ascii_case_insensitive(rest_after, &close_needle)
                    {
                        let after_close = &rest_after[end_tag_pos..];
                        if let Some(gt) = after_close.find('>') {
                            i = i + 1 + close_rel + 1 + end_tag_pos + gt + 1;
                            raw_text.push(' ');
                            continue;
                        }
                    }
                    break;
                }

                if is_block_separator_tag(&tag_name) {
                    raw_text.push(' ');
                }
                i += close_rel + 2;
                continue;
            }
        }

        let ch = html[i..].chars().next().unwrap();
        raw_text.push(ch);
        i += ch.len_utf8();
    }

    let decoded = decode_html_entities(&raw_text);
    collapse_whitespace(&decoded)
}

/// Fast case-insensitive full-text search across an ordered slice of HTML
/// chapters, returning match snippets and stable `ch:{idx}:off:{charOffset}`
/// anchors.
pub fn search_chapters(
    chapters: &[SearchableChapter<'_>],
    query: &str,
    max_results: usize,
) -> Vec<BookSearchHit> {
    let trimmed_query = collapse_whitespace(query);
    if trimmed_query.is_empty() || max_results == 0 {
        return Vec::new();
    }

    let query_lower = trimmed_query.to_lowercase();
    let query_char_len = trimmed_query.chars().count();
    let mut hits = Vec::new();

    for ch in chapters {
        if hits.len() >= max_results {
            break;
        }
        let plain = strip_html_to_plain_text(ch.html);
        if plain.is_empty() {
            continue;
        }

        search_plain_chapter(
            ch.index,
            ch.title,
            &plain,
            &query_lower,
            query_char_len,
            max_results,
            &mut hits,
        );
    }

    hits
}

/// Search all spine chapters of an opened `EpubProvider`.
pub fn search_epub(
    provider: &EpubProvider,
    query: &str,
    max_results: usize,
) -> Result<Vec<BookSearchHit>, FormatError> {
    let trimmed_query = collapse_whitespace(query);
    if trimmed_query.is_empty() || max_results == 0 {
        return Ok(Vec::new());
    }

    let query_lower = trimmed_query.to_lowercase();
    let query_char_len = trimmed_query.chars().count();
    let mut hits = Vec::new();

    for idx in 0..provider.chapter_count() {
        if hits.len() >= max_results {
            break;
        }
        let Ok(html) = provider.read_chapter_html(idx) else {
            continue;
        };
        let plain = strip_html_to_plain_text(&html);
        if plain.is_empty() {
            continue;
        }
        let title = provider.chapter_title(idx);
        search_plain_chapter(
            idx,
            &title,
            &plain,
            &query_lower,
            query_char_len,
            max_results,
            &mut hits,
        );
    }

    Ok(hits)
}

/// Search all chapters of an opened `TextProvider` (`.txt` / `.md`).
pub fn search_text(
    provider: &TextProvider,
    query: &str,
    max_results: usize,
) -> Vec<BookSearchHit> {
    let searchable: Vec<SearchableChapter<'_>> = provider
        .chapters()
        .iter()
        .map(|ch| SearchableChapter {
            index: ch.index,
            title: &ch.title,
            html: &ch.html,
        })
        .collect();
    search_chapters(&searchable, query, max_results)
}

/// Generic search across any reflowable `DocumentProvider`.
pub fn search_provider(
    provider: &dyn DocumentProvider,
    query: &str,
    max_results: usize,
) -> Result<Vec<BookSearchHit>, FormatError> {
    let trimmed_query = collapse_whitespace(query);
    if trimmed_query.is_empty() || max_results == 0 {
        return Ok(Vec::new());
    }

    let query_lower = trimmed_query.to_lowercase();
    let query_char_len = trimmed_query.chars().count();
    let pages = provider.pages()?;
    let toc = provider.table_of_contents().unwrap_or_default();
    let mut hits = Vec::new();

    for page in &pages {
        if hits.len() >= max_results {
            break;
        }
        let Ok(resource) = provider.read_resource(&page.resource_path) else {
            continue;
        };
        let html = String::from_utf8_lossy(&resource.bytes);
        let plain = strip_html_to_plain_text(&html);
        if plain.is_empty() {
            continue;
        }
        let chapter_title = toc
            .iter()
            .find(|t| {
                t.href
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .eq_ignore_ascii_case(&page.resource_path)
            })
            .map(|t| t.label.clone())
            .unwrap_or_else(|| format!("Chapter {}", page.index + 1));

        search_plain_chapter(
            page.index as usize,
            &chapter_title,
            &plain,
            &query_lower,
            query_char_len,
            max_results,
            &mut hits,
        );
    }

    Ok(hits)
}

fn search_plain_chapter(
    chapter_index: usize,
    chapter_title: &str,
    plain: &str,
    query_lower: &str,
    query_char_len: usize,
    max_results: usize,
    hits: &mut Vec<BookSearchHit>,
) {
    // Build lowercase string while keeping a Unicode-safe mapping back to
    // original character indices in `plain`.
    let plain_chars: Vec<char> = plain.chars().collect();
    let mut lower_str = String::with_capacity(plain.len());
    let mut byte_to_orig_char: Vec<(usize, usize)> = Vec::with_capacity(plain_chars.len());

    for (orig_idx, &ch) in plain_chars.iter().enumerate() {
        for lower_ch in ch.to_lowercase() {
            byte_to_orig_char.push((lower_str.len(), orig_idx));
            lower_str.push(lower_ch);
        }
    }

    let mut search_byte = 0usize;
    let mut match_index = 0usize;
    let needle_len = query_lower.len();

    while search_byte <= lower_str.len() && hits.len() < max_results {
        let Some(rel_byte) = lower_str[search_byte..].find(query_lower) else {
            break;
        };
        let abs_byte = search_byte + rel_byte;
        let orig_char_idx = lookup_orig_char(&byte_to_orig_char, abs_byte);
        let snippet = build_snippet(&plain_chars, orig_char_idx, query_char_len);

        hits.push(BookSearchHit {
            chapter_index,
            chapter_title: chapter_title.to_string(),
            match_index,
            snippet,
            anchor: format!("ch:{chapter_index}:off:{orig_char_idx}"),
        });

        match_index += 1;
        search_byte = abs_byte + needle_len.max(1);
    }
}

fn lookup_orig_char(byte_to_orig_char: &[(usize, usize)], byte_pos: usize) -> usize {
    match byte_to_orig_char.binary_search_by_key(&byte_pos, |&(b, _)| b) {
        Ok(idx) => byte_to_orig_char[idx].1,
        Err(idx) => {
            if idx == 0 {
                0
            } else {
                byte_to_orig_char[idx - 1].1
            }
        }
    }
}

fn build_snippet(chars: &[char], match_start: usize, match_len: usize) -> String {
    let total = chars.len();
    let mut start = match_start.saturating_sub(SNIPPET_BEFORE_CHARS);
    let mut end = (match_start + match_len + SNIPPET_AFTER_CHARS).min(total);

    // Snap snippet start/end to clean word boundaries when possible.
    if start > 0 {
        if let Some(space_rel) = chars[start..match_start].iter().position(|c| c.is_whitespace()) {
            if start + space_rel + 1 < match_start {
                start += space_rel + 1;
            }
        }
    }
    if end < total {
        let match_end = (match_start + match_len).min(total);
        if let Some(space_rev) = chars[match_end..end]
            .iter()
            .rposition(|c| c.is_whitespace())
        {
            if match_end + space_rev > match_end {
                end = match_end + space_rev;
            }
        }
    }

    let slice: String = chars[start..end].iter().collect();
    let trimmed = slice.trim();
    match (start > 0, end < total) {
        (true, true) => format!("...{trimmed}..."),
        (true, false) => format!("...{trimmed}"),
        (false, true) => format!("{trimmed}..."),
        (false, false) => trimmed.to_string(),
    }
}

fn extract_tag_name(tag_trimmed: &str) -> String {
    let without_slash = tag_trimmed.trim_start_matches('/');
    without_slash
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '-')
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn is_block_separator_tag(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "div"
            | "section"
            | "article"
            | "aside"
            | "header"
            | "footer"
            | "blockquote"
            | "pre"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "li"
            | "ul"
            | "ol"
            | "br"
            | "hr"
            | "tr"
            | "td"
            | "th"
            | "dt"
            | "dd"
            | "figcaption"
            | "figure"
    )
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() || n.len() > h.len() {
        return None;
    }
    for i in 0..=(h.len() - n.len()) {
        if h[i..i + n.len()]
            .iter()
            .zip(n.iter())
            .all(|(&a, &b)| a.to_ascii_lowercase() == b)
        {
            return Some(i);
        }
    }
    None
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let bytes = input.as_bytes();

    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i + 1..].find(';') {
                if semi_rel <= 12 {
                    let entity = &input[i + 1..i + 1 + semi_rel];
                    if let Some(decoded) = resolve_entity(entity) {
                        out.push_str(&decoded);
                        i += semi_rel + 2;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn resolve_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X")) {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let mapped = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "\u{2014}",
        "ndash" => "\u{2013}",
        "hellip" => "\u{2026}",
        "lsquo" => "\u{2018}",
        "rsquo" => "\u{2019}",
        "ldquo" => "\u{201C}",
        "rdquo" => "\u{201D}",
        _ => return None,
    };
    Some(mapped.to_string())
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formats::FormatKind;

    #[test]
    fn strip_html_removes_scripts_styles_comments_and_preserves_word_boundaries() {
        let html = r#"
        <html>
          <head><title>Hidden Head</title><style>.x { color: red; }</style></head>
          <body>
            <!-- secret comment -->
            <script>var lantern = "ignored";</script>
            <h1>Chapter One</h1>
            <p>Warm&nbsp;lantern&mdash;light &amp; quiet pages.</p><p>Second sentence.</p>
          </body>
        </html>"#;

        let plain = strip_html_to_plain_text(html);
        assert!(!plain.contains("Hidden Head"));
        assert!(!plain.contains("color: red"));
        assert!(!plain.contains("secret comment"));
        assert!(!plain.contains("ignored"));
        assert_eq!(
            plain,
            "Chapter One Warm lantern\u{2014}light & quiet pages. Second sentence."
        );
    }

    #[test]
    fn search_chapters_is_case_insensitive_with_anchors_and_snippets() {
        let chapters = vec![
            SearchableChapter {
                index: 0,
                title: "Prologue",
                html: "<p>The olive desk held a single brass lantern near the window.</p><p>Another LANTERN stood by the door.</p>",
            },
            SearchableChapter {
                index: 1,
                title: "Chapter 1",
                html: "<p>Quiet parchment and cedar ink filled the shelf. The lantern glowed softly.</p>",
            },
        ];

        let hits = search_chapters(&chapters, "lantern", 50);
        assert_eq!(hits.len(), 3);

        assert_eq!(hits[0].chapter_index, 0);
        assert_eq!(hits[0].chapter_title, "Prologue");
        assert_eq!(hits[0].match_index, 0);
        assert!(hits[0].anchor.starts_with("ch:0:off:"));
        assert!(hits[0].snippet.to_lowercase().contains("lantern"));

        assert_eq!(hits[1].chapter_index, 0);
        assert_eq!(hits[1].match_index, 1);

        assert_eq!(hits[2].chapter_index, 1);
        assert_eq!(hits[2].chapter_title, "Chapter 1");
        assert_eq!(hits[2].match_index, 0);
        assert!(hits[2].anchor.starts_with("ch:1:off:"));
    }

    #[test]
    fn search_respects_max_results_and_works_with_text_provider() {
        let provider = TextProvider::from_str(
            "Notes",
            "# Alpha\n\nBook one talks about cedar.\n\n# Beta\n\nCedar paper and cedar bindings.\n",
            FormatKind::Md,
        );

        let all = search_text(&provider, "CEDAR", 10);
        assert_eq!(all.len(), 3);

        let capped = search_text(&provider, "cedar", 2);
        assert_eq!(capped.len(), 2);

        let empty = search_text(&provider, "   ", 10);
        assert!(empty.is_empty());
    }
}
