use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

const BUILTIN_DICT_JSON: &str = include_str!("../../assets/offline-dict.json");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryEntry {
    pub part_of_speech: String,
    pub definition: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryLookupResult {
    pub word: String,
    pub matched_word: String,
    pub entries: Vec<DictionaryEntry>,
    pub source: String,
}

#[derive(Debug, Deserialize)]
struct BuiltinRawEntry {
    pos: String,
    def: String,
}

static BUILTIN_DICT: OnceLock<HashMap<String, Vec<DictionaryEntry>>> = OnceLock::new();

fn builtin_dictionary() -> &'static HashMap<String, Vec<DictionaryEntry>> {
    BUILTIN_DICT.get_or_init(|| {
        let parsed: HashMap<String, Vec<BuiltinRawEntry>> =
            serde_json::from_str(BUILTIN_DICT_JSON).unwrap_or_default();
        let mut map = HashMap::with_capacity(parsed.len());
        for (k, raw_entries) in parsed {
            let entries: Vec<DictionaryEntry> = raw_entries
                .into_iter()
                .filter(|e| !e.def.trim().is_empty())
                .map(|e| DictionaryEntry {
                    part_of_speech: if e.pos.trim().is_empty() {
                        "entry".to_string()
                    } else {
                        e.pos.trim().to_string()
                    },
                    definition: e.def.trim().to_string(),
                })
                .collect();
            if !entries.is_empty() {
                map.insert(k.trim().to_ascii_lowercase(), entries);
            }
        }
        map
    })
}

/// Normalize a user-selected token by trimming whitespace, stripping wrapping
/// punctuation/quotes, and lowercasing.
pub fn normalize_query_word(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '.' | ','
                    | ';'
                    | ':'
                    | '!'
                    | '?'
                    | '"'
                    | '\''
                    | '('
                    | ')'
                    | '['
                    | ']'
                    | '{'
                    | '}'
                    | '<'
                    | '>'
                    | '/'
                    | '\\'
                    | '-'
                    | '\u{2014}'
                    | '\u{2013}'
                    | '\u{2018}'
                    | '\u{2019}'
                    | '\u{201C}'
                    | '\u{201D}'
                    | '\u{2026}'
            )
    });

    // If user selected multiple words accidentally, keep the first clean token.
    let first_token = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_matches(|c: char| !c.is_alphabetic() && c != '\'' && c != '\u{2019}' && c != '-');

    first_token.to_lowercase()
}

/// Generate ordered, deduplicated candidate stems for suffix/lemmatization fallback.
/// Always begins with the exact normalized word.
pub fn generate_lookup_candidates(normalized: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |candidate: String| {
        let trimmed = candidate.trim();
        if trimmed.len() >= 2 && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    };

    if normalized.is_empty() {
        return out;
    }

    push(normalized.to_string());

    // Strip English possessive endings (`'s` / `’s` / trailing `'`).
    let base = if let Some(stem) = normalized
        .strip_suffix("'s")
        .or_else(|| normalized.strip_suffix("\u{2019}s"))
    {
        push(stem.to_string());
        stem.to_string()
    } else if let Some(stem) = normalized
        .strip_suffix('\'')
        .or_else(|| normalized.strip_suffix('\u{2019}'))
    {
        push(stem.to_string());
        stem.to_string()
    } else {
        normalized.to_string()
    };

    let w = base.as_str();

    // -ies -> -y (stories -> story, flies -> fly)
    if let Some(stem) = w.strip_suffix("ies") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }

    // -ves -> -f / -fe (wolves -> wolf, knives -> knife)
    if let Some(stem) = w.strip_suffix("ves") {
        if stem.len() >= 2 {
            push(format!("{stem}f"));
            push(format!("{stem}fe"));
        }
    }

    // -es (watches -> watch, boxes -> box, causes -> cause)
    if let Some(stem) = w.strip_suffix("es") {
        if stem.len() >= 2 {
            push(stem.to_string());
            push(format!("{stem}e"));
        }
    }

    // -s plural / 3rd-person singular (books -> book)
    if let Some(stem) = w.strip_suffix('s') {
        if !w.ends_with("ss") && !w.ends_with("us") && !w.ends_with("is") && stem.len() >= 2 {
            push(stem.to_string());
        }
    }

    // -ied -> -y (studied -> study, carried -> carry)
    if let Some(stem) = w.strip_suffix("ied") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }

    // -ed (walked -> walk, moved -> move, stopped -> stop)
    if let Some(stem) = w.strip_suffix("ed") {
        if stem.len() >= 2 {
            if ends_with_cvc_silent_e_pattern(stem) {
                push(format!("{stem}e"));
                push(stem.to_string());
            } else {
                push(stem.to_string());
                push(format!("{stem}e"));
            }
            if let Some(undoubled) = strip_doubled_final_consonant(stem) {
                push(undoubled);
            }
        }
    }

    // -ying -> -ie (lying -> lie, dying -> die)
    if let Some(stem) = w.strip_suffix("ying") {
        if !stem.is_empty() {
            push(format!("{stem}ie"));
        }
    }

    // -ing (reading -> read, writing -> write, running -> run)
    if let Some(stem) = w.strip_suffix("ing") {
        if stem.len() >= 2 {
            if ends_with_cvc_silent_e_pattern(stem) {
                push(format!("{stem}e"));
                push(stem.to_string());
            } else {
                push(stem.to_string());
                push(format!("{stem}e"));
            }
            if let Some(undoubled) = strip_doubled_final_consonant(stem) {
                push(undoubled);
            }
        }
    }

    // -ily -> -y (happily -> happy, easily -> easy)
    if let Some(stem) = w.strip_suffix("ily") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }

    // -ally -> -al / bare (tragically -> tragic, finally -> final)
    if let Some(stem) = w.strip_suffix("ally") {
        if stem.len() >= 2 {
            push(format!("{stem}al"));
            push(stem.to_string());
        }
    }

    // -ly (quietly -> quiet, gently -> gentle, simply -> simple)
    if let Some(stem) = w.strip_suffix("ly") {
        if stem.len() >= 2 {
            push(stem.to_string());
            push(format!("{stem}e"));
            if stem.ends_with('l') {
                push(format!("{stem}e"));
            }
            if let Some(base_le) = w.strip_suffix('y') {
                push(format!("{base_le}e"));
            }
        }
    }

    // -ier -> -y (happier -> happy, easier -> easy)
    if let Some(stem) = w.strip_suffix("ier") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }

    // -er (brighter -> bright, larger -> large, bigger -> big)
    if let Some(stem) = w.strip_suffix("er") {
        if stem.len() >= 2 {
            push(stem.to_string());
            push(format!("{stem}e"));
            if let Some(undoubled) = strip_doubled_final_consonant(stem) {
                push(undoubled);
            }
        }
    }

    // -iest -> -y (happiest -> happy)
    if let Some(stem) = w.strip_suffix("iest") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }

    // -est (brightest -> bright, largest -> large, biggest -> big)
    if let Some(stem) = w.strip_suffix("est") {
        if stem.len() >= 2 {
            push(stem.to_string());
            push(format!("{stem}e"));
            if let Some(undoubled) = strip_doubled_final_consonant(stem) {
                push(undoubled);
            }
        }
    }

    // -iness -> -y / -ness -> bare
    if let Some(stem) = w.strip_suffix("iness") {
        if stem.len() >= 2 {
            push(format!("{stem}y"));
        }
    }
    if let Some(stem) = w.strip_suffix("ness") {
        if stem.len() >= 2 {
            push(stem.to_string());
        }
    }

    // -ment -> bare
    if let Some(stem) = w.strip_suffix("ment") {
        if stem.len() >= 3 {
            push(stem.to_string());
            push(format!("{stem}e"));
        }
    }

    out
}

fn is_ascii_vowel(b: u8) -> bool {
    matches!(b, b'a' | b'e' | b'i' | b'o' | b'u')
}

/// Detect stems ending in Consonant-Vowel-Consonant (excluding w/x/y), where
/// an undoubled `-ing`/`-ed` inflection indicates a dropped silent `-e`
/// (e.g., `writing` -> `write` instead of `writ`, `hoping` -> `hope` instead of `hop`).
fn ends_with_cvc_silent_e_pattern(stem: &str) -> bool {
    let bytes = stem.as_bytes();
    if bytes.len() < 3 {
        return false;
    }
    let c1 = bytes[bytes.len() - 3];
    let v = bytes[bytes.len() - 2];
    let c2 = bytes[bytes.len() - 1];
    c1.is_ascii_alphabetic()
        && !is_ascii_vowel(c1)
        && is_ascii_vowel(v)
        && c2.is_ascii_alphabetic()
        && !is_ascii_vowel(c2)
        && !matches!(c2, b'w' | b'x' | b'y')
}

fn strip_doubled_final_consonant(stem: &str) -> Option<String> {
    let bytes = stem.as_bytes();
    if bytes.len() < 3 {
        return None;
    }
    let last = bytes[bytes.len() - 1];
    let prev = bytes[bytes.len() - 2];
    if last == prev && last.is_ascii_alphabetic() && !matches!(last, b'a' | b'e' | b'i' | b'o' | b'u') {
        Some(stem[..stem.len() - 1].to_string())
    } else {
        None
    }
}

/// List custom `.json` and `.tsv` dictionary filenames inside `<PortableRoot>/data/dictionaries/`.
pub fn list_custom_dictionary_files(dictionaries_dir: &Path) -> Vec<String> {
    collect_custom_dictionary_paths(dictionaries_dir)
        .into_iter()
        .filter_map(|p| p.file_name().and_then(|n| n.to_str()).map(ToOwned::to_owned))
        .collect()
}

fn collect_custom_dictionary_paths(dictionaries_dir: &Path) -> Vec<PathBuf> {
    let Ok(read_dir) = fs::read_dir(dictionaries_dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_file() || !path.starts_with(dictionaries_dir) {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase());
        if matches!(ext.as_deref(), Some("json") | Some("tsv")) {
            files.push(path);
        }
    }
    files.sort();
    files
}

/// Load all user drop-in `.json` and `.tsv` files from `<PortableRoot>/data/dictionaries/`.
pub fn load_custom_dictionaries(dictionaries_dir: &Path) -> HashMap<String, Vec<DictionaryEntry>> {
    let mut merged: HashMap<String, Vec<DictionaryEntry>> = HashMap::new();
    for path in collect_custom_dictionary_paths(dictionaries_dir) {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase());
        match ext.as_deref() {
            Some("json") => load_custom_json_file(&path, &mut merged),
            Some("tsv") => load_custom_tsv_file(&path, &mut merged),
            _ => {}
        }
    }
    merged
}

fn load_custom_json_file(path: &Path, out: &mut HashMap<String, Vec<DictionaryEntry>>) {
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        return;
    };

    for (raw_word, value) in map {
        let key = raw_word.trim().to_lowercase();
        if key.is_empty() {
            continue;
        }
        let parsed_entries = parse_custom_json_value(&value);
        if !parsed_entries.is_empty() {
            out.entry(key).or_default().extend(parsed_entries);
        }
    }
}

fn parse_custom_json_value(value: &Value) -> Vec<DictionaryEntry> {
    match value {
        Value::String(def) => {
            let trimmed = def.trim();
            if trimmed.is_empty() {
                Vec::new()
            } else {
                vec![DictionaryEntry {
                    part_of_speech: "entry".to_string(),
                    definition: trimmed.to_string(),
                }]
            }
        }
        Value::Object(obj) => parse_custom_json_entry_obj(obj).into_iter().collect(),
        Value::Array(items) => {
            let mut entries = Vec::new();
            for item in items {
                match item {
                    Value::String(def) => {
                        let trimmed = def.trim();
                        if !trimmed.is_empty() {
                            entries.push(DictionaryEntry {
                                part_of_speech: "entry".to_string(),
                                definition: trimmed.to_string(),
                            });
                        }
                    }
                    Value::Object(obj) => {
                        if let Some(entry) = parse_custom_json_entry_obj(obj) {
                            entries.push(entry);
                        }
                    }
                    _ => {}
                }
            }
            entries
        }
        _ => Vec::new(),
    }
}

fn parse_custom_json_entry_obj(obj: &serde_json::Map<String, Value>) -> Option<DictionaryEntry> {
    let definition = obj
        .get("definition")
        .or_else(|| obj.get("def"))
        .or_else(|| obj.get("meaning"))
        .and_then(Value::as_str)?
        .trim();
    if definition.is_empty() {
        return None;
    }

    let part_of_speech = obj
        .get("partOfSpeech")
        .or_else(|| obj.get("part_of_speech"))
        .or_else(|| obj.get("pos"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("entry");

    Some(DictionaryEntry {
        part_of_speech: part_of_speech.to_string(),
        definition: definition.to_string(),
    })
}

fn load_custom_tsv_file(path: &Path, out: &mut HashMap<String, Vec<DictionaryEntry>>) {
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };

    for (line_idx, raw_line) in raw.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 2 {
            continue;
        }

        let word = cols[0].trim().to_lowercase();
        if word.is_empty() {
            continue;
        }

        // Skip common TSV header row on line 0.
        if line_idx == 0
            && word == "word"
            && cols
                .get(1)
                .map(|c| {
                    let lc = c.trim().to_ascii_lowercase();
                    lc == "pos" || lc == "part_of_speech" || lc == "partofspeech" || lc == "definition"
                })
                .unwrap_or(false)
        {
            continue;
        }

        let (pos, def) = if cols.len() >= 3 {
            let p = cols[1].trim();
            let d = cols[2..].join(" ");
            (
                if p.is_empty() { "entry" } else { p }.to_string(),
                d.trim().to_string(),
            )
        } else {
            ("entry".to_string(), cols[1].trim().to_string())
        };

        if !def.is_empty() {
            out.entry(word).or_default().push(DictionaryEntry {
                part_of_speech: pos,
                definition: def,
            });
        }
    }
}

/// Offline-first dictionary lookup:
/// 1. Exact match in user drop-in dictionaries (`./data/dictionaries/`).
/// 2. Exact match in embedded built-in dictionary (`offline-dict.json`).
/// 3. Stem/lemmatization fallback in custom dictionaries.
/// 4. Stem/lemmatization fallback in built-in dictionary.
/// 5. ONLY when `online_enabled == true` AND all offline lookups missed, query
///    `https://api.dictionaryapi.dev/api/v2/entries/en/{word}` via `ureq`.
pub fn lookup_word(
    dictionaries_dir: &Path,
    raw_word: &str,
    online_enabled: bool,
) -> Result<Option<DictionaryLookupResult>, String> {
    let normalized = normalize_query_word(raw_word);
    if normalized.is_empty() {
        return Ok(None);
    }

    let candidates = generate_lookup_candidates(&normalized);
    let custom = load_custom_dictionaries(dictionaries_dir);
    let builtin = builtin_dictionary();

    // 1. Exact custom match.
    if let Some(entries) = custom.get(&normalized) {
        return Ok(Some(DictionaryLookupResult {
            word: normalized.clone(),
            matched_word: normalized,
            entries: entries.clone(),
            source: "custom".to_string(),
        }));
    }

    // 2. Exact built-in match.
    if let Some(entries) = builtin.get(&normalized) {
        return Ok(Some(DictionaryLookupResult {
            word: normalized.clone(),
            matched_word: normalized,
            entries: entries.clone(),
            source: "builtin".to_string(),
        }));
    }

    // 3. Stemmed custom match.
    for candidate in candidates.iter().skip(1) {
        if let Some(entries) = custom.get(candidate) {
            return Ok(Some(DictionaryLookupResult {
                word: normalized,
                matched_word: candidate.clone(),
                entries: entries.clone(),
                source: "custom".to_string(),
            }));
        }
    }

    // 4. Stemmed built-in match.
    for candidate in candidates.iter().skip(1) {
        if let Some(entries) = builtin.get(candidate) {
            return Ok(Some(DictionaryLookupResult {
                word: normalized,
                matched_word: candidate.clone(),
                entries: entries.clone(),
                source: "builtin".to_string(),
            }));
        }
    }

    // 5. Strict opt-in online lookup ONLY when explicitly enabled in settings.
    if !online_enabled {
        return Ok(None);
    }

    lookup_online_dictionary(&normalized)
}

fn lookup_online_dictionary(word: &str) -> Result<Option<DictionaryLookupResult>, String> {
    let encoded = percent_encode_path_segment(word);
    let url = format!("https://api.dictionaryapi.dev/api/v2/entries/en/{encoded}");

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(3))
        .timeout_read(Duration::from_secs(4))
        .build();

    let response = match agent.get(&url).call() {
        Ok(resp) => resp,
        Err(ureq::Error::Status(404, _)) => return Ok(None),
        Err(err) => return Err(format!("online dictionary request failed: {err}")),
    };

    let payload: Value = response
        .into_json()
        .map_err(|e| format!("failed to parse online dictionary JSON: {e}"))?;

    let Some(items) = payload.as_array() else {
        return Ok(None);
    };

    let mut entries = Vec::new();
    let mut matched = word.to_string();

    for item in items {
        if let Some(w) = item.get("word").and_then(Value::as_str) {
            if !w.trim().is_empty() {
                matched = w.trim().to_lowercase();
            }
        }
        let Some(meanings) = item.get("meanings").and_then(Value::as_array) else {
            continue;
        };
        for meaning in meanings {
            let pos = meaning
                .get("partOfSpeech")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("entry");
            let Some(defs) = meaning.get("definitions").and_then(Value::as_array) else {
                continue;
            };
            for def_obj in defs.iter().take(2) {
                if let Some(def_text) = def_obj.get("definition").and_then(Value::as_str) {
                    let trimmed = def_text.trim();
                    if !trimmed.is_empty() {
                        entries.push(DictionaryEntry {
                            part_of_speech: pos.to_string(),
                            definition: trimmed.to_string(),
                        });
                    }
                }
                if entries.len() >= 6 {
                    break;
                }
            }
            if entries.len() >= 6 {
                break;
            }
        }
        if entries.len() >= 6 {
            break;
        }
    }

    if entries.is_empty() {
        Ok(None)
    } else {
        Ok(Some(DictionaryLookupResult {
            word: word.to_string(),
            matched_word: matched,
            entries,
            source: "online".to_string(),
        }))
    }
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_dictionary_contains_over_1200_curated_entries() {
        let dict = builtin_dictionary();
        assert!(
            dict.len() >= 1200,
            "expected at least 1200 builtin words, got {}",
            dict.len()
        );

        let tmp = tempfile::tempdir().expect("tempdir");
        let hit = lookup_word(tmp.path(), "ephemeral", false)
            .expect("lookup")
            .expect("ephemeral should exist");
        assert_eq!(hit.source, "builtin");
        assert_eq!(hit.matched_word, "ephemeral");
        assert!(!hit.entries.is_empty());
    }

    #[test]
    fn stemming_and_lemmatization_fallback_matches_inflected_words() {
        let tmp = tempfile::tempdir().expect("tempdir");

        let cases = [
            ("books", "book"),
            ("stories", "story"),
            ("watches", "watch"),
            ("walked", "walk"),
            ("studied", "study"),
            ("stopped", "stop"),
            ("writing", "write"),
            ("running", "run"),
            ("quietly", "quiet"),
            ("brighter", "bright"),
            ("brightest", "bright"),
            ("\"Ephemeral,\"", "ephemeral"),
        ];

        for (query, expected_stem) in cases {
            let result = lookup_word(tmp.path(), query, false)
                .expect("offline lookup")
                .unwrap_or_else(|| panic!("expected stem match for '{query}' -> '{expected_stem}'"));
            assert_eq!(result.source, "builtin");
            assert_eq!(
                result.matched_word, expected_stem,
                "for query '{query}', expected '{expected_stem}', got '{}'",
                result.matched_word
            );
            assert!(!result.entries.is_empty());
        }
    }

    #[test]
    fn loads_custom_json_and_tsv_dictionaries_without_network() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dict_dir = tmp.path().join("dictionaries");
        fs::create_dir_all(&dict_dir).expect("mkdir");

        fs::write(
            dict_dir.join("lore.json"),
            r#"{
                "aetherial": "Composed of luminescent upper-sky mist in classic fiction.",
                "chronomancer": {
                    "partOfSpeech": "noun",
                    "definition": "A scholar or mage who studies temporal mechanics."
                },
                "solstice": [
                    { "pos": "noun", "def": "Custom override for seasonal turning point." }
                ]
            }"#,
        )
        .expect("write json");

        fs::write(
            dict_dir.join("glossary.tsv"),
            "# Custom reader glossary\nword\tpos\tdefinition\nstarlight\tnoun\tFaint illumination arriving from distant suns.\nverdigris\tnoun\tGreen patina formed on weathered copper or bronze.\n",
        )
        .expect("write tsv");

        // Custom JSON string entry.
        let r1 = lookup_word(&dict_dir, "aetherial", false)
            .expect("lookup")
            .expect("hit");
        assert_eq!(r1.source, "custom");
        assert_eq!(r1.matched_word, "aetherial");
        assert!(r1.entries[0].definition.contains("luminescent"));

        // Custom JSON object entry + plural stemming fallback.
        let r2 = lookup_word(&dict_dir, "chronomancers", false)
            .expect("lookup")
            .expect("hit");
        assert_eq!(r2.source, "custom");
        assert_eq!(r2.matched_word, "chronomancer");
        assert_eq!(r2.entries[0].part_of_speech, "noun");

        // Custom TSV entry.
        let r3 = lookup_word(&dict_dir, "verdigris", false)
            .expect("lookup")
            .expect("hit");
        assert_eq!(r3.source, "custom");
        assert_eq!(r3.entries[0].part_of_speech, "noun");
        assert!(r3.entries[0].definition.contains("copper"));

        // Offline miss returns None without making any network call.
        let miss = lookup_word(&dict_dir, "xyzzyplughnonexistent", false).expect("offline miss");
        assert!(miss.is_none());

        let files = list_custom_dictionary_files(&dict_dir);
        assert_eq!(files, vec!["glossary.tsv".to_string(), "lore.json".to_string()]);
    }
}
