import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeft,
  BookOpen,
  Check,
  Image,
  Layers,
  Pencil,
  Play,
} from "lucide-react";
import {
  batchUpdateReadingProgress,
  formatFileSize,
  getBookCoverUrl,
} from "../lib/ipc";
import { pickSeriesThumbnailForLoad } from "../lib/seriesThumbnail";
import type {
  BatchReadingProgressEntry,
  BookListItem,
  SeriesSummary,
  ViewMode,
} from "../types/olive";
import type { ContextMenuTarget } from "./AppContextMenu";

export type { SeriesSummary };

export interface SeriesViewProps {
  series: SeriesSummary;
  books?: BookListItem[];
  viewMode?: ViewMode;
  coverVersion?: number;
  dataVersion?: number;
  onBack: () => void;
  onOpenBook: (book: BookListItem) => void;
  onEditBook?: (book: BookListItem) => void;
  onEditSeries?: (series: SeriesSummary) => void;
  onProgressUpdated?: () => void;
  onOpenContextMenu?: (
    event: ReactMouseEvent,
    target: ContextMenuTarget
  ) => void;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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

function pickContinueBook(sortedBooks: BookListItem[]): BookListItem | null {
  if (sortedBooks.length === 0) return null;

  // Prefer the most recently read book that is currently in progress.
  const inProgress = sortedBooks
    .filter(
      (b) =>
        (b.readingStatus === "reading" ||
          (b.progressPercent > 0 && b.progressPercent < 100)) &&
        b.readingStatus !== "completed"
    )
    .sort((a, b) => (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? ""));
  if (inProgress.length > 0) {
    return inProgress[0];
  }

  // Otherwise pick the first unread volume in series order.
  const firstUnread = sortedBooks.find((b) => b.readingStatus !== "completed");
  if (firstUnread) {
    return firstUnread;
  }

  return sortedBooks[0];
}

export function SeriesView({
  series,
  books: providedBooks,
  viewMode = "grid",
  coverVersion,
  dataVersion,
  onBack,
  onOpenBook,
  onEditBook,
  onEditSeries,
  onProgressUpdated,
  onOpenContextMenu,
}: SeriesViewProps) {
  const [fetchedBooks, setFetchedBooks] = useState<BookListItem[]>([]);
  const [loading, setLoading] = useState<boolean>(providedBooks === undefined);
  const [error, setError] = useState<string | null>(null);
  const [updatingProgress, setUpdatingProgress] = useState<boolean>(false);
  const [heroCoverFailed, setHeroCoverFailed] = useState<boolean>(false);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<number, boolean>>(
    {}
  );

  useEffect(() => {
    setFetchedBooks([]);
    setLoading(providedBooks === undefined);
    setError(null);
  }, [series.id, providedBooks]);

  useEffect(() => {
    if (providedBooks !== undefined) {
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setError(null);

    (async () => {
      if (!isTauriRuntime()) {
        if (!cancelled) {
          setFetchedBooks([]);
          setLoading(false);
        }
        return;
      }
      try {
        const result = await invoke<BookListItem[]>("list_series_books", {
          seriesId: series.id,
        });
        if (!cancelled) {
          setFetchedBooks(result);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load series volumes."
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [series.id, providedBooks, coverVersion, dataVersion]);

  const sortedBooks = useMemo(() => {
    const source = providedBooks ?? fetchedBooks;
    return [...source].sort(compareSeriesBooks);
  }, [providedBooks, fetchedBooks]);

  const continueTarget = useMemo(
    () => pickContinueBook(sortedBooks),
    [sortedBooks]
  );

  const completedCount = useMemo(
    () => sortedBooks.filter((b) => b.readingStatus === "completed").length,
    [sortedBooks]
  );

  const overallProgress = useMemo(() => {
    if (sortedBooks.length === 0) return Math.round(series.averageProgress);
    const sum = sortedBooks.reduce(
      (acc, b) =>
        acc +
        (b.readingStatus === "completed"
          ? 100
          : Math.min(100, Math.max(0, b.progressPercent))),
      0
    );
    return Math.round(sum / sortedBooks.length);
  }, [sortedBooks, series.averageProgress]);

  const customCoverIdsKey = (series.customCoverBookIds ?? []).join(",");
  const pickedHeroBookId = useMemo(() => {
    return pickSeriesThumbnailForLoad(series);
    // Re-pick when opening a different series, changing its selected pool, or reloading data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series.id, series.coverBookId, customCoverIdsKey, dataVersion]);

  const heroBookId = useMemo(() => {
    if (pickedHeroBookId !== null) return pickedHeroBookId;
    const withCover = sortedBooks.find((b) => b.hasCover);
    return withCover ? withCover.id : null;
  }, [pickedHeroBookId, sortedBooks]);

  useEffect(() => {
    setHeroCoverFailed(false);
    setFailedThumbIds({});
  }, [series.id, heroBookId, coverVersion]);

  const heroHasImage = heroBookId !== null && !heroCoverFailed;

  const applyProgressEntries = async (entries: BatchReadingProgressEntry[]) => {
    if (entries.length === 0 || updatingProgress) return;
    setUpdatingProgress(true);
    setError(null);
    const snapshot = fetchedBooks;
    const byId = new Map(entries.map((e) => [e.bookId, e]));
    setFetchedBooks((prev) =>
      prev.map((b) => {
        const patch = byId.get(b.id);
        if (!patch) return b;
        return {
          ...b,
          readingStatus: patch.readingStatus,
          progressPercent: patch.progressPercent,
        };
      })
    );
    try {
      await batchUpdateReadingProgress(entries);
      onProgressUpdated?.();
    } catch (err) {
      setFetchedBooks(snapshot);
      setError(
        err instanceof Error ? err.message : "Failed to update reading progress."
      );
    } finally {
      setUpdatingProgress(false);
    }
  };

  const handleToggleCompleted = (book: BookListItem) => {
    const nextCompleted = book.readingStatus !== "completed";
    void applyProgressEntries([
      {
        bookId: book.id,
        readingStatus: nextCompleted ? "completed" : "unread",
        progressPercent: nextCompleted ? 100 : 0,
      },
    ]);
  };

  const handleMarkSeriesThrough = (throughIndex: number) => {
    const entries: BatchReadingProgressEntry[] = [];
    sortedBooks.forEach((b, idx) => {
      if (throughIndex >= 0 && idx <= throughIndex) {
        if (b.readingStatus !== "completed") {
          entries.push({ bookId: b.id, readingStatus: "completed", progressPercent: 100 });
        }
      } else if (b.readingStatus === "completed") {
        // Only reset completed volumes after throughIndex; preserve in-progress reading positions.
        entries.push({ bookId: b.id, readingStatus: "unread", progressPercent: 0 });
      }
    });
    void applyProgressEntries(entries);
  };

  const seriesThroughValue = useMemo(() => {
    let lastCompleted = -1;
    for (let i = 0; i < sortedBooks.length; i += 1) {
      if (sortedBooks[i].readingStatus === "completed") {
        if (i === lastCompleted + 1) {
          lastCompleted = i;
        } else {
          return "__custom__";
        }
      }
    }
    return lastCompleted >= 0 ? String(lastCompleted) : "";
  }, [sortedBooks]);

  return (
    <section
      aria-label={`Series: ${series.name}`}
      style={{
        display: "flex",
        flexDirection: "column",
        borderRadius: 0,
      }}
    >
      <div className="series-sticky-bar">
        <button type="button" className="btn" onClick={onBack}>
          <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
          Back to Library
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span className="desk-meta">
            {series.categoryName} / {sortedBooks.length || series.bookCount}{" "}
            {(sortedBooks.length || series.bookCount) === 1
              ? "volume"
              : "volumes"}
          </span>
          {onEditSeries && (
            <button
              type="button"
              className="btn"
              onClick={() => onEditSeries(series)}
            >
              <Pencil size={13} strokeWidth={1.75} aria-hidden="true" />
              Edit Series
            </button>
          )}
        </div>
      </div>

      <div className="series-view-body">
        {/* Series Hero Card */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "204px 1fr",
            gap: 24,
            padding: 22,
            backgroundColor: "var(--bg-surface)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 0,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div
              className="book-cover"
              data-kind={series.categoryKind}
              style={{
                width: 204,
                height: 306,
                aspectRatio: "auto",
                padding: heroHasImage ? 0 : "14px 12px 12px 18px",
                border: "1px solid var(--border-subtle)",
                overflow: "hidden",
                borderRadius: 0,
              }}
            >
              {heroHasImage && heroBookId !== null ? (
                <img
                  src={getBookCoverUrl(heroBookId, coverVersion)}
                  alt={`${series.name} series cover`}
                  onError={() => setHeroCoverFailed(true)}
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    display: "block",
                    borderRadius: 0,
                  }}
                />
              ) : (
                <>
                  <span className="book-cover-format">SERIES</span>
                  <div>
                    <div className="book-cover-title">{series.name}</div>
                    <div className="book-cover-series" style={{ marginTop: 6 }}>
                      {series.categoryName}
                    </div>
                  </div>
                </>
              )}
            </div>
            {onEditSeries && (
              <button
                type="button"
                className="btn"
                style={{ width: 204, height: 28, fontSize: 11, justifyContent: "center" }}
                onClick={() => onEditSeries(series)}
              >
                <Image size={12} strokeWidth={1.75} aria-hidden="true" />
                Change Thumbnail
              </button>
            )}
          </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            minWidth: 0,
            gap: 12,
          }}
        >
          <div>
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "2px 8px",
                marginBottom: 8,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--ink-secondary)",
                borderRadius: 0,
              }}
            >
              <Layers size={12} strokeWidth={1.75} aria-hidden="true" />
              {series.categoryName}
            </div>

            <h1
              style={{
                margin: "0 0 8px",
                fontFamily: "var(--font-serif)",
                fontSize: 26,
                fontWeight: 600,
                lineHeight: 1.2,
                color: "var(--ink-primary)",
              }}
            >
              {series.name}
            </h1>

            {series.description && (
              <p
                style={{
                  margin: "0 0 12px",
                  fontSize: 13,
                  lineHeight: 1.55,
                  color: "var(--ink-secondary)",
                  maxWidth: 720,
                }}
              >
                {series.description}
              </p>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--ink-secondary)",
              }}
            >
              <span>
                {completedCount} of {sortedBooks.length || series.bookCount}{" "}
                completed
              </span>
              <span style={{ fontVariantNumeric: "tabular-nums" }}>
                {overallProgress}% overall
              </span>
            </div>

            <div className="progress-track" style={{ height: 6, borderRadius: 0 }}>
              <div
                className="progress-fill"
                style={{
                  width: `${Math.min(100, Math.max(0, overallProgress))}%`,
                  borderRadius: 0,
                }}
              />
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 10,
                marginTop: 4,
              }}
            >
              <button
                type="button"
                className="btn btn-primary"
                disabled={!continueTarget}
                onClick={() => {
                  if (continueTarget) onOpenBook(continueTarget);
                }}
              >
                <Play size={14} strokeWidth={1.75} aria-hidden="true" />
                {continueTarget && continueTarget.progressPercent > 0
                  ? "Continue Series"
                  : "Start Series"}
              </button>

              {continueTarget && (
                <span className="desk-meta">
                  Next up: {continueTarget.title}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Volume / Chapter List */}
      <div>
        <div className="series-list-header">
          <h2 className="section-heading" style={{ margin: 0 }}>
            Volumes & Chapters
          </h2>

          {sortedBooks.length > 0 && (
            <div className="series-bulk-controls">
              {sortedBooks.length > 1 && (
                <label className="series-through-label">
                  <span>Read through:</span>
                  <select
                    className="select-field"
                    style={{ height: 28, fontSize: 12, maxWidth: 220 }}
                    value={seriesThroughValue}
                    disabled={updatingProgress}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "__custom__") return;
                      handleMarkSeriesThrough(
                        val === "" ? -1 : Number.parseInt(val, 10)
                      );
                    }}
                  >
                    <option value="">None (all unread)</option>
                    {seriesThroughValue === "__custom__" && (
                      <option value="__custom__" disabled>
                        Custom selection
                      </option>
                    )}
                    {sortedBooks.map((vol, idx) => (
                      <option key={vol.id} value={String(idx)}>
                        {formatVolumeBadge(vol.volumeNumber, idx)} — {vol.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <button
                type="button"
                className="btn"
                style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                disabled={updatingProgress || completedCount === sortedBooks.length}
                onClick={() => handleMarkSeriesThrough(sortedBooks.length - 1)}
              >
                <Check size={13} strokeWidth={2} aria-hidden="true" />
                Mark All Read
              </button>

              {completedCount > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 28, padding: "0 8px", fontSize: 12 }}
                  disabled={updatingProgress}
                  onClick={() => handleMarkSeriesThrough(-1)}
                >
                  Reset
                </button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              marginBottom: 12,
              border: "1px solid var(--border-strong)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-primary)",
              borderRadius: 0,
            }}
          >
            {error}
          </div>
        )}

        {loading ? (
          <div
            style={{
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-secondary)",
              borderRadius: 0,
            }}
          >
            Loading series volumes...
          </div>
        ) : sortedBooks.length === 0 ? (
          <div
            style={{
              padding: 20,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              fontSize: 13,
              color: "var(--ink-secondary)",
              borderRadius: 0,
            }}
          >
            No volumes are currently indexed in this series.
          </div>
        ) : viewMode === "grid" ? (
          <div className="book-grid">
            {sortedBooks.map((book, idx) => {
              const pct =
                book.readingStatus === "completed"
                  ? 100
                  : Math.min(100, Math.max(0, Math.round(book.progressPercent)));
              const showThumb = book.hasCover && !failedThumbIds[book.id];
              const isContinueTarget = continueTarget?.id === book.id;
              const isCompleted = book.readingStatus === "completed";

              return (
                <div
                  key={book.id}
                  className="book-card"
                  style={{
                    borderColor: isContinueTarget ? "var(--accent)" : undefined,
                  }}
                  onContextMenu={(e) => {
                    if (!onOpenContextMenu) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenContextMenu(e, { kind: "book", book });
                  }}
                >
                  {onEditBook && (
                    <button
                      type="button"
                      className="book-card-edit-btn"
                      title="Edit Metadata & Cover"
                      aria-label={`Edit metadata for ${book.title}`}
                      onClick={() => onEditBook(book)}
                    >
                      <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    className="book-card-edit-btn"
                    style={{
                      left: onEditBook ? 44 : 14,
                      opacity: isCompleted ? 1 : undefined,
                      backgroundColor: isCompleted ? "var(--accent)" : undefined,
                      borderColor: isCompleted ? "var(--accent)" : undefined,
                      color: isCompleted ? "var(--accent-ink)" : undefined,
                    }}
                    aria-pressed={isCompleted}
                    aria-label={
                      isCompleted
                        ? `Mark ${book.title} as unread`
                        : `Mark ${book.title} as completed`
                    }
                    title={isCompleted ? "Mark as unread" : "Mark as completed"}
                    disabled={updatingProgress}
                    onClick={() => handleToggleCompleted(book)}
                  >
                    <Check size={12} strokeWidth={2} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="book-card-trigger"
                    onClick={() => onOpenBook(book)}
                  >
                    <div
                      className={`book-cover ${showThumb ? "has-image" : ""}`}
                      data-kind={book.categoryKind}
                    >
                      {showThumb ? (
                        <>
                          <img
                            className="book-cover-img"
                            src={getBookCoverUrl(book.id, coverVersion)}
                            alt={`${book.title} cover`}
                            loading="lazy"
                            onError={() =>
                              setFailedThumbIds((prev) => ({
                                ...prev,
                                [book.id]: true,
                              }))
                            }
                          />
                          <span className="book-cover-format">
                            {formatVolumeBadge(book.volumeNumber, idx)}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="book-cover-format">
                            {formatVolumeBadge(book.volumeNumber, idx)}
                          </span>
                          <div>
                            <div className="book-cover-title">{book.title}</div>
                            {book.author && (
                              <div
                                className="book-cover-series"
                                style={{ marginTop: 6 }}
                              >
                                {book.author}
                              </div>
                            )}
                          </div>
                        </>
                      )}

                      {isCompleted && (
                        <span
                          style={{
                            position: "absolute",
                            right: 8,
                            bottom: 8,
                            zIndex: 2,
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: "2px 6px",
                            border: "1px solid var(--accent)",
                            backgroundColor: "var(--accent)",
                            color: "var(--accent-ink)",
                            fontSize: 10,
                            fontWeight: 600,
                            letterSpacing: "0.05em",
                            textTransform: "uppercase",
                            borderRadius: 0,
                          }}
                        >
                          <Check size={10} strokeWidth={2.25} aria-hidden="true" />
                          Read
                        </span>
                      )}
                    </div>

                    <div className="book-card-body">
                      <span className="book-card-title" title={book.title}>
                        {book.title}
                      </span>
                      <div className="book-card-meta">
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>
                          {book.format.toUpperCase()} ·{" "}
                          {pct > 0 ? `${pct}% read` : "Unread"}
                        </span>
                        <span>{formatFileSize(book.fileSize)}</span>
                      </div>
                      {pct > 0 && (
                        <div className="progress-track" style={{ marginTop: 4 }}>
                          <div
                            className="progress-fill"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-surface)",
              borderRadius: 0,
            }}
          >
            {sortedBooks.map((book, idx) => {
              const pct =
                book.readingStatus === "completed"
                  ? 100
                  : Math.min(100, Math.max(0, Math.round(book.progressPercent)));
              const showThumb = book.hasCover && !failedThumbIds[book.id];
              const isContinueTarget = continueTarget?.id === book.id;

              return (
                <div
                  key={book.id}
                  onContextMenu={(e) => {
                    if (!onOpenContextMenu) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenContextMenu(e, { kind: "book", book });
                  }}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "var(--series-vol-thumb-w, 94px) 1fr auto",
                    alignItems: "center",
                    gap: 18,
                    padding: "14px 16px",
                    borderBottom:
                      idx < sortedBooks.length - 1
                        ? "1px solid var(--border-subtle)"
                        : "none",
                    borderLeft: isContinueTarget
                      ? "3px solid var(--accent)"
                      : "3px solid transparent",
                    backgroundColor: isContinueTarget
                      ? "var(--bg-page)"
                      : "transparent",
                    borderRadius: 0,
                  }}
                >
                  {/* Volume Cover Thumbnail */}
                  <button
                    type="button"
                    onClick={() => onOpenBook(book)}
                    aria-label={`Open ${book.title}`}
                    style={{
                      width: "var(--series-vol-thumb-w, 94px)",
                      height: "var(--series-vol-thumb-h, 140px)",
                      padding: 0,
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-page)",
                      display: "grid",
                      placeItems: "center",
                      overflow: "hidden",
                      flexShrink: 0,
                      cursor: "pointer",
                      borderRadius: 0,
                    }}
                  >
                    {showThumb ? (
                      <img
                        src={getBookCoverUrl(book.id, coverVersion)}
                        alt=""
                        onError={() =>
                          setFailedThumbIds((prev) => ({
                            ...prev,
                            [book.id]: true,
                          }))
                        }
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "cover",
                          display: "block",
                          borderRadius: 0,
                        }}
                      />
                    ) : (
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 600,
                          color: "var(--ink-secondary)",
                          textTransform: "uppercase",
                        }}
                      >
                        {book.format}
                      </span>
                    )}
                  </button>

                  {/* Volume Metadata & Progress */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          padding: "2px 6px",
                          border: "1px solid var(--border-subtle)",
                          backgroundColor: "var(--bg-rail)",
                          fontSize: 11,
                          fontWeight: 600,
                          fontVariantNumeric: "tabular-nums",
                          color: "var(--ink-primary)",
                          flexShrink: 0,
                          borderRadius: 0,
                        }}
                      >
                        {formatVolumeBadge(book.volumeNumber, idx)}
                      </span>

                      <button
                        type="button"
                        onClick={() => onOpenBook(book)}
                        style={{
                          border: 0,
                          padding: 0,
                          background: "transparent",
                          fontFamily: "var(--font-serif)",
                          fontSize: "var(--series-vol-title-size, 16.5px)",
                          fontWeight: 600,
                          lineHeight: 1.3,
                          color: "var(--ink-primary)",
                          textAlign: "left",
                          cursor: "pointer",
                        }}
                      >
                        {book.title}
                      </button>

                      {book.readingStatus === "completed" && (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: "1px 6px",
                            border: "1px solid var(--accent)",
                            backgroundColor: "var(--accent-soft)",
                            fontSize: 10,
                            fontWeight: 600,
                            textTransform: "uppercase",
                            color: "var(--ink-primary)",
                            flexShrink: 0,
                            borderRadius: 0,
                          }}
                        >
                          <Check size={11} strokeWidth={2} aria-hidden="true" />
                          Completed
                        </span>
                      )}
                    </div>

                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 10,
                        fontSize: 12,
                        color: "var(--ink-secondary)",
                      }}
                    >
                      {book.author && <span>{book.author}</span>}
                      <span>{book.format.toUpperCase()}</span>
                      <span>{formatFileSize(book.fileSize)}</span>
                      <span style={{ fontVariantNumeric: "tabular-nums" }}>
                        {pct > 0 ? `${pct}% read` : "Unread"}
                      </span>
                    </div>

                    <div
                      className="progress-track"
                      style={{ maxWidth: 360, height: 4, borderRadius: 0 }}
                    >
                      <div
                        className="progress-fill"
                        style={{ width: `${pct}%`, borderRadius: 0 }}
                      />
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      flexWrap: "wrap",
                      justifyContent: "flex-end",
                    }}
                  >
                    <button
                      type="button"
                      className={
                        book.readingStatus === "completed"
                          ? "btn btn-active"
                          : "btn"
                      }
                      aria-pressed={book.readingStatus === "completed"}
                      disabled={updatingProgress}
                      title={
                        book.readingStatus === "completed"
                          ? "Mark as unread"
                          : "Mark as completed"
                      }
                      onClick={() => handleToggleCompleted(book)}
                    >
                      <Check size={14} strokeWidth={2} aria-hidden="true" />
                      {book.readingStatus === "completed" ? "Read" : "Mark Read"}
                    </button>

                    {onEditBook && (
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label={`Edit metadata for ${book.title}`}
                        title="Edit Metadata"
                        onClick={() => onEditBook(book)}
                      >
                        <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}

                    <button
                      type="button"
                      className={isContinueTarget ? "btn btn-primary" : "btn"}
                      onClick={() => onOpenBook(book)}
                    >
                      <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                      {pct > 0 && book.readingStatus !== "completed"
                        ? "Resume"
                        : "Read"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
