import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeftRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Columns2,
  GalleryVertical,
  Info,
  Maximize2,
  MoveHorizontal,
  MoveVertical,
  SkipForward,
  Square,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  AppSettings,
  BookListItem,
  MangaDirection,
  MangaLayoutMode,
} from "../../types/olive";
import {
  getShortcutBinding,
  isModalOverlayOpen,
  matchesAnyMouseShortcut,
  matchesAnyShortcut,
} from "../../lib/ipc";
import {
  computeProgressPercent,
  findSlotIndexForPage,
  formatSpreadLabel,
  getPrefetchPageIndices,
  isWideLandscapePage,
  planMangaSpreads,
  resolveMangaDefaults,
  type MangaFitMode,
  type MangaManifest,
  type MangaPageItem,
  type MangaPagePayloadDto,
  type MangaTocEntry,
} from "./spreadLayout";
import "./manga.css";

export interface MangaProgressUpdate {
  bookId: number;
  pageIndex: number;
  totalPages: number;
  progressPercent: number;
  progressAnchor: string;
  readingStatus: "unread" | "reading" | "completed";
}

export interface MangaPageMeta {
  bookId: number;
  title: string;
  series: string | null;
  volumeNumber: number | null;
  author: string | null;
  description: string | null;
  currentPageIndex: number;
  endPageIndex: number;
  totalPages: number;
  direction: MangaDirection;
  layout: MangaLayoutMode;
  coverOffset: boolean;
  fitMode: MangaFitMode;
  zoomPercent: number;
  toc: MangaTocEntry[];
  nextVolumeBookId: number | null;
  nextVolumeTitle: string | null;
}

export interface MangaReaderProps {
  book: BookListItem;
  settings: AppSettings;
  /** Optional external page navigation target (e.g. from ReaderShell ToC or bookmark click). */
  jumpToPage?: number | null;
  /** Fires whenever the user advances pages/spreads so host can persist reading progress. */
  onProgressChange?: (update: MangaProgressUpdate) => void;
  /** Fires when user activates seamless transition to the next volume/chapter in series. */
  onNextVolume?: (nextBookId: number, nextTitle: string | null) => void;
  /** Fires when manifest loads or page/layout state updates so host drawers stay in sync. */
  onPageMetaChange?: (meta: MangaPageMeta) => void;
  /** Optional hook to mirror direction/layout toggles back to settings. */
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
}

const MIN_ZOOM_PERCENT = 50;
const MAX_ZOOM_PERCENT = 250;
const ZOOM_STEP_PERCENT = 15;
const CLIENT_BLOB_CACHE_LIMIT = 28;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function base64ToBlobUrl(base64: string, mimeType: string): string {
  const binary = window.atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType || "image/png" });
  return URL.createObjectURL(blob);
}

export function MangaReader({
  book,
  settings,
  jumpToPage,
  onProgressChange,
  onNextVolume,
  onPageMetaChange,
  onUpdateSettings,
}: MangaReaderProps) {
  const [manifest, setManifest] = useState<MangaManifest | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const initialDefaults = resolveMangaDefaults(
    book.categoryKind,
    null,
    settings
  );

  const [layout, setLayout] = useState<MangaLayoutMode>(initialDefaults.layout);
  const [direction, setDirection] = useState<MangaDirection>(
    initialDefaults.direction
  );
  const [coverOffset, setCoverOffset] = useState<boolean>(
    initialDefaults.coverOffset
  );
  const [fitMode, setFitMode] = useState<MangaFitMode>("fit-height");
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [currentPageIndex, setCurrentPageIndex] = useState<number>(0);

  // Dynamic dimension overrides discovered via <img onLoad> (e.g. CBR or missing header probes).
  const [measuredDims, setMeasuredDims] = useState<
    Record<number, { width: number; height: number }>
  >({});

  // Fallback map from entryPath -> object URL when olive:// protocol falls back to IPC streaming.
  const [ipcImageUrls, setIpcImageUrls] = useState<Record<string, string>>({});
  const [useIpcMode, setUseIpcMode] = useState<boolean>(false);

  const blobCacheRef = useRef<Map<string, string>>(new Map());
  const inflightIpcRef = useRef<Set<string>>(new Set());
  const prefetchedUrlsRef = useRef<Set<string>>(new Set());
  const lastReportedAnchorRef = useRef<string>("");
  const lastSettingsLayoutRef = useRef<MangaLayoutMode>(settings.mangaLayout);
  const lastSettingsDirRef = useRef<MangaDirection>(settings.mangaDirection);

  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const webtoonRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const revokeAllCachedBlobs = useCallback(() => {
    for (const url of blobCacheRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    blobCacheRef.current.clear();
    inflightIpcRef.current.clear();
    prefetchedUrlsRef.current.clear();
  }, []);

  // Revoke object URLs on unmount.
  useEffect(() => {
    return () => {
      revokeAllCachedBlobs();
    };
  }, [revokeAllCachedBlobs]);

  // Mirror Appearance drawer settings changes if the user edits them while reading.
  useEffect(() => {
    if (settings.mangaLayout !== lastSettingsLayoutRef.current) {
      lastSettingsLayoutRef.current = settings.mangaLayout;
      setLayout(settings.mangaLayout);
    }
    if (settings.mangaDirection !== lastSettingsDirRef.current) {
      lastSettingsDirRef.current = settings.mangaDirection;
      setDirection(settings.mangaDirection);
    }
  }, [settings.mangaDirection, settings.mangaLayout]);

  // Load manga/comic manifest whenever the active book changes.
  useEffect(() => {
    let cancelled = false;
    revokeAllCachedBlobs();
    setManifest(null);
    setIpcImageUrls({});
    setMeasuredDims({});
    setErrorMessage(null);
    setLoading(true);
    lastReportedAnchorRef.current = "";

    const loadManifest = async () => {
      if (!isTauriRuntime()) {
        if (!cancelled) {
          setManifest(null);
          setLoading(false);
          setErrorMessage(
            "Manga and comic archive streaming requires the OliveReader desktop runtime."
          );
        }
        return;
      }

      try {
        const loaded = await invoke<MangaManifest>("open_manga_book", {
          bookId: book.id,
        });
        if (cancelled) return;

        const defaults = resolveMangaDefaults(
          loaded.categoryKind || book.categoryKind,
          loaded.directionFromMetadata,
          settings
        );

        setManifest(loaded);
        setDirection(defaults.direction);
        setLayout(defaults.layout);
        setCoverOffset(defaults.coverOffset);
        setCurrentPageIndex(
          Math.max(
            0,
            Math.min(
              Math.max(0, loaded.pages.length - 1),
              loaded.initialPageIndex || 0
            )
          )
        );
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : String(err ?? "Unknown error");
        setManifest(null);
        setErrorMessage(message);
        setLoading(false);
      }
    };

    void loadManifest();
    return () => {
      cancelled = true;
    };
    // Intentionally keyed by book.id so appearance tweaks do not reload the archive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, revokeAllCachedBlobs]);

  // Merge manifest pages with runtime-measured image dimensions.
  const effectivePages: MangaPageItem[] = useMemo(() => {
    if (!manifest) return [];
    return manifest.pages.map((page) => {
      const measured = measuredDims[page.index];
      if (!measured) return page;
      const width = page.width ?? measured.width;
      const height = page.height ?? measured.height;
      return {
        ...page,
        width,
        height,
        isSpread: isWideLandscapePage({
          width,
          height,
          isSpread: page.isSpread,
        }),
      };
    });
  }, [manifest, measuredDims]);

  // Plan spreads based on current layout, direction, and cover offset.
  const slots = useMemo(
    () =>
      planMangaSpreads(effectivePages, {
        layout,
        direction,
        coverOffset,
      }),
    [effectivePages, layout, direction, coverOffset]
  );

  const currentSlotIndex = useMemo(
    () => findSlotIndexForPage(slots, currentPageIndex),
    [slots, currentPageIndex]
  );

  const activeSlot = slots[currentSlotIndex];

  // Handle external jump requests (ToC / bookmark selection).
  useEffect(() => {
    if (jumpToPage == null || !manifest || manifest.pages.length === 0) {
      return;
    }
    const clamped = Math.max(0, Math.min(manifest.pages.length - 1, jumpToPage));
    setCurrentPageIndex(clamped);

    if (layout === "webtoon") {
      const el = webtoonRefs.current.get(clamped);
      if (el) {
        el.scrollIntoView({ behavior: "auto", block: "start" });
      }
    } else if (stageScrollRef.current) {
      stageScrollRef.current.scrollTop = 0;
    }
  }, [jumpToPage, layout, manifest]);

  // Load a page via `read_manga_page` IPC (backed by the Rust 96 MB LRU cache)
  // into our bounded client-side blob URL cache.
  const fetchPageViaIpc = useCallback(
    async (bookId: number, entryPath: string) => {
      if (!isTauriRuntime()) return;
      const cacheKey = `${bookId}:${entryPath}`;
      const existingUrl = blobCacheRef.current.get(cacheKey);
      if (existingUrl) {
        // Refresh LRU recency.
        blobCacheRef.current.delete(cacheKey);
        blobCacheRef.current.set(cacheKey, existingUrl);
        return;
      }
      if (inflightIpcRef.current.has(cacheKey)) {
        return;
      }

      inflightIpcRef.current.add(cacheKey);
      try {
        const dto = await invoke<MangaPagePayloadDto>("read_manga_page", {
          bookId,
          entryPath,
        });
        const blobUrl = base64ToBlobUrl(dto.dataBase64, dto.mimeType);

        // Maintain bounded LRU client blob cache.
        const map = blobCacheRef.current;
        if (map.has(cacheKey)) {
          URL.revokeObjectURL(blobUrl);
        } else {
          map.set(cacheKey, blobUrl);
          let evictedEntryPath: string | null = null;
          if (map.size > CLIENT_BLOB_CACHE_LIMIT) {
            const oldestKey = map.keys().next().value as string | undefined;
            if (oldestKey) {
              const oldUrl = map.get(oldestKey);
              map.delete(oldestKey);
              if (oldUrl) URL.revokeObjectURL(oldUrl);
              const sepIdx = oldestKey.indexOf(":");
              if (sepIdx >= 0) {
                evictedEntryPath = oldestKey.slice(sepIdx + 1);
              }
            }
          }
          setIpcImageUrls((prev) => {
            const next = { ...prev, [entryPath]: blobUrl };
            if (evictedEntryPath && evictedEntryPath !== entryPath) {
              delete next[evictedEntryPath];
            }
            return next;
          });
        }
      } catch {
        // Individual page error handled cleanly by placeholder state.
      } finally {
        inflightIpcRef.current.delete(cacheKey);
      }
    },
    []
  );

  // Resolve image src for a given page (olive:// streaming first, automatic IPC fallback).
  const resolveImageSrc = useCallback(
    (page: MangaPageItem): string => {
      const cachedIpc = ipcImageUrls[page.resourcePath];
      if (cachedIpc) {
        return cachedIpc;
      }
      if (useIpcMode) {
        return "";
      }
      return page.url;
    },
    [ipcImageUrls, useIpcMode]
  );

  // Trigger IPC loads for currently visible pages when IPC fallback mode is active.
  useEffect(() => {
    if (!manifest || !useIpcMode) return;
    if (layout === "webtoon") {
      const start = Math.max(0, currentPageIndex - 1);
      const end = Math.min(effectivePages.length - 1, currentPageIndex + 3);
      for (let i = start; i <= end; i += 1) {
        const page = effectivePages[i];
        if (page) {
          void fetchPageViaIpc(manifest.bookId, page.resourcePath);
        }
      }
      return;
    }

    if (activeSlot) {
      for (const page of activeSlot.readingPages) {
        void fetchPageViaIpc(manifest.bookId, page.resourcePath);
      }
    }
  }, [
    activeSlot,
    currentPageIndex,
    effectivePages,
    fetchPageViaIpc,
    layout,
    manifest,
    useIpcMode,
  ]);

  // Background prefetch N-1, N+1, N+2 pages quietly without blocking rendering.
  useEffect(() => {
    if (!manifest || effectivePages.length <= 1) return;

    const indices = getPrefetchPageIndices(
      effectivePages.length,
      slots,
      currentSlotIndex,
      layout,
      currentPageIndex
    );

    for (const idx of indices) {
      const page = effectivePages[idx];
      if (!page) continue;

      if (useIpcMode) {
        void fetchPageViaIpc(manifest.bookId, page.resourcePath);
      } else if (!prefetchedUrlsRef.current.has(page.url)) {
        prefetchedUrlsRef.current.add(page.url);
        const img = new Image();
        img.decoding = "async";
        img.src = page.url;
      }
    }
  }, [
    currentPageIndex,
    currentSlotIndex,
    effectivePages,
    fetchPageViaIpc,
    layout,
    manifest,
    slots,
    useIpcMode,
  ]);

  // Emit progress updates whenever the active page/spread changes.
  useEffect(() => {
    if (!manifest || effectivePages.length === 0) return;

    const endIndex =
      layout === "webtoon"
        ? currentPageIndex
        : activeSlot?.endPageIndex ?? currentPageIndex;
    const anchor = `page:${currentPageIndex}`;
    const percent = computeProgressPercent(endIndex, effectivePages.length);
    const readingStatus: "unread" | "reading" | "completed" =
      endIndex >= effectivePages.length - 1
        ? "completed"
        : currentPageIndex > 0 || percent > 0
          ? "reading"
          : "unread";

    if (onProgressChange && lastReportedAnchorRef.current !== anchor) {
      lastReportedAnchorRef.current = anchor;
      onProgressChange({
        bookId: manifest.bookId,
        pageIndex: currentPageIndex,
        totalPages: effectivePages.length,
        progressPercent: percent,
        progressAnchor: anchor,
        readingStatus,
      });
    }
  }, [activeSlot, currentPageIndex, effectivePages.length, layout, manifest, onProgressChange]);

  // Emit page metadata updates for ReaderShell drawers (ToC, Book Info, Appearance).
  useEffect(() => {
    if (!manifest || !onPageMetaChange) return;

    const endIndex =
      layout === "webtoon"
        ? currentPageIndex
        : activeSlot?.endPageIndex ?? currentPageIndex;

    onPageMetaChange({
      bookId: manifest.bookId,
      title: manifest.title,
      series: manifest.series,
      volumeNumber: manifest.volumeNumber,
      author: manifest.author,
      description: manifest.description,
      currentPageIndex,
      endPageIndex: endIndex,
      totalPages: effectivePages.length,
      direction,
      layout,
      coverOffset,
      fitMode,
      zoomPercent,
      toc: manifest.toc,
      nextVolumeBookId: manifest.nextVolumeBookId,
      nextVolumeTitle: manifest.nextVolumeTitle,
    });
  }, [
    activeSlot,
    coverOffset,
    currentPageIndex,
    direction,
    effectivePages.length,
    fitMode,
    layout,
    manifest,
    onPageMetaChange,
    zoomPercent,
  ]);

  // Webtoon IntersectionObserver to track the currently visible page while scrolling.
  useEffect(() => {
    if (layout !== "webtoon" || !stageScrollRef.current || effectivePages.length === 0) {
      return;
    }

    const root = stageScrollRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        let bestIndex: number | null = null;
        let bestRatio = 0;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= bestRatio) {
            const raw = entry.target.getAttribute("data-page-index");
            if (raw != null) {
              const parsed = Number(raw);
              if (Number.isFinite(parsed)) {
                bestRatio = entry.intersectionRatio;
                bestIndex = parsed;
              }
            }
          }
        }
        if (bestIndex != null) {
          setCurrentPageIndex(bestIndex);
        }
      },
      {
        root,
        threshold: [0.15, 0.4, 0.65],
      }
    );

    for (const el of webtoonRefs.current.values()) {
      observer.observe(el);
    }

    return () => observer.disconnect();
  }, [effectivePages.length, layout]);

  const canGoPrev =
    layout === "webtoon" ? currentPageIndex > 0 : currentSlotIndex > 0;
  const canGoNext =
    layout === "webtoon"
      ? currentPageIndex < effectivePages.length - 1
      : currentSlotIndex < slots.length - 1;
  const isAtEnd =
    effectivePages.length > 0 && !canGoNext;

  const goToSlot = useCallback(
    (targetSlotIndex: number) => {
      if (slots.length === 0) return;
      const clamped = Math.max(0, Math.min(slots.length - 1, targetSlotIndex));
      const slot = slots[clamped];
      if (!slot) return;
      setCurrentPageIndex(slot.startPageIndex);
      if (stageScrollRef.current) {
        stageScrollRef.current.scrollTop = 0;
      }
    },
    [slots]
  );

  const goNext = useCallback(() => {
    if (layout === "webtoon") {
      if (stageScrollRef.current) {
        stageScrollRef.current.scrollBy({
          top: Math.round(stageScrollRef.current.clientHeight * 0.85),
          behavior: "smooth",
        });
      }
      return;
    }

    if (currentSlotIndex < slots.length - 1) {
      goToSlot(currentSlotIndex + 1);
    } else if (
      manifest?.nextVolumeBookId != null &&
      onNextVolume
    ) {
      onNextVolume(manifest.nextVolumeBookId, manifest.nextVolumeTitle);
    }
  }, [
    currentSlotIndex,
    goToSlot,
    layout,
    manifest,
    onNextVolume,
    slots.length,
  ]);

  const goPrev = useCallback(() => {
    if (layout === "webtoon") {
      if (stageScrollRef.current) {
        stageScrollRef.current.scrollBy({
          top: -Math.round(stageScrollRef.current.clientHeight * 0.85),
          behavior: "smooth",
        });
      }
      return;
    }

    if (currentSlotIndex > 0) {
      goToSlot(currentSlotIndex - 1);
    }
  }, [currentSlotIndex, goToSlot, layout]);

  const adjustZoom = useCallback((delta: number) => {
    setFitMode("custom");
    setZoomPercent((prev) =>
      Math.max(MIN_ZOOM_PERCENT, Math.min(MAX_ZOOM_PERCENT, prev + delta))
    );
  }, []);

  const resetZoom = useCallback(() => {
    setZoomPercent(100);
    setFitMode("fit-screen");
  }, []);

  // Keyboard & mouse navigation respecting user shortcuts, RTL vs LTR, and Spacebar paging.
  useEffect(() => {
    const nextPrimary = getShortcutBinding(
      settings.shortcuts,
      "nextPage",
      "ArrowRight"
    );
    const nextSecondary = getShortcutBinding(
      settings.shortcuts,
      "nextPageSecondary",
      "MouseForward"
    );
    const prevPrimary = getShortcutBinding(
      settings.shortcuts,
      "prevPage",
      "ArrowLeft"
    );
    const prevSecondary = getShortcutBinding(
      settings.shortcuts,
      "prevPageSecondary",
      "MouseBack"
    );
    const nextBindings = [nextPrimary, nextSecondary];
    const prevBindings = [prevPrimary, prevSecondary];
    const usesDefaultHorizontalArrows =
      nextPrimary.trim().toLowerCase() === "arrowright" &&
      prevPrimary.trim().toLowerCase() === "arrowleft";

    const onKeyDown = (event: KeyboardEvent) => {
      if (isModalOverlayOpen()) {
        return;
      }

      const target = event.target as HTMLElement | null;
      const isFormField =
        target != null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (isFormField) {
        return;
      }

      if (
        direction === "rtl" &&
        usesDefaultHorizontalArrows &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      ) {
        if (layout !== "webtoon") {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "ArrowLeft") {
            goNext();
          } else {
            goPrev();
          }
        }
        return;
      }

      const isHorizontalArrow =
        event.key === "ArrowLeft" || event.key === "ArrowRight";

      if (matchesAnyShortcut(event, nextBindings)) {
        if (layout !== "webtoon" || !isHorizontalArrow) {
          event.preventDefault();
          event.stopPropagation();
          goNext();
        }
        return;
      }

      if (matchesAnyShortcut(event, prevBindings)) {
        if (layout !== "webtoon" || !isHorizontalArrow) {
          event.preventDefault();
          event.stopPropagation();
          goPrev();
        }
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }

      if (event.key === " " || event.key === "PageDown") {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          goPrev();
        } else {
          goNext();
        }
        return;
      }

      if (event.key === "PageUp") {
        event.preventDefault();
        event.stopPropagation();
        goPrev();
        return;
      }

      if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        setCurrentPageIndex(0);
        if (layout === "webtoon" && stageScrollRef.current) {
          stageScrollRef.current.scrollTop = 0;
        }
        return;
      }

      if (event.key === "End" && effectivePages.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        const lastIdx = effectivePages.length - 1;
        setCurrentPageIndex(lastIdx);
        if (layout === "webtoon") {
          const el = webtoonRefs.current.get(lastIdx);
          if (el) el.scrollIntoView({ behavior: "auto", block: "end" });
        }
        return;
      }

      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        adjustZoom(ZOOM_STEP_PERCENT);
      } else if (event.key === "-") {
        event.preventDefault();
        adjustZoom(-ZOOM_STEP_PERCENT);
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    };

    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      if (isModalOverlayOpen()) return;

      if (matchesAnyMouseShortcut(event, nextBindings)) {
        event.preventDefault();
        event.stopPropagation();
        goNext();
      } else if (matchesAnyMouseShortcut(event, prevBindings)) {
        event.preventDefault();
        event.stopPropagation();
        goPrev();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [
    adjustZoom,
    direction,
    effectivePages.length,
    goNext,
    goPrev,
    layout,
    resetZoom,
    settings.shortcuts,
  ]);

  // Click-zone navigation for Spread / Single modes (Left 30% / Right 30%).
  const handleStageClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (layout === "webtoon") return;

      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest("button, input, a")) {
        return;
      }

      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;

      const relativeX = (event.clientX - rect.left) / rect.width;
      if (relativeX <= 0.3) {
        if (direction === "rtl") {
          goNext();
        } else {
          goPrev();
        }
      } else if (relativeX >= 0.7) {
        if (direction === "rtl") {
          goPrev();
        } else {
          goNext();
        }
      }
    },
    [direction, goNext, goPrev, layout]
  );

  const handleImageLoad = useCallback(
    (page: MangaPageItem, img: HTMLImageElement) => {
      if (
        (page.width == null || page.height == null) &&
        img.naturalWidth > 0 &&
        img.naturalHeight > 0
      ) {
        setMeasuredDims((prev) => {
          const existing = prev[page.index];
          if (
            existing &&
            existing.width === img.naturalWidth &&
            existing.height === img.naturalHeight
          ) {
            return prev;
          }
          return {
            ...prev,
            [page.index]: {
              width: img.naturalWidth,
              height: img.naturalHeight,
            },
          };
        });
      }
    },
    []
  );

  const handleImageError = useCallback(
    (page: MangaPageItem) => {
      if (!manifest) return;
      if (!useIpcMode) {
        setUseIpcMode(true);
      }
      void fetchPageViaIpc(manifest.bookId, page.resourcePath);
    },
    [fetchPageViaIpc, manifest, useIpcMode]
  );

  const handleScrubberChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const val = Number(event.target.value);
      if (!Number.isFinite(val)) return;

      if (layout === "webtoon") {
        const clamped = Math.max(0, Math.min(effectivePages.length - 1, val));
        setCurrentPageIndex(clamped);
        const el = webtoonRefs.current.get(clamped);
        if (el) {
          el.scrollIntoView({ behavior: "auto", block: "start" });
        }
      } else {
        goToSlot(val);
      }
    },
    [effectivePages.length, goToSlot, layout]
  );

  const updateLayout = useCallback(
    (next: MangaLayoutMode) => {
      setLayout(next);
      lastSettingsLayoutRef.current = next;
      onUpdateSettings?.({ mangaLayout: next });
    },
    [onUpdateSettings]
  );

  const toggleDirection = useCallback(() => {
    setDirection((prev) => {
      const next: MangaDirection = prev === "rtl" ? "ltr" : "rtl";
      lastSettingsDirRef.current = next;
      onUpdateSettings?.({ mangaDirection: next });
      return next;
    });
  }, [onUpdateSettings]);

  const zoomFrameStyle: CSSProperties = useMemo(() => {
    if (fitMode === "custom") {
      return {
        width: `${zoomPercent}%`,
        maxWidth: "none",
      };
    }
    return {};
  }, [fitMode, zoomPercent]);

  const scrubberMax =
    layout === "webtoon"
      ? Math.max(0, effectivePages.length - 1)
      : Math.max(0, slots.length - 1);
  const scrubberValue =
    layout === "webtoon" ? currentPageIndex : currentSlotIndex;
  const scrubberDir: "rtl" | "ltr" =
    layout !== "webtoon" && direction === "rtl" ? "rtl" : "ltr";

  const activeEndPage =
    layout === "webtoon"
      ? currentPageIndex
      : activeSlot?.endPageIndex ?? currentPageIndex;
  const progressPercent = computeProgressPercent(
    activeEndPage,
    effectivePages.length
  );

  const pageLabel =
    layout === "webtoon"
      ? effectivePages.length > 0
        ? `Page ${currentPageIndex + 1} / ${effectivePages.length}`
        : "0 / 0"
      : formatSpreadLabel(activeSlot, effectivePages.length);

  return (
    <div className="manga-reader" data-layout={layout} data-direction={direction}>
      {/* Compact top control bar (crisp straight corners, monochrome Lucide icons) */}
      <header className="manga-toolbar" aria-label="Manga reader controls">
        <div className="manga-toolbar-group">
          <div className="manga-segmented" role="group" aria-label="Page layout">
            <button
              type="button"
              className={`manga-tool-btn ${layout === "single" ? "is-active" : ""}`}
              onClick={() => updateLayout("single")}
              title="Single Page"
              aria-pressed={layout === "single"}
            >
              <Square size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Single</span>
            </button>
            <button
              type="button"
              className={`manga-tool-btn ${layout === "spread" ? "is-active" : ""}`}
              onClick={() => updateLayout("spread")}
              title="Double-Page Spread"
              aria-pressed={layout === "spread"}
            >
              <Columns2 size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Spread</span>
            </button>
            <button
              type="button"
              className={`manga-tool-btn ${layout === "webtoon" ? "is-active" : ""}`}
              onClick={() => updateLayout("webtoon")}
              title="Webtoon Long-Strip Scroll"
              aria-pressed={layout === "webtoon"}
            >
              <GalleryVertical size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Webtoon</span>
            </button>
          </div>

          {layout !== "webtoon" && (
            <button
              type="button"
              className="manga-tool-btn manga-tool-standalone"
              onClick={toggleDirection}
              title={
                direction === "rtl"
                  ? "Reading Right-to-Left (Manga). Click to switch to LTR."
                  : "Reading Left-to-Right (Comics). Click to switch to RTL."
              }
            >
              <ArrowLeftRight size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{direction === "rtl" ? "RTL" : "LTR"}</span>
            </button>
          )}

          {layout === "spread" && (
            <button
              type="button"
              className={`manga-tool-btn manga-tool-standalone ${
                coverOffset ? "is-active" : ""
              }`}
              onClick={() => setCoverOffset((prev) => !prev)}
              title="Render cover page solo so interior spreads align properly"
              aria-pressed={coverOffset}
            >
              <BookOpen size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Cover Offset</span>
            </button>
          )}
        </div>

        <div className="manga-toolbar-group">
          <div className="manga-segmented" role="group" aria-label="Fit mode">
            <button
              type="button"
              className={`manga-tool-btn ${fitMode === "fit-height" ? "is-active" : ""}`}
              onClick={() => {
                setFitMode("fit-height");
                setZoomPercent(100);
              }}
              title="Fit Height"
              aria-pressed={fitMode === "fit-height"}
            >
              <MoveVertical size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="manga-hide-sm">Height</span>
            </button>
            <button
              type="button"
              className={`manga-tool-btn ${fitMode === "fit-width" ? "is-active" : ""}`}
              onClick={() => {
                setFitMode("fit-width");
                setZoomPercent(100);
              }}
              title="Fit Width"
              aria-pressed={fitMode === "fit-width"}
            >
              <MoveHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="manga-hide-sm">Width</span>
            </button>
            <button
              type="button"
              className={`manga-tool-btn ${fitMode === "fit-screen" ? "is-active" : ""}`}
              onClick={() => {
                setFitMode("fit-screen");
                setZoomPercent(100);
              }}
              title="Fit Screen"
              aria-pressed={fitMode === "fit-screen"}
            >
              <Maximize2 size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className="manga-hide-sm">Screen</span>
            </button>
          </div>

          <div className="manga-segmented" role="group" aria-label="Zoom">
            <button
              type="button"
              className="manga-tool-btn manga-tool-icon"
              onClick={() => adjustZoom(-ZOOM_STEP_PERCENT)}
              disabled={fitMode === "custom" && zoomPercent <= MIN_ZOOM_PERCENT}
              title="Zoom Out (-)"
              aria-label="Zoom out"
            >
              <ZoomOut size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`manga-tool-btn manga-zoom-readout ${
                fitMode === "custom" ? "is-active" : ""
              }`}
              onClick={resetZoom}
              title="Reset zoom and fit (0)"
            >
              {fitMode === "custom" ? `${zoomPercent}%` : "100%"}
            </button>
            <button
              type="button"
              className="manga-tool-btn manga-tool-icon"
              onClick={() => adjustZoom(ZOOM_STEP_PERCENT)}
              disabled={fitMode === "custom" && zoomPercent >= MAX_ZOOM_PERCENT}
              title="Zoom In (+)"
              aria-label="Zoom in"
            >
              <ZoomIn size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Viewport Stage */}
      <div className="manga-stage-wrap">
        {!loading && !errorMessage && layout !== "webtoon" && activeSlot && (
          <>
            <button
              type="button"
              className="manga-edge-nav is-left"
              onClick={(e) => {
                e.stopPropagation();
                if (direction === "rtl") {
                  goNext();
                } else {
                  goPrev();
                }
              }}
              disabled={
                direction === "rtl"
                  ? !canGoNext && manifest?.nextVolumeBookId == null
                  : !canGoPrev
              }
              aria-label={direction === "rtl" ? "Next spread" : "Previous spread"}
              title={
                direction === "rtl"
                  ? "Next (ArrowLeft)"
                  : "Previous (ArrowLeft)"
              }
            >
              <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="manga-edge-nav is-right"
              onClick={(e) => {
                e.stopPropagation();
                if (direction === "rtl") {
                  goPrev();
                } else {
                  goNext();
                }
              }}
              disabled={
                direction === "rtl"
                  ? !canGoPrev
                  : !canGoNext && manifest?.nextVolumeBookId == null
              }
              aria-label={direction === "rtl" ? "Previous spread" : "Next spread"}
              title={
                direction === "rtl"
                  ? "Previous (ArrowRight)"
                  : "Next (ArrowRight)"
              }
            >
              <ChevronRight size={20} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </>
        )}

        <div
          ref={stageScrollRef}
          className={`manga-viewport olive-scroll is-${fitMode} ${
            layout === "webtoon" ? "is-webtoon" : "is-paged"
          }`}
          onClick={handleStageClick}
        >
          {loading && (
            <div className="manga-state-card" role="status">
              <span className="manga-state-title">Opening Volume</span>
              <p className="manga-state-copy">
                Streaming archive pages for {book.title} without unpacking to disk...
              </p>
            </div>
          )}

          {!loading && errorMessage && (
            <div className="manga-state-card is-error" role="alert">
              <div className="manga-state-head">
                <Info size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="manga-state-title">Unable to Open Volume</span>
              </div>
              <p className="manga-state-copy">{errorMessage}</p>
            </div>
          )}

          {!loading && !errorMessage && effectivePages.length === 0 && (
            <div className="manga-state-card" role="status">
              <span className="manga-state-title">No Pages Found</span>
              <p className="manga-state-copy">
                This archive or folder does not contain supported image pages (.jpg,
                .jpeg, .png, .webp, .avif).
              </p>
            </div>
          )}

          {/* Paged Single & Double-Page Spread Viewport */}
          {!loading && !errorMessage && layout !== "webtoon" && activeSlot && (
            <div className="manga-paged-canvas">
              <div
                className={`manga-spread-frame ${
                  activeSlot.isSolo ? "is-solo" : "is-paired"
                } ${activeSlot.isWideSplash ? "is-wide" : ""}`}
                style={zoomFrameStyle}
              >
                {activeSlot.visualPages.map((page, slotPos) => {
                  const src = resolveImageSrc(page);
                  return (
                    <div
                      key={`${manifest?.bookId ?? book.id}-${page.index}`}
                      className={`manga-page-slot ${
                        !activeSlot.isSolo && slotPos === 0 ? "is-left-leaf" : ""
                      } ${
                        !activeSlot.isSolo && slotPos === 1 ? "is-right-leaf" : ""
                      }`}
                    >
                      {src ? (
                        <img
                          src={src}
                          alt={`${manifest?.title ?? book.title} — Page ${page.index + 1}`}
                          className="manga-page-img"
                          draggable={false}
                          decoding="async"
                          onLoad={(e) => handleImageLoad(page, e.currentTarget)}
                          onError={() => handleImageError(page)}
                        />
                      ) : (
                        <div className="manga-page-placeholder">
                          Loading page {page.index + 1}...
                        </div>
                      )}
                    </div>
                  );
                })}
                {!activeSlot.isSolo && (
                  <div className="manga-spread-gutter" aria-hidden="true" />
                )}
              </div>
            </div>
          )}

          {/* Webtoon / Long-Strip Continuous Vertical Viewport */}
          {!loading && !errorMessage && layout === "webtoon" && effectivePages.length > 0 && (
            <div className="manga-webtoon-column" style={zoomFrameStyle}>
              {effectivePages.map((page) => {
                const src = resolveImageSrc(page);
                return (
                  <div
                    key={`${manifest?.bookId ?? book.id}-strip-${page.index}`}
                    data-page-index={page.index}
                    ref={(el) => {
                      if (el) {
                        webtoonRefs.current.set(page.index, el);
                      } else {
                        webtoonRefs.current.delete(page.index);
                      }
                    }}
                    className="manga-webtoon-item"
                  >
                    {src ? (
                      <img
                        src={src}
                        alt={`${manifest?.title ?? book.title} — Page ${page.index + 1}`}
                        className="manga-webtoon-img"
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        onLoad={(e) => handleImageLoad(page, e.currentTarget)}
                        onError={() => handleImageError(page)}
                      />
                    ) : (
                      <div className="manga-page-placeholder is-webtoon">
                        Loading page {page.index + 1}...
                      </div>
                    )}
                  </div>
                );
              })}

              {manifest?.nextVolumeBookId != null && onNextVolume && (
                <div className="manga-next-volume-card">
                  <div>
                    <div className="manga-next-label">End of Volume</div>
                    <div className="manga-next-title">
                      {manifest.nextVolumeTitle ?? "Next Volume"}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() =>
                      onNextVolume(
                        manifest.nextVolumeBookId as number,
                        manifest.nextVolumeTitle
                      )
                    }
                  >
                    <SkipForward size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Continue Series</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Scrubber & Status Bar */}
      <footer className="manga-scrubber-bar" aria-label="Page navigation scrubber">
        <div className="manga-scrubber-meta">
          <span className="manga-page-counter">{pageLabel}</span>
          <span className="manga-progress-pct">{progressPercent.toFixed(0)}%</span>
          {layout !== "webtoon" && activeSlot?.isWideSplash && (
            <span className="manga-badge">Wide Spread</span>
          )}
          {layout !== "webtoon" && activeSlot?.reason === "cover" && (
            <span className="manga-badge">Cover</span>
          )}
        </div>

        <div className="manga-scrubber-track">
          <input
            type="range"
            className="manga-scrubber-input"
            min={0}
            max={scrubberMax}
            step={1}
            value={Math.min(scrubberMax, scrubberValue)}
            dir={scrubberDir}
            disabled={effectivePages.length <= 1}
            onChange={handleScrubberChange}
            aria-label="Jump to page"
          />
        </div>

        <div className="manga-scrubber-actions">
          <button
            type="button"
            className="manga-tool-btn manga-tool-standalone"
            onClick={goPrev}
            disabled={!canGoPrev}
            title="Previous Page"
          >
            <ChevronLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Prev</span>
          </button>

          {isAtEnd && manifest?.nextVolumeBookId != null && onNextVolume ? (
            <button
              type="button"
              className="manga-tool-btn manga-tool-next-vol"
              onClick={() =>
                onNextVolume(
                  manifest.nextVolumeBookId as number,
                  manifest.nextVolumeTitle
                )
              }
              title={manifest.nextVolumeTitle ?? "Next Volume"}
            >
              <SkipForward size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Next Volume</span>
            </button>
          ) : (
            <button
              type="button"
              className="manga-tool-btn manga-tool-standalone"
              onClick={goNext}
              disabled={!canGoNext}
              title="Next Page"
            >
              <span>Next</span>
              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
