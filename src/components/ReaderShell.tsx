import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Home,
  Info,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { loadCustomFonts, formatCssFontFamily, type CustomFontEntry } from "../lib/customFonts";
import {
  anilistGetBookSeriesLink,
  anilistSyncSeriesNow,
  anilistUpdateSeriesLink,
  createBookmark,
  deleteBookmark,
  exportAnnotations,
  formatFileSize,
  getNextInSeries,
  getShortcutBinding,
  isModalOverlayOpen,
  listBookmarks,
  matchesAnyMouseShortcut,
  matchesAnyShortcut,
  matchesMouseShortcut,
  matchesShortcut,
  recordReadingSession,
  saveReadingProgress,
} from "../lib/ipc";
import {
  MangaReader,
  type MangaControlRequest,
  type MangaJumpRequest,
  type MangaPageMeta,
  type MangaProgressUpdate,
} from "../readers/manga/MangaReader";
import {
  ReflowableReader,
  searchReflowableBook,
  type BookSearchHit,
  type ReflowableBookmarkPick,
  type ReflowableChapterSummary,
  type ReflowableProgressEvent,
  type ReflowableTocItem,
} from "../readers/reflowable/ReflowableReader";
import { parseAnchor } from "../readers/reflowable/paginator";
import {
  THEME_OPTIONS,
  type AniListSeriesLinkDto,
  type AppSettings,
  type BookLayoutMode,
  type BookListItem,
  type BookmarkDto,
  type ExportAnnotationsResult,
  type MangaDirection,
  type MangaLayoutMode,
  type PortableFolderTarget,
  type ReaderDrawerId,
  type ThemeId,
} from "../types/olive";

interface ReaderShellProps {
  book: BookListItem | null;
  settings: AppSettings;
  activeDrawer: ReaderDrawerId | null;
  customFonts: CustomFontEntry[];
  onCustomFontsChanged: (fonts: CustomFontEntry[]) => void;
  onSetActiveDrawer: (drawer: ReaderDrawerId | null) => void;
  onBackToMenu: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onOpenFolder: (target: PortableFolderTarget) => void;
  onEditBook: (book: BookListItem) => void;
  onSwitchBook: (nextBook: BookListItem) => void;
  onSwitchBookById: (bookId: number) => void;
  onProgressPersisted?: (
    bookId: number,
    readingStatus: string,
    progressPercent: number
  ) => void;
}

type ReaderEngineKind = "welcome" | "manga" | "reflowable" | "pdf" | "unsupported";

function detectReaderEngine(book: BookListItem | null): ReaderEngineKind {
  if (!book) return "welcome";
  const fmt = book.format.toLowerCase();
  if (book.isFolder || fmt === "cbz" || fmt === "cb7" || fmt === "cbr" || fmt === "folder") {
    return "manga";
  }
  if (fmt === "epub" || fmt === "txt" || fmt === "md" || fmt === "markdown") {
    return "reflowable";
  }
  if (fmt === "pdf") {
    return "pdf";
  }
  return "unsupported";
}

interface SampleChapter {
  id: string;
  title: string;
  runningHead: string;
  leftHeading: string;
  leftParagraphs: string[];
  rightHeading: string;
  rightParagraphs: string[];
}

const WELCOME_CHAPTERS: SampleChapter[] = [
  {
    id: "ch-1",
    title: "Chapter I — The Quiet Desk",
    runningHead: "Olive Reader Welcome Volume",
    leftHeading: "Chapter I — The Quiet Desk",
    leftParagraphs: [
      "A good reader disappears behind the printed page. No browser tabs accumulate along the top edge, no pop-up alerts pull your eye from the sentence in front of you, and no stray folders scatter across the operating system.",
      "Everything belonging to Olive Reader resides in one folder: your categorized library on one side, and your database, settings, cached covers, fonts, and daily logs cleanly tucked inside data.",
      "Use the slim vertical button rail on the left to pop out the Table of Contents, In-Book Search, Bookmarks, Appearance settings, or Book Information. Each menu slides over the margin as an overlay, keeping the text beneath completely still.",
    ],
    rightHeading: "Reading With Warm Paper",
    rightParagraphs: [
      "Typography defaults to Literata, bundled locally so the app opens identically on an offline laptop or USB drive. Drop your own .ttf, .otf, or .woff2 fonts into data/fonts/ and select them right from Appearance.",
      "Switch freely between Parchment & Olive, Aged Sepia, Candlelight Dusk, and Midnight Ink. Adjust text size, line spacing, and layout mode—Open-Book Spread, Single Page, or Continuous Scroll—without leaving the current volume.",
      "On narrower windows, the spread collapses gracefully into a crisp single page so lines remain comfortable to scan from edge to edge.",
    ],
  },
  {
    id: "ch-2",
    title: "Chapter II — Books & Manga Together",
    runningHead: "Unified Architecture",
    leftHeading: "Chapter II — Books & Manga Together",
    leftParagraphs: [
      "Reflowable books and fixed-layout manga share the same library, search index, and side-rail shell while using rendering pipelines tailored to their medium.",
      "CBZ, CB7, CBR, and loose image folders stream directly through the custom olive:// protocol backed by a bounded 96 MiB in-memory LRU cache, with smart wide splash-page detection, right-to-left manga defaults, cover-page offsets, and webtoon vertical scroll.",
      "EPUB 2/3, TXT, and Markdown volumes render with open-book pagination, inline footnote popups, light-novel illustration framing, and in-book full-text search.",
    ],
    rightHeading: "Easy To Move",
    rightParagraphs: [
      "Because paths inside your library folder are stored relative to the app folder, moving Olive Reader from drive E: to drive F: leaves every series and bookmark intact.",
      "Fast partial BLAKE3 hashes help recognize renamed or reorganized volumes automatically on the next library scan, preserving your reading progress wherever you file your collection.",
      "Your bookmarks stay saved locally and export cleanly to Markdown or JSON inside data/exports/.",
    ],
  },
  {
    id: "ch-3",
    title: "Chapter III — Placing Your Library",
    runningHead: "Folder Guide",
    leftHeading: "Chapter III — Placing Your Library",
    leftParagraphs: [
      "Drag and drop files directly onto the Front Menu or place them into library/Books, library/Light Novels, library/Manga, library/Comics, or library/Documents. Adding a new top-level folder inside library automatically creates a matching category.",
      "Nest volumes inside a subfolder such as library/Manga/Series Title/Volume 01.cbz and Olive Reader groups them cleanly under that series with cover thumbnails cached in data/cache/covers/.",
      "Every keyboard shortcut can be customized from Settings, and your reading progress is summarized locally in the Reading Stats panel.",
    ],
    rightHeading: "Side-Rail Shortcuts",
    rightParagraphs: [
      "Press T to toggle the Table of Contents, A for Appearance & Layout, Ctrl+F for Search, Z for Zen auto-hide rail mode, and Escape to close the active overlay panel or return to the Front Menu.",
      "Enable Zen mode from the bottom of the left rail when you want only the open book on screen. Move your pointer toward the left edge or press Z whenever you need the controls again.",
    ],
  },
];

const DRAWER_TITLES: Record<ReaderDrawerId, string> = {
  toc: "Table of Contents",
  search: "In-Book Search",
  annotations: "Bookmarks",
  appearance: "Appearance & Layout",
  info: "Book Information",
};

export function ReaderShell({
  book,
  settings,
  activeDrawer,
  customFonts,
  onCustomFontsChanged,
  onSetActiveDrawer,
  onBackToMenu,
  onUpdateSettings,
  onOpenFolder,
  onEditBook,
  onSwitchBook,
  onSwitchBookById,
  onProgressPersisted,
}: ReaderShellProps) {
  const engine = detectReaderEngine(book);

  // Welcome preview chapter state
  const [chapterIndex, setChapterIndex] = useState(0);
  const [railRevealed, setRailRevealed] = useState(false);
  const railRef = useRef<HTMLElement | null>(null);

  // Reflowable book state
  const [reflowToc, setReflowToc] = useState<ReflowableTocItem[]>([]);
  const [reflowChapters, setReflowChapters] = useState<ReflowableChapterSummary[]>([]);
  const [reflowTocReady, setReflowTocReady] = useState(false);
  const [reflowTargetAnchor, setReflowTargetAnchor] = useState<string | null>(null);
  const [reflowTargetHref, setReflowTargetHref] = useState<string | null>(null);
  const [reflowHighlightQuery, setReflowHighlightQuery] = useState<string | null>(null);

  // Manga reader state
  const [mangaMeta, setMangaMeta] = useState<MangaPageMeta | null>(null);
  const [mangaJumpRequest, setMangaJumpRequest] = useState<MangaJumpRequest | null>(null);
  const mangaJumpSeqRef = useRef(0);
  const [mangaDirectionRequest, setMangaDirectionRequest] = useState<{
    direction: MangaDirection;
    seq: number;
  } | null>(null);
  const mangaDirectionSeqRef = useRef(0);
  const [mangaControlRequest, setMangaControlRequest] =
    useState<MangaControlRequest | null>(null);
  const mangaControlSeqRef = useRef(0);
  const [mangaOpenAtEndBookId, setMangaOpenAtEndBookId] = useState<number | null>(null);
  const [mangaPageInput, setMangaPageInput] = useState<string>("");

  // In-book search state
  const [inBookQuery, setInBookQuery] = useState("");
  const [reflowSearchHits, setReflowSearchHits] = useState<BookSearchHit[]>([]);
  const [isSearchingBook, setIsSearchingBook] = useState(false);

  // Next volume in series (for non-manga books too)
  const [nextSeriesBook, setNextSeriesBook] = useState<BookListItem | null>(null);

  // Linked AniList tracking for current book's series
  const [anilistLink, setAniListLink] = useState<AniListSeriesLinkDto | null>(null);
  const [anilistBusy, setAniListBusy] = useState(false);

  useEffect(() => {
    const bid = book?.id ?? null;
    if (!bid) {
      setAniListLink(null);
      return;
    }
    let cancelled = false;
    anilistGetBookSeriesLink(bid)
      .then((link) => {
        if (!cancelled) setAniListLink(link);
      })
      .catch(() => {
        if (!cancelled) setAniListLink(null);
      });

    let unlisten: (() => void) | null = null;
    listen<AniListSeriesLinkDto>("anilist-sync-updated", (event) => {
      if (!cancelled) {
        setAniListLink((prev) =>
          prev && prev.seriesId === event.payload.seriesId ? event.payload : prev
        );
      }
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
  }, [book?.id]);

  // Current reading location (for bookmarking & progress persistence)
  const [currentAnchor, setCurrentAnchor] = useState<string>("");
  const [currentLocationLabel, setCurrentLocationLabel] = useState<string>("");
  const [currentProgressPct, setCurrentProgressPct] = useState<number>(
    book?.progressPercent ?? 0
  );

  // Annotations state (bookmarks, exports)
  const [bookmarks, setBookmarks] = useState<BookmarkDto[]>([]);
  const [bookmarkLabelInput, setBookmarkLabelInput] = useState("");
  const [isPickingBookmark, setIsPickingBookmark] = useState(false);
  const [pendingBookmarkLabel, setPendingBookmarkLabel] = useState("");
  const [flashBookmarkRequest, setFlashBookmarkRequest] = useState<{
    anchor: string;
    seq: number;
  } | null>(null);
  const flashBookmarkSeqRef = useRef(0);
  const [bookmarkToast, setBookmarkToast] = useState<string | null>(null);
  const bookmarkToastTimerRef = useRef<number | null>(null);
  const [exportResult, setExportResult] = useState<ExportAnnotationsResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  // Custom font reloading indicator
  const [isReloadingFonts, setIsReloadingFonts] = useState(false);

  // Progress save debounce + page-turn tracking refs
  const pendingProgressRef = useRef<{
    bookId: number;
    readingStatus: string;
    progressPercent: number;
    progressAnchor: string;
  } | null>(null);
  const progressTimerRef = useRef<number | null>(null);
  const visitedAnchorsRef = useRef<Set<string>>(new Set());
  const activeBookIdRef = useRef<number | null>(book?.id ?? null);
  const isBookCompletedRef = useRef<boolean>(book?.readingStatus === "completed");
  const bookProgressSnapshotRef = useRef<number>(book?.progressPercent ?? 0);
  bookProgressSnapshotRef.current = book?.progressPercent ?? 0;

  const flushProgressAndSession = useCallback(
    (closingBookId: number | null) => {
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }

      const pending = pendingProgressRef.current;
      if (pending && (closingBookId === null || pending.bookId === closingBookId)) {
        pendingProgressRef.current = null;
        void saveReadingProgress(
          pending.bookId,
          pending.readingStatus,
          pending.progressPercent,
          pending.progressAnchor
        ).catch((err) => console.error("Failed to flush reading progress:", err));
        onProgressPersisted?.(
          pending.bookId,
          pending.readingStatus,
          pending.progressPercent
        );
      }

      if (closingBookId !== null) {
        const pagesRead = Math.max(0, visitedAnchorsRef.current.size - 1);
        visitedAnchorsRef.current.clear();
        if (pagesRead > 0) {
          const now = new Date().toISOString();
          void recordReadingSession(closingBookId, now, now, 0, pagesRead).catch(
            (err) => console.error("Failed to record page turns:", err)
          );
        }
      }
    },
    [onProgressPersisted]
  );

  // Reset per-book state whenever `book.id` changes.
  useEffect(() => {
    const bookId = book?.id ?? null;
    activeBookIdRef.current = bookId;
    visitedAnchorsRef.current = new Set();
    setMangaOpenAtEndBookId((prev) =>
      bookId !== null && prev === bookId ? prev : null
    );

    setReflowToc([]);
    setReflowChapters([]);
    setReflowTocReady(false);
    setReflowTargetAnchor(null);
    setReflowTargetHref(null);
    setReflowHighlightQuery(null);
    setMangaMeta(null);
    setMangaJumpRequest(null);
    setMangaDirectionRequest(null);
    setMangaControlRequest(null);
    setMangaPageInput("");
    setInBookQuery("");
    setReflowSearchHits([]);
    setNextSeriesBook(null);
    setCurrentAnchor("");
    setCurrentLocationLabel("");
    setCurrentProgressPct(bookProgressSnapshotRef.current);
    setBookmarks([]);
    setBookmarkLabelInput("");
    setIsPickingBookmark(false);
    setPendingBookmarkLabel("");
    setFlashBookmarkRequest(null);
    setBookmarkToast(null);
    if (bookmarkToastTimerRef.current !== null) {
      window.clearTimeout(bookmarkToastTimerRef.current);
      bookmarkToastTimerRef.current = null;
    }
    setExportResult(null);
    setExportError(null);

    if (bookId === null) return;

    let cancelled = false;
    (async () => {
      try {
        const [loadedBookmarks, nextInSeries] = await Promise.all([
          listBookmarks(bookId),
          getNextInSeries(bookId),
        ]);
        if (cancelled) return;
        setBookmarks(loadedBookmarks);
        setNextSeriesBook(nextInSeries);
      } catch (err) {
        console.error("Failed to load reader annotations/series:", err);
      }
    })();

    return () => {
      cancelled = true;
      flushProgressAndSession(bookId);
    };
    // Depend ONLY on book?.id so background progress updates never reset ToC/chapters.
  }, [book?.id, flushProgressAndSession]);

  // Keep completed status ref and displayed progress synced so explicit resets from Metadata Editor take effect.
  useEffect(() => {
    isBookCompletedRef.current = book?.readingStatus === "completed";
    if (book) {
      setCurrentProgressPct(book.progressPercent);
    }
  }, [book?.id, book?.readingStatus, book?.progressPercent]);

  // Flush pending progress immediately when the window/app closes.
  useEffect(() => {
    const handleUnload = () => {
      flushProgressAndSession(activeBookIdRef.current);
    };
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
    };
  }, [flushProgressAndSession]);

  const scheduleProgressSave = useCallback(
    (
      bookId: number,
      readingStatus: string,
      progressPercent: number,
      progressAnchor: string
    ) => {
      if (readingStatus === "completed") {
        isBookCompletedRef.current = true;
      } else if (isBookCompletedRef.current) {
        visitedAnchorsRef.current.add(progressAnchor);
        setCurrentAnchor(progressAnchor);
        return;
      }

      visitedAnchorsRef.current.add(progressAnchor);
      setCurrentAnchor(progressAnchor);
      setCurrentProgressPct(progressPercent);

      pendingProgressRef.current = {
        bookId,
        readingStatus,
        progressPercent,
        progressAnchor,
      };

      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
      }

      progressTimerRef.current = window.setTimeout(() => {
        progressTimerRef.current = null;
        const latest = pendingProgressRef.current;
        if (!latest) return;
        pendingProgressRef.current = null;
        void saveReadingProgress(
          latest.bookId,
          latest.readingStatus,
          latest.progressPercent,
          latest.progressAnchor
        ).catch((err) => console.error("Failed to save reading progress:", err));
        onProgressPersisted?.(
          latest.bookId,
          latest.readingStatus,
          latest.progressPercent
        );
      }, 250);
    },
    [onProgressPersisted]
  );

  // Stable callbacks for ReflowableReader
  const handleReflowProgress = useCallback(
    (progress: ReflowableProgressEvent) => {
      const status =
        progress.progressPercent >= 99.5
          ? "completed"
          : progress.progressPercent > 0
            ? "reading"
            : "unread";
      setCurrentLocationLabel(
        progress.chapterTitle?.trim() ||
          (progress.currentPage ? `Page ${progress.currentPage}` : "")
      );
      scheduleProgressSave(
        progress.bookId,
        status,
        progress.progressPercent,
        progress.anchor
      );
    },
    [scheduleProgressSave]
  );

  const handleReflowTocLoaded = useCallback(
    (toc: ReflowableTocItem[], chapters: ReflowableChapterSummary[]) => {
      setReflowToc(toc);
      setReflowChapters(chapters);
      setReflowTocReady(true);
    },
    []
  );

  // Stable callbacks for MangaReader
  const handleMangaProgress = useCallback(
    (update: MangaProgressUpdate) => {
      setCurrentLocationLabel(
        `Page ${update.pageIndex + 1} / ${update.totalPages}`
      );
      scheduleProgressSave(
        update.bookId,
        update.readingStatus,
        update.progressPercent,
        update.progressAnchor
      );
    },
    [scheduleProgressSave]
  );

  const handleMangaMetaChange = useCallback((meta: MangaPageMeta) => {
    setMangaMeta(meta);
  }, []);

  const handlePrevVolume = useCallback(
    (
      prevBookId: number,
      _prevTitle?: string | null,
      options?: { preferEnd?: boolean }
    ) => {
      setMangaOpenAtEndBookId(options?.preferEnd ? prevBookId : null);
      onSwitchBookById(prevBookId);
    },
    [onSwitchBookById]
  );

  const handleNextVolume = useCallback(
    (nextBookId: number) => {
      setMangaOpenAtEndBookId(null);
      onSwitchBookById(nextBookId);
    },
    [onSwitchBookById]
  );

  const handleSelectVolume = useCallback(
    (targetBookId: number) => {
      if (targetBookId === book?.id) return;
      setMangaOpenAtEndBookId(null);
      onSwitchBookById(targetBookId);
    },
    [book?.id, onSwitchBookById]
  );

  // Debounced real in-book search for Reflowable books
  useEffect(() => {
    if (engine !== "reflowable" || !book) {
      setReflowSearchHits([]);
      setIsSearchingBook(false);
      return;
    }

    const q = inBookQuery.trim();
    if (q.length < 2) {
      setReflowSearchHits([]);
      setIsSearchingBook(false);
      setReflowHighlightQuery(null);
      return;
    }

    let cancelled = false;
    setIsSearchingBook(true);
    const timer = window.setTimeout(() => {
      searchReflowableBook(book.id, q, 200)
        .then((hits) => {
          if (!cancelled) {
            setReflowSearchHits(hits);
            setIsSearchingBook(false);
          }
        })
        .catch((err) => {
          console.error("In-book search failed:", err);
          if (!cancelled) {
            setReflowSearchHits([]);
            setIsSearchingBook(false);
          }
        });
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [engine, book, inBookQuery]);

  // Welcome preview chapter & search
  const chapter = WELCOME_CHAPTERS[chapterIndex] ?? WELCOME_CHAPTERS[0];
  const welcomeSearchMatches = useMemo(() => {
    if (engine !== "welcome") return [];
    const q = inBookQuery.trim().toLowerCase();
    if (!q) return [];
    const results: Array<{ chapterIndex: number; chapterTitle: string; snippet: string }> = [];
    WELCOME_CHAPTERS.forEach((ch, idx) => {
      const allParas = [...ch.leftParagraphs, ...ch.rightParagraphs];
      for (const p of allParas) {
        if (p.toLowerCase().includes(q)) {
          results.push({
            chapterIndex: idx,
            chapterTitle: ch.title,
            snippet: p.length > 130 ? `${p.slice(0, 127)}...` : p,
          });
        }
      }
    });
    return results;
  }, [engine, inBookQuery]);

  // Reset Zen rail hover reveal once any drawer closes so the rail doesn't stick open.
  useEffect(() => {
    if (activeDrawer && isPickingBookmark) {
      setIsPickingBookmark(false);
    }
    if (settings.zenRailAutoHide && !activeDrawer) {
      setRailRevealed(false);
      if (
        document.activeElement instanceof HTMLElement &&
        railRef.current?.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
    }
  }, [activeDrawer, isPickingBookmark, settings.zenRailAutoHide]);

  // Clear bookmark toast timer on unmount.
  useEffect(() => {
    return () => {
      if (bookmarkToastTimerRef.current !== null) {
        window.clearTimeout(bookmarkToastTimerRef.current);
        bookmarkToastTimerRef.current = null;
      }
    };
  }, []);

  // Reader keyboard & mouse shortcuts respecting user-configured `settings.shortcuts`
  useEffect(() => {
    const shortcuts = settings.shortcuts;
    const backBinding = getShortcutBinding(shortcuts, "backToLibrary", "Escape");
    const searchBinding = getShortcutBinding(shortcuts, "openSearch", "Ctrl+F");
    const tocBinding = getShortcutBinding(shortcuts, "toggleToc", "T");
    const appearanceBinding = getShortcutBinding(shortcuts, "toggleAppearance", "A");
    const zenRailBinding = getShortcutBinding(shortcuts, "toggleZenRail", "Z");
    const nextBindings = [
      getShortcutBinding(shortcuts, "nextPage", "ArrowRight"),
      getShortcutBinding(shortcuts, "nextPageSecondary", "MouseForward"),
    ];
    const prevBindings = [
      getShortcutBinding(shortcuts, "prevPage", "ArrowLeft"),
      getShortcutBinding(shortcuts, "prevPageSecondary", "MouseBack"),
    ];

    const onKeyDown = (event: KeyboardEvent) => {
      if (isModalOverlayOpen()) return;

      const target = event.target as HTMLElement | null;
      const isTyping =
        target &&
        ((target.tagName === "INPUT" &&
          (target as HTMLInputElement).type !== "range") ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey;

      if (matchesShortcut(event, backBinding)) {
        if (event.key === "Escape" || hasModifier || !isTyping) {
          if (isPickingBookmark) {
            setIsPickingBookmark(false);
          } else if (activeDrawer) {
            onSetActiveDrawer(null);
          } else if (!isTyping) {
            flushProgressAndSession(book?.id ?? null);
            onBackToMenu();
          }
          return;
        }
      }

      if (matchesShortcut(event, searchBinding)) {
        if (hasModifier || !isTyping) {
          event.preventDefault();
          onSetActiveDrawer("search");
          return;
        }
      }

      if (isTyping) return;

      if (matchesShortcut(event, tocBinding)) {
        event.preventDefault();
        onSetActiveDrawer(activeDrawer === "toc" ? null : "toc");
      } else if (matchesShortcut(event, appearanceBinding)) {
        event.preventDefault();
        onSetActiveDrawer(activeDrawer === "appearance" ? null : "appearance");
      } else if (matchesShortcut(event, zenRailBinding)) {
        event.preventDefault();
        onUpdateSettings({ zenRailAutoHide: !settings.zenRailAutoHide });
        setRailRevealed(false);
      } else if (engine === "welcome") {
        if (matchesAnyShortcut(event, nextBindings)) {
          setChapterIndex((prev) => Math.min(WELCOME_CHAPTERS.length - 1, prev + 1));
        } else if (matchesAnyShortcut(event, prevBindings)) {
          setChapterIndex((prev) => Math.max(0, prev - 1));
        }
      }
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      if (isModalOverlayOpen()) return;

      if (matchesMouseShortcut(event, backBinding)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (isPickingBookmark) {
          setIsPickingBookmark(false);
        } else if (activeDrawer) {
          onSetActiveDrawer(null);
        } else {
          flushProgressAndSession(book?.id ?? null);
          onBackToMenu();
        }
        return;
      }

      if (matchesMouseShortcut(event, searchBinding)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onSetActiveDrawer("search");
        return;
      }

      if (matchesMouseShortcut(event, tocBinding)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onSetActiveDrawer(activeDrawer === "toc" ? null : "toc");
      } else if (matchesMouseShortcut(event, appearanceBinding)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onSetActiveDrawer(activeDrawer === "appearance" ? null : "appearance");
      } else if (matchesMouseShortcut(event, zenRailBinding)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onUpdateSettings({ zenRailAutoHide: !settings.zenRailAutoHide });
        setRailRevealed(false);
      } else if (engine === "welcome") {
        if (matchesAnyMouseShortcut(event, nextBindings)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setChapterIndex((prev) => Math.min(WELCOME_CHAPTERS.length - 1, prev + 1));
        } else if (matchesAnyMouseShortcut(event, prevBindings)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          setChapterIndex((prev) => Math.max(0, prev - 1));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [
    activeDrawer,
    book?.id,
    engine,
    flushProgressAndSession,
    isPickingBookmark,
    onBackToMenu,
    onSetActiveDrawer,
    onUpdateSettings,
    settings.shortcuts,
    settings.zenRailAutoHide,
  ]);

  // Jump helper for bookmarks across Reflowable and Manga readers
  const jumpToAnchor = useCallback(
    (anchor: string) => {
      if (engine === "reflowable") {
        setReflowTargetHref(null);
        setReflowTargetAnchor(null);
        window.setTimeout(() => {
          setReflowTargetAnchor(anchor);
          flashBookmarkSeqRef.current += 1;
          setFlashBookmarkRequest({
            anchor,
            seq: flashBookmarkSeqRef.current,
          });
        }, 0);
        onSetActiveDrawer(null);
      } else if (engine === "manga") {
        const match = anchor.match(/page:(\d+)/i);
        const parsed = match ? Number(match[1]) : Number(anchor);
        if (Number.isFinite(parsed)) {
          mangaJumpSeqRef.current += 1;
          setMangaJumpRequest({
            page: Math.max(0, Math.floor(parsed)),
            seq: mangaJumpSeqRef.current,
          });
          onSetActiveDrawer(null);
        }
      }
    },
    [engine, onSetActiveDrawer]
  );

  const showBookmarkSavedToast = useCallback((message: string) => {
    setBookmarkToast(message);
    if (bookmarkToastTimerRef.current !== null) {
      window.clearTimeout(bookmarkToastTimerRef.current);
    }
    bookmarkToastTimerRef.current = window.setTimeout(() => {
      bookmarkToastTimerRef.current = null;
      setBookmarkToast(null);
    }, 2200);
  }, []);

  // Annotation mutations
  const handleAddBookmark = async () => {
    if (!book || engine === "pdf" || engine === "unsupported") return;
    if (engine === "reflowable") {
      setPendingBookmarkLabel(bookmarkLabelInput.trim());
      setIsPickingBookmark(true);
      onSetActiveDrawer(null);
      return;
    }
    const effectiveAnchor =
      currentAnchor || (engine === "manga" ? "page:0" : "ch:0:off:0");
    const label =
      bookmarkLabelInput.trim() ||
      currentLocationLabel ||
      `Location (${Math.round(currentProgressPct)}%)`;
    try {
      const created = await createBookmark(
        book.id,
        label,
        effectiveAnchor,
        currentLocationLabel || null
      );
      setBookmarks((prev) => [created, ...prev]);
      setBookmarkLabelInput("");
    } catch (err) {
      console.error("Failed to create bookmark:", err);
    }
  };

  const handleReflowBookmarkPicked = useCallback(
    async (pick: ReflowableBookmarkPick) => {
      if (!book) return;
      const label =
        pendingBookmarkLabel ||
        pick.locationLabel ||
        currentLocationLabel ||
        `Location (${Math.round(currentProgressPct)}%)`;
      const excerpt =
        pick.excerpt ?? (pick.locationLabel || currentLocationLabel || null);
      try {
        const created = await createBookmark(
          book.id,
          label,
          pick.anchor,
          excerpt
        );
        setBookmarks((prev) => [created, ...prev]);
        setBookmarkLabelInput("");
        setPendingBookmarkLabel("");
        setIsPickingBookmark(false);
        flashBookmarkSeqRef.current += 1;
        setFlashBookmarkRequest({
          anchor: created.anchor,
          seq: flashBookmarkSeqRef.current,
        });
        showBookmarkSavedToast("Bookmark saved");
      } catch (err) {
        console.error("Failed to create bookmark:", err);
      }
    },
    [
      book,
      currentLocationLabel,
      currentProgressPct,
      pendingBookmarkLabel,
      showBookmarkSavedToast,
    ]
  );

  const handleDeleteBookmark = async (bookmarkId: number) => {
    try {
      await deleteBookmark(bookmarkId);
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    } catch (err) {
      console.error("Failed to delete bookmark:", err);
    }
  };

  const handleExportAnnotations = async (format: "markdown" | "json") => {
    if (!book || isExporting) return;
    setIsExporting(true);
    setExportError(null);
    try {
      const result = await exportAnnotations(book.id, format);
      setExportResult(result);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExporting(false);
    }
  };

  const handleReloadCustomFonts = async () => {
    setIsReloadingFonts(true);
    try {
      const loaded = await loadCustomFonts(true);
      onCustomFontsChanged(loaded);
    } finally {
      setIsReloadingFonts(false);
    }
  };

  const toggleDrawer = (id: ReaderDrawerId) => {
    onSetActiveDrawer(activeDrawer === id ? null : id);
  };

  const layoutClass =
    settings.bookLayout === "single"
      ? "is-single"
      : settings.bookLayout === "scroll"
        ? "is-scroll"
        : "";

  const proseStyle = {
    fontSize: `${settings.fontSize}px`,
    lineHeight: settings.lineHeight,
    fontFamily: `${formatCssFontFamily(settings.fontFamily)}, var(--font-serif)`,
  };

  // Deduplicated font options: bundled Literata & Inter + discovered ./data/fonts/
  const fontOptions = useMemo(() => {
    const base = [
      { family: "Literata", label: "Literata (Bundled Serif)" },
      { family: "Inter", label: "Inter (Bundled Sans)" },
    ];
    const seen = new Set(base.map((b) => b.family.toLowerCase()));
    const extras: Array<{ family: string; label: string }> = [];
    for (const font of customFonts) {
      const key = font.family.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        extras.push({
          family: font.family,
          label: `${font.family} (Custom: ${font.fileName})`,
        });
      }
    }
    return [...base, ...extras];
  }, [customFonts]);

  const isRailVisible =
    !settings.zenRailAutoHide || railRevealed || Boolean(activeDrawer);

  return (
    <div
      className={`reader-shell ${
        isRailVisible ? "is-rail-visible" : "is-rail-hidden"
      }`}
    >
      {settings.zenRailAutoHide && (
        <div
          className="reader-rail-hotspot"
          onMouseEnter={() => setRailRevealed(true)}
          aria-hidden="true"
        />
      )}

      <nav
        ref={railRef}
        className={`reader-rail ${settings.zenRailAutoHide ? "is-zen-hidden" : ""} ${
          railRevealed || activeDrawer ? "is-revealed" : ""
        }`}
        aria-label="Reader side controls"
        onMouseLeave={() => {
          if (settings.zenRailAutoHide && !activeDrawer) {
            setRailRevealed(false);
            if (
              document.activeElement instanceof HTMLElement &&
              railRef.current?.contains(document.activeElement)
            ) {
              document.activeElement.blur();
            }
          }
        }}
      >
        <div className="reader-rail-group">
          <button
            type="button"
            className="rail-tool-btn"
            onClick={() => {
              flushProgressAndSession(book?.id ?? null);
              onBackToMenu();
            }}
            title="Home — Front Menu (Esc)"
            aria-label="Home — Front Menu"
          >
            <Home size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`rail-tool-btn ${activeDrawer === "toc" ? "is-active" : ""}`}
            onClick={() => toggleDrawer("toc")}
            title="Table of Contents (T)"
            aria-label="Table of Contents"
            aria-expanded={activeDrawer === "toc"}
          >
            <List size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`rail-tool-btn ${activeDrawer === "search" ? "is-active" : ""}`}
            onClick={() => toggleDrawer("search")}
            title="In-Book Search (Ctrl+F)"
            aria-label="In-Book Search"
            aria-expanded={activeDrawer === "search"}
          >
            <Search size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`rail-tool-btn ${activeDrawer === "annotations" ? "is-active" : ""}`}
            onClick={() => toggleDrawer("annotations")}
            title="Bookmarks"
            aria-label="Bookmarks"
            aria-expanded={activeDrawer === "annotations"}
          >
            <Bookmark size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`rail-tool-btn ${activeDrawer === "appearance" ? "is-active" : ""}`}
            onClick={() => toggleDrawer("appearance")}
            title="Appearance & Layout (A)"
            aria-label="Appearance & Layout"
            aria-expanded={activeDrawer === "appearance"}
          >
            <SlidersHorizontal size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`rail-tool-btn ${activeDrawer === "info" ? "is-active" : ""}`}
            onClick={() => toggleDrawer("info")}
            title="Book Info"
            aria-label="Book Info"
            aria-expanded={activeDrawer === "info"}
          >
            <Info size={18} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="reader-rail-group">
          <button
            type="button"
            className={`rail-tool-btn ${settings.zenRailAutoHide ? "is-active" : ""}`}
            onClick={(e) => {
              const nextHidden = !settings.zenRailAutoHide;
              onUpdateSettings({ zenRailAutoHide: nextHidden });
              setRailRevealed(false);
              if (nextHidden) {
                e.currentTarget.blur();
              }
            }}
            title={
              settings.zenRailAutoHide
                ? "Disable Zen Auto-Hide (Z)"
                : "Enable Zen Auto-Hide (Z)"
            }
            aria-label="Toggle Zen rail auto-hide"
            aria-pressed={settings.zenRailAutoHide}
          >
            {settings.zenRailAutoHide ? (
              <Eye size={18} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <EyeOff size={18} strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </div>
      </nav>

      {/* Non-reflowing overlay drawer beside the slim rail */}
      {activeDrawer && (
        <>
          <div
            className="drawer-backdrop"
            onClick={() => onSetActiveDrawer(null)}
            aria-hidden="true"
          />
          <aside
            className="reader-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={DRAWER_TITLES[activeDrawer]}
          >
            <header className="drawer-header">
              <h2 className="drawer-title">{DRAWER_TITLES[activeDrawer]}</h2>
              <button
                type="button"
                className="btn btn-icon btn-ghost"
                onClick={() => onSetActiveDrawer(null)}
                aria-label="Close panel"
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </header>

            <div className="drawer-body olive-scroll">
              {/* TABLE OF CONTENTS */}
              {activeDrawer === "toc" && (
                <div>
                  {engine === "reflowable" ? (
                    reflowToc.length > 0 ? (
                      reflowToc.map((item) => (
                        <button
                          key={`${item.id}-${item.href}`}
                          type="button"
                          className="drawer-list-btn"
                          style={{
                            paddingLeft: `${12 + Math.min(item.depth, 4) * 14}px`,
                          }}
                          onClick={() => {
                            setReflowTargetAnchor(null);
                            setReflowTargetHref(null);
                            window.setTimeout(() => {
                              setReflowTargetHref(item.href);
                            }, 0);
                            onSetActiveDrawer(null);
                          }}
                        >
                          <span
                            style={{
                              fontFamily: "var(--font-serif)",
                              fontWeight: item.depth === 0 ? 600 : 500,
                              fontSize: 13,
                            }}
                          >
                            {item.label}
                          </span>
                        </button>
                      ))
                    ) : reflowChapters.some((ch) => ch.title.trim().length > 0) ? (
                      reflowChapters
                        .filter((ch) => ch.title.trim().length > 0)
                        .map((ch) => (
                          <button
                            key={ch.id}
                            type="button"
                            className="drawer-list-btn"
                            onClick={() => {
                              jumpToAnchor(`ch:${ch.index}:off:0`);
                            }}
                          >
                            <span style={{ fontFamily: "var(--font-serif)", fontWeight: 600 }}>
                              {ch.title}
                            </span>
                          </button>
                        ))
                    ) : !reflowTocReady ? (
                      <p className="desk-meta">Loading table of contents...</p>
                    ) : (
                      <p className="desk-meta">
                        No table of contents entries were found in this volume.
                      </p>
                    )
                  ) : engine === "manga" ? (
                    <div>
                      {mangaMeta && mangaMeta.totalPages > 0 && (
                        <div className="control-group">
                          <div className="control-label">
                            <span>Jump to Page</span>
                            <span>
                              {mangaMeta.currentPageIndex + 1} / {mangaMeta.totalPages}
                            </span>
                          </div>
                          <div style={{ display: "flex", gap: 6 }}>
                            <input
                              type="number"
                              min={1}
                              max={mangaMeta.totalPages}
                              className="search-input"
                              style={{ paddingLeft: 10 }}
                              placeholder={`1 - ${mangaMeta.totalPages}`}
                              value={mangaPageInput}
                              onChange={(e) => setMangaPageInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  const num = Number(mangaPageInput);
                                  if (Number.isFinite(num) && num >= 1) {
                                    jumpToAnchor(`page:${Math.floor(num) - 1}`);
                                  }
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                const num = Number(mangaPageInput);
                                if (Number.isFinite(num) && num >= 1) {
                                  jumpToAnchor(`page:${Math.floor(num) - 1}`);
                                }
                              }}
                            >
                              Go
                            </button>
                          </div>
                        </div>
                      )}

                      {mangaMeta && mangaMeta.toc.length > 0 ? (
                        mangaMeta.toc.map((entry, idx) => {
                          const m = entry.href.match(/(\d+)/);
                          const pageIdx = m ? Math.max(0, Number(m[1])) : idx;
                          return (
                            <button
                              key={`${entry.id}-${idx}`}
                              type="button"
                              className="drawer-list-btn"
                              onClick={() => jumpToAnchor(`page:${pageIdx}`)}
                            >
                              <span style={{ fontFamily: "var(--font-serif)", fontWeight: 600 }}>
                                {entry.label}
                              </span>
                              <span className="desk-meta">Page {pageIdx + 1}</span>
                            </button>
                          );
                        })
                      ) : (
                        <p className="desk-meta">
                          Use the page jumper above or the bottom scrubber bar to
                          navigate pages in this volume.
                        </p>
                      )}

                      {(mangaMeta?.prevVolumeBookId || mangaMeta?.nextVolumeBookId) && (
                        <div
                          style={{
                            marginTop: 14,
                            display: "flex",
                            flexDirection: "column",
                            gap: 8,
                          }}
                        >
                          {mangaMeta.prevVolumeBookId && (
                            <button
                              type="button"
                              className="btn"
                              style={{ width: "100%" }}
                              onClick={() => {
                                onSetActiveDrawer(null);
                                handlePrevVolume(
                                  mangaMeta.prevVolumeBookId!,
                                  mangaMeta.prevVolumeTitle,
                                  { preferEnd: false }
                                );
                              }}
                            >
                              <SkipBack size={14} strokeWidth={1.75} aria-hidden="true" />
                              Previous: {mangaMeta.prevVolumeTitle || "Previous Volume"}
                            </button>
                          )}
                          {mangaMeta.nextVolumeBookId && (
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ width: "100%" }}
                              onClick={() => {
                                onSetActiveDrawer(null);
                                handleNextVolume(mangaMeta.nextVolumeBookId!);
                              }}
                            >
                              <SkipForward size={14} strokeWidth={1.75} aria-hidden="true" />
                              Next: {mangaMeta.nextVolumeTitle || "Next Volume"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ) : engine === "welcome" ? (
                    <div>
                      <p className="desk-meta" style={{ marginTop: 0 }}>
                        Olive Reader Welcome Volume
                      </p>
                      {WELCOME_CHAPTERS.map((ch, idx) => (
                        <button
                          key={ch.id}
                          type="button"
                          className={`drawer-list-btn ${idx === chapterIndex ? "is-active" : ""}`}
                          onClick={() => {
                            setChapterIndex(idx);
                            onSetActiveDrawer(null);
                          }}
                        >
                          <span style={{ fontFamily: "var(--font-serif)", fontWeight: 600 }}>
                            {ch.title}
                          </span>
                          <span className="desk-meta">{ch.runningHead}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="desk-meta">
                      No table of contents available for this format yet.
                    </p>
                  )}
                </div>
              )}

              {/* IN-BOOK SEARCH */}
              {activeDrawer === "search" && (
                <div>
                  {engine === "reflowable" ? (
                    <>
                      <div className="control-group">
                        <input
                          type="search"
                          className="search-input"
                          style={{ paddingLeft: 12 }}
                          placeholder="Search inside this volume..."
                          aria-label="Search inside current volume"
                          autoFocus
                          value={inBookQuery}
                          onChange={(e) => setInBookQuery(e.target.value)}
                        />
                        {reflowHighlightQuery && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{ marginTop: 6, height: 26, fontSize: 11 }}
                            onClick={() => setReflowHighlightQuery(null)}
                          >
                            <X size={12} strokeWidth={1.75} aria-hidden="true" />
                            Clear highlights
                          </button>
                        )}
                      </div>
                      {inBookQuery.trim().length < 2 ? (
                        <p className="desk-meta">
                          Type at least 2 characters to search across every chapter
                          of this volume.
                        </p>
                      ) : isSearchingBook ? (
                        <p className="desk-meta">Searching chapters...</p>
                      ) : reflowSearchHits.length === 0 ? (
                        <p className="desk-meta">
                          No matches found for "{inBookQuery}".
                        </p>
                      ) : (
                        <>
                          <div className="desk-meta" style={{ marginBottom: 8 }}>
                            {reflowSearchHits.length}{" "}
                            {reflowSearchHits.length === 1 ? "match" : "matches"}
                          </div>
                          {reflowSearchHits.map((hit, i) => (
                            <button
                              key={`${hit.chapterIndex}-${hit.matchIndex}-${i}`}
                              type="button"
                              className="drawer-list-btn"
                              onClick={() => {
                                setReflowHighlightQuery(inBookQuery.trim());
                                jumpToAnchor(hit.anchor);
                              }}
                            >
                              <span style={{ fontSize: 12, fontWeight: 600 }}>
                                {hit.chapterTitle}
                              </span>
                              <span className="desk-meta">{hit.snippet}</span>
                            </button>
                          ))}
                        </>
                      )}
                    </>
                  ) : engine === "manga" ? (
                    <div className="control-group">
                      <p className="desk-meta" style={{ marginTop: 0 }}>
                        Manga and comic archives contain raster page images. Jump
                        directly to a page number below:
                      </p>
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          type="number"
                          min={1}
                          max={mangaMeta?.totalPages ?? 9999}
                          className="search-input"
                          style={{ paddingLeft: 10 }}
                          placeholder={
                            mangaMeta
                              ? `Page 1 - ${mangaMeta.totalPages}`
                              : "Page number"
                          }
                          autoFocus
                          value={mangaPageInput}
                          onChange={(e) => setMangaPageInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              const num = Number(mangaPageInput);
                              if (Number.isFinite(num) && num >= 1) {
                                jumpToAnchor(`page:${Math.floor(num) - 1}`);
                              }
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => {
                            const num = Number(mangaPageInput);
                            if (Number.isFinite(num) && num >= 1) {
                              jumpToAnchor(`page:${Math.floor(num) - 1}`);
                            }
                          }}
                        >
                          Jump
                        </button>
                      </div>
                    </div>
                  ) : engine === "welcome" ? (
                    <>
                      <div className="control-group">
                        <input
                          type="search"
                          className="search-input"
                          style={{ paddingLeft: 12 }}
                          placeholder="Search welcome guide..."
                          aria-label="Search welcome guide"
                          autoFocus
                          value={inBookQuery}
                          onChange={(e) => setInBookQuery(e.target.value)}
                        />
                      </div>
                      {!inBookQuery.trim() ? (
                        <p className="desk-meta">
                          Enter a word or phrase to locate matching passages.
                        </p>
                      ) : welcomeSearchMatches.length === 0 ? (
                        <p className="desk-meta">
                          No matches found for "{inBookQuery}".
                        </p>
                      ) : (
                        welcomeSearchMatches.map((m, i) => (
                          <button
                            key={`${m.chapterIndex}-${i}`}
                            type="button"
                            className="drawer-list-btn"
                            onClick={() => {
                              setChapterIndex(m.chapterIndex);
                              onSetActiveDrawer(null);
                            }}
                          >
                            <span style={{ fontSize: 12, fontWeight: 600 }}>
                              {m.chapterTitle}
                            </span>
                            <span className="desk-meta">{m.snippet}</span>
                          </button>
                        ))
                      )}
                    </>
                  ) : (
                    <p className="desk-meta">
                      In-book search is available for EPUB, TXT, and Markdown
                      volumes.
                    </p>
                  )}
                </div>
              )}

              {/* BOOKMARKS & EXPORT */}
              {activeDrawer === "annotations" && (
                <div>
                  {!book ? (
                    <div className="rail-muted-note" style={{ margin: 0 }}>
                      Open any volume from your library to save bookmarks and
                      export them to Markdown or JSON.
                    </div>
                  ) : engine === "pdf" || engine === "unsupported" ? (
                    <div className="rail-muted-note" style={{ margin: 0 }}>
                      Bookmarks are available for EPUB, TXT, Markdown, Manga,
                      and Comic volumes.
                    </div>
                  ) : (
                    <>
                      {/* Bookmarks Section */}
                      <section className="ann-section">
                        <div className="control-label">
                          <span>Bookmarks</span>
                          <span>{bookmarks.length}</span>
                        </div>
                        <div style={{ display: "flex", gap: 6, marginBottom: engine === "reflowable" ? 6 : 10 }}>
                          <input
                            type="text"
                            className="search-input"
                            style={{ paddingLeft: 10 }}
                            placeholder={
                              currentLocationLabel || "Optional bookmark label..."
                            }
                            aria-label="Bookmark label"
                            value={bookmarkLabelInput}
                            onChange={(e) => setBookmarkLabelInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleAddBookmark();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => void handleAddBookmark()}
                            title={
                              engine === "reflowable"
                                ? "Pick the last read sentence or selection on the page"
                                : "Bookmark current location"
                            }
                          >
                            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                            Add
                          </button>
                        </div>

                        {engine === "reflowable" && (
                          <p className="desk-meta" style={{ margin: "0 0 10px" }}>
                            Click Add, then pick the last sentence or selection you read on the open page.
                          </p>
                        )}

                        {bookmarks.length === 0 ? (
                          <p className="desk-meta" style={{ margin: 0 }}>
                            No bookmarks saved for this volume yet.
                          </p>
                        ) : (
                          bookmarks.map((bm) => {
                            const pageMatch = /^page:(\d+)$/i.exec(bm.anchor);
                            const chMatch = /^ch:(\d+)/i.exec(bm.anchor);
                            const parsedReflow = parseAnchor(bm.anchor);
                            const isPassageBookmark = Boolean(
                              parsedReflow?.endCharOffset !== undefined && bm.excerpt
                            );
                            const readableLocation = bm.excerpt
                              ? bm.excerpt
                              : pageMatch
                                ? `Page ${Number(pageMatch[1]) + 1}`
                                : chMatch
                                  ? `Section ${Number(chMatch[1]) + 1}`
                                  : "";
                            return (
                              <div key={bm.id} className="ann-item">
                                <div className="ann-item-head">
                                  <button
                                    type="button"
                                    className="ann-jump-btn"
                                    onClick={() => jumpToAnchor(bm.anchor)}
                                  >
                                    {bm.label}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-icon btn-ghost"
                                    style={{ width: 24, height: 24 }}
                                    aria-label={`Delete bookmark ${bm.label}`}
                                    onClick={() => void handleDeleteBookmark(bm.id)}
                                  >
                                    <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                                  </button>
                                </div>
                                {isPassageBookmark ? (
                                  <blockquote className="ann-excerpt">
                                    {bm.excerpt}
                                  </blockquote>
                                ) : readableLocation ? (
                                  <div className="desk-meta">{readableLocation}</div>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                      </section>

                      {/* Export Section */}
                      <section className="ann-section">
                        <div className="control-label">Export Bookmarks</div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn"
                            style={{ flex: 1 }}
                            disabled={isExporting}
                            onClick={() => void handleExportAnnotations("markdown")}
                          >
                            <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                            Markdown
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ flex: 1 }}
                            disabled={isExporting}
                            onClick={() => void handleExportAnnotations("json")}
                          >
                            <Download size={13} strokeWidth={1.75} aria-hidden="true" />
                            JSON
                          </button>
                        </div>

                        {exportError && (
                          <p className="desk-meta" style={{ marginTop: 8 }}>
                            Export failed: {exportError}
                          </p>
                        )}

                        {exportResult && (
                          <div className="storage-row" style={{ marginTop: 10 }}>
                            <div className="storage-row-head">
                              <span className="storage-row-label">
                                Exported ({exportResult.format.toUpperCase()})
                              </span>
                              <button
                                type="button"
                                className="btn"
                                style={{ height: 24, padding: "0 7px", fontSize: 11 }}
                                onClick={() => onOpenFolder("exports")}
                              >
                                <FolderOpen size={11} strokeWidth={1.75} aria-hidden="true" />
                                Open
                              </button>
                            </div>
                            <div className="storage-row-path">
                              {exportResult.filePath}
                            </div>
                          </div>
                        )}
                      </section>
                    </>
                  )}
                </div>
              )}

              {/* APPEARANCE & LAYOUT */}
              {activeDrawer === "appearance" && (
                <div>
                  <div className="control-group">
                    <div className="control-label">Theme</div>
                    <div className="theme-grid">
                      {THEME_OPTIONS.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          className={`theme-tile ${
                            settings.theme === t.id ? "is-active" : ""
                          }`}
                          onClick={() => onUpdateSettings({ theme: t.id as ThemeId })}
                        >
                          <div className="theme-swatch-row" aria-hidden="true">
                            <span style={{ backgroundColor: t.swatchPaper }} />
                            <span style={{ backgroundColor: t.swatchInk }} />
                            <span style={{ backgroundColor: t.swatchAccent }} />
                          </div>
                          <span style={{ fontSize: 12, fontWeight: 600 }}>
                            {t.name}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>Font Family</span>
                      <span>{customFonts.length} custom</span>
                    </div>
                    <select
                      className="select-field"
                      style={{ width: "100%", marginBottom: 6 }}
                      aria-label="Reading font family"
                      value={settings.fontFamily}
                      onChange={(e) =>
                        onUpdateSettings({ fontFamily: e.target.value })
                      }
                    >
                      {fontOptions.map((opt) => (
                        <option key={opt.family} value={opt.family}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ flex: 1, height: 28, fontSize: 11 }}
                        disabled={isReloadingFonts}
                        onClick={() => void handleReloadCustomFonts()}
                      >
                        <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
                        {isReloadingFonts ? "Reloading..." : "Reload Fonts"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 28, fontSize: 11 }}
                        onClick={() => onOpenFolder("fonts")}
                      >
                        <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                        ./data/fonts
                      </button>
                    </div>
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>Book Layout</span>
                    </div>
                    <div className="segmented" style={{ width: "100%" }}>
                      {(
                        [
                          ["spread", "Spread"],
                          ["single", "Single"],
                          ["scroll", "Scroll"],
                        ] as ReadonlyArray<[BookLayoutMode, string]>
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          className={`btn ${
                            settings.bookLayout === mode ? "btn-active" : "btn-ghost"
                          }`}
                          style={{ flex: 1 }}
                          onClick={() => onUpdateSettings({ bookLayout: mode })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>Font Size</span>
                      <span>{Math.round(settings.fontSize)}px</span>
                    </div>
                    <input
                      type="range"
                      className="control-range"
                      min={13}
                      max={28}
                      step={1}
                      value={settings.fontSize}
                      onChange={(e) =>
                        onUpdateSettings({ fontSize: Number(e.target.value) })
                      }
                    />
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>Line Height</span>
                      <span>{settings.lineHeight.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      className="control-range"
                      min={1.3}
                      max={2.2}
                      step={0.05}
                      value={settings.lineHeight}
                      onChange={(e) =>
                        onUpdateSettings({ lineHeight: Number(e.target.value) })
                      }
                    />
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>
                        {engine === "manga" ? "Reading Direction" : "Manga Direction Default"}
                      </span>
                    </div>
                    <div className="segmented" style={{ width: "100%" }}>
                      {(
                        [
                          ["ltr", "Left to Right"],
                          ["rtl", "Right to Left"],
                        ] as ReadonlyArray<[MangaDirection, string]>
                      ).map(([dir, label]) => {
                        const activeDir =
                          engine === "manga" && mangaMeta
                            ? mangaMeta.direction
                            : settings.mangaDirection;
                        return (
                          <button
                            key={dir}
                            type="button"
                            className={`btn ${
                              activeDir === dir ? "btn-active" : "btn-ghost"
                            }`}
                            style={{ flex: 1 }}
                            onClick={() => {
                              onUpdateSettings({ mangaDirection: dir });
                              if (engine === "manga") {
                                mangaDirectionSeqRef.current += 1;
                                setMangaDirectionRequest({
                                  direction: dir,
                                  seq: mangaDirectionSeqRef.current,
                                });
                              }
                            }}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="control-group">
                    <div className="control-label">
                      <span>{engine === "manga" ? "Page Layout" : "Manga Layout Default"}</span>
                    </div>
                    <div className="segmented" style={{ width: "100%" }}>
                      {(
                        [
                          ["spread", "Spread"],
                          ["single", "Single"],
                          ["webtoon", "Webtoon"],
                        ] as ReadonlyArray<[MangaLayoutMode, string]>
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          className={`btn ${
                            settings.mangaLayout === mode
                              ? "btn-active"
                              : "btn-ghost"
                          }`}
                          style={{ flex: 1 }}
                          onClick={() => onUpdateSettings({ mangaLayout: mode })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {engine === "manga" && (
                    <>
                      <div className="control-group">
                        <div className="control-label">
                          <span>Page Fit</span>
                        </div>
                        <div className="segmented" style={{ width: "100%" }}>
                          {(
                            [
                              ["fit-height", "Fit Height"],
                              ["fit-width", "Fit Width"],
                              ["fit-screen", "Fit Screen"],
                            ] as const
                          ).map(([fit, label]) => {
                            const activeFit = mangaMeta?.fitMode ?? "fit-height";
                            return (
                              <button
                                key={fit}
                                type="button"
                                className={`btn ${
                                  activeFit === fit ? "btn-active" : "btn-ghost"
                                }`}
                                style={{ flex: 1 }}
                                onClick={() => {
                                  mangaControlSeqRef.current += 1;
                                  setMangaControlRequest({
                                    kind: "fitMode",
                                    value: fit,
                                    seq: mangaControlSeqRef.current,
                                  });
                                }}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="control-group">
                        <div className="control-label">
                          <span>Zoom</span>
                          <span>
                            {mangaMeta ? `${mangaMeta.zoomPercent}%` : "—"}
                          </span>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn"
                            style={{ flex: 1 }}
                            disabled={
                              !mangaMeta || mangaMeta.zoomPercent <= 15
                            }
                            onClick={() => {
                              mangaControlSeqRef.current += 1;
                              setMangaControlRequest({
                                kind: "zoomDelta",
                                delta: -15,
                                seq: mangaControlSeqRef.current,
                              });
                            }}
                          >
                            <ZoomOut size={14} strokeWidth={1.75} aria-hidden="true" />
                            Out
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ flex: 1 }}
                            onClick={() => {
                              mangaControlSeqRef.current += 1;
                              setMangaControlRequest({
                                kind: "zoomReset",
                                seq: mangaControlSeqRef.current,
                              });
                            }}
                          >
                            Reset
                          </button>
                          <button
                            type="button"
                            className="btn"
                            style={{ flex: 1 }}
                            disabled={
                              !mangaMeta || mangaMeta.zoomPercent >= 400
                            }
                            onClick={() => {
                              mangaControlSeqRef.current += 1;
                              setMangaControlRequest({
                                kind: "zoomDelta",
                                delta: 15,
                                seq: mangaControlSeqRef.current,
                              });
                            }}
                          >
                            <ZoomIn size={14} strokeWidth={1.75} aria-hidden="true" />
                            In
                          </button>
                        </div>
                      </div>

                      {(mangaMeta?.layout ?? settings.mangaLayout) === "spread" && (
                        <div className="control-group">
                          <button
                            type="button"
                            className={`btn ${mangaMeta?.coverOffset ? "btn-active" : ""}`}
                            style={{ width: "100%" }}
                            onClick={() => {
                              mangaControlSeqRef.current += 1;
                              setMangaControlRequest({
                                kind: "coverOffset",
                                value: !(mangaMeta?.coverOffset ?? true),
                                seq: mangaControlSeqRef.current,
                              });
                            }}
                          >
                            Shift Spread (+1): {mangaMeta?.coverOffset ? "On" : "Off"}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* BOOK INFORMATION */}
              {activeDrawer === "info" && (
                <div>
                  {book ? (
                    <>
                      <div className="storage-row">
                        <div className="storage-row-label">Title</div>
                        <div className="desk-meta">{book.title}</div>
                      </div>
                      {book.author && (
                        <div className="storage-row">
                          <div className="storage-row-label">Author</div>
                          <div className="desk-meta">{book.author}</div>
                        </div>
                      )}
                      <div className="storage-row">
                        <div className="storage-row-label">Category</div>
                        <div className="desk-meta">{book.categoryName}</div>
                      </div>
                      {book.seriesName && (
                        <div className="storage-row">
                          <div className="storage-row-label">Series</div>
                          <div className="desk-meta">
                            {book.seriesName}
                            {book.volumeNumber !== null
                              ? ` (Vol. ${book.volumeNumber})`
                              : ""}
                          </div>
                        </div>
                      )}
                      <div className="storage-row">
                        <div className="storage-row-label">Format / Size</div>
                        <div className="desk-meta">
                          {book.format.toUpperCase()} /{" "}
                          {formatFileSize(book.fileSize)}
                        </div>
                      </div>
                      <div className="storage-row">
                        <div className="storage-row-label">Reading Progress</div>
                        <div className="desk-meta">
                          {Math.round(currentProgressPct)}% ({book.readingStatus})
                        </div>
                      </div>
                      <div className="storage-row">
                        <div className="storage-row-label">
                          Portable Relative Path
                        </div>
                        <div className="storage-row-path">
                          {book.sourceLabel
                            ? `Linked (${book.sourceLabel}): ${book.relativePath.replace(/^linked\/\d+\//, "")}`
                            : `./library/${book.relativePath}`}
                        </div>
                      </div>
                      <div className="storage-row">
                        <div className="storage-row-label">
                          Content Hash (BLAKE3)
                        </div>
                        <div className="storage-row-path">{book.contentHash}</div>
                      </div>

                      {anilistLink && (
                        <div className="storage-row" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div className="storage-row-label">AniList Tracking</div>
                          <div className="desk-meta" style={{ fontSize: 12 }}>
                            {anilistLink.mediaTitle} ·{" "}
                            {anilistLink.lastSyncedProgress > 0
                              ? `Synced ${anilistLink.syncUnit === "volumes" ? "Vol." : "Ch."} ${anilistLink.lastSyncedProgress}`
                              : "Not synced yet"}
                          </div>
                          {anilistLink.lastError && (
                            <div className="desk-meta" style={{ fontSize: 11, color: "var(--ink-primary)" }}>
                              {anilistLink.lastError}
                            </div>
                          )}
                          <div style={{ display: "flex", gap: 6 }}>
                            <button
                              type="button"
                              className={`btn ${anilistLink.autoSync ? "btn-active" : ""}`}
                              style={{ flex: 1, height: 28, fontSize: 11 }}
                              disabled={anilistBusy}
                              aria-pressed={anilistLink.autoSync}
                              onClick={() => {
                                setAniListBusy(true);
                                anilistUpdateSeriesLink({
                                  seriesId: anilistLink.seriesId,
                                  autoSync: !anilistLink.autoSync,
                                })
                                  .then((updated) => setAniListLink(updated))
                                  .catch(() => {})
                                  .finally(() => setAniListBusy(false));
                              }}
                            >
                              Auto-Update: {anilistLink.autoSync ? "On" : "Off"}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              style={{ height: 28, fontSize: 11 }}
                              disabled={anilistBusy}
                              onClick={() => {
                                setAniListBusy(true);
                                anilistSyncSeriesNow(anilistLink.seriesId)
                                  .then((res) => setAniListLink(res.link))
                                  .catch(() => {})
                                  .finally(() => setAniListBusy(false));
                              }}
                            >
                              Sync Now
                            </button>
                          </div>
                        </div>
                      )}

                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                          marginTop: 12,
                        }}
                      >
                        <button
                          type="button"
                          className="btn"
                          style={{ width: "100%" }}
                          onClick={() => {
                            onSetActiveDrawer(null);
                            onEditBook(book);
                          }}
                        >
                          <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                          Edit Metadata & Cover
                        </button>

                        {nextSeriesBook && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ width: "100%" }}
                            onClick={() => {
                              setMangaOpenAtEndBookId(null);
                              onSetActiveDrawer(null);
                              onSwitchBook(nextSeriesBook);
                            }}
                          >
                            <SkipForward
                              size={14}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            Next Volume: {nextSeriesBook.title}
                          </button>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="storage-row">
                        <div className="storage-row-label">Volume</div>
                        <div className="desk-meta">Olive Reader Welcome Volume</div>
                      </div>
                      <div className="storage-row">
                        <div className="storage-row-label">Purpose</div>
                        <div className="desk-meta">
                          Interactive study-desk preview of the comfy open-book
                          stage, typography controls, custom font loader, and
                          non-reflowing left side-rail popout menus.
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </aside>
        </>
      )}

      {/* Main Reading Stage */}
      {engine === "manga" && book ? (
        <main className="reader-stage-embedded">
          <MangaReader
            book={book}
            settings={settings}
            jumpRequest={mangaJumpRequest}
            directionRequest={mangaDirectionRequest}
            controlRequest={mangaControlRequest}
            openAtEnd={book.id === mangaOpenAtEndBookId}
            onProgressChange={handleMangaProgress}
            onPrevVolume={handlePrevVolume}
            onNextVolume={handleNextVolume}
            onSelectVolume={handleSelectVolume}
            onPageMetaChange={handleMangaMetaChange}
            onUpdateSettings={onUpdateSettings}
          />
        </main>
      ) : engine === "reflowable" && book ? (
        <main className="reader-stage-embedded">
          <ReflowableReader
            book={book}
            settings={settings}
            targetAnchor={reflowTargetAnchor}
            targetHref={reflowTargetHref}
            highlightQuery={reflowHighlightQuery}
            bookmarks={bookmarks}
            isPickingBookmark={isPickingBookmark}
            flashBookmarkRequest={flashBookmarkRequest}
            onBookmarkPicked={handleReflowBookmarkPicked}
            onCancelBookmarkPick={() => setIsPickingBookmark(false)}
            onProgressChange={handleReflowProgress}
            onTocLoaded={handleReflowTocLoaded}
          />
        </main>
      ) : engine === "pdf" && book ? (
        <main className="reader-stage">
          <section className="reader-notice-card" aria-label="PDF support roadmap">
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "3px 8px",
                marginBottom: 12,
                border: "1px solid var(--border-subtle)",
                backgroundColor: "var(--bg-page)",
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                color: "var(--ink-secondary)",
              }}
            >
              <FileText size={12} strokeWidth={1.75} aria-hidden="true" />
              PDF Document
            </div>
            <h2
              style={{
                margin: "0 0 10px",
                fontFamily: "var(--font-serif)",
                fontSize: 22,
                fontWeight: 600,
              }}
            >
              {book.title}
            </h2>
            <p className="empty-desk-copy" style={{ marginBottom: 14 }}>
              PDF rendering is scheduled for the next Olive Reader milestone. This
              file remains indexed and searchable inside your portable library at{" "}
              <code>
                {book.sourceLabel
                  ? `${book.sourceLabel}/${book.relativePath.replace(/^linked\/\d+\//, "")}`
                  : `./library/${book.relativePath}`}
              </code>, and you can edit its
              metadata, cover, and tags now.
            </p>
            <div className="empty-desk-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={onBackToMenu}
              >
                <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
                Back to Library
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => onEditBook(book)}
              >
                <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                Edit Metadata
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => onOpenFolder("library")}
              >
                <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
                Open Library Folder
              </button>
            </div>
          </section>
        </main>
      ) : engine === "unsupported" && book ? (
        <main className="reader-stage">
          <section className="reader-notice-card">
            <h2
              style={{
                margin: "0 0 10px",
                fontFamily: "var(--font-serif)",
                fontSize: 22,
                fontWeight: 600,
              }}
            >
              Unsupported Format (.{book.format})
            </h2>
            <p className="empty-desk-copy">
              Olive Reader currently opens EPUB, TXT, Markdown, CBZ, CB7, CBR,
              and loose image chapter folders.
            </p>
            <div className="empty-desk-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={onBackToMenu}
              >
                <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
                Back to Library
              </button>
            </div>
          </section>
        </main>
      ) : (
        /* Welcome Volume Interactive Preview */
        <main
          className={`reader-stage olive-scroll ${
            settings.bookLayout === "scroll" ? "is-scroll" : ""
          }`}
        >
          <article className={`book-spread ${layoutClass}`}>
            {settings.bookLayout === "spread" && (
              <div className="book-spread-spine" aria-hidden="true" />
            )}

            <section className="book-page olive-scroll">
              <div className="book-page-running">
                <span>{chapter.runningHead}</span>
                <span>Welcome Guide</span>
              </div>

              <div className="book-page-prose" style={proseStyle}>
                <h2>{chapter.leftHeading}</h2>
                {chapter.leftParagraphs.map((para, idx) => (
                  <p key={idx}>{para}</p>
                ))}
                {(settings.bookLayout === "scroll" || settings.bookLayout === "single") && (
                  <>
                    <h2 style={{ marginTop: "1.4em" }}>{chapter.rightHeading}</h2>
                    {chapter.rightParagraphs.map((para, idx) => (
                      <p key={idx}>{para}</p>
                    ))}
                  </>
                )}
              </div>

              <footer className="book-page-footer">
                <span>Welcome Preview</span>
                <span>Page {chapterIndex * 2 + 1}</span>
              </footer>
            </section>

            {settings.bookLayout === "spread" && (
              <section className="book-page book-page-right olive-scroll">
                <div className="book-page-running">
                  <span>{chapter.title}</span>
                  <span>Olive Reader</span>
                </div>

                <div className="book-page-prose" style={proseStyle}>
                  <h2>{chapter.rightHeading}</h2>
                  {chapter.rightParagraphs.map((para, idx) => (
                    <p key={idx}>{para}</p>
                  ))}
                </div>

                <footer className="book-page-footer">
                  <span>{settings.theme}</span>
                  <span>Page {chapterIndex * 2 + 2}</span>
                </footer>
              </section>
            )}
          </article>

          <div className={`reader-status-bar ${layoutClass}`}>
            <span>
              {chapter.title} — {chapterIndex + 1} / {WELCOME_CHAPTERS.length}
            </span>
            <div className="reader-page-nav">
              <button
                type="button"
                className="btn"
                disabled={chapterIndex === 0}
                onClick={() => setChapterIndex((prev) => Math.max(0, prev - 1))}
              >
                <ChevronLeft size={14} strokeWidth={1.75} aria-hidden="true" />
                Prev
              </button>
              <button
                type="button"
                className="btn"
                disabled={chapterIndex >= WELCOME_CHAPTERS.length - 1}
                onClick={() =>
                  setChapterIndex((prev) =>
                    Math.min(WELCOME_CHAPTERS.length - 1, prev + 1)
                  )
                }
              >
                Next
                <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          </div>
        </main>
      )}

      {bookmarkToast && !isPickingBookmark && (
        <div className="reader-toast" role="status" aria-live="polite">
          <Check size={14} strokeWidth={2} aria-hidden="true" />
          <span>{bookmarkToast}</span>
        </div>
      )}
    </div>
  );
}
