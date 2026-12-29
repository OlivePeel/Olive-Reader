import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Bookmark, Check, Search, X } from "lucide-react";
import { getBookCoverUrl, listBooks, setShelfBooks } from "../lib/ipc";
import type { BookListItem, ShelfSummary } from "../types/olive";

export interface ManageShelfBooksModalProps {
  shelf: ShelfSummary | null;
  coverVersion?: number;
  onClose: () => void;
  onSaved: () => void;
}

export function ManageShelfBooksModal({
  shelf,
  coverVersion,
  onClose,
  onSaved,
}: ManageShelfBooksModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const [allBooks, setAllBooks] = useState<BookListItem[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (shelf) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [shelf]);

  useEffect(() => {
    if (!shelf) return;
    let active = true;
    setSelectedIds(new Set(shelf.bookIds ?? []));
    setQuery("");
    setCategoryFilter("all");
    setErrorMsg(null);
    setFailedThumbIds({});
    setSaving(false);
    setLoading(true);

    listBooks({ sort: "title", limit: 2000 })
      .then((items) => {
        if (active) setAllBooks(items);
      })
      .catch((err) => {
        if (active) setErrorMsg(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [shelf]);

  const categoryOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of allBooks) {
      if (!map.has(b.categorySlug)) {
        map.set(b.categorySlug, b.categoryName);
      }
    }
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [allBooks]);

  const filteredBooks = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allBooks.filter((b) => {
      if (categoryFilter !== "all" && b.categorySlug !== categoryFilter) {
        return false;
      }
      if (!needle) return true;
      return (
        b.title.toLowerCase().includes(needle) ||
        (b.author ?? "").toLowerCase().includes(needle) ||
        (b.seriesName ?? "").toLowerCase().includes(needle) ||
        b.categoryName.toLowerCase().includes(needle)
      );
    });
  }, [allBooks, categoryFilter, query]);

  const toggleId = (bookId: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(bookId)) next.delete(bookId);
      else next.add(bookId);
      return next;
    });
  };

  const selectAllShown = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const b of filteredBooks) next.add(b.id);
      return next;
    });
  };

  const clearShown = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const b of filteredBooks) next.delete(b.id);
      return next;
    });
  };

  const handleSave = async () => {
    if (!shelf) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await setShelfBooks(shelf.id, Array.from(selectedIds));
      onSaved();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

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
        if (shelf && !saving) {
          onClose();
        }
      }}
    >
      <header className="progress-modal-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bookmark size={17} strokeWidth={1.75} aria-hidden="true" />
            <h1 id={titleId} className="progress-modal-title">
              Manage Shelf: {shelf?.name ?? ""}
            </h1>
          </div>
          <p className="progress-modal-subtitle">
            Check the books and volumes you want on this shelf. Your files stay in
            their original library folders.
          </p>
        </div>

        <button
          type="button"
          className="btn btn-icon btn-ghost"
          aria-label="Close manage shelf dialog"
          disabled={saving}
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          padding: "12px 20px",
          borderBottom: "1px solid var(--border-subtle)",
          backgroundColor: "var(--bg-rail)",
          flexShrink: 0,
        }}
      >
        <div className="search-field" style={{ maxWidth: "none", minWidth: 180 }}>
          <Search
            size={14}
            strokeWidth={1.75}
            className="search-field-icon"
            aria-hidden="true"
          />
          <input
            type="search"
            className="search-input"
            style={{ height: 32 }}
            placeholder="Filter books by title, series, or author..."
            aria-label="Filter books for shelf"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <select
          className="select-field"
          style={{ height: 32, fontSize: 12 }}
          aria-label="Filter by library folder"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
        >
          <option value="all">All Folders</option>
          {categoryOptions.map(([slug, name]) => (
            <option key={slug} value={slug}>
              {name}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn"
          style={{ height: 32, fontSize: 12 }}
          disabled={saving || filteredBooks.length === 0}
          onClick={selectAllShown}
        >
          Select Shown
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ height: 32, fontSize: 12 }}
          disabled={saving || filteredBooks.length === 0}
          onClick={clearShown}
        >
          Clear Shown
        </button>
      </div>

      <div className="progress-modal-body olive-scroll" style={{ padding: "12px 20px" }}>
        {errorMsg && (
          <div
            role="alert"
            style={{
              padding: "9px 12px",
              border: "1px solid var(--border-strong)",
              backgroundColor: "var(--bg-page)",
              fontSize: 12,
              borderRadius: 0,
            }}
          >
            {errorMsg}
          </div>
        )}

        {loading ? (
          <p className="desk-meta">Loading library books...</p>
        ) : filteredBooks.length === 0 ? (
          <p className="desk-meta">No books match your filter.</p>
        ) : (
          <div
            style={{
              border: "1px solid var(--border-subtle)",
              backgroundColor: "var(--bg-page)",
              borderRadius: 0,
            }}
          >
            {filteredBooks.map((book) => {
              const checked = selectedIds.has(book.id);
              const showThumb = book.hasCover && !failedThumbIds[book.id];
              return (
                <label
                  key={book.id}
                  className={`shelf-picker-row${checked ? " is-selected" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={saving}
                    onChange={() => toggleId(book.id)}
                  />
                  <div className="shelf-picker-thumb">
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
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
                    <span
                      style={{
                        fontFamily: "var(--font-serif)",
                        fontSize: 14,
                        fontWeight: 600,
                        color: "var(--ink-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {book.title}
                    </span>
                    <span className="desk-meta">
                      {book.seriesName ? `${book.seriesName} / ` : ""}
                      {book.categoryName} / {book.format.toUpperCase()}
                    </span>
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </div>

      <footer className="progress-modal-footer">
        <span className="desk-meta">
          {selectedIds.size} {selectedIds.size === 1 ? "book" : "books"} selected
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="btn"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || loading}
            onClick={() => void handleSave()}
          >
            <Check size={14} strokeWidth={1.75} aria-hidden="true" />
            {saving ? "Saving..." : "Save Shelf"}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
