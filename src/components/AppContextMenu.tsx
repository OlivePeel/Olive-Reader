import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  BarChart3,
  BookOpen,
  Bookmark,
  Check,
  ClipboardPaste,
  Copy,
  FolderInput,
  FolderOpen,
  Home,
  Image,
  Info,
  Layers,
  List,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  Search,
  Settings,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  BookListItem,
  CategorySummary,
  ReaderDrawerId,
  SeriesSummary,
  ShelfSummary,
} from "../types/olive";

export type ContextMenuTarget =
  | { kind: "book"; book: BookListItem }
  | { kind: "series"; series: SeriesSummary }
  | { kind: "category"; category: CategorySummary }
  | { kind: "shelf"; shelf: ShelfSummary }
  | {
      kind: "reader";
      selectedText: string;
      mangaImage?: {
        bookId: number;
        entryPath: string;
        pageNumber: number | null;
      };
    }
  | { kind: "input"; element: HTMLInputElement | HTMLTextAreaElement }
  | { kind: "workspace" };

export interface AppContextMenuState {
  x: number;
  y: number;
  target: ContextMenuTarget;
}

export interface AppContextMenuProps {
  menu: AppContextMenuState | null;
  shelves: ShelfSummary[];
  activeShelfId: number | null;
  currentBook: BookListItem | null;
  zenRailAutoHide: boolean;
  onClose: () => void;
  onOpenBook: (book: BookListItem) => void;
  onEditBook: (book: BookListItem) => void;
  getSeriesThumbnailState?: (book: BookListItem) => {
    inPool: boolean;
    poolSize: number;
  } | null;
  onSetBookAsSeriesThumbnail?: (book: BookListItem) => void;
  onSetBookStatus: (book: BookListItem, status: "completed" | "unread") => void;
  onToggleBookShelf: (shelfId: number, bookId: number) => void;
  onOpenNewShelf: () => void;
  onSelectSeries: (series: SeriesSummary) => void;
  onEditSeries: (series: SeriesSummary) => void;
  onSetSeriesStatus: (series: SeriesSummary, status: "completed" | "unread") => void;
  onAddSeriesToShelf: (shelfId: number, seriesId: number) => void;
  onSelectShelf: (shelfId: number) => void;
  onManageShelfBooks: (shelf: ShelfSummary) => void;
  onRequestDeleteShelf: (shelf: ShelfSummary) => void;
  onSelectCategory: (categorySlug: string) => void;
  onEditCategory: (category: CategorySummary) => void;
  onImportIntoCategory: (category: CategorySummary) => void;
  onRequestDeleteCategory: (category: CategorySummary) => void;
  onReaderOpenDrawer: (drawer: ReaderDrawerId) => void;
  onReaderToggleZenRail: () => void;
  onCopyMangaImage: (
    bookId: number,
    entryPath: string,
    pageNumber: number | null
  ) => void;
  onBackToMenu: () => void;
  onOpenImport: () => void;
  onScanLibrary: () => void;
  onOpenLibraryFolder: () => void;
  onOpenStats: () => void;
  onOpenSettings: () => void;
}

function isReflowableBook(book: BookListItem | null): boolean {
  if (!book) return false;
  return ["epub", "txt", "md", "markdown"].includes(book.format.toLowerCase());
}

function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set) {
    descriptor.set.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

export function AppContextMenu({
  menu,
  shelves,
  activeShelfId,
  currentBook,
  zenRailAutoHide,
  onClose,
  onOpenBook,
  onEditBook,
  getSeriesThumbnailState,
  onSetBookAsSeriesThumbnail,
  onSetBookStatus,
  onToggleBookShelf,
  onOpenNewShelf,
  onSelectSeries,
  onEditSeries,
  onSetSeriesStatus,
  onAddSeriesToShelf,
  onSelectShelf,
  onManageShelfBooks,
  onRequestDeleteShelf,
  onSelectCategory,
  onEditCategory,
  onImportIntoCategory,
  onRequestDeleteCategory,
  onReaderOpenDrawer,
  onReaderToggleZenRail,
  onCopyMangaImage,
  onBackToMenu,
  onOpenImport,
  onScanLibrary,
  onOpenLibraryFolder,
  onOpenStats,
  onOpenSettings,
}: AppContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: 0,
    top: 0,
  });

  // Open/close top-layer popover and clamp coordinates inside viewport in a single layout pass.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;

    const hasPopover = typeof el.showPopover === "function";
    if (menu) {
      if (hasPopover) {
        try {
          if (!el.matches(":popover-open")) {
            el.showPopover();
          }
        } catch {
          // Ignore invalid state errors if already open.
        }
      }
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
      const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
      const nextLeft = Math.min(Math.max(pad, menu.x), maxLeft);
      const nextTop = Math.min(Math.max(pad, menu.y), maxTop);
      setCoords({ left: nextLeft, top: nextTop });
      const raf = requestAnimationFrame(() => {
        const firstBtn = el.querySelector<HTMLButtonElement>(
          "button.app-context-item:not(:disabled)"
        );
        firstBtn?.focus();
      });
      return () => cancelAnimationFrame(raf);
    } else if (hasPopover) {
      try {
        if (el.matches(":popover-open")) {
          el.hidePopover();
        }
      } catch {
        // Ignore if already hidden.
      }
    }
  }, [menu]);

  // Dismiss on window resize, scroll outside menu, or fallback outside pointerdown/Escape.
  useEffect(() => {
    if (!menu) return;
    const handleResize = () => onClose();
    const handleScroll = (event: Event) => {
      if (menuRef.current && menuRef.current.contains(event.target as Node)) {
        return;
      }
      onClose();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const el = menuRef.current;
      if (!el) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        const items = Array.from(
          el.querySelectorAll<HTMLButtonElement>("button.app-context-item:not(:disabled)")
        );
        if (items.length === 0) return;
        event.preventDefault();
        const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (event.key === "ArrowDown") {
          nextIdx = currentIdx < items.length - 1 ? currentIdx + 1 : 0;
        } else if (event.key === "ArrowUp") {
          nextIdx = currentIdx > 0 ? currentIdx - 1 : items.length - 1;
        } else if (event.key === "End") {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus();
      }
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menu, onClose]);

  const run = (fn: () => void) => {
    onClose();
    fn();
  };

  const renderContent = () => {
    if (!menu) return null;
    const { target } = menu;

    if (target.kind === "book") {
      const { book } = target;
      const activeShelf =
        activeShelfId !== null
          ? shelves.find((s) => s.id === activeShelfId) ?? null
          : null;
      const isInActiveShelf =
        activeShelf !== null && (activeShelf.bookIds ?? []).includes(book.id);
      const isCompleted = book.readingStatus === "completed";
      const hasProgress = book.progressPercent > 0 || isCompleted;

      return (
        <>
          <div className="app-context-header">
            <div className="app-context-title">{book.title}</div>
            <div className="app-context-meta">
              {book.format.toUpperCase()} /{" "}
              {isCompleted
                ? "Read"
                : book.progressPercent > 0
                  ? `${Math.round(book.progressPercent)}% read`
                  : "Unread"}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onOpenBook(book))}
          >
            <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {book.progressPercent > 0 && !isCompleted
                ? "Continue Reading"
                : "Open Book"}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onEditBook(book))}
          >
            <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Edit Details & Cover</span>
          </button>

          {book.seriesName && onSetBookAsSeriesThumbnail && (() => {
            const thumbState = getSeriesThumbnailState?.(book) ?? null;
            const label = thumbState?.inPool
              ? "Remove from Series Thumbnails"
              : thumbState && thumbState.poolSize > 0
                ? "Add to Series Thumbnails"
                : "Use as Series Thumbnail";
            return (
              <button
                type="button"
                role="menuitem"
                className="app-context-item"
                onClick={() => run(() => onSetBookAsSeriesThumbnail(book))}
              >
                <Image size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })()}

          {!isCompleted && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(() => onSetBookStatus(book, "completed"))}
            >
              <Check size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Mark as Read</span>
            </button>
          )}

          {hasProgress && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(() => onSetBookStatus(book, "unread"))}
            >
              <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Mark as Unread</span>
            </button>
          )}

          <div className="app-context-divider" role="separator" />
          <div className="app-context-section-label">Custom Shelves</div>

          {isInActiveShelf && activeShelf && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item is-danger"
              onClick={() =>
                run(() => onToggleBookShelf(activeShelf.id, book.id))
              }
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Remove from &ldquo;{activeShelf.name}&rdquo;</span>
            </button>
          )}

          {shelves.map((shelf) => {
            const onShelf = (shelf.bookIds ?? []).includes(book.id);
            return (
              <button
                key={shelf.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={onShelf}
                className="app-context-item"
                onClick={() => run(() => onToggleBookShelf(shelf.id, book.id))}
              >
                {onShelf ? (
                  <Check size={14} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span className="app-context-item-label">{shelf.name}</span>
              </button>
            );
          })}

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(onOpenNewShelf)}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>New Custom Shelf...</span>
          </button>
        </>
      );
    }

    if (target.kind === "series") {
      const { series } = target;
      const allCompleted =
        series.bookCount > 0 && series.completedCount >= series.bookCount;
      const hasAnyProgress =
        series.completedCount > 0 || series.averageProgress > 0;
      return (
        <>
          <div className="app-context-header">
            <div className="app-context-title">{series.name}</div>
            <div className="app-context-meta">
              {series.categoryName} / {series.bookCount}{" "}
              {series.bookCount === 1 ? "volume" : "volumes"}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onSelectSeries(series))}
          >
            <Layers size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Open Series</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onEditSeries(series))}
          >
            <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Edit Series &amp; All Volumes...</span>
          </button>

          {!allCompleted && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(() => onSetSeriesStatus(series, "completed"))}
            >
              <Check size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Mark All as Read</span>
            </button>
          )}

          {hasAnyProgress && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(() => onSetSeriesStatus(series, "unread"))}
            >
              <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Mark All as Unread</span>
            </button>
          )}

          <div className="app-context-divider" role="separator" />
          <div className="app-context-section-label">Custom Shelves</div>

          {shelves.length === 0 ? (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(onOpenNewShelf)}
            >
              <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>New Custom Shelf...</span>
            </button>
          ) : (
            shelves.map((shelf) => (
              <button
                key={shelf.id}
                type="button"
                role="menuitem"
                className="app-context-item"
                onClick={() =>
                  run(() => onAddSeriesToShelf(shelf.id, series.id))
                }
              >
                <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
                <span className="app-context-item-label">
                  Add All Volumes to &ldquo;{shelf.name}&rdquo;
                </span>
              </button>
            ))
          )}
        </>
      );
    }

    if (target.kind === "category") {
      const { category } = target;
      return (
        <>
          <div className="app-context-header">
            <div className="app-context-title">{category.name}</div>
            <div className="app-context-meta">
              {category.bookCount}{" "}
              {category.bookCount === 1 ? "book" : "books"} /{" "}
              {category.isDefault ? "Default Folder" : "Custom Folder"}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onSelectCategory(category.slug))}
          >
            <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Open Folder</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onImportIntoCategory(category))}
          >
            <FolderInput size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Import Books Here...</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onEditCategory(category))}
          >
            <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Edit Name & Icon...</span>
          </button>

          {!category.isDefault && (
            <>
              <div className="app-context-divider" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="app-context-item is-danger"
                onClick={() => run(() => onRequestDeleteCategory(category))}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>Delete Library Folder</span>
              </button>
            </>
          )}
        </>
      );
    }

    if (target.kind === "shelf") {
      const { shelf } = target;
      return (
        <>
          <div className="app-context-header">
            <div className="app-context-title">{shelf.name}</div>
            <div className="app-context-meta">
              {shelf.bookCount} {shelf.bookCount === 1 ? "book" : "books"}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onSelectShelf(shelf.id))}
          >
            <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Open Shelf</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onManageShelfBooks(shelf))}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Add / Manage Books...</span>
          </button>

          <div className="app-context-divider" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="app-context-item is-danger"
            onClick={() => run(() => onRequestDeleteShelf(shelf))}
          >
            <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Delete Shelf</span>
          </button>
        </>
      );
    }

    if (target.kind === "reader") {
      const showSearch = isReflowableBook(currentBook);
      return (
        <>
          {currentBook && (
            <div className="app-context-header">
              <div className="app-context-title">{currentBook.title}</div>
              <div className="app-context-meta">
                {currentBook.format.toUpperCase()}
              </div>
            </div>
          )}

          {target.mangaImage && (
            <>
              <button
                type="button"
                role="menuitem"
                className="app-context-item"
                onClick={() => {
                  const img = target.mangaImage!;
                  run(() =>
                    onCopyMangaImage(img.bookId, img.entryPath, img.pageNumber)
                  );
                }}
              >
                <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>
                  {target.mangaImage.pageNumber !== null
                    ? `Copy Image (Page ${target.mangaImage.pageNumber})`
                    : "Copy Image"}
                </span>
              </button>
              <div className="app-context-divider" role="separator" />
            </>
          )}

          {target.selectedText && (
            <>
              <button
                type="button"
                role="menuitem"
                className="app-context-item"
                onClick={() =>
                  run(() => {
                    void navigator.clipboard
                      .writeText(target.selectedText)
                      .catch(() => {});
                  })
                }
              >
                <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>Copy Selected Text</span>
              </button>
              <div className="app-context-divider" role="separator" />
            </>
          )}

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onReaderOpenDrawer("toc"))}
          >
            <List size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Table of Contents</span>
          </button>

          {showSearch && (
            <button
              type="button"
              role="menuitem"
              className="app-context-item"
              onClick={() => run(() => onReaderOpenDrawer("search"))}
            >
              <Search size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Search in Book</span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onReaderOpenDrawer("annotations"))}
          >
            <Bookmark size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Bookmarks</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onReaderOpenDrawer("appearance"))}
          >
            <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Appearance & Layout</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(() => onReaderOpenDrawer("info"))}
          >
            <Info size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Book Info</span>
          </button>

          <div className="app-context-divider" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(onReaderToggleZenRail)}
          >
            <PanelLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {zenRailAutoHide ? "Show Left Bar" : "Hide Left Bar"}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() => run(onBackToMenu)}
          >
            <Home size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Back to Library</span>
          </button>
        </>
      );
    }

    if (target.kind === "input") {
      const el = target.element;
      const supportsSelectionRange =
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && el.selectionStart !== null);
      const start = supportsSelectionRange ? (el.selectionStart ?? 0) : 0;
      const end = supportsSelectionRange ? (el.selectionEnd ?? 0) : el.value.length;
      const hasSelection = supportsSelectionRange ? end > start : el.value.length > 0;
      const editable = !el.readOnly && !el.disabled;

      return (
        <>
          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            disabled={!hasSelection || !editable}
            onClick={() =>
              run(() => {
                const selected = el.value.slice(start, end);
                void navigator.clipboard.writeText(selected).catch(() => {});
                const next = supportsSelectionRange
                  ? el.value.slice(0, start) + el.value.slice(end)
                  : "";
                setNativeInputValue(el, next);
                el.focus();
                if (supportsSelectionRange) {
                  el.setSelectionRange(start, start);
                }
              })
            }
          >
            <Scissors size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Cut</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            disabled={!hasSelection}
            onClick={() =>
              run(() => {
                const selected = el.value.slice(start, end);
                void navigator.clipboard.writeText(selected).catch(() => {});
                el.focus();
              })
            }
          >
            <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Copy</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            disabled={!editable}
            onClick={() =>
              run(() => {
                void navigator.clipboard
                  .readText()
                  .then((text) => {
                    if (!text) return;
                    const next = supportsSelectionRange
                      ? el.value.slice(0, start) + text + el.value.slice(end)
                      : text.trim();
                    setNativeInputValue(el, next);
                    el.focus();
                    if (supportsSelectionRange) {
                      const caret = start + text.length;
                      el.setSelectionRange(caret, caret);
                    }
                  })
                  .catch(() => {});
              })
            }
          >
            <ClipboardPaste size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Paste</span>
          </button>

          <div className="app-context-divider" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="app-context-item"
            onClick={() =>
              run(() => {
                el.focus();
                el.select();
              })
            }
          >
            <Check size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Select All</span>
          </button>
        </>
      );
    }

    // Default workspace context menu
    return (
      <>
        <button
          type="button"
          role="menuitem"
          className="app-context-item"
          onClick={() => run(onOpenImport)}
        >
          <FolderInput size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Import Books or Folders</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="app-context-item"
          onClick={() => run(onScanLibrary)}
        >
          <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Rescan Library</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="app-context-item"
          onClick={() => run(onOpenLibraryFolder)}
        >
          <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Open Library Folder</span>
        </button>

        <div className="app-context-divider" role="separator" />

        <button
          type="button"
          role="menuitem"
          className="app-context-item"
          onClick={() => run(onOpenStats)}
        >
          <BarChart3 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Reading Stats</span>
        </button>

        <button
          type="button"
          role="menuitem"
          className="app-context-item"
          onClick={() => run(onOpenSettings)}
        >
          <Settings size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Settings</span>
        </button>
      </>
    );
  };

  return (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label="Olive Reader actions"
      {...({ popover: "auto" } as Record<string, string>)}
      className={`app-context-menu${menu ? " is-open" : ""}`}
      style={{ left: coords.left, top: coords.top }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onToggle={(e) => {
        const nativeEvt = e.nativeEvent as Event & { newState?: string };
        if (nativeEvt.newState === "closed" && menu) {
          onClose();
        }
      }}
    >
      {renderContent()}
    </div>
  );
}
