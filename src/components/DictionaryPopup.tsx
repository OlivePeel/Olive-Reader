import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  BookOpen,
  FolderOpen,
  Globe,
  Highlighter,
  Loader2,
  X,
} from "lucide-react";

export type HighlightColor = "olive" | "ochre" | "terracotta" | "slate";

export interface DictionaryEntryDto {
  partOfSpeech: string;
  definition: string;
}

export interface DictionaryLookupResult {
  word: string;
  matchedWord: string;
  entries: DictionaryEntryDto[];
  source: "builtin" | "custom" | "online" | string;
}

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface DictionaryPopupProps {
  word: string;
  quote?: string;
  anchorRect: SelectionRect;
  onlineDictionaryEnabled?: boolean;
  onHighlight?: (color: HighlightColor) => void;
  onClose: () => void;
}

const HIGHLIGHT_SWATCHES: ReadonlyArray<{
  id: HighlightColor;
  label: string;
  hex: string;
}> = [
  { id: "olive", label: "Olive", hex: "#6c8052" },
  { id: "ochre", label: "Ochre", hex: "#b58c38" },
  { id: "terracotta", label: "Terracotta", hex: "#b55d47" },
  { id: "slate", label: "Slate", hex: "#5b748a" },
];

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function sourceBadgeMeta(source: string): {
  label: string;
  icon: "builtin" | "custom" | "online";
} {
  switch (source) {
    case "custom":
      return { label: "Custom", icon: "custom" };
    case "online":
      return { label: "Online", icon: "online" };
    default:
      return { label: "Offline", icon: "builtin" };
  }
}

export function DictionaryPopup({
  word,
  quote,
  anchorRect,
  onlineDictionaryEnabled = false,
  onHighlight,
  onClose,
}: DictionaryPopupProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DictionaryLookupResult | null>(null);
  const [selectedColor, setSelectedColor] = useState<HighlightColor>("olive");
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: Math.max(12, anchorRect.left),
    top: Math.max(12, anchorRect.bottom + 8),
  });

  // Lookup word via Rust offline-first dictionary engine.
  useEffect(() => {
    let active = true;
    const cleaned = word.trim();
    if (!cleaned) {
      setLoading(false);
      setResult(null);
      return;
    }

    setLoading(true);
    setError(null);

    (async () => {
      try {
        if (!isTauriRuntime()) {
          if (active) {
            setResult(null);
            setLoading(false);
          }
          return;
        }
        const hit = await invoke<DictionaryLookupResult | null>("lookup_word", {
          word: cleaned,
        });
        if (!active) return;
        setResult(hit);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        setResult(null);
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [word]);

  // Clamp popup cleanly inside viewport boundaries whenever size or anchor changes.
  useLayoutEffect(() => {
    const card = cardRef.current;
    const margin = 12;
    const gap = 8;
    const cardWidth = card ? card.offsetWidth : 340;
    const cardHeight = card ? card.offsetHeight : 220;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorRect.left + anchorRect.width / 2 - cardWidth / 2;
    left = Math.max(margin, Math.min(left, vw - cardWidth - margin));

    let top = anchorRect.bottom + gap;
    if (top + cardHeight > vh - margin) {
      const aboveTop = anchorRect.top - cardHeight - gap;
      if (aboveTop >= margin) {
        top = aboveTop;
      } else {
        top = Math.max(margin, vh - cardHeight - margin);
      }
    }

    setCoords({ left: Math.round(left), top: Math.round(top) });
  }, [anchorRect, loading, result, error]);

  // Dismiss on Escape or clicking outside the card.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (
        cardRef.current &&
        event.target instanceof Node &&
        !cardRef.current.contains(event.target)
      ) {
        onClose();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [onClose]);

  const badge = result ? sourceBadgeMeta(result.source) : null;
  const displayQuote = quote?.trim();
  const hasEntries = Boolean(result && result.entries.length > 0);

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`Dictionary lookup for ${word}`}
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        zIndex: 60,
        width: "min(352px, calc(100vw - 24px))",
        maxHeight: "min(360px, calc(100vh - 24px))",
        display: "flex",
        flexDirection: "column",
        backgroundColor: "var(--bg-surface)",
        color: "var(--ink-primary)",
        border: "1px solid var(--border-strong)",
        boxShadow: "0 12px 30px rgba(0, 0, 0, 0.22)",
        borderRadius: 0,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "10px 12px",
          borderBottom: "1px solid var(--border-subtle)",
          backgroundColor: "var(--bg-rail)",
          flexShrink: 0,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontFamily: "var(--font-serif)",
                fontSize: 16,
                fontWeight: 600,
                lineHeight: 1.2,
              }}
            >
              {result?.word || word}
            </span>
            {badge && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "2px 6px",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-surface)",
                  color: "var(--ink-secondary)",
                  fontSize: 10,
                  fontWeight: 600,
                  letterSpacing: "0.05em",
                  textTransform: "uppercase",
                  borderRadius: 0,
                }}
              >
                {badge.icon === "custom" ? (
                  <FolderOpen size={11} strokeWidth={1.75} aria-hidden="true" />
                ) : badge.icon === "online" ? (
                  <Globe size={11} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <BookOpen size={11} strokeWidth={1.75} aria-hidden="true" />
                )}
                {badge.label}
              </span>
            )}
          </div>
          {result &&
            result.matchedWord.toLowerCase() !== result.word.toLowerCase() && (
              <div
                style={{
                  marginTop: 2,
                  fontSize: 11,
                  color: "var(--ink-secondary)",
                }}
              >
                Root form: <strong>{result.matchedWord}</strong>
              </div>
            )}
        </div>

        <button
          type="button"
          className="btn btn-icon btn-ghost"
          style={{ width: 28, height: 28, flexShrink: 0 }}
          onClick={onClose}
          aria-label="Close dictionary popup"
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      {/* Definitions Body */}
      <div
        className="olive-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: "12px",
        }}
      >
        {loading ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              color: "var(--ink-secondary)",
              fontSize: 13,
            }}
          >
            <Loader2 size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>Looking up "{word}"...</span>
          </div>
        ) : error ? (
          <div style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
            Lookup unavailable: {error}
          </div>
        ) : hasEntries && result ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {result.entries.map((entry, idx) => (
              <div
                key={`${entry.partOfSpeech}-${idx}`}
                style={{
                  paddingBottom: idx < result.entries.length - 1 ? 8 : 0,
                  borderBottom:
                    idx < result.entries.length - 1
                      ? "1px solid var(--border-subtle)"
                      : "none",
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    letterSpacing: "0.06em",
                    textTransform: "uppercase",
                    color: "var(--accent)",
                    marginBottom: 3,
                  }}
                >
                  {entry.partOfSpeech}
                </div>
                <div
                  style={{
                    fontFamily: "var(--font-serif)",
                    fontSize: 13,
                    lineHeight: 1.5,
                    color: "var(--ink-primary)",
                  }}
                >
                  {entry.definition}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ fontSize: 12, color: "var(--ink-secondary)", lineHeight: 1.55 }}>
            <div>No definition found for "{word}" in offline dictionaries.</div>
            <div style={{ marginTop: 6 }}>
              Add custom .json or .tsv packs to <code>./data/dictionaries/</code>
              {!onlineDictionaryEnabled
                ? " or enable optional online fallback in Settings."
                : "."}
            </div>
          </div>
        )}

        {displayQuote && displayQuote.length > word.length + 4 && (
          <div
            style={{
              marginTop: 10,
              padding: "6px 8px",
              borderLeft: "3px solid var(--border-strong)",
              backgroundColor: "var(--bg-page)",
              fontFamily: "var(--font-serif)",
              fontSize: 12,
              fontStyle: "italic",
              color: "var(--ink-secondary)",
            }}
          >
            {displayQuote.length > 140
              ? `${displayQuote.slice(0, 137)}...`
              : displayQuote}
          </div>
        )}
      </div>

      {/* Quick Highlight Footer */}
      {onHighlight && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "8px 12px",
            borderTop: "1px solid var(--border-subtle)",
            backgroundColor: "var(--bg-page)",
            flexShrink: 0,
          }}
        >
          <div
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            role="radiogroup"
            aria-label="Highlight color"
          >
            {HIGHLIGHT_SWATCHES.map((swatch) => {
              const active = selectedColor === swatch.id;
              return (
                <button
                  key={swatch.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={swatch.label}
                  title={swatch.label}
                  onClick={() => setSelectedColor(swatch.id)}
                  style={{
                    width: 20,
                    height: 20,
                    padding: 0,
                    backgroundColor: swatch.hex,
                    border: active
                      ? "2px solid var(--ink-primary)"
                      : "1px solid var(--border-strong)",
                    borderRadius: 0,
                  }}
                />
              );
            })}
          </div>

          <button
            type="button"
            className="btn btn-primary"
            style={{ height: 28, padding: "0 10px", fontSize: 12 }}
            onClick={() => onHighlight(selectedColor)}
          >
            <Highlighter size={13} strokeWidth={1.75} aria-hidden="true" />
            Highlight
          </button>
        </div>
      )}
    </div>
  );
}
