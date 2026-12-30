import { useEffect, useState } from "react";
import { AlertTriangle, Check, Image, Layers, Save, Tag, X } from "lucide-react";
import {
  getBookCoverUrl,
  getSeriesMetadataDetails,
  isTauriRuntime,
  listSeriesBooks,
  updateSeriesMetadata,
} from "../lib/ipc";
import type {
  BookListItem,
  CategorySummary,
  SeriesSummary,
  ShelfSummary,
} from "../types/olive";

export interface SeriesEditorDrawerProps {
  series: SeriesSummary;
  categories: CategorySummary[];
  shelves: ShelfSummary[];
  coverVersion?: number;
  onClose: () => void;
  onSaved: (updated: SeriesSummary, originalSeriesId: number) => void;
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    const clean = piece.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function SeriesEditorDrawer({
  series,
  categories,
  shelves,
  coverVersion,
  onClose,
  onSaved,
}: SeriesEditorDrawerProps) {
  const [name, setName] = useState<string>(series.name);
  const [categorySlug, setCategorySlug] = useState<string>(series.categorySlug);
  const [readingStatus, setReadingStatus] = useState<
    "keep" | "completed" | "unread" | "reading"
  >("keep");

  const [author, setAuthor] = useState<string>("");
  const [authorDirty, setAuthorDirty] = useState<boolean>(false);
  const [hasMixedAuthors, setHasMixedAuthors] = useState<boolean>(false);
  const [clearAuthorRequested, setClearAuthorRequested] = useState<boolean>(false);

  const [description, setDescription] = useState<string>(series.description ?? "");
  const [descriptionDirty, setDescriptionDirty] = useState<boolean>(false);

  const [addTagsInput, setAddTagsInput] = useState<string>("");

  const [fullShelfIds, setFullShelfIds] = useState<number[]>([]);
  const [partialShelfIds, setPartialShelfIds] = useState<number[]>([]);
  const [shelfOverrides, setShelfOverrides] = useState<Record<number, boolean>>({});

  const [coverFailed, setCoverFailed] = useState<boolean>(false);
  const [seriesBooks, setSeriesBooks] = useState<BookListItem[]>([]);
  const [selectedCoverBookIds, setSelectedCoverBookIds] = useState<number[]>(
    () =>
      series.customCoverBookIds && series.customCoverBookIds.length > 0
        ? series.customCoverBookIds
        : series.customCoverBookId
          ? [series.customCoverBookId]
          : []
  );
  const [lastToggledCoverId, setLastToggledCoverId] = useState<number | null>(
    null
  );
  const [coverBookDirty, setCoverBookDirty] = useState<boolean>(false);
  const [failedPickerIds, setFailedPickerIds] = useState<Record<number, boolean>>(
    {}
  );
  const [isLoadingDetails, setIsLoadingDetails] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setName(series.name);
    setCategorySlug(series.categorySlug);
    setReadingStatus("keep");
    setAuthor("");
    setAuthorDirty(false);
    setHasMixedAuthors(false);
    setClearAuthorRequested(false);
    setDescription(series.description ?? "");
    setDescriptionDirty(false);
    setAddTagsInput("");
    setFullShelfIds([]);
    setPartialShelfIds([]);
    setShelfOverrides({});
    setCoverFailed(false);
    setSeriesBooks([]);
    setSelectedCoverBookIds(
      series.customCoverBookIds && series.customCoverBookIds.length > 0
        ? series.customCoverBookIds
        : series.customCoverBookId
          ? [series.customCoverBookId]
          : []
    );
    setLastToggledCoverId(null);
    setCoverBookDirty(false);
    setFailedPickerIds({});
    setErrorMessage(null);

    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    setIsLoadingDetails(true);
    Promise.all([
      getSeriesMetadataDetails(series.id),
      listSeriesBooks(series.id).catch(() => [] as BookListItem[]),
    ])
      .then(([details, loadedBooks]) => {
        if (cancelled) return;
        setAuthor(details.commonAuthor ?? "");
        setHasMixedAuthors(details.hasMixedAuthors);
        setDescription(details.series.description ?? "");
        setFullShelfIds(details.shelfIds ?? []);
        setPartialShelfIds(details.partialShelfIds ?? []);
        const detailIds = details.series.customCoverBookIds ?? [];
        setSelectedCoverBookIds(
          detailIds.length > 0
            ? detailIds
            : details.series.customCoverBookId
              ? [details.series.customCoverBookId]
              : []
        );
        setSeriesBooks(loadedBooks);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMessage(
          err instanceof Error ? err.message : "Failed to load series details."
        );
      })
      .finally(() => {
        if (!cancelled) setIsLoadingDetails(false);
      });

    return () => {
      cancelled = true;
    };
  }, [series.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isSaving) return;
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSaving, onClose]);

  const parsedAddTags = parseTagsInput(addTagsInput);
  const effectivePreviewBookId =
    (lastToggledCoverId !== null && selectedCoverBookIds.includes(lastToggledCoverId)
      ? lastToggledCoverId
      : null) ??
    selectedCoverBookIds[0] ??
    seriesBooks.find((b) => b.hasCover)?.id ??
    series.coverBookId;
  const coverSrc =
    effectivePreviewBookId !== null && !coverFailed
      ? getBookCoverUrl(effectivePreviewBookId, coverVersion)
      : null;

  useEffect(() => {
    setCoverFailed(false);
  }, [effectivePreviewBookId]);

  const toggleCoverBook = (bookId: number) => {
    setCoverBookDirty(true);
    setSelectedCoverBookIds((prev) => {
      if (prev.includes(bookId)) {
        return prev.filter((id) => id !== bookId);
      }
      setLastToggledCoverId(bookId);
      return [...prev, bookId];
    });
  };

  const isShelfChecked = (shelfId: number): boolean => {
    if (Object.prototype.hasOwnProperty.call(shelfOverrides, shelfId)) {
      return shelfOverrides[shelfId];
    }
    return fullShelfIds.includes(shelfId);
  };

  const toggleShelf = (shelfId: number) => {
    const current = isShelfChecked(shelfId);
    setShelfOverrides((prev) => ({ ...prev, [shelfId]: !current }));
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMessage("Series name is required.");
      return;
    }

    const addShelfIds: number[] = [];
    const removeShelfIds: number[] = [];
    for (const [idStr, checked] of Object.entries(shelfOverrides)) {
      const id = Number(idStr);
      if (!Number.isFinite(id)) continue;
      if (checked) {
        addShelfIds.push(id);
      } else {
        removeShelfIds.push(id);
      }
    }

    setIsSaving(true);
    setErrorMessage(null);

    try {
      const updated = await updateSeriesMetadata({
        seriesId: series.id,
        name: trimmedName,
        categorySlug,
        author: clearAuthorRequested ? null : author.trim() || null,
        applyAuthor: authorDirty || clearAuthorRequested,
        description: description.trim() || null,
        applyDescription: descriptionDirty,
        readingStatus,
        addTags: parsedAddTags.length > 0 ? parsedAddTags : null,
        addShelfIds: addShelfIds.length > 0 ? addShelfIds : null,
        removeShelfIds: removeShelfIds.length > 0 ? removeShelfIds : null,
        coverBookIds: selectedCoverBookIds,
        applyCoverBookIds: coverBookDirty,
      });
      onSaved(updated, series.id);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : String(err) || "Failed to update series."
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <>
      <div
        className="settings-backdrop"
        onClick={() => {
          if (!isSaving) onClose();
        }}
        aria-hidden="true"
      />
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Edit series ${series.name}`}
        style={{ borderRadius: 0 }}
      >
        <header className="drawer-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Layers size={16} strokeWidth={1.75} aria-hidden="true" />
            <h2 className="drawer-title">Edit Series &amp; All Volumes</h2>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            onClick={onClose}
            disabled={isSaving}
            aria-label="Close series editor"
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <form
          onSubmit={(e) => void handleSave(e)}
          style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}
        >
          <div
            className="drawer-body olive-scroll"
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
          >
          {errorMessage && (
            <div
              role="alert"
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "10px 12px",
                border: "1px solid var(--border-strong)",
                backgroundColor: "var(--bg-active)",
                fontSize: 12,
                color: "var(--ink-primary)",
                borderRadius: 0,
              }}
            >
              <AlertTriangle
                size={15}
                strokeWidth={1.75}
                style={{ flexShrink: 0, marginTop: 1 }}
                aria-hidden="true"
              />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Compact Series Preview */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "64px 1fr",
              gap: 12,
              padding: 12,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-page)",
              borderRadius: 0,
            }}
          >
            <div
              style={{
                position: "relative",
                width: 64,
                height: 92,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                overflow: "hidden",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 0,
              }}
            >
              {coverSrc ? (
                <img
                  src={coverSrc}
                  alt={`${series.name} cover`}
                  onError={() => setCoverFailed(true)}
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    display: "block",
                    borderRadius: 0,
                  }}
                />
              ) : (
                <Layers size={20} strokeWidth={1.5} aria-hidden="true" />
              )}
              {selectedCoverBookIds.length >= 2 && (
                <span
                  style={{
                    position: "absolute",
                    bottom: 0,
                    left: 0,
                    right: 0,
                    padding: "2px 4px",
                    fontSize: 10,
                    fontWeight: 600,
                    textAlign: "center",
                    backgroundColor: "var(--accent)",
                    color: "var(--bg-surface)",
                    borderRadius: 0,
                  }}
                >
                  {selectedCoverBookIds.length} covers
                </span>
              )}
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                gap: 4,
                minWidth: 0,
              }}
            >
              <div
                style={{
                  fontFamily: "var(--font-serif)",
                  fontSize: 15,
                  fontWeight: 600,
                  color: "var(--ink-primary)",
                  overflowWrap: "anywhere",
                }}
              >
                {series.name}
              </div>
              <div className="desk-meta">
                {series.categoryName} / {series.bookCount}{" "}
                {series.bookCount === 1 ? "volume" : "volumes"} /{" "}
                {series.completedCount} completed
              </div>
              <div className="desk-meta" style={{ fontSize: 11 }}>
                Changes apply to every volume in this series.
              </div>
            </div>
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <label htmlFor="series-edit-name" className="control-label">
              <span>Series Name</span>
            </label>
            <input
              id="series-edit-name"
              type="text"
              className="search-input"
              style={{ paddingLeft: 10 }}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Series name..."
              required
            />
            <p className="desk-meta" style={{ margin: "4px 0 0", fontSize: 11 }}>
              If this matches an existing series in the selected folder, volumes will merge cleanly.
            </p>
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <label htmlFor="series-edit-category" className="control-label">
              <span>Library Folder</span>
            </label>
            <select
              id="series-edit-category"
              className="select-field"
              style={{ width: "100%" }}
              value={categorySlug}
              onChange={(e) => setCategorySlug(e.target.value)}
            >
              {categories.map((cat) => (
                <option key={cat.id} value={cat.slug}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <div className="control-label">
              <span
                style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
              >
                <Image size={12} strokeWidth={1.75} aria-hidden="true" />
                Series Thumbnails
              </span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                {seriesBooks.length > 1 &&
                  selectedCoverBookIds.length < seriesBooks.length && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                      onClick={() => {
                        setSelectedCoverBookIds(seriesBooks.map((b) => b.id));
                        setCoverBookDirty(true);
                      }}
                    >
                      Select All
                    </button>
                  )}
                {selectedCoverBookIds.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                    onClick={() => {
                      setSelectedCoverBookIds([]);
                      setLastToggledCoverId(null);
                      setCoverBookDirty(true);
                    }}
                  >
                    Clear (Auto)
                  </button>
                )}
              </div>
            </div>
            <p className="desk-meta" style={{ margin: "0 0 6px", fontSize: 11 }}>
              {selectedCoverBookIds.length === 0
                ? "Auto: using the first chapter / volume. Click one or more covers below to select."
                : selectedCoverBookIds.length === 1
                  ? "1 cover selected. Pick more covers to rotate on each load."
                  : `${selectedCoverBookIds.length} covers selected — swaps to a different cover every time the series is loaded.`}
            </p>
            {seriesBooks.length > 0 && (
              <div
                className="olive-scroll"
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                  gap: 12,
                  maxHeight: 680,
                  overflowY: "auto",
                  padding: 12,
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              >
                {seriesBooks.map((book) => {
                  const isSelected = selectedCoverBookIds.includes(book.id);
                  const showImg = book.hasCover && !failedPickerIds[book.id];
                  return (
                    <button
                      key={book.id}
                      type="button"
                      title={book.title}
                      aria-label={`Toggle "${book.title}" in series thumbnails`}
                      aria-pressed={isSelected}
                      onClick={() => toggleCoverBook(book.id)}
                      style={{
                        position: "relative",
                        display: "flex",
                        flexDirection: "column",
                        padding: 0,
                        border: isSelected
                          ? "2px solid var(--accent)"
                          : "1px solid var(--border-subtle)",
                        backgroundColor: "var(--bg-surface)",
                        cursor: "pointer",
                        overflow: "hidden",
                        borderRadius: 0,
                      }}
                    >
                      <div
                        style={{
                          width: "100%",
                          aspectRatio: "2 / 3",
                          display: "grid",
                          placeItems: "center",
                          backgroundColor: "var(--bg-page)",
                          overflow: "hidden",
                        }}
                      >
                        {showImg ? (
                          <img
                            src={getBookCoverUrl(book.id, coverVersion)}
                            alt={book.title}
                            loading="lazy"
                            onError={() =>
                              setFailedPickerIds((prev) => ({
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
                          <Layers size={14} strokeWidth={1.5} aria-hidden="true" />
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: 12,
                          lineHeight: 1.25,
                          padding: "6px 8px",
                          color: "var(--ink-primary)",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          width: "100%",
                          textAlign: "left",
                        }}
                      >
                        {book.title}
                      </span>
                      {isSelected && (
                        <span
                          aria-hidden="true"
                          style={{
                            position: "absolute",
                            top: 6,
                            right: 6,
                            width: 22,
                            height: 22,
                            display: "grid",
                            placeItems: "center",
                            backgroundColor: "var(--accent)",
                            color: "var(--bg-surface)",
                            borderRadius: 0,
                          }}
                        >
                          <Check size={13} strokeWidth={2.5} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <label htmlFor="series-edit-status" className="control-label">
              <span>Reading Status (All Volumes)</span>
            </label>
            <select
              id="series-edit-status"
              className="select-field"
              style={{ width: "100%" }}
              value={readingStatus}
              onChange={(e) =>
                setReadingStatus(
                  e.target.value as "keep" | "completed" | "unread" | "reading"
                )
              }
            >
              <option value="keep">Keep existing progress</option>
              <option value="completed">Mark all as Completed (100%)</option>
              <option value="unread">Mark all as Unread (0%)</option>
              <option value="reading">Mark all as Reading</option>
            </select>
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <div className="control-label">
              <label htmlFor="series-edit-author">Author (All Volumes)</label>
              {(author || hasMixedAuthors) && !clearAuthorRequested && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 22, padding: "0 6px", fontSize: 11 }}
                  onClick={() => {
                    setAuthor("");
                    setAuthorDirty(true);
                    setClearAuthorRequested(true);
                  }}
                >
                  Clear author
                </button>
              )}
            </div>
            <input
              id="series-edit-author"
              type="text"
              className="search-input"
              style={{ paddingLeft: 10 }}
              value={clearAuthorRequested ? "" : author}
              disabled={isLoadingDetails}
              placeholder={
                hasMixedAuthors && !authorDirty
                  ? "Mixed authors (leave untouched or type to unify)"
                  : "Optional author..."
              }
              onChange={(e) => {
                setClearAuthorRequested(false);
                setAuthor(e.target.value);
                setAuthorDirty(true);
              }}
            />
            {clearAuthorRequested && (
              <p className="desk-meta" style={{ margin: "4px 0 0", fontSize: 11 }}>
                Author will be cleared from all volumes when saved.
              </p>
            )}
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <label htmlFor="series-edit-tags" className="control-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Tag size={12} strokeWidth={1.75} aria-hidden="true" />
                Add Tags to All Volumes
              </span>
            </label>
            <input
              id="series-edit-tags"
              type="text"
              className="search-input"
              style={{ paddingLeft: 10 }}
              value={addTagsInput}
              onChange={(e) => setAddTagsInput(e.target.value)}
              placeholder="Comma-separated (e.g. Action, Classic)"
            />
          </div>

          <div className="control-group" style={{ marginBottom: 0 }}>
            <label htmlFor="series-edit-description" className="control-label">
              <span>Description</span>
            </label>
            <textarea
              id="series-edit-description"
              className="search-input"
              style={{
                paddingLeft: 10,
                paddingTop: 8,
                paddingBottom: 8,
                minHeight: 74,
                height: "auto",
                resize: "vertical",
                fontFamily: "var(--font-sans)",
              }}
              value={description}
              disabled={isLoadingDetails}
              onChange={(e) => {
                setDescription(e.target.value);
                setDescriptionDirty(true);
              }}
              placeholder="Optional series summary..."
            />
          </div>

          {shelves.length > 0 && (
            <div className="control-group" style={{ marginBottom: 0 }}>
              <div className="control-label">
                <span>Custom Shelves (All Volumes)</span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: "8px 10px",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              >
                {shelves.map((shelf) => {
                  const checked = isShelfChecked(shelf.id);
                  const isPartial =
                    partialShelfIds.includes(shelf.id) &&
                    !Object.prototype.hasOwnProperty.call(shelfOverrides, shelf.id);
                  return (
                    <label
                      key={shelf.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        fontSize: 12,
                        color: "var(--ink-primary)",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleShelf(shelf.id)}
                        style={{ accentColor: "var(--accent)", borderRadius: 0 }}
                      />
                      <span>{shelf.name}</span>
                      {isPartial && (
                        <span className="desk-meta" style={{ fontSize: 11 }}>
                          (some)
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          </div>

          <footer className="drawer-footer">
            <button
              type="submit"
              className="btn btn-primary"
              style={{ flex: 1 }}
              disabled={isSaving || isLoadingDetails || !name.trim()}
            >
              <Save size={14} strokeWidth={1.75} aria-hidden="true" />
              {isSaving ? "Saving..." : "Save Series"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={onClose}
              disabled={isSaving}
            >
              Cancel
            </button>
          </footer>
        </form>
      </aside>
    </>
  );
}
