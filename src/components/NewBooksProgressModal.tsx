import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Layers,
  X,
} from "lucide-react";
import { batchUpdateReadingProgress, getBookCoverUrl } from "../lib/ipc";
import type { BatchReadingProgressEntry, BookListItem } from "../types/olive";

export interface NewBooksProgressModalProps {
  books: BookListItem[];
  coverVersion?: number;
  onClose: () => void;
  onSaved: () => void;
}

type DraftStatus = "unread" | "reading" | "completed";

interface BookProgressDraft {
  status: DraftStatus;
  percent: number;
}

interface SeriesGroup {
  key: string;
  name: string;
  categoryName: string;
  books: BookListItem[];
}

function compareSeriesBooks(a: BookListItem, b: BookListItem): number {
  const aHasVol = a.volumeNumber !== null && Number.isFinite(a.volumeNumber);
  const bHasVol = b.volumeNumber !== null && Number.isFinite(b.volumeNumber);
  if (aHasVol && bHasVol && a.volumeNumber !== b.volumeNumber) {
    return (a.volumeNumber as number) - (b.volumeNumber as number);
  }
  if (aHasVol && !bHasVol) return -1;
  if (!aHasVol && bHasVol) return 1;
  return a.title.localeCompare(b.title, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function formatVolumeBadge(volumeNumber: number | null, index: number): string {
  if (volumeNumber !== null && Number.isFinite(volumeNumber)) {
    const label = Number.isInteger(volumeNumber)
      ? String(volumeNumber)
      : volumeNumber.toFixed(1).replace(/\.0$/, "");
    return `Vol. ${label}`;
  }
  return `#${index + 1}`;
}

function clampReadingPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(99, Math.max(1, Math.round(value)));
}

function normalizeInitialDraft(book: BookListItem): BookProgressDraft {
  if (book.readingStatus === "completed") {
    return { status: "completed", percent: 100 };
  }
  if (book.readingStatus === "reading" || (book.progressPercent > 0 && book.progressPercent < 100)) {
    return { status: "reading", percent: clampReadingPercent(book.progressPercent || 50) };
  }
  return { status: "unread", percent: 50 };
}

export function NewBooksProgressModal({
  books,
  coverVersion,
  onClose,
  onSaved,
}: NewBooksProgressModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const [drafts, setDrafts] = useState<Record<number, BookProgressDraft>>({});
  const [percentDrafts, setPercentDrafts] = useState<Record<number, string>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [failedThumbIds, setFailedThumbIds] = useState<Record<number, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const { seriesGroups, standaloneBooks } = useMemo(() => {
    const groupMap = new Map<string, SeriesGroup>();
    const standalone: BookListItem[] = [];

    for (const book of books) {
      const sName = book.seriesName?.trim();
      if (sName) {
        const key = `${book.categorySlug}::${sName.toLowerCase()}`;
        const existing = groupMap.get(key);
        if (existing) {
          existing.books.push(book);
        } else {
          groupMap.set(key, {
            key,
            name: sName,
            categoryName: book.categoryName,
            books: [book],
          });
        }
      } else {
        standalone.push(book);
      }
    }

    const sortedGroups = Array.from(groupMap.values())
      .map((group) => ({
        ...group,
        books: [...group.books].sort(compareSeriesBooks),
      }))
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: "base",
        })
      );

    standalone.sort((a, b) =>
      a.title.localeCompare(b.title, undefined, {
        numeric: true,
        sensitivity: "base",
      })
    );

    return { seriesGroups: sortedGroups, standaloneBooks: standalone };
  }, [books]);

  // Initialize drafts and expansion state whenever a new batch of books arrives.
  useEffect(() => {
    if (books.length === 0) {
      return;
    }
    const nextDrafts: Record<number, BookProgressDraft> = {};
    for (const book of books) {
      nextDrafts[book.id] = normalizeInitialDraft(book);
    }
    setDrafts(nextDrafts);
    setFailedThumbIds({});
    setErrorMsg(null);
    setSaving(false);

    const nextExpanded: Record<string, boolean> = {};
    seriesGroups.forEach((group, idx) => {
      nextExpanded[group.key] = seriesGroups.length <= 3 || idx === 0;
    });
    nextExpanded.__standalone__ = true;
    setExpandedGroups(nextExpanded);
    setPercentDrafts({});
  }, [books, seriesGroups]);

  // Manage native <dialog> modal lifecycle cleanly.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (books.length > 0) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [books.length]);

  const setBookStatus = (bookId: number, status: DraftStatus) => {
    setDrafts((prev) => {
      const current = prev[bookId] ?? { status: "unread", percent: 50 };
      const percent =
        status === "completed"
          ? 100
          : status === "reading"
            ? clampReadingPercent(current.percent > 0 && current.percent < 100 ? current.percent : 50)
            : 50;
      return {
        ...prev,
        [bookId]: { status, percent },
      };
    });
  };

  const setBookPercent = (bookId: number, rawPercent: number) => {
    const clamped = clampReadingPercent(rawPercent);
    setDrafts((prev) => ({
      ...prev,
      [bookId]: { status: "reading", percent: clamped },
    }));
  };

  const markGroupAll = (groupBooks: BookListItem[], status: DraftStatus) => {
    setDrafts((prev) => {
      const next = { ...prev };
      for (const b of groupBooks) {
        next[b.id] = {
          status,
          percent: status === "completed" ? 100 : 50,
        };
      }
      return next;
    });
  };

  const markSeriesThrough = (groupBooks: BookListItem[], throughIndex: number) => {
    setDrafts((prev) => {
      const next = { ...prev };
      groupBooks.forEach((b, idx) => {
        if (throughIndex >= 0 && idx <= throughIndex) {
          next[b.id] = { status: "completed", percent: 100 };
        } else if (next[b.id]?.status === "completed") {
          next[b.id] = { status: "unread", percent: 50 };
        }
      });
      return next;
    });
  };

  const getSeriesThroughValue = (groupBooks: BookListItem[]): string => {
    let lastCompleted = -1;
    for (let i = 0; i < groupBooks.length; i += 1) {
      const d = drafts[groupBooks[i].id];
      if (d?.status === "completed") {
        if (i === lastCompleted + 1) {
          lastCompleted = i;
        } else {
          return "__custom__";
        }
      }
    }
    return lastCompleted >= 0 ? String(lastCompleted) : "";
  };

  const summaryCounts = useMemo(() => {
    let completed = 0;
    let reading = 0;
    for (const book of books) {
      const d = drafts[book.id];
      if (d?.status === "completed") completed += 1;
      else if (d?.status === "reading") reading += 1;
    }
    return { completed, reading };
  }, [books, drafts]);

  const handleSave = async () => {
    const entries: BatchReadingProgressEntry[] = [];
    for (const book of books) {
      const draft = drafts[book.id];
      if (!draft || draft.status === "unread") continue;
      entries.push({
        bookId: book.id,
        readingStatus: draft.status,
        progressPercent:
          draft.status === "completed" ? 100 : clampReadingPercent(draft.percent),
      });
    }

    if (entries.length === 0) {
      onClose();
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      await batchUpdateReadingProgress(entries);
      onSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const renderBookRow = (book: BookListItem, index: number, showVolumeBadge: boolean) => {
    const draft = drafts[book.id] ?? { status: "unread", percent: 50 };
    const showThumb = book.hasCover && !failedThumbIds[book.id];

    return (
      <div key={book.id} className="progress-modal-row">
        <div className="progress-modal-row-main">
          <div className="progress-modal-thumb">
            {showThumb ? (
              <img
                src={getBookCoverUrl(book.id, coverVersion)}
                alt=""
                onError={() =>
                  setFailedThumbIds((prev) => ({ ...prev, [book.id]: true }))
                }
              />
            ) : (
              <span
                style={{
                  fontSize: 9,
                  fontWeight: 600,
                  textTransform: "uppercase",
                  color: "var(--ink-secondary)",
                }}
              >
                {book.format}
              </span>
            )}
          </div>

          <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {showVolumeBadge && (
                <span
                  style={{
                    padding: "1px 6px",
                    border: "1px solid var(--border-subtle)",
                    backgroundColor: "var(--bg-rail)",
                    fontSize: 10,
                    fontWeight: 600,
                    fontVariantNumeric: "tabular-nums",
                    color: "var(--ink-primary)",
                    borderRadius: 0,
                  }}
                >
                  {formatVolumeBadge(book.volumeNumber, index)}
                </span>
              )}
              <span
                style={{
                  fontFamily: "var(--font-serif)",
                  fontSize: 14,
                  fontWeight: 600,
                  lineHeight: 1.25,
                  color: "var(--ink-primary)",
                }}
              >
                {book.title}
              </span>
            </div>
            <span className="desk-meta">
              {book.categoryName} / {book.format.toUpperCase()}
              {book.author ? ` / ${book.author}` : ""}
            </span>
          </div>

          <div className="segmented" role="group" aria-label={`Reading status for ${book.title}`}>
            <button
              type="button"
              className={`btn ${draft.status === "unread" ? "btn-active" : "btn-ghost"}`}
              style={{ height: 28, padding: "0 9px", fontSize: 11 }}
              disabled={saving}
              onClick={() => setBookStatus(book.id, "unread")}
            >
              Unread
            </button>
            <button
              type="button"
              className={`btn ${draft.status === "reading" ? "btn-active" : "btn-ghost"}`}
              style={{ height: 28, padding: "0 9px", fontSize: 11 }}
              disabled={saving}
              onClick={() => setBookStatus(book.id, "reading")}
            >
              Reading
            </button>
            <button
              type="button"
              className={`btn ${draft.status === "completed" ? "btn-active" : "btn-ghost"}`}
              style={{ height: 28, padding: "0 9px", fontSize: 11 }}
              disabled={saving}
              onClick={() => setBookStatus(book.id, "completed")}
            >
              <Check size={11} strokeWidth={2} aria-hidden="true" />
              Read
            </button>
          </div>
        </div>

        {draft.status === "reading" && (
          <div className="progress-modal-slider-row">
            <span className="desk-meta" style={{ whiteSpace: "nowrap" }}>
              How far in?
            </span>
            <input
              type="range"
              min={1}
              max={99}
              step={1}
              aria-label={`Reading progress percentage for ${book.title}`}
              value={draft.percent}
              disabled={saving}
              onChange={(e) => {
                const n = Number(e.target.value);
                setBookPercent(book.id, n);
                setPercentDrafts((prev) => ({ ...prev, [book.id]: String(clampReadingPercent(n)) }));
              }}
            />
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <input
                type="number"
                className="progress-modal-percent-input"
                min={1}
                max={99}
                aria-label={`Percentage number for ${book.title}`}
                value={percentDrafts[book.id] ?? String(draft.percent)}
                disabled={saving}
                onChange={(e) => {
                  const raw = e.target.value;
                  setPercentDrafts((prev) => ({ ...prev, [book.id]: raw }));
                  if (raw !== "") {
                    const parsed = Number(raw);
                    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 99) {
                      setBookPercent(book.id, parsed);
                    }
                  }
                }}
                onBlur={() => {
                  const raw = percentDrafts[book.id];
                  if (raw === undefined) return;
                  const parsed = Number(raw);
                  const clamped = raw.trim() === "" ? draft.percent : clampReadingPercent(parsed);
                  setBookPercent(book.id, clamped);
                  setPercentDrafts((prev) => {
                    const next = { ...prev };
                    delete next[book.id];
                    return next;
                  });
                }}
              />
              <span className="desk-meta">%</span>
            </div>
          </div>
        )}
      </div>
    );
  };

  const singleStandaloneOnly =
    seriesGroups.length === 0 && standaloneBooks.length === 1;

  const summaryParts: string[] = [];
  if (summaryCounts.completed > 0) {
    summaryParts.push(`${summaryCounts.completed} read`);
  }
  if (summaryCounts.reading > 0) {
    summaryParts.push(`${summaryCounts.reading} in progress`);
  }
  const footerSummary =
    summaryParts.length > 0
      ? summaryParts.join(", ")
      : "All new books will start as unread";

  return (
    <dialog
      ref={dialogRef}
      className="olive-modal-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (saving) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={() => {
        if (books.length > 0 && !saving) {
          onClose();
        }
      }}
    >
      <header className="progress-modal-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <BookOpen size={17} strokeWidth={1.75} aria-hidden="true" />
            <h1 id={titleId} className="progress-modal-title">
              Set Reading Progress ({books.length}{" "}
              {books.length === 1 ? "New Book" : "New Books"})
            </h1>
          </div>
          <p className="progress-modal-subtitle">
            {seriesGroups.length > 0
              ? "Have you already read any volumes in these series, or are you partway through a book? You can skip this and leave everything unread."
              : "Have you already finished or started this book? Set your current progress now or skip to start from the beginning."}
          </p>
        </div>

        <button
          type="button"
          className="btn btn-icon btn-ghost"
          aria-label="Close reading progress dialog"
          disabled={saving}
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>

      <div className="progress-modal-body olive-scroll">
        {errorMsg && (
          <div
            role="alert"
            style={{
              padding: "9px 12px",
              border: "1px solid var(--border-strong)",
              backgroundColor: "var(--bg-page)",
              fontSize: 12,
              color: "var(--ink-primary)",
              borderRadius: 0,
            }}
          >
            {errorMsg}
          </div>
        )}

        {seriesGroups.map((group) => {
          const isExpanded = expandedGroups[group.key] ?? true;
          const throughValue = getSeriesThroughValue(group.books);

          return (
            <section
              key={group.key}
              className="progress-modal-group"
              aria-label={`Series ${group.name}`}
            >
              <div className="progress-modal-group-head">
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{
                    height: "auto",
                    padding: "2px 4px",
                    gap: 8,
                    fontFamily: "var(--font-serif)",
                    fontSize: 15,
                    fontWeight: 600,
                    textAlign: "left",
                  }}
                  aria-expanded={isExpanded}
                  onClick={() =>
                    setExpandedGroups((prev) => ({
                      ...prev,
                      [group.key]: !isExpanded,
                    }))
                  }
                >
                  {isExpanded ? (
                    <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <Layers size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>{group.name}</span>
                  <span className="desk-meta" style={{ fontFamily: "var(--font-sans)", fontWeight: 400 }}>
                    {group.categoryName} / {group.books.length}{" "}
                    {group.books.length === 1 ? "vol." : "vols."}
                  </span>
                </button>

                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                    disabled={saving}
                    onClick={() => markGroupAll(group.books, "completed")}
                  >
                    Mark All Read
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                    disabled={saving}
                    onClick={() => markGroupAll(group.books, "unread")}
                  >
                    Reset
                  </button>
                </div>
              </div>

              {group.books.length > 1 && (
                <div className="progress-modal-bulk-bar">
                  <label
                    htmlFor={`through-${group.key}`}
                    style={{ fontWeight: 600, color: "var(--ink-primary)" }}
                  >
                    Read through:
                  </label>
                  <select
                    id={`through-${group.key}`}
                    className="select-field"
                    style={{ height: 28, fontSize: 12, flex: 1, minWidth: 180 }}
                    value={throughValue}
                    disabled={saving}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "__custom__") return;
                      if (val === "") {
                        markSeriesThrough(group.books, -1);
                      } else {
                        markSeriesThrough(group.books, Number.parseInt(val, 10));
                      }
                    }}
                  >
                    <option value="">None (all unread)</option>
                    {throughValue === "__custom__" && (
                      <option value="__custom__" disabled>
                        Custom selection
                      </option>
                    )}
                    {group.books.map((vol, idx) => (
                      <option key={vol.id} value={String(idx)}>
                        {formatVolumeBadge(vol.volumeNumber, idx)} — {vol.title}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {isExpanded && (
                <div>
                  {group.books.map((book, idx) => renderBookRow(book, idx, true))}
                </div>
              )}
            </section>
          );
        })}

        {standaloneBooks.length > 0 &&
          (singleStandaloneOnly ? (
            <div className="progress-modal-group">
              {renderBookRow(standaloneBooks[0], 0, false)}
            </div>
          ) : (
            <section className="progress-modal-group" aria-label="Standalone books">
              <div className="progress-modal-group-head">
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{
                    height: "auto",
                    padding: "2px 4px",
                    gap: 8,
                    fontFamily: "var(--font-serif)",
                    fontSize: 15,
                    fontWeight: 600,
                  }}
                  aria-expanded={expandedGroups.__standalone__ ?? true}
                  onClick={() =>
                    setExpandedGroups((prev) => ({
                      ...prev,
                      __standalone__: !(prev.__standalone__ ?? true),
                    }))
                  }
                >
                  {expandedGroups.__standalone__ ?? true ? (
                    <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>Standalone Books ({standaloneBooks.length})</span>
                </button>

                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                    disabled={saving}
                    onClick={() => markGroupAll(standaloneBooks, "completed")}
                  >
                    Mark All Read
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                    disabled={saving}
                    onClick={() => markGroupAll(standaloneBooks, "unread")}
                  >
                    Reset
                  </button>
                </div>
              </div>

              {(expandedGroups.__standalone__ ?? true) && (
                <div>
                  {standaloneBooks.map((book, idx) =>
                    renderBookRow(book, idx, false)
                  )}
                </div>
              )}
            </section>
          ))}
      </div>

      <footer className="progress-modal-footer">
        <span className="desk-meta">{footerSummary}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={saving}
            onClick={onClose}
          >
            Skip (Leave Unread)
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <Check size={14} strokeWidth={1.75} aria-hidden="true" />
            {saving ? "Saving..." : "Save Progress"}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
