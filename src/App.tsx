import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { BarChart3, Check, Trash2, X } from "lucide-react";
import { AniListModal } from "./components/AniListModal";
import {
  AppContextMenu,
  type AppContextMenuState,
  type ContextMenuTarget,
} from "./components/AppContextMenu";
import { EditLibraryFolderModal } from "./components/EditLibraryFolderModal";
import { FrontMenu } from "./components/FrontMenu";
import {
  ImportDropOverlay,
  type ImportCommandResult,
} from "./components/ImportDropOverlay";
import { ManageShelfBooksModal } from "./components/ManageShelfBooksModal";
import { MetadataEditorDrawer } from "./components/MetadataEditorDrawer";
import { NewBooksProgressModal } from "./components/NewBooksProgressModal";
import { ReaderShell } from "./components/ReaderShell";
import { SeriesEditorDrawer } from "./components/SeriesEditorDrawer";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { loadCustomFonts, type CustomFontEntry } from "./lib/customFonts";
import {
  MOUSE_BACK_BUTTON,
  MOUSE_FORWARD_BUTTON,
  addSeriesToShelf,
  anilistGetStatus,
  batchUpdateReadingProgress,
  copyMangaPageImage,
  createShelf,
  deleteCustomCategory,
  deleteShelf,
  formatFileSize,
  formatShortcutLabel,
  getPortablePaths,
  getReadingStats,
  getSettings,
  isModalOverlayOpen,
  isTauriRuntime,
  listBooks,
  listBooksByIds,
  listCategories,
  listLibrarySources,
  listSeries,
  listShelfBooks,
  listShelves,
  matchesMouseShortcut,
  matchesShortcut,
  openPortableFolder,
  saveSettings,
  scanLibrary,
  setSeriesCoverBooks,
  suwayomiGetDownloadQueue,
  toggleBookShelf,
  updateSeriesMetadata,
} from "./lib/ipc";
import {
  DEFAULT_SETTINGS,
  type AniListAccountStatusDto,
  type AppSettings,
  type BookListItem,
  type CategorySummary,
  type LibrarySourceDto,
  type PortableFolderTarget,
  type PortablePathsDto,
  type ReaderDrawerId,
  type ReadingStatsDto,
  type ScanSummary,
  type SeriesSummary,
  type ShelfSummary,
  type SortMode,
  type SuwayomiDownloadQueueSnapshot,
  type ViewMode,
} from "./types/olive";

type AppSurface = "menu" | "reader";

const NAV_SESSION_STORAGE_KEY = "olivereader-nav-session-v1";
const UI_SNAPSHOT_STORAGE_KEY = "olivereader-ui-snapshot-v1";

interface UiSnapshotState {
  settings: AppSettings;
  categories: CategorySummary[];
  shelves: ShelfSummary[];
  books: BookListItem[];
  seriesList: SeriesSummary[];
  continueReadingBooks: BookListItem[];
  lastActiveBook: BookListItem | null;
  selectedSeries: SeriesSummary | null;
  selectedBook: BookListItem | null;
  anilistStatus: AniListAccountStatusDto | null;
}

function readUiSnapshot(): UiSnapshotState | null {
  try {
    const raw = sessionStorage.getItem(UI_SNAPSHOT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<keyof UiSnapshotState, unknown>>;
    if (!parsed || typeof parsed !== "object") return null;
    const mergedSettings: AppSettings =
      parsed.settings && typeof parsed.settings === "object"
        ? { ...DEFAULT_SETTINGS, ...(parsed.settings as Partial<AppSettings>) }
        : DEFAULT_SETTINGS;
    return {
      settings: mergedSettings,
      categories: Array.isArray(parsed.categories)
        ? (parsed.categories as CategorySummary[])
        : [],
      shelves: Array.isArray(parsed.shelves)
        ? (parsed.shelves as ShelfSummary[])
        : [],
      books: Array.isArray(parsed.books) ? (parsed.books as BookListItem[]) : [],
      seriesList: Array.isArray(parsed.seriesList)
        ? (parsed.seriesList as SeriesSummary[])
        : [],
      continueReadingBooks: Array.isArray(parsed.continueReadingBooks)
        ? (parsed.continueReadingBooks as BookListItem[])
        : [],
      lastActiveBook:
        parsed.lastActiveBook && typeof parsed.lastActiveBook === "object"
          ? (parsed.lastActiveBook as BookListItem)
          : null,
      selectedSeries:
        parsed.selectedSeries && typeof parsed.selectedSeries === "object"
          ? (parsed.selectedSeries as SeriesSummary)
          : null,
      selectedBook:
        parsed.selectedBook && typeof parsed.selectedBook === "object"
          ? (parsed.selectedBook as BookListItem)
          : null,
      anilistStatus:
        parsed.anilistStatus && typeof parsed.anilistStatus === "object"
          ? (parsed.anilistStatus as AniListAccountStatusDto)
          : null,
    };
  } catch {
    return null;
  }
}

function writeUiSnapshot(snapshot: UiSnapshotState): void {
  try {
    sessionStorage.setItem(UI_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    try {
      sessionStorage.setItem(
        UI_SNAPSHOT_STORAGE_KEY,
        JSON.stringify({ ...snapshot, books: snapshot.books.slice(0, 200) })
      );
    } catch {
      // Ignore storage quota / unavailability errors.
    }
  }
}

interface NavSessionState {
  surface: AppSurface;
  activeCategory: string;
  activeShelfId: number | null;
  selectedSeriesId: number | null;
  selectedBookId: number | null;
  suwayomiOpen: boolean;
  viewMode: ViewMode;
  searchQuery: string;
}

function readNavSession(): NavSessionState | null {
  try {
    const raw = sessionStorage.getItem(NAV_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<keyof NavSessionState, unknown>>;
    if (!parsed || typeof parsed !== "object") return null;
    const surface: AppSurface =
      parsed.surface === "reader" ? "reader" : "menu";
    const activeCategory =
      typeof parsed.activeCategory === "string" && parsed.activeCategory.trim()
        ? parsed.activeCategory
        : "all";
    const activeShelfId =
      typeof parsed.activeShelfId === "number" && Number.isFinite(parsed.activeShelfId)
        ? parsed.activeShelfId
        : null;
    const selectedSeriesId =
      typeof parsed.selectedSeriesId === "number" &&
      Number.isFinite(parsed.selectedSeriesId)
        ? parsed.selectedSeriesId
        : null;
    const selectedBookId =
      typeof parsed.selectedBookId === "number" &&
      Number.isFinite(parsed.selectedBookId)
        ? parsed.selectedBookId
        : null;
    const suwayomiOpen = parsed.suwayomiOpen === true;
    const viewMode: ViewMode =
      parsed.viewMode === "list" ? "list" : "grid";
    const searchQuery =
      typeof parsed.searchQuery === "string" ? parsed.searchQuery : "";
    return {
      surface,
      activeCategory,
      activeShelfId,
      selectedSeriesId,
      selectedBookId,
      suwayomiOpen,
      viewMode,
      searchQuery,
    };
  } catch {
    return null;
  }
}

function writeNavSession(state: NavSessionState): void {
  try {
    sessionStorage.setItem(NAV_SESSION_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage unavailability.
  }
}

export function App() {
  const initialNavRef = useRef<NavSessionState | null | undefined>(undefined);
  if (initialNavRef.current === undefined) {
    initialNavRef.current = readNavSession();
  }
  const initialNav = initialNavRef.current;

  const initialSnapshotRef = useRef<UiSnapshotState | null | undefined>(undefined);
  if (initialSnapshotRef.current === undefined) {
    initialSnapshotRef.current = readUiSnapshot();
  }
  const initialSnapshot = initialSnapshotRef.current;

  const initialSelectedSeries =
    initialSnapshot?.selectedSeries &&
    initialNav?.selectedSeriesId === initialSnapshot.selectedSeries.id
      ? initialSnapshot.selectedSeries
      : null;

  const initialSelectedBook =
    initialSnapshot?.selectedBook &&
    initialNav?.selectedBookId === initialSnapshot.selectedBook.id
      ? initialSnapshot.selectedBook
      : null;

  const initialSurface: AppSurface =
    initialNav?.surface === "reader" && initialSelectedBook !== null
      ? "reader"
      : "menu";

  const [navHydrated, setNavHydrated] = useState<boolean>(false);
  const [isLibraryReady, setIsLibraryReady] = useState<boolean>(() =>
    Boolean(initialSnapshot)
  );
  const [surface, setSurface] = useState<AppSurface>(initialSurface);
  const [paths, setPaths] = useState<PortablePathsDto | null>(null);
  const [settings, setSettings] = useState<AppSettings>(
    initialSnapshot?.settings ?? DEFAULT_SETTINGS
  );
  const [categories, setCategories] = useState<CategorySummary[]>(
    initialSnapshot?.categories ?? []
  );
  const [librarySources, setLibrarySources] = useState<LibrarySourceDto[]>([]);
  const [books, setBooks] = useState<BookListItem[]>(
    initialSnapshot?.books ?? []
  );
  const [continueReadingBooks, setContinueReadingBooks] = useState<BookListItem[]>(
    initialSnapshot?.continueReadingBooks ?? []
  );
  const [lastActiveBook, setLastActiveBook] = useState<BookListItem | null>(
    initialSnapshot?.lastActiveBook ?? null
  );
  const [seriesList, setSeriesList] = useState<SeriesSummary[]>(
    initialSnapshot?.seriesList ?? []
  );
  const [statsSeriesList, setStatsSeriesList] = useState<SeriesSummary[]>([]);
  const [shelves, setShelves] = useState<ShelfSummary[]>(
    initialSnapshot?.shelves ?? []
  );
  const [customFonts, setCustomFonts] = useState<CustomFontEntry[]>([]);

  const [activeCategory, setActiveCategory] = useState<string>(
    initialNav?.activeCategory ?? "all"
  );
  const [activeShelfId, setActiveShelfId] = useState<number | null>(
    initialNav?.activeShelfId ?? null
  );
  const [selectedSeries, setSelectedSeries] = useState<SeriesSummary | null>(
    initialSelectedSeries
  );
  const [searchQuery, setSearchQuery] = useState<string>(
    initialNav?.searchQuery ?? ""
  );
  const sortMode: SortMode = settings.librarySortMode;
  const [viewMode, setViewMode] = useState<ViewMode>(
    initialNav?.viewMode ?? "grid"
  );
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [lastScan, setLastScan] = useState<ScanSummary | null>(null);
  const [coverVersion, setCoverVersion] = useState<number>(0);
  const [seriesDataVersion, setSeriesDataVersion] = useState<number>(0);

  const [selectedBook, setSelectedBook] = useState<BookListItem | null>(
    initialSelectedBook
  );
  const [activeDrawer, setActiveDrawer] = useState<ReaderDrawerId | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [editingBook, setEditingBook] = useState<BookListItem | null>(null);
  const [editingSeries, setEditingSeries] = useState<SeriesSummary | null>(null);

  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [suwayomiOpen, setSuwayomiOpen] = useState<boolean>(
    initialNav?.suwayomiOpen ?? false
  );
  const [anilistOpen, setAniListOpen] = useState<boolean>(false);
  const [anilistStatus, setAniListStatus] = useState<AniListAccountStatusDto | null>(
    initialSnapshot?.anilistStatus ?? null
  );
  const [suwayomiQueue, setSuwayomiQueue] =
    useState<SuwayomiDownloadQueueSnapshot | null>(null);
  const [importInitialPaths, setImportInitialPaths] = useState<string[]>([]);
  const [importPreferredCategory, setImportPreferredCategory] = useState<string | null>(null);
  const [newBooksForProgress, setNewBooksForProgress] = useState<BookListItem[]>([]);
  const [managingShelf, setManagingShelf] = useState<ShelfSummary | null>(null);
  const [pendingDeleteShelf, setPendingDeleteShelf] = useState<ShelfSummary | null>(
    null
  );
  const [folderModal, setFolderModal] = useState<{
    mode: "create" | "edit";
    category: CategorySummary | null;
  } | null>(null);
  const [pendingDeleteCategory, setPendingDeleteCategory] =
    useState<CategorySummary | null>(null);
  const [deleteCategoryError, setDeleteCategoryError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);
  const [focusNewShelfTrigger, setFocusNewShelfTrigger] = useState<number>(0);
  const [clipboardToast, setClipboardToast] = useState<string | null>(null);
  const clipboardToastTimerRef = useRef<number | null>(null);

  const deleteShelfDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteShelfTitleId = useId();
  const deleteCategoryDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteCategoryTitleId = useId();
  const booksReqIdRef = useRef<number>(0);
  const seriesReqIdRef = useRef<number>(0);
  const prevSurfaceRef = useRef<AppSurface>("menu");
  const filterRef = useRef({
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
  });
  filterRef.current = {
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
  };

  const [statsOpen, setStatsOpen] = useState<boolean>(false);
  const [statsData, setStatsData] = useState<ReadingStatsDto | null>(null);
  const [statsLoading, setStatsLoading] = useState<boolean>(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  type MenuHistoryEntry =
    | { kind: "category"; categorySlug: string }
    | { kind: "shelf"; shelfId: number }
    | { kind: "suwayomi" }
    | {
        kind: "series";
        series: SeriesSummary;
        parentCategory: string;
        parentShelfId: number | null;
      };

  const menuHistoryRef = useRef<{
    entries: MenuHistoryEntry[];
    index: number;
    navigating: boolean;
  }>({
    entries: [
      initialNav?.suwayomiOpen
        ? { kind: "suwayomi" }
        : initialSelectedSeries
          ? {
              kind: "series",
              series: initialSelectedSeries,
              parentCategory: initialNav?.activeCategory ?? "all",
              parentShelfId: initialNav?.activeShelfId ?? null,
            }
          : initialNav && initialNav.activeShelfId !== null
            ? { kind: "shelf", shelfId: initialNav.activeShelfId }
            : { kind: "category", categorySlug: initialNav?.activeCategory ?? "all" },
    ],
    index: 0,
    navigating: false,
  });

  const hasQueriedInitialRef = useRef<boolean>(false);
  const latestSnapshotRef = useRef<UiSnapshotState>({
    settings,
    categories,
    shelves,
    books,
    seriesList,
    continueReadingBooks,
    lastActiveBook,
    selectedSeries,
    selectedBook,
    anilistStatus,
  });
  latestSnapshotRef.current = {
    settings,
    categories,
    shelves,
    books,
    seriesList,
    continueReadingBooks,
    lastActiveBook,
    selectedSeries,
    selectedBook,
    anilistStatus,
  };

  // Track Main Menu navigation history for Mouse Back/Forward buttons.
  useEffect(() => {
    const history = menuHistoryRef.current;
    if (history.navigating) {
      history.navigating = false;
      return;
    }

    const nextEntry: MenuHistoryEntry = suwayomiOpen
      ? { kind: "suwayomi" }
      : selectedSeries
        ? {
            kind: "series",
            series: selectedSeries,
            parentCategory: activeCategory,
            parentShelfId: activeShelfId,
          }
        : activeShelfId !== null
          ? { kind: "shelf", shelfId: activeShelfId }
          : { kind: "category", categorySlug: activeCategory };

    const current = history.entries[history.index];
    const isSame =
      current &&
      current.kind === nextEntry.kind &&
      (nextEntry.kind === "suwayomi"
        ? current.kind === "suwayomi"
        : nextEntry.kind === "category"
          ? current.kind === "category" &&
            current.categorySlug === nextEntry.categorySlug
          : nextEntry.kind === "shelf"
            ? current.kind === "shelf" && current.shelfId === nextEntry.shelfId
            : current.kind === "series" &&
              current.series.id === nextEntry.series.id);

    if (isSame) {
      history.entries[history.index] = nextEntry;
      return;
    }

    const trimmed = history.entries.slice(0, history.index + 1);
    trimmed.push(nextEntry);
    const MAX_HISTORY = 50;
    if (trimmed.length > MAX_HISTORY) {
      trimmed.splice(0, trimmed.length - MAX_HISTORY);
    }
    history.entries = trimmed;
    history.index = trimmed.length - 1;
  }, [activeCategory, activeShelfId, selectedSeries, suwayomiOpen]);

  const navigateMenuHistory = useCallback(
    (delta: -1 | 1) => {
      const history = menuHistoryRef.current;
      let nextIdx = history.index + delta;

      while (nextIdx >= 0 && nextIdx < history.entries.length) {
        const entry = history.entries[nextIdx];
        const isValid =
          entry.kind === "category"
            ? entry.categorySlug === "all" ||
              entry.categorySlug === "continue" ||
              categories.length === 0 ||
              categories.some((c) => c.slug === entry.categorySlug)
            : entry.kind === "shelf"
              ? shelves.some((s) => s.id === entry.shelfId)
              : true;

        if (!isValid) {
          nextIdx += delta;
          continue;
        }

        const isSameAsCurrent =
          entry.kind === "suwayomi"
            ? suwayomiOpen
            : entry.kind === "category"
              ? !suwayomiOpen &&
                !selectedSeries &&
                activeShelfId === null &&
                activeCategory === entry.categorySlug
              : entry.kind === "shelf"
                ? !suwayomiOpen &&
                  !selectedSeries &&
                  activeShelfId === entry.shelfId
                : !suwayomiOpen &&
                  selectedSeries !== null &&
                  selectedSeries.id === entry.series.id;

        if (isSameAsCurrent) {
          nextIdx += delta;
          continue;
        }

        history.index = nextIdx;
        history.navigating = true;

        if (entry.kind === "suwayomi") {
          setSelectedSeries(null);
          setSuwayomiOpen(true);
        } else if (entry.kind === "category") {
          setSuwayomiOpen(false);
          setSelectedSeries(null);
          setActiveShelfId(null);
          setActiveCategory(entry.categorySlug);
        } else if (entry.kind === "shelf") {
          setSuwayomiOpen(false);
          setSelectedSeries(null);
          setActiveShelfId(entry.shelfId);
        } else {
          const freshSeries =
            seriesList.find((s) => s.id === entry.series.id) ?? entry.series;
          setSuwayomiOpen(false);
          setActiveCategory(entry.parentCategory);
          setActiveShelfId(entry.parentShelfId);
          setSelectedSeries(freshSeries);
        }
        return;
      }
    },
    [
      activeCategory,
      activeShelfId,
      categories,
      selectedSeries,
      shelves,
      seriesList,
      suwayomiOpen,
    ]
  );

  const refreshBooks = useCallback(
    async (
      categorySlug: string,
      shelfId: number | null,
      search: string,
      sort: SortMode
    ) => {
      const reqId = booksReqIdRef.current + 1;
      booksReqIdRef.current = reqId;
      try {
        if (shelfId !== null) {
          const shelfBooks = await listShelfBooks(shelfId);
          if (booksReqIdRef.current !== reqId) return;
          const q = search.trim().toLowerCase();
          const filtered = q
            ? shelfBooks.filter(
                (b) =>
                  b.title.toLowerCase().includes(q) ||
                  (b.author ?? "").toLowerCase().includes(q) ||
                  (b.seriesName ?? "").toLowerCase().includes(q)
              )
            : shelfBooks.slice();
          filtered.sort((a, b) => {
            if (sort === "title") {
              return a.title.localeCompare(b.title, undefined, {
                numeric: true,
                sensitivity: "base",
              });
            }
            if (sort === "recent-read") {
              return (b.lastReadAt ?? "").localeCompare(a.lastReadAt ?? "");
            }
            return b.id - a.id;
          });
          setBooks(filtered);
        } else {
          const result = await listBooks({ categorySlug, search, sort });
          if (booksReqIdRef.current !== reqId) return;
          setBooks(result);
        }
      } catch (err) {
        console.error("Failed to list books:", err);
      }
    },
    []
  );

  const refreshCategories = useCallback(async () => {
    try {
      const result = await listCategories();
      setCategories(result);
    } catch (err) {
      console.error("Failed to list categories:", err);
    }
  }, []);

  const refreshSeries = useCallback(async (categorySlug: string) => {
    const reqId = seriesReqIdRef.current + 1;
    seriesReqIdRef.current = reqId;
    try {
      const slugArg =
        categorySlug === "all" || categorySlug === "continue"
          ? undefined
          : categorySlug;
      const result = await listSeries(slugArg);
      if (seriesReqIdRef.current !== reqId) return;
      setSeriesList(result);
    } catch (err) {
      console.error("Failed to list series:", err);
    }
  }, []);

  const refreshShelves = useCallback(async () => {
    try {
      const result = await listShelves();
      setShelves(result);
    } catch (err) {
      console.error("Failed to list shelves:", err);
    }
  }, []);

  const refreshLibrarySources = useCallback(async () => {
    try {
      const result = await listLibrarySources();
      setLibrarySources(result);
    } catch (err) {
      console.error("Failed to list linked folders:", err);
    }
  }, []);

  const refreshLastActiveBook = useCallback(async () => {
    try {
      const inProgress = await listBooks({
        categorySlug: "continue",
        sort: "recent-read",
      });
      setContinueReadingBooks(inProgress);
      if (inProgress[0]) {
        setLastActiveBook(inProgress[0]);
        return;
      }
      const recent = await listBooks({ sort: "recent-read", limit: 1 });
      const top = recent[0];
      if (
        top &&
        (top.lastReadAt !== null ||
          top.progressPercent > 0 ||
          top.readingStatus === "reading")
      ) {
        setLastActiveBook(top);
      } else {
        setLastActiveBook(null);
      }
    } catch (err) {
      console.error("Failed to refresh last active book:", err);
    }
  }, []);

  const promptProgressForAddedBooks = useCallback(
    async (addedBookIds?: number[]) => {
      if (!addedBookIds || addedBookIds.length === 0) {
        return;
      }
      try {
        const addedBooks = await listBooksByIds(addedBookIds);
        if (addedBooks.length > 0) {
          setNewBooksForProgress(addedBooks);
        }
      } catch (err) {
        console.error("Failed to load newly added books:", err);
      }
    },
    []
  );

  // Bootstrap portable state, categories, series, shelves, linked folders, and custom fonts on startup.
  useEffect(() => {
    let active = true;
    const savedNav = initialNavRef.current;
    (async () => {
      try {
        const [
          loadedPaths,
          loadedSettings,
          loadedCategories,
          loadedSources,
          loadedSeries,
          loadedShelves,
          loadedFonts,
          loadedContinue,
          loadedRecent,
          loadedAniList,
          loadedRestoredBooks,
        ] = await Promise.all([
          getPortablePaths(),
          getSettings(),
          listCategories(),
          listLibrarySources(),
          listSeries(),
          listShelves(),
          loadCustomFonts(),
          listBooks({ categorySlug: "continue", sort: "recent-read" }),
          listBooks({ sort: "recent-read", limit: 1 }),
          anilistGetStatus().catch(() => null),
          savedNav?.surface === "reader" && savedNav.selectedBookId !== null
            ? listBooksByIds([savedNav.selectedBookId]).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!active) return;
        setPaths(loadedPaths);
        setSettings(loadedSettings);
        setCategories(loadedCategories);
        setLibrarySources(loadedSources);

        const rawCategory = savedNav?.activeCategory ?? "all";
        const restoredCategory =
          rawCategory === "all" ||
          rawCategory === "continue" ||
          loadedCategories.some((c) => c.slug === rawCategory)
            ? rawCategory
            : "all";
        if (restoredCategory !== rawCategory) {
          setActiveCategory(restoredCategory);
        }

        const rawShelfId = savedNav?.activeShelfId ?? null;
        const restoredShelfId =
          rawShelfId !== null && loadedShelves.some((s) => s.id === rawShelfId)
            ? rawShelfId
            : null;
        if (restoredShelfId !== rawShelfId) {
          setActiveShelfId(restoredShelfId);
        }

        const filteredSeries =
          restoredCategory === "all" || restoredCategory === "continue"
            ? loadedSeries
            : loadedSeries.filter((s) => s.categorySlug === restoredCategory);
        setSeriesList(filteredSeries);

        if (savedNav?.selectedSeriesId !== null && savedNav?.selectedSeriesId !== undefined) {
          const foundSeries = loadedSeries.find(
            (s) => s.id === savedNav.selectedSeriesId
          );
          if (foundSeries) {
            setSelectedSeries(foundSeries);
          }
        }

        setContinueReadingBooks(loadedContinue);
        const restoredBook =
          savedNav?.surface === "reader" && savedNav.selectedBookId !== null
            ? loadedRestoredBooks.find((b) => b.id === savedNav.selectedBookId) ?? null
            : null;
        if (restoredBook) {
          setSelectedBook(restoredBook);
          setLastActiveBook(restoredBook);
          setSurface("reader");
        } else {
          const topRecent = loadedContinue[0] ?? loadedRecent[0];
          if (
            topRecent &&
            (topRecent.lastReadAt !== null ||
              topRecent.progressPercent > 0 ||
              topRecent.readingStatus === "reading")
          ) {
            setLastActiveBook(topRecent);
          }
        }

        setShelves(loadedShelves);
        setCustomFonts(loadedFonts);
        if (loadedAniList) {
          setAniListStatus(loadedAniList);
        }
        document.documentElement.setAttribute(
          "data-theme",
          loadedSettings.theme
        );
        document.documentElement.setAttribute(
          "data-library-size",
          loadedSettings.libraryCardSize
        );
        try {
          localStorage.setItem("olivereader-theme", loadedSettings.theme);
        } catch {
          // Ignore storage unavailability.
        }
      } catch (err) {
        console.error("Failed to initialize OliveReader:", err);
      } finally {
        if (active) {
          setNavHydrated(true);
          setIsLibraryReady(true);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  // Persist active navigation state across F5 / Ctrl+R reloads (session-scoped).
  useEffect(() => {
    if (!navHydrated) return;
    writeNavSession({
      surface,
      activeCategory,
      activeShelfId,
      selectedSeriesId: selectedSeries?.id ?? null,
      selectedBookId: selectedBook?.id ?? null,
      suwayomiOpen,
      viewMode,
      searchQuery,
    });
  }, [
    navHydrated,
    surface,
    activeCategory,
    activeShelfId,
    selectedSeries,
    selectedBook,
    suwayomiOpen,
    viewMode,
    searchQuery,
  ]);

  // Persist UI snapshot cache in sessionStorage (debounced) and flush before F5 reload.
  useEffect(() => {
    if (!navHydrated) return;
    const timer = window.setTimeout(() => {
      writeUiSnapshot(latestSnapshotRef.current);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [
    navHydrated,
    settings,
    categories,
    shelves,
    books,
    seriesList,
    continueReadingBooks,
    lastActiveBook,
    selectedSeries,
    selectedBook,
    anilistStatus,
  ]);

  useEffect(() => {
    if (!navHydrated) return;
    const handleBeforeUnload = () => {
      writeUiSnapshot(latestSnapshotRef.current);
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [navHydrated]);

  // Keep sidebar AniList badge in sync with live OAuth sign-in events.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    listen<AniListAccountStatusDto>("anilist-auth-updated", (event) => {
      if (!cancelled) setAniListStatus(event.payload);
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  // Query books and series whenever category, shelf, search, or sort changes.
  // Run immediately on the first mount (no 90ms delay) to avoid cold-start flicker.
  useEffect(() => {
    if (!hasQueriedInitialRef.current) {
      hasQueriedInitialRef.current = true;
      void refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode).finally(
        () => setIsLibraryReady(true)
      );
      if (activeShelfId === null) {
        void refreshSeries(activeCategory);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      void refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode);
      if (activeShelfId === null) {
        void refreshSeries(activeCategory);
      }
    }, 90);
    return () => window.clearTimeout(timer);
  }, [
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
    refreshBooks,
    refreshSeries,
  ]);

  // Apply theme & library card size attributes + persist theme hint for flash-free reloads.
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", settings.theme);
    try {
      localStorage.setItem("olivereader-theme", settings.theme);
    } catch {
      // Ignore storage unavailability.
    }
  }, [settings.theme]);

  useEffect(() => {
    document.documentElement.setAttribute(
      "data-library-size",
      settings.libraryCardSize
    );
  }, [settings.libraryCardSize]);

  // Listen to native Tauri window drag-and-drop when on Front Menu (and overlay is closed).
  useEffect(() => {
    if (surface !== "menu" || importOpen || !isTauriRuntime()) return;

    let unlisten: (() => void) | null = null;
    let active = true;

    (async () => {
      try {
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (!active) return;
          if (
            event.payload.type === "drop" &&
            event.payload.paths &&
            event.payload.paths.length > 0
          ) {
            setImportPreferredCategory(null);
            setImportInitialPaths(event.payload.paths);
            setImportOpen(true);
          }
        });
        if (active) {
          unlisten = stop;
        } else {
          stop();
        }
      } catch (err) {
        console.error("Failed to attach window drag-drop listener:", err);
      }
    })();

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [surface, importOpen]);

  // Load reading stats & unfiltered series list whenever the Stats drawer opens.
  useEffect(() => {
    if (!statsOpen) return;
    let active = true;
    setStatsLoading(true);
    Promise.all([getReadingStats(), listSeries()])
      .then(([data, allSeries]) => {
        if (active) {
          setStatsData(data);
          setStatsSeriesList(allSeries);
        }
      })
      .catch((err) => console.error("Failed to load reading stats:", err))
      .finally(() => {
        if (active) setStatsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statsOpen]);

  // Global suppression of WebView2's built-in Mouse Back/Forward navigation on release.
  useEffect(() => {
    const suppressSideButton = (event: MouseEvent) => {
      if (
        event.button === MOUSE_BACK_BUTTON ||
        event.button === MOUSE_FORWARD_BUTTON
      ) {
        event.preventDefault();
      }
    };

    window.addEventListener("mouseup", suppressSideButton);
    window.addEventListener("auxclick", suppressSideButton);
    return () => {
      window.removeEventListener("mouseup", suppressSideButton);
      window.removeEventListener("auxclick", suppressSideButton);
    };
  }, []);

  // Refresh menu lists cleanly after returning from Reader (after ReaderShell unmounts & flushes progress).
  useEffect(() => {
    const prev = prevSurfaceRef.current;
    prevSurfaceRef.current = surface;
    if (prev === "reader" && surface === "menu") {
      setSeriesDataVersion((v) => v + 1);
      void Promise.all([
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshSeries(activeCategory),
        refreshLastActiveBook(),
      ]);
    }
  }, [
    surface,
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
    refreshBooks,
    refreshLastActiveBook,
    refreshSeries,
  ]);

  // Global keyboard & mouse shortcuts respecting `settings.shortcuts`.
  useEffect(() => {
    const openSettingsCombo = settings.shortcuts.openSettings || "Ctrl+,";
    const openSearchCombo = settings.shortcuts.openSearch || "Ctrl+F";

    const hasChildBlockingModal = () =>
      importOpen ||
      managingShelf !== null ||
      pendingDeleteShelf !== null ||
      folderModal !== null ||
      pendingDeleteCategory !== null ||
      newBooksForProgress.length > 0 ||
      editingBook !== null ||
      editingSeries !== null;

    const isTextInputFocused = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      return Boolean(
        target &&
          ((target.tagName === "INPUT" &&
            (target as HTMLInputElement).type !== "range") ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
      );
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
      const typing = isTextInputFocused(event);

      if (matchesShortcut(event, openSettingsCombo)) {
        if (hasModifier || !typing) {
          if (
            importOpen ||
            managingShelf !== null ||
            pendingDeleteShelf !== null ||
            folderModal !== null ||
            pendingDeleteCategory !== null ||
            newBooksForProgress.length > 0
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          setSettingsOpen((open) => {
            const next = !open;
            if (next) {
              setStatsOpen(false);
              setEditingBook(null);
              setEditingSeries(null);
            }
            return next;
          });
          return;
        }
      }

      if (event.key === "Escape") {
        if (hasChildBlockingModal() || contextMenu) {
          return;
        }
        if (settingsOpen) {
          event.preventDefault();
          setSettingsOpen(false);
          return;
        }
        if (statsOpen) {
          event.preventDefault();
          setStatsOpen(false);
          return;
        }
      }

      if (
        surface === "menu" &&
        !settingsOpen &&
        !statsOpen &&
        !hasChildBlockingModal() &&
        !isModalOverlayOpen() &&
        matchesShortcut(event, openSearchCombo)
      ) {
        if (hasModifier || !typing) {
          event.preventDefault();
          searchInputRef.current?.focus();
        }
      }
    };

    const onMouseDown = (event: MouseEvent) => {
      if (
        event.button !== MOUSE_BACK_BUTTON &&
        event.button !== MOUSE_FORWARD_BUTTON
      ) {
        return;
      }

      const blockingOverlayOpen =
        settingsOpen ||
        editingBook !== null ||
        editingSeries !== null ||
        importOpen ||
        managingShelf !== null ||
        pendingDeleteShelf !== null ||
        folderModal !== null ||
        pendingDeleteCategory !== null ||
        newBooksForProgress.length > 0;

      if (matchesMouseShortcut(event, openSettingsCombo)) {
        if (
          importOpen ||
          managingShelf !== null ||
          pendingDeleteShelf !== null ||
          folderModal !== null ||
          pendingDeleteCategory !== null ||
          newBooksForProgress.length > 0
        ) {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        setSettingsOpen((open) => {
          const next = !open;
          if (next) {
            setStatsOpen(false);
            setEditingBook(null);
            setEditingSeries(null);
          }
          return next;
        });
        return;
      }

      if (surface !== "menu") {
        return;
      }

      if (blockingOverlayOpen) {
        return;
      }

      if (contextMenu) {
        if (event.button === MOUSE_BACK_BUTTON) {
          event.preventDefault();
          setContextMenu(null);
        }
        return;
      }

      if (statsOpen) {
        if (event.button === MOUSE_BACK_BUTTON) {
          event.preventDefault();
          setStatsOpen(false);
        }
        return;
      }

      if (matchesMouseShortcut(event, openSearchCombo)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        searchInputRef.current?.focus();
        return;
      }

      if (event.button === MOUSE_BACK_BUTTON) {
        event.preventDefault();
        navigateMenuHistory(-1);
      } else if (event.button === MOUSE_FORWARD_BUTTON) {
        event.preventDefault();
        navigateMenuHistory(1);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [
    surface,
    settingsOpen,
    statsOpen,
    editingBook,
    editingSeries,
    importOpen,
    suwayomiOpen,
    managingShelf,
    pendingDeleteShelf,
    folderModal,
    pendingDeleteCategory,
    contextMenu,
    newBooksForProgress.length,
    settings.shortcuts,
    navigateMenuHistory,
  ]);

  const handleUpdateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      void saveSettings(next).catch((err) => {
        console.error("Failed to save settings:", err);
      });
      return next;
    });
  }, []);

  const handleScanLibrary = useCallback(async () => {
    setIsScanning(true);
    try {
      const summary = await scanLibrary();
      setLastScan(summary);
      setCoverVersion((v) => v + 1);
      setSeriesDataVersion((v) => v + 1);
      await Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
      if (summary.addedBookIds && summary.addedBookIds.length > 0) {
        void promptProgressForAddedBooks(summary.addedBookIds);
      }
    } catch (err) {
      console.error("Library scan failed:", err);
    } finally {
      setIsScanning(false);
    }
  }, [
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
    promptProgressForAddedBooks,
    refreshBooks,
    refreshCategories,
    refreshLastActiveBook,
    refreshSeries,
    refreshShelves,
  ]);

  const handleOpenFolder = useCallback((target: PortableFolderTarget) => {
    void openPortableFolder(target).catch((err) => {
      console.error("Failed to open folder:", err);
    });
  }, []);

  const handleOpenBook = useCallback((book: BookListItem | null) => {
    setSelectedBook(book);
    if (book) {
      setLastActiveBook(book);
    }
    setActiveDrawer(null);
    setStatsOpen(false);
    setSurface("reader");
  }, []);

  const handleSwitchBookById = useCallback(
    async (bookId: number) => {
      const localMatch = books.find((b) => b.id === bookId);
      if (localMatch) {
        setSelectedBook(localMatch);
        setLastActiveBook(localMatch);
        setStatsOpen(false);
        setActiveDrawer(null);
        setSurface("reader");
        return;
      }
      try {
        const fetched = await listBooksByIds([bookId]);
        const match = fetched[0];
        if (match) {
          setSelectedBook(match);
          setLastActiveBook(match);
          setStatsOpen(false);
          setActiveDrawer(null);
          setSurface("reader");
        }
      } catch (err) {
        console.error("Failed to open book by id:", err);
      }
    },
    [books]
  );

  const handleBackToMenu = useCallback(() => {
    setActiveDrawer(null);
    setSurface("menu");
  }, []);

  const handleProgressPersisted = useCallback(
    (bookId: number, readingStatus: string, progressPercent: number) => {
      setBooks((prev) =>
        prev.map((item) =>
          item.id === bookId
            ? { ...item, readingStatus, progressPercent }
            : item
        )
      );
      setSelectedBook((prev) =>
        prev && prev.id === bookId
          ? { ...prev, readingStatus, progressPercent }
          : prev
      );
      setLastActiveBook((prev) =>
        prev && prev.id === bookId
          ? { ...prev, readingStatus, progressPercent }
          : prev
      );
    },
    []
  );

  const handleCreateShelf = useCallback(
    async (name: string) => {
      await createShelf(name);
      await refreshShelves();
    },
    [refreshShelves]
  );

  const handleDeleteShelf = useCallback(
    async (shelfId: number) => {
      try {
        await deleteShelf(shelfId);
        if (activeShelfId === shelfId) {
          setActiveShelfId(null);
          setActiveCategory("all");
        }
        if (managingShelf?.id === shelfId) {
          setManagingShelf(null);
        }
        setPendingDeleteShelf((prev) => (prev?.id === shelfId ? null : prev));
        await refreshShelves();
      } catch (err) {
        console.error("Failed to delete shelf:", err);
      }
    },
    [activeShelfId, managingShelf?.id, refreshShelves]
  );

  const handleToggleBookShelf = useCallback(
    async (shelfId: number, bookId: number) => {
      try {
        await toggleBookShelf(shelfId, bookId);
        await Promise.all([
          refreshShelves(),
          activeShelfId !== null
            ? refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode)
            : Promise.resolve(),
        ]);
      } catch (err) {
        console.error("Failed to update shelf membership:", err);
      }
    },
    [activeCategory, activeShelfId, refreshBooks, refreshShelves, searchQuery, sortMode]
  );

  const handleAddBookToShelf = useCallback(
    async (shelfId: number, bookId: number) => {
      const target = shelves.find((s) => s.id === shelfId);
      if (target?.bookIds?.includes(bookId)) {
        return;
      }
      await handleToggleBookShelf(shelfId, bookId);
    },
    [handleToggleBookShelf, shelves]
  );

  const handleAddSeriesToShelf = useCallback(
    async (shelfId: number, seriesId: number) => {
      try {
        await addSeriesToShelf(shelfId, seriesId);
        await Promise.all([
          refreshShelves(),
          activeShelfId === shelfId
            ? refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode)
            : Promise.resolve(),
        ]);
      } catch (err) {
        console.error("Failed to add series to shelf:", err);
      }
    },
    [activeCategory, activeShelfId, refreshBooks, refreshShelves, searchQuery, sortMode]
  );

  const handleQuickSetBookStatus = useCallback(
    async (book: BookListItem, status: "completed" | "unread") => {
      try {
        await batchUpdateReadingProgress([
          {
            bookId: book.id,
            readingStatus: status,
            progressPercent: status === "completed" ? 100 : 0,
          },
        ]);
        setSeriesDataVersion((v) => v + 1);
        await Promise.all([
          refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
          refreshSeries(activeCategory),
          refreshLastActiveBook(),
        ]);
      } catch (err) {
        console.error("Failed to update reading status:", err);
      }
    },
    [
      activeCategory,
      activeShelfId,
      refreshBooks,
      refreshLastActiveBook,
      refreshSeries,
      searchQuery,
      sortMode,
    ]
  );

  const handleOpenContextMenu = useCallback(
    (event: ReactMouseEvent | MouseEvent, target: ContextMenuTarget) => {
      event.preventDefault();
      event.stopPropagation();
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        target,
      });
    },
    []
  );

  // Sync delete-shelf confirmation dialog open state cleanly.
  useEffect(() => {
    const dialog = deleteShelfDialogRef.current;
    if (!dialog) return;
    if (pendingDeleteShelf) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [pendingDeleteShelf]);

  // Sync delete-category confirmation dialog open state cleanly.
  useEffect(() => {
    const dialog = deleteCategoryDialogRef.current;
    if (!dialog) return;
    if (pendingDeleteCategory) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [pendingDeleteCategory]);

  const handleDeleteCustomCategory = useCallback(
    async (category: CategorySummary) => {
      setDeleteCategoryError(null);
      try {
        await deleteCustomCategory(category.id);
        setPendingDeleteCategory(null);
        const nextCategory =
          activeCategory === category.slug ? "all" : activeCategory;
        if (activeCategory === category.slug) {
          setActiveCategory("all");
        }
        if (selectedSeries?.categorySlug === category.slug) {
          setSelectedSeries(null);
        }
        setSeriesDataVersion((v) => v + 1);
        await Promise.all([
          refreshCategories(),
          refreshLibrarySources(),
          refreshSeries(nextCategory),
          refreshShelves(),
          refreshBooks(nextCategory, activeShelfId, searchQuery, sortMode),
          refreshLastActiveBook(),
        ]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("Failed to delete library folder:", err);
        setDeleteCategoryError(msg);
      }
    },
    [
      activeCategory,
      activeShelfId,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshLibrarySources,
      refreshSeries,
      refreshShelves,
      searchQuery,
      selectedSeries?.categorySlug,
      sortMode,
    ]
  );

  const handleFolderModalSaved = useCallback(
    (saved: CategorySummary) => {
      setFolderModal(null);
      setSeriesDataVersion((v) => v + 1);
      void Promise.all([
        refreshCategories(),
        refreshLibrarySources(),
        refreshSeries(activeCategory),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
      ]);
      if (folderModal?.mode === "create") {
        setSelectedSeries(null);
        setActiveShelfId(null);
        setActiveCategory(saved.slug);
      }
    },
    [
      activeCategory,
      activeShelfId,
      folderModal?.mode,
      refreshBooks,
      refreshCategories,
      refreshLibrarySources,
      refreshSeries,
      searchQuery,
      sortMode,
    ]
  );

  // Global contextmenu fallback so WebView2's native Inspect/Reload menu never appears.
  useEffect(() => {
    const onWindowContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const rawTarget = event.target;
      if (
        rawTarget instanceof HTMLTextAreaElement ||
        (rawTarget instanceof HTMLInputElement &&
          !["checkbox", "radio", "range", "button", "submit", "reset", "file"].includes(
            rawTarget.type
          ))
      ) {
        setContextMenu({
          x: event.clientX,
          y: event.clientY,
          target: { kind: "input", element: rawTarget },
        });
        return;
      }
      if (surface === "reader") {
        const selectedText = window.getSelection()?.toString().trim() ?? "";
        let mangaImage:
          | { bookId: number; entryPath: string; pageNumber: number | null }
          | undefined;
        if (rawTarget instanceof HTMLElement) {
          const imgHost = rawTarget.closest<HTMLElement>(
            "[data-manga-book-id][data-manga-resource-path]"
          );
          if (imgHost) {
            const bookId = Number(imgHost.dataset.mangaBookId);
            const entryPath = imgHost.dataset.mangaResourcePath;
            const pageRaw = imgHost.dataset.mangaPageNumber;
            const parsedPage = pageRaw ? Number(pageRaw) : NaN;
            if (Number.isFinite(bookId) && bookId > 0 && entryPath) {
              mangaImage = {
                bookId,
                entryPath,
                pageNumber:
                  Number.isFinite(parsedPage) && parsedPage > 0
                    ? Math.floor(parsedPage)
                    : null,
              };
            }
          }
        }
        setContextMenu({
          x: event.clientX,
          y: event.clientY,
          target: { kind: "reader", selectedText, mangaImage },
        });
        return;
      }
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        target: { kind: "workspace" },
      });
    };

    window.addEventListener("contextmenu", onWindowContextMenu);
    return () => window.removeEventListener("contextmenu", onWindowContextMenu);
  }, [surface]);

  useEffect(() => {
    return () => {
      if (clipboardToastTimerRef.current !== null) {
        window.clearTimeout(clipboardToastTimerRef.current);
        clipboardToastTimerRef.current = null;
      }
    };
  }, []);

  const showClipboardToast = useCallback((message: string) => {
    setClipboardToast(message);
    if (clipboardToastTimerRef.current !== null) {
      window.clearTimeout(clipboardToastTimerRef.current);
    }
    clipboardToastTimerRef.current = window.setTimeout(() => {
      clipboardToastTimerRef.current = null;
      setClipboardToast(null);
    }, 2000);
  }, []);

  const handleCopyMangaImage = useCallback(
    (bookId: number, entryPath: string, pageNumber: number | null) => {
      void copyMangaPageImage(bookId, entryPath)
        .then(() => {
          showClipboardToast(
            pageNumber !== null ? `Page ${pageNumber} copied` : "Image copied"
          );
        })
        .catch((err) => {
          console.error("Failed to copy manga image:", err);
          showClipboardToast("Failed to copy image");
        });
    },
    [showClipboardToast]
  );

  // Global listener for persistent Suwayomi download queue progress & auto-rescan completion.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let unlistenQueue: (() => void) | null = null;
    let unlistenScan: (() => void) | null = null;

    suwayomiGetDownloadQueue()
      .then((snap) => {
        if (!cancelled) setSuwayomiQueue(snap);
      })
      .catch(() => {});

    listen<SuwayomiDownloadQueueSnapshot>("suwayomi-queue-updated", (event) => {
      if (!cancelled) setSuwayomiQueue(event.payload);
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenQueue = stop;
      })
      .catch(() => {});

    listen<ScanSummary>("suwayomi-queue-scan-complete", (event) => {
      if (cancelled) return;
      const summary = event.payload;
      setLastScan(summary);
      setCoverVersion((v) => v + 1);
      setSeriesDataVersion((v) => v + 1);
      const { activeCategory: cat, activeShelfId: shelfId, searchQuery: sq, sortMode: sm } =
        filterRef.current;
      void Promise.all([
        refreshCategories(),
        refreshSeries(cat),
        refreshShelves(),
        refreshBooks(cat, shelfId, sq, sm),
        refreshLastActiveBook(),
      ]);
      showClipboardToast(
        summary.added > 0
          ? `Library updated: ${summary.added} new chapter${summary.added === 1 ? "" : "s"}`
          : "Library rescanned after downloads"
      );
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlistenScan = stop;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlistenQueue) unlistenQueue();
      if (unlistenScan) unlistenScan();
    };
  }, [
    refreshBooks,
    refreshCategories,
    refreshLastActiveBook,
    refreshSeries,
    refreshShelves,
    showClipboardToast,
  ]);

  const handleOpenImport = useCallback(
    (initialPaths?: string[], preferredCategoryFolder?: string) => {
      setImportInitialPaths(initialPaths ?? []);
      setImportPreferredCategory(preferredCategoryFolder ?? null);
      setImportOpen(true);
    },
    []
  );

  const handleImported = useCallback(
    (result: ImportCommandResult) => {
      setLastScan(result.scan);
      setCoverVersion((v) => v + 1);
      void Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
      if (result.scan.addedBookIds && result.scan.addedBookIds.length > 0) {
        setImportOpen(false);
        setImportInitialPaths([]);
        setImportPreferredCategory(null);
        void promptProgressForAddedBooks(result.scan.addedBookIds);
      }
    },
    [
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      promptProgressForAddedBooks,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshSeries,
      refreshShelves,
    ]
  );

  const handleSeriesUpdated = useCallback(
    (updated: SeriesSummary, originalSeriesId: number) => {
      setEditingSeries(null);
      setSeriesDataVersion((v) => v + 1);
      menuHistoryRef.current.entries = menuHistoryRef.current.entries.map(
        (entry) =>
          entry.kind === "series" &&
          (entry.series.id === originalSeriesId || entry.series.id === updated.id)
            ? { ...entry, series: updated }
            : entry
      );
      setSelectedSeries((prev) =>
        prev && (prev.id === originalSeriesId || prev.id === updated.id)
          ? updated
          : prev
      );
      void Promise.all([
        refreshLibrarySources(),
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
    },
    [
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshLibrarySources,
      refreshSeries,
      refreshShelves,
    ]
  );

  const findSeriesForBook = useCallback(
    (book: BookListItem): SeriesSummary | null => {
      if (!book.seriesName) return null;
      return (
        (selectedSeries &&
        selectedSeries.name === book.seriesName &&
        selectedSeries.categorySlug === book.categorySlug
          ? selectedSeries
          : null) ??
        seriesList.find(
          (s) =>
            s.name === book.seriesName && s.categorySlug === book.categorySlug
        ) ??
        null
      );
    },
    [selectedSeries, seriesList]
  );

  const getSeriesThumbnailState = useCallback(
    (book: BookListItem) => {
      const matched = findSeriesForBook(book);
      if (!matched) return null;
      const pool = matched.customCoverBookIds ?? [];
      return {
        inPool: pool.includes(book.id),
        poolSize: pool.length,
      };
    },
    [findSeriesForBook]
  );

  const handleSetBookAsSeriesThumbnail = useCallback(
    async (book: BookListItem) => {
      if (!book.seriesName) return;
      let matched = findSeriesForBook(book);
      if (!matched) {
        try {
          const all = await listSeries(book.categorySlug);
          matched = all.find((s) => s.name === book.seriesName) ?? null;
        } catch {
          matched = null;
        }
      }
      if (!matched) {
        showClipboardToast("Could not find parent series");
        return;
      }

      const currentPool = matched.customCoverBookIds ?? [];
      const alreadyInPool = currentPool.includes(book.id);
      const nextPool = alreadyInPool
        ? currentPool.filter((id) => id !== book.id)
        : [...currentPool, book.id];

      try {
        const updated = await setSeriesCoverBooks(matched.id, nextPool);
        setCoverVersion((v) => v + 1);
        setSeriesDataVersion((v) => v + 1);
        menuHistoryRef.current.entries = menuHistoryRef.current.entries.map(
          (entry) =>
            entry.kind === "series" && entry.series.id === updated.id
              ? { ...entry, series: updated }
              : entry
        );
        setSelectedSeries((prev) =>
          prev && prev.id === updated.id ? updated : prev
        );
        await refreshSeries(activeCategory);
        showClipboardToast(
          alreadyInPool
            ? "Removed from series thumbnails"
            : nextPool.length >= 2
              ? `Added to series thumbnails (${nextPool.length} selected)`
              : "Series thumbnail updated"
        );
      } catch (err) {
        console.error("Failed to update series thumbnails:", err);
        showClipboardToast("Failed to update series thumbnails");
      }
    },
    [
      activeCategory,
      findSeriesForBook,
      refreshSeries,
      showClipboardToast,
    ]
  );

  const handleQuickSetSeriesStatus = useCallback(
    async (series: SeriesSummary, status: "completed" | "unread") => {
      try {
        const updated = await updateSeriesMetadata({
          seriesId: series.id,
          name: series.name,
          categorySlug: series.categorySlug,
          applyAuthor: false,
          applyDescription: false,
          readingStatus: status,
        });
        setSeriesDataVersion((v) => v + 1);
        setSelectedSeries((prev) =>
          prev && prev.id === series.id ? updated : prev
        );
        await Promise.all([
          refreshCategories(),
          refreshSeries(activeCategory),
          refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
          refreshLastActiveBook(),
        ]);
      } catch (err) {
        console.error("Failed to update series status:", err);
        showClipboardToast("Failed to update series");
      }
    },
    [
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshSeries,
      showClipboardToast,
    ]
  );

  const handleMetadataSaved = useCallback(
    (updatedBook: BookListItem, coverChanged?: boolean) => {
      setEditingBook(null);
      if (coverChanged) {
        setCoverVersion((v) => v + 1);
      }
      setSeriesDataVersion((v) => v + 1);
      setSelectedBook((prev) =>
        prev && prev.id === updatedBook.id ? updatedBook : prev
      );
      void Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
    },
    [
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshSeries,
      refreshShelves,
    ]
  );

  const handleBookDeleted = useCallback(
    (bookId: number) => {
      setEditingBook(null);
      if (selectedBook?.id === bookId) {
        setSelectedBook(null);
        setActiveDrawer(null);
        setSurface("menu");
      }
      if (lastActiveBook?.id === bookId) {
        setLastActiveBook(null);
      }
      setSeriesDataVersion((v) => v + 1);
      void Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory).then(() => undefined),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
      if (selectedSeries) {
        void listSeries().then((all) => {
          if (!all.some((s) => s.id === selectedSeries.id)) {
            setSelectedSeries(null);
          }
        });
      }
    },
    [
      selectedBook?.id,
      lastActiveBook?.id,
      selectedSeries,
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      refreshBooks,
      refreshCategories,
      refreshLastActiveBook,
      refreshSeries,
      refreshShelves,
    ]
  );

  const activeSeries = selectedSeries
    ? seriesList.find((s) => s.id === selectedSeries.id) ?? selectedSeries
    : null;

  const defaultImportCategoryFolder =
    importPreferredCategory ??
    categories.find((c) => c.slug === activeCategory)?.folderName ??
    categories[0]?.folderName ??
    "Books";

  return (
    <div className="app-shell">
      {surface === "menu" ? (
        <FrontMenu
          paths={paths}
          categories={categories}
          books={books}
          continueReadingBooks={continueReadingBooks}
          lastActiveBook={lastActiveBook}
          seriesList={seriesList}
          shelves={shelves}
          activeCategory={activeCategory}
          activeShelfId={activeShelfId}
          isInitialLoading={!isLibraryReady}
          selectedSeries={activeSeries}
          searchQuery={searchQuery}
          searchShortcutLabel={formatShortcutLabel(
            settings.shortcuts.openSearch || "Ctrl+F"
          )}
          sortMode={sortMode}
          viewMode={viewMode}
          libraryCardSize={settings.libraryCardSize}
          isScanning={isScanning}
          lastScan={lastScan}
          coverVersion={coverVersion}
          seriesDataVersion={seriesDataVersion}
          searchInputRef={searchInputRef}
          onSelectCategory={setActiveCategory}
          onSelectShelf={setActiveShelfId}
          onCreateShelf={handleCreateShelf}
          onDeleteShelf={handleDeleteShelf}
          onRequestDeleteShelf={(shelf) => setPendingDeleteShelf(shelf)}
          onManageShelfBooks={(shelf) => setManagingShelf(shelf)}
          onAddBookToShelf={handleAddBookToShelf}
          onOpenContextMenu={handleOpenContextMenu}
          focusNewShelfTrigger={focusNewShelfTrigger}
          onSelectSeries={setSelectedSeries}
          onSearchChange={setSearchQuery}
          onSortChange={(nextSort) =>
            handleUpdateSettings({ librarySortMode: nextSort })
          }
          onViewModeChange={setViewMode}
          onLibraryCardSizeChange={(size) =>
            handleUpdateSettings({ libraryCardSize: size })
          }
          onScanLibrary={() => void handleScanLibrary()}
          onOpenImport={handleOpenImport}
          suwayomiOpen={suwayomiOpen}
          suwayomiQueue={suwayomiQueue}
          anilistStatus={anilistStatus}
          settings={settings}
          onOpenSuwayomi={() => {
            setSettingsOpen(false);
            setStatsOpen(false);
            setAniListOpen(false);
            setEditingBook(null);
            setEditingSeries(null);
            setSelectedSeries(null);
            setSuwayomiOpen(true);
          }}
          onCloseSuwayomi={() => setSuwayomiOpen(false)}
          onOpenAniList={() => {
            setSettingsOpen(false);
            setStatsOpen(false);
            setEditingBook(null);
            setEditingSeries(null);
            setAniListOpen(true);
          }}
          onUpdateSettings={handleUpdateSettings}
          onSuwayomiDownloaded={(result) => {
            setLastScan(result.scan);
            setCoverVersion((v) => v + 1);
            setSeriesDataVersion((v) => v + 1);
            void Promise.all([
              refreshCategories(),
              refreshSeries(activeCategory),
              refreshShelves(),
              refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
              refreshLastActiveBook(),
            ]);
          }}
          onCreateCategory={() => setFolderModal({ mode: "create", category: null })}
          onEditCategory={(cat) => setFolderModal({ mode: "edit", category: cat })}
          onRequestDeleteCategory={(cat) => setPendingDeleteCategory(cat)}
          onSeriesProgressUpdated={() => {
            setSeriesDataVersion((v) => v + 1);
            void Promise.all([
              refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
              refreshSeries(activeCategory),
              refreshLastActiveBook(),
            ]);
          }}
          onEditSeries={(series) => {
            setSettingsOpen(false);
            setStatsOpen(false);
            setEditingBook(null);
            setEditingSeries(series);
          }}
          onEditBook={(book) => {
            setSettingsOpen(false);
            setStatsOpen(false);
            setEditingSeries(null);
            setEditingBook(book);
          }}
          onOpenStats={() => {
            setSettingsOpen(false);
            setEditingBook(null);
            setEditingSeries(null);
            setStatsOpen(true);
          }}
          onOpenFolder={handleOpenFolder}
          onOpenSettings={() => {
            setStatsOpen(false);
            setEditingBook(null);
            setEditingSeries(null);
            setSettingsOpen(true);
          }}
          onOpenBook={handleOpenBook}
        />
      ) : (
        <ReaderShell
          book={selectedBook}
          settings={settings}
          activeDrawer={activeDrawer}
          customFonts={customFonts}
          onCustomFontsChanged={setCustomFonts}
          onSetActiveDrawer={setActiveDrawer}
          onBackToMenu={handleBackToMenu}
          onUpdateSettings={handleUpdateSettings}
          onOpenFolder={handleOpenFolder}
          onEditBook={(book) => {
            setSettingsOpen(false);
            setStatsOpen(false);
            setEditingBook(book);
          }}
          onSwitchBook={handleOpenBook}
          onSwitchBookById={(id) => void handleSwitchBookById(id)}
          onProgressPersisted={handleProgressPersisted}
        />
      )}

      {settingsOpen && (
        <SettingsDrawer
          paths={paths}
          settings={settings}
          categories={categories}
          shelves={shelves}
          librarySources={librarySources}
          onClose={() => {
            setSettingsOpen(false);
            void anilistGetStatus()
              .then(setAniListStatus)
              .catch(() => {});
          }}
          onUpdateSettings={handleUpdateSettings}
          onOpenFolder={handleOpenFolder}
          onCreateCategory={() =>
            setFolderModal({ mode: "create", category: null })
          }
          onEditCategory={(cat) =>
            setFolderModal({ mode: "edit", category: cat })
          }
          onRequestDeleteCategory={(cat) => setPendingDeleteCategory(cat)}
          onCategoryCreated={() => void refreshCategories()}
          onCreateShelf={handleCreateShelf}
          onManageShelfBooks={(shelf) => setManagingShelf(shelf)}
          onRequestDeleteShelf={(shelf) => setPendingDeleteShelf(shelf)}
          onSourcesChanged={(addedBookIds) => {
            void Promise.all([
              refreshLibrarySources(),
              refreshCategories(),
              refreshSeries(activeCategory),
              refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
              refreshLastActiveBook(),
            ]);
            if (addedBookIds && addedBookIds.length > 0) {
              void promptProgressForAddedBooks(addedBookIds);
            }
          }}
        />
      )}

      {editingBook && (
        <MetadataEditorDrawer
          book={editingBook}
          categories={categories}
          shelves={shelves}
          coverVersion={coverVersion}
          onClose={() => setEditingBook(null)}
          onSaved={handleMetadataSaved}
          onDeleted={(bookId) => handleBookDeleted(bookId)}
        />
      )}

      {editingSeries && (
        <SeriesEditorDrawer
          series={editingSeries}
          categories={categories}
          shelves={shelves}
          coverVersion={coverVersion}
          onClose={() => setEditingSeries(null)}
          onSaved={handleSeriesUpdated}
        />
      )}

      <ImportDropOverlay
        open={importOpen}
        categories={categories}
        shelves={shelves}
        initialPaths={importInitialPaths}
        defaultCategoryFolder={defaultImportCategoryFolder}
        onClose={() => {
          setImportOpen(false);
          setImportInitialPaths([]);
          setImportPreferredCategory(null);
        }}
        onImported={handleImported}
        onCategoryCreated={() => void refreshCategories()}
        onShelfCreated={() => void refreshShelves()}
        onSourcesChanged={(addedBookIds) => {
          void Promise.all([
            refreshLibrarySources(),
            refreshCategories(),
            refreshSeries(activeCategory),
            refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
            refreshLastActiveBook(),
          ]);
          if (addedBookIds && addedBookIds.length > 0) {
            setImportOpen(false);
            setImportInitialPaths([]);
            setImportPreferredCategory(null);
            void promptProgressForAddedBooks(addedBookIds);
          }
        }}
      />

      <NewBooksProgressModal
        books={newBooksForProgress}
        coverVersion={coverVersion}
        onClose={() => setNewBooksForProgress([])}
        onSaved={() => {
          setNewBooksForProgress([]);
          setCoverVersion((v) => v + 1);
          void Promise.all([
            refreshCategories(),
            refreshSeries(activeCategory),
            refreshShelves(),
            refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
            refreshLastActiveBook(),
          ]);
        }}
      />

      <ManageShelfBooksModal
        shelf={managingShelf}
        coverVersion={coverVersion}
        onClose={() => setManagingShelf(null)}
        onSaved={() => {
          setManagingShelf(null);
          void Promise.all([
            refreshShelves(),
            activeShelfId !== null
              ? refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode)
              : Promise.resolve(),
          ]);
        }}
      />

      <dialog
        ref={deleteShelfDialogRef}
        className="olive-modal-dialog"
        style={{ width: "min(420px, calc(100vw - 32px))" }}
        aria-labelledby={deleteShelfTitleId}
        onCancel={() => setPendingDeleteShelf(null)}
        onClose={() => setPendingDeleteShelf(null)}
      >
        <header className="progress-modal-header">
          <div style={{ minWidth: 0 }}>
            <h1 id={deleteShelfTitleId} className="progress-modal-title">
              Delete Shelf &ldquo;{pendingDeleteShelf?.name ?? ""}&rdquo;?
            </h1>
            <p className="progress-modal-subtitle">
              Only this custom shelf will be removed. All of your books and
              reading progress stay safe in your library.
            </p>
          </div>
        </header>
        <footer className="progress-modal-footer">
          <span />
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              autoFocus
              onClick={() => setPendingDeleteShelf(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                if (pendingDeleteShelf) {
                  void handleDeleteShelf(pendingDeleteShelf.id);
                }
              }}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              Delete Shelf
            </button>
          </div>
        </footer>
      </dialog>

      <EditLibraryFolderModal
        open={folderModal !== null}
        mode={folderModal?.mode ?? "create"}
        category={folderModal?.category ?? null}
        onClose={() => setFolderModal(null)}
        onSaved={handleFolderModalSaved}
        onRequestDelete={(cat) => setPendingDeleteCategory(cat)}
      />

      <dialog
        ref={deleteCategoryDialogRef}
        className="olive-modal-dialog"
        style={{ width: "min(440px, calc(100vw - 32px))" }}
        aria-labelledby={deleteCategoryTitleId}
        onCancel={() => {
          setPendingDeleteCategory(null);
          setDeleteCategoryError(null);
        }}
        onClose={() => {
          setPendingDeleteCategory(null);
          setDeleteCategoryError(null);
        }}
      >
        <header className="progress-modal-header">
          <div style={{ minWidth: 0 }}>
            <h1 id={deleteCategoryTitleId} className="progress-modal-title">
              Delete Library Folder &ldquo;{pendingDeleteCategory?.name ?? ""}&rdquo;?
            </h1>
            <p className="progress-modal-subtitle">
              Only this custom library folder will be removed. Any books inside
              it will be moved safely to Books, and no files will be deleted.
            </p>
            {deleteCategoryError && (
              <p className="desk-meta" role="alert" style={{ marginTop: 8 }}>
                {deleteCategoryError}
              </p>
            )}
          </div>
        </header>
        <footer className="progress-modal-footer">
          <span />
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              autoFocus
              onClick={() => {
                setPendingDeleteCategory(null);
                setDeleteCategoryError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                if (pendingDeleteCategory) {
                  void handleDeleteCustomCategory(pendingDeleteCategory);
                }
              }}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              Delete Folder
            </button>
          </div>
        </footer>
      </dialog>

      <AppContextMenu
        menu={contextMenu}
        shelves={shelves}
        activeShelfId={activeShelfId}
        currentBook={selectedBook}
        zenRailAutoHide={settings.zenRailAutoHide}
        onClose={() => setContextMenu(null)}
        onOpenBook={(book) => handleOpenBook(book)}
        onEditBook={(book) => {
          setSettingsOpen(false);
          setStatsOpen(false);
          setEditingSeries(null);
          setEditingBook(book);
        }}
        getSeriesThumbnailState={getSeriesThumbnailState}
        onSetBookAsSeriesThumbnail={(book) =>
          void handleSetBookAsSeriesThumbnail(book)
        }
        onSetBookStatus={(book, status) =>
          void handleQuickSetBookStatus(book, status)
        }
        onToggleBookShelf={(shelfId, bookId) =>
          void handleToggleBookShelf(shelfId, bookId)
        }
        onOpenNewShelf={() => {
          setSurface("menu");
          setFocusNewShelfTrigger((n) => n + 1);
        }}
        onSelectSeries={(series) => {
          setSurface("menu");
          setSuwayomiOpen(false);
          setSelectedSeries(series);
        }}
        onEditSeries={(series) => {
          setSettingsOpen(false);
          setStatsOpen(false);
          setEditingBook(null);
          setEditingSeries(series);
        }}
        onSetSeriesStatus={(series, status) =>
          void handleQuickSetSeriesStatus(series, status)
        }
        onAddSeriesToShelf={(shelfId, seriesId) =>
          void handleAddSeriesToShelf(shelfId, seriesId)
        }
        onSelectShelf={(shelfId) => {
          setSurface("menu");
          setSuwayomiOpen(false);
          setSelectedSeries(null);
          setActiveShelfId(shelfId);
        }}
        onManageShelfBooks={(shelf) => setManagingShelf(shelf)}
        onRequestDeleteShelf={(shelf) => setPendingDeleteShelf(shelf)}
        onSelectCategory={(slug) => {
          setSurface("menu");
          setSuwayomiOpen(false);
          setSelectedSeries(null);
          setActiveShelfId(null);
          setActiveCategory(slug);
        }}
        onEditCategory={(cat) => setFolderModal({ mode: "edit", category: cat })}
        onImportIntoCategory={(cat) => handleOpenImport(undefined, cat.folderName)}
        onRequestDeleteCategory={(cat) => setPendingDeleteCategory(cat)}
        onReaderOpenDrawer={(drawer) => setActiveDrawer(drawer)}
        onReaderToggleZenRail={() =>
          handleUpdateSettings({ zenRailAutoHide: !settings.zenRailAutoHide })
        }
        onCopyMangaImage={handleCopyMangaImage}
        onBackToMenu={handleBackToMenu}
        onOpenImport={() => handleOpenImport()}
        onScanLibrary={() => void handleScanLibrary()}
        onOpenLibraryFolder={() => handleOpenFolder("library")}
        onOpenStats={() => {
          setSettingsOpen(false);
          setEditingBook(null);
          setEditingSeries(null);
          setStatsOpen(true);
        }}
        onOpenSettings={() => {
          setStatsOpen(false);
          setEditingBook(null);
          setEditingSeries(null);
          setSettingsOpen(true);
        }}
      />

      {/* In-window Reading Stats Overlay */}
      {statsOpen && (
        <>
          <div
            className="settings-backdrop"
            onClick={() => setStatsOpen(false)}
            aria-hidden="true"
          />
          <aside
            className="settings-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Reading Statistics"
          >
            <header className="drawer-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <BarChart3 size={16} strokeWidth={1.75} aria-hidden="true" />
                <h2 className="drawer-title">Reading Stats</h2>
              </div>
              <button
                type="button"
                className="btn btn-icon btn-ghost"
                onClick={() => setStatsOpen(false)}
                aria-label="Close reading statistics"
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </header>

            <div className="drawer-body olive-scroll">
              {statsLoading || !statsData ? (
                <p className="desk-meta">Loading reading statistics...</p>
              ) : (
                <>
                  <div className="stats-kpi-grid">
                    <div className="stats-kpi-card">
                      <div className="stats-kpi-value">
                        {statsData.totalBooks}
                      </div>
                      <div className="stats-kpi-label">Total Books</div>
                    </div>
                    <div className="stats-kpi-card">
                      <div className="stats-kpi-value">
                        {statsData.totalPages}
                      </div>
                      <div className="stats-kpi-label">Pages Turned</div>
                    </div>
                    <div className="stats-kpi-card">
                      <div className="stats-kpi-value">
                        {statsData.booksInProgress}
                      </div>
                      <div className="stats-kpi-label">In Progress</div>
                    </div>
                    <div className="stats-kpi-card">
                      <div className="stats-kpi-value">
                        {statsData.booksCompleted}
                      </div>
                      <div className="stats-kpi-label">Completed</div>
                    </div>
                  </div>

                  {/* Library Completion Rate */}
                  {statsData.totalBooks > 0 && (() => {
                    const readPct = (statsData.booksCompleted / statsData.totalBooks) * 100;
                    const readingPct = (statsData.booksInProgress / statsData.totalBooks) * 100;
                    const unreadPct = Math.max(0, 100 - readPct - readingPct);
                    return (
                      <div className="control-group">
                        <div className="control-label">
                          <span>Library Completion</span>
                          <span>{Math.round(statsData.completionRate)}% read</span>
                        </div>
                        <div className="stats-row">
                          <div
                            className="stats-stacked-bar"
                            role="img"
                            aria-label={`${statsData.booksCompleted} read, ${statsData.booksInProgress} in progress, ${statsData.booksUnread} unread`}
                          >
                            {readPct > 0 && (
                              <span
                                className="stats-seg stats-seg-read"
                                style={{ width: `${readPct}%` }}
                              />
                            )}
                            {readingPct > 0 && (
                              <span
                                className="stats-seg stats-seg-reading"
                                style={{ width: `${readingPct}%` }}
                              />
                            )}
                            {unreadPct > 0 && (
                              <span
                                className="stats-seg stats-seg-unread"
                                style={{ width: `${unreadPct}%` }}
                              />
                            )}
                          </div>
                          <div className="stats-legend">
                            <span className="stats-legend-item">
                              <span className="stats-swatch stats-seg-read" aria-hidden="true" />
                              Read: {statsData.booksCompleted}
                            </span>
                            <span className="stats-legend-item">
                              <span className="stats-swatch stats-seg-reading" aria-hidden="true" />
                              In Progress: {statsData.booksInProgress}
                            </span>
                            <span className="stats-legend-item">
                              <span className="stats-swatch stats-seg-unread" aria-hidden="true" />
                              Unread: {statsData.booksUnread}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Series Completion Progress */}
                  {statsData.series.length > 0 && (
                    <div className="control-group">
                      <div className="control-label">
                        <span>Series Progress</span>
                        <span>{statsData.series.length}</span>
                      </div>
                      {statsData.series.map((ser) => {
                        const pct = Math.min(100, Math.max(0, Math.round(ser.averageProgress)));
                        const matched =
                          statsSeriesList.find((s) => s.id === ser.id) ??
                          seriesList.find((s) => s.id === ser.id);
                        return (
                          <div key={ser.id} className="stats-row">
                            <div className="stats-row-head">
                              {matched ? (
                                <button
                                  type="button"
                                  className="ann-jump-btn"
                                  onClick={() => {
                                    setStatsOpen(false);
                                    setSurface("menu");
                                    setSuwayomiOpen(false);
                                    setActiveShelfId(null);
                                    setActiveCategory("all");
                                    setSelectedSeries(matched);
                                  }}
                                >
                                  {ser.name}
                                </button>
                              ) : (
                                <span style={{ fontSize: 13, fontWeight: 600 }}>
                                  {ser.name}
                                </span>
                              )}
                              <span className="desk-meta">{pct}%</span>
                            </div>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="book-card-meta">
                              <span>{ser.categoryName}</span>
                              <span>
                                {ser.completedBooks} of {ser.totalBooks} read
                                {ser.inProgressBooks > 0
                                  ? ` / ${ser.inProgressBooks} reading`
                                  : ""}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Breakdown by Folder / Category */}
                  {statsData.categories.length > 0 && (
                    <div className="control-group">
                      <div className="control-label">
                        <span>By Folder</span>
                        <span>{statsData.categories.length}</span>
                      </div>
                      {statsData.categories.map((cat) => {
                        const readPct = cat.totalBooks > 0 ? (cat.completedBooks / cat.totalBooks) * 100 : 0;
                        const readingPct = cat.totalBooks > 0 ? (cat.inProgressBooks / cat.totalBooks) * 100 : 0;
                        const unreadPct = Math.max(0, 100 - readPct - readingPct);
                        return (
                          <div key={cat.slug} className="stats-row">
                            <div className="stats-row-head">
                              <span style={{ fontSize: 13, fontWeight: 600 }}>
                                {cat.name}
                              </span>
                              <span className="desk-meta">
                                {cat.totalBooks} {cat.totalBooks === 1 ? "book" : "books"}
                              </span>
                            </div>
                            <div className="stats-stacked-bar" style={{ height: 6 }}>
                              {readPct > 0 && (
                                <span
                                  className="stats-seg stats-seg-read"
                                  style={{ width: `${readPct}%` }}
                                />
                              )}
                              {readingPct > 0 && (
                                <span
                                  className="stats-seg stats-seg-reading"
                                  style={{ width: `${readingPct}%` }}
                                />
                              )}
                              {unreadPct > 0 && (
                                <span
                                  className="stats-seg stats-seg-unread"
                                  style={{ width: `${unreadPct}%` }}
                                />
                              )}
                            </div>
                            <div className="book-card-meta">
                              <span>
                                {cat.completedBooks} read / {cat.inProgressBooks} reading / {cat.unreadBooks} unread
                              </span>
                              <span>
                                {cat.pagesTurned > 0
                                  ? `${cat.pagesTurned} pages`
                                  : formatFileSize(cat.totalSizeBytes)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Library Overview: Storage & Format Mix */}
                  {statsData.totalBooks > 0 && (
                    <div className="control-group">
                      <div className="control-label">
                        <span>Library Overview</span>
                        <span>{formatFileSize(statsData.totalLibrarySizeBytes)}</span>
                      </div>
                      <div className="stats-row" style={{ gap: 8 }}>
                        {statsData.formats.map((fmt) => {
                          const sharePct =
                            statsData.totalBooks > 0
                              ? (fmt.count / statsData.totalBooks) * 100
                              : 0;
                          return (
                            <div key={fmt.format} className="stats-format-item">
                              <div className="stats-row-head">
                                <span className="stats-format-label">
                                  {fmt.format === "folder" ? "IMAGE FOLDER" : fmt.format.toUpperCase()}
                                </span>
                                <span className="desk-meta">
                                  {fmt.count} ({Math.round(sharePct)}%) / {formatFileSize(fmt.totalSizeBytes)}
                                </span>
                              </div>
                              <div className="progress-track">
                                <div
                                  className="progress-fill"
                                  style={{ width: `${sharePct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="control-group">
                    <div className="control-label">
                      <span>Volume Progress</span>
                      <span>{statsData.perBook.length}</span>
                    </div>
                    {statsData.perBook.length === 0 ? (
                      <p className="desk-meta">
                        Open a book and turn a few pages to start tracking your
                        reading progress.
                      </p>
                    ) : (
                      statsData.perBook.map((item) => {
                        const pct = Math.min(
                          100,
                          Math.max(0, Math.round(item.progressPercent))
                        );
                        return (
                          <div key={item.bookId} className="stats-row">
                            <div className="stats-row-head">
                              <button
                                type="button"
                                className="ann-jump-btn"
                                onClick={() =>
                                  void handleSwitchBookById(item.bookId)
                                }
                              >
                                {item.title}
                              </button>
                              <span className="desk-meta">{pct}%</span>
                            </div>
                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="book-card-meta">
                              <span>
                                {item.categoryName} /{" "}
                                {item.format.toUpperCase()}
                              </span>
                              <span>
                                {item.readingStatus === "completed"
                                  ? "Completed"
                                  : item.totalPagesRead > 0
                                    ? `${item.totalPagesRead} pages turned`
                                    : "In Progress"}
                              </span>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          </aside>
        </>
      )}

      {anilistOpen && (
        <AniListModal
          onClose={() => {
            setAniListOpen(false);
            void anilistGetStatus()
              .then(setAniListStatus)
              .catch(() => {});
          }}
          onStatusChange={setAniListStatus}
        />
      )}

      {clipboardToast && (
        <div
          className="reader-toast"
          role="status"
          aria-live="polite"
          style={
            surface === "menu"
              ? { left: "50%" }
              : {
                  ["--reader-rail-offset" as string]: settings.zenRailAutoHide
                    ? "0px"
                    : "48px",
                }
          }
        >
          <Check size={14} strokeWidth={2} aria-hidden="true" />
          <span>{clipboardToast}</span>
        </div>
      )}
    </div>
  );
}
