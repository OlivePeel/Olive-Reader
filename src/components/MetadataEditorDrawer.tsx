import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Save,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { getBookCoverUrl, toggleBookShelf } from "../lib/ipc";
import type { BookListItem, CategorySummary, ShelfSummary } from "../types/olive";

interface BookMetadataDetailsDto {
  book: BookListItem;
  description: string | null;
  tags: string[];
  shelfIds: number[];
}

interface DeleteBookResultDto {
  bookId: number;
  deletedFromDisk: boolean;
  removedCoverCache: boolean;
}

export interface MetadataEditorDrawerProps {
  book: BookListItem;
  categories: CategorySummary[];
  shelves?: ShelfSummary[];
  coverVersion?: number;
  onClose: () => void;
  onSaved: (updatedBook: BookListItem, coverChanged?: boolean) => void;
  onDeleted: (bookId: number, deletedFromDisk: boolean) => void;
}

const MAX_COVER_UPLOAD_BYTES = 25 * 1024 * 1024;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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

export function MetadataEditorDrawer({
  book,
  categories,
  shelves = [],
  coverVersion,
  onClose,
  onSaved,
  onDeleted,
}: MetadataEditorDrawerProps) {
  const [title, setTitle] = useState<string>(book.title);
  const [author, setAuthor] = useState<string>(book.author ?? "");
  const [seriesName, setSeriesName] = useState<string>(book.seriesName ?? "");
  const [volumeInput, setVolumeInput] = useState<string>(
    book.volumeNumber !== null ? String(book.volumeNumber) : ""
  );
  const [categorySlug, setCategorySlug] = useState<string>(book.categorySlug);
  const [readingStatus, setReadingStatus] = useState<string>(
    book.readingStatus || "unread"
  );
  const [tagsInput, setTagsInput] = useState<string>("");
  const [initialShelfIds, setInitialShelfIds] = useState<number[]>([]);
  const [selectedShelfIds, setSelectedShelfIds] = useState<number[]>([]);
  const [pendingCoverDataUrl, setPendingCoverDataUrl] = useState<string | null>(
    null
  );
  const [coverFailed, setCoverFailed] = useState<boolean>(false);

  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState<boolean>(false);
  const [deleteFromDisk, setDeleteFromDisk] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Sync form fields and load existing tags only when switching to a different book.
  useEffect(() => {
    setTitle(book.title);
    setAuthor(book.author ?? "");
    setSeriesName(book.seriesName ?? "");
    setVolumeInput(book.volumeNumber !== null ? String(book.volumeNumber) : "");
    setCategorySlug(book.categorySlug);
    setReadingStatus(book.readingStatus || "unread");
    setPendingCoverDataUrl(null);
    setCoverFailed(false);
    setConfirmDeleteOpen(false);
    setDeleteFromDisk(false);
    setErrorMessage(null);

    if (!isTauriRuntime()) {
      setTagsInput("");
      const fallbackShelves = shelves
        .filter((s) => s.bookIds?.includes(book.id))
        .map((s) => s.id);
      setInitialShelfIds(fallbackShelves);
      setSelectedShelfIds(fallbackShelves);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const details = await invoke<BookMetadataDetailsDto>(
          "get_book_metadata_details",
          { bookId: book.id }
        );
        if (!cancelled) {
          setTagsInput(details.tags.join(", "));
          const ids = details.shelfIds ?? [];
          setInitialShelfIds(ids);
          setSelectedShelfIds(ids);
        }
      } catch {
        if (!cancelled) {
          setTagsInput("");
          setInitialShelfIds([]);
          setSelectedShelfIds([]);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Intentionally keyed on book.id so background refreshes never wipe unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // Dismiss drawer cleanly on Escape unless a save or delete is in flight.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isSaving || isDeleting) return;
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDeleting, isSaving, onClose]);

  const parsedTags = parseTagsInput(tagsInput);

  const handleCoverFileSelected = (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (!file.type.startsWith("image/")) {
      setErrorMessage("Please select a valid image file (PNG, JPEG, or WebP).");
      return;
    }
    if (file.size > MAX_COVER_UPLOAD_BYTES) {
      setErrorMessage("Cover image must be 25 MB or smaller.");
      return;
    }

    setErrorMessage(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setPendingCoverDataUrl(reader.result);
        setCoverFailed(false);
      }
    };
    reader.onerror = () => {
      setErrorMessage("Failed to read selected image file.");
    };
    reader.readAsDataURL(file);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setErrorMessage("Title is required.");
      return;
    }

    let parsedVolume: number | null = null;
    if (volumeInput.trim() !== "") {
      const num = Number(volumeInput.trim());
      if (!Number.isFinite(num)) {
        setErrorMessage("Volume number must be a valid number.");
        return;
      }
      parsedVolume = num;
    }

    setIsSaving(true);
    setErrorMessage(null);

    try {
      let coverChanged = false;
      if (pendingCoverDataUrl) {
        if (isTauriRuntime()) {
          await invoke<string>("update_book_cover", {
            bookId: book.id,
            coverBytesBase64: pendingCoverDataUrl,
          });
        }
        coverChanged = true;
      }

      let updated: BookListItem;
      if (isTauriRuntime()) {
        updated = await invoke<BookListItem>("update_book_metadata", {
          bookId: book.id,
          title: trimmedTitle,
          author: author.trim() || null,
          seriesName: seriesName.trim() || null,
          volumeNumber: parsedVolume,
          categorySlug,
          readingStatus,
          tags: parsedTags,
        });
      } else {
        const chosenCat = categories.find((c) => c.slug === categorySlug);
        updated = {
          ...book,
          title: trimmedTitle,
          author: author.trim() || null,
          seriesName: seriesName.trim() || null,
          volumeNumber: parsedVolume,
          categoryId: chosenCat?.id ?? book.categoryId,
          categoryName: chosenCat?.name ?? book.categoryName,
          categorySlug: chosenCat?.slug ?? book.categorySlug,
          categoryKind: chosenCat?.kind ?? book.categoryKind,
          readingStatus,
          hasCover: book.hasCover || coverChanged,
        };
      }

      if (shelves.length > 0) {
        const prevSet = new Set(initialShelfIds);
        const nextSet = new Set(selectedShelfIds);
        for (const shelf of shelves) {
          if (prevSet.has(shelf.id) !== nextSet.has(shelf.id)) {
            await toggleBookShelf(shelf.id, book.id);
          }
        }
      }

      onSaved(updated, coverChanged);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : String(err) || "Failed to save changes."
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    setIsDeleting(true);
    setErrorMessage(null);
    try {
      if (isTauriRuntime()) {
        const result = await invoke<DeleteBookResultDto>("delete_book", {
          bookId: book.id,
          deleteFromDisk,
        });
        onDeleted(result.bookId, result.deletedFromDisk);
      } else {
        onDeleted(book.id, deleteFromDisk);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : String(err) || "Failed to delete item."
      );
      setIsDeleting(false);
    }
  };

  const existingCoverSrc =
    book.hasCover && !coverFailed
      ? getBookCoverUrl(book.id, coverVersion)
      : null;

  const previewCoverSrc = pendingCoverDataUrl ?? existingCoverSrc;

  return (
    <>
      <div
        className="settings-backdrop"
        onClick={() => {
          if (!isSaving && !isDeleting) onClose();
        }}
        aria-hidden="true"
      />
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Edit metadata for ${book.title}`}
        style={{ borderRadius: 0 }}
      >
        <header className="drawer-header">
          <h2 className="drawer-title">Edit Book Metadata</h2>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            onClick={onClose}
            aria-label="Close metadata editor"
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <form
          className="drawer-body olive-scroll"
          onSubmit={(e) => void handleSave(e)}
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

          {/* Cover Upload Section */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "92px 1fr",
              gap: 14,
              padding: 12,
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-page)",
              borderRadius: 0,
            }}
          >
            <div
              style={{
                width: 92,
                height: 136,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                overflow: "hidden",
                padding: previewCoverSrc ? 0 : 8,
                borderRadius: 0,
              }}
            >
              {previewCoverSrc ? (
                <img
                  src={previewCoverSrc}
                  alt="Cover preview"
                  onError={() => {
                    if (!pendingCoverDataUrl) setCoverFailed(true);
                  }}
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
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      textTransform: "uppercase",
                      color: "var(--ink-secondary)",
                    }}
                  >
                    {book.format}
                  </span>
                  <span
                    style={{
                      fontFamily: "var(--font-serif)",
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--ink-primary)",
                      overflow: "hidden",
                    }}
                  >
                    {title || book.title}
                  </span>
                </>
              )}
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <div>
                <div className="control-label" style={{ marginBottom: 4 }}>
                  Cover Thumbnail
                </div>
                <p className="desk-meta" style={{ margin: 0, lineHeight: 1.45 }}>
                  Uploaded covers are resized to 420px wide and cached inside{" "}
                  <code>./data/cache/covers/</code>.
                </p>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleCoverFileSelected}
                  style={{ display: "none" }}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} strokeWidth={1.75} aria-hidden="true" />
                  Choose Cover Image
                </button>

                {pendingCoverDataUrl && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setPendingCoverDataUrl(null)}
                  >
                    Discard New Cover
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Core Metadata Inputs */}
          <div>
            <label className="control-label" htmlFor="meta-title">
              Title
            </label>
            <input
              id="meta-title"
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              style={{
                width: "100%",
                height: 34,
                padding: "0 10px",
                border: "1px solid var(--border-strong)",
                backgroundColor: "var(--bg-page)",
                borderRadius: 0,
              }}
            />
          </div>

          <div>
            <label className="control-label" htmlFor="meta-author">
              Author / Writer
            </label>
            <input
              id="meta-author"
              type="text"
              value={author}
              placeholder="Optional author or creator"
              onChange={(e) => setAuthor(e.target.value)}
              style={{
                width: "100%",
                height: 34,
                padding: "0 10px",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                borderRadius: 0,
              }}
            />
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 110px",
              gap: 10,
            }}
          >
            <div>
              <label className="control-label" htmlFor="meta-series">
                Series
              </label>
              <input
                id="meta-series"
                type="text"
                value={seriesName}
                placeholder="Optional series name"
                onChange={(e) => setSeriesName(e.target.value)}
                style={{
                  width: "100%",
                  height: 34,
                  padding: "0 10px",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              />
            </div>

            <div>
              <label className="control-label" htmlFor="meta-volume">
                Volume #
              </label>
              <input
                id="meta-volume"
                type="number"
                step="any"
                value={volumeInput}
                placeholder="1"
                onChange={(e) => setVolumeInput(e.target.value)}
                style={{
                  width: "100%",
                  height: 34,
                  padding: "0 10px",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              />
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 10,
            }}
          >
            <div>
              <label className="control-label" htmlFor="meta-category">
                Category
              </label>
              <select
                id="meta-category"
                className="select-field"
                value={categorySlug}
                onChange={(e) => setCategorySlug(e.target.value)}
                style={{ width: "100%", borderRadius: 0 }}
              >
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.slug}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="control-label" htmlFor="meta-status">
                Reading Status
              </label>
              <select
                id="meta-status"
                className="select-field"
                value={readingStatus}
                onChange={(e) => setReadingStatus(e.target.value)}
                style={{ width: "100%", borderRadius: 0 }}
              >
                <option value="unread">Unread</option>
                <option value="reading">Reading</option>
                <option value="completed">Completed</option>
              </select>
            </div>
          </div>

          <div>
            <label className="control-label" htmlFor="meta-tags">
              <span>Tags (comma-separated)</span>
              <span>{parsedTags.length}</span>
            </label>
            <input
              id="meta-tags"
              type="text"
              value={tagsInput}
              placeholder="fantasy, slice of life, favorites"
              onChange={(e) => setTagsInput(e.target.value)}
              style={{
                width: "100%",
                height: 34,
                padding: "0 10px",
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                borderRadius: 0,
              }}
            />

            {parsedTags.length > 0 && (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 6,
                  marginTop: 8,
                }}
              >
                {parsedTags.map((tag) => (
                  <span
                    key={tag}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "2px 7px",
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-page)",
                      fontSize: 11,
                      color: "var(--ink-secondary)",
                      borderRadius: 0,
                    }}
                  >
                    <Tag size={10} strokeWidth={1.75} aria-hidden="true" />
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>

          {shelves.length > 0 && (
            <div>
              <div className="control-label">
                <span>Custom Shelves</span>
                <span>{selectedShelfIds.length}</span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              >
                {shelves.map((shelf, idx) => {
                  const checked = selectedShelfIds.includes(shelf.id);
                  return (
                    <label
                      key={shelf.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "8px 10px",
                        borderBottom:
                          idx < shelves.length - 1
                            ? "1px solid var(--border-subtle)"
                            : "none",
                        fontSize: 13,
                        cursor: "pointer",
                        backgroundColor: checked ? "var(--accent-soft)" : "transparent",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedShelfIds((prev) =>
                              prev.includes(shelf.id)
                                ? prev.filter((id) => id !== shelf.id)
                                : [...prev, shelf.id]
                            )
                          }
                        />
                        <span>{shelf.name}</span>
                      </span>
                      <span className="desk-meta">{shelf.bookCount}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div
            style={{
              padding: "8px 10px",
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-page)",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
              fontSize: 11,
              color: "var(--ink-secondary)",
              wordBreak: "break-all",
              borderRadius: 0,
            }}
          >
            {book.sourceId != null
              ? `Linked (${book.sourceLabel ?? "External Folder"}): ${book.relativePath.replace(/^linked\/\d+\//, "")}`
              : `./library/${book.relativePath}`}
          </div>

          {/* Save / Cancel Bar */}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isSaving || isDeleting}
              style={{ flex: 1 }}
            >
              <Save size={14} strokeWidth={1.75} aria-hidden="true" />
              {isSaving ? "Saving..." : "Save Metadata"}
            </button>
            <button
              type="button"
              className="btn"
              onClick={onClose}
              disabled={isSaving || isDeleting}
            >
              Cancel
            </button>
          </div>

          {/* Confirmed Book Removal Section */}
          <div
            style={{
              marginTop: 8,
              paddingTop: 16,
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <div className="control-label">Library Removal</div>

            {!confirmDeleteOpen ? (
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmDeleteOpen(true)}
                disabled={isSaving || isDeleting}
                style={{
                  width: "100%",
                  justifyContent: "flex-start",
                  borderColor: "var(--border-strong)",
                }}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                Remove Book from Library...
              </button>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  padding: 12,
                  border: "1px solid var(--border-strong)",
                  backgroundColor: "var(--bg-page)",
                  borderRadius: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  Confirm removal of "{book.title}"
                </div>

                <p className="desk-meta" style={{ margin: 0, lineHeight: 1.5 }}>
                  Removing deletes the library entry, reading progress,
                  bookmarks, and cached cover thumbnail from SQLite.
                </p>

                {book.sourceId != null ? (
                  <div
                    style={{
                      padding: "8px 10px",
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-surface)",
                      fontSize: 12,
                      color: "var(--ink-secondary)",
                      borderRadius: 0,
                    }}
                  >
                    This book is in a linked external folder. Removing it only
                    clears the Olive Reader entry; your original file on disk
                    will not be deleted.
                  </div>
                ) : (
                  <label
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      padding: "8px 10px",
                      border: "1px solid var(--border-subtle)",
                      backgroundColor: "var(--bg-surface)",
                      fontSize: 12,
                      cursor: "pointer",
                      borderRadius: 0,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={deleteFromDisk}
                      onChange={(e) => setDeleteFromDisk(e.target.checked)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      Also permanently delete{" "}
                      <code>./library/{book.relativePath}</code> from disk (cannot
                      be undone)
                    </span>
                  </label>
                )}

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={isDeleting}
                    onClick={() => void handleConfirmDelete()}
                    style={{
                      flex: 1,
                      backgroundColor: "var(--ink-primary)",
                      borderColor: "var(--ink-primary)",
                      color: "var(--ink-inverse)",
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                    {isDeleting
                      ? "Deleting..."
                      : deleteFromDisk
                        ? "Delete Record & Disk File"
                        : "Remove Library Record"}
                  </button>

                  <button
                    type="button"
                    className="btn"
                    disabled={isDeleting}
                    onClick={() => {
                      setConfirmDeleteOpen(false);
                      setDeleteFromDisk(false);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </form>
      </aside>
    </>
  );
}
