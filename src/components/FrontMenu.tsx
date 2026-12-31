import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import {
  BarChart3,
  BookOpen,
  Bookmark,
  Clock,
  FolderInput,
  FolderOpen,
  Grid,
  Layers,
  Library,
  Link2,
  List,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Trash2,
} from "lucide-react";
import { CategoryIcon } from "../lib/categoryIcons";
import { formatFileSize, getBookCoverUrl } from "../lib/ipc";
import { pickSeriesThumbnailForLoad } from "../lib/seriesThumbnail";
import {
  LIBRARY_CARD_SIZE_OPTIONS,
  type AniListAccountStatusDto,
  type AppSettings,
  type BookListItem,
  type CategorySummary,
  type LibraryCardSize,
  type PortableFolderTarget,
  PortablePathsDto,
  ScanSummary,
  SeriesSummary,
  ShelfSummary,
  SortMode,
  type SuwayomiBatchDownloadResult,
  type SuwayomiDownloadQueueSnapshot,
  ViewMode,
} from "../types/olive";
import type { ContextMenuTarget } from "./AppContextMenu";
import { SeriesView } from "./SeriesView";
import { SuwayomiView } from "./SuwayomiView";

interface FrontMenuProps {
  paths: PortablePathsDto | null;
  categories: CategorySummary[];
  books: BookListItem[];
  continueReadingBooks: BookListItem[];
  lastActiveBook: BookListItem | null;
  seriesList: SeriesSummary[];
  shelves: ShelfSummary[];
  activeCategory: string;
  activeShelfId: number | null;
  selectedSeries: SeriesSummary | null;
  searchQuery: string;
  searchShortcutLabel?: string;
  sortMode: SortMode;
  viewMode: ViewMode;
  libraryCardSize: LibraryCardSize;
  isScanning: boolean;
  isInitialLoading?: boolean;
  lastScan: ScanSummary | null;
  coverVersion: number;
  seriesDataVersion?: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectCategory: (slug: string) => void;
  onSelectShelf: (shelfId: number | null) => void;
  onCreateShelf: (name: string) => Promise<void>;
  onDeleteShelf: (shelfId: number) => Promise<void>;
  onRequestDeleteShelf: (shelf: ShelfSummary) => void;
  onManageShelfBooks: (shelf: ShelfSummary) => void;
  onAddBookToShelf: (shelfId: number, bookId: number) => Promise<void>;
  onOpenContextMenu: (
    event: ReactMouseEvent,
    target: ContextMenuTarget
  ) => void;
  focusNewShelfTrigger?: number;
  onSelectSeries: (series: SeriesSummary | null) => void;
  onSearchChange: (value: string) => void;
  onSortChange: (sort: SortMode) => void;
  onViewModeChange: (mode: ViewMode) => void;
  onLibraryCardSizeChange: (size: LibraryCardSize) => void;
  onScanLibrary: () => void;
  onOpenImport: (initialPaths?: string[], preferredCategoryFolder?: string) => void;
  suwayomiOpen: boolean;
  suwayomiQueue: SuwayomiDownloadQueueSnapshot | null;
  anilistStatus?: AniListAccountStatusDto | null;
  settings: AppSettings;
  onOpenSuwayomi: () => void;
  onCloseSuwayomi: () => void;
  onOpenAniList?: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onSuwayomiDownloaded: (result: SuwayomiBatchDownloadResult) => void;
  onCreateCategory: () => void;
  onEditCategory: (category: CategorySummary) => void;
  onRequestDeleteCategory: (category: CategorySummary) => void;
  onSeriesProgressUpdated?: () => void;
  onEditSeries?: (series: SeriesSummary) => void;
  onEditBook: (book: BookListItem) => void;
  onOpenStats: () => void;
  onOpenFolder: (target: PortableFolderTarget) => void;
  onOpenSettings: () => void;
  onOpenBook: (book: BookListItem | null) => void;
}

export function FrontMenu({
  paths,
  categories,
  books,
  continueReadingBooks,
  lastActiveBook,
  seriesList,
  shelves,
  activeCategory,
  activeShelfId,
  selectedSeries,
  searchQuery,
  searchShortcutLabel = "Ctrl+F",
  sortMode,
  viewMode,
  libraryCardSize,
  isScanning,
  isInitialLoading = false,
  lastScan,
  coverVersion,
  seriesDataVersion,
  searchInputRef,
  onSelectCategory,
  onSelectShelf,
  onCreateShelf,
  onDeleteShelf,
  onRequestDeleteShelf,
  onManageShelfBooks,
  onAddBookToShelf,
  onOpenContextMenu,
  focusNewShelfTrigger,
  onSelectSeries,
  onSearchChange,
  onSortChange,
  onViewModeChange,
  onLibraryCardSizeChange,
  onScanLibrary,
  onOpenImport,
  suwayomiOpen,
  suwayomiQueue,
  anilistStatus,
  settings,
  onOpenSuwayomi,
  onCloseSuwayomi,
  onOpenAniList,
  onUpdateSettings,
  onSuwayomiDownloaded,
  onCreateCategory,
  onEditCategory,
  onRequestDeleteCategory,
  onSeriesProgressUpdated,
  onEditSeries,
  onEditBook,
  onOpenStats,
  onOpenFolder,
  onOpenSettings,
  onOpenBook,
}: FrontMenuProps) {
  const [failedCoverIds, setFailedCoverIds] = useState<Record<number, boolean>>(
    {}
  );
  const [addingShelf, setAddingShelf] = useState(false);
  const [newShelfName, setNewShelfName] = useState("");
  const [creatingShelf, setCreatingShelf] = useState(false);
  const [shelfError, setShelfError] = useState<string | null>(null);
  const [confirmDeleteShelfId, setConfirmDeleteShelfId] = useState<number | null>(
    null
  );
  const [deletingShelfId, setDeletingShelfId] = useState<number | null>(null);
  const [dropTargetShelfId, setDropTargetShelfId] = useState<number | null>(null);
  const newShelfInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!focusNewShelfTrigger) return;
    setAddingShelf(true);
    requestAnimationFrame(() => newShelfInputRef.current?.focus());
  }, [focusNewShelfTrigger]);

  const handleConfirmDeleteShelf = async (shelfId: number) => {
    setDeletingShelfId(shelfId);
    try {
      await onDeleteShelf(shelfId);
      setConfirmDeleteShelfId(null);
    } finally {
      setDeletingShelfId(null);
    }
  };

  const handleBookDragStart = (
    event: ReactDragEvent,
    book: BookListItem
  ) => {
    event.dataTransfer.setData("application/x-olive-book-id", String(book.id));
    event.dataTransfer.effectAllowed = "copy";
  };

  const handleShelfDragOver = (event: ReactDragEvent, shelfId: number) => {
    if (!Array.from(event.dataTransfer.types).includes("application/x-olive-book-id")) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (dropTargetShelfId !== shelfId) {
      setDropTargetShelfId(shelfId);
    }
  };

  const handleShelfDrop = (event: ReactDragEvent, shelfId: number) => {
    const raw = event.dataTransfer.getData("application/x-olive-book-id");
    setDropTargetShelfId(null);
    if (!raw) return;
    event.preventDefault();
    event.stopPropagation();
    const bookId = Number.parseInt(raw, 10);
    if (Number.isFinite(bookId) && bookId > 0) {
      void onAddBookToShelf(shelfId, bookId);
    }
  };

  // Reset failed-cover cache whenever covers are updated or rescanned.
  useEffect(() => {
    setFailedCoverIds({});
  }, [coverVersion, lastScan]);

  // Pick a rotating cover for each multi-thumbnail series whenever seriesList reloads.
  const pickedSeriesCovers = useMemo(() => {
    const map: Record<number, number | null> = {};
    for (const s of seriesList) {
      map[s.id] = pickSeriesThumbnailForLoad(s);
    }
    return map;
  }, [seriesList]);

  const sortedSeriesList = useMemo(() => {
    const compareNames = (a: SeriesSummary, b: SeriesSummary) =>
      a.name.localeCompare(b.name, undefined, {
        numeric: true,
        sensitivity: "base",
      });

    const compareDescDate = (
      aDate: string | null | undefined,
      bDate: string | null | undefined
    ) => {
      const aHas = Boolean(aDate && aDate.trim());
      const bHas = Boolean(bDate && bDate.trim());
      if (aHas && bHas) {
        if (aDate === bDate) return 0;
        return (bDate as string).localeCompare(aDate as string);
      }
      if (aHas) return -1;
      if (bHas) return 1;
      return 0;
    };

    const copy = [...seriesList];
    copy.sort((a, b) => {
      if (sortMode === "recent-read") {
        const diff = compareDescDate(a.lastReadAt, b.lastReadAt);
        return diff !== 0 ? diff : compareNames(a, b);
      }
      if (sortMode === "recent-added") {
        const diff = compareDescDate(a.lastAddedAt, b.lastAddedAt);
        return diff !== 0 ? diff : compareNames(a, b);
      }
      return compareNames(a, b);
    });
    return copy;
  }, [seriesList, sortMode]);

  const markCoverFailed = (bookId: number) => {
    setFailedCoverIds((prev) =>
      prev[bookId] ? prev : { ...prev, [bookId]: true }
    );
  };

  const totalCount = categories.reduce((sum, c) => sum + c.bookCount, 0);
  const continueItems = continueReadingBooks;

  const activeShelf =
    activeShelfId !== null
      ? shelves.find((s) => s.id === activeShelfId) ?? null
      : null;

  const activeCategoryLabel = activeShelf
    ? activeShelf.name
    : activeCategory === "all"
      ? "All Items"
      : activeCategory === "continue"
        ? "Continue Reading"
        : categories.find((c) => c.slug === activeCategory)?.name ?? "Library";

  const showOnboardingEmpty =
    !isInitialLoading &&
    !selectedSeries &&
    books.length === 0 &&
    !searchQuery.trim() &&
    activeShelfId === null &&
    activeCategory === "all";

  const showSeriesStrip =
    !selectedSeries &&
    seriesList.length > 0 &&
    !searchQuery.trim() &&
    activeShelfId === null &&
    activeCategory !== "continue";

  const handleShelfSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const clean = newShelfName.trim();
    if (!clean || creatingShelf) return;
    setCreatingShelf(true);
    setShelfError(null);
    try {
      await onCreateShelf(clean);
      setNewShelfName("");
      setAddingShelf(false);
    } catch (err) {
      setShelfError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingShelf(false);
    }
  };

  return (
    <div className="desk-layout">
      <aside className="desk-rail" aria-label="Library categories">
        <div className="desk-brand">
          <div className="desk-brand-mark" aria-hidden="true">
            <BookOpen size={16} strokeWidth={2} />
          </div>
          <div className="desk-brand-text">
            <span className="desk-brand-title">Olive Reader</span>
          </div>
        </div>

        <nav className="desk-rail-scroll olive-scroll">
          <div className="rail-section-label">Study Desk</div>
          <button
            type="button"
            className={`rail-item ${
              activeShelfId === null &&
              activeCategory === "all" &&
              !selectedSeries &&
              !suwayomiOpen
                ? "is-active"
                : ""
            }`}
            onClick={() => {
              onCloseSuwayomi();
              onSelectSeries(null);
              onSelectShelf(null);
              onSelectCategory("all");
            }}
          >
            <span className="rail-item-left">
              <Library size={15} strokeWidth={1.75} aria-hidden="true" />
              <span className="rail-item-label">All Items</span>
            </span>
            <span className="rail-item-count">{totalCount}</span>
          </button>

          <button
            type="button"
            className={`rail-item ${
              activeShelfId === null &&
              activeCategory === "continue" &&
              !selectedSeries &&
              !suwayomiOpen
                ? "is-active"
                : ""
            }`}
            onClick={() => {
              onCloseSuwayomi();
              onSelectSeries(null);
              onSelectShelf(null);
              onSelectCategory("continue");
            }}
          >
            <span className="rail-item-left">
              <Clock size={15} strokeWidth={1.75} aria-hidden="true" />
              <span className="rail-item-label">Continue Reading</span>
            </span>
            <span className="rail-item-count">{continueItems.length}</span>
          </button>

          <button
            type="button"
            className={`rail-item ${suwayomiOpen ? "is-active" : ""}`}
            onClick={() => {
              onSelectSeries(null);
              onOpenSuwayomi();
            }}
          >
            <span className="rail-item-left">
              <Server size={15} strokeWidth={1.75} aria-hidden="true" />
              <span className="rail-item-label">Suwayomi</span>
            </span>
            {suwayomiQueue && suwayomiQueue.isScanning ? (
              <span className="rail-item-count" title="Auto-rescanning library">
                Scan
              </span>
            ) : suwayomiQueue &&
              suwayomiQueue.activeCount + suwayomiQueue.queuedCount > 0 ? (
              <span
                className="rail-item-count"
                title={`${suwayomiQueue.activeCount + suwayomiQueue.queuedCount} download(s) active or queued`}
              >
                {suwayomiQueue.activeCount + suwayomiQueue.queuedCount}
              </span>
            ) : null}
          </button>

          {onOpenAniList && (
            <button
              type="button"
              className="rail-item"
              onClick={onOpenAniList}
              title={
                anilistStatus?.connected
                  ? `AniList connected as ${anilistStatus.viewerName ?? "user"}`
                  : "Sign in to AniList and manage tracked series"
              }
            >
              <span className="rail-item-left">
                <Link2 size={15} strokeWidth={1.75} aria-hidden="true" />
                <span className="rail-item-label">AniList</span>
              </span>
              <span className="rail-item-count">
                {anilistStatus?.connected ? "Linked" : "Sign in"}
              </span>
            </button>
          )}

          <div className="rail-section">
            <div className="rail-section-head">
              <span className="rail-section-label">Library Folders</span>
              <button
                type="button"
                className="rail-mini-btn"
                title="Create Library Folder"
                aria-label="Create library folder"
                onClick={onCreateCategory}
              >
                <Plus size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
            {categories.map((cat) => {
            const isActive =
              activeShelfId === null &&
              activeCategory === cat.slug &&
              !selectedSeries &&
              !suwayomiOpen;
            return (
              <div
                key={cat.id}
                className={`rail-shelf-row${isActive ? " is-active" : ""}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenContextMenu(e, { kind: "category", category: cat });
                }}
              >
                <button
                  type="button"
                  className="rail-shelf-select"
                  title={cat.name}
                  onClick={() => {
                    onCloseSuwayomi();
                    onSelectSeries(null);
                    onSelectShelf(null);
                    onSelectCategory(cat.slug);
                  }}
                >
                  <span className="rail-item-left">
                    <CategoryIcon icon={cat.icon} kind={cat.kind} size={15} />
                    <span className="rail-item-label">{cat.name}</span>
                  </span>
                  <span className="rail-item-count">{cat.bookCount}</span>
                </button>
                <div className="rail-folder-actions">
                  <button
                    type="button"
                    className="rail-shelf-delete-btn"
                    style={{ marginRight: 0 }}
                    title={`Edit "${cat.name}"`}
                    aria-label={`Edit library folder ${cat.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditCategory(cat);
                    }}
                  >
                    <Pencil size={11} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  {!cat.isDefault && (
                    <button
                      type="button"
                      className="rail-shelf-delete-btn"
                      style={{ marginRight: 0 }}
                      title={`Delete "${cat.name}"`}
                      aria-label={`Delete library folder ${cat.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestDeleteCategory(cat);
                      }}
                    >
                      <Trash2 size={11} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          </div>

          <div className={`rail-section${addingShelf ? " is-open" : ""}`}>
            <div className="rail-section-head">
              <span className="rail-section-label">Custom Shelves</span>
              <button
                type="button"
                className="rail-mini-btn"
                title="Create Custom Shelf"
                aria-label="Create custom shelf"
                onClick={() => setAddingShelf((prev) => !prev)}
              >
                <Plus size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>

          {addingShelf && (
            <>
              <form
                className="shelf-add-form"
                onSubmit={(e) => void handleShelfSubmit(e)}
              >
                <input
                  ref={newShelfInputRef}
                  type="text"
                  className="shelf-add-input"
                  placeholder="Shelf name..."
                  aria-label="New shelf name"
                  value={newShelfName}
                  onChange={(e) => {
                    setNewShelfName(e.target.value);
                    if (shelfError) setShelfError(null);
                  }}
                  autoFocus
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  style={{ height: 28, padding: "0 8px", fontSize: 11 }}
                  disabled={creatingShelf || !newShelfName.trim()}
                >
                  Add
                </button>
              </form>
              {shelfError && (
                <div
                  className="desk-meta"
                  role="alert"
                  style={{ margin: "0 14px 6px", fontSize: 11 }}
                >
                  {shelfError}
                </div>
              )}
            </>
          )}

          {shelves.length === 0 ? (
            <div className="rail-muted-note">
              Click + above to create a custom collection shelf.
            </div>
          ) : (
            shelves.map((shelf) => {
              const isConfirming = confirmDeleteShelfId === shelf.id;
              const isDropTarget = dropTargetShelfId === shelf.id;
              return (
                <div key={shelf.id} className="rail-shelf-group">
                  <div
                    className={`rail-shelf-row${
                      activeShelfId === shelf.id && !selectedSeries && !suwayomiOpen
                        ? " is-active"
                        : ""
                    }${isDropTarget ? " is-drop-target" : ""}`}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onOpenContextMenu(e, { kind: "shelf", shelf });
                    }}
                    onDragOver={(e) => handleShelfDragOver(e, shelf.id)}
                    onDragLeave={() => {
                      if (dropTargetShelfId === shelf.id) {
                        setDropTargetShelfId(null);
                      }
                    }}
                    onDrop={(e) => handleShelfDrop(e, shelf.id)}
                  >
                    <button
                      type="button"
                      className="rail-shelf-select"
                      onClick={() => {
                        onCloseSuwayomi();
                        onSelectSeries(null);
                        onSelectShelf(shelf.id);
                      }}
                    >
                      <span className="rail-item-left">
                        <Bookmark
                          size={14}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        <span className="rail-item-label">{shelf.name}</span>
                      </span>
                      <span className="rail-item-count">{shelf.bookCount}</span>
                    </button>
                    <button
                      type="button"
                      className="rail-shelf-delete-btn"
                      title={`Remove "${shelf.name}"`}
                      aria-label={`Delete shelf ${shelf.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteShelfId(isConfirming ? null : shelf.id);
                      }}
                    >
                      <Trash2
                        size={12}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                    </button>
                  </div>

                  {isConfirming && (
                    <div className="rail-shelf-confirm" role="alert">
                      <span>
                        Remove &ldquo;{shelf.name}&rdquo;? Your books stay in
                        your library.
                      </span>
                      <div style={{ display: "flex", gap: 4 }}>
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                          disabled={deletingShelfId === shelf.id}
                          onClick={() =>
                            void handleConfirmDeleteShelf(shelf.id)
                          }
                        >
                          {deletingShelfId === shelf.id ? "..." : "Remove"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                          disabled={deletingShelfId === shelf.id}
                          onClick={() => setConfirmDeleteShelfId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
          </div>
        </nav>

        <div className="desk-rail-footer">
          <button
            type="button"
            className="btn"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={onOpenStats}
          >
            <BarChart3 size={15} strokeWidth={1.75} aria-hidden="true" />
            Reading Stats
          </button>
          <button
            type="button"
            className="btn"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => onOpenFolder("library")}
          >
            <FolderOpen size={15} strokeWidth={1.75} aria-hidden="true" />
            Open Library Folder
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={onOpenSettings}
          >
            <Settings size={15} strokeWidth={1.75} aria-hidden="true" />
            Settings
          </button>
        </div>
      </aside>

      <main className="desk-main">
        <header className="desk-topbar">
          <div className="search-field">
            <Search
              size={15}
              strokeWidth={1.75}
              className="search-field-icon"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              className="search-input"
              placeholder={`Search titles, authors, series, or tags (${searchShortcutLabel})`}
              aria-label="Search library"
              value={searchQuery}
              onChange={(e) => {
                if (suwayomiOpen) onCloseSuwayomi();
                if (selectedSeries) onSelectSeries(null);
                onSearchChange(e.target.value);
              }}
            />
          </div>

          <div className="topbar-controls">
            <select
              className="select-field"
              aria-label="Sort items"
              value={sortMode}
              onChange={(e) => onSortChange(e.target.value as SortMode)}
            >
              <option value="recent-read">Recently Read</option>
              <option value="recent-added">Recently Added</option>
              <option value="title">Title A-Z</option>
            </select>

            <div className="segmented" role="group" aria-label="View mode">
              <button
                type="button"
                className={`btn btn-icon ${
                  viewMode === "grid" ? "btn-active" : "btn-ghost"
                }`}
                aria-label="Grid view"
                aria-pressed={viewMode === "grid"}
                onClick={() => onViewModeChange("grid")}
              >
                <Grid size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`btn btn-icon ${
                  viewMode === "list" ? "btn-active" : "btn-ghost"
                }`}
                aria-label="List view"
                aria-pressed={viewMode === "list"}
                onClick={() => onViewModeChange("list")}
              >
                <List size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>

            {(() => {
              const sizeIdx = Math.max(
                0,
                LIBRARY_CARD_SIZE_OPTIONS.findIndex((o) => o.id === libraryCardSize)
              );
              const currentLabel = LIBRARY_CARD_SIZE_OPTIONS[sizeIdx]?.label ?? "Medium";
              const canShrink = sizeIdx > 0;
              const canGrow = sizeIdx < LIBRARY_CARD_SIZE_OPTIONS.length - 1;
              return (
                <div
                  className="segmented"
                  role="group"
                  aria-label={`Library size: ${currentLabel}`}
                >
                  <button
                    type="button"
                    className="btn btn-icon btn-ghost"
                    aria-label="Decrease library size"
                    title={`Smaller library cards (currently ${currentLabel})`}
                    disabled={!canShrink}
                    onClick={() => {
                      if (canShrink) {
                        onLibraryCardSizeChange(
                          LIBRARY_CARD_SIZE_OPTIONS[sizeIdx - 1].id
                        );
                      }
                    }}
                  >
                    <Minus size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon btn-ghost"
                    aria-label="Increase library size"
                    title={`Larger library cards (currently ${currentLabel})`}
                    disabled={!canGrow}
                    onClick={() => {
                      if (canGrow) {
                        onLibraryCardSizeChange(
                          LIBRARY_CARD_SIZE_OPTIONS[sizeIdx + 1].id
                        );
                      }
                    }}
                  >
                    <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
              );
            })()}

            <button
              type="button"
              className="btn"
              onClick={() => onOpenImport()}
            >
              <FolderInput size={14} strokeWidth={1.75} aria-hidden="true" />
              Import
            </button>

            <button
              type="button"
              className="btn"
              onClick={onScanLibrary}
              disabled={isScanning}
            >
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              {isScanning ? "Scanning..." : "Rescan"}
            </button>

            <button
              type="button"
              className="btn btn-primary"
              disabled={!lastActiveBook}
              title={
                lastActiveBook
                  ? `Continue "${lastActiveBook.title}"`
                  : "Open a book to enable Continue Reading"
              }
              onClick={() => {
                if (lastActiveBook) {
                  onOpenBook(lastActiveBook);
                }
              }}
            >
              <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
              Continue Reading
            </button>
          </div>
        </header>

        <div
          className={`desk-content olive-scroll${
            selectedSeries || suwayomiOpen ? " is-series-view" : ""
          }`}
        >
          {suwayomiOpen ? (
            <SuwayomiView
              settings={settings}
              categories={categories}
              queueSnapshot={suwayomiQueue}
              onUpdateSettings={onUpdateSettings}
              onBack={onCloseSuwayomi}
              onDownloaded={onSuwayomiDownloaded}
            />
          ) : selectedSeries ? (
            <SeriesView
              series={selectedSeries}
              viewMode={viewMode}
              coverVersion={coverVersion}
              dataVersion={seriesDataVersion}
              onBack={() => onSelectSeries(null)}
              onOpenBook={onOpenBook}
              onEditBook={onEditBook}
              onEditSeries={onEditSeries}
              onProgressUpdated={onSeriesProgressUpdated}
              onOpenContextMenu={onOpenContextMenu}
            />
          ) : (
            <>
              <div className="desk-header-row">
                <h1 className="desk-heading">{activeCategoryLabel}</h1>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  {!isInitialLoading && (
                    <span className="desk-meta">
                      {books.length} {books.length === 1 ? "volume" : "volumes"}{" "}
                      indexed
                    </span>
                  )}
                  {activeShelf && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                        onClick={() => onManageShelfBooks(activeShelf)}
                      >
                        <Plus size={13} strokeWidth={2} aria-hidden="true" />
                        Add Books
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 28, padding: "0 10px", fontSize: 12 }}
                        onClick={() => onRequestDeleteShelf(activeShelf)}
                      >
                        <Trash2
                          size={13}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        Delete Shelf
                      </button>
                    </>
                  )}
                </div>
              </div>

              {lastScan && (
                <div className="scan-banner" role="status">
                  <span>
                    Library scan finished: {lastScan.total} total,{" "}
                    {lastScan.added} added, {lastScan.updated} refreshed across{" "}
                    {lastScan.categoriesFound} folders.
                  </span>
                </div>
              )}

              {activeCategory === "all" &&
                activeShelfId === null &&
                !searchQuery.trim() &&
                continueItems.length > 0 && (
                  <section aria-label="Continue reading">
                    <h2 className="section-heading">Continue Reading</h2>
                    <div className="continue-strip">
                      {continueItems.slice(0, 4).map((book) => {
                        const showThumb =
                          book.hasCover && !failedCoverIds[book.id];
                        return (
                          <button
                            key={book.id}
                            type="button"
                            className="continue-card"
                            draggable
                            onDragStart={(e) => handleBookDragStart(e, book)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onOpenContextMenu(e, { kind: "book", book });
                            }}
                            onClick={() => onOpenBook(book)}
                          >
                            <div className="continue-card-row">
                              <div className="continue-thumb">
                                {showThumb ? (
                                  <img
                                    src={getBookCoverUrl(book.id, coverVersion)}
                                    alt=""
                                    onError={() => markCoverFailed(book.id)}
                                  />
                                ) : (
                                  <span
                                    className="desk-meta"
                                    style={{
                                      fontSize: 10,
                                      fontWeight: 600,
                                      textTransform: "uppercase",
                                    }}
                                  >
                                    {book.format}
                                  </span>
                                )}
                              </div>
                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 5,
                                  minWidth: 0,
                                }}
                              >
                                <span className="book-card-title">
                                  {book.title}
                                </span>
                                <span className="desk-meta">
                                  {book.categoryName} /{" "}
                                  {book.format.toUpperCase()} /{" "}
                                  {Math.round(book.progressPercent)}%
                                </span>
                                <div className="progress-track">
                                  <div
                                    className="progress-fill"
                                    style={{
                                      width: `${Math.min(
                                        100,
                                        Math.max(0, book.progressPercent)
                                      )}%`,
                                    }}
                                  />
                                </div>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

              {showSeriesStrip && (
                <section aria-label="Series collections">
                  <h2 className="section-heading">Series</h2>
                  <div className="series-strip">
                    {sortedSeriesList.map((series) => {
                      const coverBookId =
                        pickedSeriesCovers[series.id] ?? series.coverBookId;
                      const showCover =
                        coverBookId !== null && !failedCoverIds[coverBookId];
                      const pct = Math.min(
                        100,
                        Math.max(0, Math.round(series.averageProgress))
                      );
                      return (
                        <button
                          key={series.id}
                          type="button"
                          className="series-card"
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onOpenContextMenu(e, { kind: "series", series });
                          }}
                          onClick={() => onSelectSeries(series)}
                        >
                          <div
                            className="series-card-thumb"
                            data-kind={series.categoryKind}
                          >
                            <span className="series-card-badge">SERIES</span>
                            {showCover && coverBookId !== null ? (
                              <img
                                src={getBookCoverUrl(coverBookId, coverVersion)}
                                alt=""
                                onError={() => markCoverFailed(coverBookId)}
                              />
                            ) : (
                              <Layers
                                size={28}
                                strokeWidth={1.75}
                                style={{ color: "var(--ink-secondary)" }}
                                aria-hidden="true"
                              />
                            )}
                          </div>
                          <div className="series-card-body">
                            <span className="book-card-title" title={series.name}>
                              {series.name}
                            </span>
                            <span className="desk-meta">
                              {series.categoryName} / {series.bookCount}{" "}
                              {series.bookCount === 1 ? "vol" : "vols"}
                            </span>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {isInitialLoading && books.length === 0 ? null : showOnboardingEmpty ? (
                <section className="empty-desk" aria-label="Getting started">
                  <h2 className="empty-desk-title">
                    Your study desk is ready
                  </h2>
                  <p className="empty-desk-copy">
                    Drag and drop EPUB books, light novels, TXT/Markdown
                    documents, or manga/comic archives (CBZ, CBR, CB7, or loose
                    image folders) anywhere onto this window, or place them
                    inside the library folders below. Everything stays neatly
                    inside one folder.
                  </p>

                  <div className="path-box">
                    {paths?.libraryDir ?? "./library"}
                  </div>

                  <div className="category-chip-grid">
                    {categories.map((cat) => (
                      <div key={cat.id} className="category-chip">
                        ./library/{cat.folderName}
                      </div>
                    ))}
                  </div>

                  <div className="empty-desk-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onOpenImport()}
                    >
                      <FolderInput
                        size={15}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Import or Link Folder
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onOpenFolder("library")}
                    >
                      <FolderOpen
                        size={15}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Open Library Folder
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={onScanLibrary}
                      disabled={isScanning}
                    >
                      <RefreshCw
                        size={15}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Rescan Library
                    </button>
                  </div>
                </section>
              ) : books.length === 0 ? (
                activeShelf && !searchQuery.trim() ? (
                  <section className="empty-desk" aria-label="Empty shelf">
                    <h2 className="empty-desk-title">This shelf is empty</h2>
                    <p className="empty-desk-copy">
                      Add books you already have in Olive Reader, drag any book
                      card onto &ldquo;{activeShelf.name}&rdquo; in the left
                      bar, or right-click a book and pick this shelf.
                    </p>
                    <div className="empty-desk-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => onManageShelfBooks(activeShelf)}
                      >
                        <Plus size={15} strokeWidth={2} aria-hidden="true" />
                        Add Books to Shelf
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onRequestDeleteShelf(activeShelf)}
                      >
                        <Trash2
                          size={14}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        Delete Shelf
                      </button>
                    </div>
                  </section>
                ) : (
                  <section className="empty-desk" aria-label="No matching items">
                  <h2 className="empty-desk-title">No matching volumes</h2>
                  <p className="empty-desk-copy">
                    No indexed files match the current category, shelf, or
                    search query. Try clearing your filter, importing files, or
                    rescanning the local library folder.
                  </p>
                  <div className="empty-desk-actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        onSearchChange("");
                        onSelectShelf(null);
                        onSelectCategory("all");
                      }}
                    >
                      Clear Filters
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onOpenImport()}
                    >
                      <FolderInput
                        size={15}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Import Files
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onOpenFolder("library")}
                    >
                      <FolderOpen
                        size={15}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      Open Library Folder
                    </button>
                  </div>
                </section>
                )
              ) : viewMode === "grid" ? (
                <section aria-label="Bookshelf grid">
                  <h2 className="section-heading">Library Shelf</h2>
                  <div className="book-grid">
                    {books.map((book) => {
                      const showImage =
                        book.hasCover && !failedCoverIds[book.id];
                      return (
                        <div
                          key={book.id}
                          className="book-card"
                          draggable
                          onDragStart={(e) => handleBookDragStart(e, book)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onOpenContextMenu(e, { kind: "book", book });
                          }}
                        >
                          <button
                            type="button"
                            className="book-card-edit-btn"
                            title="Edit Metadata & Cover"
                            aria-label={`Edit metadata for ${book.title}`}
                            onClick={() => onEditBook(book)}
                          >
                            <Pencil
                              size={12}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                          </button>

                          <button
                            type="button"
                            className="book-card-trigger"
                            onClick={() => onOpenBook(book)}
                          >
                            <div
                              className={`book-cover ${
                                showImage ? "has-image" : ""
                              }`}
                              data-kind={book.categoryKind}
                            >
                              {showImage ? (
                                <>
                                  <img
                                    className="book-cover-img"
                                    src={getBookCoverUrl(book.id, coverVersion)}
                                    alt={`${book.title} cover`}
                                    loading="lazy"
                                    onError={() => markCoverFailed(book.id)}
                                  />
                                  <span className="book-cover-format">
                                    {book.format.toUpperCase()}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="book-cover-format">
                                    {book.format.toUpperCase()}
                                  </span>
                                  <div>
                                    <div className="book-cover-title">
                                      {book.title}
                                    </div>
                                    {book.seriesName && (
                                      <div
                                        className="book-cover-series"
                                        style={{ marginTop: 6 }}
                                      >
                                        {book.seriesName}
                                      </div>
                                    )}
                                  </div>
                                </>
                              )}
                            </div>
                            <div className="book-card-body">
                              <span className="book-card-title" title={book.title}>
                                {book.title}
                              </span>
                              <div className="book-card-meta">
                                <span>
                                  {book.author || book.categoryName}
                                </span>
                                <span>{formatFileSize(book.fileSize)}</span>
                              </div>
                              {book.progressPercent > 0 && (
                                <div
                                  className="progress-track"
                                  style={{ marginTop: 4 }}
                                >
                                  <div
                                    className="progress-fill"
                                    style={{
                                      width: `${Math.min(
                                        100,
                                        book.progressPercent
                                      )}%`,
                                    }}
                                  />
                                </div>
                              )}
                            </div>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : (
                <section aria-label="Library list">
                  <div className="book-list">
                    <div className="book-list-row book-list-header">
                      <span>Title</span>
                      <span>Category</span>
                      <span className="book-list-col-hide-sm">Format</span>
                      <span className="book-list-col-hide-sm">Size</span>
                      <span>Progress</span>
                      <span aria-label="Actions" />
                    </div>
                    {books.map((book) => (
                      <div
                        key={book.id}
                        className="book-list-row"
                        draggable
                        onDragStart={(e) => handleBookDragStart(e, book)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onOpenContextMenu(e, { kind: "book", book });
                        }}
                      >
                        <button
                          type="button"
                          className="book-list-title-btn"
                          onClick={() => onOpenBook(book)}
                        >
                          <span className="book-card-title">{book.title}</span>
                          {book.seriesName ? (
                            <span className="desk-meta">
                              ({book.seriesName})
                            </span>
                          ) : null}
                        </button>
                        <span className="desk-meta">{book.categoryName}</span>
                        <span className="desk-meta book-list-col-hide-sm">
                          {book.format.toUpperCase()}
                        </span>
                        <span className="desk-meta book-list-col-hide-sm">
                          {formatFileSize(book.fileSize)}
                        </span>
                        <span className="desk-meta">
                          {book.progressPercent > 0
                            ? `${Math.round(book.progressPercent)}%`
                            : "Unread"}
                        </span>
                        <button
                          type="button"
                          className="btn btn-icon btn-ghost"
                          style={{ width: 28, height: 28 }}
                          title="Edit Metadata & Cover"
                          aria-label={`Edit metadata for ${book.title}`}
                          onClick={() => onEditBook(book)}
                        >
                          <Pencil
                            size={13}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
