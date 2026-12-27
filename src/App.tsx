import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { BarChart3, Trash2, X } from "lucide-react";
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
import { SettingsDrawer } from "./components/SettingsDrawer";
import { loadCustomFonts, type CustomFontEntry } from "./lib/customFonts";
import {
  MOUSE_BACK_BUTTON,
  MOUSE_FORWARD_BUTTON,
  addSeriesToShelf,
  batchUpdateReadingProgress,
  createShelf,
  deleteCustomCategory,
  deleteShelf,
  formatFileSize,
  getPortablePaths,
  getReadingStats,
  getSettings,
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
  toggleBookShelf,
} from "./lib/ipc";
import {
  DEFAULT_SETTINGS,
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
  type ViewMode,
} from "./types/olive";

type AppSurface = "menu" | "reader";

export function App() {
  const [surface, setSurface] = useState<AppSurface>("menu");
  const [paths, setPaths] = useState<PortablePathsDto | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [categories, setCategories] = useState<CategorySummary[]>([]);
  const [librarySources, setLibrarySources] = useState<LibrarySourceDto[]>([]);
  const [books, setBooks] = useState<BookListItem[]>([]);
  const [lastActiveBook, setLastActiveBook] = useState<BookListItem | null>(null);
  const [seriesList, setSeriesList] = useState<SeriesSummary[]>([]);
  const [shelves, setShelves] = useState<ShelfSummary[]>([]);
  const [customFonts, setCustomFonts] = useState<CustomFontEntry[]>([]);

  const [activeCategory, setActiveCategory] = useState<string>("all");
  const [activeShelfId, setActiveShelfId] = useState<number | null>(null);
  const [selectedSeries, setSelectedSeries] = useState<SeriesSummary | null>(
    null
  );
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortMode, setSortMode] = useState<SortMode>("recent-added");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [lastScan, setLastScan] = useState<ScanSummary | null>(null);
  const [coverVersion, setCoverVersion] = useState<number>(0);

  const [selectedBook, setSelectedBook] = useState<BookListItem | null>(null);
  const [activeDrawer, setActiveDrawer] = useState<ReaderDrawerId | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [editingBook, setEditingBook] = useState<BookListItem | null>(null);

  const [importOpen, setImportOpen] = useState<boolean>(false);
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
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);
  const [focusNewShelfTrigger, setFocusNewShelfTrigger] = useState<number>(0);

  const deleteShelfDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteShelfTitleId = useId();
  const deleteCategoryDialogRef = useRef<HTMLDialogElement | null>(null);
  const deleteCategoryTitleId = useId();

  const [statsOpen, setStatsOpen] = useState<boolean>(false);
  const [statsData, setStatsData] = useState<ReadingStatsDto | null>(null);
  const [statsLoading, setStatsLoading] = useState<boolean>(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  type MenuHistoryEntry =
    | { kind: "category"; categorySlug: string }
    | { kind: "shelf"; shelfId: number }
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
    entries: [{ kind: "category", categorySlug: "all" }],
    index: 0,
    navigating: false,
  });

  // Track Main Menu navigation history for Mouse Back/Forward buttons.
  useEffect(() => {
    const history = menuHistoryRef.current;
    if (history.navigating) {
      history.navigating = false;
      return;
    }

    const nextEntry: MenuHistoryEntry = selectedSeries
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
      (nextEntry.kind === "category"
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
  }, [activeCategory, activeShelfId, selectedSeries]);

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

        history.index = nextIdx;
        history.navigating = true;

        if (entry.kind === "category") {
          setSelectedSeries(null);
          setActiveShelfId(null);
          setActiveCategory(entry.categorySlug);
        } else if (entry.kind === "shelf") {
          setSelectedSeries(null);
          setActiveShelfId(entry.shelfId);
        } else {
          const freshSeries =
            seriesList.find((s) => s.id === entry.series.id) ?? entry.series;
          setActiveCategory(entry.parentCategory);
          setActiveShelfId(entry.parentShelfId);
          setSelectedSeries(freshSeries);
        }
        return;
      }
    },
    [categories, shelves, seriesList]
  );

  const refreshBooks = useCallback(
    async (
      categorySlug: string,
      shelfId: number | null,
      search: string,
      sort: SortMode
    ) => {
      try {
        if (shelfId !== null) {
          const shelfBooks = await listShelfBooks(shelfId);
          const q = search.trim().toLowerCase();
          const filtered = q
            ? shelfBooks.filter(
                (b) =>
                  b.title.toLowerCase().includes(q) ||
                  (b.author ?? "").toLowerCase().includes(q) ||
                  (b.seriesName ?? "").toLowerCase().includes(q)
              )
            : shelfBooks;
          setBooks(filtered);
        } else {
          const result = await listBooks({ categorySlug, search, sort });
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
    try {
      const slugArg =
        categorySlug === "all" || categorySlug === "continue"
          ? undefined
          : categorySlug;
      const result = await listSeries(slugArg);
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
        limit: 1,
      });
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
        ] = await Promise.all([
          getPortablePaths(),
          getSettings(),
          listCategories(),
          listLibrarySources(),
          listSeries(),
          listShelves(),
          loadCustomFonts(),
          listBooks({ categorySlug: "continue", sort: "recent-read", limit: 1 }),
          listBooks({ sort: "recent-read", limit: 1 }),
        ]);
        if (!active) return;
        setPaths(loadedPaths);
        setSettings(loadedSettings);
        setCategories(loadedCategories);
        setLibrarySources(loadedSources);
        setSeriesList(loadedSeries);
        const topRecent = loadedContinue[0] ?? loadedRecent[0];
        if (
          topRecent &&
          (topRecent.lastReadAt !== null ||
            topRecent.progressPercent > 0 ||
            topRecent.readingStatus === "reading")
        ) {
          setLastActiveBook(topRecent);
        }
        setShelves(loadedShelves);
        setCustomFonts(loadedFonts);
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
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  // Query books and series whenever category, shelf, search, or sort changes.
  useEffect(() => {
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

  // Load reading stats whenever the Stats drawer opens.
  useEffect(() => {
    if (!statsOpen) return;
    let active = true;
    setStatsLoading(true);
    getReadingStats()
      .then((data) => {
        if (active) setStatsData(data);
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

  // Global keyboard & mouse shortcuts respecting `settings.shortcuts`.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (matchesShortcut(event, settings.shortcuts.openSettings || "Ctrl+,")) {
        event.preventDefault();
        setSettingsOpen((open) => !open);
        return;
      }

      if (event.key === "Escape") {
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (statsOpen) {
          setStatsOpen(false);
          return;
        }
      }

      if (
        surface === "menu" &&
        !settingsOpen &&
        !statsOpen &&
        !editingBook &&
        !importOpen &&
        newBooksForProgress.length === 0 &&
        matchesShortcut(event, settings.shortcuts.openSearch || "Ctrl+F")
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };

    const onMouseDown = (event: MouseEvent) => {
      if (
        event.button !== MOUSE_BACK_BUTTON &&
        event.button !== MOUSE_FORWARD_BUTTON
      ) {
        return;
      }

      if (matchesMouseShortcut(event, settings.shortcuts.openSettings)) {
        event.preventDefault();
        setSettingsOpen((open) => !open);
        return;
      }

      if (surface !== "menu") {
        return;
      }

      const blockingOverlayOpen =
        settingsOpen ||
        editingBook !== null ||
        importOpen ||
        managingShelf !== null ||
        pendingDeleteShelf !== null ||
        folderModal !== null ||
        pendingDeleteCategory !== null ||
        newBooksForProgress.length > 0;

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
    importOpen,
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
        setActiveDrawer(null);
        setSurface("reader");
        return;
      }
      try {
        const allBooks = await listBooks({});
        const match = allBooks.find((b) => b.id === bookId);
        if (match) {
          setSelectedBook(match);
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
    void Promise.all([
      refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
      refreshSeries(activeCategory),
      refreshLastActiveBook(),
    ]);
  }, [
    activeCategory,
    activeShelfId,
    searchQuery,
    sortMode,
    refreshBooks,
    refreshLastActiveBook,
    refreshSeries,
  ]);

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
      try {
        await createShelf(name);
        await refreshShelves();
      } catch (err) {
        console.error("Failed to create shelf:", err);
      }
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
        setCoverVersion((v) => v + 1);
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
      try {
        await deleteCustomCategory(category.id);
        setPendingDeleteCategory(null);
        const nextCategory =
          activeCategory === category.slug ? "all" : activeCategory;
        if (activeCategory === category.slug) {
          setActiveCategory("all");
        }
        await Promise.all([
          refreshCategories(),
          refreshLibrarySources(),
          refreshSeries(nextCategory),
          refreshShelves(),
          refreshBooks(nextCategory, activeShelfId, searchQuery, sortMode),
        ]);
      } catch (err) {
        console.error("Failed to delete library folder:", err);
      }
    },
    [
      activeCategory,
      activeShelfId,
      refreshBooks,
      refreshCategories,
      refreshLibrarySources,
      refreshSeries,
      refreshShelves,
      searchQuery,
      sortMode,
    ]
  );

  const handleFolderModalSaved = useCallback(
    (saved: CategorySummary) => {
      setFolderModal(null);
      void Promise.all([
        refreshCategories(),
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
        setContextMenu({
          x: event.clientX,
          y: event.clientY,
          target: { kind: "reader", selectedText },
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

  const handleMetadataSaved = useCallback(
    (updatedBook: BookListItem, coverChanged?: boolean) => {
      setEditingBook(null);
      if (coverChanged) {
        setCoverVersion((v) => v + 1);
      }
      setSelectedBook((prev) =>
        prev && prev.id === updatedBook.id ? updatedBook : prev
      );
      void Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
      ]);
    },
    [
      activeCategory,
      activeShelfId,
      searchQuery,
      sortMode,
      refreshBooks,
      refreshCategories,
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
      void Promise.all([
        refreshCategories(),
        refreshSeries(activeCategory),
        refreshShelves(),
        refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
        refreshLastActiveBook(),
      ]);
    },
    [
      selectedBook?.id,
      lastActiveBook?.id,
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
          lastActiveBook={lastActiveBook}
          seriesList={seriesList}
          shelves={shelves}
          activeCategory={activeCategory}
          activeShelfId={activeShelfId}
          selectedSeries={activeSeries}
          searchQuery={searchQuery}
          sortMode={sortMode}
          viewMode={viewMode}
          libraryCardSize={settings.libraryCardSize}
          isScanning={isScanning}
          lastScan={lastScan}
          coverVersion={coverVersion}
          searchInputRef={searchInputRef}
          onSelectCategory={setActiveCategory}
          onSelectShelf={setActiveShelfId}
          onCreateShelf={handleCreateShelf}
          onDeleteShelf={handleDeleteShelf}
          onManageShelfBooks={(shelf) => setManagingShelf(shelf)}
          onAddBookToShelf={handleAddBookToShelf}
          onOpenContextMenu={handleOpenContextMenu}
          focusNewShelfTrigger={focusNewShelfTrigger}
          onSelectSeries={setSelectedSeries}
          onSearchChange={setSearchQuery}
          onSortChange={setSortMode}
          onViewModeChange={setViewMode}
          onLibraryCardSizeChange={(size) =>
            handleUpdateSettings({ libraryCardSize: size })
          }
          onScanLibrary={() => void handleScanLibrary()}
          onOpenImport={handleOpenImport}
          onCreateCategory={() => setFolderModal({ mode: "create", category: null })}
          onEditCategory={(cat) => setFolderModal({ mode: "edit", category: cat })}
          onRequestDeleteCategory={(cat) => setPendingDeleteCategory(cat)}
          onSeriesProgressUpdated={() => {
            setCoverVersion((v) => v + 1);
            void Promise.all([
              refreshBooks(activeCategory, activeShelfId, searchQuery, sortMode),
              refreshSeries(activeCategory),
              refreshLastActiveBook(),
            ]);
          }}
          onEditBook={(book) => setEditingBook(book)}
          onOpenStats={() => setStatsOpen(true)}
          onOpenFolder={handleOpenFolder}
          onOpenSettings={() => setSettingsOpen(true)}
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
          onEditBook={(book) => setEditingBook(book)}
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
          onClose={() => setSettingsOpen(false)}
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
        onCancel={() => setPendingDeleteCategory(null)}
        onClose={() => setPendingDeleteCategory(null)}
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
          </div>
        </header>
        <footer className="progress-modal-footer">
          <span />
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn"
              autoFocus
              onClick={() => setPendingDeleteCategory(null)}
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
        onEditBook={(book) => setEditingBook(book)}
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
          setSelectedSeries(series);
        }}
        onAddSeriesToShelf={(shelfId, seriesId) =>
          void handleAddSeriesToShelf(shelfId, seriesId)
        }
        onSelectShelf={(shelfId) => {
          setSurface("menu");
          setSelectedSeries(null);
          setActiveShelfId(shelfId);
        }}
        onManageShelfBooks={(shelf) => setManagingShelf(shelf)}
        onRequestDeleteShelf={(shelf) => setPendingDeleteShelf(shelf)}
        onSelectCategory={(slug) => {
          setSurface("menu");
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
        onBackToMenu={handleBackToMenu}
        onOpenImport={() => handleOpenImport()}
        onScanLibrary={() => void handleScanLibrary()}
        onOpenLibraryFolder={() => handleOpenFolder("library")}
        onOpenStats={() => setStatsOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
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
                        const matched = seriesList.find((s) => s.id === ser.id);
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
    </div>
  );
}
